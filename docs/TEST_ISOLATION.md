# Dealer test isolation (NOT-802)

Automated tests must never touch the operator's live state:

- real tmux (`/tmp/tmux-1001/default`),
- real Deck ports 1110/1111,
- real `~/.agent-deck` or `~/leaders`,
- the operator HOME at all (dotenv/auth/config canaries prove it).

Existing scratch under `~/work/tmp` is out of scope for deletion — cleanup
applies only to artifacts owned by new runs.

## The single guard

Every automated entry point routes through `applyDealerTestIsolation()` in
`scripts/test/test-isolation.mjs` (via `scripts/test/preload.mjs`):

| Entry point | How it guards |
|---|---|
| `npm run test:unit` | `scripts/run-test-suite.mjs` applies the guard, binds production-port sentinels, runs `node --test` with the preload, asserts the sentinels stayed quiet, then removes the suite scratch root. |
| `npm test -w <workspace> -- <token>` | `scripts/run-workspace-tests.mjs` — same guard, same sentinels, same teardown. |
| Supported direct command | `node --import scripts/test/preload.mjs --import tsx --test <file>` — the preload applies the same guard in-process. |
| Baseline verifier | `scripts/verify-baseline-failures.sh` runs every file with the preload from the script's own tree, so a baseline without the guard is still isolated. Two test hooks let the R1 acceptance run the real script against a fixture repository: `AGENT_DEALER_VERIFY_BASELINE_ROOT` (checkout to verify) and `AGENT_DEALER_VERIFY_BASELINE_SETUP` (baseline worktree setup instead of `npm ci`). |
| Suite narrowing hook | `AGENT_DEALER_TEST_SUITE_ONLY` (path-delimiter separated files) replaces the file list of `scripts/run-test-suite.mjs` and `scripts/run-workspace-tests.mjs`, with a printed warning, so the R1 acceptance runs the real `npm run test:unit` (shared build, suite runner, web workspace runner) on a probe. Never set it in CI. |

A direct `npx tsx --test <file>` without the preload is NOT a supported entry
point — and it is still guarded fail-closed: the TypeScript guard
(`packages/server/src/test-support/deck-isolation.ts`) enforces whenever
`NODE_ENV=test`, even without the isolation flag.

## What the guard does (R1–R4)

**R1 — Deck isolation.** Ambient Deck URLs are stripped to the suite default
(`http://127.0.0.1:42221`, MCP = API − 1); only declared test-owned endpoints
are permitted — either suite default, an `AGENT_DEALER_TEST_ALLOWED_DECK_URLS`
entry, or `registerTestOwnedDeckUrl()` (e.g. `startEphemeralDeck()`, which
registers before asserting). Loopback fixtures need the same declaration as any
other host: there is no implicit loopback allow, and a redirect to an
undeclared localhost service is refused before connecting. Subprocess Deck
ports are pinned to `0` (unreachable). Inherited
`AGENT_DEALER_TEST_ISOLATION` never skips the guard, and
`AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS` is ignored everywhere (the
preload still deletes it). A test that needs the read-only production-default
escape hatch calls `optInProductionDeckEndpointsForThisProcess()` in its own
body; that in-process flag cannot be inherited, so a direct command without the
preload (guarded through `NODE_ENV=test`) never trusts a parent's opt-in. Every Deck fetch,
including the playbooks route, goes through `fetchDeckAllowed()`, which
re-checks every redirect hop.

The runners' production-port sentinel records stray connections in the file
named by `AGENT_DEALER_PRODUCTION_SENTINEL_LOG`. Under `npm run test:unit` the
sentinel already holds 1111/1110, so the R1 integration acceptance (and any
nested runner it drives) attaches to that log instead of skipping. Attaching
requires the log's recorded owner to be a live ancestor process that itself
holds all four listeners (socket inodes from `/proc/net/tcp{,6}` against the
owner's fds on Linux, `lsof` elsewhere; unverifiable means no attach), so an
inherited or forged value can never make another program's listener count as
a sentinel; without one the proof skips loudly. When the ports are held by a
foreign listener (typically the live production Deck on an operator host),
`startProductionPortSentinel` sets `AGENT_DEALER_PRODUCTION_PORT_SENTINEL_BLOCKED=1`,
logs a warning, and the runners skip the end-of-run isolation assertion — they
never tell workers to stop Agent Deck.

**Worker sandbox (NOT-1168).** `spawnCli` with `sessionId` sets
`AGENT_DEALER_WORKER_SANDBOX=1`, prepends `packages/server/worker-bin` to
`PATH`, and sets `BASH_ENV` to `worker-bin/bash-env-guard.sh` so bash builtins
(`kill`, `pkill`, `fuser`) route through guarded shims before signaling
production Deck listeners on 1110/1111. Detection also treats
`TMPDIR`/`TMP` containing `/agent-dealer-session-` as a worker sandbox.

**R2 — HOME isolation.** The suite owns `HOME`, `XDG_*`, `AGENT_DEALER_HOME`,
`AGENT_DECK_HOME`, `CODEX_HOME`, `CURSOR_INDIVIDUAL_HOME`, and
`CLAUDE_MCP_CONFIG` (see `scripts/test/test-home.mjs` and
`test-support/suite-home.ts`), all mode 0700 regardless of umask. Live Muse
probes require an explicit `AGENT_DEALER_MUSE_PROBE_ENDPOINT` pointing at an
isolated stand-in `muse` binary under the suite root — the probe spawns exactly
that binary, never the ambient one (`test:unit` sets
`AGENT_DEALER_SKIP_LIVE_PROBE=1` to skip without spawning). Reusable fixture
templates use the `42221`/`42220` placeholder; `scripts/muse-smoke.mts` is the
separate intentional live-smoke configuration and requires an explicit
`MUSE_SMOKE_AGENT_DECK_URL`.

**R3 — tmux isolation.** Inherited `TMUX`/`TMUX_PANE` selection is cleared and
`TMUX_TMPDIR` is pinned to the suite. Fixtures that invoke tmux use an
explicit suite-owned `-S` socket from `test-support/tmux-fixture.ts` and
terminate via `killTmuxFixture()`, which removes the socket after the server
is gone. Process cleanup stays tied to the fixture session (scratch-root TMPDIR
scan, daemonized servers included).

**R4 — scratch lifecycle.** Fixtures allocate via `allocateFixtureDir()` under
the suite root. A per-file root nested inside a suite root is named
`adt-<pid>` instead of `agent-dealer-test-<pid>`. That keeps tsx's IPC socket
(`$TMPDIR/tsx-<uid>/<pid>.pipe`) under the 104-byte Unix socket path limit
with a macOS TMPDIR; two full-length levels exceed it, and every tsx child
fails with EADDRINUSE. A root is nested only when TMPDIR is the inherited
`AGENT_DEALER_TEST_SCRATCH_ROOT` and carries the suite marker. A supplied
TMPDIR that merely shares the name is treated as a top-level parent, so it
gets the full prefix and crash recovery still finds it. Roots are always
created fresh; an existing directory is never adopted. A very long supplied
TMPDIR can still push tsx's socket past the limit. That is a property of
the host's TMPDIR, the same as without the suite, and the fix is a shorter
TMPDIR (recorded decision). Teardown runs after success, failure, and catchable
interruption, after child processes stop: the runners forward SIGTERM/SIGINT
to the whole test tree (child + group + TMPDIR/ppid scan, daemonized survivors
included) and resolve only after the tree stops. Preload-only entry points
(direct command, baseline verifier) remove exactly the root they allocated, but
only after stopping every process that belongs to it (TMPDIR/ppid scan,
`setsid` daemons included; SIGKILL after a grace; zombies count as stopped).
That stop is synchronous and runs from both the SIGTERM/SIGINT handlers and the
`exit` handler. A `node --test` orchestrator does not load the preload itself:
on SIGTERM it forwards the signal to its per-file children and exits, and each
child stops its own tree before removing its root. The stop retains every
process identity it observes until that process exits and rescans (children of
every known member) while it waits. If anything is still alive at the end, the
root is kept, not removed: the survivors' identities go to `.survivors.json`,
a warning is printed, and the runners exit non-zero.

Limit (recorded decision): membership is TMPDIR/TMP/TEMP env plus ppid ancestry.
A process that re-sets its temp env, detaches, and whose parent exits before
any scan sees it cannot be attributed without kernel containment (cgroups or a
pid namespace). That is out of scope for the suite runner.

Roots abandoned by uncatchable interruptions, or kept for survivors, are
reclaimed at the next suite start by ownership-checked
`recoverAbandonedTestScratch()`. The checks are: `agent-dealer-test-*` prefix,
real directory, same uid, dead marker pid (or old and unmarked), and never the
live run's own root. In addition, no recorded survivor may still be running
(unreadable records keep the root), and on Linux no process may have its temp
env inside the root. Process identity is the /proc start time; elsewhere it is
ps `lstart` plus the command line. Active suites, unrelated
directories, and historical `dealer-*` leftovers always survive.
`AGENT_DEALER_KEEP_TEST_SCRATCH=1` preserves everything for debugging.

## Acceptance tests

- R1: `packages/server/src/test-support/deck-guard-acceptance.test.ts`
- R2: `packages/server/src/test-support/suite-home-acceptance.test.ts`
- R3: `packages/server/src/test-support/tmux-isolation-acceptance.test.ts`
- R4: `packages/server/src/test-support/fixture-scratch-acceptance.test.ts`

The `[integration]` halves need loopback `listen()` (R1) or a tmux server
(R3); they skip loudly where the sandbox forbids those and CI runs them fully.
