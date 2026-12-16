import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

test("per-file timing counts Node 20 results once with or without a file summary", async () => {
  const reporter = new URL("../../../../scripts/test/per-file-timing-reporter.mjs", import.meta.url);
  const { default: report } = await import(reporter.href);
  const file = path.resolve("a.test.ts");
  const events = [
    { type: "test:pass", data: { file } },
    { type: "test:fail", data: { file } },
    { type: "test:pass", data: { file, skip: true } },
    { type: "test:pass", data: { file, todo: true } },
    { type: "test:fail", data: { file, details: { type: "suite" } } },
    { type: "test:complete", data: { name: "a.test.ts", details: { duration_ms: 120 } } },
    { type: "test:pass", data: { file: "b.test.ts" } },
    {
      type: "test:summary",
      data: { file: "b.test.ts", duration_ms: 10, counts: { tests: 1, passed: 1, failed: 0 } },
    },
  ];

  let output = "";
  for await (const chunk of report(events)) output += chunk;
  assert.match(output, /0\.120s a\.test\.ts tests=4 pass=1 fail=1/);
  assert.match(output, /0\.010s b\.test\.ts tests=1 pass=1 fail=0 testTime=0\.010s/);
  assert.match(output, /suite-summary files=2 tests=5 pass=2 fail=1 /);
});
