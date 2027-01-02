# agent-dealer architecture

Reviewed: 2026-12-30 at 62a3fea

Changes to **Owns** or **Does not own** require Yusuke’s approval.
The leader decides changes to every other section.

## Purpose

Agent-dealer lets maintainers queue coding issues, follow development and review,
and intervene when a workflow needs a decision.

## Owns

- **Agent profiles** store reusable role, runtime, model, deck binding, permissions
  and limits in SQLite. Each attempt uses a snapshot of its profile.
- **The task coordinator** records issues, admission order, workflow instances,
  worker sessions, human actions, findings, evidence and outcomes in SQLite.
  The issue identifies the repository and base branch.
- The coordinator admits work, advances one workflow template per issue,
  dispatches attempts, routes review findings to repair, and applies the issue's
  merge policy. It recovers in-flight work on startup.
- The server runs the coordinator loop, lease renewal and heartbeat timers.
  Standalone execution runs a local worker in process. Dealer manages local
  repository clones and session worktrees under the execution root.
- **GUI and API** expose issue controls and the attention queue. The bundled
  server serves the dashboard and API on port 2222. Split API and web defaults
  are 3221 and 3222 in development, 2221 and 2222 in production.

## Does not own

- No durable conversational memory for a worker across issues.
- No pipeline that chains workflow templates across issues.
- No separate orchestration path for the dashboard or CLI.
- No worker authority to rewrite the workflow's stages or transitions.

## Contracts

A module names another module only in its **Uses** table.
Only `agent-box` knows the internals of two modules.

**Provides**

Dealer has no published contract IDs, schemas or versions for its own interfaces.
These references describe the current entry points.

| id | kind | definition | version |
|---|---|---|---|
| Unassigned | HTTP | [Routes](packages/server/src/routes/) and [operator writes](docs/API.md) | Unversioned |
| Unassigned | CLI | [Commands](packages/cli/src/) and [walkthrough](docs/AGENT_OPERATED_DEV_REVIEW.md) | Unversioned |

**Uses**

| id | pinned at | what for |
|---|---|---|
| `agent-runner/job.schema.json` v2 | [Copy and hash](contract/SOURCE.md) and [server dependency](packages/server/package.json) at `1cdea69ffb95512ad8a87fbebd53129fc36b2074` | Submit worker jobs |
| Agent Deck MCP | Unpinned [adapter](packages/server/src/adapters/agent-deck.ts) | Bind profiles and access playbooks |
| GitHub CLI | Host installation, unpinned | Manage pull requests and checks |
| Linear GraphQL | Unpinned [adapter](packages/server/src/adapters/linear-graphql.ts) | Import issues and synchronize status |
| It's a Plan HTTP | Unpinned [adapter](packages/server/src/ticket-sources/itsaplan.ts) | Queue tickets by key and confirm them after merge |

## Data and secrets

- `AGENT_DEALER_HOME` defaults to `~/.agent-dealer` in production and
  `~/.agent-dealer-dev` in development. Paths below are relative to that home.
- `dealer.db` holds the issue history and results. Retained files live in
  `source-attachments/`, `visual-evidence/` and `visual-qa/`. Session logs
  live in `.temporal/logs/`. Override `execution/` with `AGENT_DEALER_EXECUTION_ROOT`.
- Supply secrets through the environment or the home directory's `.env`.
  Non-loopback API access requires `AGENT_DEALER_API_TOKEN`. Optional integrations
  use `LINEAR_API_KEY` and `AGENT_DEALER_REVIEWER_GH_TOKEN` (review only).
  Per-repository-owner GitHub credentials are selected by
  `AGENT_DEALER_GITHUB_REPO_CREDENTIALS` (a JSON map of `owner/repo` or
  `owner/*` patterns to the name of the secret env var holding one
  fine-grained PAT per owner); unmatched repositories keep the ambient login.
  `AGENT_DEALER_TICKET_SOURCES` is a JSON map of ticket-source kind to
  `{ "secretEnv": "<env var holding the key>", "baseUrl": "<API base URL>" }`
  for the sources Dealer calls by setting (currently `itsaplan`); it names
  secret env vars, never secrets, and a broken entry disables only its
  named source.
- The standalone dispatcher uses `AGENT_DEALER_DECK_KEY` for local binding.
  Jobs, prompts and job events never carry that key.

## Deploy

- A `vX.Y.Z` tag triggers publication of the `agent-dealer` npm package with
  CLI, server and bundled dashboard. See [publishing](docs/PUBLISHING.md).
- Follow [Quick start](README.md#quick-start) for managed installation and
  startup or [production setup](docs/PROD_SETUP.md) for a source checkout.
- To roll back the managed binary, stop the server, run
  `agent-dealer install --to VERSION` with the previous version and restart.
  This leaves the database unchanged.

## Open questions

- 2026-12-30: **Runner's contract names its callers.** The test vectors are called `dealer-developer` and `leader-edit`, and agent-dealer's copy notes Runner fields such as `audit.dealerJob`. Is that Runner carrying Dealer's concept, or only an example name?
