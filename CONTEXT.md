# agent-dealer vocabulary

See [ARCHITECTURE.md](ARCHITECTURE.md) for responsibilities and boundaries.

## Issue

The durable internal unit of coordination. An issue holds the requested outcome, conversation, workflow history, human decisions, evidence, artifacts, and final result. It may originate in Linear, GitHub, or a manual PRD, but its agent-dealer history remains available independently of that source.

## Workflow template

A reusable, versioned definition of the allowed stages, transitions, roles, gates, limits, and escalation rules for an issue. Coding agents may act within the template; they do not rewrite its topology.

## Workflow instance

One issue progressing through a specific version of a workflow template. It records the current stage and the complete transition history.

## Agent profile

A saved configuration used to launch an agent for a role.

## Worker session

A temporary coding-agent session for one workflow responsibility.

## Human action

A typed, unresolved decision or input requested from a person, such as resolving ambiguous scope, handling escalation, or approving the final result. Human actions appear both in the issue history and in a global attention queue.

## Issue statuses

The values of `IssueStatus` in `packages/shared/src/issues.ts`, one line each with who acts first:

- `ready` — not yet started and waiting to be admitted; **the system acts first** (the coordinator/admission pass starts development when a slot frees, unless a scope gate holds it).
- `developing` — a developer is implementing the current round (or retrying it); **the developer acts first**.
- `reviewing` — a reviewer is assessing the current head against the acceptance criteria; **the reviewer acts first**.
- `repairing` — a developer is fixing review findings, failed checks, or sync fallout, including the one automatic operator round; **the developer acts first**.
- `final_review` — an approved head is waiting to merge; **the system acts first** on the auto-merge path (undraft+merge), and **the owner acts first** only when auto-merge is off and an open `final_review` human action awaits them.
- `needs_human` — a hold: the workflow cannot proceed until its open human action is resolved; **an agent acts first usually** (the queueing leader or its planner triages, resolves, or routes it), not the owner, unless that action type requires the owner (see Human-action types).
- `done` — terminal: the PR merged (or a merge was confirmed externally) and the work is complete; **no one acts first** — the system has finished it.
- `closed` — terminal with no merge of its PR (see Closed unmerged); **no one acts first** — the system has finished it without merging.

## Human-action types

The values of `HumanActionType` in `packages/shared/src/human-actions.ts`, one line each with who acts first. Valid choices and effects per type stay in [docs/API.md](docs/API.md#valid-choices-per-action-type); this section defines only what each type means and who moves first:

- `product_scope_decision` — there is no proceedable scope (missing or ambiguous acceptance criteria) before or during the work; **the owner acts first** to decide the scope (an agent may draft options, but cannot settle them).
- `policy_escalation` — the workflow hit a policy, merge, push, or delivery exception it cannot pass alone (including the stale-base, diverged-push, and merge-failure subtypes in docs/API.md); **an agent acts first usually** (the queueing leader or its planner resolves routine escalations), and **the owner acts first** only when the exception itself needs policy authority.
- `attempts_exhausted` — the review/retry budget is spent; **an agent acts first usually** (the queueing leader or its planner decides retry with a fresh allowance or close), escalating to the owner when the decision needs them.
- `final_review` — an approved PR is awaiting final human review because auto-merge is off; **the owner acts first**.
- `deck_interaction_required` — Agent Deck returned INTERACTION_REQUIRED for a mint/tool call under execution authority and the worker was released; **an agent acts first usually** (resume with a freshly minted authority), and **the owner acts first** only when the Deck interaction itself needs them.
- `reflection_interaction_required` — Agent Deck returned INTERACTION_REQUIRED while a completed issue's post-review reflection tried to read/propose against a playbook; **an agent acts first usually** (retry or dismiss the reflection attempt, which never reopens the issue).
- `outbound_delivery_interaction_required` — Agent Deck returned INTERACTION_REQUIRED while minting or calling authority for an approved outbound draft's delivery; **an agent acts first usually** (retry or reject that delivery attempt).
- `muse_capability` — a Muse version's capability verdict (missing or unverified) that the admission gate cannot clear by itself; **the owner acts first** (acknowledge the per-version override or dismiss it).
- `operator_verification` — an `[operator]` acceptance criterion that only a human with real credentials, a real login, or a paid session can prove; **the owner acts first** (record the result as verified, waive it, or send it back for repair).
- `blocked_by_closed_blocker` — a queued issue's Dealer-linked `blocks` blocker ended closed unmerged, so the dependent can never be admitted; **the owner acts first**, outside Dealer (re-run the blocker as a fresh pass, or drop the `blocks` relation in Linear); the next admission pass then re-reads the world.

## Issue timeline

The chronological, human-readable projection of an issue's conversation and structured workflow events. It combines normal messages with typed cards for transitions, findings, evidence, artifacts, and human actions.

## Workflow event

An append-only structured record of something that happened to an issue or workflow instance. Events are the data-collection backbone used to reconstruct state, explain agent communication, audit decisions, and test future workflow improvements.

## Hold

Status `needs_human` with an open human action: the workflow cannot proceed until that action is resolved. Usually an agent acts first — the queueing leader or its planner triages, resolves, or routes the action — not the owner, even though the status is named `needs_human`. The owner acts first only for the human-action types marked owner-first above. A hold is not a parked issue: parking is an operator pause orthogonal to status (see Parked).

## Parked

An operator pause with a reason, and only that: `POST /api/issues/<id>/park` stores the non-blank reason as `operatorPauseReason` without changing the issue's status, queue place, pending work, or open human actions, and `resume-park` lifts it. Other uses of the verb "park" in the docs describe a held step (for example parking for undraft+merge, or a control-plane park), not this operator pause; only this entry's sense is **parked**.

## Closed unmerged

Status `closed` with no merge of its PR: the issue finished without its code landing on the base branch. Distinct from `done`, which requires a merge (a close on an issue whose PR is merged lands as `done`, not `closed`).

## Queued

Status `ready` with a queue entry: the issue is waiting for admission and has not started developing yet. `ready` alone is not queued, and a queued issue starts only when the coordinator admits it.
