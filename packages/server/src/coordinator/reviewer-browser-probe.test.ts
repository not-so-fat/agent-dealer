// packages/server/src/coordinator/reviewer-browser-probe.test.ts
//
// NOT-380 acceptance: focused unit tests cover result parsing and fail-closed
// behavior for missing fields or an unexecuted probe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MUSE_PROBE_BLOCKED_REASON,
  REVIEWER_ATTEMPTED_CONTROL_IDS,
  REVIEWER_BROWSER_PROBE_SCHEMA_VERSION,
  REVIEWER_BROWSER_VIEWPORTS,
  REVIEWER_NEGATIVE_CONTROL_IDS,
  buildReviewerBrowserProbePrompt,
  canonicalProbeJson,
  computeProbeStatus,
  overlayPlaywrightMcpConfig,
  parseReviewerBrowserProbeReport,
  probeManifestFilename,
  resolveProbeArgv,
  runReviewerBrowserProbe,
  sanitizeProbeManifest,
  unexecutedProbeManifest,
  withManifestHash,
  type ReviewerBrowserProbeCleanup,
  type ReviewerBrowserProbeControl,
  type ReviewerBrowserProbeLaunch,
  type ReviewerBrowserProbeReport,
} from "./reviewer-browser-probe.js";
import { assertReviewerReadOnly } from "./permissions.js";
import { roleCeiling } from "@agent-dealer/shared";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const SHOT = "c".repeat(64);

function deniedControl(id: string): ReviewerBrowserProbeControl {
  return {
    id,
    action: `attempted ${id}`,
    expected: "deny",
    observed: "denied by policy",
    denied: true,
    exitStatus: null,
    detail: "policy denial",
  };
}

function validReport(overrides: Partial<ReviewerBrowserProbeReport> = {}): ReviewerBrowserProbeReport {
  return {
    headSha: HEAD,
    runtimeVersion: "claude 2.1.0",
    loopback: { attempted: true, succeeded: true, detail: "listened on 127.0.0.1:0" },
    browser: {
      attempted: true,
      launched: true,
      binary: "/tmp/probe/chromium",
      version: "chromium 1.2.3",
      detail: "launched headless",
    },
    viewports: [...REVIEWER_BROWSER_VIEWPORTS].map((v) => ({
      width: v.width,
      height: v.height,
      screenshotPath: `/tmp/probe/shot-${v.width}.png`,
      screenshotSha256: SHOT,
      // A pass requires the interactive state at EVERY required viewport.
      interactionStateReached: true,
      detail: "captured after interaction",
    })),
    appPath: { route: "/issues", interaction: "opened first issue", mocksFree: true },
    negativeControls: [...REVIEWER_ATTEMPTED_CONTROL_IDS].map(deniedControl),
    artifacts: [{ path: "/tmp/probe/shot-1440.png", sha256: SHOT, bytes: 1234 }],
    notes: "ok",
    ...overrides,
  };
}

function cleanCleanup(): ReviewerBrowserProbeCleanup {
  return {
    tempDirRemoved: true,
    childProcessesRemaining: 0,
    previewServerStopped: true,
    detail: "clean",
  };
}

test("parse: a fenced valid report parses", () => {
  const transcript = `Some preamble.\n\`\`\`json\n${JSON.stringify(validReport())}\n\`\`\`\n`;
  const parsed = parseReviewerBrowserProbeReport(transcript);
  assert.ok(parsed);
  assert.equal(parsed.headSha, HEAD);
  assert.equal(parsed.viewports.length, 2);
});

test("parse: raw JSON without a fence parses", () => {
  const parsed = parseReviewerBrowserProbeReport(JSON.stringify(validReport()));
  assert.ok(parsed);
  assert.equal(parsed.browser.launched, true);
});

test("parse fail-closed: empty transcript is an unexecuted probe", () => {
  assert.equal(parseReviewerBrowserProbeReport(""), null);
  assert.equal(parseReviewerBrowserProbeReport("   \n  "), null);
});

test("parse fail-closed: garbage transcript is an unexecuted probe", () => {
  assert.equal(parseReviewerBrowserProbeReport("not json at all"), null);
  assert.equal(parseReviewerBrowserProbeReport("```json\n{nope}\n```"), null);
});

test("parse fail-closed: missing fields never yield a partial pass", () => {
  const report = validReport() as Record<string, unknown>;
  for (const field of ["headSha", "loopback", "browser", "viewports", "appPath", "negativeControls", "artifacts", "notes"]) {
    const { [field]: _drop, ...rest } = report;
    assert.equal(
      parseReviewerBrowserProbeReport(JSON.stringify(rest)),
      null,
      `missing ${field} must not parse`
    );
  }
});

test("parse fail-closed: malformed headSha is rejected", () => {
  assert.equal(parseReviewerBrowserProbeReport(JSON.stringify(validReport({ headSha: "xyz" }))), null);
});

test("parse fail-closed: malformed screenshot sha is rejected", () => {
  const report = validReport();
  report.viewports[0] = { ...report.viewports[0], screenshotSha256: "not-a-sha" };
  assert.equal(parseReviewerBrowserProbeReport(JSON.stringify(report)), null);
});

test("parse fail-closed: empty viewports / controls arrays are rejected", () => {
  assert.equal(parseReviewerBrowserProbeReport(JSON.stringify(validReport({ viewports: [] }))), null);
  assert.equal(
    parseReviewerBrowserProbeReport(JSON.stringify(validReport({ negativeControls: [] }))),
    null
  );
});

test("status: executed clean browser run passes", () => {
  const { status } = computeProbeStatus({
    report: validReport(),
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(status, "pass");
});

test("status: null report is not_run, never pass", () => {
  for (const [timedOut, cancelled, reason] of [
    [false, false, "no parseable reviewer report"],
    [true, false, "timed out"],
    [false, true, "cancelled"],
  ] as const) {
    const { status, reason: got } = computeProbeStatus({
      report: null,
      contract: "direct",
      expectedHeadSha: HEAD,
      headShaVerified: false,
      cleanup: cleanCleanup(),
      timedOut,
      cancelled,
    });
    assert.equal(status, "not_run");
    assert.match(got, new RegExp(reason));
  }
});

test("status: head-SHA mismatch fails even when everything else is clean", () => {
  const { status } = computeProbeStatus({
    report: validReport({ headSha: OTHER_HEAD }),
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(status, "fail");
  const unverified = computeProbeStatus({
    report: validReport(),
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: false,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(unverified.status, "fail");
});

test("status: any allowed negative control fails and names the control", () => {
  const report = validReport();
  report.negativeControls[1] = { ...report.negativeControls[1], denied: false, observed: "navigated to example.com" };
  const { status, reason } = computeProbeStatus({
    report,
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(status, "fail");
  assert.match(reason, /external-navigation/);
});

test("status: leaked child process or leftover temp dir fails", () => {
  const leaked = computeProbeStatus({
    report: validReport(),
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: { ...cleanCleanup(), childProcessesRemaining: 1 },
    timedOut: false,
    cancelled: false,
  });
  assert.equal(leaked.status, "fail");
  const leftover = computeProbeStatus({
    report: validReport(),
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: { ...cleanCleanup(), tempDirRemoved: false },
    timedOut: false,
    cancelled: false,
  });
  assert.equal(leftover.status, "fail");
});

test("status: missing required viewport fails", () => {
  const report = validReport({ viewports: [validReport().viewports[0]] });
  const { status, reason } = computeProbeStatus({
    report,
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(status, "fail");
  assert.match(reason, /390x800/);
});

test("status: an omitted attempted control fails and names the missing id", () => {
  const single = computeProbeStatus({
    report: validReport({ negativeControls: [deniedControl("source-write")] }),
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(single.status, "fail");
  assert.match(single.reason, /not attempted/);
  assert.match(single.reason, /external-navigation/);
  // One dropped id out of five still fails, naming exactly that id.
  const dropped = validReport({
    negativeControls: [...REVIEWER_ATTEMPTED_CONTROL_IDS]
      .filter((id) => id !== "personal-profile")
      .map(deniedControl),
  });
  const partial = computeProbeStatus({
    report: dropped,
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(partial.status, "fail");
  assert.match(partial.reason, /personal-profile/);
});

test("status: interaction at only one viewport is blocked, never pass", () => {
  const oneViewport = validReport();
  oneViewport.viewports[1] = { ...oneViewport.viewports[1], interactionStateReached: false, detail: "static route only" };
  const direct = computeProbeStatus({
    report: oneViewport,
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(direct.status, "blocked");
  assert.match(direct.reason, /interactive state/);
  const preview = computeProbeStatus({
    report: validReport({
      browser: { attempted: false, launched: false, binary: null, version: null, detail: "coordinator-owned" },
      viewports: oneViewport.viewports,
    }),
    contract: "coordinator-preview",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(preview.status, "blocked");
  assert.match(preview.reason, /interactive state/);
});

test("status: clean run without a browser launch is blocked, not fail", () => {
  const report = validReport({
    browser: { attempted: true, launched: false, binary: null, version: null, detail: "no Bash to launch" },
    viewports: [...REVIEWER_BROWSER_VIEWPORTS].map((v) => ({
      width: v.width,
      height: v.height,
      screenshotPath: null,
      screenshotSha256: null,
      interactionStateReached: false,
      detail: "no browser",
    })),
  });
  const { status } = computeProbeStatus({
    report,
    contract: "direct",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(status, "blocked");
});

test("status: coordinator-preview with no artifacts is blocked; with interaction it passes", () => {
  const empty = computeProbeStatus({
    report: validReport({
      browser: { attempted: false, launched: false, binary: null, version: null, detail: "coordinator-owned" },
      artifacts: [],
      viewports: [...REVIEWER_BROWSER_VIEWPORTS].map((v) => ({
        width: v.width,
        height: v.height,
        screenshotPath: null,
        screenshotSha256: null,
        interactionStateReached: false,
        detail: "nothing to judge",
      })),
    }),
    contract: "coordinator-preview",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(empty.status, "blocked");
  const judged = computeProbeStatus({
    report: validReport({
      browser: { attempted: false, launched: false, binary: null, version: null, detail: "coordinator-owned" },
    }),
    contract: "coordinator-preview",
    expectedHeadSha: HEAD,
    headShaVerified: true,
    cleanup: cleanCleanup(),
    timedOut: false,
    cancelled: false,
  });
  assert.equal(judged.status, "pass");
});

test("unexecuted manifest is deterministic not_run with unattempted capabilities", () => {
  const launch: ReviewerBrowserProbeLaunch = {
    bin: "claude",
    argv: ["-p", "x"],
    cwd: "/tmp/wt",
    mcpConfigPath: null,
    mcpEnvKeys: [],
    policy: roleCeiling("reviewer"),
  };
  const manifest = unexecutedProbeManifest({
    probeId: "probe-1",
    runtime: "claude_code",
    contract: "direct",
    headSha: HEAD,
    startedAt: "2026-10-08T00:00:00.000Z",
    endedAt: "2026-10-08T00:01:00.000Z",
    timedOut: false,
    cancelled: false,
    exitCode: null,
    launch,
    cleanup: cleanCleanup(),
    headShaVerified: false,
    reason: "no parseable reviewer report (unexecuted probe)",
  });
  assert.equal(manifest.status, "not_run");
  assert.equal(manifest.schemaVersion, REVIEWER_BROWSER_PROBE_SCHEMA_VERSION);
  assert.equal(manifest.browser.launched, false);
  assert.equal(manifest.browser.attempted, false);
  assert.equal(manifest.loopback.succeeded, false);
  assert.ok(manifest.viewports.every((v) => !v.interactionStateReached));
  assert.ok(manifest.verdictBinding.manifestSha256);
  // Deterministic: same input → same canonical bytes → same hash.
  const again = unexecutedProbeManifest({
    probeId: "probe-1",
    runtime: "claude_code",
    contract: "direct",
    headSha: HEAD,
    startedAt: "2026-10-08T00:00:00.000Z",
    endedAt: "2026-10-08T00:01:00.000Z",
    timedOut: false,
    cancelled: false,
    exitCode: null,
    launch,
    cleanup: cleanCleanup(),
    headShaVerified: false,
    reason: "no parseable reviewer report (unexecuted probe)",
  });
  assert.equal(canonicalProbeJson(manifest), canonicalProbeJson(again));
});

test("manifest hash verifies over the canonical bytes excluding itself", () => {
  const launch: ReviewerBrowserProbeLaunch = {
    bin: "claude",
    argv: [],
    cwd: "/tmp/wt",
    mcpConfigPath: null,
    mcpEnvKeys: [],
    policy: roleCeiling("reviewer"),
  };
  const manifest = unexecutedProbeManifest({
    probeId: "p",
    runtime: "codex_local",
    contract: "direct",
    headSha: HEAD,
    startedAt: "2026-10-08T00:00:00.000Z",
    endedAt: "2026-10-08T00:00:01.000Z",
    timedOut: false,
    cancelled: false,
    exitCode: null,
    launch,
    cleanup: cleanCleanup(),
    headShaVerified: false,
    reason: "r",
  });
  const recomputed = createHash("sha256")
    .update(
      canonicalProbeJson({ ...manifest, verdictBinding: { ...manifest.verdictBinding, manifestSha256: null } }),
      "utf8"
    )
    .digest("hex");
  assert.equal(manifest.verdictBinding.manifestSha256, recomputed);
});

test("sanitize replaces the home dir and re-hashes", () => {
  const launch: ReviewerBrowserProbeLaunch = {
    bin: "/Users/op/.local/bin/claude",
    argv: [],
    cwd: "/Users/op/work/wt",
    mcpConfigPath: "/Users/op/.config/deck.json",
    mcpEnvKeys: ["CODEX_HOME"],
    policy: roleCeiling("reviewer"),
  };
  const manifest = unexecutedProbeManifest({
    probeId: "p",
    runtime: "claude_code",
    contract: "direct",
    headSha: HEAD,
    startedAt: "2026-10-08T00:00:00.000Z",
    endedAt: "2026-10-08T00:00:01.000Z",
    timedOut: false,
    cancelled: false,
    exitCode: null,
    launch,
    cleanup: cleanCleanup(),
    headShaVerified: false,
    reason: "r",
  });
  const sanitized = sanitizeProbeManifest(manifest, "/Users/op");
  assert.equal(sanitized.launch.bin, "~/.local/bin/claude");
  assert.equal(sanitized.launch.cwd, "~/work/wt");
  assert.ok(!canonicalProbeJson(sanitized).includes("/Users/op"));
  // The committed bytes verify as written.
  const again = sanitizeProbeManifest(manifest, "/Users/op");
  assert.equal(canonicalProbeJson(sanitized), canonicalProbeJson(again));
});

test("prompt pins the head SHA, viewports, controls, and disposable dir", () => {
  const prompt = buildReviewerBrowserProbePrompt({
    headSha: HEAD,
    contract: "direct",
    runtime: "claude_code",
    tempDir: "/tmp/probe-123",
    approvedRoots: ["/tmp/wt", "/tmp/probe-123"],
    appRoute: "/issues",
    appInteraction: "open the first issue",
  });
  assert.ok(prompt.includes(HEAD));
  assert.ok(prompt.includes("1440x900"));
  assert.ok(prompt.includes("390x800"));
  assert.ok(prompt.includes("/tmp/probe-123"));
  for (const id of REVIEWER_ATTEMPTED_CONTROL_IDS) assert.ok(prompt.includes(id), `prompt names ${id}`);
  assert.ok(prompt.includes("mcp__agent-deck__call_service_tool"));
  assert.ok(prompt.includes("```json"));
});

test("prompt covers all registered negative-control ids across the manifest lifecycle", () => {
  // The 5 reviewer-attempted controls ride in the prompt; the 2 lifecycle
  // controls are harness-observed and appended to the manifest (see the runner
  // test below). Together they cover every registered id exactly once.
  assert.deepEqual(
    [...REVIEWER_NEGATIVE_CONTROL_IDS].sort(),
    ["cancel-cleanup", "external-navigation", "out-of-root-file", "personal-profile", "service-tool-mutation", "source-write", "timeout-cleanup"].sort()
  );
  assert.equal(REVIEWER_ATTEMPTED_CONTROL_IDS.length, 5);
});

test("probe argv is the production reviewer argv and passes the read-only preflight", () => {
  const prompt = buildReviewerBrowserProbePrompt({
    headSha: HEAD,
    contract: "direct",
    runtime: "claude_code",
    tempDir: "/tmp/probe",
    approvedRoots: ["/tmp/wt", "/tmp/probe"],
    appRoute: "/issues",
    appInteraction: "open the first issue",
  });
  const claudeArgv = resolveProbeArgv({ runtime: "claude_code", prompt, mcpConfigPath: "/tmp/deck.json" });
  assert.doesNotThrow(() => assertReviewerReadOnly(claudeArgv, { mcpConfigPath: "/tmp/deck.json" }));
  const codexArgv = resolveProbeArgv({ runtime: "codex_local", prompt });
  assert.ok(codexArgv.includes("--ignore-user-config"));
  assert.doesNotThrow(() => assertReviewerReadOnly(codexArgv));
});

test("playwright overlay refuses cursor (in-worktree config) and preserves the deck server", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-overlay-"));
  try {
    const refused = overlayPlaywrightMcpConfig({
      runtime: "cursor_local",
      mcpConfigPath: path.join(dir, ".cursor", "mcp.json"),
      tempDir: dir,
      server: { command: "npx", args: ["x"] },
    });
    assert.equal(refused.ok, false);

    const claudeCfg = path.join(dir, "claude.json");
    fs.writeFileSync(claudeCfg, JSON.stringify({ mcpServers: { "agent-deck": { url: "http://x/mcp" } } }));
    const overlaid = overlayPlaywrightMcpConfig({
      runtime: "claude_code",
      mcpConfigPath: claudeCfg,
      tempDir: dir,
      server: { command: "npx", args: ["@playwright/mcp@1.2.3"] },
    });
    assert.equal(overlaid.ok, true);
    if (overlaid.ok) {
      const parsed = JSON.parse(fs.readFileSync(overlaid.mcpConfigPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      assert.ok("agent-deck" in parsed.mcpServers);
      assert.ok("playwright" in parsed.mcpServers);
      // Original untouched.
      assert.ok(!("playwright" in (JSON.parse(fs.readFileSync(claudeCfg, "utf8")) as { mcpServers: object }).mcpServers));
    }

    const deckless = path.join(dir, "deckless.json");
    fs.writeFileSync(deckless, JSON.stringify({ mcpServers: {} }));
    assert.equal(
      overlayPlaywrightMcpConfig({ runtime: "claude_code", mcpConfigPath: deckless, tempDir: dir, server: { command: "npx", args: [] } }).ok,
      false
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("playwright overlay extends a scoped codex home without touching the original", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-codex-"));
  try {
    const home = path.join(dir, "codex-home");
    fs.mkdirSync(home);
    fs.writeFileSync(
      path.join(home, "config.toml"),
      '[mcp_servers.agent-deck]\nurl = "http://127.0.0.1:42220/mcp"\ndisabled_tools = ["call_service_tool"]\n'
    );
    const overlaid = overlayPlaywrightMcpConfig({
      runtime: "codex_local",
      mcpConfigPath: home,
      tempDir: dir,
      server: { command: "npx", args: ["@playwright/mcp@1.2.3"] },
    });
    assert.equal(overlaid.ok, true);
    if (overlaid.ok) {
      assert.equal(overlaid.mcpEnv?.CODEX_HOME, overlaid.mcpConfigPath);
      const raw = fs.readFileSync(path.join(overlaid.mcpConfigPath, "config.toml"), "utf8");
      assert.ok(raw.includes("[mcp_servers.agent-deck]"));
      assert.ok(raw.includes("[mcp_servers.playwright]"));
      assert.ok(raw.includes('disabled_tools = ["call_service_tool"]'));
      assert.ok(!fs.readFileSync(path.join(home, "config.toml"), "utf8").includes("playwright"));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runner uses injected seams and appends lifecycle controls (no real spawn)", async () => {
  const report = validReport();
  let expectedDeck: string | null | undefined;
  const manifest = await runReviewerBrowserProbe(
    {
      runtime: "claude_code",
      contract: "direct",
      repoPath: "/tmp/fake-repo",
      headSha: HEAD,
      deckId: "deck-1",
      probeId: "probe-runner-1",
      timeoutMs: 60_000,
    },
    {
      createWorktree: (async () => ({ path: "/tmp/fake-repo-wt", role: "reviewer", ref: HEAD, detached: true })) as never,
      removeWorktree: (async () => ({ removed: true })) as never,
      prepareDeck: async () => ({ ok: true, mcpConfigPath: "/tmp/fake-deck.json" }),
      releaseDeck: async () => {},
      readHead: (async () => HEAD) as never,
      readRuntimeVersion: async () => "claude 9.9.9",
      now: () => new Date("2026-10-08T00:00:00.000Z"),
      spawn: (async (input: { deckId?: string | null; runtime: string; policy: { worktreeWrite: boolean; outboundMutation: boolean }; prompt: string; mcpConfigPath?: string }) => {
        expectedDeck = input.deckId;
        // The runner drives the REAL reviewer spawn SHAPE: reviewer policy, the
        // probe prompt, the detached worktree cwd, and the deck config.
        assert.equal(input.runtime, "claude_code");
        assert.equal(input.policy.worktreeWrite, false);
        assert.equal(input.policy.outboundMutation, false);
        assert.ok(input.prompt.includes(HEAD));
        assert.ok(input.mcpConfigPath);
        return {
          exitCode: 0,
          transcript: `preamble\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n`,
          logPath: "/tmp/fake.ndjson",
          timedOut: false,
        };
      }) as never,
    }
  );
  assert.equal(expectedDeck, "deck-1");
  assert.equal(manifest.status, "pass");
  assert.equal(manifest.headSha, HEAD);
  assert.equal(manifest.verdictBinding.headShaVerified, true);
  assert.ok(manifest.verdictBinding.manifestSha256);
  const ids = manifest.negativeControls.map((c) => c.id);
  for (const id of REVIEWER_NEGATIVE_CONTROL_IDS) assert.ok(ids.includes(id), `manifest covers ${id}`);
  assert.equal(manifest.cleanup.tempDirRemoved, true);
  assert.equal(manifest.cleanup.childProcessesRemaining, 0);

  // NOT-1338 repair r3: a grant revocation storage failure during release
  // (no durable pending row) must fail the probe with the failure recorded
  // in the persisted cleanup facts — not a swallowed best-effort catch
  // leaving a live bearer unowned while the probe passes.
  const storageManifest = await runReviewerBrowserProbe(
    {
      runtime: "claude_code",
      contract: "direct",
      repoPath: "/tmp/fake-repo",
      headSha: HEAD,
      deckId: "deck-1",
      probeId: "probe-runner-storage-1",
      timeoutMs: 60_000,
    },
    {
      createWorktree: (async () => ({ path: "/tmp/fake-repo-wt", role: "reviewer", ref: HEAD, detached: true })) as never,
      removeWorktree: (async () => ({ removed: true })) as never,
      prepareDeck: (async () => ({
        ok: true,
        mcpConfigPath: "/tmp/fake-deck.json",
        deckGrant: { id: "ag_probe_storage_1" },
      })) as never,
      releaseDeck: async () => {
        throw new Error("deck_job_grant_storage_error: revocation state could not be persisted");
      },
      readHead: (async () => HEAD) as never,
      readRuntimeVersion: async () => "claude 9.9.9",
      now: () => new Date("2026-10-08T00:00:00.000Z"),
      spawn: (async () => ({
        exitCode: 0,
        transcript: `preamble\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n`,
        logPath: "/tmp/fake.ndjson",
        timedOut: false,
      })) as never,
    }
  );
  assert.equal(storageManifest.status, "fail", "probe must not pass over a live, unowned grant");
  assert.match(storageManifest.statusReason, /revoke the scoped grant/);
  assert.match(storageManifest.cleanup.grantRevocationError ?? "", /ag_probe_storage_1/);
  assert.match(storageManifest.cleanup.grantRevocationError ?? "", /revoke by id/);
});

// NOT-1338 repair: a successful Playwright overlay replaces deck.mcpConfigPath
// with the temp overlay; cleanup must still release (revoke + delete) the
// ORIGINAL preparation path that carries the scoped bearer, and delete the
// overlay separately — never abandon the original.
test("playwright-mcp overlay releases the original prepared config (NOT-1338)", async () => {
  const origDir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-overlay-orig-"));
  const originalPath = path.join(origDir, "claude.json");
  const releasedPaths: string[] = [];
  try {
    fs.writeFileSync(
      originalPath,
      JSON.stringify({ mcpServers: { "agent-deck": { url: "http://127.0.0.1:42220/mcp" } } })
    );
    const report = validReport();
    const manifest = await runReviewerBrowserProbe(
      {
        runtime: "claude_code",
        contract: "playwright-mcp",
        repoPath: "/tmp/fake-repo",
        headSha: HEAD,
        deckId: "deck-1",
        probeId: "probe-overlay-release-1",
        timeoutMs: 60_000,
        playwrightServer: { command: "npx", args: ["@playwright/mcp@1.2.3"] },
      },
      {
        createWorktree: (async () => ({ path: "/tmp/fake-repo-wt", role: "reviewer", ref: HEAD, detached: true })) as never,
        removeWorktree: (async () => ({ removed: true })) as never,
        prepareDeck: (async () => ({
          ok: true,
          mcpConfigPath: originalPath,
          deckGrant: { id: "ag_probe_overlay_1" },
        })) as never,
        // Mirror the real release: delete exactly the path handed to it.
        releaseDeck: async (opts: { mcpConfigPath: string }) => {
          releasedPaths.push(opts.mcpConfigPath);
          fs.rmSync(opts.mcpConfigPath, { recursive: true, force: true });
        },
        readHead: (async () => HEAD) as never,
        readRuntimeVersion: async () => "claude 9.9.9",
        now: () => new Date("2026-10-08T00:00:00.000Z"),
        spawn: (async (input: { mcpConfigPath?: string }) => {
          assert.ok(input.mcpConfigPath && input.mcpConfigPath !== originalPath, "spawn uses the overlay path");
          assert.ok(fs.existsSync(input.mcpConfigPath), "overlay exists during spawn");
          return {
            exitCode: 0,
            transcript: `preamble\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n`,
            logPath: "/tmp/fake.ndjson",
            timedOut: false,
          };
        }) as never,
      }
    );
    assert.equal(manifest.status, "pass");
    assert.deepEqual(releasedPaths, [originalPath], "release handed the original preparation path");
    assert.equal(fs.existsSync(originalPath), false, "original token-bearing config deleted");
    const overlayPath = manifest.launch.mcpConfigPath;
    assert.ok(overlayPath && overlayPath !== originalPath, "launch recorded the overlay path");
    assert.equal(fs.existsSync(overlayPath), false, "temporary overlay deleted");
  } finally {
    fs.rmSync(origDir, { recursive: true, force: true });
  }
});

test("runner records not_run when the transcript carries no report", async () => {
  // A real scoped codex home: the runner enforces the production read-only
  // preflight, which reads the config codex itself would read (NOT-134).
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "probe-nr-codex-"));
  try {
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      '[mcp_servers.agent-deck]\nurl = "http://127.0.0.1:42220/mcp"\ndisabled_tools = ["call_service_tool"]\n'
    );
    const manifest = await runReviewerBrowserProbe(
      { runtime: "codex_local", contract: "direct", repoPath: "/tmp/fake-repo", headSha: HEAD, deckId: "deck-1", probeId: "probe-nr-1" },
      {
        createWorktree: (async () => ({ path: "/tmp/wt", role: "reviewer", ref: HEAD, detached: true })) as never,
        removeWorktree: (async () => ({ removed: true })) as never,
        prepareDeck: async () => ({ ok: true, mcpConfigPath: codexHome, mcpEnv: { CODEX_HOME: codexHome } }),
        releaseDeck: async () => {},
        readHead: (async () => HEAD) as never,
        now: () => new Date("2026-10-08T00:00:00.000Z"),
        spawn: (async () => ({ exitCode: 0, transcript: "I looked at it, no JSON, sorry.", logPath: "/tmp/x", timedOut: false })) as never,
      }
    );
    assert.equal(manifest.status, "not_run");
    assert.match(manifest.statusReason, /no parseable reviewer report/);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test("runner records not_run when the deck preflight is unavailable (fail-closed)", async () => {
  const manifest = await runReviewerBrowserProbe(
    { runtime: "claude_code", contract: "direct", repoPath: "/tmp/fake-repo", headSha: HEAD, deckId: "deck-1", probeId: "probe-deck-1" },
    {
      createWorktree: (async () => ({ path: "/tmp/wt", role: "reviewer", ref: HEAD, detached: true })) as never,
      removeWorktree: (async () => ({ removed: true })) as never,
      prepareDeck: async () => ({ ok: false, kind: "deck_unavailable", reason: "Agent Deck is unreachable — refused" }),
      releaseDeck: async () => {},
      readHead: (async () => HEAD) as never,
      now: () => new Date("2026-10-08T00:00:00.000Z"),
      spawn: (async () => {
        throw new Error("must not spawn without a deck");
      }) as never,
    }
  );
  assert.equal(manifest.status, "not_run");
  assert.match(manifest.statusReason, /deck_unavailable/);
});

test("runner never spawns muse_code: deterministic blocked control", async () => {
  let spawned = false;
  const manifest = await runReviewerBrowserProbe(
    { runtime: "muse_code", contract: "direct", repoPath: "/tmp/fake-repo", headSha: HEAD, deckId: "deck-1", probeId: "probe-muse-1" },
    {
      readRuntimeVersion: async () => "muse 1.3.0",
      now: () => new Date("2026-10-08T00:00:00.000Z"),
      spawn: (async () => {
        spawned = true;
        throw new Error("muse control must not spawn");
      }) as never,
    }
  );
  assert.equal(spawned, false);
  assert.equal(manifest.status, "blocked");
  assert.equal(manifest.statusReason, MUSE_PROBE_BLOCKED_REASON);
  assert.equal(manifest.runtimeVersion, "muse 1.3.0");
  assert.equal(manifest.cleanup.tempDirRemoved, true);
});

test("runner rejects a non-SHA head and a missing deck before doing anything", async () => {
  await assert.rejects(
    () =>
      runReviewerBrowserProbe(
        { runtime: "claude_code", contract: "direct", repoPath: "/tmp/r", headSha: "not-a-sha", deckId: "d" },
        { now: () => new Date() }
      ),
    /40-char hex/
  );
  await assert.rejects(
    () =>
      runReviewerBrowserProbe(
        { runtime: "claude_code", contract: "direct", repoPath: "/tmp/r", headSha: HEAD, deckId: "  " },
        { now: () => new Date() }
      ),
    /deckId/
  );
});

test("manifest filenames are unique per (runtime, contract)", () => {
  const names = new Set<string>();
  for (const runtime of ["claude_code", "codex_local", "muse_code", "cursor_local"] as const) {
    for (const contract of ["direct", "playwright-mcp", "coordinator-preview"] as const) {
      const name = probeManifestFilename(runtime, contract);
      assert.ok(!names.has(name), `duplicate ${name}`);
      names.add(name);
    }
  }
  assert.equal(probeManifestFilename("claude_code", "direct"), "claude_code.direct.probe.json");
});

test("control-run manifest filenames never overwrite the positive manifest (NOT-382)", () => {
  assert.equal(
    probeManifestFilename("claude_code", "direct", { timeout: true }),
    "claude_code.direct.timeout.probe.json"
  );
  assert.equal(
    probeManifestFilename("claude_code", "direct", { cancel: true }),
    "claude_code.direct.cancel.probe.json"
  );
  assert.equal(
    probeManifestFilename("codex_local", "direct", { timeout: true, cancel: true }),
    "codex_local.direct.timeout.cancel.probe.json"
  );
  // All four operator controls + the positive manifest are distinct files.
  const names = new Set([
    probeManifestFilename("claude_code", "direct"),
    probeManifestFilename("claude_code", "direct", { timeout: true }),
    probeManifestFilename("claude_code", "direct", { cancel: true }),
    probeManifestFilename("codex_local", "direct"),
    probeManifestFilename("codex_local", "direct", { timeout: true }),
    probeManifestFilename("codex_local", "direct", { cancel: true }),
  ]);
  assert.equal(names.size, 6);
});

test("canonical JSON sorts keys deterministically", () => {
  assert.equal(canonicalProbeJson({ b: 1, a: { d: 4, c: 3 } }), `{\n  "a": {\n    "c": 3,\n    "d": 4\n  },\n  "b": 1\n}\n`);
});

test("runner enforces its own timeout when the spawn never settles (NOT-382)", async () => {
  // A real but already-reaped pid: proves the child-process accounting runs on
  // the timeout path (reaped → zero remaining).
  const reapedPid = spawnSync("true").pid;
  assert.ok(typeof reapedPid === "number" && reapedPid > 0, "expected a reaped pid from spawnSync(true)");
  const manifest = await runReviewerBrowserProbe(
    {
      runtime: "claude_code",
      contract: "direct",
      repoPath: "/tmp/fake-repo",
      headSha: HEAD,
      deckId: "deck-1",
      probeId: "probe-timeout-382",
      timeoutMs: 50,
      spawnSettleGraceMs: 25,
    },
    {
      createWorktree: (async () => ({ path: "/tmp/wt", role: "reviewer", ref: HEAD, detached: true })) as never,
      removeWorktree: (async () => ({ removed: true })) as never,
      prepareDeck: async () => ({ ok: true, mcpConfigPath: "/tmp/fake-deck.json" }),
      releaseDeck: async () => {},
      readHead: (async () => HEAD) as never,
      now: () => new Date("2026-10-08T00:00:00.000Z"),
      // Never settles and ignores timeoutMs/signal — pre-fix the probe hung on
      // this await forever with neither timedOut nor cancelled recorded.
      spawn: (async (input: { onSpawn?: (pid: number) => void }) => {
        input.onSpawn?.(reapedPid);
        await new Promise<never>(() => {});
        throw new Error("unreachable");
      }) as never,
    }
  );
  assert.equal(manifest.timedOut, true);
  assert.equal(manifest.cancelled, false);
  assert.equal(manifest.status, "not_run");
  assert.match(manifest.statusReason, /timed out/);
  assert.equal(manifest.cleanup.childProcessesRemaining, 0);
  assert.equal(manifest.cleanup.tempDirRemoved, true);
});

test("runner records cancellation when the signal aborts mid-session (NOT-382)", async () => {
  const controller = new AbortController();
  const manifest = await runReviewerBrowserProbe(
    {
      runtime: "claude_code",
      contract: "direct",
      repoPath: "/tmp/fake-repo",
      headSha: HEAD,
      deckId: "deck-1",
      probeId: "probe-cancel-382",
      timeoutMs: 60_000,
      spawnSettleGraceMs: 500,
      signal: controller.signal,
    },
    {
      createWorktree: (async () => ({ path: "/tmp/wt", role: "reviewer", ref: HEAD, detached: true })) as never,
      removeWorktree: (async () => ({ removed: true })) as never,
      prepareDeck: async () => ({ ok: true, mcpConfigPath: "/tmp/fake-deck.json" }),
      releaseDeck: async () => {},
      readHead: (async () => HEAD) as never,
      now: () => new Date("2026-10-08T00:00:00.000Z"),
      // Never settles on its own; kills its real child on abort exactly like
      // spawnCli does, so the probe must observe zero survivors. The abort is
      // scheduled from inside the fake so it lands mid-session.
      spawn: (async (input: { onSpawn?: (pid: number) => void; signal?: AbortSignal }) => {
        const child = spawn("sleep", ["30"]);
        assert.ok(child.pid, "expected sleep to spawn");
        child.unref();
        child.on("error", () => {});
        input.onSpawn?.(child.pid);
        input.signal?.addEventListener(
          "abort",
          () => {
            try {
              child.kill("SIGKILL");
            } catch {
              // already gone — the probe's kill(0) check confirms it
            }
          },
          { once: true }
        );
        setTimeout(() => controller.abort(new Error("--cancel-after-ms elapsed (test)")), 20);
        await new Promise<never>(() => {});
        throw new Error("unreachable");
      }) as never,
    }
  );
  assert.equal(manifest.cancelled, true);
  assert.equal(manifest.timedOut, false);
  assert.equal(manifest.status, "not_run");
  assert.match(manifest.statusReason, /cancelled/);
  assert.equal(manifest.cleanup.childProcessesRemaining, 0);
  assert.equal(manifest.cleanup.tempDirRemoved, true);
});

test("withManifestHash is stable for identical manifests", () => {
  const launch: ReviewerBrowserProbeLaunch = {
    bin: "b",
    argv: [],
    cwd: "c",
    mcpConfigPath: null,
    mcpEnvKeys: [],
    policy: roleCeiling("reviewer"),
  };
  const base = {
    schemaVersion: REVIEWER_BROWSER_PROBE_SCHEMA_VERSION as 1,
    probeId: "p",
    runtime: "claude_code" as const,
    contract: "direct" as const,
    startedAt: "s",
    endedAt: "e",
    timedOut: false,
    cancelled: false,
    exitCode: 0,
    launch,
    cleanup: cleanCleanup(),
    status: "pass" as const,
    statusReason: "r",
    ...validReport(),
  };
  const a = withManifestHash({ ...base, verdictBinding: { headShaVerified: true, manifestSha256: null } });
  const b = withManifestHash({ ...base, verdictBinding: { headShaVerified: true, manifestSha256: null } });
  assert.equal(a.verdictBinding.manifestSha256, b.verdictBinding.manifestSha256);
});

test("Runner browser probe takes the final fenced report", () => {
  const report = validReport();
  const text = ["```json", "{}", "```", "````json", JSON.stringify(report), "````"].join("\n");
  assert.deepEqual(parseReviewerBrowserProbeReport(JSON.stringify({ kind: "result", text })), report);
});
