import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-home-"));
process.env.USAGE_CAP_FALLBACK_COOLDOWN_MS = "1800000";

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const claudeFixture = fs.readFileSync(
  path.join(fixtureDir, "fixtures/claude-rate-limit-rejected.ndjson"),
  "utf8"
);

const { migrate } = await import("../db/index.js");
const {
  recordUsageCapFromEvents,
  recordUsageCapFromLog,
  detectUsageCapFromNdjson,
  detectUsageCapFromRawLog,
  detectUsageCapFromLog,
  extractUsageCapFromEvents,
  extractUsageCapReset,
  recordMuseUsageCap,
} = await import("./usage-cap.js");
const { parseNdjson } = await import("./stream-json.js");
const {
  runtimeAvailability,
  clearAllRuntimeAvailability,
} = await import("../repository/runtime-availability.js");

const { EMBER_DEV_CAPACITY_KEY, MUSE_CODE_EMBER_MODEL, capacityAccountKey } = await import(
  "@agent-dealer/shared"
);
const { resolveCapacityAvailability } = await import("../capacity/capacity-account.js");

before(() => migrate());
beforeEach(() => clearAllRuntimeAvailability());

test("Claude rate_limit_event rejected writes runtime_availability with resetsAt", async () => {
  const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  const events = parseNdjson(claudeFixture);
  const cap = recordUsageCapFromEvents(events, "claude_code", nowMs);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, new Date(1784283600 * 1000).toISOString());

  const avail = runtimeAvailability("claude_code", nowMs);
  assert.equal(avail.available, false);
  if (!avail.available) {
    assert.equal(avail.until, cap!.unavailableUntil);
  }

  // NOT-1256: Claude Dev (Anthropic subscription) and Ember Dev (Meta) are distinct capacity
  // accounts — a Claude Dev cap never parks Ember Dev, and an Ember cap never parks Claude Dev.
  assert.equal(capacityAccountKey("claude_code", MUSE_CODE_EMBER_MODEL), EMBER_DEV_CAPACITY_KEY);
  assert.equal(capacityAccountKey("claude_code", "sonnet"), "claude_code");
  assert.equal(runtimeAvailability(EMBER_DEV_CAPACITY_KEY, nowMs).available, true, "Claude cap leaves Ember free");
  assert.equal((await resolveCapacityAvailability("claude_code", MUSE_CODE_EMBER_MODEL, { nowMs })).available, true);
  clearAllRuntimeAvailability();
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ember-cap-")), "ember.ndjson");
  fs.writeFileSync(logPath, claudeFixture);
  const emberCap = recordUsageCapFromLog(logPath, "claude_code", nowMs, {
    observedAccountKey: null,
    capacityKey: capacityAccountKey("claude_code", MUSE_CODE_EMBER_MODEL),
  });
  assert.ok(emberCap, "Ember session cap detected from its own log");
  assert.equal(runtimeAvailability(EMBER_DEV_CAPACITY_KEY, nowMs).available, false);
  assert.equal(runtimeAvailability("claude_code", nowMs).available, true, "Ember cap leaves Claude Dev free");
  const capped = await resolveCapacityAvailability("claude_code", MUSE_CODE_EMBER_MODEL, { nowMs });
  assert.equal(capped.available, false);
  assert.equal(capped.available === false && capped.holdKind, "verified_cap");
});

test("allowed rate_limit_event with overage rejected (org disabled overage) is not a cap", () => {
  const raw = [
    '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1784283600,"rateLimitType":"five_hour","overageStatus":"rejected","overageDisabledReason":"org_level_disabled_until","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.17,"resetsAt":1784283600}}}}',
    '{"type":"result","is_error":false,"result":"done"}',
  ].join("\n");
  assert.equal(detectUsageCapFromNdjson(raw, "claude_code"), null);
  assert.equal(recordUsageCapFromEvents(parseNdjson(raw), "claude_code"), null);
  assert.equal(runtimeAvailability("claude_code").available, true);
});

test("allowed_warning rate_limit_event is ignored (hard cap only)", () => {
  const raw = [
    '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":1784283600,"rateLimitType":"five_hour"}}',
  ].join("\n");
  const cap = detectUsageCapFromNdjson(raw, "claude_code");
  assert.equal(cap, null);
});

test("missing reset time uses fallback cooldown", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const raw =
    '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"five_hour","overageStatus":"rejected"}}';
  const cap = detectUsageCapFromNdjson(raw, "claude_code", nowMs);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, new Date(nowMs + 1_800_000).toISOString());
});

test("result error without prior event uses fallback cooldown", () => {
  const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
  const events = parseNdjson(
    '{"type":"result","is_error":true,"result":"Rate limit exceeded for this account."}'
  );
  const cap = extractUsageCapFromEvents(events, "claude_code", nowMs);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, new Date(nowMs + 1_800_000).toISOString());
});

test("NOT-117: successful Cursor NDJSON with source text 'infra-attempt limit reached' does not detect or record availability", () => {
  const fixture = fs.readFileSync(
    path.join(fixtureDir, "fixtures/cursor-success-with-infra-attempt-limit-text.ndjson"),
    "utf8"
  );
  const cap = detectUsageCapFromRawLog(fixture, "cursor_local");
  assert.equal(cap, null);

  const logPath = path.join(process.env.AGENT_DEALER_HOME!, "cursor-false-positive.ndjson");
  fs.writeFileSync(logPath, fixture);
  assert.equal(detectUsageCapFromLog(logPath, "cursor_local"), null);
  assert.equal(runtimeAvailability("cursor_local").available, true);
});

test("NOT-117: Cursor billing_error and usage-limit result errors still detect", () => {
  const billing = fs.readFileSync(path.join(fixtureDir, "fixtures/cursor-billing-error.ndjson"), "utf8");
  const usage = fs.readFileSync(path.join(fixtureDir, "fixtures/cursor-result-usage-limit.ndjson"), "utf8");
  assert.ok(detectUsageCapFromRawLog(billing, "cursor_local"));
  assert.ok(detectUsageCapFromRawLog(usage, "cursor_local"));

  const rejected = [
    '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1784283600,"rateLimitType":"five_hour"}}',
  ].join("\n");
  assert.ok(detectUsageCapFromRawLog(rejected, "cursor_local"));
});

test("NOT-117: Cursor stderr trailer with usage limit still detects; bare 'limit reached' in stderr does not", () => {
  const withUsage =
    '{"type":"result","is_error":true,"result":"failed"}\n--- stderr ---\nError: usage limit reached for this account\n';
  assert.ok(detectUsageCapFromRawLog(withUsage, "cursor_local"));

  const bare =
    '{"type":"result","is_error":true,"result":"failed"}\n--- stderr ---\nError: infra-attempt limit reached\n';
  assert.equal(detectUsageCapFromRawLog(bare, "cursor_local"), null);
});

test("NOT-117: successful session ignores stderr usage-cap-like prose (structured path already empty)", () => {
  const raw =
    '{"type":"result","is_error":false,"result":"done"}\n--- stderr ---\nwarning: usage limit reached\n';
  assert.equal(detectUsageCapFromRawLog(raw, "cursor_local"), null);
});

test("NOT-117: successful Codex turn.completed skips text fallback even when stderr has usage-limit prose", () => {
  const raw = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"Done implementing."}}',
    '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}',
    "",
    "--- stderr ---",
    "npm warn: your usage limit reached for deprecated flag foo (unrelated to billing)",
  ].join("\n");
  assert.equal(detectUsageCapFromRawLog(raw, "codex_local"), null);

  const failed = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"turn.failed","error":{"message":"Rate limit exceeded"}}',
    "",
    "--- stderr ---",
    "noise",
  ].join("\n");
  assert.ok(detectUsageCapFromRawLog(failed, "codex_local"));
});

// ---------------------------------------------------------------------------
// NOT-439: every hard-cap path preserves the provider's future reset instead
// of the 30-minute fallback. Incident fixture: `2026-10-12T18:59:01Z` must
// persist exactly as `2026-10-12T18:59:01.000Z` on every path.
// ---------------------------------------------------------------------------

const NOT439_NOW = Date.parse("2026-10-12T18:16:20.154Z");
const NOT439_RESET = "2026-10-12T18:59:01.000Z";

test("NOT-439: Claude/Cursor result error text with a provider reset persists the exact boundary", () => {
  const raw =
    '{"type":"result","is_error":true,"result":"Rate limit exceeded for this account. Your usage window resets at 2026-10-12T18:59:01Z."}';
  const cap = recordUsageCapFromEvents(parseNdjson(raw), "claude_code", NOT439_NOW);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, NOT439_RESET);

  const avail = runtimeAvailability("claude_code", NOT439_NOW);
  assert.equal(avail.available, false);
  if (!avail.available) assert.equal(avail.until, NOT439_RESET);
});

test("NOT-439: Codex turn.failed and error.message with a provider reset persist the exact boundary", () => {
  const failed = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"turn.failed","error":{"message":"Rate limit exceeded. Your usage window resets at 2026-10-12T18:59:01Z."}}',
  ].join("\n");
  const fromFailed = detectUsageCapFromRawLog(failed, "codex_local", NOT439_NOW);
  assert.ok(fromFailed);
  assert.equal(fromFailed!.unavailableUntil, NOT439_RESET);

  const errEvent = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"error","message":"Usage limit reached. Your usage window resets at 2026-10-12T18:59:01Z."}',
  ].join("\n");
  const fromError = detectUsageCapFromRawLog(errEvent, "codex_local", NOT439_NOW);
  assert.ok(fromError);
  assert.equal(fromError!.unavailableUntil, NOT439_RESET);
});

test("NOT-439: guarded Cursor stderr fallback with a provider reset persists the exact boundary", () => {
  const raw =
    '{"type":"result","is_error":true,"result":"failed"}\n--- stderr ---\nError: usage limit reached for this account; resets at 2026-10-12T18:59:01Z\n';
  const detected = detectUsageCapFromRawLog(raw, "cursor_local", NOT439_NOW);
  assert.ok(detected);
  assert.equal(detected!.unavailableUntil, NOT439_RESET);

  const logPath = path.join(process.env.AGENT_DEALER_HOME!, "cursor-cap-reset.ndjson");
  fs.writeFileSync(logPath, raw);
  const cap = recordUsageCapFromLog(logPath, "cursor_local", NOT439_NOW);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, NOT439_RESET);
  const avail = runtimeAvailability("cursor_local", NOT439_NOW);
  assert.equal(avail.available, false);
  if (!avail.available) assert.equal(avail.until, NOT439_RESET);
});

test("NOT-439: Muse usage-cap failure with the incident reset persists the exact boundary", () => {
  const cap = recordMuseUsageCap(
    {
      kind: "usage_cap",
      message: "Subscription quota exhausted. Your usage window resets at 2026-10-12T18:59:01Z",
    },
    NOT439_NOW
  );
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, NOT439_RESET);

  const avail = runtimeAvailability("muse_code", NOT439_NOW);
  assert.equal(avail.available, false);
  if (!avail.available) assert.equal(avail.until, NOT439_RESET);
});

test("NOT-439: structured numeric resets accept seconds and milliseconds", () => {
  const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  const expected = new Date(1784283600 * 1000).toISOString();
  assert.equal(extractUsageCapReset({ resets: [1784283600] }, nowMs), expected);
  assert.equal(extractUsageCapReset({ resets: [1784283600 * 1000] }, nowMs), expected);
  // Structured wins over text when both are present.
  assert.equal(
    extractUsageCapReset({ resets: [1784283600], text: "resets at 2026-10-12T18:59:01Z" }, nowMs),
    expected
  );
});

test("NOT-439: past, malformed, or unrelated timestamps fall back and never create a cap", () => {
  const nowMs = Date.parse("2026-10-12T18:16:20.154Z");
  const fallback = new Date(nowMs + 1_800_000).toISOString();

  // Past structured reset and past text timestamp → fallback.
  assert.equal(extractUsageCapReset({ resets: [Date.parse("2020-01-01T00:00:00.000Z") / 1000] }, nowMs), null);
  assert.equal(extractUsageCapReset({ text: "Rate limit exceeded, reset at 2020-01-01T00:00:00Z" }, nowMs), null);

  // Malformed / non-ISO timestamps are ignored.
  assert.equal(extractUsageCapReset({ text: "Rate limit exceeded, reset at 2026-13-99T99:99:99Z" }, nowMs), null);
  assert.equal(extractUsageCapReset({ text: "Rate limit exceeded, reset soon (tomorrow at noon)" }, nowMs), null);
  assert.equal(extractUsageCapReset({ resets: ["2026-10-12T18:59:01Z", NaN, Infinity] }, nowMs), null);

  // A bare future timestamp with no cap signal is not a cap by itself.
  const timestampOnly =
    '{"type":"result","is_error":true,"result":"Completed at 2026-10-12T18:59:01Z without errors."}';
  assert.equal(detectUsageCapFromNdjson(timestampOnly, "claude_code", nowMs), null);
  assert.equal(runtimeAvailability("claude_code", nowMs).available, true);

  // An unrelated future stamp inside accepted cap text is not a reset.
  const unrelatedStamp =
    '{"type":"result","is_error":true,"result":"[2026-10-12T19:30:00Z] Rate limit exceeded for this account."}';
  const unrelatedCap = detectUsageCapFromNdjson(unrelatedStamp, "claude_code", nowMs);
  assert.ok(unrelatedCap);
  assert.equal(unrelatedCap!.unavailableUntil, fallback);

  // A cap signal whose reset is in the past still detects, but uses the fallback.
  const pastReset =
    '{"type":"result","is_error":true,"result":"Rate limit exceeded. Your usage window resets at 2020-01-01T00:00:00Z."}';
  const cap = detectUsageCapFromNdjson(pastReset, "claude_code", nowMs);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, fallback);
});

// NOT-733: every cap observation binds the sanitized current identity and the
// allowlisted cap message, consistently for all four runtimes.
test("recorded caps carry the current sanitized account identity and provider message", async () => {
  const { setAccountIdentityForTests } = await import("../capacity/account-identity.js");
  const { readRuntimeCapRow } = await import("../repository/runtime-availability.js");
  setAccountIdentityForTests({
    claude_code: "c***@example.com",
    codex_local: "d***@example.com",
    cursor_local: "u***@example.com",
    muse_code: "m***@example.com",
  });
  try {
    const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    assert.ok(recordUsageCapFromEvents(parseNdjson(claudeFixture), "claude_code", nowMs));
    assert.equal(readRuntimeCapRow("claude_code")?.accountId, "c***@example.com");
    assert.match(readRuntimeCapRow("claude_code")?.providerMessage ?? "", /limit rejected/);

    const codexEvents = [{ type: "turn.failed", error: { message: "usage limit reached, try later" } }];
    assert.ok(recordUsageCapFromEvents(codexEvents, "codex_local", nowMs));
    assert.equal(readRuntimeCapRow("codex_local")?.accountId, "d***@example.com");
    assert.match(readRuntimeCapRow("codex_local")?.providerMessage ?? "", /usage limit reached/);

    const cursorRaw = '{"type":"result","is_error":true,"result":"RATE_LIMITED: quota exceeded for this key"}';
    assert.ok(recordUsageCapFromEvents(parseNdjson(cursorRaw), "cursor_local", nowMs));
    assert.equal(readRuntimeCapRow("cursor_local")?.accountId, "u***@example.com");
    assert.match(readRuntimeCapRow("cursor_local")?.providerMessage ?? "", /quota exceeded/);

    assert.ok(recordMuseUsageCap({ kind: "usage_cap", message: "usage limit reached" }, nowMs));
    assert.equal(readRuntimeCapRow("muse_code")?.accountId, "m***@example.com");
    assert.equal(readRuntimeCapRow("muse_code")?.providerMessage, "usage limit reached");
  } finally {
    setAccountIdentityForTests(null);
  }
});

// NOT-733 round 7: a cap observed under one login must never persist against
// another after a mid-session account switch. The stale observation is
// dropped (null, no row) on every record path — log, events, and Muse.
test("stale session-start snapshots drop the observation on every record path", async () => {
  const { setAccountIdentityForTests, currentAccountKey } = await import(
    "../capacity/account-identity.js"
  );
  const { readRuntimeCapRow } = await import("../repository/runtime-availability.js");
  const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  setAccountIdentityForTests({
    claude_code: "old-operator@example.com",
    codex_local: "old-operator@example.com",
    cursor_local: "old-operator@example.com",
    muse_code: "old-operator@example.com",
  });
  // Session-start snapshots, captured adjacent to spawn.
  const old = {
    claude_code: currentAccountKey("claude_code"),
    codex_local: currentAccountKey("codex_local"),
    cursor_local: currentAccountKey("cursor_local"),
    muse_code: currentAccountKey("muse_code"),
  };
  // The operator switches accounts while the old sessions are still running.
  setAccountIdentityForTests({
    claude_code: "new-operator@example.com",
    codex_local: "new-operator@example.com",
    cursor_local: "new-operator@example.com",
    muse_code: "new-operator@example.com",
  });
  try {
    assert.equal(
      recordUsageCapFromEvents(parseNdjson(claudeFixture), "claude_code", nowMs, {
        observedAccountKey: old.claude_code,
      }),
      null
    );
    assert.equal(readRuntimeCapRow("claude_code"), null);

    const codexEvents = [{ type: "turn.failed", error: { message: "usage limit reached, try later" } }];
    assert.equal(
      recordUsageCapFromEvents(codexEvents, "codex_local", nowMs, {
        observedAccountKey: old.codex_local,
      }),
      null
    );
    assert.equal(readRuntimeCapRow("codex_local"), null);

    const cursorRaw =
      '{"type":"result","is_error":true,"result":"failed"}\n--- stderr ---\nError: usage limit reached for this account\n';
    const logPath = path.join(process.env.AGENT_DEALER_HOME!, "round7-stale-cursor.ndjson");
    fs.writeFileSync(logPath, cursorRaw);
    assert.equal(
      recordUsageCapFromLog(logPath, "cursor_local", nowMs, { observedAccountKey: old.cursor_local }),
      null
    );
    assert.equal(readRuntimeCapRow("cursor_local"), null);

    assert.equal(
      recordMuseUsageCap({ kind: "usage_cap", message: "usage limit reached" }, nowMs, {
        observedAccountKey: old.muse_code,
      }),
      null
    );
    assert.equal(readRuntimeCapRow("muse_code"), null);
  } finally {
    setAccountIdentityForTests(null);
  }
});

// NOT-733 round 7: a late old-account completion must not overwrite a
// current-account row; a matching snapshot persists under the snapshot key;
// unknown on either side keeps the previous behavior.
test("stale observations never overwrite a current-account row; matching snapshots persist", async () => {
  const { setAccountIdentityForTests } = await import("../capacity/account-identity.js");
  const { readRuntimeCapRow, runtimeCapVersion } = await import("../repository/runtime-availability.js");
  const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  setAccountIdentityForTests({
    claude_code: "new-operator@example.com",
    codex_local: "new-operator@example.com",
    cursor_local: null,
    muse_code: "new-operator@example.com",
  });
  try {
    assert.ok(
      recordUsageCapFromEvents(parseNdjson(claudeFixture), "claude_code", nowMs, {
        observedAccountKey: "new-operator@example.com",
      })
    );
    assert.equal(readRuntimeCapRow("claude_code")?.accountId, "new-operator@example.com");
    const before = readRuntimeCapRow("claude_code")!;
    const versionBefore = runtimeCapVersion("claude_code");

    // The old-account session completes after the switch: dropped, row untouched.
    assert.equal(
      recordUsageCapFromEvents(parseNdjson(claudeFixture), "claude_code", nowMs, {
        observedAccountKey: "old-operator@example.com",
      }),
      null
    );
    const after = readRuntimeCapRow("claude_code")!;
    assert.equal(after.accountId, "new-operator@example.com");
    assert.equal(after.unavailableUntil, before.unavailableUntil);
    assert.equal(after.observedAt, before.observedAt);
    assert.equal(runtimeCapVersion("claude_code"), versionBefore, "stale write must not bump the row");

    // Unknown snapshot (identity-less runtime at spawn) records under the current login.
    const codexEvents = [{ type: "turn.failed", error: { message: "usage limit reached, try later" } }];
    assert.ok(
      recordUsageCapFromEvents(codexEvents, "codex_local", nowMs, { observedAccountKey: null })
    );
    assert.equal(readRuntimeCapRow("codex_local")?.accountId, "new-operator@example.com");

    // Unknown current login keeps the session-start snapshot instead of dropping.
    const cursorRaw =
      '{"type":"result","is_error":true,"result":"failed"}\n--- stderr ---\nError: usage limit reached for this account\n';
    const logPath = path.join(process.env.AGENT_DEALER_HOME!, "round7-unknown-cursor.ndjson");
    fs.writeFileSync(logPath, cursorRaw);
    assert.ok(
      recordUsageCapFromLog(logPath, "cursor_local", nowMs, {
        observedAccountKey: "old-operator@example.com",
      })
    );
    assert.equal(readRuntimeCapRow("cursor_local")?.accountId, "old-operator@example.com");
  } finally {
    setAccountIdentityForTests(null);
  }
});

// NOT-181: Muse's cap comes from the parsed failure kind; NOT-439: a provider reset in the
// message is preserved, otherwise the fallback cooldown applies.
test("recordMuseUsageCap records muse_code availability only for a usage_cap failure", () => {
  clearAllRuntimeAvailability();
  const now = Date.parse("2026-09-20T00:00:00.000Z");
  assert.equal(recordMuseUsageCap(null, now), null);
  assert.equal(recordMuseUsageCap({ kind: "auth", message: "login is no longer valid" }, now), null);
  assert.equal(runtimeAvailability("muse_code", now).available, true);

  const cap = recordMuseUsageCap({ kind: "usage_cap", message: "usage limit reached" }, now);
  assert.equal(cap?.unavailableUntil, new Date(now + 1_800_000).toISOString());
  const availability = runtimeAvailability("muse_code", now);
  assert.equal(availability.available, false);
  assert.equal(runtimeAvailability("claude_code", now).available, true);
  clearAllRuntimeAvailability();
});

// ---------------------------------------------------------------------------
// NOT-733 round 4: secret-bearing provider text must never reach the display
// surface. Synthetic Authorization/Bearer + credential values are placed
// BEFORE and AFTER the cap phrase across every free-text extractor; the
// persisted provider message and reason must carry only the allowlisted
// category (+ separately parsed reset).
// ---------------------------------------------------------------------------

const ROUND4_SECRET_BEFORE = "SYNTHETIC_ROUND4_BEARER_BEFORE_001";
const ROUND4_SECRET_AFTER = "SYNTHETIC_ROUND4_CREDENTIAL_AFTER_002";

function assertRound4Clean(cap: { reason: string; providerMessage: string | null }): void {
  for (const secret of [ROUND4_SECRET_BEFORE, ROUND4_SECRET_AFTER]) {
    assert.ok(!cap.reason.includes(secret), `reason leaks synthetic secret: ${cap.reason}`);
    assert.ok(
      !(cap.providerMessage ?? "").includes(secret),
      `providerMessage leaks synthetic secret: ${cap.providerMessage}`
    );
  }
  assert.ok(!(cap.providerMessage ?? "").includes("Bearer"), "providerMessage carries auth material");
  assert.ok(!cap.reason.includes("Bearer"), "reason carries auth material");
}

test("NOT-733 round 4: result-error caps with secrets before/after yield only the allowlisted clause", () => {
  const nowMs = Date.parse("2026-10-12T18:16:20.154Z");
  const texts = [
    `Authorization: Bearer ${ROUND4_SECRET_BEFORE} — quota exceeded for this key; api_key=${ROUND4_SECRET_AFTER}`,
    `quota exceeded for this key; Authorization: Bearer ${ROUND4_SECRET_AFTER} (request ${ROUND4_SECRET_BEFORE})`,
  ];
  for (const text of texts) {
    const raw = JSON.stringify({ type: "result", is_error: true, result: text });
    for (const runtime of ["claude_code", "cursor_local"] as const) {
      const cap = detectUsageCapFromNdjson(raw, runtime, nowMs);
      assert.ok(cap, `expected detection for ${runtime}`);
      assert.equal(cap!.providerMessage, "quota exceeded");
      assertRound4Clean(cap!);
    }
  }
});

test("NOT-733 round 4: result-error caps with secrets still preserve the parsed reset", () => {
  const text =
    `Authorization: Bearer ${ROUND4_SECRET_BEFORE} quota exceeded. ` +
    `Resets at 2026-10-12T18:59:01Z api_key=${ROUND4_SECRET_AFTER}`;
  const raw = JSON.stringify({ type: "result", is_error: true, result: text });
  const cap = detectUsageCapFromNdjson(raw, "claude_code", NOT439_NOW);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, NOT439_RESET);
  assert.equal(cap!.providerMessage, `quota exceeded — resets ${NOT439_RESET}`);
  assertRound4Clean(cap!);
});

test("NOT-733 round 4: Codex failure messages with secrets before/after yield only the allowlisted clause", () => {
  const nowMs = Date.parse("2026-10-12T18:16:20.154Z");
  const messages = [
    `Authorization: Bearer ${ROUND4_SECRET_BEFORE} Rate limit exceeded (credential ${ROUND4_SECRET_AFTER})`,
    `Rate limit exceeded; retry with api_key=${ROUND4_SECRET_AFTER} after auth ${ROUND4_SECRET_BEFORE}`,
  ];
  for (const msg of messages) {
    const failed = detectUsageCapFromRawLog(
      `{"type":"thread.started","thread_id":"t1"}\n{"type":"turn.failed","error":{"message":${JSON.stringify(msg)}}}`,
      "codex_local",
      nowMs
    );
    assert.ok(failed, "expected turn.failed detection");
    assert.equal(failed!.providerMessage, "rate limit exceeded");
    assert.equal(failed!.reason, "codex_local usage capped — rate limit exceeded");
    assertRound4Clean(failed!);

    const errEvent = detectUsageCapFromRawLog(
      `{"type":"thread.started","thread_id":"t1"}\n{"type":"error","message":${JSON.stringify(msg)}}`,
      "codex_local",
      nowMs
    );
    assert.ok(errEvent, "expected error.message detection");
    assert.equal(errEvent!.providerMessage, "rate limit exceeded");
    assert.equal(errEvent!.reason, "codex_local usage capped — rate limit exceeded");
    assertRound4Clean(errEvent!);
  }
});

test("NOT-733 round 4: Codex failure with secrets still preserves the parsed reset", () => {
  const msg =
    `Authorization: Bearer ${ROUND4_SECRET_BEFORE} Rate limit exceeded. ` +
    `Resets at 2026-10-12T18:59:01Z (${ROUND4_SECRET_AFTER})`;
  const raw =
    `{"type":"thread.started","thread_id":"t1"}\n` +
    `{"type":"turn.failed","error":{"message":${JSON.stringify(msg)}}}`;
  const cap = detectUsageCapFromRawLog(raw, "codex_local", NOT439_NOW);
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, NOT439_RESET);
  assert.equal(cap!.providerMessage, `rate limit exceeded — resets ${NOT439_RESET}`);
  assert.equal(cap!.reason, `codex_local usage capped — rate limit exceeded — resets ${NOT439_RESET}`);
  assertRound4Clean(cap!);
});

test("NOT-733 round 4: stderr fallback with secrets before/after yields only the allowlisted clause", () => {
  const nowMs = Date.parse("2026-10-12T18:16:20.154Z");
  const stderrs = [
    `Authorization: Bearer ${ROUND4_SECRET_BEFORE}\nError: usage limit reached for this account\n`,
    `Error: usage limit reached for this account (credential ${ROUND4_SECRET_AFTER}; request ${ROUND4_SECRET_BEFORE})\n`,
  ];
  for (const stderr of stderrs) {
    const cursorRaw = `{"type":"result","is_error":true,"result":"failed"}\n--- stderr ---\n${stderr}`;
    const cursorCap = detectUsageCapFromRawLog(cursorRaw, "cursor_local", nowMs);
    assert.ok(cursorCap, "expected Cursor stderr-fallback detection");
    assert.equal(cursorCap!.providerMessage, "usage limit reached");
    assertRound4Clean(cursorCap!);

    const codexRaw =
      `{"type":"thread.started","thread_id":"t1"}\n` +
      `{"type":"turn.failed","error":{"message":"tool crashed: exit 1"}}\n` +
      `\n--- stderr ---\n${stderr}`;
    const codexCap = detectUsageCapFromRawLog(codexRaw, "codex_local", nowMs);
    assert.ok(codexCap, "expected Codex stderr-fallback detection");
    assert.equal(codexCap!.providerMessage, "usage limit reached");
    assertRound4Clean(codexCap!);
  }
});

test("NOT-733 round 4: Muse usage-cap failures with secrets before/after yield only the allowlisted clause", async () => {
  const { readRuntimeCapRow } = await import("../repository/runtime-availability.js");
  const nowMs = Date.parse("2026-10-12T18:16:20.154Z");
  const cases: Array<{ message: string; expected: string }> = [
    {
      message: `Authorization: Bearer ${ROUND4_SECRET_BEFORE} usage limit reached (key ${ROUND4_SECRET_AFTER})`,
      expected: "usage limit reached",
    },
    {
      message: `Subscription quota exhausted for key ${ROUND4_SECRET_AFTER}; auth ${ROUND4_SECRET_BEFORE}`,
      expected: "quota exceeded",
    },
    {
      message: `rate limited (429) after ${ROUND4_SECRET_BEFORE}; retry ${ROUND4_SECRET_AFTER}`,
      expected: "rate limit exceeded",
    },
  ];
  for (const { message, expected } of cases) {
    const cap = recordMuseUsageCap({ kind: "usage_cap", message }, nowMs);
    assert.ok(cap, `expected Muse detection for: ${expected}`);
    assert.equal(cap!.providerMessage, expected);
    assert.equal(cap!.reason, `muse_code usage capped — ${expected}`);
    assertRound4Clean(cap!);
    const row = readRuntimeCapRow("muse_code");
    assert.ok(row);
    assertRound4Clean({ reason: row!.reason, providerMessage: row!.providerMessage });
    clearAllRuntimeAvailability();
  }
});

test("NOT-733 round 4: Muse failure with secrets still preserves the parsed reset", () => {
  const cap = recordMuseUsageCap(
    {
      kind: "usage_cap",
      message:
        `Authorization: Bearer ${ROUND4_SECRET_BEFORE} Subscription quota exhausted. ` +
        `Resets at 2026-10-12T18:59:01Z (${ROUND4_SECRET_AFTER})`,
    },
    NOT439_NOW
  );
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, NOT439_RESET);
  assert.equal(cap!.providerMessage, `quota exceeded — resets ${NOT439_RESET}`);
  assertRound4Clean(cap!);
});

test("NOT-733 round 4: a secret-shaped structured limit type never reaches the display surface", () => {
  const nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  for (const rateLimitType of [`Bearer ${ROUND4_SECRET_BEFORE}`, ROUND4_SECRET_BEFORE]) {
    const raw = JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1784283600, rateLimitType },
    });
    const cap = detectUsageCapFromNdjson(raw, "claude_code", nowMs);
    assert.ok(cap);
    assert.equal(cap.limitType, null);
    assert.match(cap.providerMessage ?? "", /^plan limit rejected/);
    assertRound4Clean(cap);
  }

  const sane = detectUsageCapFromNdjson(
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1784283600, rateLimitType: "five_hour" },
    }),
    "claude_code",
    nowMs
  );
  assert.ok(sane);
  assert.equal(sane!.limitType, "five_hour");
  assert.match(sane!.providerMessage ?? "", /^five_hour limit rejected/);
});

test("NOT-733 round 4: category allowlist maps each recognized phrase and nothing else", async () => {
  const { capCategoryLabel, capDisplayMessage } = await import("./usage-cap.js");
  assert.equal(capCategoryLabel("Rate limit exceeded for this account."), "rate limit exceeded");
  assert.equal(capCategoryLabel("RATE_LIMITED: quota exceeded for this key"), "quota exceeded");
  assert.equal(capCategoryLabel("usage limit reached, try later"), "usage limit reached");
  assert.equal(capCategoryLabel("billing_error"), "billing error");
  assert.equal(capCategoryLabel("subscription limit reached"), "subscription limit reached");
  assert.equal(capCategoryLabel("Subscription quota exhausted"), "quota exceeded");
  assert.equal(capCategoryLabel("rate limited (429) and never reached a terminal event"), "rate limit exceeded");
  assert.equal(capCategoryLabel("something unrecognized entirely"), "usage limit reached");
  assert.equal(capDisplayMessage("quota exceeded", NOT439_RESET), `quota exceeded — resets ${NOT439_RESET}`);
  assert.equal(capDisplayMessage("quota exceeded", null), "quota exceeded");
});
