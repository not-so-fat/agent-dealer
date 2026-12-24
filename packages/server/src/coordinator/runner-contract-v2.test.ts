// packages/server/src/coordinator/runner-contract-v2.test.ts
//
// NOT-1414 acceptance tests for building Runner jobs to contract v2:
//  - toRunnerWireJob reproduces every Dealer vector in contract/vectors
//    (developer VPS, developer Mac, reviewer), with only the ticket's
//    specified deletions applied to the Runner-side expected job (no
//    wakeTarget/callback, no outboxReturn, placement only for a Mac
//    developer attempt, audit slimmed to role/issue/attempt, and the
//    temp-ref contract suffix Dealer appends to the prompt).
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

/** The Dealer job behind a Runner Dealer vector's v1 wire input. */
function dealerJobFromVector(vector: any): any {
  const input = vector.input;
  const dj = input.dealerJob;
  return {
    version: 1,
    jobId: input.id,
    issueId: dj.issueId,
    attemptId: dj.attemptId,
    role: dj.role,
    repo: input.workspace.repository,
    baseSha: input.workspace.sha,
    ref: `refs/heads/${input.workspace.ref}`,
    realBranch: null,
    runtime: dj.runtime,
    model: input.model ?? null,
    effort: dj.effort ?? null,
    permissionPolicy: dj.permissionPolicy,
    deckId: input.deckId,
    deckCorrelationId: dj.deckCorrelationId ?? null,
    deckGrantProfile: input.mode === "edit" ? "edit" : "readonly",
    prompt: input.prompt,
    timeoutMs: 60_000,
    placement: input.constraints?.labels?.host === "mac" ? "host:mac" : "host:vps",
    // Production portable fields declare read/write (portableCodingAttemptFields);
    // the v1 vector's empty constraints.capabilities was dropped by the
    // converter and never reaches the v2 job.
    capabilities:
      input.constraints?.labels?.host === "mac"
        ? ["read", "write"]
        : [...(input.constraints?.capabilities ?? [])],
  };
}

/** The temp-ref contract suffix the wire builder appends to the prompt. */
function tempRefSuffix(job: any): string {
  const tempBranch = job.ref.startsWith("refs/heads/") ? job.ref.slice("refs/heads/".length) : job.ref;
  if (job.deckGrantProfile === "edit") {
    return [
      "",
      "---",
      "Runner attempt contract:",
      `- This is a disposable checkout of ${job.baseSha ?? "(base)"} on branch ${tempBranch}; commit your work there.`,
      `- On successful completion the Runner node publishes your HEAD to exactly ${job.ref} through its fenced credential; do not push any ref yourself.`,
      "- Never push, merge or otherwise write the real branch, main, or any other ref; the coordinator imports and verifies the temp ref itself.",
      "- If you cannot complete the work on this branch, fail the attempt instead of writing any other ref.",
    ].join("\n");
  }
  return [
    "",
    "---",
    "Runner attempt contract:",
    `- This is a disposable checkout of ${job.baseSha ?? "(base)"}; work only there.`,
    "- Publish nothing: never push, merge or otherwise write the real branch, main, or any other ref.",
  ].join("\n");
}

/**
 * The v2 job the ticket specifies for a vector: Runner's expected job with
 * the retired v1-derived fields (wakeTarget from callback, outboxReturn,
 * the vps placement stamp, and the retained dealerJob audit record)
 * deleted/replaced exactly as NOT-1414 deliverable 1 prescribes.
 */
function expectedJobFor(vector: any, job: any): any {
  const expected = structuredClone(vector.job) as Record<string, any>;
  delete expected.wakeTarget;
  delete expected.outboxReturn;
  if (expected.placement?.host === "vps") delete expected.placement;
  expected.prompt = `${vector.job.prompt}${tempRefSuffix(job)}`;
  expected.audit = { role: job.role, issueId: job.issueId, attemptId: job.attemptId };
  return expected;
}

test("toRunnerWireJob(vector.input) equals vector.job for every Dealer vector", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(contractDir, "job.schema.json"), "utf8"));
  for (const name of ["dealer-developer-vps", "dealer-developer-mac", "dealer-reviewer"]) {
    const vector = readVector(name);
    const job = dealerJobFromVector(vector);
    const wire = toRunnerWireJob(job);
    assert.deepEqual(wire, expectedJobFor(vector, job), `${name}: wire job equals the v2 vector job`);
    assert.equal(wire.contractVersion, "2.0.0", `${name}: contractVersion 2.0.0`);
    for (const field of V1_FIELDS) {
      assert.ok(!(field in wire), `${name}: no retired v1 field ${field}`);
    }
    for (const field of Object.keys(wire)) {
      assert.ok(field in schema.properties, `${name}: ${field} is a v2 schema field`);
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
    deckGrantProfile: "readonly",
    prompt: "Review the change.",
    timeoutMs: 60_000,
  };
  const wire = toRunnerWireJob(job);
  assert.ok(!("model" in wire), "unset model is omitted, never sent as model:null");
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
