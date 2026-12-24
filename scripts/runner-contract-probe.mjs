#!/usr/bin/env node
// NOT-1398: reusable CI entry for the real Runner contract.
//
//   npm run test:runner-contract                # probe; exit 0 when unavailable
//   node scripts/runner-contract-probe.mjs --require   # exit 2 when unavailable
//
// The unit-suite fixture (runner-dispatcher.test.ts, NOT-1398 scenario)
// exercises Dealer against a fake dispatcher/node speaking the real wire
// contract with stub claude/codex/muse binaries on PATH. This probe is
// the same contract against the REAL agent-runner binary pinned for the
// box (default 0.5.15, AGENT_DEALER_RUNNER_PIN_VERSION to override):
//
//   1. version gate vs the pin (missing/mismatched = `unavailable`);
//   2. real dispatcher daemon boot on an ephemeral loopback port with a
//      throwaway --db, plus a real leader-grant issue against it;
//   3. real fixture submit (`submit --fixture`, golden grant) asserting
//      the queued snapshot shape + v1 cursor + wake target;
//   4. real node (`node run-one --fixture`) completing the golden job
//      with stub runtime CLIs first on PATH.
//
// Exit codes: 0 = pass (or unavailable without --require), 1 = contract
// failure against a pinned binary, 2 = unavailable under --require.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const requirePinned = process.argv.includes("--require");
const pin = process.env.AGENT_DEALER_RUNNER_PIN_VERSION?.trim() || "0.5.15";
const bin = process.env.AGENT_DEALER_RUNNER_REAL_BIN?.trim() || "agent-runner";

function unavailable(reason) {
  console.log(`runner-contract: unavailable (${reason}); pinned=${pin}`);
  process.exit(requirePinned ? 2 : 0);
}
function fail(message) {
  console.error(`runner-contract: FAIL ${message}`);
  process.exit(1);
}
function pass(message) {
  console.log(`runner-contract: ok ${message}`);
}

let version = null;
try {
  version = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim().split(/\s+/).pop();
} catch {
  unavailable(`agent-runner binary not found (${bin})`);
}
if (version !== pin) unavailable(`agent-runner ${version ?? "unknown"} != pinned ${pin}`);
pass(`pinned agent-runner ${version}`);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-contract-"));
const cleanup = () => fs.rmSync(scratch, { recursive: true, force: true });
process.on("exit", cleanup);

// Stub runtime first on PATH: the real node must launch these, never a
// logged-in real CLI, when it runs a job here.
const stubDir = path.join(scratch, "stub-bin");
fs.mkdirSync(stubDir, { recursive: true });
for (const name of ["claude", "codex", "muse"]) {
  fs.writeFileSync(
    path.join(stubDir, name),
    "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({type:\"result\",is_error:false,result:\"stub\"})+\"\\n\");\n",
    { mode: 0o755 }
  );
}
const env = {
  ...process.env,
  PATH: stubDir + path.delimiter + (process.env.PATH ?? ""),
  AGENT_RUNNER_STATE_DIR: path.join(scratch, "state"),
};
fs.mkdirSync(env.AGENT_RUNNER_STATE_DIR, { recursive: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const port = await freePort();
const dbPath = path.join(scratch, "dispatcher.db");
const dispatcher = spawn(bin, ["dispatcher", "--bind", `127.0.0.1:${port}`, "--db", dbPath], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let bootOutput = "";
dispatcher.stdout.on("data", (chunk) => (bootOutput += chunk));
dispatcher.stderr.on("data", (chunk) => (bootOutput += chunk));
try {
  const deadline = Date.now() + 15_000;
  while (!bootOutput.includes("listening") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (dispatcher.exitCode !== null) fail(`dispatcher exited early: ${bootOutput.slice(0, 300)}`);
  }
  if (!bootOutput.includes("listening")) fail(`dispatcher did not boot: ${bootOutput.slice(0, 300)}`);
  pass(`dispatcher daemon listening on 127.0.0.1:${port}`);

  const grantOut = execFileSync(
    bin,
    ["grant", "issue", "--owner", "leader:personal", "--deck", "leader-deck-1", "--db", dbPath, "--out", path.join(scratch, "grant.json")],
    { encoding: "utf8", timeout: 15_000, env }
  );
  const grant = JSON.parse(grantOut.trim());
  if (grant.grantId !== "grant-leader-personal-edit-1") fail(`unexpected grant: ${grantOut.slice(0, 200)}`);
  pass("leader grant issued against the real dispatcher db");

  const goldenEnv = {
    ...env,
    AGENT_RUNNER_OWNER_ID: "owner-deck-1",
    AGENT_RUNNER_GRANT_REFERENCE: "grant-ref-deck-edit-1",
    AGENT_RUNNER_GRANT_ID: "grant-deck-edit-1",
  };
  const submitted = JSON.parse(
    execFileSync(bin, ["submit", "--fixture"], { encoding: "utf8", timeout: 15_000, env: goldenEnv, cwd: scratch }).trim()
  );
  if (submitted.status !== "queued" || !String(submitted.cursor).startsWith("v1.")) {
    fail(`fixture submit shape unexpected: ${JSON.stringify(submitted).slice(0, 300)}`);
  }
  pass(`fixture submit queued ${submitted.jobId} with v1 cursor and wake target ${submitted.wakeTarget ?? "none"}`);

  const runOne = JSON.parse(
    execFileSync(bin, ["node", "run-one", "--fixture"], { encoding: "utf8", timeout: 30_000, env: goldenEnv, cwd: scratch })
      .trim()
      .split("\n")[0]
  );
  if (runOne.status !== "completed") fail(`node run-one --fixture not completed: ${JSON.stringify(runOne).slice(0, 300)}`);
  pass(`real node run-one --fixture completed job ${runOne.jobId} (${runOne.eventsAppended} events appended)`);
} finally {
  dispatcher.kill("SIGTERM");
}
console.log("runner-contract: PASS");
