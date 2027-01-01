# agent-dealer

Run queued coding work through governed agent workflows and step in only for real decisions.

[![Agent Dealer + Agent Deck overview](https://img.youtube.com/vi/ZbB7nTjdyUU/maxresdefault.jpg)](https://www.youtube.com/watch?v=ZbB7nTjdyUU)

[Watch the 90-second overview](https://www.youtube.com/watch?v=ZbB7nTjdyUU)

Start with the [quick start](#quick-start) or follow the [CLI walkthrough](docs/AGENT_OPERATED_DEV_REVIEW.md).
See [ARCHITECTURE.md](ARCHITECTURE.md) for system boundaries and [CONTEXT.md](CONTEXT.md) for terminology.

## Why

Your calendar is full; your backlog does not care. Small, well-specified issues — a bug fix, a flaky test, a missing guard — are worth doing and never worth *watching* get done. Running them through agents used to mean ten terminal tabs, hand-copied context, and permission prompts landing exactly when you were not there.

**File it, do not babysit it.** An issue carries what the work needs: repository and base branch, problem statement, acceptance criteria, a developer agent and a reviewer agent. New issues join the admission queue and start when a slot frees, one at a time, so five issues filed between meetings do not fight over your machine.

**Follow the pull request.** Review the diff, check CI results and see which findings went back to the developer for repair.

**You are asked only for real decisions.** Missing acceptance criteria, a policy escalation, an exhausted retry budget, a final review when auto-merge is off — these become human actions, surfaced at the top of the Issues home with the exact choices the server will accept. What each [human-action type](CONTEXT.md#human-action-types) means and who acts first is defined in [CONTEXT.md](CONTEXT.md#human-action-types).

**Look back at a decision.** Open the issue timeline to see the review findings, evidence and approval history.

## How it works

1. **File** — new issue from Linear (lookup or inbox) or by hand: repo, base branch, acceptance criteria, developer + reviewer agents, and auto-merge (on by default for every surface — web, API, CLI, agents; opt out with `autoMerge: false` / `--no-auto-merge` to keep final human review)
2. **Admission** — the issue queues (see [queued](CONTEXT.md#queued) in CONTEXT.md); the coordinator admits the head entry when a slot is free and shows the wait reason when it cannot
3. **Develop** — a worker session runs the coding CLI in a dedicated worktree, pushes a branch, and opens a PR
4. **Review** — a read-only reviewer session assesses the diff against the acceptance criteria and returns findings; changes route back to the developer
5. **Finish** — approve → auto-merge (the default), or, for an issue that opted out, park a final-review human action for you (see [hold](CONTEXT.md#hold) and [human-action types](CONTEXT.md#human-action-types) in CONTEXT.md); blockers become human actions on the Issues home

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

For standalone use, leave `AGENT_DEALER_RUNNER_ENABLED` and all `AGENT_RUNNER_*` variables unset and configure a deck key.

1. Ask an Agent Deck admin to issue you a Deck key whose **deck list covers every deck your agent profiles use** (each developer and reviewer profile's `deckId`). One key covering all of those decks is enough.
2. Put it in Dealer's environment file, alongside Dealer's other secrets:

   ```bash
   # ~/.agent-dealer/.env
   AGENT_DEALER_DECK_KEY=<your Agent Deck key>
   ```

3. Restart Dealer (`agent-dealer stop && agent-dealer start --daemon`).

If you see `deck_key_missing`, check the key in the environment file and restart.

## Troubleshooting

Host and runtime recovery (Cursor macOS keychain, etc.): [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

**Linear (optional):** edit `~/.agent-dealer/.env` — set `LINEAR_API_KEY` and `LINEAR_TEAM_ID`. See [LINEAR_INTEGRATION.md](docs/LINEAR_INTEGRATION.md) for candidate lookup, write-back sync, and REST automation.

**Separate reviewer identity (optional):** for repos that require approval from someone other than the PR author, set `AGENT_DEALER_REVIEWER_GH_TOKEN` in `~/.agent-dealer/.env` to a GitHub token for a second account with write access to the repo. Only `gh pr review` uses it; every other `gh` call stays on your login.

## Trust & execution scope

See [agent profiles](docs/AGENT_PROFILES.md) for session configuration and
[ARCHITECTURE.md](ARCHITECTURE.md#data-and-secrets) for logs and credentials.

| Role | Tools (hard availability list) | Scope |
|------|-------------------------------|-------|
| **Developer** | Read, Write, Edit, Glob, Grep, Bash, Skill + Agent Deck MCP (bind workspace, playbook/deck, list tools) | Its own worktree; commits, pushes its branch, opens/updates the PR |
| **Reviewer** | Read, Glob, Grep, Skill + Agent Deck MCP (read-only) | Cannot write files, run shell, push, or publish — asserted on the generated argv before every real spawn |
| **Reflect** (post-run playbook learning) | Read, Glob, Grep, Skill + Agent Deck MCP (read-only) | Proposes a playbook patch to Agent Deck; never applies one |

`mcp__agent-deck__call_service_tool` — the outbound write tool — is denied unless the profile's permission policy grants outbound mutation, and can never be granted to a reviewer. An agent profile may only *tighten* its role's ceiling, never loosen it.

**You gate what matters:** acceptance criteria before a workflow starts, a final review before done on issues created with auto-merge off (an explicit opt-out — omitting the choice means auto-merge), and every human action the workflow raises (see [issue statuses](CONTEXT.md#issue-statuses) and [human-action types](CONTEXT.md#human-action-types) in CONTEXT.md for what each means and who acts first).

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

See [production setup](docs/PROD_SETUP.md) for source installs and [ARCHITECTURE.md](ARCHITECTURE.md#owns) for ports.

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

See [Data and secrets](ARCHITECTURE.md#data-and-secrets) for storage locations.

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
`- [ ] Capture the real host sidebar [operator]`), Dealer records the finding
once on the parent issue’s operator round — redacted proposal and evidence,
keyed by the finding fingerprint, visible in the issue timeline and API —
and files no coding follow-up for it. Mixed or untagged work retains normal
issue intake. This routing applies to non-blocking follow-ups only. It does
not waive a blocking finding or a required verification on the parent.
