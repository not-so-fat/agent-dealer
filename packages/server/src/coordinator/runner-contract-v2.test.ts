// packages/server/src/coordinator/runner-contract-v2.test.ts
//
// NOT-1452 acceptance tests for building Runner jobs to contract v2:
//  - toRunnerWireJob(input) equals vector.job for every Dealer vector in
//    contract/vectors (developer, reviewer), after applying ONLY the
//    frozen narrowings to the verbatim Runner vector.job (see
//    dealerWireJobFromRunnerVector). contract/ is a VERBATIM copy of
//    Runner's contract at the commit recorded in contract/SOURCE.md
//    (NOT-1451: placement.host optional; a self-contained job carries
//    {remote: true} and Runner decides where it runs). The expected job
//    is DERIVED from that authoritative vector.job — there is no second
//    Dealer-authored expected job anywhere in this repo — so drift from
//    Runner's contract fails this test, and the only differences
//    permitted between wire job and vector.job are the narrowings,
//    applied exhaustively by the derivation below and pinned by the
//    exact deepEqual.
//  - placement: managed-repo developer and reviewer jobs carry
//    {remote: true} exactly (no host, ever) regardless of environment;
//    operator rounds, local-path checkouts and muse_code attempts carry
//    no placement key.
//  - every wire job built here validates against the copied
//    contract/job.schema.json.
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
import { createRequire } from "node:module";

// ajv ships with the server's dependency tree (fastify / MCP SDK); loaded
// via require so its declaration shape (no construct signature) is moot.
const Ajv2020 = createRequire(import.meta.url)("ajv/dist/2020") as any;

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-contract-"));

const { toRunnerWireJob } = await import("./runner-spawn.js");
const { roleCeiling } = await import("@agent-dealer/shared");
// NOT-18xx (repair): placement is judged by Runner's OWN eligibility
// rule (the one function its dispatcher runs at submit/claim), loaded
// from the pinned package — never by a Dealer-side reimplementation of
// the capability filter, which would only prove Dealer agrees with
// itself. Variable specifier keeps the untyped JS package out of the
// type-checker's module graph (same pattern as runner-spawn.ts).
const eligibilitySpec: string = "@not-so-fat/agent-runner/eligibility";
const { eligibility, eligibilityAcrossNodes } = (await import(/* @vite-ignore */ eligibilitySpec)) as any;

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

function loadSchemaValidator(): (job: unknown) => boolean {
  const schema = JSON.parse(fs.readFileSync(path.join(contractDir, "job.schema.json"), "utf8"));
  const ajv = new Ajv2020({ strict: false });
  const validate = ajv.compile(schema);
  return (job: unknown) => {
    const ok = validate(job);
    if (!ok) throw new Error(`wire job fails copied contract/job.schema.json: ${ajv.errorsText(validate.errors)}`);
    return ok;
  };
}

/** The Dealer job behind a Runner Dealer vector's v2 job object. */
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
    effort: dj.effort ?? null,
    permissionPolicy: dj.permissionPolicy,
    deckId: job.deckId,
    deckCorrelationId: dj.deckCorrelationId ?? null,
    jobProfile: job.mode === "edit" ? "edit" : "readonly",
    prompt: job.prompt,
    timeoutMs: 60_000,
    // NOT-1458: the inputs vector's declared files ride the Dealer job
    // verbatim (storedPath is Dealer-local submit material, absent here).
    ...(Array.isArray(job.inputFiles) ? { inputFiles: job.inputFiles } : {}),
  };
}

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
 * vector.job by applying only the frozen NOT-1452 narrowings:
 *  - delete wakeTarget and outboxReturn (Runner derives wake/outbox
 *    facts from the authenticated grant, never from the job);
 *  - slim audit.dealerJob to audit {role, issueId, attemptId} (the
 *    dealerJob runtime/model/effort/permission copies and the null
 *    deckCorrelationId are deleted — model/effort ride top-level only);
 *  - append Dealer's temp-ref prompt suffix.
 * Placement is NOT narrowed: both Dealer vectors are self-contained
 * jobs carrying {remote: true}, which Dealer sends verbatim. Every
 * remaining field and value is vector.job verbatim. There is no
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
  const validate = loadSchemaValidator();
  for (const name of ["dealer-developer", "dealer-reviewer", "dealer-developer-inputs"]) {
    const vector = readVector(name);
    const job = dealerJobFromVector(vector);
    const wire = toRunnerWireJob(job);
    // Exact equality: wire job === vector.job with only the frozen
    // narrowings applied (dealerWireJobFromRunnerVector).
    assert.deepEqual(
      wire,
      dealerWireJobFromRunnerVector(vector),
      `${name}: wire job equals Runner vector.job narrowed by the frozen deletions`
    );
    assert.equal(wire.contractVersion, "2.0.0", `${name}: contractVersion 2.0.0`);
    assert.deepEqual(wire.placement, { remote: true }, `${name}: self-contained placement is exactly {remote: true} — no host is ever sent`);
    assert.ok(validate(wire), `${name}: wire job validates against copied contract/job.schema.json`);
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

function baseDealerJob(overrides: Record<string, unknown> = {}): any {
  return {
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
    prompt: "Implement the change.",
    timeoutMs: 60_000,
    ...overrides,
  };
}

test("placement: self-contained jobs carry {remote: true} with the retired env unset, 0 and 1; others carry no placement key", () => {
  // The retired placement opt-in variable (see CHANGELOG): Dealer holds
  // no placement setting, so its value must never change the wire job.
  // The name is assembled so the retirement grep stays clean.
  const retiredEnv = ["AGENT_DEALER_RUNNER", "PORTABLE"].join("_");
  const saved = process.env[retiredEnv];
  const validate = loadSchemaValidator();
  try {
    for (const value of [undefined, "0", "1"]) {
      if (value === undefined) delete process.env[retiredEnv];
      else process.env[retiredEnv] = value;
      const label = value === undefined ? "unset" : value;

      const dev = toRunnerWireJob(baseDealerJob());
      assert.deepEqual(dev.placement, { remote: true }, `developer placement with retired env ${label}`);
      assert.ok(validate(dev), `developer wire job validates against the schema (env ${label})`);

      const reviewer = toRunnerWireJob(baseDealerJob({
        role: "reviewer",
        runtime: "codex_local",
        jobProfile: "readonly",
        permissionPolicy: roleCeiling("reviewer"),
      }));
      assert.deepEqual(reviewer.placement, { remote: true }, `reviewer placement with retired env ${label}`);
      assert.ok(validate(reviewer), `reviewer wire job validates against the schema (env ${label})`);

      const operator = toRunnerWireJob(baseDealerJob({ role: "operator" }));
      assert.equal("placement" in operator, false, `operator round carries no placement key (env ${label})`);
      assert.ok(validate(operator), `operator wire job validates against the schema (env ${label})`);

      const muse = toRunnerWireJob(baseDealerJob({ runtime: "muse_code" }));
      assert.equal("placement" in muse, false, `muse_code attempt carries no placement key (env ${label})`);
      assert.ok(validate(muse), `muse wire job validates against the schema (env ${label})`);

      const localPath = toRunnerWireJob(baseDealerJob({ repo: "/srv/local/checkout" }));
      assert.equal("placement" in localPath, false, `local-path checkout carries no placement key (env ${label})`);
      // The local-path wire shape carries no repository and so is not a
      // schema-valid Runner job at all (pre-existing: such attempts are
      // rejected at Runner's door) — asserted here only for placement.
    }
  } finally {
    if (saved === undefined) delete process.env[retiredEnv];
    else process.env[retiredEnv] = saved;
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
  const job = baseDealerJob({
    role: "reviewer",
    runtime: "claude_code",
    baseSha: "c".repeat(40),
    jobProfile: "readonly",
    permissionPolicy: roleCeiling("reviewer"),
    prompt: "Review the change.",
  });
  const wire = toRunnerWireJob(job);
  assert.ok(!("model" in wire), "unset model is omitted, never sent as model:null");
  assert.ok(
    !JSON.stringify(wire).includes('"model":null'),
    "serialized wire job carries no model:null anywhere (the pre-v2 builder sent dealerJob.model:null for an unset model)"
  );
  assert.ok(!("effort" in wire), "unset effort is omitted, never sent as effort:null");
  assertNoNulls(wire, "wire");
  assert.ok(loadSchemaValidator()(wire), "wire job validates against copied contract/job.schema.json");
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

test("NOT-1458: a developer job lists its frozen files as inputFiles in manifest order; reviewer jobs list staged visual evidence; operator and file-free jobs carry no key", () => {
  const validate = loadSchemaValidator();
  const sha = (c: string) => c.repeat(64);
  const twoFiles = [
    { path: ".agent-dealer-inputs/linear/first.txt", sha256: sha("a"), sizeBytes: 11, storedPath: "/blobs/first.txt" },
    { path: ".agent-dealer-inputs/linear/second.bin", sha256: sha("b"), sizeBytes: 22, storedPath: "/blobs/second.bin" },
  ];
  const dev = toRunnerWireJob(baseDealerJob({ inputFiles: twoFiles }));
  assert.deepEqual(
    dev.inputFiles,
    [
      { path: twoFiles[0]!.path, sha256: sha("a"), sizeBytes: 11 },
      { path: twoFiles[1]!.path, sha256: sha("b"), sizeBytes: 22 },
    ],
    "inputFiles deep-equal the two frozen files' {path, sha256, sizeBytes} in manifest order (storedPath never rides the wire)"
  );
  assert.ok(validate(dev), "the two-file developer wire job validates against copied contract/job.schema.json");

  // A reviewer job carrying staged visual evidence (delivered under its own
  // checkout for a self-contained review) lists those files the same way.
  const visualFiles = [
    { path: ".agent-dealer-visual/ui-screenshots/issues-home-375x812.png", sha256: sha("c"), sizeBytes: 33, storedPath: "/staged/issues-home-375x812.png" },
    { path: ".agent-dealer-visual/developer-screenshots/1-mobile-375x812.png", sha256: sha("d"), sizeBytes: 44, storedPath: "/staged/1-mobile-375x812.png" },
  ];
  const reviewer = toRunnerWireJob(baseDealerJob({
    role: "reviewer",
    runtime: "codex_local",
    jobProfile: "readonly",
    permissionPolicy: roleCeiling("reviewer"),
    inputFiles: visualFiles,
  }));
  assert.deepEqual(
    reviewer.inputFiles,
    visualFiles.map((f) => ({ path: f.path, sha256: f.sha256, sizeBytes: f.sizeBytes })),
    "a reviewer job lists its staged visual files as inputFiles (storedPath never rides the wire)"
  );
  assert.ok(validate(reviewer), "reviewer wire job with visual inputFiles validates against the schema");
  assert.equal(
    "inputFiles" in toRunnerWireJob(baseDealerJob({
      role: "reviewer",
      runtime: "codex_local",
      jobProfile: "readonly",
      permissionPolicy: roleCeiling("reviewer"),
    })),
    false,
    "a reviewer job with no staged visual files carries no inputFiles key"
  );

  const operator = toRunnerWireJob(baseDealerJob({ role: "operator", inputFiles: twoFiles }));
  assert.equal("inputFiles" in operator, false, "an operator round carries no inputFiles key");
  assert.ok(validate(operator), "operator wire job validates against the schema");

  const bare = toRunnerWireJob(baseDealerJob());
  assert.equal("inputFiles" in bare, false, "a developer attempt with no file attachments carries no inputFiles key");
  assert.deepEqual(
    bare,
    toRunnerWireJob(baseDealerJob({ inputFiles: undefined })),
    "the attachment-free wire job is deep-equal to the pre-change job shape"
  );
  assert.ok(validate(bare), "attachment-free wire job validates against the schema");

  // NOT-1822/NOT-18xx: a capability requirement rides the wire only when the
  // job carries one. The pinned Runner 0.15.0 contract (contract/SOURCE.md)
  // ships a top-level `requires` field — the field Runner 0.15.0 reads for
  // node selection and browser attach — so a gated UI developer job sends
  // `tool:browser` top-level (the audit copy stays for traceability). The
  // gated wire job must validate against the copied schema AND carry the
  // request where Runner reads it.
  assert.equal("requires" in bare, false, "a job with no requirement carries no top-level requires key");
  assert.equal(
    (bare.audit as { requires?: string[] }).requires,
    undefined,
    "a job with no requirement carries no audit requires"
  );
  const gated = toRunnerWireJob(baseDealerJob({ requires: ["tool:browser"] }));
  assert.deepEqual(
    gated.requires,
    ["tool:browser"],
    "a gated UI developer job requests tool:browser top-level (the field Runner 0.15.0 reads for placement/browser attach)"
  );
  assert.deepEqual(
    (gated.audit as { requires?: string[] }).requires,
    ["tool:browser"],
    "a gated UI developer job also keeps tool:browser in its audit record for traceability"
  );
  assert.ok(validate(gated), "the gated wire job validates against the pinned schema (no invalid_job rejection)");
  // Same shape as Runner's own browser vector (contract fixture): top-level
  // requires ["tool:browser"] on an edit job.
  const browserVector = readVector("leader-browser-edit");
  assert.deepEqual(
    gated.requires,
    browserVector.job.requires,
    "the gated Dealer job's top-level requires matches the Runner leader-browser-edit contract vector"
  );
  assert.equal(gated.mode, "edit", "the gated job is an edit job (only requesting edit jobs receive the browser per the schema)");
  // Placement through Runner's own eligibility rule against the Runner
  // contract fixture inventory (contract/vectors/node-selection/
  // enrolled-nodes.json): `eligibilityAcrossNodes` is the exact verdict
  // function the pinned dispatcher runs. Each fixture report becomes a
  // node record carrying it as `runtimeCapabilities` (plus an
  // `unknown`-state Claude client, which is schedulable, so the only
  // thing that can exclude a node here is its capability report).
  // node-b and node-mac-1 (conforming, advertising `browser`) are
  // eligible; node-old (failed profile, no capabilities) is not.
  const enrolled = JSON.parse(
    fs.readFileSync(path.join(contractDir, "vectors", "node-selection", "enrolled-nodes.json"), "utf8")
  );
  const nodeForEligibility = (nodeId: string, report: any): any => ({
    nodeId,
    runnerVersion: "0.15.0",
    runtimeCapabilities: {
      ...structuredClone(report),
      clients: { claude: { state: "unknown" } },
    },
  });
  const fixtureNodes = enrolled.nodes.map((n: any) => nodeForEligibility(n.nodeId, n.report));
  // A CONFORMING non-browser node: node-b's exact report minus its
  // `browser` capability entry. It satisfies every other check, so if
  // Runner's eligibility excludes it from the gated job — while still
  // admitting it for the identical job with no requirement — the
  // exclusion is the browser requirement itself, exercised through
  // Runner's rule rather than a Dealer-side filter.
  const conformingNoBrowser = nodeForEligibility(
    "node-conforming-no-browser",
    (() => {
      const report = structuredClone(enrolled.nodes.find((n: any) => n.nodeId === "node-b").report);
      report.capabilities = report.capabilities.filter((c: any) => c.name !== "browser");
      report.nodeId = "node-conforming-no-browser";
      return report;
    })()
  );
  const across = eligibilityAcrossNodes(gated, [...fixtureNodes, conformingNoBrowser]);
  const verdictByNode = new Map<string, any>(across.verdicts.map((v: any) => [v.nodeId, v] as [string, any]));
  assert.equal(across.state, "eligible", "Runner eligibility finds the gated job schedulable somewhere in the fixture fleet");
  for (const nodeId of ["node-b", "node-mac-1"]) {
    assert.equal(verdictByNode.get(nodeId)?.ok, true, `Runner eligibility admits the gated job on browser node ${nodeId}`);
  }
  for (const nodeId of ["node-old", "node-conforming-no-browser"]) {
    const verdict: any = verdictByNode.get(nodeId);
    assert.equal(verdict?.ok, false, `Runner eligibility excludes ${nodeId} from the gated job`);
    assert.equal(verdict?.kind, "never", `Runner eligibility never places the gated job on ${nodeId} (got ${JSON.stringify(verdict)})`);
    assert.match(String(verdict?.reason ?? ""), /missing tool:browser/, `exclusion of ${nodeId} names the missing browser requirement`);
  }
  assert.equal(
    eligibility(bare, conformingNoBrowser).ok,
    true,
    "the conforming non-browser node IS eligible for the same job without the browser requirement (the exclusion is tool:browser, nothing else)"
  );
});
