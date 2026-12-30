// NOT-961: the issue timeline explains the one automatic operator round — its
// start, per-finding dispositions, validation and SHA, linked follow-ups, and
// the merge or the plain hold reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
// node --import tsx compiles JSX in classic mode: components reference the
// React global at render time. (Under automatic JSX runtimes this is inert.)
(globalThis as { React?: unknown }).React ??= React;
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { WorkflowEvent } from "@agent-dealer/shared";
import IssueTimeline from "./IssueTimeline.js";

const CHILD_ID = "44444444-4444-4444-8444-444444444444";

function event(id: string, type: WorkflowEvent["type"], payload: unknown, actorType: WorkflowEvent["actorType"] = "system"): WorkflowEvent {
  return {
    id,
    issueId: "issue-1",
    workflowInstanceId: null,
    type,
    actorType,
    actorRef: null,
    round: 1,
    workerSessionId: null,
    stage: "repairing",
    idempotencyKey: null,
    causationEventId: null,
    ts: "2026-12-14T10:00:00.000Z",
    payloadJson: JSON.stringify(payload),
    artifactRef: null,
  };
}

const started = event("s", "operator_round.started", {
  trigger: "changes_requested",
  headSha: "1111111111111111111111111111111111111111",
  findings: [{ fingerprint: "regression" }, { fingerprint: "polish" }],
});
const reported = event(
  "r",
  "operator_round.reported",
  {
    findings: [
      { fingerprint: "regression", disposition: "fixed", blocking: true, rationale: "Reproduced; fixed." },
      { fingerprint: "polish", disposition: "follow_up", blocking: false, rationale: "Naming only." },
    ],
    validation: {
      commands: [{ command: "node --test routing.test.ts", result: "pass", summary: "67 pass" }],
      passed: true,
    },
    finalSha: "2222222222222222222222222222222222222222",
    verifiedHeadSha: "2222222222222222222222222222222222222222",
    exceptionKind: null,
  },
  "developer"
);

function render(events: WorkflowEvent[]): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <IssueTimeline events={events} />
    </MemoryRouter>
  );
}

test("mixed success: start, dispositions, validation, linked follow-up and merge", () => {
  const html = render([
    started,
    reported,
    event("f", "operator_round.follow_ups_filed", {
      followUpIds: [CHILD_ID],
      operatorFindings: [{ findingKey: "host", title: "Follow-up: Capture sidebar screenshot", evidence: "needs host" }],
    }),
    event("m", "operator_round.merged", { prNumber: 42, headSha: "2222222222222222222222222222222222222222" }),
  ]);
  assert.match(html, /Operator round started \(review limit reached with changes requested\)/);
  assert.match(html, /2 finding\(s\) carried/);
  assert.match(html, /fixed<\/span> <span[^>]*>regression/);
  assert.match(html, /follow-up<\/span> <span[^>]*>polish/);
  assert.match(html, /Validation passed/);
  assert.match(html, /node --test routing\.test\.ts<\/code> pass/);
  assert.match(html, /final 22222222/);
  assert.match(html, /Operator round filed 1 linked follow-up/);
  assert.match(html, /href="\/issues\/44444444-4444-4444-8444-444444444444"/);
  assert.match(html, /operator finding/);
  assert.match(html, /host/);
  assert.match(html, /Capture sidebar screenshot/);
  assert.match(html, /Operator round merged the validated head/);
  assert.match(html, /PR #42/);
});

test("operator-only: the finding is recorded on this issue, with its redacted details, and no linked follow-up claimed", () => {
  const html = render([
    event("f", "operator_round.follow_ups_filed", {
      followUpIds: [],
      operatorFindings: [{
        findingKey: "host",
        title: "Follow-up: Capture sidebar screenshot",
        description: "needs a real host browser screenshot",
        acceptanceCriteria: "- [ ] Capture sidebar screenshot [operator]",
        evidence: "Reviewer: [non_blocking] Capture sidebar screenshot: needs host — Operator: no browser in sandbox",
      }],
    }),
  ]);
  assert.match(html, /1 operator finding recorded on this issue/);
  assert.doesNotMatch(html, /no follow-ups to file/);
  assert.match(html, /Capture sidebar screenshot/);
  // NOT-1757 repair: the timeline must show the redacted proposal + evidence the
  // handoff stored, not only the key and title — otherwise the operator cannot act.
  assert.match(html, /needs a real host browser screenshot/);
  assert.match(html, /Capture sidebar screenshot \[operator\]/);
  assert.match(html, /no browser in sandbox/);
});

test("mobile reflow: label and evidence take full lines under the metadata; desktop stays one row", () => {
  const html = render([reported, event("c", "issue.created", null)]);
  // Each row wraps below sm and returns to a single row from sm up.
  const rows = html.match(/data-testid="timeline-row" class="([^"]*)"/g) ?? [];
  assert.equal(rows.length, 2);
  for (const row of rows) assert.match(row, /flex flex-wrap sm:flex-nowrap/);
  // The label and the operator evidence each claim a full line on mobile.
  assert.match(html, /data-testid="timeline-label" class="basis-full sm:basis-auto[^"]*"/);
  assert.match(html, /data-testid="timeline-body" class="basis-full sm:basis-auto[^"]*"[^>]*><div[^>]*data-testid="operator-round-report"/);
  // An event without evidence renders no empty body line.
  assert.equal(html.match(/data-testid="timeline-body"/g)?.length, 1);
});

test("red CI: the hold reason is shown and nothing claims a merge", () => {
  const html = render([
    started,
    reported,
    event("h", "operator_round.held", {
      reason: "Operator round held: CI failed on the operator round's head — no further repair runs automatically. unit: 2 failing",
      stage: "ci",
    }),
  ]);
  assert.match(html, /Operator round held for a human/);
  assert.match(html, /CI failed on the operator round&#x27;s head/);
  assert.doesNotMatch(html, /merged the validated head/);
});

test("spec exception: the one plain question is shown", () => {
  const html = render([
    started,
    event(
      "r2",
      "operator_round.reported",
      { findings: [], validation: null, finalSha: null, exceptionKind: "contradictory_spec" },
      "developer"
    ),
    event("h2", "operator_round.held", {
      reason: "Operator round stopped before any edit: the frozen criteria contradict each other.",
      question: "Should AC1 or AC2 win?",
      exceptionKind: "contradictory_spec",
      stage: "handoff",
    }),
  ]);
  assert.match(html, /Stopped before edits: contradictory spec/);
  assert.match(html, /Question: Should AC1 or AC2 win\?/);
});
