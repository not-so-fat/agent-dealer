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

## Contract test tiers (NOT-1398)

The wire contract above is pinned by two tiers over the **production**
adapter (`runnerCliJobClient` + `createRemoteSpawn`), never by re-implementing
the mapping in the fixture:

| Tier | File | Real binary? | How it runs |
| --- | --- | --- | --- |
| Fake-dispatcher matrix | `packages/server/src/coordinator/runner-dispatcher.test.ts` ("NOT-1398 contract matrix") | No — a scripted fake `agent-runner` CLI speaking the v1 job/cursor/event contract against a local bare remote | Always in `test:unit` |
| Real-binary contract | `packages/server/src/coordinator/runner-real-contract.test.ts` | Yes — real `agent-runner dispatcher --bind` and `agent-runner node` daemons on an ephemeral loopback port, stub `claude`/`codex` on the node's PATH emitting native stream-json | Opt-in only: `npm run test:runner-contract` (`AGENT_DEALER_RUNNER_REAL_CONTRACT=1`); skips in 0.4s otherwise |

The ticket pinned the box Runner at **0.5.15**; the box binary at
implementation time reports **0.6.1** (`agent-runner --version`) and the real
tier passes against it. CI/operators pin an exact expectation with
`AGENT_DEALER_RUNNER_REAL_VERSION=<x.y.z>` (and an alternate binary with
`AGENT_DEALER_RUNNER_REAL_BIN`): when set, a version mismatch fails the tier
loudly instead of silently testing a different contract. The real tier's
seams are the supported ones the node itself documents: it prepends
`$HOME/.local/bin` to the launch PATH (so a scratch `HOME` with stub
`claude`/`codex` there wins), its workspace credential provider asks `gh` for
a fine-grained PAT (stub `gh` prints one), and its workspace git inherits the
node PATH (a stub `git` rewrites the canonical
`https://github.com/<owner>/<repo>.git` clone URL to the fixture bare
remote). Stub auth env (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`META_API_KEY`) satisfies the node's live capability discovery; the stubs
never call a provider.

The fake matrix is one parameterized scenario asserting Dealer-visible
**outcome kind and reason** (`runner.status`, `runner.reason`, spawn
`exitCode`, `lost`/`cancelled`/`timedOut`, resolved head) for: edit with
commit, edit without commit (succeeded, head still the base pin — nothing
published), a failing test command (terminal `failed`, committed WIP head
still resolved for salvage), cap/reset (unclaimable job queues with its
Runner wait reason recorded on `runner.queued`, then succeeds after a live
capacity refresh advertises the model), nonzero agent exit (wire exit code
in reason/failure, spawn exit normalized to 1), killed node (`lost`), a
fenced reviewer verdict over a detached readonly pin, the conflict-repair
round (resolved markers import clean under
`findUnresolvedConflictMarkers`; unresolved markers are caught), and the
Meta tool profile (`muse_code` + `muse-ember-*` routing by live node
capabilities only). It also catches: a missing checkout (expired base pin →
`workspace_clone_failed`), git add/commit permission failure in an
unwritable checkout, oversized prompts (512 KiB rides the `0600` job file
by path — argv stays a few hundred bytes, so there is no E2BIG surface),
a wrong Deck binding (dispatcher refuses `deck_binding_mismatch` before
queueing), wrapped status records (see Cursor section), and unresolved
conflict markers on an otherwise-successful repair push.

## Job identity, idempotency, adoption, and supervisor wakes

- **Identity** is deterministic: `dealer:<sessionId>`, used as both the wire
  job `id` and the `idempotencyKey`. The full deterministic job is persisted
  on the session (durable-before-dispatch) before the CLI is ever invoked.
- **Idempotent submit**: the dispatcher dedupes on
  `(owner, grantId, idempotencyKey)`. A retry after an ambiguous failure
  (response lost after acceptance) adopts the same job by id instead of
  submitting a fresh one; a resume that finds `job_not_found` resubmits the
  identical persisted job exactly once (the pre-acceptance crash case).
- **Adoption**: a successor session (recovery requeue, cross-session resume)
  polls the predecessor's job from the carried cursor and seeds its log from
  the predecessor's durably appended transcript. Same-job re-entry prefers
  this session's own persisted cursor over the carried one. Adoption never
  rewrites the submitted prompt/job.
- **Supervisor wakes**: the wire job's `callback.ref` is `dealer:<jobId>` and
  the submit reply's `wakeTarget` is what the dispatcher's terminal sweep
  passes to `RUNNER_WAKE_HOOK <wakeTarget> <runId>`. Dealer's watcher is the
  cursor poll (see Polling cadence); the wake hook is the dispatcher's
  out-of-band nudge and is never load-bearing for correctness — a missed
  wake only delays the next poll. `agent-runner retarget` can move the wake
  handle for an in-flight job without changing its identity.

## Runtime, model, deck, and enforced tools

- **Runtime**: wire `clientId` is the launch runtime
  (`claude_code→claude`, `codex_local→codex`, `cursor_local→cursor`,
  `muse_code→muse`); an unmappable runtime fails closed pre-submit. The node
  selects its adapter from `clientId` (anything unrecognized would fall back
  to the node default — Dealer never relies on that).
- **Model/effort**: top-level `model`/`effort` pins, omitted when unset
  (Runner requires non-empty strings when present — see Runtime selection).
  Live eligibility (does this node advertise that client/model, and with
  which provider credential?) is Runner's placement contract (NOT-1400);
  Dealer holds no model inventory.
- **Deck**: wire `deckId` is the attempt's frozen-profile deck, sent as-is;
  missing/blank is `runner_missing_deck` before any dispatcher contact. The
  dispatcher rebuilds the deck binding from the grant registry — a job
  naming a deck the grant does not cover is refused at submit, never queued
  onto a wrong-deck node.
- **Enforced tools** are the node's launch adapter's, derived from the job
  mode/profile, not from anything the prompt asks for. Observed on the real
  tier (Runner 0.6.1): an edit-profile Claude launch runs
  `--permission-mode acceptEdits` with the coding tool set and the attempt's
  Deck MCP tools allowed; a readonly launch runs `--permission-mode dontAsk`
  with `Edit`/`Write`/`NotebookEdit` explicitly disallowed and only
  read-only git commands (`git status/log/diff/show/…`) allowed alongside
  the read tools. Dealer's `permissionPolicy` rides losslessly in
  `dealerJob` for audit; the node does not take its tool enforcement from
  `dealerJob`. The Meta profile is the same contract with the Meta provider:
  an Ember-pinned job is claimable only on a node advertising Meta
  availability for the Claude runtime, and the model pin reaches the launch
  argv.

## Pinned edit and detached readonly checkouts; credential boundaries

- **Edit** jobs authorize the temp **branch**
  `runner/<issue>/<attempt>` as `workspace.ref` and pin `workspace.sha` to
  the exact base SHA. The node clones that branch, verifies HEAD against the
  pin (drift is a terminal `workspace_ref_drift`), and its fenced push may
  write exactly `refs/heads/runner/<issue>/<attempt>` — the per-grant
  repository credential is scoped to that repository, ref, and SHA, and the
  node's credential provider refuses edit jobs whose ref is not a
  `runner/<issue>/<session>` branch.
- **Readonly** (reviewer) jobs authorize the exact detached base SHA:
  `workspace.ref` is the SHA itself, there is no authorized branch, and the
  node's push is denied by construction (`workspace_push_denied`). The
  reviewer head Dealer records is that reviewed pin.
- **Credentials** never enter the job prompt or the wire job beyond the
  opaque dispatcher grant reference (presented by the CLI child, never
  logged by Dealer). On the node, the repository token is obtained per
  checkout from the node's own `gh` login (fine-grained PAT), handed to git
  only through `GIT_ASKPASS` + a token env var, never written to a file, and
  scrubbed from any failure tail. Dealer forwards only `PATH` plus
  `AGENT_RUNNER_*`/`RUNNER_DISPATCHER_*`/`RUNNER_NODE_*` to the CLI child —
  ambient coordinator secrets (cloud keys, `META_API_KEY`, tokens) never
  reach the dispatcher CLI, so a job cannot smuggle provider credentials to
  a node that does not advertise them.

## Cursor and native events

- Events are sequenced per job; Dealer polls with the `v1.<base64url
  {jobId, afterSeq}>` cursor and advances its persisted cursor only after the
  chunk is appended to the session log, so a restart resumes strictly after
  durable evidence with no replay and no gap.
- The node adapter parses each runtime's **native** stream (Claude/Codex
  `--output-format stream-json` records) into normalized sequenced log
  events; Dealer appends those records verbatim to the transcript. A
  reviewer verdict therefore survives as the fenced JSON block inside the
  assistant text — verdict parsing stays coordinator-side, never in the
  transport.
- Status replies may arrive **wrapped** (snapshot nested under a
  `record`/`snapshot` key, or under `status` beside events/cursor, as
  resume-style replies do; the Runner typed client unwraps `p.status ?? p`).
  `viewFromWire` decodes the same wrappers (outer events/cursor win) instead
  of misreporting a healthy terminal as an unknown status. An actually
  unrecognized status string remains the named `runner_unknown_status`
  terminal error.
- Terminal/artifact events carry status/reason/exitCode (and `artifactRef`)
  only — never a head SHA. Heads are reconstructed by Dealer from the
  submitted job + the remote temp ref (see Temp-ref return contract).

## Terminal failures: outcome kind and reason

| Wire terminal | Dealer outcome | Reason/head behavior |
| --- | --- | --- |
| `completed`, exit 0 | `succeeded` | Head resolved from the fenced temp ref; a head equal to the base pin means no work was published (edit-without-commit) and the import fence sees base, not new work |
| `failed` (incl. nonzero agent exit, test-command failure, workspace setup/clone/permission failures) | `failed`, spawn exit 1 | `reason` + structured `failure{exitCode, stderrTail, stdoutTail}` (credential-scrubbed, capped) surface; an edit head pushed before the failure is still resolved for salvage (original reason leads) |
| `lost` (node heartbeat/lease expiry — killed node, crashed node, vanished node) | `lost` | Bounded: one submit, terminal result, no resubmit loop; the infra-retry budget decides the successor |
| `canceled` (Dealer abort forwards `cancel`) | `cancelled` | Published WIP head salvaged as above; no automatic restart |
| silence past the attempt window while queued/running | `timed_out` (idle) | Queue time is free; fresh log chunks renew the idle window; expiry cancels the job once |
| `run setup failed:` terminal | infra failure | Spends the infrastructure retry budget with backoff (see Runner setup failures) |

Classification rule of thumb: **cap** is a *queue* reason (`queued` +
`queuedReason`, e.g. `awaiting-capacity` or an account-cap reset time) —
never a terminal failure, and it becomes runnable when live capacity
refreshes; **crash** is a terminal `failed` with the adapter's exit tail;
**lost** is the dispatcher's lease verdict on a node that stopped
heartbeating. Dealer never promotes one into another: a capped job is not
failed for being capped, and a lost job is not silently resubmitted under a
fresh identity.

## Verdicts

A reviewer attempt's verdict is its fenced structured block in the
transcript (parsed by the reviewer effect, not the transport). The
transport guarantees only the custody chain: detached readonly pin in,
transcript out, nothing published. The coordinator re-verifies the PR is
still at the reviewed SHA before acting on a verdict — a verdict for a
superseded head is discarded, and bootstrap failures (wrong/missing deck
binding, failed playbook reads) are reported as infrastructure retries, not
review outcomes.

## Cancellation and retry

- **Cancel** is forwarded best-effort (`agent-runner cancel <runId>`) on
  abort and on idle-silence expiry — exactly once per cause; the persisted
  state records `cancelled` and any fenced-published WIP is salvaged without
  restarting the issue.
- **Retry** is bounded and identity-stable: transient transport failures
  retry the *same* deterministic job (adopt-by-id first); the one
  `job_not_found` resubmit is bounded to a single attempt; terminal results
  are never resubmitted. Successor attempts after terminal failure are new
  sessions with new job ids, routed by the coordinator's existing
  salvage/retry handling (a salvaged head becomes the successor's base).
