// packages/server/src/coordinator/runner-poll-client.test.ts
//
// NOT-1838: `runnerCliJobClient.get` polls the dispatcher in-process
// (one long-lived `createSubmitClient` + `createHttpTransport`) instead
// of spawning an `agent-runner status` CLI process per poll. These
// tests pin the error mapping the CLI path produced — unreachable
// dispatcher → `RunnerTransientError`, `job_not_found` → the typed
// recovery error, unknown status → `RunnerUnknownStatusError` — plus
// the named `RunnerProtocolMismatchError` for a dispatcher answering
// with a foreign protocol version, that a protocol mismatch is scoped
// to its own concurrent poll (never a sibling job's), that an unknown
// status rejected by the real client's own snapshot validation still
// surfaces as `RunnerUnknownStatusError` naming the wire status, and
// that `get` starts zero `agent-runner status` processes while still
// delivering events.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-poll-"));
process.env.AGENT_DEALER_HOME = home;
process.env.AGENT_DEALER_RUNNER_ENABLED = "1";

const { migrate } = await import("../db/index.js");
migrate();
const {
  RunnerJobNotFoundError,
  RunnerProtocolMismatchError,
  RunnerTransientError,
  RunnerUnknownStatusError,
  decodeRunnerCursor,
  encodeRunnerCursor,
  runnerCliJobClient,
  setRunnerPollClientFactoryForTests,
} = await import("./runner-spawn.js");
const protocolSpec = "@not-so-fat/agent-runner/protocol";
const protocolMod = (await import(/* @vite-ignore */ protocolSpec)) as any;

const ENV_KEYS = [
  "AGENT_RUNNER_OWNER_ID",
  "AGENT_RUNNER_GRANT_ID",
  "AGENT_RUNNER_GRANT_REFERENCE",
  "AGENT_RUNNER_DISPATCHER",
  "AGENT_RUNNER_LEADERS",
  "AGENT_DEALER_RUNNER_BIN",
] as const;
const savedEnv: Record<string, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((k) => [k, process.env[k]])
);

function useAuth(endpoint: string): void {
  process.env.AGENT_RUNNER_OWNER_ID = "owner-poll-fixture";
  process.env.AGENT_RUNNER_GRANT_ID = "grant-poll-fixture";
  process.env.AGENT_RUNNER_GRANT_REFERENCE = "poll-fixture-reference";
  process.env.AGENT_RUNNER_DISPATCHER = endpoint;
  delete process.env.AGENT_RUNNER_LEADERS;
}

/** One-shot HTTP fake speaking the dispatcher's /v1/rpc envelope. */
async function withRpcServer(
  reply: (message: any) => Record<string, unknown>,
  run: (endpoint: string) => Promise<void>
): Promise<void> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      let message: any = {};
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // fall through with an empty message
      }
      const body = reply(message);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run(`127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function envelope(payload: Record<string, unknown>, version: string = protocolMod.PROTOCOL_VERSION) {
  return {
    protocol: protocolMod.PROTOCOL_NAME,
    version,
    type: "job.result",
    id: "fake-resp-1",
    ts: Date.now(),
    payload,
  };
}

afterEach(() => {
  setRunnerPollClientFactoryForTests(null);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

test("NOT-1838: unreachable dispatcher maps to RunnerTransientError", async () => {
  useAuth("127.0.0.1:1");
  await assert.rejects(
    runnerCliJobClient.get("dealer:poll-down", 0),
    (err: any) => err instanceof RunnerTransientError && /dispatcher unreachable/.test(err.message),
    "unreachable dispatcher keeps the attempt retrying as transient"
  );
});

test("NOT-1838: job_not_found keeps its typed recovery error", async () => {
  await withRpcServer(
    () => envelope({ error: { code: "job_not_found", message: "job not found" }, jobId: "dealer:poll-missing" }),
    async (endpoint) => {
      useAuth(endpoint);
      await assert.rejects(
        runnerCliJobClient.get("dealer:poll-missing", 0),
        (err: any) =>
          err instanceof RunnerJobNotFoundError && err.code === "job_not_found" && err.jobId === "dealer:poll-missing",
        "job_not_found surfaces the typed RunnerJobNotFoundError"
      );
    }
  );
});

test("NOT-1838: protocol version mismatch fails with the named error", async () => {
  await withRpcServer(
    () => envelope({ jobId: "dealer:poll-skew", events: [], afterSeq: 0 }, "0.0.0-skewed"),
    async (endpoint) => {
      useAuth(endpoint);
      await assert.rejects(
        runnerCliJobClient.get("dealer:poll-skew", 0),
        (err: any) =>
          err instanceof RunnerProtocolMismatchError &&
          err.code === "runner_protocol_mismatch" &&
          err.serverVersion === "0.0.0-skewed" &&
          err.expectedVersion === protocolMod.PROTOCOL_VERSION,
        "a skewed dispatcher protocol version is a named terminal error, never a queue wait"
      );
    }
  );
});

test("NOT-1838 repair: a later expected envelope clears an earlier mismatch instead of poisoning the cached poll client", async () => {
  // One long-lived poll handle serves every active job. A foreign
  // envelope must fail that poll with the named error, but once the
  // dispatcher answers with the expected protocol again, the next
  // poll must map by its own result — never rethrow the stale
  // mismatch recorded for the earlier response.
  let skewed = true;
  await withRpcServer(
    () =>
      skewed
        ? envelope({ jobId: "dealer:poll-recover", events: [], afterSeq: 0 }, "0.0.0-skewed")
        : envelope({ error: { code: "job_not_found", message: "job not found" }, jobId: "dealer:poll-recover" }),
    async (endpoint) => {
      useAuth(endpoint);
      await assert.rejects(
        runnerCliJobClient.get("dealer:poll-recover", 0),
        (err: any) => err instanceof RunnerProtocolMismatchError && err.serverVersion === "0.0.0-skewed",
        "the skewed response fails with the named mismatch error"
      );
      skewed = false;
      await assert.rejects(
        runnerCliJobClient.get("dealer:poll-recover", 0),
        (err: any) =>
          err instanceof RunnerJobNotFoundError &&
          !(err instanceof RunnerProtocolMismatchError) &&
          err.code === "job_not_found",
        "after an expected envelope, the poll maps by its own job_not_found result, not the stale mismatch"
      );
    }
  );
});

test("NOT-1838 repair: concurrent polls receive only their own protocol mismatch, never a sibling poll's", async () => {
  // One long-lived poll handle serves every active job. Two polls in
  // flight at once — one's dispatcher reply carrying a foreign
  // envelope, the other's a valid `job_not_found` — must each map by
  // their own response: the skewed poll fails with the named mismatch
  // and the valid poll with its typed recovery error. A handle-wide
  // mismatch record lets the valid response clear the skewed poll's
  // mismatch (skewed poll degrades to transient) or the skewed
  // response poison the valid poll (valid poll fails with a mismatch
  // it never received). The rounds below sweep reply interleavings
  // (same-tick and a few ms apart, both orders) so the two responses
  // genuinely race on the shared handle.
  const skewedJob = "dealer:poll-concurrent-skew";
  const validJob = "dealer:poll-concurrent-valid";
  // Per-round reply delays (ms) for the skewed / valid responses. The
  // rounds sweep the interleavings — same-tick replies and each reply
  // landing a few ms after the other — under which a handle-wide
  // mismatch record is cleared or read by the wrong poll. Correct
  // per-request scoping makes every round's outcome timing-independent.
  let skewedDelayMs = 0;
  let validDelayMs = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      let jobId = "";
      try {
        jobId = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.payload?.jobId ?? "";
      } catch {
        jobId = "";
      }
      const body =
        jobId === skewedJob
          ? envelope({ jobId: skewedJob, events: [], afterSeq: 0 }, "0.0.0-skewed")
          : envelope({ error: { code: "job_not_found", message: "job not found" }, jobId: validJob });
      const delayMs = jobId === skewedJob ? skewedDelayMs : validDelayMs;
      const write = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (delayMs > 0) setTimeout(write, delayMs);
      else write();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    useAuth(`127.0.0.1:${address.port}`);
    const rounds: Array<{ skewed: number; valid: number }> = [
      { skewed: 0, valid: 0 },
      { skewed: 1, valid: 0 },
      { skewed: 2, valid: 0 },
      { skewed: 5, valid: 0 },
      { skewed: 0, valid: 1 },
      { skewed: 0, valid: 5 },
      { skewed: 3, valid: 0 },
      { skewed: 0, valid: 3 },
      { skewed: 1, valid: 0 },
      { skewed: 0, valid: 1 },
    ];
    for (const round of rounds) {
      skewedDelayMs = round.skewed;
      validDelayMs = round.valid;
      const label = `skewed delay ${round.skewed}ms / valid delay ${round.valid}ms`;
      const [skewed, valid] = await Promise.allSettled([
        runnerCliJobClient.get(skewedJob, 0),
        runnerCliJobClient.get(validJob, 0),
      ]);
      assert.equal(skewed.status, "rejected", `skewed poll rejects (${label})`);
      if (skewed.status === "rejected") {
        assert.ok(
          skewed.reason instanceof RunnerProtocolMismatchError &&
            skewed.reason.serverVersion === "0.0.0-skewed",
          `skewed poll fails with its own named mismatch (${label}; got ${String(skewed.reason)})`
        );
      }
      assert.equal(valid.status, "rejected", `valid poll rejects (${label})`);
      if (valid.status === "rejected") {
        assert.ok(
          valid.reason instanceof RunnerJobNotFoundError &&
            !(valid.reason instanceof RunnerProtocolMismatchError) &&
            !(valid.reason instanceof RunnerTransientError) &&
            (valid.reason as any).code === "job_not_found",
          `valid poll maps by its own job_not_found, not a sibling's mismatch (${label}; got ${String(valid.reason)})`
        );
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("NOT-1838 repair: unknown status rejected by the real client validation keeps RunnerUnknownStatusError naming the wire status", async () => {
  // The pinned in-process client validates the status snapshot itself
  // (`invalid_status`) before Dealer's wire mapping can run, so an
  // unrecognized status must be recovered onto the
  // `RunnerUnknownStatusError` handling the CLI poll produced — not
  // flattened into the protocol-mismatch error. This drives the real
  // `createSubmitClient` validation path over HTTP (no injected fake
  // resume result).
  const jobId = "dealer:poll-wire-mystery";
  await withRpcServer(
    () =>
      envelope({
        jobId,
        events: [],
        afterSeq: 0,
        status: {
          contractVersion: "1.0.0",
          jobId,
          status: "mystery-status",
          reason: null,
          currentNodeId: null,
          seq: 1,
          ts: 1700000000000,
        },
      }),
    async (endpoint) => {
      useAuth(endpoint);
      await assert.rejects(
        runnerCliJobClient.get(jobId, 0),
        (err: any) =>
          err instanceof RunnerUnknownStatusError &&
          !(err instanceof RunnerProtocolMismatchError) &&
          err.status === "mystery-status" &&
          /runner_unknown_status/.test(err.message) &&
          /mystery-status/.test(err.message),
        "a wire status the real client rejects as invalid_status surfaces as RunnerUnknownStatusError naming the wire status"
      );
    }
  );
});

test("NOT-1838 repair: an invalid snapshot with a known status stays a protocol mismatch", async () => {
  // Only the unknown-status rejection maps to RunnerUnknownStatusError:
  // a snapshot whose status Dealer knows but whose other fields the
  // client validation rejects (here seq=0) is a malformed snapshot for
  // the expected protocol — the named mismatch, as before.
  const jobId = "dealer:poll-bad-snapshot";
  await withRpcServer(
    () =>
      envelope({
        jobId,
        events: [],
        afterSeq: 0,
        status: {
          contractVersion: "1.0.0",
          jobId,
          status: "running",
          reason: null,
          currentNodeId: null,
          seq: 0,
          ts: 1700000000000,
        },
      }),
    async (endpoint) => {
      useAuth(endpoint);
      await assert.rejects(
        runnerCliJobClient.get(jobId, 0),
        (err: any) =>
          err instanceof RunnerProtocolMismatchError &&
          !(err instanceof RunnerUnknownStatusError) &&
          err.code === "runner_protocol_mismatch",
        "a malformed snapshot with a known status is the named protocol mismatch"
      );
    }
  );
});

test("NOT-1838: unknown status keeps RunnerUnknownStatusError; get starts zero status CLI processes and delivers events", async () => {
  // Counting fake CLI: any spawn appends its argv to the log. The poll
  // must never spawn it (pre-fix `get` spawned `status` per poll).
  const logFile = path.join(home, "cli-invocations.log");
  const fakeBin = path.join(home, "agent-runner-counting");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(logFile)}, process.argv.slice(2).join(" ") + "\\n");\nprocess.exit(1);\n`,
    { mode: 0o755 }
  );
  process.env.AGENT_DEALER_RUNNER_BIN = fakeBin;
  useAuth("127.0.0.1:2210");

  let resumeCalls = 0;
  setRunnerPollClientFactoryForTests(async () => ({
    expectedVersion: protocolMod.PROTOCOL_VERSION,
    protocolMismatch: () => null,
    client: {
      async resume(jobId: string, opts: { cursor: string }) {
        resumeCalls += 1;
        const decoded = decodeRunnerCursor(opts.cursor);
        const afterSeq = decoded?.afterSeq ?? 0;
        if (jobId === "dealer:poll-mystery") {
          return {
            events: [],
            cursor: encodeRunnerCursor(jobId, afterSeq),
            status: { jobId, status: "mystery-status", reason: null, currentNodeId: null, seq: 1 },
          };
        }
        const events =
          afterSeq === 0
            ? [
                {
                  contractVersion: "1.0.0",
                  eventId: "evt-poll-1",
                  jobId,
                  attemptId: "attempt-poll-1",
                  nodeId: "node-poll-1",
                  seq: 1,
                  ts: 1700000001000,
                  fencingToken: 1,
                  kind: "log",
                  payload: { stream: "stdout", text: "hello from poll\n" },
                },
              ]
            : [];
        return {
          events,
          cursor: encodeRunnerCursor(jobId, events.length ? 1 : afterSeq),
          status: { jobId, status: "running", reason: null, currentNodeId: "node-poll-1", seq: 1 },
        };
      },
    },
  }));

  const first = await runnerCliJobClient.get("dealer:poll-live", 0);
  assert.equal(first.status, "running");
  assert.deepEqual(first.events, [{ seq: 1, chunk: "hello from poll\n" }], "new events are delivered in order");
  assert.equal(first.cursor, 1);

  const second = await runnerCliJobClient.get("dealer:poll-live", first.cursor);
  assert.deepEqual(second.events, [], "resuming from the cursor delivers no duplicate");
  assert.equal(resumeCalls, 2);

  await assert.rejects(
    runnerCliJobClient.get("dealer:poll-mystery", 0),
    (err: any) =>
      err instanceof RunnerUnknownStatusError &&
      /runner_unknown_status/.test(err.message) &&
      /mystery-status/.test(err.message),
    "unknown status throws the named RunnerUnknownStatusError"
  );

  const invocations = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
  assert.equal(invocations, "", "get started zero agent-runner CLI processes");
});
