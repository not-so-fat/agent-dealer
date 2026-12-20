// NOT-1250: RedFirstProofSchema — the developer's red-first proof block.
// A proof entry is trusted only when the same command failed before the fix
// and passes at head; exemptions cover criteria no new/changed test proves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RedFirstProofSchema } from "./red-first.js";

const entry = (overrides: Record<string, unknown> = {}) => ({
  criterion: "Widget renders.",
  test: "packages/shared/src/red-first.test.ts::valid entry parses",
  command: "node scripts/run-test-suite.mjs packages/shared/src/red-first.test.ts",
  preFix: { result: "fail", excerpt: "AssertionError: expected widget" },
  head: { result: "pass" },
  ...overrides,
});

test("NOT-1250: accepts a valid entry and an exemption", () => {
  const parsed = RedFirstProofSchema.safeParse({
    entries: [entry()],
    exempt: [{ criterion: "Docs updated.", reason: "docs-only change" }],
  });
  assert.equal(parsed.success, true);
});

test("NOT-1250: rejects preFix.result pass", () => {
  const parsed = RedFirstProofSchema.safeParse({
    entries: [entry({ preFix: { result: "pass", excerpt: "AssertionError: expected widget" } })],
    exempt: [],
  });
  assert.equal(parsed.success, false);
});

test("NOT-1250: rejects head.result fail", () => {
  const parsed = RedFirstProofSchema.safeParse({
    entries: [entry({ head: { result: "fail" } })],
    exempt: [],
  });
  assert.equal(parsed.success, false);
});

test("NOT-1250: rejects an excerpt over 600 chars and accepts exactly 600", () => {
  const tooLong = RedFirstProofSchema.safeParse({
    entries: [entry({ preFix: { result: "fail", excerpt: "x".repeat(601) } })],
    exempt: [],
  });
  assert.equal(tooLong.success, false);
  const atLimit = RedFirstProofSchema.safeParse({
    entries: [entry({ preFix: { result: "fail", excerpt: "x".repeat(600) } })],
    exempt: [],
  });
  assert.equal(atLimit.success, true);
});

test("NOT-1250: rejects more than 30 entries and more than 30 exemptions", () => {
  const manyEntries = RedFirstProofSchema.safeParse({
    entries: Array.from({ length: 31 }, () => entry()),
    exempt: [],
  });
  assert.equal(manyEntries.success, false);
  const manyExempt = RedFirstProofSchema.safeParse({
    entries: [],
    exempt: Array.from({ length: 31 }, () => ({ criterion: "c", reason: "r" })),
  });
  assert.equal(manyExempt.success, false);
  const atLimit = RedFirstProofSchema.safeParse({
    entries: Array.from({ length: 30 }, () => entry()),
    exempt: Array.from({ length: 30 }, () => ({ criterion: "c", reason: "r" })),
  });
  assert.equal(atLimit.success, true);
});
