# Runner dispatcher transport

Dealer attempts are submitted **directly to the agent-runner dispatcher** —
Agent Deck has no `/api/runner/jobs` route (loopback `:1110` answers 404), so
the configured-Runner transport (`runnerCliJobClient` in
`packages/server/src/coordinator/runner-spawn.ts`) drives the installed
`agent-runner` CLI for submit/cancel and polls status in-process over
loopback HTTP (NOT-1838):

| Dealer operation | Transport |
| --- | --- |
| submit | `agent-runner submit --job <file>` (CLI) |
| cursor status / poll | in-process `job.resume` RPC (`createSubmitClient` + `createHttpTransport`) |
| cancel | `agent-runner cancel <runId>` (CLI) |

The in-process poll is sound only because Dealer's
`@not-so-fat/agent-runner` dependency is pinned to the same commit
agent-box deploys (v0.16.0, `105b41a…`): the bundled client validates
snapshots/events with its own protocol schemas. A dispatcher answering
with a foreign protocol envelope version fails with the named
`runner_protocol_mismatch` error, never a silent queue wait.

The job JSON is written to a private (`0600`) temp file and passed by path in
an argv array — never through a shell string — and removed after the call.
The Dealer-side `RunnerJobClient` interface, the persisted attempt identity
(`dealer:<sessionId>`), the stream cursor, and the temp-ref import contract
are unchanged.

With no Runner configured (`AGENT_DEALER_RUNNER_ENABLED` and every
`AGENT_RUNNER_*` variable unset) Dealer runs standalone: the same wire job
is submitted to the Runner package's in-process dispatcher
(`@not-so-fat/agent-runner/jobs`) and executed on Dealer's own host by its
local worker, with dispatcher state under Dealer's data directory. A
standalone user runs no extra service for this, but Dealer does need one
Agent Deck key: set `AGENT_DEALER_DECK_KEY` (e.g. in `~/.agent-dealer/.env`)
to a key an Agent Deck admin issued whose deck list covers every agent
profile's deck (see "Running standalone (no Runner)" in the README). The
local runtime stores that key in its in-process dispatcher for each job's
deck, builds the worker with `nodeDeckOptions` against Dealer's Deck MCP
URL so the launch entry and the pre-launch bind check carry the job's deck
scope with the claim key, and scrubs inherited `AGENT_DECK_*` scope
variables from the worker's parent env. With no key configured, a
standalone submit is refused before any launch with a coded
`deck_key_missing` error naming the deck and the fix — it never launches
bound to Agent Deck's default deck. The attempt, import and publish paths
are identical to the Runner path.

## Job contract v2 (NOT-1414)

Dealer builds exactly the v2 job in Runner's contract: `contractVersion:
"2.0.0"`, `id` (`dealer:<attemptId>`), `clientId` (the launch runtime),
`mode` (`edit` for developer/operator, `readonly` for reviewer — permission
narrowing is implied by `mode`), `deckId` (the frozen profile's deck UUID),
`workspace {repository, ref, sha}`, `prompt` (with the temp-ref contract
suffix), `model`/`effort` **omitted when unset** (never `null` — Runner
rejects a present-but-empty value), `placement: {remote: true}` only for a
self-contained job (see Self-contained jobs below),
`inputFiles [{path, sha256, sizeBytes}]` on a developer job whose frozen
ticket snapshot carries files (NOT-1458: the bytes travel with the job —
the CLI client passes one `--input-file <path>=<stored file>` per entry and
the standalone in-process dispatcher stages them via `stageInputFile`, so
the node delivers them into its checkout before the agent starts), and on a
self-contained reviewer job whose head has staged visual evidence (the
read-only CI/developer screenshot copies under `.agent-dealer-visual/`,
delivered at those repo-relative paths so the prompt names no
coordinator-local path); operator and file-free jobs carry no `inputFiles`
key, and
`audit {role, issueId, attemptId}`. There is no
`result` field: Dealer judges its own reports.

Retired v1 fields are never sent: `owner`, `grantId`, `accountId`,
`profileId`, `requiredScopes`, `outbox`, `callback`, `createdAt`,
`resumeAffinity`, `idempotencyKey`, `constraints` (including the `host`
label stamp and capabilities), and the `dealerJob` record with its second
runtime/model/effort/permission-policy copies (the two-places model rule
that failed reviewer jobs at node setup). Runner derives the facts it
needs (owner, grant, account, idempotency) from the authenticated grant at
its submit door. A copy of Runner's `contract/` (schema + golden/reject
vectors) lives in this repo's `contract/` as a verbatim copy of the
agent-runner commit recorded in `contract/SOURCE.md` (hash over the
actual copy; nothing in it is edited to match Dealer). Runner's Dealer
vectors are its generic v2 shapes — they carry
`wakeTarget`/`outboxReturn` and the full `audit.dealerJob` record that
Dealer must not send. The vector-equality test in
`runner-contract-v2.test.ts` therefore DERIVES its expected job from
the verbatim `vector.job` by applying only those frozen narrowings —
delete `wakeTarget`/`outboxReturn`, slim `audit.dealerJob` to
`{role, issueId, attemptId}`, append the temp-ref prompt suffix
reconstructed from the vector's workspace/mode — and asserts exact deep
equality with `toRunnerWireJob(vector.input)`. Both Dealer vectors are
self-contained jobs, so their `placement: {remote: true}` survives the
derivation unchanged. There is no second Dealer-authored expected job,
and no per-field "permitted differences" list: the derivation is the
only permitted difference, pinned exhaustively by the deepEqual.
`npm run check:runner-contract` (a CI step)
compares its hash with the pinned Runner package — a mismatch fails the
build once the pin ships `contract/`, and until then the check prints a
visible warning and verifies the recorded hash (see `contract/SOURCE.md`).

## Authenticated configuration

Dealer enables remote attempts only with `AGENT_DEALER_RUNNER_ENABLED=1`.
Dispatcher authentication is the CLI's own owner/grant contract; Dealer
reads the same environment and fails closed when it is missing (the v2 job
itself carries no owner/grant fields — see Job contract v2 above):

| Variable | Required | Purpose |
| --- | --- | --- |
| `AGENT_RUNNER_OWNER_ID` | yes | Authenticated owner presented by the CLI (e.g. `leader:<name>` or a provisioned owner id). |
| `AGENT_RUNNER_GRANT_REFERENCE` | yes (by the CLI) | Opaque grant credential presented by the CLI to the dispatcher. Never logged by Dealer. |
| `AGENT_RUNNER_GRANT_ID` | unless `leader:<name>` owner | Grant id the CLI authenticates with. For `leader:<name>` owners Dealer derives `grant-leader-<name>-edit-1` (the same derivation the Runner CLI uses) when unset. Leader owners also need `AGENT_RUNNER_LEADERS` provisioning as documented by the CLI. |
| `AGENT_RUNNER_ACCOUNT_ID` | no | Forwarded to the CLI child environment when set; the v2 job carries no account field. |
| `AGENT_RUNNER_DISPATCHER` | no | Dispatcher endpoint (`host:port`); CLI default `127.0.0.1:2210`. |
| `AGENT_DEALER_RUNNER_BIN` | no | Path to the `agent-runner` executable (default: `agent-runner` on `PATH`, overridable same-named `AGENT_RUNNER_BIN`). |
| `AGENT_DEALER_RUNNER_POLL_INTERVAL_MS` | no | Runner poll cadence in milliseconds, per active attempt (see Polling cadence). Default `2000`; invalid (non-numeric, non-finite, or non-positive) values fall back to the default. |
| `AGENT_DEALER_RUNNER_REMOTE_URL` | no | Remote URL the coordinator resolves the pushed temp-ref head from (`git ls-remote`). Defaults to `https://github.com/<owner>/<repo>.git` for the job's canonical repo; set only for fixtures/non-GitHub remotes (operator configuration, never job data). |

Missing owner/grant configuration **fails closed before any submission**
with a coded `runner_auth_not_configured` error naming the missing variable
(values are never echoed). The CLI child receives only `PATH` plus
`AGENT_RUNNER_*` / `RUNNER_DISPATCHER_*` / `RUNNER_NODE_*` variables —
ambient coordinator secrets are never forwarded.

## Polling cadence

While an attempt is active, Dealer polls the dispatcher by cursor
in-process (`job.resume` over loopback HTTP from one long-lived submit
client — no CLI process per poll since NOT-1838). The cadence defaults
to **2000 ms** per active attempt
(`DEFAULT_RUNNER_POLL_INTERVAL_MS`, NOT-1391; previously a hard-coded
250 ms) and can be configured with `AGENT_DEALER_RUNNER_POLL_INTERVAL_MS`
(milliseconds; unset, non-numeric, non-finite, or non-positive values fall
back to the 2000 ms default). Programmatic callers may pass an explicit
`pollIntervalMs` to `createRemoteSpawn`, which wins over the environment —
production dispatchers omit it, so they use the env/default cadence;
fixtures may use tiny intervals with a virtual `pollSleep`.

Only the wait between polls changes. Every poll still requests only events
after the persisted cursor, the cursor still advances only after its chunks
are appended, and a terminal view still returns its result immediately on
the poll that observes it — so a terminal state is delivered within one
poll interval, with event order and delivery intact. No attempt, silence,
or dispatcher timeout changed; at most, timeout detection now lands on the
next 2s tick rather than the next 250 ms tick.

## Self-contained jobs

Dealer holds no placement setting and never names a node or a host.
Dealer marks a job self-contained — the wire job carries placement
`{remote: true}` and nothing else — when the job needs no
coordinator-local path and runs as a node CLI attempt anywhere:

- role is `developer` or `reviewer` (operator rounds are control work
  and carry no placement);
- the workspace is a disposable repo workspace: canonical `owner/repo`
  repository plus an exact 40-hex base SHA (local-path checkouts carry
  no placement);
- the runtime is `claude_code`, `codex_local` or `cursor_local`
  (`muse_code` is deck-bound and carries no placement).

Runner decides where a self-contained job runs: it is eligible on any
capable node (leaving capability and least-busy assignment to Runner's
live advertised client/model contract), never pinned by Dealer to a
host or a node. If no live node currently advertises a job's
client/model, Runner leaves it queued; Dealer does not retry it onto
an incapable node.

Because a self-contained job may run anywhere, a build-time guard
fails the job before submission with a coded
`self_contained_prompt_local_path` error when its prompt contains the
coordinator's home directory or Dealer's data directory. Developer
and reviewer prompts therefore never print coordinator-local paths;
they say "this checkout".

## Runner setup failures

A terminal `run setup failed:` reason spends the issue's infrastructure
retry budget. The successor waits 15 seconds, doubling per prior infra
retry up to 10 minutes. The queue persists that wait across restarts.
Exhausting `maxInfraAttempts` routes the issue to human action.

Every failed Runner job also carries a structured failure
(`failure: { code, reason, stderrTail }`, capped and redacted by Runner)
in its status and terminal event. Dealer shows that failure on the issue
for both roles (NOT-1361): a failed developer or reviewer job's reason —
the retry prompt, the `worker.failed` timeline payload, and at the infra
limit the human-action question — leads with `<failure.code>:
<failure.reason>`, followed by the bounded, redacted `stderrTail` when
present, instead of a generic session/setup label. A coded setup failure
keeps the setup-failure backoff above even though its text no longer
starts with `run setup failed:`. A failed job with no `failure` object
(older Runner) keeps the legacy text: the top-level terminal reason (and
`stderrTail` join on the developer crash path), the generic
`run setup failed: Runner reviewer could not start` reviewer label, or the
generic reviewer session-failure text.

A submit Runner rejects with code `unschedulable` is different (NOT-1414):
no node can run that job's client/model/placement, so retrying the same
job content would only resubmit into the same rejection. The adapter
surfaces it immediately as a typed `RunnerUnschedulableError` carrying
Runner's reason (exactly one submit, no resubmit loop), the effect records
it as a `run setup failed: unschedulable: …` session failure, and routing
holds the issue for a human (`policy_escalation`, no infra attempt spent)
with Runner's reason shown on the issue. Resuming after a capability
change (a node that can now run the job) re-queues the attempt normally.

One `unschedulable` reason is transient instead: `runnerVersion <current>
below minimum <minimum>` — as the complete explanation — during a Runner
rollout, when every live node is briefly on the old Runner (e.g. one node
draining a running job before it restarts). That rejection defers the same
work item on backoff — no `needs_human`, no infra attempt spent — with the
issue showing `Waiting for a Runner node at >= <minimum>`, and the submit
retries until a compatible node reports in. A mixed explanation that also
names another scheduling failure (e.g. `no host match; runnerVersion …
below minimum …`) is not resolved by upgrading Runner, so it keeps the
NOT-1414 hold above.

## Runner-reported usage caps

Runner owns execution capacity. When a node's client is inside its usage
window, Runner answers `not_now` and the queued job's reason reads
`waiting: <node>: <runtime>: usage limited (capped) until <reset>`
(one `; `-separated verdict per node). If **every** verdict in that reason
is the usage cap for the job's own launch runtime, the job cannot start
until the reset, so `createRemoteSpawn` does not wait it out: it cancels
the never-started job and returns `runner.usageCapped: { until, reason }`
(the earliest reset across nodes, Runner's text). A cancel that fails
keeps waiting, so no job is orphaned. Any other verdict in the reason —
an offline or draining node, `eligible on node X`, no enrolled nodes —
keeps the ordinary unbounded queue wait.

The developer and reviewer effects turn `runner.usageCapped` into their
existing `usage_capped` outcome (not the cancel/abort path): no infra
attempt is spent, and the NOT-1257 route either continues once on the next
eligible fallback profile or parks the issue in `needs_human` with
Runner's reason and reset time. The cap is also recorded on the session's
capacity account (`runtime_availability`, `capObservationSource: "runner"`)
so admission and `recheck-capacity` agree with Runner; Dealer's local live
probe never clears a Runner-sourced row before its reset (the probe may
see a different login than the Runner node). No new config and no extra
polling: the reason is read from the status polls Dealer already makes.

## Unavailable-dispatcher behavior

With a Runner configured there is **no local spawn fallback**. With the dispatcher unreachable
(binary missing for submit/cancel, endpoint down or unreachable for the
in-process poll), submit/poll surface
as transient errors and the existing attempt state machine keeps retrying
the *same* deterministic job id — identity, cursor, and the full
deterministic job are persisted before dispatch, so a restart resumes by
cursor without resubmitting or replaying chunks. The wait ends only on
abort (which forwards a best-effort `cancel`), a terminal dispatcher
state, or Dealer's existing attempt policy.
Recognized service errors (owner unauthorized, invalid job, …) are
terminal and surface by code only — prompts and credentials are never
included in error messages. The one recoverable exception is
`job_not_found` on a resumed, persisted job: the dispatcher never accepted
that job (a coordinator exit or outage between the pre-dispatch persist and
acceptance), so the resume path resubmits the identical deterministic job
once — the dispatcher dedupes on the job id — and then polls by cursor as
usual. A job the dispatcher did accept never reaches that path.
(`unschedulable` rejections are terminal and immediate — see Runner setup
failures above.)

## Temp-ref return contract

The wire job's workspace follows the Runner contract exactly:
`workspace.ref` is the exact credential/publish scope and `workspace.sha`
pins the checkout. Edit attempts therefore authorize the temp **branch**
`runner/<issue>/<attempt>` and pin `workspace.sha` to the base SHA; before
first submit the coordinator exports the base SHA to that fenced temp ref
(`<baseSha>:refs/heads/runner/<issue>/<attempt>` — the same pin pattern
verification uses) so the node's authorized-branch checkout can clone it.
On successful completion the node fenced-pushes HEAD to exactly that
branch; the agent itself pushes nothing. Readonly reviewer jobs authorize
the exact detached base-SHA checkout and publish nothing.

The wire terminal event carries only `status`/`reason`/`exitCode` (and
artifact events only an `artifactRef`) — never a head SHA or ref. The
adapter therefore reconstructs the result from the submitted job
(persisted on the attempt session, so it survives coordinator restarts):
the ref is the fenced temp ref submitted, verification's head is its
pinned SHA, a reviewer's head is the reviewed tip, and an edit attempt's
head is resolved from the remote temp ref itself (`git ls-remote`, argv
array). An unresolvable head stays null and the coordinator import fails
closed — no import, no guessed SHA. The coordinator alone imports/verifies
that ref into the real branch (fence, exact head, descendant-of-base) and
pushes/opens PRs. `main` and the real branch are never written by the
worker. NOT-1390: edit terminals that ended **unsuccessfully** (failed,
timed_out, cancelled) resolve the fenced published head the same way —
a node may have pushed committed work before failing — except that a head
still equal to the base pin is stale (it is the coordinator's own
pre-submit export, not published work) and resolves to no head. The
coordinator then salvages that exact head through the same verified
import onto the real branch and routes the attempt through its existing
salvage/retry handling: the original failure or cancellation reason leads
and only gains a salvage note naming the head, a timed-out attempt retries
continuing from that commit, and a cancelled job keeps its cancellation
with **no automatic restart** (the issue is aborted; only the branch
advance is kept). Absent or stale publication, or an import the fence
rejects, moves nothing and masks nothing. Ordinary import to push/PR
remains success-only (#367); salvage of an unsuccessful terminal never
continues to push or PR creation on that attempt. NOT-1384: the import also rejects a head still carrying unresolved
conflict markers (`git diff --check` plus a changed-file scan against the
expected base, including the change a merge-commit base itself introduced)
before the real branch moves — a head carrying unresolved conflict markers
never imports (NOT-1889: the coordinator no longer commits a marked merge
for the repair round to sit on; the round starts on the untouched branch tip
and merges the base itself). The absent-temp-ref idempotent re-import (real
branch already at the expected head after a crash) runs the same marker
verification before accepting, so a real branch already sitting at a marked
head can never be accepted unverified.
NOT-1847: a gated UI developer attempt's screenshots return on this same
temp ref as one transport commit on top of its final code commit,
containing only `.agent-dealer-visual-qa/` PNGs (the Runner temp-ref
contract directs the worker to make it; the Visual QA receipt names the
code HEAD beneath it). At import the coordinator strips that transport
commit — the branch head is the code commit and its tree carries no
visual path — and extracts the PNGs into the worktree's transient visual
dir for receipt validation and reviewer staging. Visual paths committed
inside code commits refuse the import rather than publish. A verified
receipt naming a PNG the transport did not carry degrades to the
explicit remote `unavailable` receipt.

## Runtime selection

The Runner node selects its launch adapter from `job.clientId` (a value
naming `claude`/`codex`/`cursor`/`muse` wins; anything else uses the
node default) and reads `job.model` for the model pin and the top-level
`job.effort` for the reasoning-effort pin (NOT-1389). `model` and `effort`
each ride the wire **once**, at the top level, and only when set to a
non-empty string (after trimming; a blank/whitespace-only value counts as
unset): v2 requires a non-empty string whenever the property is present, so
serializing `model: null` (or `""`) would turn an otherwise valid
submission into an `invalid_job` failure — the failure that killed eight
reviewer jobs at node setup (NOT-1414). Unset values are **omitted** from
the wire job — the node then applies its runtime default — and there is no
second audit copy. The wire mapping therefore
sets `clientId` from the Dealer runtime — `claude_code→claude`,
`codex_local→codex`, `cursor_local→cursor`, `muse_code→muse` — and fails
closed for an unmappable runtime instead of silently running the attempt
through the node default adapter. The audit record carries only the
attempt identity (`role`, `issueId`, `attemptId`); runtime, model, effort
and permission policy are not duplicated there (permission narrowing is
implied by `mode`).

The wire `deckId` is the attempt's frozen-profile deck, sent as-is. A
missing or blank deck is a **submit error** (`runner_missing_deck`,
raised by `toRunnerWireJob` before any dispatcher contact) — Dealer never
substitutes a hard-coded deck.

The Runner job is the whole deck binding: the node launches the worker with
its Agent Deck MCP bound to that `deckId` through the normal local header
(`x-agent-deck-deck-id` + workspace). Dealer does no Deck authorization —
it requests no grant and sends no `x-agent-deck-grant` header (Agent Deck
4.0.0 retired per-run grants, NOT-1393). A deck the worker cannot bind
comes back as the Runner failure `deck_bind_failed`.

## Status mapping and wait reasons

The adapter maps the dispatcher's wire status onto Dealer's
`RunnerJobStatus` (`completed→succeeded`, `canceled→cancelled`; `queued`,
`running`, `failed`, `lost` pass through). An **unrecognized status
string is a named terminal error** — `RunnerUnknownStatusError`
(`runner_unknown_status`) — thrown by the wire mapping instead of being
treated as `queued`: a state Dealer cannot classify must never park an
attempt in an unbounded queue wait.

A queued job's wait reason is exposed rather than collapsed: the adapter
reads `reason` from the queued status event (falling back to a queued
snapshot's top-level `reason`) and surfaces it as `queuedReason` on the
job view (and as the queued view's `error`). `createRemoteSpawn` records
that reason — with `queuedAtRunner` — on the durable `runner.queued`
workflow event, falling back to the generic `runner_capacity` code only
when the Runner sent no reason. Terminal views are unchanged: terminal
failure detail still arrives via the terminal event's `failure` tail /
`reason`, a succeeded view carries its result for the ordinary import,
and a failed/timed_out/cancelled edit view additionally carries the
resolved fenced published head for salvage (NOT-1390, above) — never a
result the success-only import would publish.

The v2 schema is closed (`contract/job.schema.json`): an unknown top-level
field is rejected by name at Runner's door, so a retired v1 field can
never queue silently.

## Outcomes (real Runner fixture, NOT-1416)

`packages/server/src/coordinator/runner-real-outcomes.test.ts` drives
Dealer's production developer/reviewer effects through the coordinator
tick — each row's `deps.spawn` is the production remote transport
(`createRemoteSpawn` over `runnerCliJobClient`: CLI submit/cancel,
in-process HTTP status poll — the fixture wraps the CLI bin and asserts
zero `status` spawns across all rows)
submitting Dealer's real v2 jobs into the **real** pinned
agent-runner dispatcher and node — the `@not-so-fat/agent-runner`
dependency pinned at `105b41ae4b917b742742f37d29365b366bca0dd6`
(agent-runner v0.16.0, the commit agent-box pins; NOT-1838 moved the pin
from v0.8.0 — the same commit as `contract/SOURCE.md`)
— with only the agent CLI (`claude`) stubbed on `PATH`, emitting native
stream-json records and doing real git work in the node's real
checkout. Each row captures the `DeveloperOutcome`/`ReviewerOutcome`
the effect returns and asserts its kind and key reason parts (row 10
also asserts the routing hold), so the effects' classification order
(lost → setup failure → usage cap → exit code → import →
commitsAhead/`no_pr`) is exercised against the real Runner, not just
the spawn result. GitHub (`deps.github`) is the usual in-memory fake —
Dealer's Runner reading, not `gh`, is under test — and the repo is a
managed checkout cloned from a fixture bare remote. Everything else is
production code on both sides. The two
Runner seams are the ones Runner's own `test/node.test.mjs` uses (a
systemd user unit cannot start in CI): the contained node launcher
executes the adapter plan once as a real child process, and the
WorkspacePreparer's credential/git-runner seams substitute a fixture
credential plus a `url.<bare>.insteadOf` transport redirect (no network
in the test; the preparer's validation, checkout pinning and fenced
push are production code). Capability discovery is Runner's real
`discoverLocalCapabilities` over the stub-headed `PATH`.

| Runner terminal (real wire) | Dealer outcome recorded |
| --- | --- |
| `completed`, fenced temp ref advanced past the base pin | import verified → `clean_handoff` |
| `completed`, published head still equals the base pin (no commit) | `no_pr` |
| `failed`, `failure.code: adapter_exit` | `session_failed`; reason carries `adapter_exit` + Runner's reason + the stderr tail (`runnerFailureDiagnostic`) |
| cap record in transcript (`rate_limit_event` rejected / error result), any terminal | `usage_capped` with the provider reset time; no import attempted |
| `lost` (node killed mid-run; lease/stale sweep) | `session_failed` — `Runner job lost on node <nodeId>`; exactly one submit |
| `completed` readonly, fenced verdict inside a wrapped stream-json assistant record | `verdict` with the decoded verdict |
| `completed`, two-parent merge-commit head, marker-free | repair import accepted (NOT-1384) |
| `completed`, head still carrying conflict markers | import refused; reason names the marked files, real branch unmoved |
| `completed` Ember (`muse-ember-*`) on a node reporting the Meta key | same as a committing edit (`clean_handoff`) |
| submit rejected `unschedulable` (no node reports the Meta key) | typed `RunnerUnschedulableError` → `run setup failed: unschedulable: …` → infrastructure hold with Runner's reason; exactly one submit |
| `failed` at checkout (`failure.code: workspace_ref_drift`: `workspace.sha` absent from the repository) | `session_failed` with `runnerSetupFailed` (setup-failure backoff); reason is `workspace_ref_drift: … expected <workspace.sha>, checked out <actual sha>`; no CLI ever ran, no import |

Run it with:

```sh
npm run build -w @agent-dealer/shared   # once, if dist/ is stale
node --import ./scripts/test/preload.mjs --import tsx --test \
  packages/server/src/coordinator/runner-real-outcomes.test.ts
```

(or `npm test -w @agent-dealer/server -- runner-real-outcomes`.)
Red-first proof (recorded in the PR): with the classification fixes
reverted to the pre-fix base (`15c9fdb`, the head test file kept), row 4
fails — actual `session_failed` (`adapter_exit: adapter exited 1`),
expected `usage_capped` — and row 11 fails — `runnerSetupFailed` actual
`undefined`, expected `true`. At head both rows pass (12/12). The
reviewer effect carries the same coded-setup-failure classification
(`isRunnerSetupFailureCode`) but no fixture row drives a readonly job to
a workspace-prep failure; that half is untested against the real Runner
under the one-fixture scope.
It needs Node ≥ 22.5 (Runner persists via `node:sqlite`); CI's
`setup-node` 22.x satisfies this. The Runner package resolves like
`scripts/check-runner-contract.mjs`: `AGENT_DEALER_RUNNER_PACKAGE_DIR`,
else the installed dependency, else the `agent-runner` binary on
`PATH`.

## Local read-only Claude (NOT-1414)

The coordinator-local read-only Claude launcher (`coordinator/args.ts`)
takes the same profile as Runner's read-only adapter: `--tools
Read,Glob,Grep,Skill,Bash` with `--permission-mode dontAsk`, and an
allow-list whose only Bash approvals are the nine read-only git prefixes
(`git status`, `git rev-parse`, `git merge-base`, `git diff`, `git show`,
`git log`, `git cat-file`, `git ls-files`, `git blame`) — so a reviewer can
run the review contract's `git diff --no-ext-diff --no-textconv -M <base>
<head>` while every other Bash command is auto-denied. The write built-ins
stay absent from `--tools`, and `assertReviewerReadOnly`
(`coordinator/permissions.ts`) rejects any reviewer argv that pre-approves
`Bash` more broadly. Developer argv is unchanged.

## Verification jobs

The agent-runner node has **no trusted command-executor role**: it
ignores the audit record and launches an agent from `job.prompt`. Trusted
`VerificationJobV1` execution therefore cannot ride this transport —
per-command outcomes derived from an agent's log text (markers included)
would be the agent grading its own homework. The production CLI client
refuses verification submissions before any CLI invocation with a coded
`runner_verification_unsupported` terminal error;
`runVerificationCommands` surfaces that as a blocked outcome (no receipt,
no advancement) and a resumed/legacy verification view reports every
command `unknown`. Trusted verification resumes when the Runner ships a
command-executor role (the Runner-side
`createIsolatedVerificationRunnerClient` executor in
`verification-runner.ts` is that contract's reference producer). Until
then, enable verification offload only with a client that provides a
trusted executor; the transcript-mined receipt path (verification runner
disabled) is unchanged.

## Admission has no Runner capacity gate

Admission (`coordinator/admission.ts`) no longer reads Runner capacity at
all. In 1.6.0 it probed Deck's `/api/runner/capacity`, a route no Deck
serves, so every reading was "unavailable", admission admitted zero and
queued issues sat on `Waiting for slot` with no `leader:dealer` job ever
submitted. Model runs are cloud-side and the Runner queues its own jobs,
so admission is bounded only by the owner WIP setting and by developer
accounts that are actually out of usage (stored caps).
