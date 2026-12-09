// packages/server/src/capacity/service.test.ts
//
// NOT-245: one entry per configured runtime account; multiple independently
// resetting windows; stale/unsupported/missing/past-reset all read N/A with
// distinct reasons.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-svc-"));

const { migrate } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { clearAllCapacitySnapshots } = await import("../repository/runtime-capacity.js");
const {
  fixtureMultiWindowAdapter,
  fixtureStaleAdapter,
  fixtureUnsupportedAdapter,
} = await import("./adapter.js");
const {
  configuredCapacityRuntimes,
  getRuntimeCapacitySnapshot,
  refreshCapacityFromAdapters,
} = await import("./service.js");

before(() => {
  migrate();
});

function seedAgents(): void {
  // Two profiles sharing one runtime account (claude_code) plus one cursor profile.
  createAgent({
    name: "cap-a",
    runtime: "claude_code",
    deckId: "11111111-1111-4111-8111-111111111111",
  });
  createAgent({
    name: "cap-b",
    runtime: "claude_code",
    deckId: "22222222-2222-4222-8222-222222222222",
  });
  createAgent({
    name: "cap-c",
    runtime: "cursor_local",
    deckId: "33333333-3333-4333-8333-333333333333",
  });
}

test("two profiles sharing one runtime produce one capacity entry", async () => {
  clearAllCapacitySnapshots();
  seedAgents();
  // Builtin seeded agents may add runtimes; the point is claude_code appears
  // once despite two profiles sharing the account.
  const configured = configuredCapacityRuntimes();
  assert.ok(configured.includes("claude_code"));
  assert.ok(configured.includes("cursor_local"));
  assert.equal(configured.filter((r) => r === "claude_code").length, 1);
  const now = Date.now();
  const snap = await refreshCapacityFromAdapters(
    [fixtureMultiWindowAdapter(now), fixtureUnsupportedAdapter(now)],
    now
  );
  assert.equal(snap.runtimes.filter((r) => r.runtime === "claude_code").length, 1);
  const claude = snap.runtimes.find((r) => r.runtime === "claude_code")!;
  assert.equal(claude.unavailableReason, null);
  assert.equal(claude.windows.length, 2);
  assert.ok(claude.windows.every((w) => w.unavailableReason === null));
});

test("multiple windows reset independently with normalized percents", async () => {
  clearAllCapacitySnapshots();
  const now = Date.now();
  const snap = await refreshCapacityFromAdapters([fixtureMultiWindowAdapter(now)], now);
  const claude = snap.runtimes.find((r) => r.runtime === "claude_code")!;
  const fiveHour = claude.windows.find((w) => w.windowKey === "five_hour")!;
  const weekly = claude.windows.find((w) => w.windowKey === "weekly")!;
  // 50% used → 50 remaining; 0.35 fraction → 65 remaining.
  assert.equal(fiveHour.remainingPercent, 50);
  assert.equal(weekly.remainingPercent, 65);
  assert.equal(fiveHour.displayLabel, "5H");
  assert.equal(weekly.displayLabel, "1W");
  assert.notEqual(fiveHour.resetAt, weekly.resetAt);
});

test("stale, unsupported, and missing render N/A with distinct reasons", async () => {
  clearAllCapacitySnapshots();
  const now = Date.now();
  const snap = await refreshCapacityFromAdapters(
    [fixtureStaleAdapter(now), fixtureUnsupportedAdapter(now)],
    now
  );
  const codex = snap.runtimes.find((r) => r.runtime === "codex_local")!;
  assert.equal(codex.windows[0].remainingPercent, null);
  assert.equal(codex.windows[0].unavailableReason, "expired");
  assert.equal(codex.unavailableReason, "expired");
  const cursor = snap.runtimes.find((r) => r.runtime === "cursor_local")!;
  assert.equal(cursor.unavailableReason, "unsupported");
  // Configured but never observed → missing.
  const fresh = getRuntimeCapacitySnapshot(now);
  const claude = fresh.runtimes.find((r) => r.runtime === "claude_code")!;
  assert.equal(claude.windows.length, 0);
  assert.equal(claude.unavailableReason, "missing");
});

test("a window past freshness but inside expiry reads N/A (stale)", async () => {
  clearAllCapacitySnapshots();
  const now = Date.now();
  const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
  const { normalizeAdapterWindow } = await import("./adapter.js");
  const normalized = normalizeAdapterWindow(
    "claude_code",
    {
      windowKey: "weekly",
      providerBucket: "all_models",
      durationMinutes: 10080,
      providerLabel: "weekly",
      usedValue: 10,
      usedUnit: "percent",
      usedPercent: 10,
      resetAt: new Date(now + 24 * 3600_000).toISOString(),
      // Observed 30 min ago: past the default 15-min freshness horizon but
      // inside the default 60-min expiry.
      observedAt: new Date(now - 30 * 60_000).toISOString(),
      source: "supported_protocol",
    },
    now - 30 * 60_000
  );
  assert.equal(normalized.remainingPercent, 90);
  assert.equal(normalized.unavailableReason, null);
  recordCapacitySnapshots("claude_code", [
    {
      windowKey: normalized.windowKey,
      providerBucket: normalized.providerBucket,
      durationMinutes: normalized.durationMinutes,
      displayLabel: normalized.displayLabel,
      usedValue: normalized.usedValue,
      usedUnit: normalized.usedUnit,
      remainingPercent: normalized.remainingPercent,
      resetAt: normalized.resetAt,
      observedAt: normalized.observedAt,
      freshUntil: normalized.freshUntil,
      expiresAt: normalized.expiresAt,
      source: normalized.source,
      unavailableReason: normalized.unavailableReason,
    },
  ]);
  const snap = getRuntimeCapacitySnapshot(now);
  const claude = snap.runtimes.find((r) => r.runtime === "claude_code")!;
  assert.equal(claude.windows[0].remainingPercent, null);
  assert.equal(claude.windows[0].unavailableReason, "stale");
  assert.equal(claude.unavailableReason, "stale");
});

test("NaN provider numbers read N/A (unparsable), not 0% remaining", async () => {
  const now = Date.now();
  const { normalizeAdapterWindow } = await import("./adapter.js");
  for (const reading of [
    {
      windowKey: "weekly",
      providerBucket: "all_models",
      durationMinutes: 10080,
      providerLabel: "weekly",
      usedPercent: NaN,
      source: "supported_protocol" as const,
    },
    {
      windowKey: "weekly",
      providerBucket: "all_models",
      durationMinutes: 10080,
      providerLabel: "weekly",
      usedFraction: NaN,
      source: "supported_protocol" as const,
    },
  ]) {
    const normalized = normalizeAdapterWindow("claude_code", reading, now);
    assert.equal(normalized.remainingPercent, null);
    assert.equal(normalized.unavailableReason, "unparsable");
  }
});

test("a payload without a usable scale reads N/A (unparsable)", async () => {
  clearAllCapacitySnapshots();
  const now = Date.now();
  const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
  const { normalizeAdapterWindow } = await import("./adapter.js");
  const normalized = normalizeAdapterWindow(
    "claude_code",
    {
      windowKey: "weekly",
      providerBucket: "all_models",
      durationMinutes: 10080,
      providerLabel: "weekly",
      usedValue: 12,
      usedUnit: "credits",
      resetAt: new Date(now + 3600_000).toISOString(),
      observedAt: new Date(now - 60_000).toISOString(),
      source: "experimental_api",
    },
    now
  );
  assert.equal(normalized.remainingPercent, null);
  assert.equal(normalized.unavailableReason, "unparsable");
  recordCapacitySnapshots("claude_code", [
    {
      windowKey: normalized.windowKey,
      providerBucket: normalized.providerBucket,
      durationMinutes: normalized.durationMinutes,
      displayLabel: normalized.displayLabel,
      usedValue: normalized.usedValue,
      usedUnit: normalized.usedUnit,
      remainingPercent: normalized.remainingPercent,
      resetAt: normalized.resetAt,
      observedAt: normalized.observedAt,
      freshUntil: normalized.freshUntil,
      expiresAt: normalized.expiresAt,
      source: normalized.source,
      unavailableReason: normalized.unavailableReason,
    },
  ]);
  const snap = getRuntimeCapacitySnapshot(now);
  const claude = snap.runtimes.find((r) => r.runtime === "claude_code")!;
  assert.equal(claude.windows[0].remainingPercent, null);
  assert.equal(claude.windows[0].unavailableReason, "unparsable");
  assert.equal(claude.unavailableReason, "unparsable");
});

test("a past reset time is never presented as current capacity", async () => {
  clearAllCapacitySnapshots();
  const now = Date.now();
  const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
  recordCapacitySnapshots("muse_code", [
    {
      windowKey: "weekly",
      providerBucket: "all_models",
      durationMinutes: 10080,
      displayLabel: "1W",
      usedValue: 10,
      usedUnit: "percent",
      remainingPercent: 90,
      resetAt: new Date(now - 1000).toISOString(),
      observedAt: new Date(now - 60_000).toISOString(),
      freshUntil: new Date(now + 600_000).toISOString(),
      expiresAt: new Date(now + 3600_000).toISOString(),
      source: "supported_protocol",
    },
  ]);
  const snap = getRuntimeCapacitySnapshot(now);
  const muse = snap.runtimes.find((r) => r.runtime === "muse_code")!;
  assert.equal(muse.windows[0].remainingPercent, null);
  assert.equal(muse.windows[0].unavailableReason, "expired");
  assert.equal(muse.unavailableReason, "expired");
});

// NOT-440: active hard caps overlay the compact read model without rewriting
// stored provider observations.
const NOT440_NOW = Date.parse("2026-10-12T18:20:00.000Z");
const NOT440_RESET = "2026-10-12T18:59:01.000Z";
const NOT440_WEEKLY_RESET = "2026-10-16T02:00:00.000Z";

async function seedPair(
  runtime: "claude_code" | "codex_local" | "muse_code",
  windows: Array<{
    windowKey: string;
    criticalRole: "five_hour" | "weekly" | null;
    remainingPercent: number;
    resetAt: string;
    durationMinutes?: number;
  }>
): Promise<void> {
  const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
  recordCapacitySnapshots(
    runtime,
    windows.map((w) => ({
      windowKey: w.windowKey,
      providerBucket: "all_models",
      durationMinutes: w.durationMinutes ?? (w.criticalRole === "weekly" ? 10080 : 300),
      displayLabel: w.criticalRole === "weekly" ? "1W" : "5H",
      usedValue: 100 - w.remainingPercent,
      usedUnit: "percent",
      remainingPercent: w.remainingPercent,
      resetAt: w.resetAt,
      observedAt: "2026-10-12T18:03:00.000Z",
      freshUntil: "2026-10-12T19:03:00.000Z",
      expiresAt: "2026-10-12T19:03:00.000Z",
      source: "observed_event",
      unavailableReason: null,
      criticalRole: w.criticalRole,
    }))
  );
}

async function seedReproducedMuse(): Promise<void> {
  await seedPair("muse_code", [
    { windowKey: "five_hour", criticalRole: "five_hour", remainingPercent: 50, resetAt: NOT440_RESET },
    { windowKey: "weekly", criticalRole: "weekly", remainingPercent: 52, resetAt: NOT440_WEEKLY_RESET },
  ]);
}

function storedMuseRemaining(): Record<string, number | null> {
  const rows = getDb()
    .prepare("SELECT window_key, remaining_percent FROM runtime_capacity_snapshots WHERE runtime = 'muse_code'")
    .all() as Array<{ window_key: string; remaining_percent: number | null }>;
  return Object.fromEntries(rows.map((r) => [r.window_key, r.remaining_percent]));
}

const { getDb } = await import("../db/index.js");
const { clearAllRuntimeAvailability, recordRuntimeAvailability, runtimeAvailability } = await import(
  "../repository/runtime-availability.js"
);
const { recordMuseUsageCap } = await import("../runners/usage-cap.js");
const { resolveCapWindowRole } = await import("./service.js");

test("NOT-440: reproduced Muse cap maps to 5H without modifying stored snapshots", async () => {
  clearAllCapacitySnapshots();
  clearAllRuntimeAvailability();
  await seedReproducedMuse();
  assert.deepEqual(storedMuseRemaining(), { five_hour: 50, weekly: 52 });
  recordMuseUsageCap(
    { kind: "usage_cap", message: `Subscription quota exhausted. Usage resets at 2026-10-12T18:59:01Z.` },
    Date.parse("2026-10-12T18:16:00.000Z")
  );

  const snap = getRuntimeCapacitySnapshot(NOT440_NOW);
  const muse = snap.runtimes.find((r) => r.runtime === "muse_code")!;
  assert.deepEqual(muse.activeCap, {
    unavailableUntil: NOT440_RESET,
    reason: muse.activeCap!.reason,
    windowRole: "five_hour",
  });
  assert.match(muse.activeCap!.reason, /muse_code usage capped/);
  // Windows remain the raw provider observation; the overlay is activeCap.
  assert.equal(muse.windows.find((w) => w.criticalRole === "five_hour")!.remainingPercent, 50);
  assert.equal(muse.windows.find((w) => w.criticalRole === "weekly")!.remainingPercent, 52);
  assert.deepEqual(storedMuseRemaining(), { five_hour: 50, weekly: 52 });
  // Admission/health read the same row.
  assert.deepEqual(runtimeAvailability("muse_code", NOT440_NOW), {
    available: false,
    until: NOT440_RESET,
    reason: muse.activeCap!.reason,
  });
});

test("NOT-440: overlay is absent at and after unavailableUntil; history is kept", async () => {
  for (const offset of [0, 1]) {
    clearAllCapacitySnapshots();
    clearAllRuntimeAvailability();
    await seedReproducedMuse();
    recordMuseUsageCap(
      { kind: "usage_cap", message: `Subscription quota exhausted. Usage resets at 2026-10-12T18:59:01Z.` },
      Date.parse("2026-10-12T18:16:00.000Z")
    );
    const atMs = Date.parse(NOT440_RESET) + offset;
    const snap = getRuntimeCapacitySnapshot(atMs);
    const muse = snap.runtimes.find((r) => r.runtime === "muse_code")!;
    assert.equal(muse.activeCap, null, `offset ${offset}ms`);
    // Normal classification resumes: the 5H reset has passed, 1W is still current.
    const fiveHour = muse.windows.find((w) => w.criticalRole === "five_hour")!;
    assert.equal(fiveHour.remainingPercent, null);
    assert.equal(fiveHour.unavailableReason, "expired");
    assert.equal(muse.windows.find((w) => w.criticalRole === "weekly")!.remainingPercent, 52);
    assert.deepEqual(storedMuseRemaining(), { five_hour: 50, weekly: 52 });
    const capRows = getDb()
      .prepare("SELECT COUNT(*) AS n FROM runtime_availability WHERE runtime = 'muse_code'")
      .get() as { n: number };
    // NOT-733 round 3: the overlay hides, but the observation row persists
    // for the live resolver — a capacity poll must not delete it.
    assert.equal(capRows.n, 1, "expired cap row survives the capacity read");
    assert.deepEqual(runtimeAvailability("muse_code", atMs), { available: true });
  }
});

test("NOT-440: a cap with no provider reset or role stays unmapped (explicit capped)", async () => {
  clearAllCapacitySnapshots();
  clearAllRuntimeAvailability();
  await seedReproducedMuse();
  // Fallback cooldown that happens to land on the 5H reset is still not a provider boundary.
  recordRuntimeAvailability({
    runtime: "muse_code",
    unavailableUntil: NOT440_RESET,
    reason: "muse_code usage capped — usage cap",
  });
  const muse = getRuntimeCapacitySnapshot(NOT440_NOW).runtimes.find((r) => r.runtime === "muse_code")!;
  assert.equal(muse.activeCap!.windowRole, null);
  assert.equal(muse.activeCap!.unavailableUntil, NOT440_RESET);
  assert.deepEqual(storedMuseRemaining(), { five_hour: 50, weekly: 52 });
});

const tagged = (
  windowKey: string,
  criticalRole: "five_hour" | "weekly" | null,
  resetAt: string
) => ({
  windowKey,
  providerBucket: "all_models",
  durationMinutes: 300,
  displayLabel: "5H",
  usedValue: 50,
  usedUnit: "percent",
  remainingPercent: 50,
  resetAt,
  observedAt: "2026-10-12T18:03:00.000Z",
  freshUntil: "2026-10-12T19:03:00.000Z",
  expiresAt: "2026-10-12T19:03:00.000Z",
  source: "observed_event" as const,
  unavailableReason: null,
  criticalRole,
});

test("NOT-440: cap window role resolution per runtime (metadata first, then reset match)", () => {
  const pair = [tagged("five_hour", "five_hour", NOT440_RESET), tagged("weekly", "weekly", NOT440_WEEKLY_RESET)];
  const cases: Array<{
    name: string;
    runtime: "claude_code" | "codex_local" | "muse_code" | "cursor_local";
    cap: { providerResetAt: string | null; limitType: string | null };
    windows: ReturnType<typeof tagged>[];
    expected: "five_hour" | "weekly" | "billing_cycle" | null;
  }> = [
    {
      name: "Claude five_hour metadata wins even without a reset match",
      runtime: "claude_code",
      cap: { providerResetAt: "2026-10-12T20:00:00.000Z", limitType: "five_hour" },
      windows: pair,
      expected: "five_hour",
    },
    {
      name: "Claude seven_day metadata maps to weekly",
      runtime: "claude_code",
      cap: { providerResetAt: null, limitType: "seven_day" },
      windows: pair,
      expected: "weekly",
    },
    {
      name: "Claude model-specific limit stays unmapped despite a matching weekly reset",
      runtime: "claude_code",
      cap: { providerResetAt: NOT440_WEEKLY_RESET, limitType: "seven_day_sonnet" },
      windows: pair,
      expected: null,
    },
    {
      name: "Codex reset match on the weekly window",
      runtime: "codex_local",
      cap: { providerResetAt: NOT440_WEEKLY_RESET, limitType: null },
      windows: pair,
      expected: "weekly",
    },
    {
      name: "Muse reset match on the 5H window (within tolerance)",
      runtime: "muse_code",
      cap: { providerResetAt: "2026-10-12T18:59:30.000Z", limitType: null },
      windows: pair,
      expected: "five_hour",
    },
    {
      name: "Muse reset outside tolerance stays unmapped",
      runtime: "muse_code",
      cap: { providerResetAt: "2026-10-12T19:05:00.000Z", limitType: null },
      windows: pair,
      expected: null,
    },
    {
      name: "Cursor reset match on the billing cycle",
      runtime: "cursor_local",
      cap: { providerResetAt: "2026-11-01T00:00:00.000Z", limitType: null },
      windows: [tagged("billing_cycle", null, "2026-11-01T00:00:00.000Z")],
      expected: "billing_cycle",
    },
    {
      name: "Untagged diagnostic window with a matching reset never maps",
      runtime: "muse_code",
      cap: { providerResetAt: "2026-10-13T00:00:00.000Z", limitType: null },
      windows: [...pair, tagged("muse_account_usage", null, "2026-10-13T00:00:00.000Z")],
      expected: null,
    },
    {
      name: "Fallback cooldown (no provider reset) never maps",
      runtime: "codex_local",
      cap: { providerResetAt: null, limitType: null },
      windows: pair,
      expected: null,
    },
    {
      name: "Ambiguous reset matching both pair windows stays unmapped",
      runtime: "codex_local",
      cap: { providerResetAt: NOT440_RESET, limitType: null },
      windows: [tagged("five_hour", "five_hour", NOT440_RESET), tagged("weekly", "weekly", NOT440_RESET)],
      expected: null,
    },
  ];
  for (const c of cases) {
    assert.equal(resolveCapWindowRole(c.runtime, c.cap, c.windows), c.expected, c.name);
  }
});

test("NOT-440: Claude structured rate_limit_event persists limit type and maps through the read model", async () => {
  clearAllCapacitySnapshots();
  clearAllRuntimeAvailability();
  await seedPair("claude_code", [
    { windowKey: "five_hour", criticalRole: "five_hour", remainingPercent: 40, resetAt: NOT440_RESET },
    { windowKey: "weekly", criticalRole: "weekly", remainingPercent: 70, resetAt: NOT440_WEEKLY_RESET },
  ]);
  const { recordUsageCapFromEvents } = await import("../runners/usage-cap.js");
  recordUsageCapFromEvents(
    [
      {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          rateLimitType: "seven_day",
          resetsAt: Math.floor(Date.parse(NOT440_WEEKLY_RESET) / 1000),
        },
      },
    ],
    "claude_code",
    NOT440_NOW
  );
  const claude = getRuntimeCapacitySnapshot(NOT440_NOW).runtimes.find((r) => r.runtime === "claude_code")!;
  assert.equal(claude.activeCap!.windowRole, "weekly");
  assert.equal(claude.activeCap!.unavailableUntil, NOT440_WEEKLY_RESET);
  clearAllRuntimeAvailability();
});

test("GET model masks stable account keys and drops evidenceRef", async () => {
  clearAllCapacitySnapshots();
  const now = Date.now();
  const { recordCapacitySnapshots } = await import("../repository/runtime-capacity.js");
  recordCapacitySnapshots("muse_code", [
    {
      windowKey: "rolling_all_models",
      providerBucket: "all_models",
      displayLabel: "5H",
      remainingPercent: 80,
      observedAt: new Date(now).toISOString(),
      freshUntil: new Date(now + 3600_000).toISOString(),
      source: "supported_protocol",
      evidenceRef: "muse-serve:usage/read",
      criticalRole: "five_hour",
      accountId: "operator@example.com",
    },
  ]);
  createAgent({
    name: "mask-muse",
    runtime: "muse_code",
    deckId: "44444444-4444-4444-8444-444444444444",
  });
  const snap = getRuntimeCapacitySnapshot(now);
  const muse = snap.runtimes.find((r) => r.runtime === "muse_code")!;
  assert.equal(muse.windows[0].accountId, "o***@example.com");
  assert.equal(muse.windows[0].evidenceRef, undefined);
  const raw = JSON.stringify(snap);
  assert.ok(!raw.includes("operator@example.com"));
  assert.ok(!raw.includes("muse-serve"));
});
