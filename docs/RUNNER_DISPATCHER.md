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

## Authenticated configuration

Dealer enables remote attempts only with `AGENT_DEALER_RUNNER_ENABLED=1`.
Dispatcher authentication is the CLI's own owner/grant contract; Dealer
reads the same environment to stamp owner isolation onto the v1 job:

| Variable | Required | Purpose |
| --- | --- | --- |
| `AGENT_RUNNER_OWNER_ID` | yes | Authenticated owner stamped as `job.owner.id` (e.g. `leader:<name>` or a provisioned owner id). |
| `AGENT_RUNNER_GRANT_REFERENCE` | yes (by the CLI) | Opaque grant credential presented by the CLI to the dispatcher. Never logged by Dealer. |
| `AGENT_RUNNER_GRANT_ID` | unless `leader:<name>` owner | Grant id stamped as `job.grantId`. For `leader:<name>` owners Dealer derives `grant-leader-<name>-edit-1` (the same derivation the Runner CLI uses) when unset. Leader owners also need `AGENT_RUNNER_LEADERS` provisioning as documented by the CLI. |
| `AGENT_RUNNER_ACCOUNT_ID` | no | `job.accountId`; defaults to the owner id. |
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

Attempts are pinned to `host:vps` by default. Portable placement is an
explicit operator opt-in (`AGENT_DEALER_RUNNER_PORTABLE=1`): the production
developer effect supplies the portable spawn fields
(`portableCodingAttemptFields`) only for a developer coding attempt whose
coordinator checkout is a managed disposable repo — operator rounds, the
reviewer effect (control work, explicitly `portable: false`), local-path
checkouts, and the deck-bound `muse_code` runtime never receive them and
stay on `host:vps`. A portable attempt matches `host:mac` only when **all**
of the following hold; unsafe portable inputs supplied directly on a spawn
input are rejected before submission:

- role is `developer` (coding attempt) — reviewer/operator/verification
  (control, queue and stall work) stays on `host:vps`;
- the workspace is a disposable repo workspace: canonical `owner/repo`
  repository plus an exact 40-hex base SHA (no coordinator local path rides
  the job);
- compatible capabilities are declared (`runnerCapabilities`, subset of
  `read`/`write` — exactly what production nodes advertise; requesting
  `agent`/`shell` or anything else is unsafe input, rejected pre-submit,
  because the placement evaluator would leave the job unclaimable);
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
workspace, read/write capabilities), the `host:mac` label, and the remote
opt-in. Explicit host labels are never broadened — a `host:mac` job is
never placed on a VPS node (even a model-capable one), and control,
reviewer, operator, verification, and local-path work stays on
`host:vps` exactly as above. If no live node currently advertises a
job's client/model, Runner leaves it queued; Dealer does not retry it
onto an incapable node.

`host:mac` jobs carry `constraints.labels.host=mac` and the remote opt-in
flag the dispatcher requires for tailnet Mac nodes; `host:vps` is the
explicit label otherwise.

## Runner setup failures

A terminal `run setup failed:` reason spends the issue's infrastructure
retry budget. The successor waits 15 seconds, doubling per prior infra
retry up to 10 minutes. The queue persists that wait across restarts.
Exhausting `maxInfraAttempts` routes the issue to human action.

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
once — the dispatcher dedupes on its idempotency key — and then polls by
cursor as usual. A job the dispatcher did accept never reaches that path.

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
`job.effort` for the reasoning-effort pin (NOT-1389). Top-level `effort`
is sent **only when set to a non-empty string** (after trimming; a
blank/whitespace-only value counts as unset, and a set value is sent
trimmed): agent-runner requires effort to be a non-empty string whenever
the property is present, so
serializing `effort: null` (or `""`) would turn an otherwise valid
submission into an `invalid_job` failure. Unset effort is therefore
**omitted** from the wire job — the node then applies its runtime
default — and from `dealerJob` as well, since Runner refuses
`dealerJob.effort: null` too (#377). The wire mapping therefore
sets `clientId` from the Dealer runtime — `claude_code→claude`,
`codex_local→codex`, `cursor_local→cursor`, `muse_code→muse` — and fails
closed for an unmappable runtime instead of silently running the attempt
through the node default adapter. The Dealer runtime/effort/permission
policy still ride losslessly in `dealerJob` for dispatcher storage/audit.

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

Runner validates `dealerJob` against a closed, typed schema
(agent-runner `SCHEMAS.dealerJob`): an unset effort is therefore omitted
from `dealerJob`, never sent as `null`, which Runner refuses at submit.

## Verification jobs

The agent-runner node has **no trusted command-executor role**: it
ignores `dealerJob` and launches an agent from `job.prompt`. Trusted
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

## Real Runner contract, pinned and exercised (NOT-1398)

The fake-CLI matrix in `runner-dispatcher.test.ts` proves Dealer's side of
the wire contract. This section is the **Runner side**, exercised against
the real daemons by one additional parameterized scenario in the same
file (`NOT-1398: real pinned Runner dispatcher + node contract`, harness
in `runner-real-fixture.ts`). It is gated so the default suite pays
nothing:

- Enable with `AGENT_DEALER_RUNNER_REAL=1` and a binary whose `--version`
  equals the pin — **`0.5.15`** (`REAL_RUNNER_PINNED_VERSION`). A version
  mismatch under the gate fails loud; there is no silent downgrade to the
  fake matrix. `AGENT_DEALER_RUNNER_REAL_EXPECTED_VERSION` overrides the
  expected version for local harness development only (e.g. a box already
  running a newer Runner); the CI entry below never relies on it beyond
  echoing its own `runner_version` input.
- Reusable CI entry: `npm run test:runner-real` locally, and
  `.github/workflows/runner-real.yml` (`workflow_dispatch` +
  `workflow_call`) in CI. The Runner package is restricted-distribution
  (not on public npm), so the workflow resolves the pinned binary from an
  operator-supplied tarball URL input or an `agent-runner` already on PATH
  (e.g. a self-hosted box runner) and fails before running any test when
  neither is available or the version drifts.

Only leaf binaries are stubbed, each through a seam a production install
already exposes; everything between Dealer and the agent process is real
(dispatcher SQLite/HTTP, grant registry, enrolment, claim/lease/fence,
launch adapters, workspace preparation, fenced push, failure
classification, cursors):

| Stub | Seam | Why it exists |
| --- | --- | --- |
| `claude`, `codex` | `PATH` (node capability discovery + adapter launch) | Emit *native* stream-json — claude `system`/`assistant`/`result` records, codex `thread.started`/`item.completed`/`turn.completed` records — and act on a `FIXTURE1398:<mode>` prompt marker (commit, no-commit, cap text, exit 3, hang, verdict, …). |
| `gh` | `PATH` (node workspace credential provider calls only `gh auth token`) | Returns a fixture `github_pat_…`-shaped value; never a real credential. |
| `git` | `PATH` (workspace git env inherits the node `PATH` only) | Rewrites the one canonical clone URL `https://github.com/acme/app.git` to a local bare fixture remote and delegates all else to real git. The real node clones only canonical github.com HTTPS URLs. |
| `systemd-stub` | `AGENT_RUNNER_SYSTEMD_RUNNER` (documented test seam substituted for `systemctl`/`systemd-run`) | `show` answers the loaded-slice/unit properties the Linux launcher preflights; `systemd-run` executes the payload after `--` directly with **only** the unit `--setenv` environment (a real unit never inherits the node daemon env), recording the payload pid by unit name so `stop` can kill it. |

### Job identity and idempotency

Dealer mints one deterministic identity per attempt — `job.id` and
`job.idempotencyKey` are both `dealer:<sessionId>` — and persists it (with
the full job and the cursor) **before** first dispatch. The dispatcher
dedupes a resubmission on `(owner, idempotencyKey)`: a retry, a restart,
or a lost submit response can never create a second run of the same
attempt. A job the dispatcher accepted is adopted by id forever; a job it
never accepted surfaces `job_not_found` on poll and is resubmitted once,
verbatim (see Adoption below). The real-fixture cases assert the stable
`dealer:<sessionId>` id on every outcome.

### Runtime, model, deck — and enforced tools

- **Runtime**: the node selects its launch adapter from the top-level
  `clientId` (`claude_code→claude`, `codex_local→codex`, …; see Runtime
  selection above). An unmappable Dealer runtime fails closed before
  submission rather than falling through to the node default.
- **Model/effort pins**: top-level `model`/`effort` when set (omitted when
  unset — Runner rejects present-but-null/blank). The node re-checks live
  capability before launch: a client/model the node cannot actually run
  (no binary, no usable auth, no Meta key for an Ember model) fails the
  run at setup instead of launching degraded.
- **Deck binding**: `deckId` is the attempt's frozen-profile deck, sent
  as-is; missing/blank is a submit error (`runner_missing_deck`). Under a
  `leader:<name>` owner the dispatcher's grant registry **rebuilds the
  deck binding from the grant** — a job naming a deck outside the leader's
  granted decks is refused at submit (`owner_unauthorized`). The real
  scenario's wrong-deck case pins this.
- **Enforced tools (Dealer narrows, never elevates)**: the node reads
  `dealerJob.permissionPolicy` and forces `mode: readonly` whenever
  `worktreeWrite !== true`, *before* workspace preparation — an edit-mode
  job carrying a readonly policy cannot publish edits or even launch with
  edit tools. Mode then fixes the launched tool surface: edit runs launch
  with `acceptEdits` and the coding tool set; readonly runs launch with
  `dontAsk`, only read built-ins + read-only git subcommands + the Deck
  read tools, with `Edit`/`Write`/Deck mutation calls disallowed. Dealer's
  per-role ceilings are therefore enforced twice: at job build and again
  at the node.
- **Meta tool profile**: a `muse-ember-*` model on the claude runtime is
  routed by the node to Meta's Anthropic-compatible endpoint with an
  isolated `.claude-meta` config dir under the run scratch, `META_API_KEY`
  presented as the auth token, and the inherited Anthropic key stripped —
  a Meta session never runs through the operator's Anthropic login. The
  real scenario's Meta case asserts the argv model pin, the Meta base
  URL, the isolated config dir, and the deck binding env the stub
  actually received.

### Pinned edit checkouts and detached readonly checkouts

`workspace.ref` is the exact credential/publish scope; `workspace.sha`
pins the exact commit (Temp-ref return contract, above).

- **Edit**: `ref` is the temp branch `runner/<issue>/<attempt>`; the node
  clones `--single-branch --branch <ref>` and verifies HEAD equals the
  pin (`workspace_ref_drift` otherwise). The coordinator therefore
  exports the base SHA to the fenced temp ref before first submit. If that
  branch was never published, the clone fails at workspace preparation
  (`workspace_clone_failed`) and the job fails before any agent launch —
  the real scenario's missing-checkout case.
- **Readonly**: `ref` is the exact 40-hex base SHA; the node clones and
  detaches HEAD at that commit, with **no authorized branch** — there is
  nothing the fenced push could publish to, by construction.

### Credential boundaries

Four distinct credentials, never conflated:

1. **Owner grant** (Dealer → dispatcher): `AGENT_RUNNER_GRANT_REFERENCE`
   (+ grant id / leader config) authenticates the CLI; values are never
   logged by Dealer and never forwarded beyond the allowlisted CLI child
   env (`AGENT_RUNNER_*` / `RUNNER_DISPATCHER_*` / `RUNNER_NODE_*` + PATH).
2. **Node credential** (node → dispatcher): issued at enrolment
   (single-use enrolment token via the local admin token on the same
   host), stored `0600` in the node state dir; claims, heartbeats, event
   appends and completion are all fence-checked against it.
3. **Workspace credential** (node → git): the preparer obtains a
   repo-scoped token through the node's `gh` login and hands it to git
   only via an askpass helper naming the env var — the token value is
   never written to a file, never in agent env, and is revoked at dispose.
   A credential that cannot push fails an edit job closed
   (`workspace_push_denied`) instead of silently discarding its commits.
4. **Agent child env**: built from an allowlist (PATH/HOME/USER/… plus the
   runtime's own auth vars) plus the Deck binding (`AGENT_DECK_ID`,
   `AGENT_DECK_WORKSPACE_ROOT`, `AGENT_RUNNER_JOB_ID`, run grant ref).
   Secret-shaped parent variables are denied, and secret *values* are
   redacted from every event the node appends.

### Fenced temp refs and WIP salvage

The agent pushes nothing. On a **successful** edit run the node
fenced-pushes checkout HEAD to exactly `refs/heads/runner/<issue>/<attempt>`
(and only there — the credential provider refuses edit jobs whose ref is
not that shape). On an **unsuccessful** edit terminal (failed / timed_out /
canceled) the node salvage-publishes the same way *without changing the
terminal outcome* — but only when HEAD is proven ahead of the checkout pin
(pin is an ancestor of HEAD); HEAD equal to the pin (uncommitted-only work)
publishes nothing, and an unproven HEAD fails closed with no push. Dealer
never trusts the wire for the head: it resolves the temp ref itself
(`git ls-remote`), treats a head still equal to the base pin as the
coordinator's own pre-submit export (no salvage), and imports through the
verified fence (exact ref, exact head, descendant-of-base, marker scan)
before the real branch moves. Salvage never continues to push/PR on the
failed attempt; a timed-out attempt retries continuing from the salvaged
commit, and a cancelled job keeps its cancellation with no automatic
restart (Temp-ref return contract, above). The real scenario covers the
push, the no-commit pin, and the marker-gated import end to end.

### Cursor and native events

Events are sequenced per job (`seq`) with kinds `status` / `log` /
`artifact` / `terminal`. Polling is cursor-based: Dealer persists a
numeric cursor that advances only after its chunks are appended to the
session log, and every poll asks for events strictly after it — a restart
resumes mid-stream with no replay and no gap (the fake matrix proves the
restart interleavings; the real scenario decodes a fresh CLI status
envelope and lands exactly on the persisted cursor).

The CLI's `status --cursor` answer is a **wrapped record** —
`{…snapshot, events, cursor}` where `cursor` is
`v1.<base64url {jobId, afterSeq}>`. Dealer decodes `afterSeq` from that
wrapper (falling back to the snapshot `seq`); a wrapper whose cursor
named a different job would corrupt the stream, so the real scenario
asserts `cursor.jobId` and `cursor.afterSeq` against Dealer's persisted
state. Terminal events carry only `status`/`reason`/`exitCode` (plus a
bounded `failure` tail) and artifact events only an `artifactRef` — never
a head SHA or ref.

Native agent output never reaches Dealer raw: the node's launch adapters
parse each runtime's stream (claude `--output-format stream-json`
records; codex `exec --json` records) into unified runtime events, which
ride the wire as log events. Dealer's transcript is those log texts in
seq order. The stub CLIs in the real fixture emit exactly those native
shapes, so adapter parsing is exercised, not bypassed.

### Verdicts

A reviewer verdict is transcript text, not a wire field: the readonly
reviewer launches at the reviewed tip, emits its verdict (result text) as
native stream records, and publishes nothing; Dealer's reviewer effect
parses the verdict from the appended transcript and treats the reviewed
tip (`baseSha`) as the reviewed head. The real scenario pins a verdict in
the transcript, `succeeded` status, `headSha == baseSha`, and the absence
of any published temp ref. Because verdicts are agent text, they are
evidence for the reviewer gate only — never a transport-level success
signal (compare verification jobs above, which refuse this transport
entirely).

### Terminal failures: cap, crash, lost

- **Completed** (`completed` → Dealer `succeeded`): agent result success
  and, for edit, the fenced push landed. An edit that commits nothing
  still completes, on the pin.
- **Cap/reset**: a usage-cap surface (the runtime CLI reporting its
  session/usage limit and reset time as an error result, exit ≠ 0) ends
  the job `failed`; the cap/reset text survives in the terminal reason /
  failure tail and the transcript, which is what Dealer's outcome carries
  upstream for cap recording. Nothing is committed by a capped stub, so
  no head resolves. The real scenario asserts kind `failed` plus the
  limit/reset text.
- **Crash / nonzero exit**: a child exiting nonzero (or dying by signal)
  classifies `failed` (`adapter exited N: …`, bounded stderr tail kept).
  A genuine `git add`/`commit` permission failure inside the checkout is
  just this shape with git's own error text (`insufficient permission for
  adding an object …`) — the real scenario makes the object store
  read-only and asserts the failed kind and that text. One submit, one
  terminal record: Runner never resubmits a failed job.
- **Lost**: if the holding node's heartbeat/lease lapses (60 s silence;
  dispatcher sweep), the job is committed terminal `lost` **exactly
  once** with partial logs kept — never auto-retried or requeued by
  Runner, because the node's work may or may not have happened. Dealer
  maps `lost` to its failed-spawn recovery (infra budget), still exactly
  once. The real scenario kills the node daemon and the agent mid-run and
  asserts `lost` (hence its ~60 s wall clock, and why it lives behind the
  gate, not in `verify`).
- **Setup failures** (`run setup failed: …` — bad model pin, missing
  capability, clone failure, push-denied) are terminal `failed` with the
  named reason, subject to the infrastructure-retry budget above.

### Cancellation

Dealer abort forwards `agent-runner cancel <runId>`. The dispatcher
commits `canceled` under the job fence: a late worker completion loses to
it and fails `stale_fence`, so cancel always wins exactly once. The node
polls its held job and aborts the launch (unit stop → child signal) on
cancel. A cancelled edit may still salvage-publish committed WIP (above),
but the cancellation stands and nothing auto-restarts. Cancel forwarding
is best-effort from Dealer's side: it never fails the attempt locally.

### Retry

Three distinct retries, never confused:

1. **Transport retries** (Dealer): dispatcher unreachable / CLI failure is
   classified transient; Dealer retries the *same deterministic job* on
   its persisted id — identity, cursor, and full job are durable before
   dispatch, so a restart resumes by cursor without resubmitting. A
   `job_not_found` poll on a persisted-but-never-accepted job resubmits
   the identical job once (dispatcher dedupes on the idempotency key).
2. **Runner setup retries** (Dealer policy): a terminal
   `run setup failed:` spends the issue's infrastructure budget with the
   15 s-doubling backoff above; exhausting it routes to human action.
3. **No Runner requeue**: terminal `failed`/`lost` jobs are never
   requeued by the Runner. Recovery is a fresh Dealer attempt (fresh
   session, or adoption of the same job where the state machine allows).

### Adoption

A persisted job id + cursor is adoptable by any later invocation: same
session after a coordinator restart, or a successor session carrying
`runnerJobId`/`runnerCursor` from recovery. Adoption persists the job id
onto the adopting session durably before polling, seeds its log from the
predecessor's appended transcript, and polls strictly after the durable
cursor — the predecessor's chunks are never replayed and its identity is
never rewritten by the successor's prompt. Import after adoption is
fenced by the *job's* attempt segment, not the successor's session id.
(The fake matrix drives the crash/restart/adoption interleavings
deterministically; the real scenario polls a completed job through a
fresh CLI invocation to prove the same cursor contract against the real
dispatcher.)

### Supervisor wakes

Every submitted job stamps `callback.ref = dealer:<jobId>`, echoed back as
the submit envelope's `wakeTarget`. The dispatcher delivers terminal
callbacks to the supervisor wake hook (`RUNNER_WAKE_HOOK`) durably: rows
are enqueued in the same transaction as the terminal record (completed,
failed, lost and canceled alike), recovered on startup, and retried by
the sweep until delivered — a supervisor that was down at terminal time
still gets woken. Dealer's own correctness never depends on the wake: it
polls by cursor, so a missed wake costs latency, not state. Wakes carry
the job id only — never prompts, transcripts, or credentials.
