import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("release prepare does not hardcode a co-author trailer", () => {
  const script = readFileSync(new URL("../../../scripts/release.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(script, /Co-Authored-By:/i);
});
