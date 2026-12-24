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

## Contract fixture and reusable Runner CI entry (NOT-1398)

The wire contract above is exercised end-to-end by one parameterized
integration scenario in
`packages/server/src/coordinator/runner-dispatcher.test.ts`
("NOT-1398: parameterized real-node contract"). The fake dispatcher speaks
the real v1 protocol (job required fields, `v1.<base64url>` cursors,
sequenced status/log/artifact/terminal events carrying only
`status`/`reason`/`exitCode`), and its node launches **stub
`claude`/`codex`/`muse` binaries from PATH** emitting native stream-json
inside the prepared checkout — the same seam a real node uses to launch
the installed runtime. Each scenario row asserts the **Dealer outcome
kind and reason**, classified in the order the developer effect uses:
cancelled → lost → usage-capped → session-failed → succeeded; a succeeded
edit whose head still equals the base is `no_pr` ("completed without a
commit"), while a succeeded reviewer's pinned head *is* the base by
contract and is a clean handoff.

| Scenario (stub script) | Dealer outcome asserted |
| --- | --- |
| edit with commit (`stub-commit`) | `clean_handoff`; fenced temp-ref head advanced past base |
| edit without commit (`stub-nocommit`) | `no_pr` — agent succeeded, no progress |
| test command (`stub-testcmd`, reviewer) | `clean_handoff`; transcript evidence + fenced `approved` verdict parsed |
| usage cap + reset (`stub-cap`) | `usage_capped` with provider reset parsed from the native `rate_limit_event` |
| nonzero exit (`stub-nonzero`, codex) | `session_failed`, handler exit in reason/transcript |
| killed node (`lost`) | `session_failed` — "Runner job lost on node node-fixture-1" |
| fenced reviewer verdict (`stub-verdict`) | verdict `changes_requested` with blocking finding; readonly publishes no temp ref |
| conflict repair (`stub-commit-conflict` → `stub-repair`) | import gate's marker scan catches the committed markers; the repair round pinned at the marked head scans clean |
| Meta tool profile (`stub-meta-commit`, `muse_code` + `muse-ember-1.1`) | wire `clientId=muse`, model pin, `job.edit` scope, enforced `permissionPolicy`, never portable |
| missing checkout (`stub-missing`) | `session_failed` — node clone of the vanished authorized branch fails |
| git add/commit permissions (`stub-nogitperm`) | `session_failed` — the agent's own commit fails without an identity |
| E2BIG (`stub-e2big`) | `session_failed` — runtime spawn exceeds argv/env limits |
| wrong Deck binding | terminal `deck_mismatch` at submit; the job never reaches a node |
| readonly cannot publish (`stub-readonly-write`) | succeeded review, head stays the pinned tip, no temp ref created |

Reusable CI entry for the **real** binary pinned to box Runner **0.5.15**
(override with `AGENT_DEALER_RUNNER_PIN_VERSION` /
`AGENT_DEALER_RUNNER_REAL_BIN`):

```bash
npm run test:runner-contract                    # probe; exit 0 when unavailable
node scripts/runner-contract-probe.mjs --require # exit 2 when unavailable
```

The probe (`scripts/runner-contract-probe.mjs`) gates on the pinned
version, boots the real dispatcher daemon on an ephemeral loopback port
with a throwaway `--db`, issues a real leader grant, runs a fixture
submit (asserting queued snapshot + v1 cursor + wake target), and runs
the real node (`node run-one --fixture`) with stub runtime CLIs first on
PATH. A missing or unpinned binary reports `unavailable` explicitly
(exit 0, or 2 under `--require`) — never a silent pass.

### Job identity and idempotency

The job id is deterministic per attempt (`dealer:<sessionId>`), used as
both `id` and `idempotencyKey`. Identity, cursor, and the full
deterministic job are persisted on the worker session **before** dispatch,
so a coordinator restart resumes by cursor without resubmitting or
replaying chunks, a successor session adopts the job by id, and a
pre-acceptance restart resubmits the identical job once on
`job_not_found` (the dispatcher dedupes on the idempotency key) — see
Unavailable-dispatcher behavior above. Lost or ambiguous submit responses
adopt the same id by query rather than minting a fresh identity.

### Runtime, model, deck, and enforced tools

The node selects its launch adapter from `job.clientId`
(`claude_code→claude`, `codex_local→codex`, `cursor_local→cursor`,
`muse_code→muse`; an unmappable runtime fails closed pre-submit — see
Runtime selection). `job.model` and top-level `job.effort` are the pins
when set, omitted when unset (Runner rejects present-but-null). The wire
`deckId` is the attempt's frozen-profile deck, required at submit
(`runner_missing_deck`); an authenticated grant bound to a different deck
rejects the job with `deck_mismatch` before any node sees it. The
enforced tool profile is not advisory text: it rides as the wire `mode`
(`edit`/`readonly`), `requiredScopes` (`job.edit`/`job.readonly`), the
workspace credential scope (below), and `dealerJob.permissionPolicy`
carried losslessly for audit. A `muse_code` (Meta/Ember) attempt is
deck-bound and never portable: `resolveRunnerPlacement` rejects
portable muse input as unsafe, and Ember jobs route only to nodes whose
live advertised capabilities include the model (see Placement).

### Pinned edit and detached readonly checkouts

`workspace.ref` is the exact credential/publish scope and
`workspace.sha` pins the checkout. Edit jobs authorize the temp
**branch** (`runner/<issue>/<attempt>`) at the exact base SHA (exported
pre-submit by the coordinator); the node clones that branch, verifies
the checkout head equals the pin (`workspace_ref_drift` otherwise), and
the agent commits inside it. Readonly reviewer jobs authorize the exact
**detached base SHA** — there is no branch the fenced push could publish
to (`workspace_push_denied`), so a readonly agent that commits locally
still publishes nothing. A missing authorized branch fails the node's
clone before any agent runs (missing-checkout row above).

### Credential boundaries

Three distinct credentials, never conflated: the **owner grant**
(`AGENT_RUNNER_GRANT_REFERENCE`, presented by the CLI, never logged and
never recorded on the job) authenticates Dealer to the dispatcher; the
**wire grantId/owner** stamp ownership isolation on the job; and the
**node's fenced push credential** scopes the node's publish to exactly
`workspace.ref` for that job's repo. The CLI child receives only `PATH`
plus `AGENT_RUNNER_*`/`RUNNER_DISPATCHER_*`/`RUNNER_NODE_*` variables —
ambient coordinator secrets are never forwarded (fixture-asserted), and
the job file carrying the prompt is a `0600` temp file passed by argv
path, never a shell string.

### Fenced temp refs and WIP salvage

On completion the node fenced-pushes HEAD to exactly
`refs/heads/runner/<issue>/<attempt>`; the agent pushes nothing and the
wire terminal carries no SHA, so Dealer resolves the head from the
remote temp ref. The coordinator alone imports/verifies that ref
(fence, exact head, descendant-of-base, **unresolved-conflict-marker
scan**) before the real branch moves. Unsuccessful edit terminals
(failed/timed-out/cancelled) salvage a head the node already published
through the same verified import — the original failure reason leads
with a salvage note, a timed-out attempt retries continuing from that
commit, and a cancelled job keeps its cancellation with no automatic
restart; a head still equal to the base pin is the coordinator's own
pre-submit export and resolves to no work. A conflict-repair round is
pinned to the coordinator's marked merge commit and imports only once
its resolution is marker-free (fixture row above).

### Cursor and native events

Events are sequenced; Dealer polls `status --cursor <v1 cursor>` and
advances its persisted cursor only after appending that poll's chunks,
so restarts resume strictly after durable evidence with no replay. The
node normalizes native runtime records into wrapped Runner records
on the transcript — `{kind: "log"|"message"|"result"|"error", runtime,
text}` — where message/result records carry the assistant's text and
raw/native records stay in `log.text`. Dealer's consumers decode the
wrap, not the native dialect: `sessionAnswer` unwraps message/result
text (a trailing result record wins, which is why a real `result` record
repeats the final assistant text), the usage-cap classifier unwraps
native `rate_limit_event` records from `log.text`, and the reviewer
verdict parser reads the fenced report out of the unwrapped answer. The
fixture's stub scenarios assert this decoding explicitly (wrapped-record
rows above) rather than feeding pre-decoded prose.

### Terminal failures, verdicts, and cap/crash/lost classification

Terminal wire events carry only `status`/`reason`/`exitCode` (plus a
`failure` tail on some failures) — never a head SHA. Dealer classifies,
in order: **cancelled** (abort forwarded; salvage note, no restart),
**lost** ("Runner job lost on node `<id>`" — lease expiry is an infra
failure, never agent evidence), **usage-capped** (native cap records →
`usage_capped` outcome with the provider reset; the attempt defers to
the reset instead of spending infra retries), **session_failed** (any
other terminal failure, reason redacted and bounded), and only then the
success outcomes. An unrecognized status string is a terminal
`runner_unknown_status` error, never a queue wait. A reviewer verdict is
the fenced `ReviewerResult` JSON in the unwrapped final answer;
normalization remaps bare escalations and blocking-finding approvals
(see `reviewer-result.ts`), and an infrastructure-shaped report without
findings is never publishable.

### Cancellation, retry, adoption, and supervisor wakes

Cancellation is the attempt's `AbortSignal` forwarded as
`agent-runner cancel <runId>` (best-effort by contract); the cancelled
state persists and any already-published WIP head is salvaged without
restarting the aborted issue. Retry is Dealer policy on the **same**
deterministic job: transient transport failures retry submit/poll
against the persisted id, queue time is free (no Dealer timeout while
`queued`, fresh log chunks renew the idle window, silence cancels
once), setup failures spend the infra budget with persisted backoff,
and terminal outcomes (`lost`, failed, capped) are classified above
rather than resubmitted in a loop. Adoption: a successor session carries
the predecessor's job id + cursor (recovery requeue), seeds its log from
the predecessor's durably appended transcript, and polls on without
refetching or resubmitting; the temp-ref import fences on the
**submitting** attempt segment of the job id, not the successor's.
Supervisor wakes: the submitted job's `callback.ref`
(`dealer:<jobId>`) is returned to the submitter as the wake target, and
the dispatcher's wake hook is how a supervisor learns a job reached a
terminal state — Dealer's coordinator remains poll-by-cursor
authoritative underneath it (a wake is a hint to poll, never evidence).
