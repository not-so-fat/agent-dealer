// packages/server/src/capacity/live-probe.test.ts
//
// NOT-733: a stored cap is re-checked live before it is honored. Tri-state
// probes (available/capped/unknown) with account-switch invalidation,
// throttle + single-flight coalescing, mid-probe fencing, and a
// grace-bounded unknown-past-expiry path.
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Runtime } from "@agent-dealer/shared";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-liveprobe-"));

const { migrate } = await import("../db/index.js");
const {
  activeRuntimeCap,
  recordRuntimeAvailability,
  readRuntimeCapRow,
  clearAllRuntimeAvailability,
} = await import("../repository/runtime-availability.js");
const { clearAllCapacitySnapshots } = await import("../repository/runtime-capacity.js");
const { setAccountIdentityForTests, sanitizeAccountIdentity } = await import("./account-identity.js");
const {
  resolveRuntimeAvailability,
  availabilityBlocksRouting,
  probeFromKnownCapacitySnapshots,
  probeRuntimeCapacity,
  setLiveProbeForTests,
  resetLiveProbeStateForTests,
  unknownRecheckDelayMs,
  mapCodexReadToProbe,
  mapFreshPairToProbe,
  mapClaudeProbeToProbe,
  mapCursorBillingToProbe,
  mapMuseReadToProbe,
  probeCodexLiveCapacity,
  probeClaudeLiveCapacity,
  probeCursorLiveCapacity,
  probeMuseLiveCapacity,
} = await import("./live-probe.js");
import type { LiveProbeResult } from "./live-probe.js";

migrate();

const FAKE_CODEX = new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url).pathname;
const FAKE_MUSE = new URL("./fixtures/fake-muse-serve.mjs", import.meta.url).pathname;

const ENV_KEYS = [
  "AGENT_DEALER_LIVE_PROBE_INTERVAL_MS",
  "AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MS",
  "AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MAX_MS",
  "AGENT_DEALER_LIVE_PROBE_CAPPED_FALLBACK_MS",
  "AGENT_DEALER_CURSOR_INDIVIDUAL_CAPACITY",
  "AGENT_DEALER_CLAUDE_CACHE_FILE",
  "META_API_KEY",
  "AGENT_DEALER_SKIP_LIVE_PROBE",
] as const;
const savedEnv = new Map<string, string | undefined>();

function stubProbe(result: Partial<LiveProbeResult> & { status: LiveProbeResult["status"] }) {
  return () => ({
    accountId: "o***@example.com",
    resetAt: null,
    providerMessage: null,
    observedAt: new Date().toISOString(),
    ...result,
  });
}

function recordCap(
  runtime: Runtime,
  opts: { untilDeltaMs?: number; accountId?: string | null; reason?: string } = {}
): void {
  recordRuntimeAvailability({
    runtime,
    unavailableUntil: new Date(Date.now() + (opts.untilDeltaMs ?? 30 * 60_000)).toISOString(),
    reason: opts.reason ?? `${runtime} usage capped — synthetic cap`,
    accountId: opts.accountId === undefined ? "o***@example.com" : opts.accountId,
  });
}

beforeEach(async () => {
  for (const k of ENV_KEYS) savedEnv.set(k, process.env[k]);
  clearAllRuntimeAvailability();
  clearAllCapacitySnapshots();
  resetLiveProbeStateForTests();
  setLiveProbeForTests(null);
  // Default identities match recordCap() rows — ambient login files on the
  // test host must never trigger account-change invalidation.
  setAccountIdentityForTests({
    codex_local: "o***@example.com",
    claude_code: "o***@example.com",
    cursor_local: "o***@example.com",
    muse_code: "o***@example.com",
  });
  // The /usage probe re-reads the cache file — never the ambient login.
  process.env.AGENT_DEALER_CLAUDE_CACHE_FILE = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "dealer-liveprobe-claude-")),
    "absent.json"
  );
  const { resetMuseCapacityHostForTests } = await import("./muse-host.js");
  await resetMuseCapacityHostForTests();
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  setLiveProbeForTests(null);
  setAccountIdentityForTests(null);
  resetLiveProbeStateForTests();
  const { resetMuseCapacityHostForTests } = await import("./muse-host.js");
  await resetMuseCapacityHostForTests();
});

describe("live-probe resolve", { concurrency: false }, () => {
  test("no stored cap admits without probing", async () => {
    let calls = 0;
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "capped" })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(resolved.probed, false);
    assert.equal(calls, 0);
  });

  test("stored cap + available probe clears the row and admits", async () => {
    recordCap("codex_local");
    setLiveProbeForTests(stubProbe({ status: "available" }));
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(resolved.probed, true);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("stored cap + capped probe updates the row with the fresh reset", async () => {
    recordCap("codex_local", { untilDeltaMs: 30 * 60_000 });
    const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    setLiveProbeForTests(
      stubProbe({ status: "capped", resetAt, providerMessage: "primary window exhausted" })
    );
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, false);
    assert.equal(resolved.until, resetAt);
    assert.match(resolved.reason!, /primary window exhausted/);
    assert.equal(resolved.providerMessage, "primary window exhausted");
    assert.equal(readRuntimeCapRow("codex_local")?.unavailableUntil, resetAt);
  });

  test("stored cap + unknown probe honors the stored cap (never implies capacity)", async () => {
    recordCap("codex_local", { untilDeltaMs: 30 * 60_000, reason: "codex_local usage capped — stay" });
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "timed out" }));
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, false);
    assert.equal(resolved.reason, "codex_local usage capped — stay");
    assert.equal(resolved.probed, true);
    assert.equal(resolved.probe?.status, "unknown");
  });

  test("expired cap + available probe clears and admits (timed recheck)", async () => {
    recordCap("codex_local", { untilDeltaMs: -60_000 });
    setLiveProbeForTests(stubProbe({ status: "available" }));
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("expired cap + unknown probe re-defers short instead of admitting", async () => {
    process.env.AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MS = "60_000";
    recordCap("codex_local", { untilDeltaMs: -60_000 });
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "timed out" }));
    const before = Date.now();
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, false);
    assert.match(resolved.reason!, /re-checking shortly/);
    assert.equal(resolved.holdKind, "capacity_recheck");
    const untilMs = Date.parse(resolved.until!);
    assert.ok(untilMs > before && untilMs <= before + 65_000);
    // The short wait is durable and visible, not a silent in-memory hold.
    assert.equal(readRuntimeCapRow("codex_local")?.unavailableUntil, resolved.until);
  });

  test("NOT-789: expired verified cap + unknown renew preserves provider evidence", async () => {
    const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const observedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() - 60_000).toISOString(),
      reason: "codex_local usage capped — primary window exhausted",
      providerResetAt: resetAt,
      providerMessage: "primary window exhausted",
      accountId: "o***@example.com",
      observedAt,
    });
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "timed out" }));
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, false);
    assert.equal(resolved.holdKind, "capacity_recheck");
    const row = readRuntimeCapRow("codex_local");
    assert.equal(row?.providerMessage, "primary window exhausted");
    assert.equal(row?.providerResetAt, resetAt);
    assert.equal(row?.observedAt, observedAt);
  });

  test("NOT-789: provider reset elapsed + unknown admits without re-arming a cap", async () => {
    const resetAt = new Date(Date.now() - 60_000).toISOString();
    recordRuntimeAvailability({
      runtime: "muse_code",
      unavailableUntil: new Date(Date.now() - 60_000).toISOString(),
      reason: "muse_code usage capped — muse weekly window exhausted",
      providerResetAt: resetAt,
      providerMessage: "muse weekly window exhausted",
      accountId: "o***@example.com",
    });
    setLiveProbeForTests(
      stubProbe({ status: "unknown", providerMessage: "no muse capacity observation on this host" })
    );
    const resolved = await resolveRuntimeAvailability("muse_code");
    assert.equal(resolved.available, true);
    assert.equal(readRuntimeCapRow("muse_code"), null);
  });

  test("NOT-789: fresh muse snapshots clear an expired cap when the free gate probe is unknown", async () => {
    const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
    const now = Date.now();
    const freshUntil = new Date(now + 3600_000).toISOString();
    const reset = new Date(now + 7 * 24 * 3600_000).toISOString();
    const observedAt = new Date(now - 45 * 60_000).toISOString();
    setAccountIdentityForTests({ muse_code: "operator@example.com" });
    recordCap("muse_code", {
      untilDeltaMs: -60_000,
      reason: "muse_code usage capped — synthetic",
    });
    recordCapacitySnapshots("muse_code", [
      {
        windowKey: "rolling_all_models",
        providerBucket: "all_models",
        displayLabel: "5H",
        remainingPercent: 99,
        observedAt,
        freshUntil,
        resetAt: reset,
        source: "supported_protocol",
        evidenceRef: "muse-serve:usage/read",
        criticalRole: "five_hour",
        accountId: "operator@example.com",
      },
      {
        windowKey: "weekly_all_models",
        providerBucket: "all_models",
        displayLabel: "1W",
        remainingPercent: 98,
        observedAt,
        freshUntil,
        resetAt: reset,
        source: "supported_protocol",
        evidenceRef: "muse-serve:usage/read",
        criticalRole: "weekly",
        accountId: "operator@example.com",
      },
    ]);
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "no muse capacity observation on this host" }));
    const resolved = await resolveRuntimeAvailability("muse_code");
    assert.equal(resolved.available, true);
    assert.equal(readRuntimeCapRow("muse_code"), null);
    assert.equal(resolved.capObservationSource, "muse-serve:usage/read");
    assert.equal(resolved.observedAt, observedAt);
  });

  test("NOT-789: snapshot evidence paths are not exposed as observation sources", async () => {
    const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
    const now = Date.now();
    const freshUntil = new Date(now + 3600_000).toISOString();
    const reset = new Date(now + 7 * 24 * 3600_000).toISOString();
    setAccountIdentityForTests({ muse_code: "operator@example.com" });
    recordCapacitySnapshots("muse_code", [
      {
        windowKey: "rolling_all_models",
        providerBucket: "all_models",
        displayLabel: "5H",
        remainingPercent: 99,
        observedAt: new Date(now).toISOString(),
        freshUntil,
        resetAt: reset,
        source: "supported_protocol",
        evidenceRef: "/var/log/dealer/muse-probe-9f3a.jsonl",
        criticalRole: "five_hour",
        accountId: "operator@example.com",
      },
      {
        windowKey: "weekly_all_models",
        providerBucket: "all_models",
        displayLabel: "1W",
        remainingPercent: 98,
        observedAt: new Date(now).toISOString(),
        freshUntil,
        resetAt: reset,
        source: "supported_protocol",
        evidenceRef: "/var/log/dealer/muse-probe-9f3a.jsonl",
        criticalRole: "weekly",
        accountId: "operator@example.com",
      },
    ]);
    const fromSnapshots = probeFromKnownCapacitySnapshots("muse_code", now);
    assert.ok(fromSnapshots);
    assert.equal(fromSnapshots!.observationSource, "supported_protocol");
  });

  test("NOT-789: repeated unknown renewals preserve provider evidence", async () => {
    const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const observedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() - 60_000).toISOString(),
      reason: "codex_local usage capped — primary window exhausted",
      providerResetAt: resetAt,
      providerMessage: "primary window exhausted",
      accountId: "o***@example.com",
      observedAt,
    });
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "timed out" }));
    await resolveRuntimeAvailability("codex_local");
    const afterFirst = readRuntimeCapRow("codex_local")!;
    assert.match(afterFirst.reason, /re-checking shortly/);
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() - 60_000).toISOString(),
      reason: afterFirst.reason,
      providerResetAt: afterFirst.providerResetAt,
      providerMessage: afterFirst.providerMessage,
      accountId: afterFirst.accountId,
      observedAt: afterFirst.observedAt,
    });
    await resolveRuntimeAvailability("codex_local");
    const afterSecond = readRuntimeCapRow("codex_local");
    assert.equal(afterSecond?.providerMessage, "primary window exhausted");
    assert.equal(afterSecond?.providerResetAt, resetAt);
    assert.equal(afterSecond?.observedAt, observedAt);
  });

  test("NOT-789: snapshot pair tagged for another account does not clear the hold", async () => {
    const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
    const now = Date.now();
    const freshUntil = new Date(now + 3600_000).toISOString();
    setAccountIdentityForTests({ muse_code: "operator@example.com" });
    recordCap("muse_code", {
      untilDeltaMs: -60_000,
      reason: "muse_code usage capped — synthetic",
    });
    recordCapacitySnapshots("muse_code", [
      {
        windowKey: "rolling_all_models",
        providerBucket: "all_models",
        displayLabel: "5H",
        remainingPercent: 99,
        observedAt: new Date(now).toISOString(),
        freshUntil,
        source: "supported_protocol",
        criticalRole: "five_hour",
        accountId: "other@example.com",
      },
      {
        windowKey: "weekly_all_models",
        providerBucket: "all_models",
        displayLabel: "1W",
        remainingPercent: 98,
        observedAt: new Date(now).toISOString(),
        freshUntil,
        source: "supported_protocol",
        criticalRole: "weekly",
        accountId: "other@example.com",
      },
    ]);
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "no muse capacity observation on this host" }));
    const resolved = await resolveRuntimeAvailability("muse_code");
    assert.equal(resolved.available, false);
    assert.ok(readRuntimeCapRow("muse_code"));
  });

  test("NOT-789: stale fallback snapshots do not clear an expired verified cap", async () => {
    const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
    const now = Date.now();
    const staleFreshUntil = new Date(now - 60_000).toISOString();
    const resetAt = new Date(now + 2 * 3600_000).toISOString();
    setAccountIdentityForTests({ muse_code: "operator@example.com" });
    recordRuntimeAvailability({
      runtime: "muse_code",
      unavailableUntil: new Date(now - 60_000).toISOString(),
      reason: "muse_code usage capped — muse weekly window exhausted",
      providerResetAt: resetAt,
      providerMessage: "muse weekly window exhausted",
      accountId: "operator@example.com",
      observedAt: new Date(now - 3 * 3600_000).toISOString(),
    });
    recordCapacitySnapshots("muse_code", [
      {
        windowKey: "rolling_all_models",
        providerBucket: "all_models",
        displayLabel: "5H",
        remainingPercent: 99,
        observedAt: new Date(now - 2 * 3600_000).toISOString(),
        freshUntil: staleFreshUntil,
        resetAt,
        source: "supported_protocol",
        evidenceRef: "muse-serve:usage/read",
        criticalRole: "five_hour",
        accountId: "operator@example.com",
      },
      {
        windowKey: "weekly_all_models",
        providerBucket: "all_models",
        displayLabel: "1W",
        remainingPercent: 98,
        observedAt: new Date(now - 2 * 3600_000).toISOString(),
        freshUntil: staleFreshUntil,
        resetAt,
        source: "supported_protocol",
        evidenceRef: "muse-serve:usage/read",
        criticalRole: "weekly",
        accountId: "operator@example.com",
      },
    ]);
    assert.equal(probeFromKnownCapacitySnapshots("muse_code", now), null);
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "no muse capacity observation on this host" }));
    const resolved = await resolveRuntimeAvailability("muse_code");
    assert.equal(resolved.available, false);
    assert.equal(resolved.holdKind, "capacity_recheck");
    assert.equal(resolved.providerMessage, "muse weekly window exhausted");
    assert.equal(resolved.providerResetAt, resetAt);
    assert.equal(availabilityBlocksRouting(resolved), false);
    assert.ok(readRuntimeCapRow("muse_code"));
  });

  test("NOT-789: older positive fallback snapshots do not clear a newer verified cap", async () => {
    const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
    const now = Date.now();
    const capObservedAt = new Date(now - 30 * 60_000).toISOString();
    const snapObservedAt = new Date(now - 2 * 3600_000).toISOString();
    const freshUntil = new Date(now + 3600_000).toISOString();
    const resetAt = new Date(now + 7 * 24 * 3600_000).toISOString();
    setAccountIdentityForTests({ muse_code: "operator@example.com" });
    recordRuntimeAvailability({
      runtime: "muse_code",
      unavailableUntil: new Date(now + 2 * 3600_000).toISOString(),
      reason: "muse_code usage capped — muse weekly window exhausted",
      providerResetAt: resetAt,
      providerMessage: "muse weekly window exhausted",
      accountId: "operator@example.com",
      observedAt: capObservedAt,
    });
    recordCapacitySnapshots("muse_code", [
      {
        windowKey: "rolling_all_models",
        providerBucket: "all_models",
        displayLabel: "5H",
        remainingPercent: 99,
        observedAt: snapObservedAt,
        freshUntil,
        resetAt,
        source: "supported_protocol",
        evidenceRef: "muse-serve:usage/read",
        criticalRole: "five_hour",
        accountId: "operator@example.com",
      },
      {
        windowKey: "weekly_all_models",
        providerBucket: "all_models",
        displayLabel: "1W",
        remainingPercent: 98,
        observedAt: snapObservedAt,
        freshUntil,
        resetAt,
        source: "supported_protocol",
        evidenceRef: "muse-serve:usage/read",
        criticalRole: "weekly",
        accountId: "operator@example.com",
      },
    ]);
    const { getMuseCapacityHost } = await import("./muse-host.js");
    getMuseCapacityHost({
      command: process.execPath,
      args: [FAKE_MUSE],
      env: { ...process.env, META_API_KEY: "test-fake-key", FAKE_MSP_MODE: "missing" },
      timeoutMs: 10_000,
    });
    delete process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
    assert.equal((await probeMuseLiveCapacity({ nowMs: now })).fromStoredSnapshots, true);
    const resolved = await resolveRuntimeAvailability("muse_code", { nowMs: now });
    assert.equal(resolved.available, false);
    assert.equal(resolved.holdKind, "verified_cap");
    assert.equal(availabilityBlocksRouting(resolved), true);
    assert.equal(resolved.providerMessage, "muse weekly window exhausted");
    assert.ok(readRuntimeCapRow("muse_code"));
  });

  test("NOT-789: legacy stored observation source paths are stripped at resolve egress", async () => {
    const legacyPath = "/var/log/dealer/muse-probe-9f3a.jsonl";
    const now = Date.now();
    setAccountIdentityForTests({ muse_code: "operator@example.com" });
    recordRuntimeAvailability({
      runtime: "muse_code",
      unavailableUntil: new Date(now + 3600_000).toISOString(),
      reason: "muse_code usage capped — quota exceeded",
      providerMessage: "quota exceeded",
      accountId: "operator@example.com",
      capObservationSource: legacyPath,
    });
    assert.equal(readRuntimeCapRow("muse_code")?.capObservationSource, legacyPath);
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "timed out" }));
    const resolved = await resolveRuntimeAvailability("muse_code", { nowMs: now });
    assert.equal(resolved.available, false);
    assert.equal(resolved.capObservationSource, null);
  });

  test("round 3: a capacity-snapshot poll hides but never deletes an expired cap", async () => {
    const { getRuntimeCapacitySnapshot } = await import("./service.js");
    const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
    const now = Date.now();
    recordCap("codex_local", { untilDeltaMs: -60_000 });
    recordCapacitySnapshots("codex_local", [
      {
        windowKey: "five_hour",
        providerBucket: "all_models",
        displayLabel: "5H",
        remainingPercent: 50,
        observedAt: new Date(now).toISOString(),
        source: "supported_protocol",
      },
    ]);
    // The UI poll path: overlay hides, the observation row survives.
    assert.equal(activeRuntimeCap("codex_local", now), null);
    assert.ok(readRuntimeCapRow("codex_local"), "activeRuntimeCap must not delete the expired row");
    const snap = getRuntimeCapacitySnapshot(now);
    assert.equal(snap.runtimes.find((r) => r.runtime === "codex_local")?.activeCap, null);
    assert.ok(readRuntimeCapRow("codex_local"), "getRuntimeCapacitySnapshot must not delete the expired row");
    // And the next admission/resume still re-probes instead of admitting on elapsed time.
    let calls = 0;
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "unknown", providerMessage: "timed out" })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(calls, 1, "expired row re-probes after the poll — time alone never admits");
    assert.equal(resolved.available, false);
    assert.equal(availabilityBlocksRouting(resolved), false, "recheck must not park routing");
  });

  test("sustained unknown past expiry keeps recheck state but does not block routing", async () => {
    process.env.AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MS = "1000";
    process.env.AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MAX_MS = "3000";
    assert.equal(unknownRecheckDelayMs(1), 1000);
    assert.equal(unknownRecheckDelayMs(2), 2000);
    assert.equal(unknownRecheckDelayMs(3), 3000);
    assert.equal(unknownRecheckDelayMs(30), 3000);
    recordCap("cursor_local", { untilDeltaMs: -60_000 });
    setLiveProbeForTests(stubProbe({ status: "unknown" }));
    // Each short re-check expires before the next resolve, so every resolve
    // re-probes (expiry bypasses the throttle) — and every one must hold.
    let now = Date.now();
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      const resolved = await resolveRuntimeAvailability("cursor_local", { nowMs: now });
      assert.equal(resolved.available, false, `unknown #${i + 1} keeps a stored recheck wait`);
      assert.equal(availabilityBlocksRouting(resolved), false, `unknown #${i + 1} must not block routing`);
      assert.match(resolved.reason!, /re-checking shortly/);
      const untilMs = Date.parse(resolved.until!);
      delays.push(untilMs - now);
      assert.equal(readRuntimeCapRow("cursor_local")?.unavailableUntil, resolved.until);
      now = untilMs + 1;
    }
    assert.deepEqual(delays, [1000, 2000, 3000, 3000, 3000, 3000, 3000, 3000]);
    assert.ok(readRuntimeCapRow("cursor_local"), "the wait is still stored after sustained unknown");
  });

  test("account change invalidates the old cap without probing", async () => {
    recordCap("codex_local", { accountId: "o***@old.example" });
    setAccountIdentityForTests({ codex_local: "n***@new.example" });
    let calls = 0;
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "capped" })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(calls, 0);
    assert.match(resolved.providerMessage!, /account changed/);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("distinct emails sharing a masked label do not inherit each other's cap", async () => {
    assert.equal(
      sanitizeAccountIdentity("operator@example.com"),
      sanitizeAccountIdentity("other@example.com"),
      "the masked labels collide — the keys must not"
    );
    recordCap("codex_local", { accountId: "operator@example.com" });
    setAccountIdentityForTests({ codex_local: "other@example.com" });
    let calls = 0;
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "capped" })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(calls, 0);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("forced recheck with no stored cap records a live capped verdict", async () => {
    setAccountIdentityForTests({ codex_local: "operator@example.com" });
    let calls = 0;
    const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const observedAt = "2026-12-08T01:09:31.000Z";
    const observationSource = "muse-serve:usage/read";
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({
        status: "capped",
        resetAt,
        providerMessage: "fresh cap",
        observedAt,
        observationSource,
      })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local", { force: true });
    assert.equal(calls, 1);
    assert.equal(resolved.available, false);
    assert.equal(resolved.probed, true);
    assert.equal(resolved.probe?.status, "capped");
    assert.equal(resolved.until, resetAt);
    // The row persists the stable key; the surface shows the masked label.
    const row = readRuntimeCapRow("codex_local");
    assert.equal(row?.accountId, "operator@example.com");
    assert.equal(resolved.accountId, "o***@example.com");
    assert.equal(row?.observedAt, observedAt);
    assert.equal(row?.capObservationSource, observationSource);
    assert.equal(resolved.capObservationSource, observationSource);
    assert.equal(resolved.observedAt, observedAt);
  });

  test("forced recheck with no stored cap reports available without writing", async () => {
    setAccountIdentityForTests({ codex_local: "operator@example.com" });
    let calls = 0;
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "available", accountId: "o***@example.com" })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local", { force: true });
    assert.equal(calls, 1);
    assert.equal(resolved.available, true);
    assert.equal(resolved.probed, true);
    assert.equal(resolved.probe?.status, "available");
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("forced recheck with no stored cap reports unknown without opening a wait", async () => {
    setAccountIdentityForTests({ cursor_local: "operator@example.com" });
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "timed out" }));
    const resolved = await resolveRuntimeAvailability("cursor_local", { force: true });
    assert.equal(resolved.available, true);
    assert.equal(resolved.probed, true);
    assert.equal(resolved.probe?.status, "unknown");
    assert.equal(resolved.providerMessage, "timed out");
    assert.equal(readRuntimeCapRow("cursor_local"), null);
  });

  test("forced recheck after an account switch probes the new account", async () => {
    recordCap("codex_local", { accountId: "operator@example.com" });
    setAccountIdentityForTests({ codex_local: "other@example.com" });
    // New account is capped too: the fresh verdict records a new row for it.
    let calls = 0;
    const resetAt = new Date(Date.now() + 3600_000).toISOString();
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "capped", resetAt, providerMessage: "new account capped" })();
    });
    const capped = await resolveRuntimeAvailability("codex_local", { force: true });
    assert.equal(calls, 1, "forced recheck probes even after invalidation");
    assert.equal(capped.available, false);
    assert.equal(capped.until, resetAt);
    assert.equal(readRuntimeCapRow("codex_local")?.accountId, "other@example.com");
    assert.equal(capped.accountId, "o***@example.com");
    // New account has capacity: the probe clears.
    resetLiveProbeStateForTests();
    setLiveProbeForTests(stubProbe({ status: "available", accountId: "o***@example.com" }));
    const cleared = await resolveRuntimeAvailability("codex_local", { force: true });
    assert.equal(cleared.available, true);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("forced recheck after an account switch reports unknown without a new wait", async () => {
    recordCap("codex_local", { accountId: "operator@example.com" });
    setAccountIdentityForTests({ codex_local: "other@example.com" });
    setLiveProbeForTests(stubProbe({ status: "unknown", providerMessage: "timed out" }));
    const resolved = await resolveRuntimeAvailability("codex_local", { force: true });
    assert.equal(resolved.probed, true);
    assert.equal(resolved.probe?.status, "unknown");
    assert.equal(resolved.available, true);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("unknown identity never invalidates — the probe decides", async () => {
    // Stored cap with no account: a current identity must not clear it.
    recordCap("claude_code", { accountId: null });
    setAccountIdentityForTests({ claude_code: "c***@example.com" });
    setLiveProbeForTests(stubProbe({ status: "capped", resetAt: new Date(Date.now() + 3600_000).toISOString() }));
    assert.equal((await resolveRuntimeAvailability("claude_code")).available, false);
    // Current identity unknown: probe-available still clears.
    resetLiveProbeStateForTests();
    setAccountIdentityForTests({ claude_code: null });
    setLiveProbeForTests(stubProbe({ status: "available", accountId: null }));
    assert.equal((await resolveRuntimeAvailability("claude_code")).available, true);
  });

  test("non-forced probes throttle; forced re-checks always probe", async () => {
    recordCap("codex_local");
    let calls = 0;
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "unknown" })();
    });
    const first = await resolveRuntimeAvailability("codex_local");
    assert.equal(first.probed, true);
    const second = await resolveRuntimeAvailability("codex_local");
    assert.equal(second.probed, false);
    assert.equal(calls, 1);
    const forced = await resolveRuntimeAvailability("codex_local", { force: true });
    assert.equal(forced.probed, true);
    assert.equal(calls, 2);
  });

  test("overlapping probes coalesce onto one flight", async () => {
    let calls = 0;
    let release!: (v: LiveProbeResult) => void;
    const gate = new Promise<LiveProbeResult>((resolve) => {
      release = resolve;
    });
    setLiveProbeForTests(() => {
      calls += 1;
      return gate;
    });
    const a = probeRuntimeCapacity("muse_code");
    const b = probeRuntimeCapacity("muse_code");
    release(stubProbe({ status: "available" })());
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(calls, 1);
    assert.deepEqual(ra, rb);
  });

  test("forced recheck after account switch does not share the old account's in-flight cap probe", async () => {
    setAccountIdentityForTests({ codex_local: "old@example.com" });
    recordCap("codex_local", { accountId: "old@example.com" });
    let calls = 0;
    let releaseOld!: (result: LiveProbeResult) => void;
    const oldResult = new Promise<LiveProbeResult>((resolve) => {
      releaseOld = resolve;
    });
    setLiveProbeForTests(() => {
      calls += 1;
      return calls === 1 ? oldResult : stubProbe({ status: "available" })();
    });

    const oldProbe = probeRuntimeCapacity("codex_local");
    setAccountIdentityForTests({ codex_local: "other@example.com" });
    const recheck = resolveRuntimeAvailability("codex_local", { force: true });
    releaseOld(stubProbe({ status: "capped" })());
    const [old, fresh] = await Promise.all([oldProbe, recheck]);

    assert.equal(calls, 2);
    assert.equal(old.status, "unknown");
    assert.equal(fresh.probe?.status, "available");
    assert.equal(fresh.available, true);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("a newer cap recorded mid-probe discards the stale available verdict", async () => {
    recordCap("codex_local", { untilDeltaMs: 30 * 60_000, reason: "codex_local usage capped — old" });
    setLiveProbeForTests(() => {
      recordCap("codex_local", { untilDeltaMs: 60 * 60_000, reason: "codex_local usage capped — new" });
      return stubProbe({ status: "available" })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, false);
    assert.match(resolved.reason!, /new/);
  });

  test("an account change mid-probe discards the stale capped verdict", async () => {
    recordCap("codex_local", { accountId: "o***@old.example" });
    setAccountIdentityForTests({ codex_local: "o***@old.example" });
    setLiveProbeForTests(() => {
      setAccountIdentityForTests({ codex_local: "n***@new.example" });
      return stubProbe({ status: "capped", resetAt: new Date(Date.now() + 3600_000).toISOString() })();
    });
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("account invalidation applies consistently to every runtime", async () => {
    const runtimes: Runtime[] = ["codex_local", "claude_code", "cursor_local", "muse_code"];
    for (const runtime of runtimes) {
      recordCap(runtime, { accountId: "o***@old.example" });
    }
    setAccountIdentityForTests({
      codex_local: "n***@new.example",
      claude_code: "n***@new.example",
      cursor_local: "n***@new.example",
      muse_code: "n***@new.example",
    });
    let calls = 0;
    setLiveProbeForTests(() => {
      calls += 1;
      return stubProbe({ status: "capped" })();
    });
    for (const runtime of runtimes) {
      const resolved = await resolveRuntimeAvailability(runtime);
      assert.equal(resolved.available, true, `${runtime} invalidates on account change`);
      assert.equal(readRuntimeCapRow(runtime), null, `${runtime} row cleared`);
    }
    assert.equal(calls, 0);
  });

  // NOT-1185 stored-cap recheck path: the stubbed live probe is the real
  // Codex mapper over a single-window read, so these prove the resolve
  // gate clears (or keeps) the stored row on that exact verdict.
  function codexSingleWindowProbe(windows: Array<Record<string, unknown>>) {
    return () =>
      mapCodexReadToProbe(
        {
          windows: windows.map((w) => ({
            windowKey: "w",
            providerBucket: "secondary",
            providerLabel: "secondary",
            source: "supported_protocol",
            observedAt: new Date().toISOString(),
            ...w,
          })) as never,
          unavailable: [],
        },
        "o***@example.com",
        Date.now()
      );
  }

  test("NOT-1185: stored codex cap clears on a fresh weekly-only recheck", async () => {
    recordCap("codex_local");
    setLiveProbeForTests(
      codexSingleWindowProbe([{ usedPercent: 0, durationMinutes: 10080, criticalRole: "weekly" }])
    );
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(resolved.probed, true);
    assert.equal(resolved.probe?.status, "available");
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("NOT-1185: stored codex cap clears on a fresh five-hour-only recheck", async () => {
    recordCap("codex_local");
    setLiveProbeForTests(
      codexSingleWindowProbe([{ usedPercent: 10, durationMinutes: 300, criticalRole: "five_hour" }])
    );
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, true);
    assert.equal(resolved.probed, true);
    assert.equal(resolved.probe?.status, "available");
    assert.equal(readRuntimeCapRow("codex_local"), null);
  });

  test("NOT-1185: exhausted single-window recheck keeps the cap with the fresh reset", async () => {
    const resetAt = new Date(Date.now() + 6 * 24 * 3600_000).toISOString();
    recordCap("codex_local", { untilDeltaMs: 30 * 60_000 });
    setLiveProbeForTests(
      codexSingleWindowProbe([{ usedPercent: 100, durationMinutes: 10080, criticalRole: "weekly", resetAt }])
    );
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, false);
    assert.equal(resolved.probe?.status, "capped");
    assert.equal(resolved.until, resetAt);
    assert.match(resolved.reason!, /codex weekly window exhausted/);
    assert.equal(readRuntimeCapRow("codex_local")?.unavailableUntil, resetAt);
  });

  test("NOT-1185: stale-only single-window recheck cannot clear the stored cap", async () => {
    recordCap("codex_local", { untilDeltaMs: 30 * 60_000, reason: "codex_local usage capped — stay" });
    setLiveProbeForTests(
      codexSingleWindowProbe([
        {
          usedPercent: 0,
          durationMinutes: 10080,
          criticalRole: "weekly",
          observedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
        },
      ])
    );
    const resolved = await resolveRuntimeAvailability("codex_local");
    assert.equal(resolved.available, false);
    assert.equal(resolved.probe?.status, "unknown");
    assert.equal(resolved.reason, "codex_local usage capped — stay");
    assert.ok(readRuntimeCapRow("codex_local"), "stale evidence must not clear the row");
  });
});

describe("live-probe mappers", { concurrency: false }, () => {
  const NOW = Date.now();
  const RESET = new Date(NOW + 3600_000).toISOString();

  function codexWindow(over: Record<string, unknown>) {
    return {
      windowKey: "w",
      providerBucket: "primary",
      providerLabel: "primary",
      source: "supported_protocol",
      ...over,
    } as never;
  }

  test("codex: exhausted critical window caps with its reset and no raw bucket identifier", () => {
    const opaqueBucket = "synthetic-secret-bucket";
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({ providerBucket: opaqueBucket, usedPercent: 100, resetAt: RESET, criticalRole: "five_hour" }),
          codexWindow({ providerBucket: "secondary", usedPercent: 12, resetAt: RESET, criticalRole: "weekly" }),
        ],
        unavailable: [],
      },
      "o***@example.com",
      NOW
    );
    assert.equal(out.status, "capped");
    assert.equal(out.resetAt, RESET);
    assert.equal(out.providerMessage, `codex 5-hour window exhausted — resets ${RESET}`);
    assert.ok(!out.providerMessage!.includes(opaqueBucket));
  });

  test("codex: headroom on every critical window is available", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({ providerBucket: "primary", usedPercent: 40, resetAt: RESET, criticalRole: "five_hour" }),
          codexWindow({ providerBucket: "secondary", usedFraction: 0.125, resetAt: RESET, criticalRole: "weekly" }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "available");
  });

  test("codex: exhausted non-critical bucket does not cap a healthy critical pair", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({ providerBucket: "primary", usedPercent: 40, criticalRole: "five_hour" }),
          codexWindow({ providerBucket: "secondary", usedPercent: 12, criticalRole: "weekly" }),
          codexWindow({ providerBucket: "extra/primary", usedPercent: 100, criticalRole: null }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "available");
  });

  test("codex: no windows is unknown, never available", () => {
    const out = mapCodexReadToProbe(
      { windows: [], unavailable: [{ windowKey: "s", providerBucket: "a", providerLabel: "a", reason: "missing" }] },
      null,
      NOW
    );
    assert.equal(out.status, "unknown");
  });

  // NOT-1185: a fresh single critical window with headroom is usable
  // evidence on its own — requiring the full 5H/1W pair kept reporting
  // unknown (and honoring a stale Dec 21 cap) after a Dec 17 reset when
  // Codex reported only the fresh weekly window.
  test("codex NOT-1185: five-hour-only reading with headroom is available", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "primary",
            usedPercent: 40,
            durationMinutes: 300,
            resetAt: RESET,
            criticalRole: "five_hour",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "available");
  });

  test("codex NOT-1185: healthy 5H with an unparsable weekly sibling is available", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "primary",
            usedPercent: 40,
            resetAt: RESET,
            criticalRole: "five_hour",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [{ windowKey: "w2", providerBucket: "secondary", providerLabel: "s", reason: "unparsable" }],
      },
      null,
      NOW
    );
    assert.equal(out.status, "available");
  });

  test("codex round 3: non-critical-only buckets are unknown even with headroom", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({ providerBucket: "extra/primary", usedPercent: 40, resetAt: RESET, criticalRole: null }),
          codexWindow({ providerBucket: "extra/secondary", usedPercent: 12, resetAt: RESET, criticalRole: null }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "unknown");
  });

  test("codex round 3: non-critical-only exhaustion never caps on its own", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [codexWindow({ providerBucket: "extra/primary", usedPercent: 100, resetAt: RESET, criticalRole: null })],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "unknown");
  });

  test("codex round 3: single verified gating window exhausted still caps", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [codexWindow({ providerBucket: "primary", usedPercent: 100, resetAt: RESET, criticalRole: "five_hour" })],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "capped");
    assert.equal(out.resetAt, RESET);
  });

  test("codex NOT-1185: fresh weekly-only window at full remaining is available", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "secondary",
            usedPercent: 0,
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [],
      },
      "o***@example.com",
      NOW
    );
    assert.equal(out.status, "available");
    assert.equal(out.accountId, "o***@example.com");
    assert.equal(out.resetAt, null);
    assert.equal(out.providerMessage, null);
  });

  test("codex NOT-1185: fresh weekly-only exhausted window caps with its reset", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "secondary",
            usedPercent: 100,
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "capped");
    assert.equal(out.resetAt, RESET);
    assert.equal(out.providerMessage, `codex weekly window exhausted — resets ${RESET}`);
  });

  test("codex NOT-1185: exhausted weekly alongside healthy 5H still caps", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "primary",
            usedPercent: 10,
            resetAt: RESET,
            criticalRole: "five_hour",
            observedAt: new Date(NOW).toISOString(),
          }),
          codexWindow({
            providerBucket: "secondary",
            usedPercent: 100,
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "capped");
    assert.match(out.providerMessage!, /^codex weekly window exhausted/);
  });

  test("codex NOT-1185: stale-only healthy weekly is unknown, never available", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "secondary",
            usedPercent: 0,
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW - 2 * 3600_000).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "unknown");
  });

  test("codex NOT-1185: stale-only exhausted weekly stays unknown (no usable evidence)", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "secondary",
            usedPercent: 100,
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW - 2 * 3600_000).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "unknown");
  });

  test("codex NOT-1185: fresh healthy weekly wins over a stale exhausted sibling", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "primary",
            usedPercent: 100,
            resetAt: RESET,
            criticalRole: "five_hour",
            observedAt: new Date(NOW - 2 * 3600_000).toISOString(),
          }),
          codexWindow({
            providerBucket: "secondary",
            usedPercent: 0,
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "available");
  });

  test("codex NOT-1185: invalid-only critical window is unknown", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "secondary",
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "unknown");
  });

  test("codex NOT-1185: fresh healthy weekly alongside an invalid sibling is available", () => {
    const out = mapCodexReadToProbe(
      {
        windows: [
          codexWindow({
            providerBucket: "primary",
            resetAt: RESET,
            criticalRole: "five_hour",
            observedAt: new Date(NOW).toISOString(),
          }),
          codexWindow({
            providerBucket: "secondary",
            usedPercent: 0,
            durationMinutes: 10080,
            resetAt: RESET,
            criticalRole: "weekly",
            observedAt: new Date(NOW).toISOString(),
          }),
        ],
        unavailable: [],
      },
      null,
      NOW
    );
    assert.equal(out.status, "available");
  });

  test("fresh pair: exhausted 5H caps, complete headroom is available, partial is unknown", () => {
    const reset = RESET;
    const capped = mapFreshPairToProbe(
      "claude_code",
      [
        { remainingPercent: 0, resetAt: reset, criticalRole: "five_hour" },
        { remainingPercent: 80, resetAt: reset, criticalRole: "weekly" },
      ],
      null,
      NOW,
      "unknown"
    );
    assert.equal(capped.status, "capped");
    assert.equal(capped.resetAt, reset);
    const available = mapFreshPairToProbe(
      "muse_code",
      [
        { remainingPercent: 40, resetAt: reset, criticalRole: "five_hour" },
        { remainingPercent: 75, resetAt: reset, criticalRole: "weekly" },
      ],
      null,
      NOW,
      "unknown"
    );
    assert.equal(available.status, "available");
    const partial = mapFreshPairToProbe(
      "claude_code",
      [{ remainingPercent: 40, resetAt: reset, criticalRole: "five_hour" }],
      null,
      NOW,
      "partial verdict"
    );
    assert.equal(partial.status, "unknown");
    assert.equal(partial.providerMessage, "partial verdict");
  });

  test("claude: failed probe maps to unknown with a static cause", () => {
    const out = mapClaudeProbeToProbe({ ok: false, failureKind: "timeout", windowsUpdated: [] }, null, NOW);
    assert.equal(out.status, "unknown");
    assert.match(out.providerMessage!, /timed out/);
  });

  test("cursor billing: exhausted caps, headroom is available, failures are unknown", () => {
    const cycleEnd = new Date(NOW + 7 * 24 * 3600_000).toISOString();
    assert.equal(
      mapCursorBillingToProbe({ failure: null, remainingPercent: 0, cycleEnd, unavailableReason: null }, null, NOW)
        .status,
      "capped"
    );
    assert.equal(
      mapCursorBillingToProbe({ failure: null, remainingPercent: 55, cycleEnd, unavailableReason: null }, null, NOW)
        .status,
      "available"
    );
    assert.equal(
      mapCursorBillingToProbe({ failure: { kind: "unavailable" }, remainingPercent: 55, cycleEnd, unavailableReason: null }, null, NOW)
        .status,
      "unknown"
    );
    assert.equal(
      mapCursorBillingToProbe({ failure: null, remainingPercent: null, cycleEnd, unavailableReason: null }, null, NOW)
        .status,
      "unknown"
    );
  });

  test("muse: unobserved host is unknown, never available", () => {
    assert.equal(mapMuseReadToProbe({ status: "missing" }, null, NOW).status, "unknown");
    const unsupported = mapMuseReadToProbe({ status: "failure", reason: "unsupported" }, null, NOW);
    assert.equal(unsupported.status, "unknown");
    assert.match(unsupported.providerMessage!, /without usage surface/);
  });
});

describe("live-probe real probers", { concurrency: false }, () => {
  test("codex via fake app-server: ok is available, exhausted caps, auth-error is unknown", async () => {
    const now = Date.now();
    const base = { command: process.execPath, args: [FAKE_CODEX], timeoutMs: 10_000, nowMs: now };
    const ok = await probeCodexLiveCapacity({ ...base, env: { FAKE_CODEX_MODE: "ok", FAKE_CODEX_NOW_MS: String(now) } });
    assert.equal(ok.status, "available");
    const exhausted = await probeCodexLiveCapacity({
      ...base,
      env: { FAKE_CODEX_MODE: "exhausted", FAKE_CODEX_NOW_MS: String(now) },
    });
    assert.equal(exhausted.status, "capped");
    assert.ok(exhausted.resetAt);
    assert.match(exhausted.providerMessage!, /^codex 5-hour window exhausted/);
    const auth = await probeCodexLiveCapacity({
      ...base,
      env: { FAKE_CODEX_MODE: "auth-error", FAKE_CODEX_NOW_MS: String(now) },
    });
    assert.equal(auth.status, "unknown");
  });

  test("codex via fake app-server NOT-1185: weekly-only fresh window is available", async () => {
    const now = Date.now();
    const out = await probeCodexLiveCapacity({
      command: process.execPath,
      args: [FAKE_CODEX],
      timeoutMs: 10_000,
      nowMs: now,
      env: { FAKE_CODEX_MODE: "weekly-only", FAKE_CODEX_NOW_MS: String(now) },
    });
    assert.equal(out.status, "available");
  });

  function claudeUsageNdjson(now: number, fiveHourPercent: number, weeklyPercent: number): string {
    const reset = new Date(now + 3600_000).toISOString();
    const lines = [
      { type: "system", subtype: "init", apiKeySource: "none" },
      { type: "assistant", local_command_run: { command: "usage" } },
      {
        type: "assistant",
        timestamp: new Date(now).toISOString(),
        usage_report: {
          rate_limits: {
            limits: [
              { kind: "session", percent: fiveHourPercent, resets_at: reset },
              { kind: "weekly_all", percent: weeklyPercent, resets_at: reset },
            ],
          },
        },
      },
      { type: "result", total_cost_usd: 0 },
    ];
    return lines.map((l) => JSON.stringify(l)).join("\n");
  }

  test("claude via stubbed /usage runner: headroom is available, 100% caps", async () => {
    const now = Date.now();
    const run = (five: number, weekly: number) =>
      probeClaudeLiveCapacity({
        nowMs: now,
        timeoutMs: 10_000,
        runner: async () => ({
          stdout: claudeUsageNdjson(now, five, weekly),
          exitCode: 0,
          timedOut: false,
          spawnError: null,
        }),
      });
    const { clearAllCapacitySnapshots: clearSnaps } = await import("../repository/runtime-capacity.js");
    clearSnaps();
    assert.equal((await run(37.5, 12)).status, "available");
    clearSnaps();
    const capped = await run(100, 12);
    assert.equal(capped.status, "capped");
    assert.match(capped.providerMessage!, /5-hour/);
  });

  test("claude via stubbed runner: timeout is unknown", async () => {
    const out = await probeClaudeLiveCapacity({
      timeoutMs: 10_000,
      runner: async () => ({ stdout: "", exitCode: null, timedOut: true, spawnError: null }),
    });
    assert.equal(out.status, "unknown");
    assert.match(out.providerMessage!, /timed out/);
  });

  test("cursor without the opt-in is unknown and touches nothing", async () => {
    delete process.env.AGENT_DEALER_CURSOR_INDIVIDUAL_CAPACITY;
    const out = await probeCursorLiveCapacity({
      fetchImpl: async () => {
        throw new Error("HTTP must not be attempted while disabled");
      },
      loadCredential: () => {
        throw new Error("credential must not be read while disabled");
      },
    });
    assert.equal(out.status, "unknown");
    assert.match(out.providerMessage!, /not enabled/);
  });

  test("cursor via stubbed dashboard: exhausted caps, headroom is available", async () => {
    process.env.AGENT_DEALER_CURSOR_INDIVIDUAL_CAPACITY = "experimental";
    const { CURSOR_INDIVIDUAL_USAGE_PATHS } = await import("./cursor-individual.js");
    const run = (totalPercentUsed: number) =>
      probeCursorLiveCapacity({
        timeoutMs: 10_000,
        loadCredential: () => ({
          status: "found",
          source: "agent",
          path: "/tmp/fake-auth.json",
          format: "token",
          authHeader: "fake-user%3A%3Afake-token",
        }),
        fetchImpl: async (url: string) => {
          assert.ok(url.includes(CURSOR_INDIVIDUAL_USAGE_PATHS[0]));
          return {
            status: 200,
            headers: {},
            text: async () =>
              JSON.stringify({
                individualUsage: {
                  plan: { totalPercentUsed, cycleEnd: new Date(Date.now() + 86400_000).toISOString() },
                },
              }),
          };
        },
      });
    const capped = await run(100);
    assert.equal(capped.status, "capped");
    const available = await run(42);
    assert.equal(available.status, "available");
  });

  test("muse via fake serve host: observed pair is available, missing is unknown", async () => {
    const { getMuseCapacityHost, resetMuseCapacityHostForTests } = await import("./muse-host.js");
    const now = Date.now();
    await resetMuseCapacityHostForTests();
    getMuseCapacityHost({
      command: process.execPath,
      args: [FAKE_MUSE],
      env: { ...process.env, META_API_KEY: "test-fake-key", FAKE_MSP_MODE: "full", FAKE_MSP_NOW_MS: String(now) },
      timeoutMs: 10_000,
    });
    assert.equal((await probeMuseLiveCapacity({ nowMs: now })).status, "available");
    await resetMuseCapacityHostForTests();
    clearAllCapacitySnapshots();
    getMuseCapacityHost({
      command: process.execPath,
      args: [FAKE_MUSE],
      env: { ...process.env, META_API_KEY: "test-fake-key", FAKE_MSP_MODE: "missing", FAKE_MSP_NOW_MS: String(now) },
      timeoutMs: 10_000,
    });
    assert.equal((await probeMuseLiveCapacity({ nowMs: now })).status, "unknown");
    await resetMuseCapacityHostForTests();
  });
});
