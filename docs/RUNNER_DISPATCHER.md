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
| `AGENT_DEALER_RUNNER_REMOTE_URL` | no | Remote URL the coordinator resolves the pushed temp-ref head from (`git ls-remote`). Defaults to `https://github.com/<owner>/<repo>.git` for the job's canonical repo; set only for fixtures/non-GitHub remotes (operator configuration, never job data). |

Missing owner/grant configuration **fails closed before any submission**
with a coded `runner_auth_not_configured` error naming the missing variable
(values are never echoed). The CLI child receives only `PATH` plus
`AGENT_RUNNER_*` / `RUNNER_DISPATCHER_*` / `RUNNER_NODE_*` variables —
ambient coordinator secrets are never forwarded.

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
  `agent`, `shell`, `read`, `write`);
- the runtime runs as a node CLI attempt (`muse_code` is deck-bound and is
  not portable).

`host:mac` jobs carry `constraints.labels.host=mac` and the remote opt-in
flag the dispatcher requires for tailnet Mac nodes; `host:vps` is the
explicit label otherwise.

## Unavailable-dispatcher behavior

There is **no local spawn fallback**. With the dispatcher unreachable
(binary missing, endpoint down, CLI transport failure), submit/poll surface
as transient errors and the existing attempt state machine keeps retrying
the *same* deterministic job id — identity and cursor are persisted before
dispatch, so a restart resumes by cursor without resubmitting or replaying
chunks. The wait ends only on abort (which forwards a best-effort `cancel`),
a terminal dispatcher state, or Dealer's existing attempt policy.
Recognized service errors (owner unauthorized, invalid job, job not found)
are terminal and surface by code only — prompts and credentials are never
included in error messages.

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
worker.

## Verification jobs

Verification aliases the same client, so its Dealer fields ride the wire
losslessly: `dealerJob` carries role/runtime/model/effort, the
permission policy, `expectedSha`, the exact `commands`, and the weighted
job carries `weight`. The node executes the commands in the pinned
disposable checkout and reports one
`DEALER_VERIFICATION_RESULT {"command":…,"outcome":"passed"|"failed"|"unknown"}`
log line per command, plus artifact events. At terminal the adapter
refetches the full event stream (`status --cursor` from seq 0) and
reconstructs the `VerificationJobV1` result — per-command outcomes
(missing markers become `unknown`, never a fabricated pass), artifacts,
pinned head, and an exit code that is 0 only when the job succeeded and
every command passed — so the existing receipt gate
(`evaluateVerificationReceipt`) judges it unchanged.

## Known follow-up

Live capacity admission (`coordinator/admission.ts`) still probes Deck's
`/api/runner/capacity`, which has the same missing-route problem; attempts
can be admission-blocked until that probe reads `agent-runner capacity`
directly. That change is intentionally outside this transport slice.
