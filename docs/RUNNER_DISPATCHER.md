# Runner dispatcher transport

Dealer attempts are submitted **directly to the agent-runner dispatcher** —
Agent Deck has no `/api/runner/jobs` route (loopback `:1110` answers 404), so
the production transport (`runnerCliJobClient` in
`packages/server/src/coordinator/runner-spawn.ts`) drives the installed
`agent-runner` CLI:

| Dealer operation | CLI command |
| --- | --- |
| submit | `agent-runner submit --job <file>` |
| cursor status / poll | `agent-runner status <runId> --cursor <v1 cursor>` |
| cancel | `agent-runner cancel <runId>` |

The job JSON is written to a private (`0600`) temp file and passed by path in
an argv array — never through a shell string — and removed after the call.
The Dealer-side `RunnerJobClient` interface, the persisted attempt identity
(`dealer:<sessionId>`), the stream cursor, and the temp-ref import contract
are unchanged.

## Job contract v2 (NOT-1414)

Dealer builds exactly the v2 job in Runner's contract: `contractVersion:
"2.0.0"`, `id` (`dealer:<attemptId>`), `clientId` (the launch runtime),
`mode` (`edit` for developer/operator, `readonly` for reviewer — permission
narrowing is implied by `mode`), `deckId` (the frozen profile's deck UUID),
`workspace {repository, ref, sha}`, `prompt` (with the temp-ref contract
suffix), `model`/`effort` **omitted when unset** (never `null` — Runner
rejects a present-but-empty value), `placement` only for a portable Mac
developer attempt, and `audit {role, issueId, attemptId}`. There is no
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
vectors are its generic v1→v2 converter outputs — they carry
`wakeTarget`/`outboxReturn`, the `host: vps` stamp, and the full
`audit.dealerJob` record that Dealer must not send (re-verified against
agent-runner `main` `b08617a`/NOT-1410: `contract/` unchanged, empty
diff from the pinned commit). The vector-equality test in
`runner-contract-v2.test.ts` therefore DERIVES its expected job from
the verbatim `vector.job` by applying only those frozen narrowings —
delete `wakeTarget`/`outboxReturn`, delete non-Mac `placement`, slim
`audit.dealerJob` to `{role, issueId, attemptId}`, append the temp-ref
prompt suffix reconstructed from the vector's workspace/mode — and
asserts exact deep equality with `toRunnerWireJob(vector.input)`.
There is no second Dealer-authored expected job, and no
per-field "permitted differences" list: the derivation is the only
permitted difference, pinned exhaustively by the deepEqual. `npm run check:runner-contract` (a CI step)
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
| `AGENT_DEALER_RUNNER_PORTABLE` | no | Explicit opt-in for portable (`host:mac`) placement of eligible developer coding attempts (see Placement). Off by default. |
| `AGENT_DEALER_RUNNER_POLL_INTERVAL_MS` | no | Runner CLI poll cadence in milliseconds, per active attempt (see Polling cadence). Default `2000`; invalid (non-numeric, non-finite, or non-positive) values fall back to the default. |
| `AGENT_DEALER_RUNNER_REMOTE_URL` | no | Remote URL the coordinator resolves the pushed temp-ref head from (`git ls-remote`). Defaults to `https://github.com/<owner>/<repo>.git` for the job's canonical repo; set only for fixtures/non-GitHub remotes (operator configuration, never job data). |

Missing owner/grant configuration **fails closed before any submission**
with a coded `runner_auth_not_configured` error naming the missing variable
(values are never echoed). The CLI child receives only `PATH` plus
`AGENT_RUNNER_*` / `RUNNER_DISPATCHER_*` / `RUNNER_NODE_*` variables —
ambient coordinator secrets are never forwarded.

## Polling cadence

While an attempt is active, Dealer polls the dispatcher by cursor
(`agent-runner status <runId> --cursor <v1 cursor>` — a CLI process spawn per
poll). The cadence defaults to **2000 ms** per active attempt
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

## Placement

Attempts carry no placement by default (Runner's default host). Portable
placement is an
explicit operator opt-in (`AGENT_DEALER_RUNNER_PORTABLE=1`): the production
developer effect supplies the portable spawn fields
(`portableCodingAttemptFields`) only for a developer coding attempt whose
coordinator checkout is a managed disposable repo — operator rounds, the
reviewer effect (control work, explicitly `portable: false`), local-path
checkouts, and the deck-bound `muse_code` runtime never receive them and
stay unplaced (Dealer's internal `host:vps` default; the wire job carries
no placement). A portable attempt matches `host:mac` only when **all**
of the following hold; unsafe portable inputs supplied directly on a spawn
input are rejected before submission:

- role is `developer` (coding attempt) — reviewer/operator/verification
  (control, queue and stall work) stays unplaced;
- the workspace is a disposable repo workspace: canonical `owner/repo`
  repository plus an exact 40-hex base SHA (no coordinator local path rides
  the job);
- compatible capabilities are declared (`runnerCapabilities`, subset of
  `read`/`write` — exactly what production nodes advertise; requesting
  `agent`/`shell` or anything else is unsafe input, rejected pre-submit,
  because the placement evaluator would leave the job unclaimable). The
  declared capabilities stay a Dealer-side eligibility guard; the v2 wire
  job itself carries no capabilities field;
- the runtime runs as a node CLI attempt (`muse_code` is deck-bound and is
  not portable).

Dealer holds **no static Mac/model list** (NOT-1401 removed
`AGENT_DEALER_RUNNER_MAC_MODELS`; setting it now has no effect). Which
clients and models a node can run is Runner's live capability contract
(NOT-1400): each node reports the clients/models it can actually run —
credentials stay on the node — and Runner's placement evaluator enforces
that eligibility against the job's launch client (`clientId`) and model
pin. So a Mac without Meta credentials never claims an Ember
(`muse-ember-*`) job but remains eligible for supported work, Ember jobs
go to a capable eligible Mac, and a capability refresh on a node (for
example Meta credentials appearing on a Mac) enables Ember there with no
Dealer config change. Dealer sends no node pin:
`AGENT_DEALER_RUNNER_PORTABLE=1` on an eligible managed developer attempt
supplies only the portable fields (`portable: true`, disposable-repo
workspace, read/write capabilities) and the wire placement
`{host: "mac", remote: true}` — the only placement Dealer ever sends.
Explicit host placement is never broadened — a Mac-placed job is
never placed on a VPS node (even a model-capable one), and control,
reviewer, operator, verification, and local-path work carries no
placement. If no live node currently advertises a
job's client/model, Runner leaves it queued; Dealer does not retry it
onto an incapable node.

`host:mac` jobs carry placement `{host: "mac", remote: true}` (the remote
opt-in the dispatcher requires for tailnet Mac nodes); every other attempt
sends no placement and takes Runner's default host.

## Runner setup failures

A terminal `run setup failed:` reason spends the issue's infrastructure
retry budget. The successor waits 15 seconds, doubling per prior infra
retry up to 10 minutes. The queue persists that wait across restarts.
Exhausting `maxInfraAttempts` routes the issue to human action.

A submit Runner rejects with code `unschedulable` is different (NOT-1414):
no node can run that job's client/model/placement, so retrying the same
job content would only resubmit into the same rejection. The adapter
surfaces it immediately as a typed `RunnerUnschedulableError` carrying
Runner's reason (exactly one submit, no resubmit loop), the effect records
it as a `run setup failed: unschedulable: …` session failure, and routing
holds the issue for a human (`policy_escalation`, no infra attempt spent)
with Runner's reason shown on the issue. Resuming after a capability
change (a node that can now run the job) re-queues the attempt normally.

## Unavailable-dispatcher behavior

There is **no local spawn fallback**. With the dispatcher unreachable
(binary missing, endpoint down, CLI transport failure), submit/poll surface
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
before the real branch moves — a conflict-repair round pinned to the
coordinator's marked merge imports only once its resolution is marker-free.
The absent-temp-ref idempotent re-import (real branch already at the expected
head after a crash) runs the same marker verification before accepting, so a
real branch pinned at the marked merge can never be accepted unverified.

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

## Exercising the real dispatcher and node (NOT-1398)

Two layers prove the contract end-to-end. The default suite runs the
first; the second is the reusable entry for a host carrying the real
private Runner binary.

### In-suite parameterized fixture

`runner-dispatcher.test.ts` carries one parameterized integration
scenario ("NOT-1398 parameterized real-node fixture") whose fake
dispatcher node simulator runs **real stub `claude`/`codex` processes
on `PATH`** inside a node-prepared checkout of a local bare remote.
The stubs read the prompt on stdin and emit each runtime's **native
stream-json** — claude `system`/`assistant{message.content[]}`/`result`
records, codex `thread.started`/`item.completed{agent_message}`/
`turn.completed` — and the node simulator decodes them (including
records wrapped one level deep in `{record:…}`/`{data:…}`) into sequenced
log events, exactly as the production adapter does. The dispatcher
side keeps the real submit-door contract: closed v2 job validation,
grant authentication, the one-deck grant binding, placement/capability
evaluation, and the `v1.<base64url>` cursor. Each case asserts the
**Dealer outcome** — persisted runner state (`succeeded`/`failed`/
`lost`/`cancelled`/`timed_out`), exit code, and the failure `reason`
where one exists:

| Case | Dealer outcome asserted |
| --- | --- |
| edit with commit | `succeeded`, temp ref advanced past the pin, head resolved from the remote ref |
| edit without commit | `succeeded`, temp ref stays at the exported base pin (nothing published) |
| test command | stub runs the repo check in the checkout; pass text in transcript, commit published |
| cap/reset | job held queued with the capacity reason, then claimed and `succeeded` after the reset |
| nonzero exit | stub exits 3 → `failed`, reason `agent exited 3: …`, pin untouched |
| killed node | lease expiry → `lost`, `runner.lost`, exactly one submit (no resubmit loop) |
| fenced reviewer verdict | readonly stub in a detached pin emits the verdict; no temp ref exists on the remote (see Verdicts) |
| conflict repair | stub resolves the marked merge; coordinator import accepts the marker-free head |
| Meta tool profile | ember model placed on the Meta-capable Mac; isolated claude profile observed (base URL, node-local key, config dir — see below) |
| missing checkout | temp branch never exported → node clone fails → `failed` with the clone reason, no ref |
| git add/commit permission | stub cannot write git objects → `failed` (`agent exited 1`), pin untouched |
| E2BIG | node cannot spawn the agent (argv too large) → `failed`, reason names `E2BIG` |
| wrong Deck binding | submit refused `owner_unauthorized` (deck not bound to the grant), once, no run created |
| wrapped records | decoder unwraps `{record:…}`; inner text reaches the transcript, no wrapper leaks |
| unresolved conflict markers | node publishes the marked head; coordinator **import refuses it** naming the markers |

### Reusable real-Runner entry

`npm run check:runner-real` (`scripts/check-runner-real.mjs`) is the
entry for a host with the real binary (the box). It **pins the Runner
version** (`AGENT_DEALER_RUNNER_EXPECTED_VERSION`, default **0.5.15** —
the version this fixture was pinned against; a mismatch is a hard
failure, never a silent pass against the wrong binary), verifies
`agent-runner protocol`, then runs the real dispatcher's own fixture
mode (`agent-runner node run-one --fixture`: real dispatcher + real
node + real launch-adapter wiring) in a scratch directory and requires
a completed outcome. A missing binary is a hard failure unless
`AGENT_DEALER_RUNNER_REAL_ALLOW_MISSING=1` (for hosted CI, which cannot
install the private package). Bump the pin default in the same change
that upgrades the box binary — the entry exists precisely to make that
drift loud instead of discovering it through a stranded attempt.

### Job identity and idempotency

The job id is deterministic — `dealer:<attemptId>` — and is persisted
on the worker session **before** the Runner is contacted, together
with the full submitted job record. A restart therefore resumes by
cursor without resubmitting or replaying; if the crash landed before
dispatcher acceptance, the resume path resubmits the identical
deterministic job once (the dispatcher dedupes on the id) rather than
stranding on `job_not_found`. Terminal states are never resubmitted:
a `lost` or `failed` job is classified once, bounded.

### Runtime, model, deck, and enforced tools

The node selects its launch adapter from the wire `clientId`
(`claude_code→claude`, `codex_local→codex`, `cursor_local→cursor`,
`muse_code→muse`); an unmappable runtime fails closed before submit.
`model`/`effort` ride the wire once, top-level, omitted when unset
(present-but-null is `invalid_job`). `deckId` is the attempt's frozen
profile deck: missing/blank is a submit error, and the dispatcher's
grant authorizes exactly its bound deck(s) — a job naming another deck
is refused at submit (fixture: wrong-deck case). Permission narrowing
is implied by `mode`, and the node enforces it in the launch argv the
fixture mirrors: edit claude runs `--permission-mode acceptEdits` with
`Read,Write,Edit,Glob,Grep,Bash,Skill`; readonly claude runs
`--permission-mode dontAsk` with only
`Read,Glob,Grep,Skill,Bash` available, the nine read-only git prefixes
pre-approved, and `Edit,Write,NotebookEdit` explicitly disallowed;
codex runs `exec --json` under the `workspace-write`/`read-only`
sandbox. The stub records its argv per case, so a reviewer case that
silently gained write tools fails the fixture.

### Meta tool profile

A `muse-ember-*` model on the claude runtime is served by Meta, not
Anthropic. The node routes it without changing the job: it sets
`ANTHROPIC_BASE_URL=https://api.meta.ai`, presents the **node-local**
Meta key as the auth token, points `CLAUDE_CONFIG_DIR` at an isolated
per-run directory under the run scratch (`.claude-meta`), and drops
the operator's Anthropic key from the child env. The job carries no
credential material — model id only — and placement still routes by
live node capabilities, so ember work lands only on a node that
advertises Meta support (fixture: `node-mac-meta`, never the
Meta-less Mac and never broadened onto the VPS).

### Pinned edit and detached readonly checkouts

Edit jobs authorize the temp **branch** as `workspace.ref` and pin
`workspace.sha` to the base; the coordinator exports that SHA to the
fenced temp ref before submit so the node's authorized-branch clone
exists at the pin. Readonly reviewer jobs authorize the exact
**detached** base SHA (`workspace.ref` is the SHA itself, no branch):
the node can neither publish nor move anything, and the reviewer's
reported head is the reviewed tip (the pin).

### Credential boundaries

Three credential planes never mix. (1) Dealer→CLI: the child receives
only `PATH` plus allowlisted `AGENT_RUNNER_*`/`RUNNER_*` variables —
ambient coordinator secrets (the fixture's sentinel included) never
reach the CLI, and the grant reference value is never logged. (2)
Dispatcher grant: the v2 job carries no owner/grant/account fields;
the Runner derives them from the authenticated (owner, grant, deck)
binding at its submit door. (3) Node-local: the node's fine-grained
GitHub token (`gh auth token` on the node) and Meta key exist only in
the node process environment — git children receive the per-run token
through an askpass helper and an isolated HOME/gitconfig, never in
argv, remote URLs, events, or retained config; the agent child gets
only the runtime's allowlisted env (plus the Meta profile above). The
fixture proves the boundary from the stub's seat: observed env carries
no operator Anthropic key on a Meta launch and no ambient Dealer
secret on any launch.

### Fenced temp refs and WIP salvage

The only ref a node may write is `refs/heads/runner/<issue>/<attempt>`
(the workspace `ref` is the credential scope; the node's push targets
exactly it, and an edit credential scoped elsewhere is refused before
launch). The wire terminal never carries a head — Dealer resolves it
from the remote temp ref. On success that head imports to the real
branch through the fence (exact head, descendant-of-base, fast-forward,
conflict-marker scan). On an **unsuccessful** terminal (failed,
timed out, cancelled) a head moved past the base pin is salvaged
through the same verified import — the original failure/cancellation
reason leads, a timeout retries continuing from the salvaged commit,
and a cancelled job keeps its cancellation with no automatic restart;
a head still equal to the pin is the coordinator's own export, never
salvage. The fixture's conflict cases pin the import half of this
contract: a repaired head imports, a still-marked head is refused
before the real branch moves.

### Cursor and native events

Polling is cursor-based (`v1.<base64url {jobId, afterSeq}>`): every
poll requests only events after the persisted cursor, the cursor
advances only after its chunks are appended to the attempt log, and a
restart resumes after the last durable chunk with no replay (asserted
by the staged-restart tests and preserved by the fixture's event
sequencing). Node log events carry the agent's native output decoded
as above; the terminal event carries only `status`/`reason`/
`exitCode` (plus a failure tail) — never a head SHA or ref — and an
unrecognized wire status is a named terminal error, not a queue wait.

### Terminal failures

Classified, bounded, and reasoned: agent nonzero exit → `failed` with
`agent exited N: <first stderr line>` and the stderr tail; node
workspace/setup failures → `failed`/`lost` with the workspace error
code in the reason (missing checkout, clone drift, push denied) and
spend the infrastructure retry budget with backoff; `unschedulable`
submit rejections surface Runner's reason exactly once with no
resubmit (see above); verification submissions fail closed
(`runner_verification_unsupported`) because the node has no trusted
command executor. Spawn-level impossibilities (E2BIG argv, git object
permission) land in the same `failed` terminal instead of wedging the
attempt.

### Verdicts

There is no `result` field on a v2 job and no verdict channel on the
wire: Dealer judges its own reports. A reviewer runs readonly at the
pinned head and returns its verdict as native agent text; the
coordinator extracts and fences the verdict from the transcript (the
attempt's durable log), while the head it reviewed is reconstructed
from the submitted job — the reviewer publishes no ref, so there is
nothing to import and nothing a verdict can smuggle onto a branch.

### Cap, crash, and lost classification

Capacity is Runner-side: a job that cannot be claimed yet queues with
the dispatcher's reason (`awaiting-capacity`, `runner-capacity-cap`);
Dealer records it on the attempt's `runner.queued` workflow event
(with `queuedAtRunner`) and keeps polling by cursor — queue time is
free and does not spend the silence/idle budget. After a reset the
same claimed job runs (fixture cap case). A coordinator crash resumes
from the persisted cursor/job record (adoption below). A node that
dies mid-run lets its lease expire: the terminal is `lost` (heartbeat
expired), classified once with no resubmit loop; recovery re-queues
through the normal attempt state machine.

### Cancellation, retry, adoption, and supervisor wakes

Cancellation: abort forwards one best-effort `cancel` to the
dispatcher and persists `cancelled`; committed WIP already fenced to
the temp ref is salvaged without restarting the attempt. Retry:
transient submit/poll failures retry the same deterministic job id
(poll-cadence bounded); `run setup failed:` terminals spend the infra
budget with doubling waits (15s → 10min) persisted across restarts;
`unschedulable` never retries the same content. Adoption: a successor
session carries the predecessor's job id + cursor (+ prior log path)
and polls the same job — including the pre-acceptance restart that
resubmits the persisted job verbatim exactly once. Supervisor wakes:
the v2 job deliberately carries no `wakeTarget`/`outboxReturn` (Dealer
narrowings, see Job contract v2) — the dispatcher's wake hook
(`RUNNER_WAKE_HOOK`) is Runner-side plumbing, and Dealer correctness
never depends on a wake: cursor polls bound discovery latency to one
poll interval, and the `runner.queued` → `runner.started` workflow
transitions are recorded durably either way.

