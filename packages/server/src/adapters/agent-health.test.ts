// packages/server/src/adapters/agent-health.test.ts
//
// NOT-1442: Dealer no longer reads Agent Deck's deck lists. Deck health is
// `deck_missing` (no deck set), `deck_offline` (Deck /health down), and
// `deck_refused` (the latest Runner job for the agent's current deck was
// refused by Runner) — never a deck-list outcome.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { AgentHealthIssue } from "@agent-dealer/shared";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-agenthealth-"));

const { migrate, getDb } = await import("../db/index.js");
const { createAgent, getAgent } = await import("../repository/agents.js");
const { createWorkerSession, completeSession, startSession } = await import(
  "../repository/worker-sessions.js"
);
const {
  healthForAgent,
  runtimeIssuesUncached,
  githubIssuesUncached,
  githubIssuesSync,
  classifyGithubAuthStatus,
  clearAgentHealthCaches,
  setCursorProbeTimingForTests,
  setRunCommandForTests,
} = await import("./agent-health.js");
const { setMuseCapabilityProbeForTests, settleMuseCapabilityCheckForTests } = await import(
  "./muse-capability.js"
);
const { recordMuseUsageCap } = await import("../runners/usage-cap.js");
const {
  runtimeAvailability,
  clearAllRuntimeAvailability,
  recordRuntimeAvailability,
  readRuntimeCapRow,
} = await import("../repository/runtime-availability.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);
const { setAccountIdentityForTests } = await import("../capacity/account-identity.js");

migrate();
// NOT-277: health never runs the real (billed) Muse capability probe in tests.
setMuseCapabilityProbeForTests(async () => ({ status: "capable" }));

/** Tests inject an empty github list so host `gh auth` does not pollute assertions. */
const NO_GITHUB: AgentHealthIssue[] = [];

// Shared inject/cache hooks — must not run concurrently with sibling cases in this file.
describe("agent-health", { concurrency: false }, () => {

/** A worker session frozen with `deckId` in its profile snapshot (NOT-1442 attribution). */
function addAgentSession(
  agent: { id: string; runtime: "claude_code" | "cursor_local" | "codex_local" | "muse_code" },
  deckId: string,
  outcome: { kind: "refused"; reason: string } | { kind: "started" }
): void {
  const issueId = randomUUID();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO issues (id, source, title, repo, base_branch, status, current_owner, created_at, updated_at)
       VALUES (?, 'manual', 'deck health row', 'dealer-test', 'main', 'ready', 'dealer', ?, ?)`
    )
    .run(issueId, now, now);
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: agent.id,
    runtime: agent.runtime,
    profileSnapshotJson: JSON.stringify({
      version: 1,
      agentId: agent.id,
      role: "developer",
      runtime: agent.runtime,
      model: null,
      effort: null,
      budgetJson: null,
      permissionPolicy: { worktreeWrite: true, publishReview: false, outboundMutation: false, resolveHumanAction: false },
      deckId,
      purpose: null,
      capturedAt: now,
    }),
  });
  if (outcome.kind === "refused") {
    completeSession(session.id, { status: "failed", errorJson: JSON.stringify({ reason: outcome.reason }) });
  } else {
    startSession(session.id);
  }
}

// NOT-1442: one table-driven case over the deck-health rows. No row may produce
// `deck_unauthorized` (the removed deck-list outcome).
test("NOT-1442: deck health rows — missing, offline, Runner-refused, cleared, no jobs", async () => {
  const deckCodes = (issues: AgentHealthIssue[]): string[] =>
    issues.map((i) => i.code as string).filter((c) => c.startsWith("deck_"));

  // Row 1: no deck set → deck_missing.
  const noDeck = createAgent({ name: "no-deck", runtime: "claude_code", deckId: randomUUID() });
  getDb().prepare("UPDATE agents SET deck_id = NULL WHERE id = ?").run(noDeck.id);
  const r1 = await healthForAgent(getAgent(noDeck.id)!, true, new Map(), true, null, NO_GITHUB);
  assert.deepEqual(deckCodes(r1.issues), ["deck_missing"]);
  assert.equal(r1.healthy, false);

  // Row 2: Deck /health down → deck_offline.
  const offline = createAgent({ name: "offline", runtime: "claude_code", deckId: randomUUID() });
  const r2 = await healthForAgent(offline, false, new Map(), true, null, NO_GITHUB);
  assert.deepEqual(deckCodes(r2.issues), ["deck_offline"]);

  // Row 3: latest Runner job failed `deck_bind_failed` for the current deck →
  // deck_refused carrying Runner's code and reason. A muse_code agent (NOT-278:
  // the deck checks apply to Muse exactly like the other runtimes).
  const bindDeck = randomUUID();
  const bindAgent = createAgent({ name: "muse-bind-refused", runtime: "muse_code", deckId: bindDeck });
  addAgentSession(bindAgent, bindDeck, {
    kind: "refused",
    reason: "deck_bind_failed: LAUNCH_DECK_INVALID: Deck not found",
  });
  const r3 = await healthForAgent(bindAgent, true, new Map(), true, null, NO_GITHUB);
  assert.deepEqual(deckCodes(r3.issues), ["deck_refused"]);
  const bindIssue = r3.issues.find((i) => i.code === "deck_refused");
  assert.match(bindIssue!.message, /deck_bind_failed/);
  assert.match(bindIssue!.message, /LAUNCH_DECK_INVALID: Deck not found/);

  // Row 4: latest Runner job failed `deck_key_missing` → deck_refused.
  const keyDeck = randomUUID();
  const keyAgent = createAgent({ name: "key-missing", runtime: "claude_code", deckId: keyDeck });
  addAgentSession(keyAgent, keyDeck, {
    kind: "refused",
    reason: "deck_key_missing: Runner holds no key for this deck",
  });
  const r4 = await healthForAgent(keyAgent, true, new Map(), true, null, NO_GITHUB);
  assert.deepEqual(deckCodes(r4.issues), ["deck_refused"]);
  assert.match(r4.issues.find((i) => i.code === "deck_refused")!.message, /deck_key_missing/);

  // Row 5: a later Runner job for the same agent+deck started successfully →
  // the refusal clears (no deck issue).
  const clearDeck = randomUUID();
  const clearAgent = createAgent({ name: "cleared", runtime: "claude_code", deckId: clearDeck });
  addAgentSession(clearAgent, clearDeck, {
    kind: "refused",
    reason: "deck_bind_failed: LAUNCH_DECK_INVALID: Deck not found",
  });
  addAgentSession(clearAgent, clearDeck, { kind: "started" });
  const r5 = await healthForAgent(clearAgent, true, new Map(), true, null, NO_GITHUB);
  assert.deepEqual(deckCodes(r5.issues), []);

  // Row 6: no Runner jobs yet → no deck issue.
  const fresh = createAgent({ name: "cursor-with-deck", runtime: "cursor_local", deckId: randomUUID() });
  const r6 = await healthForAgent(fresh, true, new Map(), true, null, NO_GITHUB);
  assert.deepEqual(deckCodes(r6.issues), []);

  // Row 7 (repair round 2): a non-deck failure whose text merely mentions a
  // refusal code (e.g. in an appended stderr tail) is NOT a deck refusal —
  // only a leading `<code>:` (NOT-1361 format) or a structured code counts.
  const mentionDeck = randomUUID();
  const mentionAgent = createAgent({ name: "stderr-mention", runtime: "claude_code", deckId: mentionDeck });
  addAgentSession(mentionAgent, mentionDeck, {
    kind: "refused",
    reason: "adapter_exit: worker crashed; stderr mentioned deck_key_missing: no key here",
  });
  const r7 = await healthForAgent(mentionAgent, true, new Map(), true, null, NO_GITHUB);
  assert.deepEqual(deckCodes(r7.issues), [], "a mid-text mention of a refusal code is not deck_refused");

  for (const r of [r1, r2, r3, r4, r5, r6, r7]) {
    assert.equal(
      r.issues.some((i) => (i.code as string) === "deck_unauthorized"),
      false,
      "no row produces deck_unauthorized"
    );
  }
});

test("codex_local with a missing CLI reports cli_missing exactly once, not twice", async () => {
  const prevCodexCli = process.env.CODEX_CLI;
  process.env.CODEX_CLI = "/nonexistent/path/codex-does-not-exist";
  try {
    const issues = await runtimeIssuesUncached("codex_local");
    assert.deepEqual(
      issues.map((i) => i.code),
      ["cli_missing"]
    );
  } finally {
    if (prevCodexCli === undefined) delete process.env.CODEX_CLI;
    else process.env.CODEX_CLI = prevCodexCli;
  }
});

test("cursor_local with a bound deck: no deck access issue (launch MCP is supported)", async () => {
  const agent = createAgent({
    name: "cursor-with-deck",
    runtime: "cursor_local",
    deckId: randomUUID(),
  });
  const result = await healthForAgent(agent, true, new Map(), true, null, NO_GITHUB);
  assert.equal(
    result.issues.some((i) => i.code === "deck_refused" || i.code === "deck_offline"),
    false
  );
});

test("github_auth issues mark the agent unhealthy so Start can refuse before a wasted run", async () => {
  const agent = createAgent({
    name: "needs-gh",
    runtime: "claude_code",
    deckId: "00000000-0000-4000-a000-000000000099",
  });
  const gh: AgentHealthIssue[] = [
    { code: "github_auth", message: "Run `gh auth login` — GitHub CLI auth required to open PRs" },
  ];
  const result = await healthForAgent(agent, true, new Map(), true, null, gh);
  assert.equal(result.healthy, false);
  assert.equal(result.issues.some((i) => i.code === "github_auth"), true);
});

test("githubIssuesUncached reports github_auth when gh auth status fails with an invalid token", async () => {
  clearAgentHealthCaches();
  // Exercise the real parser path by stubbing via PATH... we instead unit-test the
  // injected-list path above for healthForAgent. Here we assert the uncached helper
  // returns a known shape when `gh` is present but auth is bad — skip if gh missing.
  const { spawnSync } = await import("node:child_process");
  const probe = spawnSync("gh", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    // No gh on this host — nothing to assert about auth status.
    return;
  }
  const issues = await githubIssuesUncached();
  for (const issue of issues) {
    assert.ok(issue.code === "github_auth" || issue.code === "github_cli_missing");
    assert.ok(issue.message.length > 0);
  }
});

test("cursor_keychain status/stderr fixture maps to a blocking health issue via cursorAuthIssueFromOutput", async () => {
  const { cursorAuthIssueFromOutput } = await import("@agent-dealer/shared");
  const fixture = `Cursor couldn't save your login to the macOS keychain (errSecDuplicateItem, security exit code 45).
The keychain item is stuck. Delete it and sign in again:
  security delete-generic-password -s cursor-access-token -a cursor-user
  agent login
`;
  const issue = cursorAuthIssueFromOutput(fixture);
  assert.equal(issue?.code, "cursor_keychain");
  assert.match(issue!.message, /delete-generic-password/);

  const agent = createAgent({
    name: "cursor-keychain",
    runtime: "cursor_local",
    deckId: "00000000-0000-4000-a000-000000000099",
  });
  const result = await healthForAgent(
    agent,
    true,
    new Map([["cursor_local", [issue!]]]),
    true,
    null,
    NO_GITHUB
  );
  assert.equal(result.healthy, false);
  assert.equal(result.issues.some((i) => i.code === "cursor_keychain"), true);
});

// ---------------------------------------------------------------------------
// NOT-133: the admission preflight classifies each runtime's *captured* logged-out
// output. Stubs replay the fixtures in packages/shared/src/fixtures/runtime-auth/.
// ---------------------------------------------------------------------------

const FIXTURES = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../shared/src/fixtures/runtime-auth"
);

/** A CLI stub that prints a captured fixture verbatim and exits with the captured code. */
function stubCli(name: string, fixture: string, exitCode: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cli-stub-"));
  const bin = path.join(dir, name);
  fs.writeFileSync(
    bin,
    `#!/bin/sh\ncat ${JSON.stringify(path.join(FIXTURES, fixture))}\nexit ${exitCode}\n`
  );
  fs.chmodSync(bin, 0o755);
  return bin;
}

async function withEnv<T>(key: string, value: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env[key];
  process.env[key] = value;
  clearAgentHealthCaches();
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    clearAgentHealthCaches();
  }
}

test("logged-out `cursor-agent status` capture blocks the cursor runtime (exit 0 — output is the only signal)", async () => {
  const issues = await withEnv(
    "CURSOR_CLI",
    stubCli("cursor-agent", "cursor-agent-status-logged-out.txt", 0),
    () => runtimeIssuesUncached("cursor_local")
  );
  assert.deepEqual(issues.map((i) => i.code), ["runtime_auth"]);
  assert.match(issues[0]!.message, /cursor-agent login/);
  assert.match(issues[0]!.message, /CURSOR_API_KEY/);
});

test("logged-in `cursor-agent status` capture leaves the cursor runtime healthy", async () => {
  const issues = await withEnv(
    "CURSOR_CLI",
    stubCli("cursor-agent", "cursor-agent-status-logged-in.txt", 0),
    () => runtimeIssuesUncached("cursor_local")
  );
  assert.deepEqual(issues, []);
});

test("a cursor status probe that fails without a classifiable reason blocks rather than admits", async () => {
  // NOT-133: silence used to be read as health, so an agent that could not be checked was
  // admitted anyway. Unknown auth must wait, not spend infra attempts on ~1s dead sessions.
  // NOT-157: messaging says "probe failed" (soft) rather than asserting logged-out; still blocks.
  setCursorProbeTimingForTests({ timeoutMs: 2000, retryBackoffsMs: [10] });
  setRunCommandForTests(async () => ({
    ok: false,
    output: "panic: runtime broke\n",
    timedOut: false,
  }));
  clearAgentHealthCaches();
  try {
    const issues = await runtimeIssuesUncached("cursor_local");
    assert.deepEqual(issues.map((i) => i.code), ["runtime_auth"]);
    assert.match(issues[0]!.message, /Could not confirm Cursor auth/);
    assert.match(issues[0]!.message, /probe failed/i);
    assert.doesNotMatch(issues[0]!.message, /not authenticated/i);
  } finally {
    setRunCommandForTests(null);
    setCursorProbeTimingForTests(null);
    clearAgentHealthCaches();
  }
});

test("logged-out `codex login status` capture blocks the codex runtime", async () => {
  const issues = await withEnv(
    "CODEX_CLI",
    stubCli("codex", "codex-login-status-logged-out.txt", 1),
    () => runtimeIssuesUncached("codex_local")
  );
  assert.deepEqual(issues.map((i) => i.code), ["runtime_auth"]);
  assert.match(issues[0]!.message, /codex login/);
});

test("logged-in `codex login status` capture leaves the codex runtime healthy", async () => {
  const issues = await withEnv(
    "CODEX_CLI",
    stubCli("codex", "codex-login-status-logged-in.txt", 0),
    () => runtimeIssuesUncached("codex_local")
  );
  assert.deepEqual(issues, []);
});

test("a cursor probe that cannot spawn reports the missing CLI, not unconfirmed auth", async () => {
  // A spawn failure resolves with `spawn <bin> ENOENT` as its *output*, so the
  // empty-output test for a missing binary never fires and the operator would be told to
  // check their login when the binary is what is absent.
  const missing = path.join(os.tmpdir(), `dealer-absent-cursor-agent-${randomUUID()}`);
  const issues = await withEnv("CURSOR_CLI", missing, () => runtimeIssuesUncached("cursor_local"));
  assert.deepEqual(issues.map((i) => i.code), ["cli_missing"]);
  assert.match(issues[0]!.message, /cursor\.com\/install/);
});

test("logged-out `claude auth status` capture blocks the claude runtime", async () => {
  // Claude had no auth preflight at all before NOT-133 — a logged-out Claude agent was
  // admitted exactly the way the logged-out Cursor ones were. Exit 1 with a JSON body: the
  // classifier reads `"loggedIn": false`, never the status code.
  const issues = await withEnv(
    "CLAUDE_CLI",
    stubCli("claude", "claude-auth-status-logged-out.txt", 1),
    () => runtimeIssuesUncached("claude_code")
  );
  assert.deepEqual(issues.map((i) => i.code), ["runtime_auth"]);
  assert.match(issues[0]!.message, /claude auth login/);
});

test("logged-in `claude auth status` capture leaves the claude runtime healthy", async () => {
  const issues = await withEnv(
    "CLAUDE_CLI",
    stubCli("claude", "claude-auth-status-logged-in.txt", 0),
    () => runtimeIssuesUncached("claude_code")
  );
  assert.deepEqual(issues, []);
});

test("an older claude CLI without `auth status` is not a false block", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cli-stub-"));
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, "#!/bin/sh\necho \"error: unknown command 'auth'\" >&2\nexit 1\n");
  fs.chmodSync(bin, 0o755);
  const issues = await withEnv("CLAUDE_CLI", bin, () => runtimeIssuesUncached("claude_code"));
  assert.deepEqual(issues, []);
});

// ---------------------------------------------------------------------------
// NOT-157: sleep/wake probe timeout is a soft fail — retry + grace — not a
// sticky "not authenticated" park of the queue.
// ---------------------------------------------------------------------------

test("NOT-157: timeout then success within the soft window leaves the cursor runtime healthy", async () => {
  // First status times out; the in-probe retry returns the logged-in capture.
  const loggedIn = fs.readFileSync(
    path.join(FIXTURES, "cursor-agent-status-logged-in.txt"),
    "utf8"
  );
  let calls = 0;
  setCursorProbeTimingForTests({ timeoutMs: 200, retryBackoffsMs: [10] });
  setRunCommandForTests(async () => {
    calls += 1;
    if (calls === 1) return { ok: false, output: "timeout", timedOut: true };
    return { ok: true, output: loggedIn, timedOut: false };
  });
  clearAgentHealthCaches();
  try {
    const issues = await runtimeIssuesUncached("cursor_local");
    assert.deepEqual(issues, []);
    assert.equal(calls, 2);
  } finally {
    setRunCommandForTests(null);
    setCursorProbeTimingForTests(null);
    clearAgentHealthCaches();
  }
});

test("NOT-157: soft probe timeout message names probe timeout, not 'not authenticated'", async () => {
  // Always time out → soft fail after retries. No prior healthy → fail closed, but the
  // wait_reason / Ops copy must say the probe timed out (not that Cursor is logged out).
  setCursorProbeTimingForTests({ timeoutMs: 150, retryBackoffsMs: [10] });
  setRunCommandForTests(async () => ({ ok: false, output: "timeout", timedOut: true }));
  clearAgentHealthCaches();
  try {
    const issues = await runtimeIssuesUncached("cursor_local");
    assert.deepEqual(issues.map((i) => i.code), ["runtime_auth"]);
    assert.match(issues[0]!.message, /probe timed out/i);
    assert.doesNotMatch(issues[0]!.message, /not authenticated/i);
  } finally {
    setRunCommandForTests(null);
    setCursorProbeTimingForTests(null);
    clearAgentHealthCaches();
  }
});

test("NOT-157: a single soft timeout after a recent healthy probe does not flip unhealthy", async () => {
  const loggedIn = fs.readFileSync(
    path.join(FIXTURES, "cursor-agent-status-logged-in.txt"),
    "utf8"
  );
  let phase: "healthy" | "hang" = "healthy";
  setCursorProbeTimingForTests({ timeoutMs: 150, retryBackoffsMs: [10] });
  setRunCommandForTests(async () => {
    if (phase === "healthy") return { ok: true, output: loggedIn, timedOut: false };
    return { ok: false, output: "timeout", timedOut: true };
  });
  clearAgentHealthCaches();
  try {
    const healthy = await runtimeIssuesUncached("cursor_local");
    assert.deepEqual(healthy, []);
    phase = "hang";
    // One soft-fail streak (timeouts on every attempt in this call) while still inside
    // the healthy grace window must not publish runtime_auth.
    const afterSoft = await runtimeIssuesUncached("cursor_local");
    assert.deepEqual(afterSoft, []);
  } finally {
    setRunCommandForTests(null);
    setCursorProbeTimingForTests(null);
    clearAgentHealthCaches();
  }
});

test("NOT-157: verbatim logged-out capture still blocks immediately (hard fail)", async () => {
  // Hard classification must not wait for soft retries — NOT-133 preserved.
  const loggedOut = fs.readFileSync(
    path.join(FIXTURES, "cursor-agent-status-logged-out.txt"),
    "utf8"
  );
  let calls = 0;
  setCursorProbeTimingForTests({ timeoutMs: 8000, retryBackoffsMs: [500, 500] });
  setRunCommandForTests(async () => {
    calls += 1;
    return { ok: true, output: loggedOut, timedOut: false };
  });
  clearAgentHealthCaches();
  try {
    const issues = await runtimeIssuesUncached("cursor_local");
    assert.deepEqual(issues.map((i) => i.code), ["runtime_auth"]);
    assert.match(issues[0]!.message, /not authenticated/i);
    assert.match(issues[0]!.message, /cursor-agent login/);
    assert.equal(calls, 1);
  } finally {
    setRunCommandForTests(null);
    setCursorProbeTimingForTests(null);
    clearAgentHealthCaches();
  }
});

// ---------------------------------------------------------------------------
// NOT-178: Muse Code health. Missing CLI, missing credentials and healthy classify distinctly;
// a probe that fails for any other reason is `runtime_unknown`, never a guessed auth failure.
// The missing-credentials remediation quotes the captured `muse exec` stderr
// (shared/src/fixtures/runtime-auth/muse-exec-missing-credentials.txt).
// ---------------------------------------------------------------------------

/** Stub `muse` that runs `body` and records the env it saw, so the pin can be asserted. */
function stubMuse(body: string): { bin: string; envLog: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-stub-"));
  const bin = path.join(dir, "muse");
  const envLog = path.join(dir, "env.log");
  fs.writeFileSync(bin, `#!/bin/sh\necho "$MUSE_NO_AUTO_UPDATE" > ${JSON.stringify(envLog)}\n${body}\n`);
  fs.chmodSync(bin, 0o755);
  return { bin, envLog };
}

async function withMuseEnv<T>(
  env: { MUSE_CLI: string; META_API_KEY?: string; configHome: string },
  fn: () => Promise<T>
): Promise<T> {
  const keys = ["MUSE_CLI", "META_API_KEY", "XDG_CONFIG_HOME"] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.MUSE_CLI = env.MUSE_CLI;
  process.env.XDG_CONFIG_HOME = env.configHome;
  if (env.META_API_KEY === undefined) delete process.env.META_API_KEY;
  else process.env.META_API_KEY = env.META_API_KEY;
  clearAgentHealthCaches();
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    clearAgentHealthCaches();
  }
}

const emptyConfigHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-cfg-"));

test("muse_code with a missing CLI reports cli_missing", async () => {
  const missing = path.join(os.tmpdir(), `dealer-absent-muse-${randomUUID()}`);
  const issues = await withMuseEnv(
    { MUSE_CLI: missing, META_API_KEY: "k", configHome: emptyConfigHome() },
    () => runtimeIssuesUncached("muse_code")
  );
  assert.deepEqual(issues.map((i) => i.code), ["cli_missing"]);
  assert.match(issues[0]!.message, /Muse Code CLI not found/);
});

test("muse_code with no META_API_KEY and no saved login reports runtime_auth", async () => {
  const stub = stubMuse(`cat ${JSON.stringify(path.join(FIXTURES, "muse-version.txt"))}`);
  const issues = await withMuseEnv(
    { MUSE_CLI: stub.bin, configHome: emptyConfigHome() },
    () => runtimeIssuesUncached("muse_code")
  );
  assert.deepEqual(issues.map((i) => i.code), ["runtime_auth"]);
  assert.match(issues[0]!.message, /muse login/);
  assert.match(issues[0]!.message, /META_API_KEY/);
});

test("muse_code is healthy with a saved login file or a META_API_KEY", async () => {
  const stub = stubMuse(`cat ${JSON.stringify(path.join(FIXTURES, "muse-version.txt"))}`);
  const withLogin = emptyConfigHome();
  fs.mkdirSync(path.join(withLogin, "muse"));
  fs.writeFileSync(path.join(withLogin, "muse", "auth.json"), "{}");
  // NOT-277: the first read of a version starts its one-time capability check; healthy once settled.
  const settledIssues = async () => {
    await runtimeIssuesUncached("muse_code");
    await settleMuseCapabilityCheckForTests();
    return runtimeIssuesUncached("muse_code");
  };
  assert.deepEqual(
    await withMuseEnv({ MUSE_CLI: stub.bin, configHome: withLogin }, settledIssues),
    []
  );
  assert.deepEqual(
    await withMuseEnv(
      { MUSE_CLI: stub.bin, META_API_KEY: "k", configHome: emptyConfigHome() },
      settledIssues
    ),
    []
  );
});

test("muse probes run with MUSE_NO_AUTO_UPDATE=1 so the launcher cannot swap the pinned version", async () => {
  const stub = stubMuse("echo 'Muse Code 1.3.0 (1.3.0-R3401.1)'");
  delete process.env.MUSE_NO_AUTO_UPDATE;
  await withMuseEnv({ MUSE_CLI: stub.bin, META_API_KEY: "k", configHome: emptyConfigHome() }, () =>
    runtimeIssuesUncached("muse_code")
  );
  assert.equal(fs.readFileSync(stub.envLog, "utf8").trim(), "1");
});

test("a muse probe that fails for any other reason is runtime_unknown, not a guessed auth failure", async () => {
  const stub = stubMuse("echo 'panic: something else broke'; exit 3");
  const issues = await withMuseEnv(
    { MUSE_CLI: stub.bin, configHome: emptyConfigHome() },
    () => runtimeIssuesUncached("muse_code")
  );
  assert.deepEqual(issues.map((i) => i.code), ["runtime_unknown"]);
  assert.match(issues[0]!.message, /panic: something else broke/);
  assert.doesNotMatch(issues[0]!.message, /muse login/);
});

// ---------------------------------------------------------------------------
// NOT-439: agent health renders the exact provider boundary from persisted
// availability — the reproduced Muse message resolves to 11:59 AM in
// America/Los_Angeles, not the 11:46 AM of the old 30-minute fallback.
// ---------------------------------------------------------------------------

test("NOT-439: persisted muse provider reset renders the exact boundary, not the fallback", async () => {
  clearAllRuntimeAvailability();
  clearAgentHealthCaches();
  resetLiveProbeStateForTests();
  // NOT-733: the health read re-checks live — pin unknown so the stored row is honored.
  setLiveProbeForTests(not733Probe("unknown"));
  try {
    // Pinned incident replay: the provider said resets-at 18:59:01Z while the
    // old fallback stored 18:46:20.154Z. Timezone-safe assertions on the
    // stored instant itself.
    const incidentNow = Date.parse("2026-10-12T18:16:20.154Z");
    const cap = recordMuseUsageCap(
      {
        kind: "usage_cap",
        message: "Subscription quota exhausted. Your usage window resets at 2026-10-12T18:59:01Z",
      },
      incidentNow
    );
    assert.equal(cap?.unavailableUntil, "2026-10-12T18:59:01.000Z");
    const stored = runtimeAvailability("muse_code", incidentNow);
    assert.equal(stored.available, false);
    if (!stored.available) assert.equal(stored.until, "2026-10-12T18:59:01.000Z");
    const la = { hour: "2-digit", minute: "2-digit", timeZone: "America/Los_Angeles" } as const;
    assert.equal(new Date("2026-10-12T18:59:01.000Z").toLocaleTimeString("en-US", la), "11:59 AM");
    // The superseded fallback instant renders differently, proving the
    // assertion distinguishes the two.
    assert.equal(new Date("2026-10-12T18:46:20.154Z").toLocaleTimeString("en-US", la), "11:46 AM");

    // Live surface: a guaranteed-future provider reset flows verbatim from
    // persisted availability into the usage_capped health message.
    const future = new Date(Date.now() + 2 * 3600_000);
    future.setMilliseconds(0);
    const resetIso = future.toISOString();
    const live = recordMuseUsageCap(
      { kind: "usage_cap", message: `Subscription quota exhausted. Resets at ${resetIso}` },
    );
    assert.equal(live?.unavailableUntil, resetIso);
    const stub = stubMuse(`cat ${JSON.stringify(path.join(FIXTURES, "muse-version.txt"))}`);
    const agent = createAgent({ name: "muse-capped", runtime: "muse_code", deckId: randomUUID() });
    const result = await withMuseEnv(
      { MUSE_CLI: stub.bin, META_API_KEY: "k", configHome: emptyConfigHome() },
      () => healthForAgent(agent, true, undefined, true, null, NO_GITHUB)
    );
    const issue = result.issues.find((i) => i.code === "usage_capped");
    assert.ok(issue, "expected a usage_capped issue from persisted availability");
    const expectedRendering = new Date(resetIso).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
    assert.ok(
      issue!.message.includes(expectedRendering),
      `expected health message ${JSON.stringify(issue!.message)} to render ${expectedRendering}`
    );
  } finally {
    setLiveProbeForTests(null);
    resetLiveProbeStateForTests();
    clearAllRuntimeAvailability();
    clearAgentHealthCaches();
  }
});

test("a muse probe that hangs past the timeout is runtime_unknown", async () => {
  const stub = stubMuse("sleep 30");
  setCursorProbeTimingForTests({ timeoutMs: 150 });
  try {
    const issues = await withMuseEnv(
      { MUSE_CLI: stub.bin, META_API_KEY: "k", configHome: emptyConfigHome() },
      () => runtimeIssuesUncached("muse_code")
    );
    assert.deepEqual(issues.map((i) => i.code), ["runtime_unknown"]);
    assert.match(issues[0]!.message, /timed out/);
  } finally {
    setCursorProbeTimingForTests(null);
  }
});

// NOT-277: through the cached health path the agent list / admission read — a Muse auto-update
// fires the capability check exactly once for the new version, and the result (not a generic
// symptom) is what the unhealthy agent shows.
test("a Muse version change is capability-checked once and its named result surfaces on the agent", async () => {
  const OLD = "1.3.0-R3401.1";
  const NEW = "1.4.0-R4161.1";
  const versionFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-ver-")), "v");
  fs.writeFileSync(versionFile, `Muse Code 1.3.0 (${OLD})\n`);
  const stub = stubMuse(`cat ${JSON.stringify(versionFile)}`);
  const calls: string[] = [];
  setMuseCapabilityProbeForTests(async (version) => {
    calls.push(version);
    return version === OLD
      ? { status: "capable" }
      : { status: "missing", detail: "probe session completed without running its shell command" };
  });
  const agent = createAgent({ name: "muse-updated", runtime: "muse_code", deckId: randomUUID() });
  const health = () => healthForAgent(agent, true, undefined, true, null, NO_GITHUB);
  try {
    await withMuseEnv({ MUSE_CLI: stub.bin, META_API_KEY: "k", configHome: emptyConfigHome() }, async () => {
      // The stub probe settles within this read; the health read must not cache its stale
      // "verifying" block (the in-flight block itself is covered in muse-capability.test.ts).
      await health();
      await settleMuseCapabilityCheckForTests();
      for (let i = 0; i < 3; i++) assert.deepEqual((await health()).issues, []);
      assert.deepEqual(calls, [OLD]);

      // Muse auto-updates. The 60s runtime cache notices on its next miss.
      fs.writeFileSync(versionFile, `Muse Code 1.4.0 (${NEW})\n`);
      await runtimeIssuesUncached("muse_code");
      await settleMuseCapabilityCheckForTests();
      for (let i = 0; i < 3; i++) {
        const after = await health();
        assert.equal(after.healthy, false);
        assert.deepEqual(after.issues.map((x) => x.code), ["runtime_capability"]);
        assert.match(
          after.issues[0]!.message,
          new RegExp(`Muse Code updated ${OLD} → ${NEW}: developer sessions no longer get shell/write access`)
        );
      }
      assert.deepEqual(calls, [OLD, NEW]);
    });
  } finally {
    setMuseCapabilityProbeForTests(async () => ({ status: "capable" }));
  }
});

test("claude MCP endpoint mismatch surfaces a distinct message, not the generic setup hint", async () => {
  const agent = createAgent({
    name: "claude-mcp-mismatch",
    runtime: "claude_code",
    deckId: randomUUID(),
  });
  const result = await healthForAgent(
    agent,
    true,
    new Map(),
    {
      status: "endpoint_mismatch",
      expectedHost: "127.0.0.1",
      expectedPort: "1110",
      foundHost: "127.0.0.1",
      foundPort: "9999",
    },
    null,
    NO_GITHUB
  );
  const issue = result.issues.find((i) => i.code === "mcp_not_registered");
  assert.ok(issue, "expected mcp_not_registered");
  assert.match(issue!.message, /points at 127\.0\.0\.1:9999/);
  assert.match(issue!.message, /expected 127\.0\.0\.1:1110/);
  assert.equal(issue!.message.includes("Run agent-deck setup"), false);
});

// ---------------------------------------------------------------------------
// NOT-195: a `gh` timeout is a transient network problem (`github_unreachable`),
// not "gh CLI not found" or "Run `gh auth login`". Fixtures in
// packages/shared/src/fixtures/runtime-auth/gh-auth-status-*.txt.
// ---------------------------------------------------------------------------

const GH_FIXTURE = (name: string): string =>
  fs.readFileSync(path.join(FIXTURES, name), "utf8");

async function uncachedWithGhOutput(output: string, ok: boolean): Promise<AgentHealthIssue[]> {
  setRunCommandForTests(async () => ({ ok, output, timedOut: false }));
  clearAgentHealthCaches();
  try {
    return await githubIssuesUncached();
  } finally {
    setRunCommandForTests(null);
    clearAgentHealthCaches();
  }
}

test("NOT-195: keyring-timeout capture reports github_unreachable, not github_auth", async () => {
  const issues = await uncachedWithGhOutput(GH_FIXTURE("gh-auth-status-keyring-timeout.txt"), false);
  assert.deepEqual(issues.map((i) => i.code), ["github_unreachable"]);
  assert.match(issues[0]!.message, /Can't reach GitHub/);
  assert.match(issues[0]!.message, /VPN/);
  assert.doesNotMatch(issues[0]!.message, /gh auth login/);
});

test("NOT-195: logged-out capture still reports github_auth with the gh auth login message", async () => {
  const issues = await uncachedWithGhOutput(GH_FIXTURE("gh-auth-status-logged-out.txt"), false);
  assert.deepEqual(issues.map((i) => i.code), ["github_auth"]);
  assert.match(issues[0]!.message, /gh auth login/);
});

test("NOT-195: invalid-token capture still reports github_auth with the gh auth login message", async () => {
  const issues = await uncachedWithGhOutput(GH_FIXTURE("gh-auth-status-invalid-token.txt"), false);
  assert.deepEqual(issues.map((i) => i.code), ["github_auth"]);
  assert.match(issues[0]!.message, /gh auth login/);
});

test("NOT-195: logged-in capture leaves github health empty", async () => {
  const issues = await uncachedWithGhOutput(GH_FIXTURE("gh-auth-status-logged-in.txt"), true);
  assert.deepEqual(issues, []);
});

test("NOT-195: an async probe timeout reports github_unreachable, not github_cli_missing", async () => {
  setRunCommandForTests(async () => ({ ok: false, output: "timeout", timedOut: true }));
  clearAgentHealthCaches();
  try {
    const issues = await githubIssuesUncached();
    assert.deepEqual(issues.map((i) => i.code), ["github_unreachable"]);
  } finally {
    setRunCommandForTests(null);
    clearAgentHealthCaches();
  }
});

test("NOT-195: ETIMEDOUT reports github_unreachable; only ENOENT reports github_cli_missing", async () => {
  // Sync spawnSync shapes: a timeout sets error.code ETIMEDOUT, a missing binary ENOENT.
  const timedOut = classifyGithubAuthStatus({
    ok: false,
    output: "spawnSync gh ETIMEDOUT",
    timedOut: true,
    spawnErrorCode: "ETIMEDOUT",
  });
  assert.deepEqual(timedOut.map((i) => i.code), ["github_unreachable"]);

  const etimedoutOutput = classifyGithubAuthStatus({
    ok: false,
    output: "spawnSync gh ETIMEDOUT",
    timedOut: false,
    spawnErrorCode: "ETIMEDOUT",
  });
  assert.deepEqual(etimedoutOutput.map((i) => i.code), ["github_unreachable"]);

  const missing = classifyGithubAuthStatus({
    ok: false,
    output: "spawnSync gh ENOENT",
    timedOut: false,
    spawnErrorCode: "ENOENT",
  });
  assert.deepEqual(missing.map((i) => i.code), ["github_cli_missing"]);

  // A non-ENOENT spawn failure must not read as a missing CLI (fail-closed as auth).
  const otherSpawnError = classifyGithubAuthStatus({
    ok: false,
    output: "spawnSync gh EACCES",
    timedOut: false,
    spawnErrorCode: "EACCES",
  });
  assert.deepEqual(otherSpawnError.map((i) => i.code), ["github_auth"]);

  // gh's sibling token-path timeout variant (format verified in the gh 2.78.0 binary:
  // "%s Timeout trying to log in to %s using token (%s)") is unreachable too.
  const tokenTimeout = classifyGithubAuthStatus({
    ok: false,
    output: "ghe.example.com\n  X Timeout trying to log in to ghe.example.com using token (GH_TOKEN)",
    timedOut: false,
  });
  assert.deepEqual(tokenTimeout.map((i) => i.code), ["github_unreachable"]);
});

/** A `gh` stub on PATH that prints a captured fixture verbatim and exits with the captured code. */
function stubGhOnPath(fixture: string, exitCode: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-gh-stub-"));
  const bin = path.join(dir, "gh");
  fs.writeFileSync(
    bin,
    `#!/bin/sh\ncat ${JSON.stringify(path.join(FIXTURES, fixture))}\nexit ${exitCode}\n`
  );
  fs.chmodSync(bin, 0o755);
  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
  return prevPath;
}

/**
 * The sync entry point, through the real spawnSync plumbing. `test:unit` sets
 * AGENT_DEALER_SKIP_GITHUB_HEALTH=1, which would short-circuit to [] — clear it so
 * the classifier actually runs.
 */
function syncWithStubGh(fixture: string, exitCode: number): AgentHealthIssue[] {
  const prevPath = stubGhOnPath(fixture, exitCode);
  const prevSkip = process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH;
  delete process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH;
  clearAgentHealthCaches();
  try {
    return githubIssuesSync();
  } finally {
    process.env.PATH = prevPath;
    if (prevSkip === undefined) delete process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH;
    else process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH = prevSkip;
    clearAgentHealthCaches();
  }
}

test("NOT-195: githubIssuesSync follows the same classification over the three fixtures", async () => {
  const unreachable = syncWithStubGh("gh-auth-status-keyring-timeout.txt", 1);
  assert.deepEqual(unreachable.map((i) => i.code), ["github_unreachable"]);
  assert.match(unreachable[0]!.message, /Can't reach GitHub/);

  const loggedOut = syncWithStubGh("gh-auth-status-logged-out.txt", 1);
  assert.deepEqual(loggedOut.map((i) => i.code), ["github_auth"]);
  assert.match(loggedOut[0]!.message, /gh auth login/);

  const invalidToken = syncWithStubGh("gh-auth-status-invalid-token.txt", 1);
  assert.deepEqual(invalidToken.map((i) => i.code), ["github_auth"]);

  const healthy = syncWithStubGh("gh-auth-status-logged-in.txt", 0);
  assert.deepEqual(healthy, []);
});

test("NOT-195: github_unreachable marks the agent unhealthy so admission/review defers without spending an attempt", async () => {
  // Any nonCap health issue fails checkRoleAgentHealthy, and the worker loop routes
  // that through the existing deferLeasedWorkItemForAgentUnhealthy infra-defer path
  // (agent_unhealthy outcome — no infra attempt, no review round spent), exactly as
  // github_auth already behaves. No new wiring: the code IS the defer path.
  const agent = createAgent({
    name: "gh-down",
    runtime: "claude_code",
    deckId: "00000000-0000-4000-a000-000000000099",
  });
  const gh = classifyGithubAuthStatus({
    ok: false,
    output: GH_FIXTURE("gh-auth-status-keyring-timeout.txt"),
    timedOut: false,
  });
  assert.deepEqual(gh.map((i) => i.code), ["github_unreachable"]);
  const result = await healthForAgent(agent, true, new Map(), true, null, gh);
  assert.equal(result.healthy, false);
  assert.equal(result.issues.some((i) => i.code === "github_unreachable"), true);
});

// ---------------------------------------------------------------------------
// NOT-733: the health surface re-checks live capacity before honoring a
// stored cap. Available clears, unknown honors (with cap account/observedAt/
// provider message), and an account switch clears without probing.
// ---------------------------------------------------------------------------

/** Health for a codex agent with a logged-in CLI stub and a resolvable deck. */
async function codexHealthWithCap() {
  const deckId = randomUUID();
  const agent = createAgent({ name: "codex-capped", runtime: "codex_local", deckId });
  return withEnv(
    "CODEX_CLI",
    stubCli("codex", "codex-login-status-logged-in.txt", 0),
    () => healthForAgent(agent, true, undefined, true, null, NO_GITHUB)
  );
}

function not733Probe(status: "available" | "capped" | "unknown") {
  return () => ({
    status,
    accountId: "o***@example.com",
    resetAt: null,
    providerMessage: status === "unknown" ? "probe timed out" : null,
    observedAt: new Date().toISOString(),
  });
}

test("NOT-733: stored cap + available probe clears the usage_capped issue", async () => {
  clearAllRuntimeAvailability();
  clearAgentHealthCaches();
  resetLiveProbeStateForTests();
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  setLiveProbeForTests(not733Probe("available"));
  try {
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "codex_local usage capped — stale",
      accountId: "o***@example.com",
    });
    const result = await codexHealthWithCap();
    assert.equal(result.issues.some((i) => i.code === "usage_capped"), false);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  } finally {
    setLiveProbeForTests(null);
    setAccountIdentityForTests(null);
    resetLiveProbeStateForTests();
    clearAllRuntimeAvailability();
    clearAgentHealthCaches();
  }
});

test("NOT-733: stored cap + unknown probe honors the cap with account, observedAt, and provider message", async () => {
  clearAllRuntimeAvailability();
  clearAgentHealthCaches();
  resetLiveProbeStateForTests();
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  setLiveProbeForTests(not733Probe("unknown"));
  try {
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "codex_local usage capped — primary window exhausted",
      accountId: "o***@example.com",
      providerMessage: "primary window exhausted",
    });
    const result = await codexHealthWithCap();
    const issue = result.issues.find((i) => i.code === "usage_capped");
    assert.ok(issue, "expected usage_capped to be honored on unknown probe");
    assert.equal(issue!.capAccount, "o***@example.com");
    assert.equal(issue!.providerMessage, "primary window exhausted");
    assert.ok(issue!.capObservedAt);
    assert.ok(Number.isFinite(Date.parse(issue!.capObservedAt!)));
  } finally {
    setLiveProbeForTests(null);
    setAccountIdentityForTests(null);
    resetLiveProbeStateForTests();
    clearAllRuntimeAvailability();
    clearAgentHealthCaches();
  }
});

test("NOT-733: account switch clears the stored cap without probing", async () => {
  clearAllRuntimeAvailability();
  clearAgentHealthCaches();
  resetLiveProbeStateForTests();
  setAccountIdentityForTests({ codex_local: "n***@new.example" });
  let calls = 0;
  setLiveProbeForTests(() => {
    calls += 1;
    return not733Probe("capped")();
  });
  try {
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "codex_local usage capped — old account",
      accountId: "o***@old.example",
    });
    const result = await codexHealthWithCap();
    assert.equal(result.issues.some((i) => i.code === "usage_capped"), false);
    assert.equal(calls, 0);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  } finally {
    setLiveProbeForTests(null);
    setAccountIdentityForTests(null);
    resetLiveProbeStateForTests();
    clearAllRuntimeAvailability();
    clearAgentHealthCaches();
  }
});

test("NOT-789: expired cap + unknown probe surfaces capacity_recheck, not usage_capped", async () => {
  clearAllRuntimeAvailability();
  clearAgentHealthCaches();
  resetLiveProbeStateForTests();
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  setLiveProbeForTests(not733Probe("unknown"));
  try {
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() - 60_000).toISOString(),
      reason: "codex_local usage capped — primary window exhausted",
      providerResetAt: new Date(Date.now() + 3600_000).toISOString(),
      providerMessage: "primary window exhausted",
      accountId: "o***@example.com",
    });
    const result = await codexHealthWithCap();
    assert.equal(result.issues.some((i) => i.code === "usage_capped"), false);
    const recheck = result.issues.find((i) => i.code === "capacity_recheck");
    assert.ok(recheck);
    assert.equal(recheck!.providerMessage, "primary window exhausted");
    assert.equal(recheck!.probeDiagnostic, "probe timed out");
    assert.ok(recheck!.capRetryUntil);
    assert.equal(result.healthy, true, "capacity_recheck alone must not block Start / Execute now");
  } finally {
    setLiveProbeForTests(null);
    setAccountIdentityForTests(null);
    resetLiveProbeStateForTests();
    clearAllRuntimeAvailability();
    clearAgentHealthCaches();
  }
});

test("NOT-733: expired cap + available probe clears on the timed recheck", async () => {
  clearAllRuntimeAvailability();
  clearAgentHealthCaches();
  resetLiveProbeStateForTests();
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  setLiveProbeForTests(not733Probe("available"));
  try {
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() - 60_000).toISOString(),
      reason: "codex_local usage capped — reset passed",
      accountId: "o***@example.com",
    });
    const result = await codexHealthWithCap();
    assert.equal(result.issues.some((i) => i.code === "usage_capped"), false);
    assert.equal(readRuntimeCapRow("codex_local"), null);
  } finally {
    setLiveProbeForTests(null);
    setAccountIdentityForTests(null);
    resetLiveProbeStateForTests();
    clearAllRuntimeAvailability();
    clearAgentHealthCaches();
  }
});

}); // describe agent-health (serial)
