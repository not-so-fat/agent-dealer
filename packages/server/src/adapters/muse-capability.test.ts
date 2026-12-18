// packages/server/src/adapters/muse-capability.test.ts
//
// NOT-277: Muse Code developer shell/write capability is re-validated once per newly reported
// version — cached per version, auto-confirmed on success, blocked by name on loss, fail-closed
// when the check cannot complete. The real probe runs against fixtures/fake-muse.mjs (never Meta).
import { describe, test, beforeEach, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMuseFixtureScratchDir } from "../test-support/muse-fixture-scratch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
// NOT-1191: from dist/, tsc leaves no .mjs fixture next to the compiled test — fall back
// to the source fixture (the build also copies it into dist; same fake binary either way).
const FAKE_MUSE_NEAR_TEST = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../coordinator/fixtures/fake-muse.mjs"
);
const FAKE_MUSE_PATH = fs.existsSync(FAKE_MUSE_NEAR_TEST)
  ? FAKE_MUSE_NEAR_TEST
  : path.join(REPO_ROOT, "server/src/coordinator/fixtures/fake-muse.mjs");
const MUSE_FIXTURE_ROOT = createMuseFixtureScratchDir(REPO_ROOT, ".dealer-muse-capability-");
process.env.AGENT_DEALER_HOME = path.join(MUSE_FIXTURE_ROOT, "dealer-home");
fs.mkdirSync(process.env.AGENT_DEALER_HOME, { recursive: true });
after(() => {
  fs.rmSync(MUSE_FIXTURE_ROOT, { recursive: true, force: true });
});

const {
  museCapabilityIssues,
  museCapabilityCheckInFlight,
  parseMuseVersion,
  settleMuseCapabilityCheckForTests,
  setMuseCapabilityProbeForTests,
  resetMuseCapabilityStateForTests,
  ageMuseCapabilityCheckForTests,
  ensureMuseCapabilityEscalation,
  recordMuseCapabilityOverride,
  museCapabilitySafetyNetAfterSession,
  countMuseShellToolCalls,
  extractHostSandboxError,
  extractModelAccessError,
  museCapabilityRequestId,
  recheckMuseCapability,
  resolveCapabilityProbeModel,
  defaultMuseCapabilityProbe,
} = await import("./muse-capability.js");
const { resolveMuseDeveloperModel, allowedMuseModels } = await import("../runners/muse-config.js");
const { MUSE_CODE_CONTRIBUTOR_MODEL, MUSE_CODE_EMBER_MODEL } = await import("@agent-dealer/shared");
const { migrate, getDb } = await import("../db/index.js");
const { listHumanActionsByRequestId, resolveHumanAction } = await import(
  "../repository/human-actions.js"
);
migrate();
type ProbeResult = Awaited<ReturnType<typeof defaultMuseCapabilityProbe>>;

const OLD = "1.3.0-R3401.1";
const NEW = "1.4.0-R4161.1";
// NOT-1191: the builds from the incident — 1.4.28 confirmed, 1.5.0 waiting on verification.
const BUILD_OLD = "1.4.28-R10562.1";
const BUILD_NEW = "1.5.0-R11039.1";
const EMBER = MUSE_CODE_EMBER_MODEL;
const SPARK = MUSE_CODE_CONTRIBUTOR_MODEL;
const STATE = path.join(process.env.AGENT_DEALER_HOME, "muse-capability.json");

/** Probe stub answering from `results` per version and counting calls per version. */
function stubProbe(results: Record<string, ProbeResult | Error>): Map<string, number> {
  const calls = new Map<string, number>();
  setMuseCapabilityProbeForTests(async (version) => {
    calls.set(version, (calls.get(version) ?? 0) + 1);
    const r = results[version];
    if (!r) throw new Error(`no stub result for ${version}`);
    if (r instanceof Error) throw r;
    return r;
  });
  return calls;
}

/** One health read for `version`, letting any check it starts settle. */
async function check(version: string) {
  const first = museCapabilityIssues(version);
  await settleMuseCapabilityCheckForTests();
  return { first, settled: museCapabilityIssues(version) };
}

/** Drive `version` to three consecutive errors (attempts=3, exhausted). */
async function exhaust(version: string) {
  museCapabilityIssues(version);
  await settleMuseCapabilityCheckForTests();
  ageMuseCapabilityCheckForTests(61_000);
  museCapabilityIssues(version);
  await settleMuseCapabilityCheckForTests();
  ageMuseCapabilityCheckForTests(122_000);
  museCapabilityIssues(version);
  await settleMuseCapabilityCheckForTests();
}

/** A `muse --version` stub reporting `version`; returns a restore function. */
function stubMuseVersion(version: string): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-verstub-"));
  const versionFile = path.join(dir, "version");
  fs.writeFileSync(versionFile, `Muse Code ${version.split("-")[0]} (${version})\n`);
  const bin = path.join(dir, "muse");
  fs.writeFileSync(bin, `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`);
  fs.chmodSync(bin, 0o755);
  const prev = process.env.MUSE_CLI;
  process.env.MUSE_CLI = bin;
  return () => {
    if (prev === undefined) delete process.env.MUSE_CLI;
    else process.env.MUSE_CLI = prev;
  };
}

/** A real issue row — `muse_capability` escalations are FK-bound to issues. */
function makeIssue(): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO issues (id, source, title, repo, base_branch, status, current_owner, created_at, updated_at)
       VALUES (?, 'manual', 'muse capability check', 'dealer-test', 'main', 'ready', 'dealer', ?, ?)`
    )
    .run(id, now, now);
  return id;
}

/** A `muse_code` agent row carrying `model` (null = legacy unset); returns its id. */
function insertMuseAgent(model: string | null): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO agents (id, name, runtime, deck_id, default_model, is_builtin, created_at, updated_at)
       VALUES (?, ?, 'muse_code', ?, ?, 0, ?, ?)`
    )
    .run(id, `probe-model-${id.slice(0, 8)}`, randomUUID(), model, now, now);
  return id;
}

function setMuseAgentModel(id: string, model: string | null): void {
  getDb()
    .prepare("UPDATE agents SET default_model = ?, updated_at = ? WHERE id = ?")
    .run(model, new Date().toISOString(), id);
}

function deleteAgentRow(id: string): void {
  getDb().prepare("DELETE FROM agents WHERE id = ?").run(id);
}

/** A session-log file from JSON lines (plain strings pass through verbatim). */
function writeLog(lines: unknown[]): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-log-")), "session.ndjson");
  fs.writeFileSync(p, `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`);
  return p;
}

describe("muse-capability", { concurrency: false }, () => {
  beforeEach(() => {
    resetMuseCapabilityStateForTests();
    setMuseCapabilityProbeForTests(null);
    getDb().exec("DELETE FROM human_actions");
    // NOT-1191: probe-model resolution reads real agent rows — never leak one test's profile.
    getDb().exec("DELETE FROM agents WHERE runtime = 'muse_code'");
  });

  test("parseMuseVersion reads the build id from `muse --version`", () => {
    assert.equal(parseMuseVersion("Muse Code 1.3.0 (1.3.0-R3401.1)\n"), OLD);
    assert.equal(parseMuseVersion("1.4.0-R4161.1\n"), NEW);
    assert.equal(parseMuseVersion("  \n"), null);
  });

  // NOT-308: with no confirmed baseline at all (fresh install) the unknown still
  // blocks — fail closed until the first version is confirmed.
  test("a version not yet checked blocks while its one-time check runs (never assumed capable)", async () => {
    let release!: () => void;
    setMuseCapabilityProbeForTests(
      () => new Promise((resolve) => (release = () => resolve({ status: "capable" })))
    );
    const issues = museCapabilityIssues(NEW);
    assert.deepEqual(issues.map((i) => i.code), ["runtime_capability"]);
    assert.match(issues[0]!.message, /verifying developer shell\/write access/);
    assert.equal(museCapabilityCheckInFlight(), true);
    // A second read while in flight does not start a second probe.
    museCapabilityIssues(NEW);
    release();
    await settleMuseCapabilityCheckForTests();
    assert.equal(museCapabilityCheckInFlight(), false);
    assert.deepEqual(museCapabilityIssues(NEW), []);
  });

  // NOT-308: with a confirmed baseline, an unchecked version never blocks — the
  // one-time check runs in the background while admission proceeds on the baseline.
  test("a version not yet checked does NOT block while a confirmed baseline exists", async () => {
    stubProbe({ [OLD]: { status: "capable" } });
    await check(OLD);
    let release!: () => void;
    setMuseCapabilityProbeForTests(
      () => new Promise((resolve) => (release = () => resolve({ status: "capable" })))
    );
    assert.deepEqual(museCapabilityIssues(NEW), []);
    assert.equal(museCapabilityCheckInFlight(), true);
    // Repeated polls while in flight stay unblocked and start no second probe.
    assert.deepEqual(museCapabilityIssues(NEW), []);
    assert.equal(museCapabilityCheckInFlight(), true);
    release();
    await settleMuseCapabilityCheckForTests();
    assert.deepEqual(museCapabilityIssues(NEW), []);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).confirmedVersion, NEW);
  });

  // (a) same version as last check → no re-probe, cached result reused.
  test("the same version is checked once; later reads reuse the cached result", async () => {
    const calls = stubProbe({ [OLD]: { status: "capable" } });
    assert.deepEqual((await check(OLD)).settled, []);
    for (let i = 0; i < 5; i++) assert.deepEqual(museCapabilityIssues(OLD), []);
    assert.equal(museCapabilityCheckInFlight(), false);
    assert.equal(calls.get(OLD), 1);
  });

  test("the cached result survives a restart (persisted), so a restart does not re-probe", async () => {
    const calls = stubProbe({ [OLD]: { status: "capable" } });
    await check(OLD);
    // Drop in-memory state only, as a fresh process would start.
    const persisted = fs.readFileSync(STATE, "utf8");
    resetMuseCapabilityStateForTests();
    fs.writeFileSync(STATE, persisted);
    assert.deepEqual(museCapabilityIssues(OLD), []);
    assert.equal(museCapabilityCheckInFlight(), false);
    assert.equal(calls.get(OLD), 1);
  });

  // (b) new version, capability confirmed → recorded capable, admission proceeds, no manual step.
  test("a new version that passes the check is recorded as the confirmed baseline automatically", async () => {
    const calls = stubProbe({ [OLD]: { status: "capable" }, [NEW]: { status: "capable" } });
    await check(OLD);
    const { first, settled } = await check(NEW);
    assert.deepEqual(first, [], "the in-flight check does not block on a baseline");
    assert.deepEqual(settled, []);
    assert.equal(calls.get(NEW), 1);
    const saved = JSON.parse(fs.readFileSync(STATE, "utf8"));
    assert.equal(saved.confirmedVersion, NEW);
    assert.equal(saved.lastChecked.version, NEW);
    assert.equal(saved.lastChecked.status, "capable");
  });

  // (c) new version, capability missing → blocked with the named versions + capability.
  test("a new version that lost shell/write is blocked with both versions and the capability named", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "missing", detail: "probe session completed without running its shell command" },
    });
    await check(OLD);
    const { settled } = await check(NEW);
    assert.deepEqual(settled.map((i) => i.code), ["runtime_capability"]);
    assert.match(
      settled[0]!.message,
      new RegExp(`^Muse Code updated ${OLD} → ${NEW}: developer sessions no longer get shell/write access`)
    );
    assert.match(settled[0]!.message, /developer admission blocked/);
    // Stays blocked on this version without re-probing; the baseline is still the old version.
    assert.deepEqual(museCapabilityIssues(NEW), settled);
    assert.equal(calls.get(NEW), 1);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).confirmedVersion, OLD);
  });

  // NOT-641: a host sandbox start failure blocks with the host cause and fix — never
  // the version-regression text ("no longer get shell/write access").
  test("a host sandbox failure blocks with the sandbox error and fix, not a version regression", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "host-sandbox", detail: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" },
    });
    await check(OLD);
    const { settled } = await check(NEW);
    assert.deepEqual(settled.map((i) => i.code), ["runtime_capability"]);
    assert.match(settled[0]!.message, /Muse's shell sandbox failed to start on this host/);
    assert.match(settled[0]!.message, /bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted/);
    assert.match(settled[0]!.message, /AppArmor profile permitting unprivileged user namespaces/);
    assert.match(settled[0]!.message, /host problem, not a Muse Code version regression/);
    assert.match(settled[0]!.message, /developer admission blocked/);
    assert.doesNotMatch(settled[0]!.message, /no longer get shell\/write access/);
    assert.doesNotMatch(settled[0]!.message, /Muse Code updated/);
    // Stays blocked on this version without re-probing; the baseline is still the old version.
    assert.deepEqual(museCapabilityIssues(NEW), settled);
    assert.equal(calls.get(NEW), 1);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).confirmedVersion, OLD);
  });

  test("a later update that restores the capability unblocks by itself", async () => {
    const FIXED = "1.4.0-R4302.1";
    stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "missing", detail: "no shell" },
      [FIXED]: { status: "capable" },
    });
    await check(OLD);
    await check(NEW);
    assert.deepEqual((await check(FIXED)).settled, []);
  });

  // NOT-308 (d): an inconclusive check (throws / times out) with a confirmed baseline
  // never blocks — admission proceeds on the baseline while the retry runs out.
  for (const [label, result] of [
    ["throws", new Error("spawn EACCES")],
    ["times out", { status: "error", detail: `probe session on ${NEW} timed out` }],
  ] as const) {
    test(`a check that ${label} does NOT block while a confirmed baseline exists`, async () => {
      const calls = stubProbe({ [OLD]: { status: "capable" }, [NEW]: result });
      await check(OLD);
      const { first, settled } = await check(NEW);
      assert.deepEqual(first, [], "the in-flight check does not block on a baseline");
      assert.deepEqual(settled, [], "an inconclusive result does not block on a baseline");
      // Not re-probed before the retry backoff.
      assert.deepEqual(museCapabilityIssues(NEW), []);
      assert.equal(calls.get(NEW), 1);
      assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).confirmedVersion, OLD);
    });
  }

  // NOT-308: inconclusive results retry at 1 min, then 2 min — then the version is
  // exhausted (3 attempts), escalates, and is never re-probed (not even past 4 min,
  // and never on the old 10-minute flat timer). Admission stays unblocked throughout.
  test("inconclusive results back off 1 min, then 2 min, then stop after 3 attempts", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "error", detail: "timed out" },
    });
    await check(OLD);
    assert.equal(calls.get(OLD), 1);

    // Attempt 1 settles inconclusive; admission stays open.
    museCapabilityIssues(NEW);
    await settleMuseCapabilityCheckForTests();
    assert.deepEqual(museCapabilityIssues(NEW), []);
    assert.equal(calls.get(NEW), 1);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 1);

    // No retry before 1 min, retry once it elapses (never the old 10 min flat wait —
    // 61s must already re-probe).
    ageMuseCapabilityCheckForTests(59_000);
    museCapabilityIssues(NEW);
    assert.equal(calls.get(NEW), 1);
    ageMuseCapabilityCheckForTests(2_000);
    museCapabilityIssues(NEW);
    await settleMuseCapabilityCheckForTests();
    assert.equal(calls.get(NEW), 2);
    assert.deepEqual(museCapabilityIssues(NEW), []);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 2);

    // Attempt 2 backs off 2 min: 1 more minute is not enough, 2 are.
    ageMuseCapabilityCheckForTests(61_000);
    museCapabilityIssues(NEW);
    assert.equal(calls.get(NEW), 2);
    ageMuseCapabilityCheckForTests(61_000);
    museCapabilityIssues(NEW);
    await settleMuseCapabilityCheckForTests();
    assert.equal(calls.get(NEW), 3);
    assert.deepEqual(museCapabilityIssues(NEW), []);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 3);

    // Exhausted: no fourth probe ever — not after 4 min, not after 10.
    ageMuseCapabilityCheckForTests(10 * 60_000);
    assert.deepEqual(museCapabilityIssues(NEW), []);
    assert.equal(calls.get(NEW), 3, "no further automatic probes after exhaustion");
  });

  test("consecutive updates name the exact previous version, not the last confirmed baseline", async () => {
    const LATER = "1.4.0-R4302.1";
    stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "missing", detail: "no shell" },
      [LATER]: { status: "missing", detail: "no shell" },
    });
    await check(OLD);
    await check(NEW);
    const { first, settled } = await check(LATER);
    assert.deepEqual(first, [], "the in-flight check does not block on a baseline");
    assert.match(settled[0]!.message, new RegExp(`^Muse Code updated ${NEW} → ${LATER}: developer sessions no longer get`));
    assert.doesNotMatch(settled[0]!.message, new RegExp(OLD.replace(/\./g, "\\.")));
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).confirmedVersion, OLD);
  });

  // NOT-308: without a baseline the inconclusive block still names the exact previous
  // version (with one it never blocks, so there is no message to name it).
  test("consecutive could-not-verify updates also name the exact previous version", async () => {
    const LATER = "1.4.0-R4302.1";
    stubProbe({
      [NEW]: { status: "error", detail: "timed out" },
      [LATER]: { status: "error", detail: "timed out" },
    });
    await check(NEW);
    const { settled } = await check(LATER);
    assert.deepEqual(settled.map((i) => i.code), ["runtime_capability"]);
    assert.match(settled[0]!.message, new RegExp(`after version change \\(${NEW} → ${LATER}\\)`));
  });

  // NOT-308: fresh-install inconclusive results fail closed until the first version is
  // confirmed — and an exhausted one says it will not retry, since nothing will.
  test("with no confirmed baseline, in-flight and errored checks keep admission blocked", async () => {
    let release!: () => void;
    setMuseCapabilityProbeForTests(
      () => new Promise((resolve) => (release = () => resolve({ status: "capable" })))
    );
    assert.deepEqual(museCapabilityIssues(NEW).map((i) => i.code), ["runtime_capability"]);
    release();
    await settleMuseCapabilityCheckForTests();
    assert.deepEqual(museCapabilityIssues(NEW), []);

    resetMuseCapabilityStateForTests();
    stubProbe({ [NEW]: { status: "error", detail: "timed out" } });
    const { settled } = await check(NEW);
    assert.deepEqual(settled.map((i) => i.code), ["runtime_capability"]);
    assert.match(settled[0]!.message, /Could not verify Muse Code developer shell\/write access/);
    assert.match(settled[0]!.message, /the check retries automatically/);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).confirmedVersion, null);
  });

  // NOT-308: three consecutive errors escalate exactly one "could not verify" action
  // (dedupe asserted by polling twice, from two issues); admission stays unblocked.
  test("an exhausted version escalates exactly one 'could not verify' action", async () => {
    stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "error", detail: "timed out" },
    });
    await check(OLD);
    await exhaust(NEW);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 3);

    const issueId = makeIssue();
    const first = ensureMuseCapabilityEscalation(issueId);
    assert.ok(first, "exhaustion raises an action");
    assert.equal(first.actionType, "muse_capability");
    assert.equal(first.issueId, issueId);
    assert.equal(first.requestId, museCapabilityRequestId(NEW, "unverified"));
    assert.match(
      first.reason,
      new RegExp(`^Could not verify Muse Code developer shell/write access for ${NEW} after 3 inconclusive checks`)
    );
    assert.match(first.reason, /last probe ran \d+s/);
    assert.match(first.reason, new RegExp(`continues on the last confirmed baseline ${OLD}`));
    assert.match(first.reason, /no further automatic checks/);
    assert.deepEqual(JSON.parse(first.responseOptionsJson!), [
      { choice: "acknowledge", label: "Acknowledge — keep working on baseline" },
    ]);
    // A second poll — even from another issue — finds the open action, never a copy.
    assert.equal(ensureMuseCapabilityEscalation(issueId)?.id, first.id);
    assert.equal(ensureMuseCapabilityEscalation(randomUUID())?.id, first.id);
    assert.equal(
      listHumanActionsByRequestId("muse_capability", museCapabilityRequestId(NEW, "unverified")).filter(
        (a) => a.status === "open"
      ).length,
      1
    );
    assert.deepEqual(museCapabilityIssues(NEW), [], "admission stays on the baseline");
  });

  // NOT-308: a confirmed loss escalates exactly one action naming from → to plus the
  // capability; the block lifts once the operator acknowledges that version.
  test("a missing version escalates once with both versions named; acknowledge lifts the block", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "missing", detail: "probe session completed without running its shell command" },
    });
    await check(OLD);
    const { settled } = await check(NEW);
    assert.deepEqual(settled.map((i) => i.code), ["runtime_capability"]);

    const issueId = makeIssue();
    const action = ensureMuseCapabilityEscalation(issueId);
    assert.ok(action, "a missing verdict raises an action");
    assert.equal(action.actionType, "muse_capability");
    assert.match(
      action.reason,
      new RegExp(`^Muse Code updated ${OLD} → ${NEW}: developer sessions no longer get shell/write access`)
    );
    assert.match(action.reason, /Last probe ran \d+s/);
    assert.match(action.reason, new RegExp(`admission is blocked for ${NEW}`));
    assert.match(action.question, new RegExp(`Acknowledge to admit developers on ${NEW} anyway`));
    assert.match(action.question, new RegExp(`pin/roll back Muse to ${OLD}`));
    assert.deepEqual(JSON.parse(action.responseOptionsJson!), [
      { choice: "acknowledge", label: `Acknowledge — admit on ${NEW}` },
    ]);
    const evidence = JSON.parse(action.evidenceJson!);
    assert.equal(evidence.kind, "missing");
    assert.equal(evidence.version, NEW);
    // Deduped per version, not per poll.
    assert.equal(ensureMuseCapabilityEscalation(issueId)?.id, action.id);
    assert.equal(ensureMuseCapabilityEscalation(randomUUID())?.id, action.id);
    assert.equal(calls.get(NEW), 1, "a missing verdict is conclusive: never re-probed");

    // The block stands until the operator acknowledges this version.
    assert.deepEqual(museCapabilityIssues(NEW).map((i) => i.code), ["runtime_capability"]);
    recordMuseCapabilityOverride(NEW);
    assert.deepEqual(museCapabilityIssues(NEW), [], "acknowledge lifts the block");
    assert.equal(ensureMuseCapabilityEscalation(issueId), null, "no re-raise after acknowledge");
  });

  // NOT-641: a host sandbox failure escalates with the host cause and fix — never the
  // version-regression text — and acknowledge lifts the block (the operator fixed the host).
  test("a host-sandbox version escalates with the host fix; acknowledge lifts the block", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "host-sandbox", detail: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" },
    });
    await check(OLD);
    await check(NEW);

    const issueId = makeIssue();
    const action = ensureMuseCapabilityEscalation(issueId);
    assert.ok(action, "a host-sandbox verdict raises an action");
    assert.equal(action.actionType, "muse_capability");
    assert.equal(action.requestId, museCapabilityRequestId(NEW, "host-sandbox"));
    assert.match(action.reason, /Muse's shell sandbox failed to start on this host/);
    assert.match(action.reason, /bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted/);
    assert.match(action.reason, /host problem, not a Muse Code version regression/);
    assert.match(action.reason, new RegExp(`admission is blocked for ${NEW}`));
    assert.doesNotMatch(action.reason, /no longer get shell\/write access/);
    assert.doesNotMatch(action.reason, /Muse Code updated/);
    assert.match(action.question, /Allow Muse's sandbox on the host/);
    assert.match(action.question, /AppArmor profile permitting unprivileged user namespaces/);
    assert.doesNotMatch(action.question, /lost developer/);
    assert.doesNotMatch(action.question, /pin\/roll back/);
    assert.deepEqual(JSON.parse(action.responseOptionsJson!), [
      { choice: "acknowledge", label: `Acknowledge — admit on ${NEW}` },
    ]);
    const evidence = JSON.parse(action.evidenceJson!);
    assert.equal(evidence.kind, "host-sandbox");
    assert.equal(evidence.version, NEW);
    // Deduped per version, not per poll.
    assert.equal(ensureMuseCapabilityEscalation(issueId)?.id, action.id);
    assert.equal(calls.get(NEW), 1, "a host-sandbox verdict is conclusive: never re-probed");

    assert.deepEqual(museCapabilityIssues(NEW).map((i) => i.code), ["runtime_capability"]);
    recordMuseCapabilityOverride(NEW);
    assert.deepEqual(museCapabilityIssues(NEW), [], "acknowledge lifts the block");
    assert.equal(ensureMuseCapabilityEscalation(issueId), null, "no re-raise after acknowledge");
  });

  // NOT-308 repair round 3: aborting or closing the issue that holds a `missing`
  // escalation resolves its open action with a lifecycle reason (never a choice) —
  // that is not the operator's capability decision, so the next poll must re-raise
  // a fresh action, never record a silent override that lifts the block.
  test("a missing escalation closed by abort/close re-raises instead of overriding", async () => {
    for (const reason of ["aborted_by_user", "closed_by_operator"]) {
      resetMuseCapabilityStateForTests();
      getDb().exec("DELETE FROM human_actions");
      stubProbe({
        [OLD]: { status: "capable" },
        [NEW]: { status: "missing", detail: "probe session completed without running its shell command" },
      });
      await check(OLD);
      await check(NEW);

      const issueId = makeIssue();
      const action = ensureMuseCapabilityEscalation(issueId);
      assert.ok(action, `a missing verdict raises an action (${reason})`);
      // What abortIssue / closeReadyIssue do to every open action on the issue.
      resolveHumanAction(action.id, "test", { reason });

      // No override recorded and the block still stands.
      assert.ok(
        !JSON.parse(fs.readFileSync(STATE, "utf8")).overriddenVersions.includes(NEW),
        `no silent override after ${reason}`
      );
      assert.deepEqual(
        museCapabilityIssues(NEW).map((i) => i.code),
        ["runtime_capability"],
        `block stands after ${reason}`
      );

      // The next poll — from another issue, as after the holding issue closes —
      // raises a fresh action instead of admitting.
      const fresh = ensureMuseCapabilityEscalation(makeIssue());
      assert.ok(fresh, `re-raised after ${reason}`);
      assert.notEqual(fresh.id, action.id, "a fresh action, not the resolved one");
      assert.equal(fresh.status, "open");
      assert.equal(fresh.requestId, museCapabilityRequestId(NEW, "missing"));
      // And polling again dedupes onto the fresh open action, never a third copy.
      assert.equal(ensureMuseCapabilityEscalation(makeIssue())?.id, fresh.id);
      assert.equal(
        listHumanActionsByRequestId("muse_capability", museCapabilityRequestId(NEW, "missing")).filter(
          (a) => a.status === "open"
        ).length,
        1,
        "exactly one open missing action"
      );
    }
  });

  // NOT-308 repair round 2: one version can produce both verdicts — an exhausted error
  // escalates "unverified", then a safety-net probe past exhaustion returns `missing`.
  // The missing verdict must raise its own action naming from → to and the lost
  // capability; dismissing the unverified action must never override the missing block.
  test("a missing verdict after an unverified one raises its own action; dismissing unverified never lifts missing", async () => {
    let verdict: ProbeResult = { status: "error", detail: "timed out" };
    const calls = new Map<string, number>();
    setMuseCapabilityProbeForTests(async (version) => {
      calls.set(version, (calls.get(version) ?? 0) + 1);
      if (version === OLD) return { status: "capable" };
      return verdict;
    });
    await check(OLD);
    await exhaust(NEW);
    assert.equal(calls.get(NEW), 3);
    const issueId = makeIssue();
    const unverified = ensureMuseCapabilityEscalation(issueId);
    assert.ok(unverified, "exhaustion raises the unverified action");
    assert.equal(unverified.requestId, museCapabilityRequestId(NEW, "unverified"));

    // The operator dismisses "could not verify" — records no override (dedicated path).
    const { resolveHumanActionAndAdvance } = await import("../coordinator/commands.js");
    assert.equal(resolveHumanActionAndAdvance(unverified.id, "test", "acknowledge").ok, true);

    // Fresh evidence: a dirty, shell-less session forces a probe past exhaustion, which
    // now returns `missing`.
    verdict = { status: "missing", detail: "probe session completed without running its shell command" };
    const restore = stubMuseVersion(NEW);
    try {
      const log = writeLog([{ type: "tool_call", name: "read_file" }]);
      assert.equal(
        museCapabilitySafetyNetAfterSession({ issueId, runtime: "muse_code", logPath: log, dirty: true }),
        "probed"
      );
      await settleMuseCapabilityCheckForTests();
      const missing = listHumanActionsByRequestId(
        "muse_capability",
        museCapabilityRequestId(NEW, "missing")
      );
      assert.equal(missing.length, 1, "the missing verdict raises its own action");
      assert.equal(missing[0]!.status, "open");
      assert.match(
        missing[0]!.reason,
        new RegExp(`^Muse Code updated ${OLD} → ${NEW}: developer sessions no longer get shell/write access`)
      );
      assert.match(missing[0]!.reason, new RegExp(`admission is blocked for ${NEW}`));
      // The gate blocks, and the earlier dismissal did not override this verdict.
      assert.deepEqual(museCapabilityIssues(NEW).map((i) => i.code), ["runtime_capability"]);
      assert.ok(!JSON.parse(fs.readFileSync(STATE, "utf8")).overriddenVersions.includes(NEW));
      // Polling finds the missing action — never the dismissed unverified one, and the
      // resolved unverified row does not suppress the missing escalation.
      assert.equal(ensureMuseCapabilityEscalation(issueId)?.id, missing[0]!.id);
    } finally {
      restore();
    }
  });

  // NOT-308 repair round 2: with no confirmed baseline, an exhausted version keeps
  // retrying at the maximum backoff — stopping would block admission permanently with
  // no path to unblock — and the escalation says blocked, never "continues on none".
  test("with no baseline, an exhausted version keeps retrying and says blocked", async () => {
    const calls = stubProbe({ [NEW]: { status: "error", detail: "timed out" } });
    await exhaust(NEW);
    assert.equal(calls.get(NEW), 3);
    assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 3);

    // Still blocked, but the message promises a retry — not "no further checks".
    const blocked = museCapabilityIssues(NEW);
    assert.deepEqual(blocked.map((i) => i.code), ["runtime_capability"]);
    assert.match(blocked[0]!.message, /the check retries automatically/);
    assert.doesNotMatch(blocked[0]!.message, /no further automatic checks/);

    // Past exhaustion the check still re-fires once the maximum backoff elapses.
    ageMuseCapabilityCheckForTests(241_000);
    museCapabilityIssues(NEW);
    await settleMuseCapabilityCheckForTests();
    assert.equal(calls.get(NEW), 4, "no-baseline exhaustion keeps retrying at the maximum backoff");
    assert.deepEqual(museCapabilityIssues(NEW).map((i) => i.code), ["runtime_capability"]);

    const issueId = makeIssue();
    const action = ensureMuseCapabilityEscalation(issueId);
    assert.ok(action, "exhaustion still escalates for a human decision");
    assert.equal(action.requestId, museCapabilityRequestId(NEW, "unverified"));
    assert.match(action.reason, /admission is blocked \(no confirmed baseline yet\)/);
    assert.doesNotMatch(action.reason, /continues on the last confirmed baseline/);
    assert.doesNotMatch(action.question, /roll back to none/);
    // Dedupe still holds: a second poll finds the open action, never a copy.
    assert.equal(ensureMuseCapabilityEscalation(issueId)?.id, action.id);
  });

  // NOT-308 repair round 2: a fresh-install `missing` names no "none" rollback target.
  test("a fresh-install missing escalation never suggests rolling back to none", async () => {
    stubProbe({ [NEW]: { status: "missing", detail: "no shell" } });
    const { settled } = await check(NEW);
    assert.deepEqual(settled.map((i) => i.code), ["runtime_capability"]);
    const action = ensureMuseCapabilityEscalation(makeIssue());
    assert.ok(action);
    assert.doesNotMatch(action.question, /to none/);
    assert.match(action.question, /Pin\/roll back Muse outside Dealer to a working build/);
  });

  // NOT-308: the override is version-scoped — a later regression still blocks and
  // escalates on its own.
  test("an acknowledged version stays overridden while a later regressed version still blocks", async () => {
    const LATER = "1.4.0-R4302.1";
    stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "missing", detail: "no shell" },
      [LATER]: { status: "missing", detail: "no shell" },
    });
    await check(OLD);
    await check(NEW);
    const issueId = makeIssue();
    ensureMuseCapabilityEscalation(issueId);
    recordMuseCapabilityOverride(NEW);
    assert.deepEqual(museCapabilityIssues(NEW), []);

    const { settled } = await check(LATER);
    assert.match(
      settled[0]!.message,
      new RegExp(`^Muse Code updated ${NEW} → ${LATER}: developer sessions no longer get`)
    );
    const later = ensureMuseCapabilityEscalation(issueId);
    assert.ok(later, "the later regression raises its own action");
    assert.equal(later.requestId, museCapabilityRequestId(LATER, "missing"));
    assert.match(later.reason, new RegExp(`admission is blocked for ${LATER}`));
  });

  test("countMuseShellToolCalls counts normalized and raw shell calls, null when unknown", () => {
    assert.equal(
      countMuseShellToolCalls(
        writeLog([
          { type: "system", subtype: "init" },
          { type: "tool_call", name: "read_file" },
          { type: "tool_call", name: "bash" },
          { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
          { type: "result", result: "done" },
        ])
      ),
      1
    );
    assert.equal(
      countMuseShellToolCalls(
        writeLog([
          {
            payload_type: "task.lifecycle.side_effect_intent",
            payload: { event: { operation: "tool:bash" } },
          },
          { payload_type: "tool.result", payload: { call_id: "c" } },
        ])
      ),
      1
    );
    assert.equal(countMuseShellToolCalls(writeLog([{ type: "tool_call", name: "write_file" }])), 0);
    assert.equal(countMuseShellToolCalls(writeLog(["not json", ""])), null);
    assert.equal(countMuseShellToolCalls(path.join(os.tmpdir(), `dealer-muse-nope-${randomUUID()}`)), null);
  });

  // NOT-641: sandbox start failures are extracted from plain text (stderr trailer) and
  // JSON-encoded tool output (raw stdout envelopes); a bare EPERM denial never matches.
  test("extractHostSandboxError finds bwrap failures in plain and JSON-encoded logs", () => {
    const BWRAP = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";
    assert.equal(extractHostSandboxError(`${BWRAP}\n`), BWRAP);
    assert.equal(extractHostSandboxError(`prefix ${BWRAP} suffix`), `${BWRAP} suffix`);
    // Raw stdout envelope with double-encoded tool output, as the probe's raw log holds it.
    const envelope = JSON.stringify({
      payload_type: "tool.result",
      payload: {
        call_id: "call-1",
        text: JSON.stringify({ output: `${BWRAP}\n` }),
        correlation_facts: { tool_name: "bash", outcome: "failure" },
      },
    });
    assert.equal(extractHostSandboxError(envelope), BWRAP);
    // Bare EPERM denials (normal sandbox policy) are not start failures.
    assert.equal(extractHostSandboxError("/bin/sh: /outside.txt: Operation not permitted\n"), null);
    assert.equal(extractHostSandboxError("all good, shell ran\n"), null);
    assert.equal(extractHostSandboxError(""), null);
  });

  // NOT-308 safety net: a dirty, shell-less session ending on an unconfirmed version
  // probes immediately (no backoff wait) and a `missing` verdict escalates on the issue.
  test("safety net: dirty + zero-shell on an unconfirmed version probes immediately, missing escalates", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "missing", detail: "probe session completed without running its shell command" },
    });
    await check(OLD);
    const restore = stubMuseVersion(NEW);
    try {
      const issueId = makeIssue();
      const log = writeLog([
        { type: "tool_call", name: "read_file" },
        { type: "assistant", message: { content: [{ type: "text", text: "edited" }] } },
      ]);
      const result = museCapabilitySafetyNetAfterSession({
        issueId,
        runtime: "muse_code",
        logPath: log,
        dirty: true,
      });
      assert.equal(result, "probed");
      assert.equal(calls.get(NEW), 1, "probes immediately — never waits out a backoff");
      await settleMuseCapabilityCheckForTests();
      const actions = listHumanActionsByRequestId("muse_capability", museCapabilityRequestId(NEW, "missing"));
      assert.equal(actions.length, 1, "the missing verdict escalates on the watched issue");
      assert.equal(actions[0]!.issueId, issueId);
      assert.equal(JSON.parse(actions[0]!.evidenceJson!).kind, "missing");
      assert.deepEqual(museCapabilityIssues(NEW).map((i) => i.code), ["runtime_capability"]);
    } finally {
      restore();
    }
  });

  test("safety net bypasses the error backoff", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "error", detail: "timed out" },
    });
    await check(OLD);
    await check(NEW);
    assert.equal(calls.get(NEW), 1, "attempt 1 done, backoff unelapsed");
    const restore = stubMuseVersion(NEW);
    try {
      const log = writeLog([{ type: "tool_call", name: "read_file" }]);
      assert.equal(
        museCapabilitySafetyNetAfterSession({
          issueId: randomUUID(),
          runtime: "muse_code",
          logPath: log,
          dirty: true,
        }),
        "probed"
      );
      assert.equal(calls.get(NEW), 2, "probes now instead of waiting out the backoff");
      await settleMuseCapabilityCheckForTests();
      assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 2);
    } finally {
      restore();
    }
  });

  test("safety net skips clean trees, shell-using sessions, other runtimes, and confirmed versions", async () => {
    const calls = stubProbe({
      [OLD]: { status: "capable" },
      [NEW]: { status: "capable" },
    });
    await check(OLD);
    await check(NEW);
    const restore = stubMuseVersion(NEW);
    try {
      const shellLog = writeLog([{ type: "tool_call", name: "bash" }]);
      const bareLog = writeLog([{ type: "tool_call", name: "read_file" }]);
      assert.equal(
        museCapabilitySafetyNetAfterSession({
          issueId: randomUUID(),
          runtime: "muse_code",
          logPath: bareLog,
          dirty: false,
        }),
        "skipped"
      );
      assert.equal(
        museCapabilitySafetyNetAfterSession({
          issueId: randomUUID(),
          runtime: "muse_code",
          logPath: shellLog,
          dirty: true,
        }),
        "skipped"
      );
      assert.equal(
        museCapabilitySafetyNetAfterSession({
          issueId: randomUUID(),
          runtime: "codex_local",
          logPath: bareLog,
          dirty: true,
        }),
        "skipped"
      );
      assert.equal(
        museCapabilitySafetyNetAfterSession({
          issueId: randomUUID(),
          runtime: "muse_code",
          logPath: bareLog,
          dirty: true,
        }),
        "skipped",
        "the confirmed version needs no verification"
      );
      assert.equal(
        museCapabilitySafetyNetAfterSession({
          issueId: randomUUID(),
          runtime: "muse_code",
          logPath: "/nonexistent/session.ndjson",
          dirty: true,
        }),
        "skipped"
      );
      assert.equal(calls.get(NEW), 1, "no safety-net probe fired");
      assert.equal(listHumanActionsByRequestId("muse_capability", museCapabilityRequestId(NEW, "missing")).length, 0);
      assert.equal(listHumanActionsByRequestId("muse_capability", museCapabilityRequestId(NEW, "unverified")).length, 0);
    } finally {
      restore();
    }
  });

  test("a version reported mid-probe is checked once, after the running probe, and the stale verdict is discarded", async () => {
    const LATER = "1.4.0-R4302.1";
    const calls: Array<{ version: string; model: string }> = [];
    const release = new Map<string, () => void>();
    setMuseCapabilityProbeForTests(
      (version, model) =>
        new Promise((resolve) => {
          calls.push({ version, model });
          release.set(version, () => resolve(version === NEW ? { status: "capable" } : { status: "missing", detail: "no shell" }));
        })
    );
    // Repair round 3: the mid-probe observer carries a DIFFERENT associated model (Spark)
    // than the running probe (Ember) — the chained check must launch with the observer's.
    museCapabilityIssues(NEW, undefined, { model: EMBER });
    assert.deepEqual(calls, [{ version: NEW, model: EMBER }]);
    // Muse updates again while NEW is still being probed: no second concurrent probe.
    const during = museCapabilityIssues(LATER, undefined, { model: SPARK });
    assert.match(during[0]!.message, new RegExp(`^Muse Code updated ${NEW} → ${LATER}: verifying`));
    museCapabilityIssues(LATER, undefined, { model: SPARK });
    assert.deepEqual(calls, [{ version: NEW, model: EMBER }]);
    // NEW's verdict lands after Muse moved on: discarded, and LATER is probed next (once),
    // launched with the queued observer's Spark — not the finished Ember probe's model.
    release.get(NEW)!();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [
      { version: NEW, model: EMBER },
      { version: LATER, model: SPARK },
    ]);
    let saved = JSON.parse(fs.readFileSync(STATE, "utf8"));
    assert.equal(saved.confirmedVersion, null);
    assert.equal(saved.lastChecked, null);
    assert.equal(saved.current.version, LATER);
    release.get(LATER)!();
    await settleMuseCapabilityCheckForTests();
    const settled = museCapabilityIssues(LATER);
    assert.match(settled[0]!.message, new RegExp(`^Muse Code updated ${NEW} → ${LATER}: developer sessions no longer get`));
    for (let i = 0; i < 3; i++) museCapabilityIssues(LATER);
    assert.equal(museCapabilityCheckInFlight(), false);
    assert.deepEqual(calls, [
      { version: NEW, model: EMBER },
      { version: LATER, model: SPARK },
    ]);
    saved = JSON.parse(fs.readFileSync(STATE, "utf8"));
    assert.equal(saved.lastChecked.version, LATER);
  });

  test("onSettled fires once the check lands so the caller can drop its health cache", async () => {
    stubProbe({ [NEW]: { status: "capable" } });
    let settled = 0;
    museCapabilityIssues(NEW, () => (settled += 1));
    await settleMuseCapabilityCheckForTests();
    await new Promise((r) => setImmediate(r));
    assert.equal(settled, 1);
  });

  // NOT-1191: the probe launches with the ASSOCIATED Muse developer profile's configured
  // model, resolved once and persisted verbatim; Ember confirms 1.5.0-R11039.1, a refused
  // model keeps the prior confirmed build and escalates naming the model (never a shell
  // regression), exhaustion stays bounded, and fixing access + the supported per-agent
  // recheck recovers it in-process. Unset falls back to Spark; changing the profile's
  // model re-arms the check.
  //
  // Test-budget inventory (docs/TESTING.md): this ticket adds ONE new top-level test
  // (+1 vs base, none removed) containing sequential sub-scenarios with state resets —
  // core lifecycle, competing-profile serialization + bounded alternating retries
  // (round 3), forced recheck supersedes ordinary pending (round 4), forced pending
  // preserved past exhaustion (round 5) — plus, elsewhere, one added fake-muse spawn in
  // each of two existing probe tests and one appended Muse route sub-scenario in
  // agents-recheck.test.ts. That exceeds the one-scenario unapproved allowance, so this
  // coverage rests on the approval recorded for NOT-1191: the ticket's acceptance
  // criteria require Ember selection, profile-change/unset coverage, the 1.5.0 confirm,
  // exhausted recovery via the supported recheck, and the named-model denial action;
  // review rounds 3-5 named the queueing/pending failure modes these sub-scenarios pin.
  // Whole-ticket added time ~0.5s (this test ~20ms stub-only + two added fake-muse
  // spawns ~390ms + route sub-scenario ~40-70ms), within the <=2s allowance.
  test("NOT-1191: associated-profile Ember probe confirms 1.5.0-R11039.1; refused model escalates by name and recovers via supported recheck", async () => {
    // Folded unit assertions: developer-model fallback, reviewer pin, refusal extraction.
    assert.equal(resolveMuseDeveloperModel(EMBER), EMBER);
    assert.equal(resolveMuseDeveloperModel(SPARK), SPARK);
    assert.equal(resolveMuseDeveloperModel(null), SPARK, "unset falls back to Spark");
    assert.equal(resolveMuseDeveloperModel(undefined), SPARK, "unset falls back to Spark");
    assert.equal(resolveMuseDeveloperModel("muse-ember-9.9"), SPARK, "unsupported falls back to Spark");
    assert.deepEqual([...allowedMuseModels("reviewer")], [SPARK], "reviewers stay pinned to Spark");
    const REFUSAL = `model ${EMBER} does not exist or you lack access`;
    assert.equal(extractModelAccessError(REFUSAL), REFUSAL);
    assert.equal(
      extractModelAccessError(
        JSON.stringify({ payload: { text: JSON.stringify({ output: "does not exist or you lack access\n" }) } })
      ),
      "does not exist or you lack access"
    );
    assert.equal(extractModelAccessError(`configured ${EMBER}, server confirmed ${SPARK}`), null);
    assert.equal(extractModelAccessError("probe session timed out"), null);

    const agentId = insertMuseAgent(EMBER);
    // A second, unrelated Muse profile edited later must never hijack this agent's probe.
    const otherAgentId = insertMuseAgent(SPARK);
    const launchedModels: string[] = [];
    let verdictNew: ProbeResult = { status: "model-access", detail: REFUSAL };
    try {
      assert.equal(resolveCapabilityProbeModel({ agentId }), EMBER, "associated profile's Ember wins");
      assert.equal(
        resolveCapabilityProbeModel({ model: null, agentId }),
        SPARK,
        "explicit unset uses the Spark fallback"
      );
      assert.equal(resolveCapabilityProbeModel(), SPARK, "no associated profile -> Spark fallback");
      assert.equal(resolveCapabilityProbeModel({ agentId: randomUUID() }), SPARK, "unknown profile -> Spark");

      setMuseCapabilityProbeForTests(async (version, model) => {
        launchedModels.push(model);
        return version === BUILD_OLD ? { status: "capable" } : verdictNew;
      });
      const readForAgent = async (version: string) => {
        museCapabilityIssues(version, undefined, { agentId });
        await settleMuseCapabilityCheckForTests();
        return museCapabilityIssues(version, undefined, { agentId });
      };
      await readForAgent(BUILD_OLD);
      assert.equal(launchedModels.at(-1), EMBER, "the baseline probe launched with Ember");

      const settled = await readForAgent(BUILD_NEW);
      assert.deepEqual(settled, [], "with a baseline, a refused model does not block admission");
      const refused = JSON.parse(fs.readFileSync(STATE, "utf8"));
      assert.equal(refused.confirmedVersion, BUILD_OLD, "the prior confirmed build is kept");
      assert.equal(refused.lastChecked.status, "model-access");
      assert.equal(refused.lastChecked.model, EMBER, "persisted evidence names Ember");
      assert.equal(launchedModels.at(-1), EMBER, "…exactly the model that launched (resolved once)");

      const issueId = makeIssue();
      const action = ensureMuseCapabilityEscalation(issueId);
      assert.ok(action, "a refused model raises a human action");
      assert.equal(action.actionType, "muse_capability");
      assert.equal(action.requestId, museCapabilityRequestId(BUILD_NEW, "model-access"));
      assert.match(action.reason, new RegExp(EMBER.replace(/\./g, "\\.")));
      assert.match(action.reason, /does not exist or you lack access/);
      assert.match(action.reason, /may be unavailable or this account may lack access/);
      assert.match(action.reason, /check the Muse developer profile's model selection/);
      assert.match(action.reason, new RegExp(`access to ${EMBER.replace(/\./g, "\\.")}`));
      assert.match(action.reason, /then re-check that profile \(Agents page → Re-check capacity/);
      assert.match(action.reason, new RegExp(`continues on the last confirmed baseline ${BUILD_OLD}`));
      assert.match(action.reason, /previously confirmed build is kept/);
      assert.match(action.reason, /not a Muse Code version regression/);
      assert.doesNotMatch(action.reason, /no longer get shell\/write access/);
      assert.doesNotMatch(action.reason, /lost developer/);
      assert.match(action.question, new RegExp(`requested model ${EMBER.replace(/\./g, "\\.")}`));
      assert.match(action.question, /model selection or this account's access/);
      assert.match(action.question, /Re-check capacity; no restart needed/);
      assert.deepEqual(JSON.parse(action.responseOptionsJson!), [
        { choice: "acknowledge", label: "Acknowledge — keep working on baseline" },
      ]);
      const evidence = JSON.parse(action.evidenceJson!);
      assert.equal(evidence.kind, "model-access");
      assert.equal(evidence.model, EMBER);
      assert.equal(evidence.version, BUILD_NEW);
      assert.equal(ensureMuseCapabilityEscalation(issueId)?.id, action.id, "deduped per version and kind");

      // Bounded retries to exhaustion (attempts 2 and 3), then ordinary reads stop probing.
      const newProbes = () =>
        launchedModels.length - 1; // minus the BUILD_OLD launch
      ageMuseCapabilityCheckForTests(61_000);
      await readForAgent(BUILD_NEW);
      ageMuseCapabilityCheckForTests(122_000);
      await readForAgent(BUILD_NEW);
      assert.equal(newProbes(), 3, "bounded retries: three attempts, then exhausted");
      assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 3);
      museCapabilityIssues(BUILD_NEW, undefined, { agentId });
      assert.equal(newProbes(), 3, "exhausted: ordinary reads never re-probe");

      // Operator fixes model access; the supported recheck (same force the per-agent
      // recheck-capacity route runs) forces a fresh probe past exhaustion, in-process.
      verdictNew = { status: "capable" };
      assert.equal(
        recheckMuseCapability(BUILD_NEW, undefined, { agentId }),
        true,
        "the recheck starts a probe past exhaustion"
      );
      await settleMuseCapabilityCheckForTests();
      assert.equal(newProbes(), 4);
      assert.equal(launchedModels.at(-1), EMBER, "recheck still launches the associated profile's Ember");
      const recovered = JSON.parse(fs.readFileSync(STATE, "utf8"));
      assert.equal(recovered.confirmedVersion, BUILD_NEW, "1.5.0-R11039.1 confirmed by the recheck");
      assert.equal(recovered.lastChecked.model, EMBER);
      assert.deepEqual(museCapabilityIssues(BUILD_NEW, undefined, { agentId }), []);
      // Unset fallback + profile-change re-arm, on fresh state with the same agent row.
      resetMuseCapabilityStateForTests();
      setMuseAgentModel(agentId, null);
      assert.equal(resolveCapabilityProbeModel({ agentId }), SPARK, "unset profile model -> Spark fallback");
      verdictNew = { status: "model-access", detail: `model ${SPARK} does not exist or you lack access` };
      const blocked = await readForAgent(BUILD_NEW);
      assert.deepEqual(blocked.map((i) => i.code), ["runtime_capability"], "no baseline: fail closed");
      assert.match(blocked[0]!.message, new RegExp(SPARK.replace(/\./g, "\\.")));
      assert.match(blocked[0]!.message, /Check the Muse developer profile's model selection/);
      assert.match(blocked[0]!.message, /Re-check capacity; no restart needed/);
      assert.doesNotMatch(blocked[0]!.message, /no longer get shell\/write access/);
      assert.equal(launchedModels.at(-1), SPARK, "unset launches Spark");
      assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.model, SPARK);

      setMuseAgentModel(agentId, EMBER);
      verdictNew = { status: "capable" };
      await readForAgent(BUILD_NEW);
      assert.equal(launchedModels.at(-1), EMBER, "changing this profile re-arms immediately with Ember");
      assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).confirmedVersion, BUILD_NEW);

      // Repair round 3 (folded into this scenario, stub-only): COMPETING profiles. The
      // Ember read launches; the Spark profile's concurrent read must queue its source
      // behind the in-flight probe (not be discarded), then launch with Spark once the
      // Ember probe is refused — no scheduling-dependent loss, no concurrent launches.
      resetMuseCapabilityStateForTests();
      launchedModels.length = 0;
      let releaseEmber!: () => void;
      setMuseCapabilityProbeForTests(async (_version, model) => {
        launchedModels.push(model);
        if (model === EMBER) await new Promise<void>((r) => (releaseEmber = r));
        return model === EMBER
          ? { status: "model-access" as const, detail: REFUSAL }
          : { status: "capable" as const };
      });
      museCapabilityIssues(BUILD_NEW, undefined, { agentId });
      museCapabilityIssues(BUILD_NEW, undefined, { agentId: otherAgentId });
      assert.deepEqual(launchedModels, [EMBER], "competing Spark read queues behind the Ember launch");
      releaseEmber();
      await settleMuseCapabilityCheckForTests();
      assert.deepEqual(launchedModels, [EMBER, SPARK], "queued Spark source launches after the Ember refusal");
      const queued = JSON.parse(fs.readFileSync(STATE, "utf8"));
      assert.equal(queued.confirmedVersion, BUILD_NEW);
      assert.equal(queued.lastChecked.model, SPARK, "the chained verdict names the queued profile's model");

      // …and alternating the two profiles past exhaustion launches nothing more: the
      // model-change re-arm is bounded by the same 3-attempt budget (no ping-pong).
      resetMuseCapabilityStateForTests();
      launchedModels.length = 0;
      setMuseCapabilityProbeForTests(async (_version, model) => {
        launchedModels.push(model);
        return { status: "model-access" as const, detail: `model ${model} does not exist or you lack access` };
      });
      for (const id of [agentId, otherAgentId, agentId, otherAgentId, agentId, otherAgentId]) {
        museCapabilityIssues(BUILD_NEW, undefined, { agentId: id });
        await settleMuseCapabilityCheckForTests();
      }
      assert.deepEqual(
        launchedModels,
        [EMBER, SPARK, EMBER],
        "alternating competing profiles stop at the bounded retry budget"
      );
      assert.equal(JSON.parse(fs.readFileSync(STATE, "utf8")).lastChecked.attempts, 3);

      // Repair round 5 (folded into this one scenario, stub-only — the ticket's only new
      // top-level test): a forced recheck supersedes a stale same-version pending model.
      // An Ember probe in flight with another Ember source queued must not swallow a
      // later forced recheck for a profile since changed to Spark, and a later ordinary
      // read must not downgrade that forced pending entry.
      {
        setMuseAgentModel(otherAgentId, EMBER);
        resetMuseCapabilityStateForTests();
        launchedModels.length = 0;
        let releaseFirst!: () => void;
        let firstCall = true;
        setMuseCapabilityProbeForTests(async (_version, model) => {
          launchedModels.push(model);
          if (firstCall) {
            firstCall = false;
            await new Promise<void>((r) => (releaseFirst = r));
            return { status: "model-access" as const, detail: REFUSAL };
          }
          return model === SPARK
            ? { status: "capable" as const }
            : { status: "model-access" as const, detail: REFUSAL };
        });
        museCapabilityIssues(BUILD_NEW, undefined, { agentId });
        museCapabilityIssues(BUILD_NEW, undefined, { agentId: otherAgentId });
        assert.deepEqual(launchedModels, [EMBER], "second Ember read queues behind the launch");
        assert.equal(museCapabilityCheckInFlight(), true);
        setMuseAgentModel(otherAgentId, SPARK);
        assert.equal(
          recheckMuseCapability(BUILD_NEW, undefined, { agentId: otherAgentId }),
          true,
          "forced recheck queues behind the in-flight Ember probe"
        );
        museCapabilityIssues(BUILD_NEW, undefined, { agentId });
        assert.deepEqual(launchedModels, [EMBER], "still serialized behind the first probe");
        releaseFirst();
        await settleMuseCapabilityCheckForTests();
        assert.deepEqual(
          launchedModels,
          [EMBER, SPARK],
          "chained forced probe launches the rechecking profile's Spark, not the stale pending Ember"
        );
        const saved = JSON.parse(fs.readFileSync(STATE, "utf8"));
        assert.equal(saved.lastChecked.model, SPARK, "persisted evidence names Spark");
        assert.equal(saved.lastChecked.status, "capable");
        assert.equal(saved.confirmedVersion, BUILD_NEW, "1.5.0-R11039.1 confirmed by the forced Spark probe");
      }

      // Repair round 5 (folded): an ORDINARY different-model pending entry is superseded
      // when a forced recheck matches the in-flight probe — the in-flight probe IS that
      // recheck, so no chained probe overwrites its evidence with another model's.
      {
        setMuseAgentModel(otherAgentId, SPARK);
        resetMuseCapabilityStateForTests();
        launchedModels.length = 0;
        let releaseFirst!: () => void;
        let firstCall = true;
        setMuseCapabilityProbeForTests(async (_version, model) => {
          launchedModels.push(model);
          if (firstCall) {
            firstCall = false;
            await new Promise<void>((r) => (releaseFirst = r));
            return { status: "model-access" as const, detail: REFUSAL };
          }
          return { status: "capable" as const };
        });
        museCapabilityIssues(BUILD_NEW, undefined, { agentId });
        museCapabilityIssues(BUILD_NEW, undefined, { agentId: otherAgentId });
        assert.deepEqual(launchedModels, [EMBER], "Spark source queues behind the Ember launch");
        assert.equal(museCapabilityCheckInFlight(), true);
        assert.equal(
          recheckMuseCapability(BUILD_NEW, undefined, { agentId }),
          true,
          "forced Ember recheck is served by the identical in-flight probe"
        );
        releaseFirst();
        await settleMuseCapabilityCheckForTests();
        assert.deepEqual(
          launchedModels,
          [EMBER],
          "no chained Spark probe overwrites the Ember recheck's evidence"
        );
        const saved = JSON.parse(fs.readFileSync(STATE, "utf8"));
        assert.equal(saved.lastChecked.model, EMBER, "persisted evidence names Ember");
        assert.equal(saved.lastChecked.status, "model-access");
      }

      // Repair round 5 (folded): a FORCED different-model pending entry is a distinct
      // operator recheck and must survive an identical-model forced recheck. Ember in
      // flight (its verdict exhausts the budget), Spark forced queued, then Ember forced
      // matching the in-flight probe: the Spark probe still runs afterwards — dropping
      // it would finish both route calls with no Spark evidence, and no ordinary Spark
      // read can re-arm an exhausted verdict.
      {
        setMuseAgentModel(otherAgentId, SPARK);
        resetMuseCapabilityStateForTests();
        launchedModels.length = 0;
        let releaseThird!: () => void;
        let emberCalls = 0;
        setMuseCapabilityProbeForTests(async (_version, model) => {
          launchedModels.push(model);
          if (model === SPARK) return { status: "capable" as const };
          emberCalls += 1;
          if (emberCalls === 3) await new Promise<void>((r) => (releaseThird = r));
          return {
            status: "model-access" as const,
            detail: `model ${model} does not exist or you lack access`,
          };
        });
        await readForAgent(BUILD_NEW);
        ageMuseCapabilityCheckForTests(61_000);
        await readForAgent(BUILD_NEW);
        ageMuseCapabilityCheckForTests(122_000);
        museCapabilityIssues(BUILD_NEW, undefined, { agentId });
        assert.deepEqual(launchedModels, [EMBER, EMBER, EMBER], "third Ember attempt in flight");
        assert.equal(museCapabilityCheckInFlight(), true);
        assert.equal(
          recheckMuseCapability(BUILD_NEW, undefined, { agentId: otherAgentId }),
          true,
          "forced Spark recheck queues behind the in-flight Ember probe"
        );
        assert.equal(
          recheckMuseCapability(BUILD_NEW, undefined, { agentId }),
          true,
          "forced Ember recheck is served by the identical in-flight probe"
        );
        releaseThird();
        await settleMuseCapabilityCheckForTests();
        assert.deepEqual(
          launchedModels,
          [EMBER, EMBER, EMBER, SPARK],
          "preserved forced Spark probe runs after the exhausted Ember refusal"
        );
        const saved = JSON.parse(fs.readFileSync(STATE, "utf8"));
        assert.equal(saved.lastChecked.model, SPARK, "persisted evidence names Spark");
        assert.equal(saved.lastChecked.status, "capable");
        assert.equal(saved.confirmedVersion, BUILD_NEW, "forced Spark probe confirms despite Ember exhaustion");
      }
    } finally {
      deleteAgentRow(agentId);
      deleteAgentRow(otherAgentId);
    }
  });

});

// The real probe: one developer-posture session against the fake Muse, always a fresh `muse exec`.
describe("defaultMuseCapabilityProbe (fake muse)", { concurrency: false }, () => {
  const FAKE_MUSE = FAKE_MUSE_PATH;

  // NOT-1191 (finding: runnable in the sandbox): this block must not listen() — sandboxed
  // CI/dev shells deny loopback listeners (EPERM), which cancelled every test here. The
  // probe's cheap pre-spawn deck-health gate is substituted via its `checkDeckHealth` hook
  // instead (production default unchanged); the fake muse never dials the deck, so no
  // server is needed. NOT-802 R1: the URLs the probe reads are registered test-owned.
  const deckApiUrl = "http://127.0.0.1:9";
  const DEAD_DECK_URL = "http://127.0.0.1:10";
  before(async () => {
    const { registerTestOwnedDeckUrl } = await import("../test-support/deck-isolation.js");
    registerTestOwnedDeckUrl(deckApiUrl);
    registerTestOwnedDeckUrl(DEAD_DECK_URL);
    // The probe hands the fake muse the derived MCP URL (API port - 1); it is never
    // dialed, but the R1 guard requires it declared (registration is by origin).
    const mcpPort = Number(new URL(deckApiUrl).port) - 1;
    registerTestOwnedDeckUrl(`http://127.0.0.1:${mcpPort}`);
  });

  /** The unreachable-deck URL: the substituted health gate reads it as down. */
  async function deadDeckApiUrl(): Promise<string> {
    return DEAD_DECK_URL;
  }

  // The probe binds a real listed deck and preflights it before spawning; there is no
  // live deck/MCP here, so tests substitute both steps (production defaults hit the live
  // `fetchDecks` + `verifyWorkerDeckConnection`). Overrides exercise the fail-closed paths.
  const PROBE_DECK_ID = "11111111-1111-4111-8111-111111111111";
  async function probeWith(
    scenario: string,
    extraEnv: Record<string, string> = {},
    opts: {
      timeoutMs?: number;
      version?: string;
      /** NOT-1191: exact probed model passed through the launch path (undefined = none). */
      model?: string | null;
      resolveModel?: () => string | null | Promise<string | null>;
      listDecks?: () => Promise<
        | { ok: true; decks: Array<{ id: string; name: string }> }
        | { ok: false; code: string; message: string }
      >;
      verifyDeck?: (args: { deckId: string; worktreePath: string }) => Promise<
        | { ok: true }
        | { ok: false; kind: "infra_failure" | "deck_unavailable"; reason: string }
      >;
    } = {}
  ): Promise<ProbeResult> {
    const env: Record<string, string> = {
      MUSE_CLI: FAKE_MUSE,
      FAKE_MUSE_SCENARIO: scenario,
      FAKE_MUSE_VERSION: opts.version ?? NEW,
      // NOT-278: the probe runs the deck-required exec lane without a database — the endpoint
      // comes from the env override and the credential from a fake API key on stdin. The
      // substituted health gate below passes for this URL, so the fake runs.
      AGENT_DECK_API_URL: deckApiUrl,
      META_API_KEY: "mk-test-fake-key-0123456789abcdef",
      ...extraEnv,
    };
    const keys = [...Object.keys(env)];
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    // NOT-802 R1: every Deck URL the probe reads must be declared test-owned,
    // including the dead-port URL (registration is a declaration, not a bind).
    const { registerTestOwnedDeckUrl } = await import("../test-support/deck-isolation.js");
    registerTestOwnedDeckUrl(env.AGENT_DECK_API_URL);
    Object.assign(process.env, env);
    // NOT-1191: no listener — the health gate is substituted: healthy unless this call
    // pointed the probe at the dead-deck URL.
    const checkDeckHealth = async () => env.AGENT_DECK_API_URL === deckApiUrl;
    try {
      const hooks = {
        timeoutMs: opts.timeoutMs,
        resolveModel: opts.resolveModel,
        checkDeckHealth,
        listDecks: opts.listDecks ?? (async () => ({ ok: true as const, decks: [{ id: PROBE_DECK_ID, name: "probe" }] })),
        verifyDeck: opts.verifyDeck ?? (async () => ({ ok: true as const })),
      };
      return opts.model !== undefined
        ? await defaultMuseCapabilityProbe(opts.version ?? NEW, opts.model, hooks)
        : await defaultMuseCapabilityProbe(opts.version ?? NEW, hooks);
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  }

  /** The `--model` value in the actual fake-muse launch record (exactly one per launch). */
  function recordedLaunchModel(recordPath: string): string {
    const argv = JSON.parse(fs.readFileSync(recordPath, "utf8")).argv as string[];
    assert.equal(
      argv.filter((a) => a === "--model" || a.startsWith("--model=")).length,
      1,
      "exactly one --model in the actual probe launch"
    );
    return argv[argv.indexOf("--model") + 1]!;
  }

  test("a session that runs its shell command is capable", async () => {
    // Repair round 3 (test-time budget): record the ACTUAL launch argv on this test's
    // one original spawn instead of spawning again for the default — no associated model
    // launches Spark. Exactly ONE added spawn remains here: the associated Ember profile
    // launching `--model muse-ember-1.1` against the incident build 1.5.0-R11039.1.
    // (Profile-changed-to-unset -> Spark is asserted via resolveCapabilityProbeModel on
    // the row below plus the default-launch argv above; the stub scenario covers the
    // launched-model sequence Ember -> Spark -> Ember without a fake binary.)
    const record = path.join(process.env.AGENT_DEALER_HOME!, `launch-default-${randomUUID()}.json`);
    assert.deepEqual(await probeWith("capability-shell", { FAKE_MUSE_RECORD: record }), { status: "capable" });
    assert.equal(recordedLaunchModel(record), SPARK, "no model -> Spark fallback in the actual launch");
    const agentId = insertMuseAgent(EMBER);
    try {
      const emberRecord = path.join(process.env.AGENT_DEALER_HOME!, `launch-ember-${randomUUID()}.json`);
      assert.deepEqual(
        await probeWith(
          "capability-shell",
          { FAKE_MUSE_RECORD: emberRecord },
          { model: resolveCapabilityProbeModel({ agentId }), version: BUILD_NEW }
        ),
        { status: "capable" },
        "1.5.0-R11039.1 capable with the associated Ember profile"
      );
      assert.equal(
        recordedLaunchModel(emberRecord),
        EMBER,
        "Ember configured -> muse-ember-1.1 in the actual launch"
      );
      setMuseAgentModel(agentId, null);
      assert.equal(resolveCapabilityProbeModel({ agentId }), SPARK, "profile changed to unset -> Spark fallback");
    } finally {
      deleteAgentRow(agentId);
    }
  });

  test("a session that completes without a shell call is missing shell/write", async () => {
    const result = await probeWith("capability-no-shell");
    assert.equal(result.status, "missing");
  });

  // NOT-641: the session completes cleanly but its tool output holds a bwrap sandbox
  // start failure — a host problem with that error text, never `missing` for the version.
  test("a session whose sandbox fails to start is host-sandbox with the bwrap line", async () => {
    const result = await probeWith("capability-sandbox-failure");
    assert.equal(result.status, "host-sandbox");
    assert.match(
      (result as { detail: string }).detail,
      /bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted/
    );
  });

  test("a session that fails to run at all is an error (could not verify), not missing", async () => {
    const result = await probeWith("auth");
    assert.equal(result.status, "error");
    // NOT-1191 (folded in; with the Ember launch above, the SECOND and last added
    // fake-binary spawn for this ticket — repair round 3 cut five down to two so the
    // added suite time stays within the ≤2s per-ticket budget): a refused requested
    // model classifies as model-access naming that model — never `missing`.
    const refused = await probeWith("capability-model-access", {}, { model: EMBER });
    assert.equal(refused.status, "model-access");
    assert.notEqual(refused.status, "missing");
    const detail = (refused as { detail: string }).detail;
    assert.match(detail, /does not exist or you lack access/);
    assert.match(detail, new RegExp(EMBER.replace(/\./g, "\\.")));
  });

  test("an unreachable deck fails closed before any model session is spent", async () => {
    // The fixture would succeed and record under this scenario — an absent record proves no
    // child ever spawned, so the deck outage cost a cheap health check, never a paid turn.
    const record = path.join(process.env.AGENT_DEALER_HOME!, `no-spawn-${randomUUID()}.json`);
    const result = await probeWith("capability-shell", {
      AGENT_DECK_API_URL: await deadDeckApiUrl(),
      FAKE_MUSE_RECORD: record,
    });
    assert.equal(result.status, "error");
    assert.match((result as { detail: string }).detail, /Agent Deck is unreachable/);
    assert.match((result as { detail: string }).detail, /no model session spent/);
    assert.equal(fs.existsSync(record), false, "no child spawned, so the fixture never recorded");
  });

  test("the probe binds the listed real deck id, never a synthetic one", async () => {
    const record = path.join(process.env.AGENT_DEALER_HOME!, `deck-id-${randomUUID()}.json`);
    const result = await probeWith("capability-shell", { FAKE_MUSE_RECORD: record });
    assert.deepEqual(result, { status: "capable" });
    const seen = JSON.parse(fs.readFileSync(record, "utf8")) as { settings: string };
    assert.match(seen.settings, new RegExp(PROBE_DECK_ID));
    assert.doesNotMatch(seen.settings, /00000000-0000-4000-a000-000000000000/);
  });

  test("a deck that responds but rejects the probe deck fails closed without a model session", async () => {
    const record = path.join(process.env.AGENT_DEALER_HOME!, `rejected-${randomUUID()}.json`);
    const result = await probeWith(
      "capability-shell",
      { FAKE_MUSE_RECORD: record },
      { verifyDeck: async () => ({ ok: false, kind: "infra_failure", reason: "get_bound_deck returned deck other, expected probe" }) }
    );
    assert.equal(result.status, "error");
    assert.match((result as { detail: string }).detail, /rejected probe deck/);
    assert.match((result as { detail: string }).detail, /no model session spent/);
    assert.equal(fs.existsSync(record), false, "no child spawned, so the fixture never recorded");
  });

  test("an empty deck list fails closed without a model session", async () => {
    const record = path.join(process.env.AGENT_DEALER_HOME!, `no-decks-${randomUUID()}.json`);
    const result = await probeWith(
      "capability-shell",
      { FAKE_MUSE_RECORD: record },
      { listDecks: async () => ({ ok: true, decks: [] }) }
    );
    assert.equal(result.status, "error");
    assert.match((result as { detail: string }).detail, /no decks/);
    assert.match((result as { detail: string }).detail, /no model session spent/);
    assert.equal(fs.existsSync(record), false, "no child spawned, so the fixture never recorded");
  });

  test("a session that ran the shell but then timed out is could-not-verify, never capable", async () => {
    const result = await probeWith("capability-shell-then-hang", {}, { timeoutMs: 1500 });
    assert.equal(result.status, "error");
    assert.match((result as { detail: string }).detail, /timed out/);
  });

  test("a session that ran the shell but then failed is could-not-verify, never capable", async () => {
    const result = await probeWith("capability-shell-then-fail");
    assert.equal(result.status, "error");
    assert.match((result as { detail: string }).detail, /probe session (failed|exited)/);
  });

  test("the probe never runs on the shared serve host (deck-enabled turns are always isolated exec)", async () => {
    const { getMuseCapacityHost, resetMuseCapacityHostForTests } = await import("../capacity/muse-host.js");
    await resetMuseCapacityHostForTests();
    let serveSpawns = 0;
    getMuseCapacityHost({
      spawnImpl: (() => {
        serveSpawns += 1;
        throw new Error("serve host must not be used by the capability probe");
      }) as never,
    });
    try {
      assert.deepEqual(await probeWith("capability-shell"), { status: "capable" });
      assert.equal(serveSpawns, 0);
    } finally {
      await resetMuseCapacityHostForTests();
    }
  });

  test("a binary that changes version during the probe is could-not-verify, not capable", async () => {
    const versionFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-ver-")), "version");
    fs.writeFileSync(versionFile, NEW);
    const result = await probeWith("capability-shell", {
      FAKE_MUSE_VERSION_FILE: versionFile,
      FAKE_MUSE_UPDATE_TO: "1.5.0-R5000.1",
    });
    assert.equal(result.status, "error");
    assert.match((result as { detail: string }).detail, /1\.5\.0-R5000\.1 after probing 1\.4\.0-R4161\.1/);
  });

});

// NOT-278: deck-enabled developer turns always run the isolated `muse exec` lane — the shared
// serve host cannot carry per-session deck/workspace identity, so no version check can route a
// session onto it. The capability gate still admits (or blocks) the on-disk binary; the lane is
// always exec.
describe("deck-enabled developer sessions always use the isolated exec lane", { concurrency: false }, () => {
  const FAKE_MUSE = FAKE_MUSE_PATH;

  /** One deck-enabled developer session while a serve host exists; returns host spawn attempts. */
  async function sessionBesideServeHost(): Promise<{ exitCode: number; serveSpawns: number }> {
    const { getMuseCapacityHost, resetMuseCapacityHostForTests } = await import("../capacity/muse-host.js");
    const { runMuseDeveloperSession } = await import("../coordinator/muse-spawn.js");
    const { getAgentDeckMcpUrl } = await import("./agent-deck.js");
    const testDeckMcpUrl = `${getAgentDeckMcpUrl().replace(/\/mcp\/?$/, "")}/mcp`;
    await resetMuseCapacityHostForTests();
    let serveSpawns = 0;
    getMuseCapacityHost({
      spawnImpl: (() => {
        serveSpawns += 1;
        throw new Error("serve host must not be used by a deck-enabled developer session");
      }) as never,
    });
    const execScratch = createMuseFixtureScratchDir(REPO_ROOT, ".dealer-muse-exec-");
    const dir = path.join(execScratch, "worktree");
    fs.mkdirSync(dir, { recursive: true });
    const configHome = path.join(execScratch, "operator-config");
    fs.mkdirSync(configHome, { recursive: true });
    const keys = ["MUSE_CLI", "FAKE_MUSE_SCENARIO", "META_API_KEY", "XDG_CONFIG_HOME"];
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      MUSE_CLI: FAKE_MUSE,
      FAKE_MUSE_SCENARIO: "success",
      META_API_KEY: "mk-test-fake-key-0123456789abcdef",
      XDG_CONFIG_HOME: configHome,
    });
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["init", "-q"], { cwd: dir });
      const run = await runMuseDeveloperSession({
        sessionId: randomUUID(),
        runtime: "muse_code",
        policy: {} as never,
        model: null,
        deckId: "00000000-0000-4000-a000-000000000099",
        agentDeckUrl: testDeckMcpUrl,
        prompt: "implement",
        cwd: dir,
        timeoutMs: 30_000,
        logPath: path.join(dir, "session.ndjson"),
      });
      return { exitCode: run.exitCode, serveSpawns };
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      await resetMuseCapacityHostForTests();
      fs.rmSync(execScratch, { recursive: true, force: true });
    }
  }

  test("the session runs on the exec lane and never touches the serve host", async () => {
    const { exitCode, serveSpawns } = await sessionBesideServeHost();
    assert.equal(exitCode, 0);
    assert.equal(serveSpawns, 0, "no serve-host spawn for a deck-enabled developer turn");
  });
});
