// packages/server/src/coordinator/runner-contract-v2.test.ts
//
// NOT-1414 acceptance tests for building Runner jobs to contract v2:
//  - toRunnerWireJob(vector.input) equals the frozen Dealer wire job for
//    every Dealer vector in contract/vectors (developer VPS, developer
//    Mac, reviewer). contract/ is a VERBATIM copy of Runner's contract at
//    the commit recorded in contract/SOURCE.md; its Dealer vectors are
//    Runner's generic v1->v2 converter outputs, which carry fields
//    NOT-1414 forbids Dealer sending (wakeTarget from the v1 callback,
//    outboxReturn, the host:vps placement stamp, and the audit.dealerJob
//    record with its second runtime/model/effort copies and a null
//    deckCorrelationId). No Runner revision yet ships Dealer vectors in
//    Dealer's narrowed shape (see contract/SOURCE.md), so the expected
//    Dealer jobs below are Dealer-owned fixtures derived from the frozen
//    NOT-1414 builder spec — they live in this test, NOT in contract/.
//    The expected job is never rewritten at runtime, and the wire job is
//    additionally cross-checked field-by-field against the verbatim
//    Runner vector.job (core fields equal; only the ticket-mandated
//    deletions/narrowings may differ), so drift from Runner's contract
//    fails this test in either direction.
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

/**
 * Dealer-owned expected wire jobs (NOT copied from Runner): the frozen
 * NOT-1414 v2 builder output for each Dealer vector's input — `id` =
 * dealer:<attemptId>, placement only for the Mac developer attempt,
 * audit slimmed to {role, issueId, attemptId}, no wakeTarget /
 * outboxReturn / dealerJob copies, prompt carrying the temp-ref
 * contract suffix Dealer appends. Keyed by Runner vector name; the
 * vector's `input` supplies the internal Dealer job (dealerJobFromVector).
 */
const DEALER_EXPECTED_WIRE_JOBS: Record<string, unknown> = {
  "dealer-developer-vps": {
    contractVersion: "2.0.0",
    id: "dealer:11111111-1111-4111-8111-111111111111",
    clientId: "claude",
    mode: "edit",
    deckId: "7eb62206-f3a3-44d1-99e5-8f40b39be084",
    workspace: {
      repository: "not-so-fat/agent-dealer",
      ref: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    prompt:
      "Implement the ticket in agent-dealer.\n---\nRunner attempt contract:\n- This is a disposable checkout of aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa on branch aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; commit your work there.\n- On successful completion the Runner node publishes your HEAD to exactly refs/heads/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa through its fenced credential; do not push any ref yourself.\n- Never push, merge or otherwise write the real branch, main, or any other ref; the coordinator imports and verifies the temp ref itself.\n- If you cannot complete the work on this branch, fail the attempt instead of writing any other ref.",
    model: "claude-opus-5-5",
    effort: "high",
    audit: {
      role: "developer",
      issueId: "b1495873-10f1-42f2-a67a-291f7ab72a05",
      attemptId: "11111111-1111-4111-8111-111111111111",
    },
  },
  "dealer-developer-mac": {
    contractVersion: "2.0.0",
    id: "dealer:22222222-2222-4222-8222-222222222222",
    clientId: "claude",
    mode: "edit",
    deckId: "7eb62206-f3a3-44d1-99e5-8f40b39be084",
    workspace: {
      repository: "not-so-fat/agent-dealer",
      ref: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
    prompt:
      "Implement the ticket in agent-dealer on the Mac.\n---\nRunner attempt contract:\n- This is a disposable checkout of bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb on branch bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; commit your work there.\n- On successful completion the Runner node publishes your HEAD to exactly refs/heads/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb through its fenced credential; do not push any ref yourself.\n- Never push, merge or otherwise write the real branch, main, or any other ref; the coordinator imports and verifies the temp ref itself.\n- If you cannot complete the work on this branch, fail the attempt instead of writing any other ref.",
    model: "claude-opus-5-5",
    effort: "high",
    placement: {
      host: "mac",
      remote: true,
    },
    audit: {
      role: "developer",
      issueId: "b1495873-10f1-42f2-a67a-291f7ab72a05",
      attemptId: "22222222-2222-4222-8222-222222222222",
    },
  },
  "dealer-reviewer": {
    contractVersion: "2.0.0",
    id: "dealer:2d8495ab-458f-4241-875f-e2518c74010d",
    clientId: "codex",
    mode: "readonly",
    deckId: "7eb62206-f3a3-44d1-99e5-8f40b39be084",
    workspace: {
      repository: "not-so-fat/agent-dealer",
      ref: "52f90ef3738735e1d09cf5023d0e599461714de0",
      sha: "52f90ef3738735e1d09cf5023d0e599461714de0",
    },
    prompt:
      "<redacted prompt>\n---\nRunner attempt contract:\n- This is a disposable checkout of 52f90ef3738735e1d09cf5023d0e599461714de0; work only there.\n- Publish nothing: never push, merge or otherwise write the real branch, main, or any other ref.",
    model: "gpt-5.6-sol",
    effort: "medium",
    audit: {
      role: "reviewer",
      issueId: "ebdd997b-852a-41b0-9279-de52300b656c",
      attemptId: "2d8495ab-458f-4241-875f-e2518c74010d",
    },
  },
};

/** Fields where Dealer's wire job must equal Runner's verbatim vector.job. */
const CORE_VECTOR_FIELDS = [
  "contractVersion", "id", "clientId", "mode", "deckId", "workspace", "model", "effort",
] as const;

test("toRunnerWireJob(vector.input) equals vector.job for every Dealer vector", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(contractDir, "job.schema.json"), "utf8"));
  for (const name of ["dealer-developer-vps", "dealer-developer-mac", "dealer-reviewer"]) {
    const vector = readVector(name);
    const job = dealerJobFromVector(vector);
    const wire = toRunnerWireJob(job);
    // Exact equality against the Dealer-owned frozen expectation (no
    // rewriting of any expected job, here or in contract/).
    assert.deepEqual(wire, DEALER_EXPECTED_WIRE_JOBS[name], `${name}: wire job equals the frozen Dealer v2 job exactly`);
    // Drift check against Runner's verbatim vector.job: core fields must
    // agree; only NOT-1414-mandated Dealer narrowings may differ —
    // wakeTarget/outboxReturn deleted, host:vps placement stamp deleted
    // (Mac placement kept verbatim), audit.dealerJob slimmed to
    // role/issueId/attemptId, and Dealer's temp-ref suffix appended to
    // the prompt (vector.job.prompt is a prefix of the wire prompt).
    for (const field of CORE_VECTOR_FIELDS) {
      assert.deepEqual(wire[field], vector.job[field], `${name}: ${field} matches Runner vector.job`);
    }
    assert.ok(
      typeof wire.prompt === "string" && wire.prompt.startsWith(vector.job.prompt),
      `${name}: prompt carries Runner vector.job.prompt plus Dealer's temp-ref suffix`
    );
    if (vector.job.placement?.host === "mac") {
      assert.deepEqual(wire.placement, vector.job.placement, `${name}: Mac placement matches Runner vector.job`);
    } else {
      assert.ok(!("placement" in wire), `${name}: no host:vps placement stamp (Runner default host)`);
    }
    assert.deepEqual(
      wire.audit,
      {
        role: vector.job.audit.dealerJob.role,
        issueId: vector.job.audit.dealerJob.issueId,
        attemptId: vector.job.audit.dealerJob.attemptId,
      },
      `${name}: audit is vector.job.audit.dealerJob slimmed to role/issueId/attemptId`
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
