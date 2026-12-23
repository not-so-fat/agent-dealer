import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReflectProposal } from "./reflect.js";

test("parseReflectProposal accepts item-delta ops JSON", () => {
  const raw = JSON.stringify({
    rationale: "Retry feedback showed missing verification step",
    ops: [{ op: "add_item", section: "Checklist", text: "Run flow:verify before handoff" }],
    evidence: {
      failure_summary: "Shipped without API gate",
      user_feedback_excerpt: "you forgot flow:verify",
    },
  });
  const parsed = parseReflectProposal(raw);
  assert.ok(parsed);
  const text = ["```json", "{broken", "```", "````json", raw, "````"].join("\n");
  assert.deepEqual(parseReflectProposal(JSON.stringify({ kind: "result", text })), parsed);
  assert.equal(parsed!.ops.length, 1);
  assert.equal(parsed!.ops[0]!.op, "add_item");
});

test("parseReflectProposal rejects empty ops", () => {
  const raw = JSON.stringify({
    rationale: "No lesson",
    ops: [],
  });
  assert.equal(parseReflectProposal(raw), null);
});

test("parseReflectProposal rejects legacy proposedBody shape", () => {
  const raw = JSON.stringify({
    rationale: "old shape",
    proposedBody: "# Playbook\n",
  });
  assert.equal(parseReflectProposal(raw), null);
});
