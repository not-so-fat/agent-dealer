// packages/server/src/coordinator/runner-contract-v2.test.ts
//
// NOT-1414 acceptance tests for building Runner jobs to contract v2:
//  - toRunnerWireJob(vector.input) equals vector.job for every Dealer
//    vector in contract/vectors (developer, reviewer — both self-contained
//    since NOT-1452),
//    after applying ONLY the frozen Dealer narrowings to the verbatim
//    Runner vector.job (see dealerWireJobFromRunnerVector). contract/ is
//    a VERBATIM copy of Runner's contract at the commit recorded in
//    contract/SOURCE.md; its Dealer vectors are Runner's generic v2
//    jobs, which carry fields Dealer must not send (wakeTarget from the
//    v1 callback, outboxReturn, and the audit.dealerJob record with its
//    second runtime/model/effort copies and a null deckCorrelationId).
//    The expected job is DERIVED from that authoritative vector.job —
//    there is no second Dealer-authored expected job anywhere in this
//    repo — so drift from Runner's contract fails this test, and the
//    only differences permitted between wire job and vector.job are the
//    ticket's own deletions/narrowings, applied exhaustively by the
//    derivation below and pinned by the exact deepEqual.
//  - an attempt with no model produces no `model` key and no null anywhere.
//  - the copied contract/'s hash is checked against a pinned Runner package
//    by scripts/check-runner-contract.mjs (match passes, mismatch fails).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { toRunnerWireJob } = await import("./runner-spawn.js");
const { roleCeiling } = await import("@agent-dealer/shared");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const contractDir = path.join(repoRoot, "contract");

const V1_FIELDS = [
  "owner", "grantId", "accountId", "profileId", "requiredScopes", "outbox",
  "callback", "createdAt", "resumeAffinity", "idempotencyKey", "constraints",
  "dealerJob", "result",
];

function readVector(name: string): any {
  return JSON.parse(fs.readFileSync(path.join(contractDir, "vectors", `${name}.json`), "utf8"));
}

/** The Dealer job behind a Runner Dealer vector's v2 job. */
function dealerJobFromVector(vector: any): any {
  const job = vector.job;
  const dj = job.audit.dealerJob;
  return {
    version: 1,
    jobId: job.id,
    issueId: dj.issueId,
    attemptId: dj.attemptId,
    role: dj.role,
    repo: job.workspace.repository,
    baseSha: job.workspace.sha,
    ref: `refs/heads/${job.workspace.ref}`,
    realBranch: null,
    runtime: dj.runtime,
    model: job.model ?? null,
    effort: job.effort ?? null,
    permissionPolicy: dj.permissionPolicy,
    deckId: job.deckId,
    deckCorrelationId: dj.deckCorrelationId ?? null,
    jobProfile: job.mode === "edit" ? "edit" : "readonly",
    prompt: job.prompt,
    timeoutMs: 60_000,
  };
}

/**
 * A dispatcher config for direct builder calls. The v2 builder ignores
 * it (no owner/grant wire fields), but the pre-NOT-1414 builder required
 * it — passing it keeps this test invocable against the issue base, so
 * the red-first run fails on the v1 job shape itself rather than on a
 * missing-config TypeError.
 */
const DIRECT_CONFIG: any = {
  bin: "agent-runner",
  ownerId: "dealer:fixture",
  grantId: "grant-fixture",
  accountId: "account-fixture",
};

/**
 * Dealer's temp-ref prompt suffix (the pre-existing Runner attempt
 * contract the builder appends to every prompt), reconstructed from the
 * vector job's own workspace/mode. The format is pinned here in the
 * test so a builder change to it fails loudly.
 */
function tempRefSuffix(vectorJob: any): string {
  const { ref, sha } = vectorJob.workspace;
  if (vectorJob.mode === "edit") {
    return [
      "",
      "---",
      "Runner attempt contract:",
      `- This is a disposable checkout of ${sha} on branch ${ref}; commit your work there.`,
      `- On successful completion the Runner node publishes your HEAD to exactly refs/heads/${ref} through its fenced credential; do not push any ref yourself.`,
      "- Never push, merge or otherwise write the real branch, main, or any other ref; the coordinator imports and verifies the temp ref itself.",
      "- If you cannot complete the work on this branch, fail the attempt instead of writing any other ref.",
    ].join("\n");
  }
  return [
    "",
    "---",
    "Runner attempt contract:",
    `- This is a disposable checkout of ${sha}; work only there.`,
    "- Publish nothing: never push, merge or otherwise write the real branch, main, or any other ref.",
  ].join("\n");
}

/**
 * The expected Dealer wire job, DERIVED from Runner's verbatim
 * vector.job by applying only the frozen NOT-1414 narrowings:
 *  - delete wakeTarget and outboxReturn (Runner derives wake/outbox
 *    facts from the authenticated grant, never from the job);
 *  - placement rides through verbatim (NOT-1452: both Dealer vectors are
 *    self-contained jobs carrying `placement: {remote: true}`);
 *  - slim audit.dealerJob to audit {role, issueId, attemptId} (the
 *    dealerJob runtime/model/effort/permission copies and the null
 *    deckCorrelationId are deleted — model/effort ride top-level only);
 *  - append Dealer's temp-ref prompt suffix.
 * Every remaining field and value is vector.job verbatim. There is no
 * Dealer-authored expected job: this derivation is the ONLY permitted
 * difference between the wire job and vector.job, and the deepEqual
 * below pins it exhaustively.
 */
function dealerWireJobFromRunnerVector(vector: any): any {
  const expected = structuredClone(vector.job);
  delete expected.wakeTarget;
  delete expected.outboxReturn;
  const dealerJob = expected.audit.dealerJob;
  expected.audit = {
    role: dealerJob.role,
    issueId: dealerJob.issueId,
    attemptId: dealerJob.attemptId,
  };
  expected.prompt = vector.job.prompt + tempRefSuffix(vector.job);
  return expected;
}

test("toRunnerWireJob(vector.input) equals vector.job for every Dealer vector", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(contractDir, "job.schema.json"), "utf8"));
  for (const name of ["dealer-developer", "dealer-reviewer"]) {
    const vector = readVector(name);
    const job = dealerJobFromVector(vector);
    const wire = toRunnerWireJob(job, DIRECT_CONFIG);
    // Exact equality: wire job === vector.job with only the frozen
    // NOT-1414 narrowings applied (dealerWireJobFromRunnerVector).
    assert.deepEqual(
      wire,
      dealerWireJobFromRunnerVector(vector),
      `${name}: wire job equals Runner vector.job narrowed by the frozen NOT-1414 deletions`
    );
    assert.equal(wire.contractVersion, "2.0.0", `${name}: contractVersion 2.0.0`);
    for (const field of V1_FIELDS) {
      assert.ok(!(field in wire), `${name}: no retired v1 field ${field}`);
    }
    for (const field of ["wakeTarget", "outboxReturn"]) {
      assert.ok(!(field in wire), `${name}: Dealer sends no ${field} (Runner derives it from the grant)`);
    }
    for (const field of Object.keys(wire)) {
      assert.ok(field in schema.properties, `${name}: ${field} is a v2 schema field`);
    }
    for (const field of schema.required) {
      assert.ok(field in wire, `${name}: required v2 field ${field} present`);
    }
  }
});

function assertNoNulls(value: unknown, pathLabel: string): void {
  assert.notEqual(value, null, `${pathLabel} must not be null`);
  if (Array.isArray(value)) value.forEach((v, i) => assertNoNulls(v, `${pathLabel}[${i}]`));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertNoNulls(v, `${pathLabel}.${k}`);
  }
}

test("an attempt with no model produces a job with no model key and no null anywhere", () => {
  const job: any = {
    version: 1,
    jobId: "dealer:33333333-3333-4333-8333-333333333333",
    issueId: "b1495873-10f1-42f2-a67a-291f7ab72a05",
    attemptId: "33333333-3333-4333-8333-333333333333",
    role: "reviewer",
    repo: "github.com/not-so-fat/agent-dealer",
    baseSha: "c".repeat(40),
    ref: "refs/heads/runner/b1495873-10f1-42f2-a67a-291f7ab72a05/33333333-3333-4333-8333-333333333333",
    realBranch: null,
    runtime: "claude_code",
    model: null,
    effort: null,
    permissionPolicy: roleCeiling("reviewer"),
    deckId: "7eb62206-f3a3-44d1-99e5-8f40b39be084",
    deckCorrelationId: null,
    jobProfile: "readonly",
    prompt: "Review the change.",
    timeoutMs: 60_000,
  };
  const wire = toRunnerWireJob(job, DIRECT_CONFIG);
  assert.ok(!("model" in wire), "unset model is omitted, never sent as model:null");
  assert.ok(
    !JSON.stringify(wire).includes('"model":null'),
    "serialized wire job carries no model:null anywhere (the pre-v2 builder sent dealerJob.model:null for an unset model)"
  );
  assert.ok(!("effort" in wire), "unset effort is omitted, never sent as effort:null");
  assertNoNulls(wire, "wire");
});

function runContractCheck(extraEnv: Record<string, string>): { status: number; output: string } {
  try {
    const stdout = execFileSync("node", [path.join(repoRoot, "scripts/check-runner-contract.mjs")], {
      encoding: "utf8",
      env: { ...process.env, ...extraEnv },
    });
    return { status: 0, output: stdout };
  } catch (err: any) {
    return {
      status: typeof err.status === "number" ? err.status : 1,
      output: `${err.stdout ?? ""}${err.stderr ?? ""}`,
    };
  }
}

test("the contract copy hash is compared with the pinned Runner package and a mismatch fails", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-contract-pkg-"));
  try {
    // A pinned package shipping the identical contract/ passes.
    const matching = path.join(scratch, "matching");
    fs.mkdirSync(path.join(matching, "contract"), { recursive: true });
    fs.cpSync(contractDir, path.join(matching, "contract"), {
      recursive: true,
      filter: (src) => !src.endsWith("SOURCE.md"),
    });
    fs.writeFileSync(path.join(matching, "package.json"), JSON.stringify({ name: "@not-so-fat/agent-runner", version: "9.9.9" }));
    const ok = runContractCheck({ AGENT_DEALER_RUNNER_PACKAGE_DIR: matching });
    assert.equal(ok.status, 0, `matching pinned contract passes: ${ok.output}`);
    assert.match(ok.output, /matches pinned Runner package/);

    // A pinned package whose contract/ differs fails the check.
    const tampered = path.join(scratch, "tampered");
    fs.mkdirSync(path.join(tampered, "contract"), { recursive: true });
    fs.cpSync(contractDir, path.join(tampered, "contract"), {
      recursive: true,
      filter: (src) => !src.endsWith("SOURCE.md"),
    });
    fs.writeFileSync(path.join(tampered, "package.json"), JSON.stringify({ name: "@not-so-fat/agent-runner", version: "9.9.9" }));
    const schemaPath = path.join(tampered, "contract", "job.schema.json");
    fs.writeFileSync(schemaPath, `${fs.readFileSync(schemaPath, "utf8")}\n`);
    const bad = runContractCheck({ AGENT_DEALER_RUNNER_PACKAGE_DIR: tampered });
    assert.notEqual(bad.status, 0, "mismatched pinned contract fails the build");
    assert.match(bad.output, /does not match/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("NOT-1452: self-contained jobs carry placement {remote:true} regardless of the retired portable env; operator/local-path/muse jobs carry none", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(contractDir, "job.schema.json"), "utf8"));
  const base: any = {
    version: 1,
    jobId: "dealer:44444444-4444-4444-8444-444444444444",
    issueId: "b1495873-10f1-42f2-a67a-291f7ab72a05",
    attemptId: "44444444-4444-4444-8444-444444444444",
    role: "developer",
    repo: "github.com/not-so-fat/agent-dealer",
    baseSha: "d".repeat(40),
    ref: "refs/heads/runner/b1495873-10f1-42f2-a67a-291f7ab72a05/44444444-4444-4444-8444-444444444444",
    realBranch: null,
    runtime: "claude_code",
    model: null,
    effort: null,
    permissionPolicy: roleCeiling("developer"),
    deckId: "7eb62206-f3a3-44d1-99e5-8f40b39be084",
    deckCorrelationId: null,
    jobProfile: "edit",
    prompt: "Implement it inside this checkout.",
    timeoutMs: 60_000,
  };
  const saved = process.env.AGENT_DEALER_RUNNER_PORTABLE;
  try {
    for (const value of [undefined, "0", "1"] as const) {
      if (value === undefined) delete process.env.AGENT_DEALER_RUNNER_PORTABLE;
      else process.env.AGENT_DEALER_RUNNER_PORTABLE = value;
      const dev = toRunnerWireJob({ ...base }, DIRECT_CONFIG);
      assert.deepEqual(dev.placement, { remote: true }, `managed developer placement (portable env ${value ?? "unset"})`);
      assert.ok(!("host" in (dev.placement as any)), "Dealer never sends placement.host");
      const rev = toRunnerWireJob(
        { ...base, role: "reviewer", runtime: "codex_local", jobProfile: "readonly", permissionPolicy: roleCeiling("reviewer") },
        DIRECT_CONFIG
      );
      assert.deepEqual(rev.placement, { remote: true }, `reviewer placement (portable env ${value ?? "unset"})`);
      const op = toRunnerWireJob({ ...base, role: "operator" }, DIRECT_CONFIG);
      assert.ok(!("placement" in op), "operator round carries no placement");
      const local = toRunnerWireJob({ ...base, repo: "/srv/local/checkout" }, DIRECT_CONFIG);
      assert.ok(!("placement" in local), "local-path checkout carries no placement");
      const muse = toRunnerWireJob({ ...base, runtime: "muse_code" }, DIRECT_CONFIG);
      assert.ok(!("placement" in muse), "muse_code attempt carries no placement");
      // Every emitted placement is schema-shaped: only {remote:true} is allowed.
      for (const wire of [dev, rev]) {
        assert.deepEqual(Object.keys(wire.placement as any), ["remote"]);
        assert.ok("placement" in schema.properties);
      }
    }
  } finally {
    if (saved === undefined) delete process.env.AGENT_DEALER_RUNNER_PORTABLE;
    else process.env.AGENT_DEALER_RUNNER_PORTABLE = saved;
  }
});
