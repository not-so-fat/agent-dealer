# Dealer API reference: guidance and human-action resolution (NOT-575)

See [ARCHITECTURE.md](../ARCHITECTURE.md) for current boundaries and interfaces, and [CONTEXT.md](../CONTEXT.md) for what each issue status and human-action type means and who acts first ([issue statuses](../CONTEXT.md#issue-statuses), [human-action types](../CONTEXT.md#human-action-types), [hold](../CONTEXT.md#hold), [parked](../CONTEXT.md#parked), [closed unmerged](../CONTEXT.md#closed-unmerged), [queued](../CONTEXT.md#queued)). This file documents choices and effects; it does not redefine those terms.

The two operator-facing writes the dashboard, the CLI, and coding agents use
to steer a running issue. Payload shapes are validated at runtime: a wrong
type answers `400`, never `500`.

Base URL is the local Dealer API (default `http://127.0.0.1:2222`).

## POST /api/issues/:id/guidance — append guidance for the next worker

```json
{ "markdown": "Prefer the existing retry helper over a new one." }
```

| Field      | Required | Shape                                    |
|------------|----------|------------------------------------------|
| `markdown` | yes      | Non-blank string; blank answers `400`    |

Appends a `guidance.added` timeline event carrying `{ "markdown": ... }`.
Unknown issue id answers `404`.

Semantics: guidance reaches the next worker session's prompt (developer or
reviewer), not a running one — every round is a fresh process, so text posted
while a session is already dispatched waits for the session after it. Send
guidance as often as needed; each event is shown exactly once.

CLI equivalent: `agent-dealer issue guide <issueId> --message "..."`.

## POST /api/human-actions/:id/resolve — resolve an open action

```json
{ "resolvedBy": "op", "choice": "verified", "note": "SSO login OK — dashboard shown." }
```

| Field        | Required | Shape                                                                 |
|--------------|----------|-----------------------------------------------------------------------|
| `resolvedBy` | yes      | Non-blank string naming the actor; recorded on the action and events |
| `choice`     | yes      | Non-blank string; must be valid for the action type (table below)    |
| `note`       | varies   | String up to 4000 chars; see per-type rules below                    |

Validation: missing/blank `resolvedBy` or `choice` answers `400`; a present
but non-string `note` answers `400`; a `note` over 4000 chars answers `400`.
Unknown action id answers `404`; an already-resolved action answers `409`;
an invalid `choice` for the action type answers `400` naming the action type.

Success answers `{ "issueStatus", "nextWorkItemId", "instanceCompleted",
"restarted" }`, except the two control-plane parks below.

CLI equivalent: `agent-dealer action resolve <actionId> --choice <choice>
--by <name> [--note "..."]`.

### Discovering the valid choices: responseOptionsJson

Never guess a `choice` string. Every open action stores its own
`responseOptionsJson` — `[{ "choice", "label" }, ...]` — and `agent-dealer
action list` surfaces it decoded as `choices`. That stored list is the source
of truth for the action in front of you; the table below documents what each
action type can carry so resolvers know what to expect before they fetch.

(Legacy rows may store `responseOptionsJson: null`; the server still
validates against the same per-type lists, so an unknown option is a `400`
with the action type named, never a silent mis-resolve.)

### Valid choices per action type

What each action type means and who acts first is defined in [CONTEXT.md](../CONTEXT.md#human-action-types); the table below stays the source for valid choices, note rules, and effects only.

| Action type | Valid `choice` values | `note` | Outcome |
|-------------|----------------------|--------|---------|
| `final_review` | `merge`, `repair`, `close` (`complete` accepted as a legacy synonym for `merge`) | dropped (not stored, not threaded) | `merge` undrafts and merges the PR, then `done`; `repair` queues a developer round; `close` finishes `closed` |
| `attempts_exhausted` | `retry`, `close` | dropped | `retry` grants a full fresh review budget — the configured allowance (the issue's original `maxReviewRounds`, kept stable in `reviewAllowance`) added to the cumulative limit, starting the next round (e.g. allowance 3: 3/3 → round 4 of 6; exhausting 6 retries to round 7 of 9) — and queues a developer round; `close` finishes `closed` without extending the allowance. Ordinary infra retries (`policy_escalation`/`deck_interaction_required` resume) never extend it either |
| `policy_escalation` (default) | `resume`, `close` | dropped | `resume` queues a fresh attempt without spending a review round; `close` finishes `closed` |
| `policy_escalation` (merge failure, evidence `mergeFailure: true`) | `retry_merge`, `repair`, `close` | dropped | `retry_merge` parks for undraft+merge on the current head; `repair` queues a developer round (except on pure stale-base holds — the two rows below); `close` finishes `closed` |
| `policy_escalation` (merge failure, pure stale base, budget available: reason carries `(stale base)` or evidence `staleBase: true`, no `conflictingFiles`) | `sync_base`, `retry_merge`, `close` | dropped | `sync_base` runs the coordinator post-approval base sync (merges current `origin/<baseBranch>` into the PR branch under the 1-of-1 budget), then re-review/merge at the synced head (async resolver only; the sync entry point answers `409`); legacy `repair` on such a hold routes to the same sync instead of a developer round; a failed or skipped sync re-escalates as a stale-base hold with these same narrowed options |
| `policy_escalation` (merge failure, pure stale base, budget spent — including legacy holds stored before the `staleBase` evidence flag existed, whose reason carries `already used 1 of 1 post-approval base sync(s)` with only `mergeFailure: true` evidence) | `retry_merge`, `close` | dropped | No `repair` and no `sync_base` are offered or accepted (`400` if sent): merge the latest base manually, then `retry_merge`; `close` finishes `closed`. Finalize raises this hold only when the latest base conflicts with the PR or 3 post-approval updates are already spent: past the one update, a stale base that merges cleanly is re-synced and re-reviewed automatically. For `github.com/not-so-fat/agent-box` a clean merge that moves the head also runs the pinned-base `core/golden-sync.sh` (NOT-1717, consuming the NOT-1716 contract) so declared golden traces a disjoint advance left stale are regenerated before the push — one verified head per distinct base tip, checks pinned to that pushed SHA, and no human hold; a same-tip re-run never re-invokes the helper, mixed conflicts and helper/verification failures push nothing and hold with the conflicting files, and every other repo keeps the ordinary clean sync |
| `policy_escalation` (diverged push, evidence `pushDivergence`) | `push_with_lease`, `resume`, `close` | dropped | `push_with_lease` publishes the finished commits under the stored lease pin (async resolver only); `resume`/`close` as default |
| `policy_escalation` (operator round spec/secret exception, evidence `operatorRound.exception`) | `close` | dropped | `close` closes the frozen issue unchanged and proposes the corrected replacement as a linked draft issue (`operatorParentId` on the replacement); never resumed into more work |
| `policy_escalation` (Linear post-merge notice) | `acknowledge`, `recheck` (legacy `close`/`dismiss` still accepted) | dropped | `acknowledge` closes the notice; `recheck` closes it and re-runs the post-merge verification |
| `product_scope_decision` | `resume` | optional, threaded verbatim into the very next developer round's prompt | `resume` unblocks the paused workflow without spending a round |
| `deck_interaction_required` | `resume`, `close` | dropped | `resume` retries with a freshly minted authority; `close` finishes `closed` |
| `reflection_interaction_required` | `retry`, `dismiss` | dropped | Control-plane park on an already-`done` issue: `retry` re-attempts the reflection read/propose, `dismiss` drops it. Never reopens the issue or enqueues worker rounds |
| `outbound_delivery_interaction_required` | `retry_send`, `reject` | dropped | Run-scoped (no issue/workflow): `retry_send` retries the approved draft's delivery, `reject` drops it. Answers `{ "runStatus", "delivered" }` instead of the issue shape |
| `muse_capability` | `acknowledge` | dropped | Records a per-version capability override for a `missing` verdict (lifts the admission block); dismisses an `unverified` one. No workflow change. A `model-access` verdict (NOT-1191, requested model unavailable/inaccessible) keeps the last confirmed build and is recovered by fixing that Muse profile's model selection/access, then `POST /api/agents/:id/recheck-capacity` for that profile (Agents page → Re-check capacity), which forces a fresh probe with that profile's model — no restart |
| `operator_verification` | `verified`, `waive`, `repair` | **required**, non-blank: the pasted result (`verified`), the waiver reason (`waive`), or what the next round must fix (`repair`) | `verified`/`waive` record the head-pinned result and park for undraft+merge; `repair` queues a developer round with the note threaded to its prompt |
| `blocked_by_closed_blocker` | `rerun_blocker`, `drop_blocks_relation` | dropped | Raised by admission on a queued dependent whose Dealer-linked blocker ended `closed` without merging (evidence names each blocker and its Dealer status). Either choice only records the recovery taken outside Dealer — re-run the blocker so a fresh pass can merge, or drop the `blocks` relation in Linear — and never starts the dependent; the next admission pass re-reads the world. Exactly one open action per dependent while the blocker stays dead |

Notes on the table:

- `note` is validated for every action type (string, at most 4000 chars) but
  only `product_scope_decision` and `operator_verification` keep it; every
  other type drops it at parse time. Only `operator_verification` requires
  it — resolving without one answers `400`.
- `final_review:merge`, `policy_escalation:retry_merge`, and
  `operator_verification:verified`/`waive` all park for the same
  undraft+merge finalize, which re-checks its gates (including the operator
  gate) against the then-current head before merging — new commits re-block.
- Draft PRs are promoted by the coordinator, never by asking a human to
  click ready (NOT-1403): a PR opened as a draft is marked ready at publish
  time (and, as a backstop, before review), the checks poll discards the
  stale skipped-on-draft snapshot and waits for the ready-head run on the
  exact final head SHA, and only that completed result is recorded as
  `checks_evidence` for the reviewer/`[ci]` judgement and the merge gate.
  A run that the workflow's concurrency group cancelled at that head does
  not count as red CI: when a duplicate run of the same workflow at the
  same head succeeded, that run counts for the workflow; when only
  cancelled runs exist at the head, the ready-head wait keeps waiting for
  a fresh run inside its window and otherwise reports the run as
  cancelled (`ci_unavailable`), never as a failed check — while a
  genuinely failed run still holds as `ci_failed` and a cancellation
  caused by the head moving still routes to re-review as `head_moved`.
  Required checks skipped on a draft therefore never raise an
  `operator_verification` action and never pass a gate; if ready alone
  starts no run, the wait defers under the normal CI-wait ceiling instead
  of handing skipped evidence to review. That deferral also covers the
  pre-review backstop: when a draft promoted before final review still
  shows no completed ready-head result (persistent skipped snapshot,
  poll timeout/abort/read failure, or a failed `gh pr ready`), the
  reviewer item defers as `checks_pending` and re-polls on retry rather
  than spawning a review on stale or absent evidence — only a completed
  success/failure poll for the pinned head lets final review start.
  Terminal evidence with no `headSha` pin (a legacy artifact) counts as
  absent for this gate: it never proves checks ran on the reviewed head,
  is never presented to final review as this head's CI status (only an
  exact `headSha` match to the reviewed head is ever rendered), and on an
  already-ready PR the pre-review backstop re-polls the ready head and
  persists fresh pinned evidence before review proceeds — deferring as
  `checks_pending` without spawning if that poll never completes. The same
  re-poll applies when the pinned evidence is non-terminal (`skipped`/`none`
  for the reviewed head): a head pin alone never substitutes for a completed
  success/failure run.
- `push_with_lease` runs `git` before anything resolves, so it only
  completes through the async resolver; the sync entry point answers `409`
  telling the caller to use it.
- `sync_base` (pure stale-base merge-failure holds, NOT-1167) likewise runs
  git — the coordinator post-approval base sync — through the async resolver
  only; the sync entry point answers `409`. (NOT-1384: a textual conflict now
  aborts the merge instead of committing it — NOT-1889 replaced the marked
  commit: `git add -A` + `git commit --no-edit` had put unresolved markers
  into a temporary two-parent commit on the local branch. The sync now drops
  the conflicted merge with the branch ref untouched and queues the one
  conflict-repair round unpinned on the untouched tip with the conflicting
  file list; the worker merges the base itself, resolves the conflicts in its
  own worktree, and commits. A head still carrying markers is rejected
  before publishing (Runner import and the developer push both run
  `git diff --check` plus a changed-file scan), so only a marker-free
  resolution — with the base as its ancestor — can publish.) (NOT-1323: at merge finalize the
  same sync now runs automatically when the base moved after approval —
  including after an operator round, whose clean synced head merges without a
  re-review round and whose conflicting sync queues a conflict-repair round;
  a restart after that sync's durable push/audit but before its synced-head
  approval record resumes the carry-over merge from the exact audit instead
  of holding — so a stale-base hold is raised only when that automatic sync
  cannot proceed (budget spent, sync refused) or its repair round already
  ran; the manual `sync_base` choice remains for resolving such a hold.) (NOT-1717: for agent-box, clean syncs that move the head run the pinned-base `core/golden-sync.sh` before the push so declared traces stale from disjoint advances regenerate; verification failure or a mixed conflict pushes nothing and holds with the files, and a re-run on a tip the branch already contains never re-invokes the helper.) The
  sync runs before the action
  resolves (the `push_with_lease` ordering): only an outcome that superseded
  the hold (re-review/repair queued, merged, or a replacement stale-base
  escalation) resolves the original action, so an interrupted or failed sync
  leaves the request open and retryable. On such a hold `repair` never
  queues a code-only developer round: with budget remaining it routes to the
  same base sync, and once the 1-of-1 budget is spent it answers `400`. A
  `sync_base` attempt that cannot run (occupied or dirty sync checkout, no
  approval on file) re-opens the hold as stale-base (evidence `staleBase:
  true`, reason carrying `(stale base)`) with the narrowed options above — or,
  when no sync could start at all, leaves the original action open with the
  failure recorded on it — so the operator retries the sync or the merge —
  not a repair round.
- A `close` on an issue whose PR is merged on GitHub lands as `done` (the
  code is on the base branch), not `closed` — see [issue statuses](../CONTEXT.md#issue-statuses) and [closed unmerged](../CONTEXT.md#closed-unmerged) in CONTEXT.md.

## POST /api/landings — hand a PR to the one merge lane (NOT-1739)

```json
{ "repo": "github.com/not-so-fat/agent-box", "prNumber": 761, "expectedHeadSha": "<sha>", "requestedBy": "op" }
```

| Field             | Required | Shape                                                        |
|-------------------|----------|--------------------------------------------------------------|
| `repo`            | yes      | GitHub ref (`owner/repo`, `github.com/owner/repo`, URL) or a resolvable local checkout path; unresolvable answers `422` |
| `prNumber`        | yes      | Positive integer                                             |
| `expectedHeadSha` | yes      | Non-blank string — the live PR head the caller vouches for   |
| `requestedBy`     | no       | String naming the actor (default `operator` over HTTP, `cli` via the CLI) |

The caller vouches for `expectedHeadSha` with the standing of an operator
approval. Success answers `{ "issueId", "created" }` — `201` with
`created: true` for a new landing issue, `200` with `created: false` when
the PR already belongs to a live Dealer issue. A landing runs **no**
developer round and **no** reviewer round: the PR enters the same
per-repository finalize queue as Dealer's own issues (one lane per
repository — a landing registered behind another finalize on the same repo
does no base work until that finalize has merged or held; different
repositories proceed in parallel), syncs the base when stale, waits for
required checks on the synced head, and merges pinned to that head.

Refusals create no issue and push nothing: a closed or merged PR answers
`409`; a live head different from `expectedHeadSha` answers `409` naming
both SHAs; an unresolvable repository answers `422`. A conflicting sync on
a landing holds on `needs_human` (a [hold](../CONTEXT.md#hold) in CONTEXT.md) naming the conflicting files and pushes
nothing (no repair round is queued for a landing); failed checks on a
synced landing head likewise hold instead of queueing a repair round.

**Fork PRs.** Dealer resolves the PR's head repository (`headRepository` /
`isCrossRepository`) before accepting a landing. For a cross-repository
PR the head branch lives in the fork, so the landing records the fork's
URL (`headRemoteUrl` on the `landing.requested` event) and the lane
fetches and pushes the synced branch through that fork — never through
the base repository's `origin`, where a same-named branch may be
unrelated. A fork PR whose head repository cannot be resolved answers
`409` with no issue created and nothing pushed.

**Keep the turn / `AUTO_MERGE_LANE_RESYNC_LIMIT`.** Inside one lane turn —
for an operator-approved head and for a landing request alike — when the
base advances again after a clean sync (during the post-sync check wait),
Dealer syncs again and waits for checks in the same turn: no human hold
and no review is added for a conflict-free sync, and the approval carries
onto each newly synced head. The turn is bounded by
`AUTO_MERGE_LANE_RESYNC_LIMIT`: a positive integer counting the automatic
base syncs one turn may push (the initial clean sync plus every re-sync),
default `3`; unset or invalid values fall back to `3`. Past the bound the
issue holds on `needs_human`, pushes nothing more, and the reason lists
every base commit that landed during the turn by SHA.

**Existing issues.** A land request for a PR owned by a live Dealer issue
creates no second issue and answers that issue id with `created: false`.
When that issue is parked on a stale-base merge-failure hold and the live
head equals `expectedHeadSha`, the hold resolves and the issue re-enters
the lane (the effect of `retry_merge`). When the live head differs the
answer is `409` and nothing changes.

CLI equivalent: `agent-dealer land --repo <repo> --pr <n> --head <sha>
[--by NAME]` — prints the issue id and exits `0` on acceptance; exits
non-zero with the server's reason on refusal.

## Workflow-event feed (NOT-1308) — `GET /api/issues/:id/workflow-feed`

Authenticated (NOT-1307: remote callers need the Bearer token; loopback is
exempt) replayable subscription over `workflow_events`. `?afterCursor=` is
the monotonic rowid cursor from a previous page (omit or `0` replays all
retained transitions); a reconnect yields only later transitions. Each event
carries `{ cursor, id, issueId, phase, type, stage, reason, actorType, round,
ts, queuedAtRunner }` where `phase` is one of `queued_at_runner`, `running`,
`stalled` (snapshot-only), `needs_human`, `return`, or `merged`, and `reason`
is a sanitized allowlisted string — never raw payloads, logs, or credentials.
A leased Runner attempt that waits for capacity transitions
`queued_at_runner` (`runner.queued`) → `running` (`runner.started`) even
though its session row is already `running` in production (worker-loop
starts the session before the remote spawn).
When retention has pruned past the cursor, the page is
`{ kind: "resync", events: [], snapshot, nextCursor }`: rebuild from the
snapshot (`issueId`, `status`, `phase`, `reason`, timestamps,
`queuedAtRunner`, `cursor`) and continue from `nextCursor`. `?limit=` bounds
the page (default 100, max 500); a malformed cursor is a 400.

## Operator round (NOT-961) — `GET /api/issues` and `GET /api/issues/:id`

When the last allowed review still ends without approval (an exhausted
`changes_requested`, or a bare escalation with no product-scope question),
Dealer runs the issue's one automatic operator round instead of parking on
`attempts_exhausted`: one fresh developer session on the same branch and PR
head classifies every last-review finding, fixes only reproducible blocking
defects, validates locally, and the validated head goes through the existing
auto-merge policy. Non-blockers are filed once as linked follow-up issues.
Only once the round is spent does the limit park on `attempts_exhausted`.

- `GET /api/issues` (both the legacy array and the paginated `{ issues }`
  shape): every row carries `operatorParentId` — the Dealer issue id of the
  parent whose operator round filed it, or `null`.
- `GET /api/issues/:id`: `issue.operatorRound` is `null` when no round ran,
  otherwise:

```json
{
  "id": "…",
  "trigger": "changes_requested" | "bare_escalation",
  "outcome": "running" | "filing" | "awaiting_merge" | "final_review" | "merged" | "needs_human",
  "followUpIds": ["<Dealer issue UUID>", "…"],
  "validatedHeadSha": "<sha>" | null,
  "holdReason": "<plain reason>" | null,
  "report": { "findings": [{ "fingerprint", "disposition", "blocking", "rationale", "followUp?" }],
              "validation": { "commands": [{ "command", "result", "summary?" }], "passed" },
              "finalSha", "exception" } | null,
  "createdAt": "…",
  "updatedAt": "…"
}
```

`outcome` is `merged` only after GitHub confirmed the merge; `followUpIds` is
always an array (possibly empty) and excludes a spec-exception replacement.
`issue.operatorParentId` is set on the detail of a filed child as well.

## Ticket sources (NOT-1953) — `GET /api/ticket-sources`

One entry per known ticket-source kind — `linear`, `external`, `itsaplan` —
read from configuration only: the route makes no network call and never
returns a secret (the `AGENT_DEALER_TICKET_SOURCES` setting names secret
env vars, never values).

```json
[
  { "kind": "linear", "displayName": "Linear", "configured": true, "capabilities": ["link", "blockers", "readState", "markDone"] },
  { "kind": "external", "displayName": "External", "configured": true, "capabilities": ["link"] },
  { "kind": "itsaplan", "displayName": "It's a Plan", "configured": false, "capabilities": ["link", "read", "readState", "markDone"], "reason": "not_configured" }
]
```

`configured` is `false` only with a `reason` of `not_configured` (no
setting / no `LINEAR_API_KEY` for Linear), `invalid_setting` (malformed
`AGENT_DEALER_TICKET_SOURCES`, or an entry missing `secretEnv`/`baseUrl`),
or `missing_secret` (the named secret env var is unset or empty). A broken
It's a Plan setting disables only that source; Linear is unaffected.

Queueing an It's a Plan ticket is `POST /api/issues` with only
`source: "itsaplan"`, `externalLabel: "KEY-12"`, a repository and agents —
title, description and `externalId` may be omitted and are read from the
tracker once at create. A failed read creates nothing and answers `404`
for `not_found`, `503` otherwise, with `{ error, code, source }`. Issue
list rows carry `source` and `externalLabel`, and the issue list and page
show an `itsaplan`/`external` ticket's key even when the create supplied
no `externalUrl` (the issue page links it when a URL was supplied).

## Agents and their Deck (NOT-1442)

An agent's deck is identified by its UUID and is set by an admin (box setup,
`DEALER_AGENT_DECK`), never read back from Agent Deck. Dealer makes no
`GET /api/launch/decks` (or playbooks) requests.

- `POST /api/agents` accepts `deckId` (UUID, or `null`/omitted for a
  deck-less agent) and an optional
  `deckName` (string or `null`). `deckName` is stored exactly as sent — there
  is no Deck lookup — and returned unchanged on the created agent. A
  deck-less agent is saved unhealthy (`deck_missing`) until box setup sets
  its deck; workers never start without one.
- `PATCH /api/agents/:id` accepts `deckName` the same way. Changing `deckId`
  without a `deckName` clears the stored name (`deckName: null`); omitting
  both leaves the name unchanged. `deckId` keeps its UUID validation.
- **Breaking:** `GET /api/agent-deck/decks` and
  `GET /api/agent-deck/decks/:deckId/playbooks` are removed and answer `404`.
- `GET /api/agent-deck/status` answers
  `{ "connected", "apiUrl", "mcpUrl", "envOverride", "error?" }` where
  `connected` comes from Deck's `/health` alone. `deckCount`,
  `deckAccessError` and `deckAccessErrorMessage` are removed from the response.
