// NOT-1251: the red-first proof reader maps artifact content to its read
// state — absent is `missing`, unparseable/invalid is `malformed` (with the
// error the reviewer prompt renders), valid content is `ok`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRedFirstProof } from "./red-first-proof.js";

test("no artifact content reads as missing with its error", () => {
  const read = parseRedFirstProof(null);
  assert.equal(read.state, "missing");
  assert.match(read.error, /no red_first_proof artifact/);
});

test("non-JSON content reads as malformed with its error", () => {
  const read = parseRedFirstProof("{not json");
  assert.equal(read.state, "malformed");
  assert.match(read.error, /not valid JSON/);
});

test("schema-invalid content reads as malformed naming the offending field", () => {
  const read = parseRedFirstProof(
    JSON.stringify({ headSha: "abc", entries: [{ criterion: "Widget renders" }] })
  );
  assert.equal(read.state, "malformed");
  assert.match(read.error, /entries\.0\.test/);
});

test("valid content reads as ok with entries, exemptions and head SHA", () => {
  const read = parseRedFirstProof(
    JSON.stringify({
      headSha: "d".repeat(40),
      entries: [
        {
          criterion: "Widget renders",
          test: "widget renders test",
          command: "npm test -- widget",
          preFixExcerpt: "AssertionError: widget missing",
          headResult: "1 passed",
        },
      ],
      exemptions: [{ criterion: "Docs updated", reason: "no executable surface" }],
    })
  );
  assert.equal(read.state, "ok");
  if (read.state !== "ok") return;
  assert.equal(read.proof.headSha, "d".repeat(40));
  assert.equal(read.proof.entries[0].test, "widget renders test");
  assert.equal(read.proof.exemptions[0].reason, "no executable surface");
});

test("omitted exemptions default to an empty list", () => {
  const read = parseRedFirstProof(JSON.stringify({ headSha: "e".repeat(40), entries: [] }));
  assert.equal(read.state, "ok");
  if (read.state !== "ok") return;
  assert.deepEqual(read.proof.exemptions, []);
});
