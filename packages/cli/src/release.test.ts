import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("release prepare does not hardcode a co-author trailer", () => {
  const script = readFileSync(new URL("../../../scripts/release.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(script, /Co-Authored-By:/i);
});

test("release prepare names the pushed branch when opening a PR from a single-branch checkout", () => {
  const script = readFileSync(new URL("../../../scripts/release.mjs", import.meta.url), "utf8");
  const create = script.split("\n").find((line) => line.includes('run("gh", ["pr", "create"'));
  assert.ok(create);
  assert.ok(create.includes('"--base", "main"'));
  assert.ok(create.includes('"--head", branch'), "gh pr create must explicitly name the release branch");
  assert.ok(script.includes('const branch = `release/${version}`'));
  assert.ok(script.includes('run("git", ["push", "-q", "-u", "origin", branch])'));
});
