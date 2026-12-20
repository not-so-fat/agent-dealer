// packages/server/src/coordinator/red-first.test.ts
//
// NOT-1250 operator-round repair: rebinding a stored proof to a published
// head must stay scoped to the originating attempt. A publish-only recovery
// (above all a presumed-dead reclaim whose dead attempt never recorded a
// proof) must never re-label an earlier round's proof onto a head it never
// exercised.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-redfirst-"));

const { migrate } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("../repository/issues.js");
const { createWorkerSession } = await import("../repository/worker-sessions.js");
const { listArtifactsForIssue } = await import("../repository/artifacts-for-issue.js");
const {
  persistRedFirstProof,
  rebindRedFirstProofToPublishedHead,
  latestUnboundRedFirstProofSessionId,
  readRedFirstProof,
} = await import("./red-first.js");

before(() => migrate());

const PROOF = {
  entries: [
    {
      criterion: "Widget renders.",
      test: "packages/server/src/coordinator/red-first.test.ts::scoped rebind case",
      command: "node scripts/run-test-suite.mjs packages/server/src/coordinator/red-first.test.ts",
      preFix: { result: "fail", excerpt: "AssertionError: proof missing" },
      head: { result: "pass" },
    },
  ],
  exempt: [] as { criterion: string; reason: string }[],
};

function transcriptWithProof(): string {
  return `Conclusion.\n\n\`\`\`\`red-first\n${JSON.stringify(PROOF)}\n\`\`\`\``;
}

function makeIssue(): string {
  return createIssue({
    title: "T",
    repo: "acme/app",
    baseBranch: "main",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  }).id;
}

function makeSession(issueId: string, round: number): string {
  return createWorkerSession({
    issueId,
    role: "developer",
    round,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  }).id;
}

function proofRows(issueId: string) {
  return listArtifactsForIssue(issueId).filter((a) => a.kind === "red_first_proof");
}

test("NOT-1250: scoped rebind binds the originating session's unbound proof to the published head", () => {
  const issueId = makeIssue();
  const origin = makeSession(issueId, 1);
  const retry = makeSession(issueId, 1);
  persistRedFirstProof({
    issueId,
    workerSessionId: origin,
    transcript: transcriptWithProof(),
    headSha: null,
  });
  assert.equal(latestUnboundRedFirstProofSessionId(issueId), origin);

  const bound = rebindRedFirstProofToPublishedHead({
    issueId,
    workerSessionId: retry,
    headSha: "head-1",
    sourceWorkerSessionId: origin,
  });
  assert.equal(bound?.state, "present");
  assert.equal(bound?.headSha, "head-1");
  assert.deepEqual(bound?.proof, PROOF);
  assert.equal(readRedFirstProof(issueId)?.headSha, "head-1");
  assert.equal(latestUnboundRedFirstProofSessionId(issueId), null, "bound proof is no longer pending");
});

test("NOT-1250: presumed-dead reclaim never rebinds an earlier round's bound proof to the recovered head", () => {
  const issueId = makeIssue();
  const round1 = makeSession(issueId, 1);
  persistRedFirstProof({
    issueId,
    workerSessionId: round1,
    transcript: transcriptWithProof(),
    headSha: null,
  });
  rebindRedFirstProofToPublishedHead({
    issueId,
    workerSessionId: round1,
    headSha: "round1-head",
    sourceWorkerSessionId: round1,
  });
  const rowsBefore = proofRows(issueId).length;

  // The round-2 attempt died before recording anything; its reclaim carries
  // its own session as the only legal proof source.
  const dead = makeSession(issueId, 2);
  const reclaimSession = makeSession(issueId, 2);
  const result = rebindRedFirstProofToPublishedHead({
    issueId,
    workerSessionId: reclaimSession,
    headSha: "recovered-head",
    sourceWorkerSessionId: dead,
  });
  assert.equal(result, null, "reclaim with no originating proof binds nothing");
  assert.equal(proofRows(issueId).length, rowsBefore, "no new artifact row is written");
  const latest = readRedFirstProof(issueId);
  assert.equal(latest?.state, "present");
  assert.equal(latest?.headSha, "round1-head", "the earlier proof keeps its own head");
});

test("NOT-1250: already-bound proof is refused even on the unscoped fallback path", () => {
  const issueId = makeIssue();
  const session = makeSession(issueId, 1);
  persistRedFirstProof({
    issueId,
    workerSessionId: session,
    transcript: transcriptWithProof(),
    headSha: null,
  });
  rebindRedFirstProofToPublishedHead({
    issueId,
    workerSessionId: session,
    headSha: "head-1",
    sourceWorkerSessionId: session,
  });
  const rowsBefore = proofRows(issueId).length;

  const result = rebindRedFirstProofToPublishedHead({
    issueId,
    workerSessionId: makeSession(issueId, 2),
    headSha: "head-2",
  });
  assert.equal(result, null);
  assert.equal(proofRows(issueId).length, rowsBefore);
  assert.equal(readRedFirstProof(issueId)?.headSha, "head-1");
});

test("NOT-1250: scoped rebind refuses another session's unbound proof; explicit null source refuses outright", () => {
  const issueId = makeIssue();
  const origin = makeSession(issueId, 1);
  const other = makeSession(issueId, 1);
  persistRedFirstProof({
    issueId,
    workerSessionId: origin,
    transcript: transcriptWithProof(),
    headSha: null,
  });

  assert.equal(
    rebindRedFirstProofToPublishedHead({
      issueId,
      workerSessionId: other,
      headSha: "head-1",
      sourceWorkerSessionId: other,
    }),
    null,
    "a session that recorded no proof cannot bind another session's"
  );
  assert.equal(
    rebindRedFirstProofToPublishedHead({
      issueId,
      workerSessionId: other,
      headSha: "head-1",
      sourceWorkerSessionId: null,
    }),
    null,
    "known-absent provenance refuses even with an unbound row pending"
  );
  const latest = readRedFirstProof(issueId);
  assert.equal(latest?.state, "present");
  assert.equal(latest?.headSha, null, "refused rebinds leave the pending row untouched");
});

test("NOT-1250: unscoped fallback still binds the latest unbound proof (legacy publish paths)", () => {
  const issueId = makeIssue();
  const origin = makeSession(issueId, 1);
  persistRedFirstProof({
    issueId,
    workerSessionId: origin,
    transcript: transcriptWithProof(),
    headSha: null,
  });
  const bound = rebindRedFirstProofToPublishedHead({
    issueId,
    workerSessionId: makeSession(issueId, 1),
    headSha: "head-1",
  });
  assert.equal(bound?.state, "present");
  assert.equal(bound?.headSha, "head-1");
});
