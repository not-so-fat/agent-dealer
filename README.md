# agent-dealer

Run queued coding work through governed agent workflows and step in only for real decisions.

[![Agent Dealer + Agent Deck overview](https://img.youtube.com/vi/ZbB7nTjdyUU/maxresdefault.jpg)](https://www.youtube.com/watch?v=ZbB7nTjdyUU)

[Watch the 90-second overview](https://www.youtube.com/watch?v=ZbB7nTjdyUU) — Agent Dealer runs the queue; Agent Deck supplies portable context.

agent-dealer is an issue queue and execution control plane for coding agents: bind an **Agent profile**, run an **issue** through one **workflow template** on the **Task coordinator**, and monitor or approve via the **GUI / API** (or CLI). Today the shipping coding path is Dev-review — a developer agent implements in its own git worktree and opens a pull request, a reviewer agent reviews the diff, and the loop repeats until the work merges or something genuinely needs a human. Every session, finding, cost, and decision lands on one durable issue record in SQLite. Worker sessions use their configured [Agent Deck](https://github.com/not-so-fat/agent-deck) for tools, keys, and playbooks.

## Architecture (three modules)

| Module | Role |
|--------|------|
| **Agent profile** | Runtime (Claude / Codex / Cursor), model, workspace, required Agent Deck for worker execution — reusable config, not a durable persona |
| **Task coordinator** | One issue → one workflow template → worker sessions, human gates, audit trail. Same HTTP API for GUI, CLI, and agents |
| **GUI / API** | Create, start, monitor, resolve — thin clients over the Task coordinator |

Workflow templates are **independent** (no in-product Clarify → Dev → Message pipeline). Compose outside agent-dealer. Vocabulary: [`CONTEXT.md`](CONTEXT.md). Design / plan: [independent workflows](docs/superpowers/specs/2026-09-12-independent-workflows-architecture-design.md) · [implementation plan](docs/superpowers/plans/2026-09-12-independent-workflows.md).

```text
Agent profiles
      │
      ▼
Task coordinator
  ├── clarify_v1      (planned)
  ├── dev_reviewer_v1 (shipping)
  └── message_v1     (planned)
      │
      ▼
GUI / CLI / HTTP API
```

## Why

Your calendar is full; your backlog does not care. Small, well-specified issues — a bug fix, a flaky test, a missing guard — are worth doing and never worth *watching* get done. Running them through agents used to mean ten terminal tabs, hand-copied context, and permission prompts landing exactly when you were not there.

**File it, do not babysit it.** An issue carries what the work needs: repository and base branch, problem statement, acceptance criteria, a developer agent and a reviewer agent. New issues join the admission queue and start when a slot frees, one at a time, so five issues filed between meetings do not fight over your machine.

**Agents hand off through artifacts, not chat.** The developer works in an isolated worktree, commits, pushes a branch, and opens a PR. Dealer opens it ready for review when the base workflow skips draft PRs on `opened`, so the reviewer sees CI results for the published commit. A PR that still starts as a draft (opened before that detection, or missed by it) is marked ready by the coordinator at publish time — before review — and Dealer waits for the ready-head checks on that exact commit; a skipped-on-draft snapshot is discarded as stale evidence and never reaches the reviewer, and no human is asked to click ready or to verify skipped CI. Other PRs may start as drafts during development. The reviewer gets read-only tools and the diff, and returns a verdict with concrete findings. Repair rounds go back to the developer automatically. Nothing about that loop needs you.

**You are asked only for real decisions.** Missing acceptance criteria, a policy escalation, an exhausted retry budget, a final review when auto-merge is off — these become human actions, surfaced at the top of the Issues home with the exact choices the server will accept.

**The record outlives the agents.** Worker sessions are temporary; the issue is not. Status, live progress, timeline, evidence, findings, usage, and every human decision stay queryable in SQLite you can grep next week.

## What makes it different

- **One durable issue, many temporary workers** — agent sessions are implementation details of the issue, not identities to babysit.
- **Independent workflow templates** — Dev-review ships today; Clarify and Message add shapes on the same Task coordinator without a second product path or a generic workflow editor.
- **A real developer→reviewer loop** — the reviewer is spawned read-only and its verdict drives repair rounds; approval either auto-merges or parks for your final review.
- **Sequential admission** — a queue with visible position and wait reason, not N agents racing on one laptop.
- **Human attention as a queue item** — every open blocker appears on the Issues home with the server's own response options; resolving one resumes the workflow.
- **Audit treasure** — issue → sessions → PR → reviews → findings → your decisions, queryable in SQLite. "Who approved this and why" has a literal answer.

## How it works

1. **File** — new issue from Linear (lookup or inbox) or by hand: repo, base branch, acceptance criteria, developer + reviewer agents, and auto-merge (on by default for every surface — web, API, CLI, agents; opt out with `autoMerge: false` / `--no-auto-merge` to keep final human review)
2. **Admission** — the issue queues; the coordinator admits the head entry when a slot is free and shows the wait reason when it cannot
3. **Develop** — a worker session runs the coding CLI in a dedicated worktree, pushes a branch, and opens a PR
4. **Review** — a read-only reviewer session assesses the diff against the acceptance criteria and returns findings; changes route back to the developer
5. **Finish** — approve → auto-merge (the default), or, for an issue that opted out, park a final-review human action for you; blockers become human actions on the Issues home

Developer and reviewer workers require [Agent Deck](https://github.com/not-so-fat/agent-deck). Both profiles must have a `deckId`. If Agent Deck is unreachable, Dealer defers the launch. See the [agent-operated Dev-review guide](docs/AGENT_OPERATED_DEV_REVIEW.md) for profile setup and an end-to-end CLI walkthrough.

## Quick start

Prerequisites: Node.js 22.5+ · [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI (`claude` on PATH) · [GitHub CLI](https://cli.github.com) (`gh`, authenticated — draft PRs + auto-merge) · [Agent Deck](https://github.com/not-so-fat/agent-deck) for developer and reviewer workers · `LINEAR_API_KEY` optional (manual issues work without it)

**Friend path (required host tools before first issue kick):**

1. Install GitHub CLI and sign in: `brew install gh` then `gh auth login -h github.com`
2. Prefer the **managed** install (`~/.local/bin/agent-dealer`). Remove leftover `npm i -g agent-dealer` / Homebrew-prefix globals so PATH does not shadow 1.0.0+
3. Run `agent-dealer doctor` — GitHub must be green before kicking issues (Start refuses when `gh` is missing or auth is invalid)

**Recommended (managed install — auto-updates, keeps existing `~/.agent-dealer` data):**

```bash
curl -fsSL https://raw.githubusercontent.com/not-so-fat/agent-dealer/main/scripts/install.sh | bash
# or: npx agent-dealer@latest install
export PATH="$HOME/.local/bin:$PATH"
agent-dealer setup
agent-dealer start --daemon --open
```

Compat: `npm install -g agent-dealer` still works; `agent-dealer install` switches only the CLI binary (no data migration). Prefer managed/`~/.local/bin` when both are present.

Open **http://localhost:2222** — dashboard and API on one port. Day to day: `agent-dealer start --daemon` / `agent-dealer stop` · `agent-dealer status` if something fails. Use plain `agent-dealer start` only when you want a foreground process in an open terminal (logs go to stdout).

Run `agent-dealer doctor` to verify Node, Claude CLI, GitHub CLI auth, Cursor auth (when installed), bundle, and port before first start.

### Running standalone (no Runner)

With no Runner configured (`AGENT_DEALER_RUNNER_ENABLED` and every `AGENT_RUNNER_*` variable unset), Dealer runs attempts on its own host through its in-process local worker — no Runner to install or deploy. The one thing standalone Dealer does need is an **Agent Deck key**, so each worker binds its agent's own deck instead of Agent Deck's default deck:

1. Ask an Agent Deck admin to issue you a Deck key whose **deck list covers every deck your agent profiles use** (each developer and reviewer profile's `deckId`). One key covering all of those decks is enough.
2. Put it in Dealer's environment file, alongside Dealer's other secrets:

   ```bash
   # ~/.agent-dealer/.env
   AGENT_DEALER_DECK_KEY=<your Agent Deck key>
   ```

3. Restart Dealer (`agent-dealer stop && agent-dealer start --daemon`).

Without `AGENT_DEALER_DECK_KEY`, a standalone attempt is refused before any CLI launches with a coded `deck_key_missing` error naming the deck and this fix — Dealer never silently launches a worker bound to the wrong deck. The key itself never appears in a job, a prompt, or job events; it is stored only in Dealer's local dispatcher state and presented to Agent Deck when the worker binds.

## Troubleshooting

Host and runtime recovery (Cursor macOS keychain, etc.): [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

**Linear (optional):** edit `~/.agent-dealer/.env` — set `LINEAR_API_KEY` and `LINEAR_TEAM_ID`. See [LINEAR_INTEGRATION.md](docs/LINEAR_INTEGRATION.md) for candidate lookup, write-back sync, and REST automation.

**Separate reviewer identity (optional):** for repos that require approval from someone other than the PR author, set `AGENT_DEALER_REVIEWER_GH_TOKEN` in `~/.agent-dealer/.env` to a GitHub token for a second account with write access to the repo. Only `gh pr review` uses it; every other `gh` call stays on your login.

## Trust & execution scope

When an issue is admitted, agent-dealer spawns the agent profile's coding CLI (`claude -p`, `cursor-agent`, or `codex exec`) in a **git worktree created off the issue's base branch** — never directly in your checkout. Role decides what the session may do:

| Role | Tools (hard availability list) | Scope |
|------|-------------------------------|-------|
| **Developer** | Read, Write, Edit, Glob, Grep, Bash, Skill + Agent Deck MCP (bind workspace, playbook/deck, list tools) | Its own worktree; commits, pushes its branch, opens/updates the PR |
| **Reviewer** | Read, Glob, Grep, Skill + Agent Deck MCP (read-only) | Cannot write files, run shell, push, or publish — asserted on the generated argv before every real spawn |
| **Reflect** (post-run playbook learning) | Read, Glob, Grep, Skill + Agent Deck MCP (read-only) | Proposes a playbook patch to Agent Deck; never applies one |

`mcp__agent-deck__call_service_tool` — the outbound write tool — is denied unless the profile's permission policy grants outbound mutation, and can never be granted to a reviewer. An agent profile may only *tighten* its role's ceiling, never loosen it.

Per-attempt Agent Deck MCP configuration is minted per session and scrubbed afterwards, so a spawned worker's only route to your deck is that short-lived, scoped server. Session logs go to `~/.agent-dealer/.temporal/logs/`; the issue record, evidence, and usage stay in SQLite.

**You gate what matters:** acceptance criteria before a workflow starts, a final review before done on issues created with auto-merge off (an explicit opt-out — omitting the choice means auto-merge), and every human action the workflow raises.

---

## Development

### Run from git

```bash
mkdir -p ~/.agent-dealer-dev
cp scripts/templates/dev.env.example ~/.agent-dealer-dev/.env
# Edit ~/.agent-dealer-dev/.env — add LINEAR_API_KEY, etc.
npm install
npm run build -w @agent-dealer/shared   # server resolves @agent-dealer/shared/dist
npm run db:migrate
npm run dev
```

Open **http://localhost:3222** (dev dashboard). API: **http://127.0.0.1:3221**

Production (git): see [docs/PROD_SETUP.md](docs/PROD_SETUP.md) — API **2221**, dashboard **2222** when running split; npm CLI bundles both on **2222**.

**Spec:** [docs/PRD_ISSUE_COORDINATION.md](docs/PRD_ISSUE_COORDINATION.md) (current) · [docs/PRD_V0.md](docs/PRD_V0.md) (historical — the plan/execute product removed in NOT-71) · [independent workflows design](docs/superpowers/specs/2026-09-12-independent-workflows-architecture-design.md) · vocabulary [`CONTEXT.md`](CONTEXT.md) · **Direction (cross-product):** [agent_deck/docs/DIRECTION.md](https://github.com/not-so-fat/agent_deck/blob/main/docs/DIRECTION.md)

**Execution analysis contract:** [docs/EXECUTION_ANALYSIS.md](docs/EXECUTION_ANALYSIS.md) defines phase boundaries, failure vocabulary, and evidence-quality rules for execution-time metrics.

**Agent-operated CLI:** see [docs/AGENT_OPERATED_DEV_REVIEW.md](docs/AGENT_OPERATED_DEV_REVIEW.md) for the exact minimal commands to drive one Dev-review issue end to end without the dashboard.

### P0 proof script

This standalone script runs Linear issue IDs directly through Claude. Set `DECK_ID` to include an explicit deck binding in the prompt.

```bash
# Edit scripts/fixtures/issue-ids.example.txt (or your own file)
# export DECK_ID=<deck-uuid>
export PLAYBOOK_ID=optional-id
npm run p0 -- scripts/fixtures/issue-ids.example.txt
```

Logs: `.temporal/logs/<issue>-<timestamp>.ndjson` (gitignored runtime output)

### Ports

| Service | Dev | Prod |
|---------|-----|------|
| agent-dealer API | 3221 | 2221 |
| agent-dealer dashboard | 3222 | 2222 |
| Agent Deck MCP | 1110 | 1110 |
| Agent Deck UI | 1111 | 1111 |

### Data

| Mode | SQLite path |
|------|-------------|
| Development | `~/.agent-dealer-dev/dealer.db` |
| Production | `~/.agent-dealer/dealer.db` |

Override with `AGENT_DEALER_HOME` in the env file for that mode.

### Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Dev API + dashboard (`AGENT_DEALER_ENV=development`) |
| `npm run start` | Prod API only (`AGENT_DEALER_ENV=production`) |
| `npm run db:migrate` | Apply schema to dev DB |
| `npm run db:migrate:prod` | Apply schema to prod DB |
| `npm run p0` | P0 Linear batch — `scripts/p0-linear-batch.ts` |
| `npm run test:unit` | Full unit + integration test suite |
| `npm run typecheck` | Typecheck shared, server, and web |
| `npm run poc:integration` | Linear / Agent Deck / Claude PoCs — `scripts/poc/` |
| `npm run build:release` | Release build + UI bundle |
| `npm run install:smoke` | Fresh npm pack install test |
| `npm run build` | Build all packages |

Testing budgets, fixture-reuse rules, and the per-ticket test budget:
[`docs/TESTING.md`](docs/TESTING.md). Isolation mechanics:
[`docs/TEST_ISOLATION.md`](docs/TEST_ISOLATION.md).

### Environment

- **Dev:** [`scripts/templates/dev.env.example`](scripts/templates/dev.env.example) → `~/.agent-dealer-dev/.env`
- **Prod:** [`scripts/templates/prod.env.example`](scripts/templates/prod.env.example) → `~/.agent-dealer/.env`

### Operator-only follow-ups

In an operator-round report, use top-level checkboxes in each proposal’s
`acceptanceCriteria`. When every checkbox ends in `[operator]` (for example,
`- [ ] Capture the real host sidebar [operator]`), Dealer files a due review
check in the owning leader’s ledger. Mixed or untagged work retains normal
issue intake. This routing applies to non-blocking follow-ups only. It does
not waive a blocking finding or a required verification on the parent.

The coordinator needs access to Agent Box’s supervisor origins and leader
ledgers on the host. It honors `AGENT_BOX_DEALER_SUPERVISOR_STATE` (default
`$XDG_STATE_HOME/agent-box/dealer-supervisor`, under `~/.local/state` by
default) and `AGENT_BOX_LEADERS_ROOT` (default `~/leaders`). Without an origin,
only a unique structured `dealer_issue` link can establish ownership. Filing
errors use the existing retry and human hold path. Checks use the durable
filing key and leave the parent ledger entry untouched.
