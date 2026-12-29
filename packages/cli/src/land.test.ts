// NOT-1739: `agent-dealer land --repo <repo> --pr <n> --head <sha>` prints the
// issue id and exits 0 on acceptance; non-zero with the server's reason on refusal.
// Repair round 3: drives the verb through the pre-existing runCli dispatcher
// (index.js) so a pre-fix run reaches behavioral assertions (unknown command,
// exit 1) instead of stopping at a missing-module import.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runCli } from "./index.js";
import { stubFetch } from "./test-fetch-stub.js";

test("land posts {repo, prNumber, expectedHeadSha, requestedBy} and prints the issue id", async () => {
  const stub = stubFetch("/api/landings", "POST", { issueId: "issue-1", created: true }, 201);
  const originalLog = console.log;
  let printed = "";
  console.log = (msg: string) => {
    printed = msg;
  };
  try {
    const code = await runCli(["node", "agent-dealer", "land", "--repo", "github.com/acme/box", "--pr", "761", "--head", "abc123", "--by", "op"]);
    assert.equal(code, 0);
    assert.equal(printed.trim(), "issue-1");
    const body = stub.assertCalled();
    assert.deepEqual(body, {
      repo: "github.com/acme/box",
      prNumber: 761,
      expectedHeadSha: "abc123",
      requestedBy: "op",
    });
  } finally {
    console.log = originalLog;
    stub.restore();
  }
});

test("land exits non-zero with the server's reason on refusal", async () => {
  const stub = stubFetch(
    "/api/landings",
    "POST",
    { error: "PR #761 live head deadbeef differs from expectedHeadSha abc123; nothing was landed." },
    409
  );
  const originalError = console.error;
  let printed = "";
  console.error = (msg: string) => {
    printed = msg;
  };
  try {
    const code = await runCli(["node", "agent-dealer", "land", "--repo", "github.com/acme/box", "--pr", "761", "--head", "abc123"]);
    assert.equal(code, 1);
    assert.match(printed, /deadbeef/);
    stub.assertCalled();
  } finally {
    console.error = originalError;
    stub.restore();
  }
});

test("land requires --repo, --pr, and --head", async () => {
  assert.equal(await runCli(["node", "agent-dealer", "land", "--repo", "github.com/acme/box"]), 1);
  assert.equal(await runCli(["node", "agent-dealer", "land", "--pr", "not-a-number", "--head", "abc"]), 1);
});
