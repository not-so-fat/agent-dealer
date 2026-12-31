# Agent profiles — operating configuration and temporal scratch

See [ARCHITECTURE.md](../ARCHITECTURE.md) for current boundaries and interfaces.

How agent-dealer binds execution context to saved agents and separates durable artifacts from disposable filesystem scratch.

## Session progress

Dealer watches developer, reviewer, reflection and verification output across runtimes. Set `SESSION_IDLE_TIMEOUT_MS` to change the 30-minute silence window or use `0` to disable it. If unset, the previous `MUSE_IDLE_TIMEOUT_MS` setting applies across runtimes. Local stdout and stderr, Muse session log activity and fresh Runner log chunks count as progress. Queue time is excluded. Recovery grants a fresh window when it first observes a running job.

## Treasure vs temporal

**Treasure** lives in SQLite (`artifacts` table). This is the source of truth for UI and review:

| Kind | Role |
|------|------|
| `draft_plan` / `approved_plan` | Plan markdown |
| `document` | Content/research deliverable (markdown copied from scratch file) |
| `stream_trace` / `transcript` | Execution timeline |
| `execution_result` | Exit code, result text, blockers |

**Temporal** is disposable scratch under `~/.agent-dealer/.temporal/` (or `$AGENT_DEALER_HOME/.temporal/`):

| Path | Role |
|------|------|
| `output/{runId}.md` | Agent writes deliverable here during execute; server reads and stores `document` artifact |
| `logs/{runId}-{phase}-{timestamp}.ndjson` | Full CLI stream-json log (`blob_path` on artifacts) |

Deleting `~/.agent-dealer/.temporal/` is safe — treasure remains in the database. Re-running may recreate scratch files but review data is already persisted.

**Repo `.temporal/`** (gitignored in project repos) is for dev scripts and PoCs only — not used at runtime.

```
~/.agent-dealer/
  dealer.db          ← treasure (SQLite)
  execution/         ← managed clones + worktrees (NOT-149; override with AGENT_DEALER_EXECUTION_ROOT)
    repos/github.com/<owner>/<repo>
    worktrees/github.com/<owner>/<repo>/<sessionId>-{developer|reviewer}
  .temporal/
    output/          ← runtime capture scratch
    logs/            ← runner NDJSON logs
```

Issue-coordinator role worktrees are generated under the managed execution root (NOT-149). Deck authority is launch-selected from the profile's fixed Deck header — workers do not need a repository-local `.agent-deck/use.json`. The Runner passes the assigned deck (the profile's `deckId`, the only Deck input) directly via the job's launch headers that fix deck + worktree (NOT-1392): Dealer does no Deck authorization. Agent Deck 4.0.0 retired per-run grants (NOT-1393), so a developer or reviewer job has no `bind_workspace` step, no grant, no coordinator preflight and no coordinator-materialized MCP config: the worker binds the job's deck through the normal local MCP header. The worker asserts the fixed binding in-session — `get_bound_deck` first, returned ID checked against the assigned deck, then required playbooks — and a wrong or missing ID stops the bootstrap before any task work. The same skip-and-assert gate applies to reviewers (NOT-1145).

## Agent fields

| Field | Required | Role |
|-------|----------|------|
| `runtime` | Yes | `claude_code`, `cursor_local`, `codex_local`, or `muse_code` (developer role only; supervised trial — NOT-178/181. Model is pinned to `muse-spark-1.3-contributor`; see [Muse Code developer sessions](#muse-code-developer-sessions-trial)) |
| `deckId` | Yes (before kick) | Exactly one Agent Deck (identified by UUID) — workers never start without one, including `muse_code`: its worker is launched with that deck via the `agent-deck` MCP headers (see [Muse Code developer sessions](#muse-code-developer-sessions-trial)). Set by an admin through box setup (`DEALER_AGENT_DECK`); read-only on the Agents page (NOT-1442) |
| `deckName` | No | Display label for `deckId`, supplied by whoever creates/updates the agent and stored exactly as sent — Dealer never looks it up from Agent Deck. Omit it when changing `deckId` to clear the stored name |
| `name` | Yes | Display label |
| `defaultModel` / `defaultEffort` / `defaultBudget` | No | Session defaults (snapshotted) |
| `permissionPolicy` | No | Tighten-only capability overrides |

**Not agent concepts (NOT-149):** workspace root, selected playbooks, or free-form external-memory refs. Playbooks are chosen dynamically inside the pinned Deck. The GitHub repository lives on the **Issue**, not the Agent.

Built-in Claude, Cursor, and Codex agents ship with **no default Deck**. An agent's deck is set by an admin through box setup (`DEALER_AGENT_DECK` in agent-box `core/dealer-agents.sh`, which POSTs/PATCHes `/api/agents`) and is read-only on the Agents page, which shows the stored `deckName` or the deck UUID when no name was sent (NOT-1442). Dealer no longer reads Agent Deck's deck lists, so there is no deck picker in the UI.

## Muse Code developer sessions (trial)

NOT-181 lets an issue whose **developer** profile is `muse_code` run the ordinary Dev-review workflow: admission → worktree → `muse exec` → coordinator push → draft PR → Codex/Claude review. It is a supervised trial (PoC recommended "retry later", NOT-183); the operator opts in per issue by choosing the Muse developer profile. Dealer does not classify sensitivity — contributor-tier content may be used for product improvement, so pick non-sensitive tickets.

What a Muse session is, and is not:

- **Deck-bound via `agent-deck` MCP.** A Muse developer session is launched with the profile's deck (its `deckId`, the only Deck input) already equipped: the per-attempt settings configure exactly one required `agent-deck` server carrying the deck/workspace headers — no grant exists on this path (NOT-1392, NOT-1393). The prompt carries the standard developer bootstrap — `get_bound_deck` first, returned ID checked against the assigned deck, then required playbooks — and a wrong or missing ID stops the bootstrap before any task work. Health reports deck state for `muse_code` like other runtimes (missing/offline/refused), so a deck outage parks admission. The reviewer stays on its own profile — Muse cannot be a reviewer.
- **Pinned posture** (`muse-config-core.ts`): explicit model, approvals `never`, sandbox on with network `restricted`, web tools off, foreign personal context off, no Dealer model-step cap, `MUSE_NO_AUTO_UPDATE=1`.
- **Per-attempt config under the worktree.** Each attempt writes `<worktree>/.dealer-muse/<uuid>/{config,data}` (`0700`, kept out of git through `info/exclude`) holding `settings.json` (workflows, subagents and reminders off, exactly one required `agent-deck` MCP server with the assigned deck/workspace headers and no grant header) and a symlink to the operator's `auth.json` (never read or copied). `XDG_CONFIG_HOME`/`XDG_DATA_HOME` point there. The directory is removed after every attempt, including failed, timed-out and refused-to-start ones, once the session log has been read.
- **Usage and cost.** Tokens and the server-confirmed model exist only in Muse's on-disk session log; the spawn parses it. `usage_events` records `runtime = muse_code`, the model that actually ran (`usage_events.model`), wall-clock duration and the token counts — **null when Muse did not report them**. Cost is always null (Muse reports none). A run whose confirmed model differs from the pinned one is a failed session.
- **Logs.** The session log (`…-developer-<ts>.ndjson`) holds Claude/Cursor-shaped events derived from Muse's stream, so the usage extraction, result text and auth classifier read it unchanged (the usage cap comes from the parsed failure kind instead). Muse's untouched stdout is archived beside it as `….muse-raw.jsonl`.
- **Failures follow the existing paths.** High-confidence auth failure (saved login expired, rejected key, missing credentials) → live auth probe; still failing parks as `policy_escalation` with Muse remediation (no infra charge; resolve re-probes before resume). Probe passing allows one transient infra retry; a second high-confidence auth parks regardless. Consecutive auth parks cap at 3. Medium / unattributed auth keeps the generic infra retry. Usage cap → `usage_capped` deferral and a `muse_code` availability row (no reset time is observable, so the fallback cooldown applies). Wall-clock timeout → the ordinary timeout/infra path.
- **`cron_*` guard.** Muse cannot disable `cron_create`/`cron_list`/`cron_delete` (NOT-177). If a session's tool activity includes any of them the session is failed with reason `muse_cron_used` and the issue escalates to the operator (`policy_escalation`, no retry). The worktree is left as it was for inspection and nothing is pushed. **This detects after the fact; it does not prevent** — a job scheduled by the session could already have fired inside the process before it exited (the job store lives in the per-attempt data dir, which is deleted).

Out of scope: Muse as reviewer, MCP servers other than the single required `agent-deck` server, workflows and subagents, cancellation/resume beyond existing behaviour.

### Local smoke (opt-in, paid)

CI never calls Muse: the integration tests use a fake `muse` (`packages/server/src/coordinator/fixtures/fake-muse.mjs`, selected with `MUSE_CLI`). To check the real CLI once by hand, with `muse` installed and logged in:

```bash
npm run build -w @agent-dealer/shared
MUSE_SMOKE=1 npm run smoke:muse
```

It creates a throwaway git repo, runs one real `muse exec` developer session (asks for a one-line `hello.txt` commit), and prints wall time, confirmed model, usage and PASS/FAIL checks (exit 0, pinned model confirmed, no `cron_*`, file committed, worktree clean, per-attempt config removed). It starts a paid session and sends a synthetic prompt to Meta's contributor tier; without `MUSE_SMOKE=1` it refuses to run.

## Issue repository

At Issues create, the operator supplies a **GitHub repository URL** or `owner/repo` shorthand. Dealer stores the canonical identity `github.com/<owner>/<repo>`, clones/fetches under the execution root, and starts new workflows from the freshly fetched remote default branch. That resolved base is written back onto `issues.base_branch` (and the frozen task snapshot) so prompts, PR identity checks, and the Issues UI stay aligned. The create form's Base branch field is a seed/fallback for display and legacy local-path issues — managed clones overwrite it from `origin/HEAD` at first checkout.

Legacy issue rows that still hold a local filesystem path remain recoverable when that path still exists — Dealer will not guess a remote when `origin` cannot be resolved.

## Profile snapshot

When a worker session is created, the profile is frozen into `worker_sessions.profile_snapshot_json` without workspace, playbook lists, or external-memory refs. A later agent edit does not change in-flight sessions.

## CLI cwd vs temporal paths

| Concern | Path |
|---------|------|
| CLI `cwd` | Managed worktree under `execution/worktrees/...` (persisted on `worker_sessions.worktree_path`) |
| Document scratch | `~/.agent-dealer/.temporal/output/{runId}.md` |
| Runner logs | `~/.agent-dealer/.temporal/logs/` |

## Permissions (headless automation)

Permissions are explicit tools and paths — not category presets like "Artifact writer".

**Claude plan phase** (read-only): `Read`, `Glob`, `Grep`, Agent Deck MCP tools.

**Claude execute phase**: `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`, Agent Deck MCP tools, plus `--add-dir` for the temporal output directory.

**Cursor**: `--trust` (already applied).

**Codex plan / QA**: `codex exec --sandbox read-only` (never `danger-full-access` in managed flows).

**Codex execute**: `codex exec --sandbox workspace-write`; Agent Deck via Codex marketplace plugin when a deck is bound.

## Health checks

| Code | When |
|------|------|
| `deck_missing` | No `deckId` configured |
| `cli_missing` | Claude / Cursor / Codex / Muse CLI not installed |
| `runtime_auth` | Cursor, Codex or Muse Code not logged in / missing auth (Muse: no `META_API_KEY` and no saved `muse login`; an expired login is only seen at run time) |
| `runtime_unknown` | Muse Code probe failed for a reason no capture explains — reported, not guessed |
| `cursor_keychain` | Cursor macOS keychain stuck (`errSecDuplicateItem`) — see [TROUBLESHOOTING.md](./TROUBLESHOOTING.md#cursor-macos-keychain-auth) |
| `deck_offline` | Agent has deck but Agent Deck API unreachable |
| `deck_refused` | The most recent Runner job for the agent's current deck was refused by Runner (`deck_bind_failed` or `deck_key_missing`); the message carries Runner's code and reason. Clears when a later Runner job for that agent and deck starts successfully, or when the agent's `deckId` changes. An agent with no Runner jobs yet has no `deck_refused` issue (NOT-1442) |

## P2 (documented, not yet implemented)

See prior notes on deliverable templates and vault placement.
