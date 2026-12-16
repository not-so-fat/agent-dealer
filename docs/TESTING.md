# Testing

How the automated suite is run, what it may cost, and the rules that keep
it fast and trustworthy. Isolation mechanics (Deck sentinels, scratch
roots, HOME/tmux ownership) live in [TEST_ISOLATION.md](TEST_ISOLATION.md);
workflow triggers and the baseline-failure gate live in [CI.md](CI.md).
This file owns budgets and authoring rules.

## Entry points

| Command | What runs |
| --- | --- |
| `npm run test:unit` | Builds `@agent-dealer/shared` (skippable, below), then every `*.test.ts` under `packages/` + `scripts/ci-visual/` via `scripts/run-test-suite.mjs`, then the web workspace tests via `scripts/run-workspace-tests.mjs`. |
| `npm test -w @agent-dealer/server -- <token>` | Matching server test files only, same isolation. |
| `node --import ./scripts/test/preload.mjs --import tsx --test <file>` | One file, supported direct command. Anything without the preload is not a supported entry point (the fail-closed guard in `deck-isolation.ts` still applies). |

Both runners spawn `node --test` with an explicit
`--test-concurrency` (default: `os.availableParallelism()`; override with
`AGENT_DEALER_TEST_CONCURRENCY`). Files run in parallel child processes;
tests inside one file run sequentially against that file's single
database and fixtures. Both runners also attach the per-file timing
reporter (`scripts/test/per-file-timing-reporter.mjs`, alongside the
default spec reporter on stdout; opt out locally with
`AGENT_DEALER_TEST_NO_FILE_TIMING=1`), so every CI Unit tests log ends
with `[agent-dealer] per-file <wall>s <file> tests=… pass=… fail=…
testTime=<tests-only>s` lines, slowest first, followed by one
`[agent-dealer] suite-summary files=… tests=… pass=… fail=… summed=…s`
line per suite. The CI Unit tests step echoes both suite-summary lines
and fails a green run under the count floors (server suite ≥ 2963
tests, web suite ≥ 347 tests; the main inventory at a21b3ab, including
NOT-1059/NOT-1081/NOT-1087), so silently dropped tests — including
tests a stale branch never picked up from main — cannot pass as a
speedup. Update the floors only when a test removal was approved
under the per-ticket budget below.

The server-suite runner loads TypeScript with Node's native
`--experimental-transform-types` plus a `.js`→`.ts` resolve hook
(`scripts/test/ts-native-*.mjs`) instead of tsx: this suite has no
`.tsx`/JSX imports, tsx child startup is per-file summed work, and
measured under parallel contention tsx children roughly double file
walls (NOT-1085 local A/B, identical tree and counts: full-suite wall
183.4s → 93.9s, summed per-file walls 732.1s → 375.1s). The web
workspace runner keeps tsx for its `.tsx` tests. The runner probes the
running node for `--experimental-transform-types` support
(`scripts/test/native-ts-support.mjs`) and falls back to tsx
automatically when it is absent (Node 20/21, which this repo still
supports via `engines`); `AGENT_DEALER_TEST_NO_NATIVE_TS=1` forces the
tsx fallback on any Node.

`AGENT_DEALER_SKIP_SHARED_BUILD=1 npm run test:unit` skips the shared
rebuild. CI sets it because the Build step already built shared; local
runs without it still build first.

## Time budgets

- **Ready end-to-end ≤ 4 minutes**: from a PR becoming ready to all
  required checks reporting. This is the budget the merge path waits on,
  so suite growth is visible there immediately.
- **Unit tests step target ≤ 140s** in the `verify` job (server +
  ci-visual + web), enforced by the step itself: it prints the elapsed
  seconds and fails a green run that exceeds 140s. Baseline when the
  budget work started (2026-12-15): median 183.5s across the last 12
  green PR runs. NOT-1085 (timer-leak fixes, native TS loader, one more
  concurrent file) brought it to 144s on CI (run 49759399903), and the
  budget was set to that measured reality plus a few seconds of
  headroom; the original 90s target did not hold on the 4-vCPU runner,
  which is now CPU-bound (summed per-file wall ÷ 4 ≈ step wall).
  NOT-1117 (shared fixtures in the five heaviest files, below) lowered
  it to 140s: pre-change CI measured 144s Unit on [PR run
  49791789124](https://github.com/not-so-fat/agent-dealer/actions/runs/49791789124)
  but 90s on [main run
  49792712368](https://github.com/not-so-fat/agent-dealer/actions/runs/49792712368),
  so like-for-like runner variance — not the fixture saving alone —
  sets the headroom. The enforcing step fails loudly (and still prints
  the per-file profile) if a slow runner exceeds it; raise the budget
  only with a new measurement. Head evidence for this budget is the
  pushed head's own CI log (see the NOT-1117 measurement note under
  rule 3 below): a green run under 140s/175s proves the head held
  them within those bounds only — it is not a substitute for the
  actual durations, suite counts, or per-file profile, which must be
  extracted from that run's log and linked in the PR body after the
  push (a commit cannot link its own CI run). No actual head
  durations are transcribed here: retrieval was attempted again in
  repair round 3 from this sandbox and remains blocked (no network
  or DNS; `gh` reports not logged into any GitHub host), so the
  exact-head run URL and its extracted durations, suite counts, and
  per-file profile must be linked in the PR body after the
  coordinator pushes this head, using the extraction command in the
  measurement note below.
- **Whole `verify` job ≤ 175s** (install + version check + build + unit
  + boot gate), enforced by the job's final step: it prints
  `Verify job duration: <seconds>s (budget 175s)` measured from its
  first step and fails a green run over budget. Baseline median was
  233s; after NOT-1085 the job is about 177s (32s before the Unit step
  + 144s Unit + ~1s boot gate), so 175s is the 140s Unit budget plus
  that fixed (~35s) overhead. The same NOT-1117 variance note applies:
  pre-change CI measured 178s Verify on [PR run
  49791789124](https://github.com/not-so-fat/agent-dealer/actions/runs/49791789124)
  versus 121s on [main run
  49792712368](https://github.com/not-so-fat/agent-dealer/actions/runs/49792712368).
  There is no separate Type check
  step in CI: every workspace build already runs `tsc` over the same
  program (and fails on type errors), so a second typecheck pass was
  pure re-checking (~12s on CI; `npm run typecheck` remains the local
  entry point).
- A budget- or count-only failure of the Unit step does **not** run
  "Verify baseline failures" (that step re-runs failing tests against
  the merge-base, which is meaningless when every test passed).

A change that pushes a budget over target needs its cost named in the
PR body, not discovered by the next dozen PRs.

## Where heavy checks live

- **`verify` (every non-docs PR + every main push)**: version
  consistency (`npm run release:check`, cheap JSON-only), unit/
  integration suite, plus the boot gate (server starts, `/health`
  answers). This is the only gate that runs everywhere, so it stays
  on a short budget.
- **Visual (UI-touching PRs and main pushes touching its paths only)**:
  Playwright screenshots against head and base. The `paths` filter in
  `.github/workflows/visual.yml` is load-bearing — do not broaden it.
  A PR that touches none of `apps/web/**`, `packages/shared/**`,
  `ui-screenshots.json`, `scripts/ci-visual/**`, or the workflow itself
  must not pay for a browser.
- **Release checks, split by cost**: `npm run release:check` itself
  (`node scripts/release.mjs check` — `versionProblems()` only:
  manifest/internal-pin/lockfile version agreement, reads JSON, no
  build, no network, no `build:release`) runs in `verify`
  (`.github/workflows/ci.yml` "Version consistency" step) and again
  in the `release.yml` publish job. Despite the name it is not
  release-path-only. The heavy release work is separate commands
  that `check` never runs — `npm run build:release`, install smoke,
  the pre-publish guard, staging and publishing — and those live
  only on the release path (`release.yml`, `release:prepare`),
  never in `verify`.

## Fixture reuse rules

Per-file setup is the suite's main cost (server boot, scratch home,
SQLite migrate, git fixture repos). Rules, in order:

1. **Build once per file, copy per test.** Expensive immutable state —
   a migrated database, a fixture git repository — is prepared once in
   a `before()` hook and copied (or safely mutated per test with unique
   issue/session ids), never rebuilt per test.
2. **Share the scratch home and database per file.** One
   `AGENT_DEALER_HOME` + one `migrate()` per file; `beforeEach` deletes
   rows instead of re-migrating. Measured `migrate()` on a fresh DB is
   ~31ms, so a cross-process template database is not worth the risk —
   re-measure before proposing one.
3. **Reuse the file's git repo/remote.** The slow coordinator files
   already build one repo + bare origin per file; keep it that way.
   Per-test clones only where the test's subject is the clone itself.
   NOT-1117 applied rules 1–3 to the five heaviest files by building
   immutable repo/remote/clone templates once per file and copying
   them per test (`fs.cpSync` + one `remote set-url`/`fetch` spawn,
   replacing clone+config or init/commit/bare/push sequences):
   `developer-effect.test.ts` (iso pairs + main clones),
   `reviewer-effect.test.ts` (race clone + shared agent pair),
   `git-worktree.test.ts` (iso pairs + lease `other` clones),
   `auto-merge.integration.test.ts` (NOT-310 and sibling
   origin/local pairs), and `direct-start-liveness.integration.test.ts`
   (one shared `tsx` server A for the two multi-server cases). Every
   test still runs its subject git/worktree/lifecycle operations for
   real on its own copy, cleaned up by the test's existing
   `try/finally`/`t.after` (or scratch teardown) even on failure.
   Local sequential direct-run walls (tsx loader, this is a
   before/after of the same machine, not CI): git-worktree 24.8s →
   19.1s, reviewer-effect 17.6s → 15.2s, auto-merge 13.1s → 11.0s,
   developer-effect 32.2s → 33.6s (neutral uncontended — its setup
   spawns are ~3% of the file wall; the saving is ~45 fewer spawns
   under CI parallel contention). Test counts unchanged
   (87/34/53/75/5); the four runnable files also pass together twice
   and as single filtered tests (no order dependence — main-clone
   copies fetch+reset to current `origin/main`).
   NOT-1117 measurement note (repair round 3, base `eba700c` vs
   head; 4-core sandbox host under heavy shared load — load
   average 8.5→17.8 during the head runs and 17.5→27.6 during the
   base runs, so absolute walls run roughly 2× the quieter
   repair-round-2 host below; supported direct command with the
   skip-health envs `test:unit` sets, `./scripts/test/preload.mjs`
   + tsx loader, per-file reporter, `--test-concurrency=4` =
   `availableParallelism`). Independently, per-file reporter
   walls base → head with identical counts: developer-effect
   64.1s → 62.9s (87 pass), reviewer-effect 26.2s → 29.8s (34),
   git-worktree 30.3s → 26.2s (53), auto-merge 32.0s → 20.9s (75),
   direct-start-liveness 2.1s → 1.5s (5 tests, 0 pass — see
   blocker below). Together, all five files twice each at
   concurrency 4: base summed per-file walls 295.9s/292.4s (wall
   105s/108s), head 238.9s/199.3s (wall 84s/85s), 254 tests /
   249 pass / 5 fail on every run — the 5 failures are
   direct-start-liveness `listen EPERM` at its fixture listener,
   identical at base, so a pre-existing sandbox blocker, not a
   regression. No test processes remained after any run
   (`pgrep -x node` empty), no suite scratch roots remained under
   TMPDIR (0 before and after), and `git status` was clean after
   restoring the head files (identical counts independently and
   in both together runs, so no order dependence). Round 2 on a
   quieter host measured independently developer-effect
   36.6s → 30.5s, reviewer-effect 13.3s → 15.0s, git-worktree
   13.1s → 13.4s, auto-merge 11.6s → 13.9s, direct-start-liveness
   0.8s → 0.9s; four runnable files together twice at base summed
   206.7s/148.9s (wall 71s/50s) vs head 125.4s/171.4s (wall
   44s/62s), 249/249 both sides; all five together once at base
   summed 111.7s (wall 42s) vs head 214.4s (wall 82s),
   254/249/5 both sides. The earliest repair round measured the
   same four-file together runs at base 84.2s/102.3s vs head
   82.3s/95.8s summed (wall 33s/38s vs 33s/37s), also 249/249.
   Successive same-tree together runs swing by tens of percent
   with host load (round-3 head summed 238.9s → 199.3s
   back-to-back; round 2 head swung 125.4s → 171.4s → 214.4s as
   load rose), and base ran under higher load than head in round
   3, so no local base→head delta is claimed from round-3 walls
   alone. The CI full-suite profile (4-vCPU contention across
   ~3000 server tests) remains the authoritative after-profile,
   and the pre-change CI pair above (144s/178s slow runner vs
   90s/121s main) is the variance the 140s/175s budgets must
   survive.
   Two local blockers bound what this sandbox can prove, both
   reproduced identically on base and head in round 3:
   `npm run test:unit` exits 1 before any test at the Deck
   sentinel bind (head: exit 1 in 10s; base: exit 1 in 7s; both
   `Production Deck port sentinel could not bind
   [127.0.0.1]:1111 (api): EPERM`), and `direct-start-liveness`
   fails the same way at its own listener — so full-suite
   server/web counts (floors 2963/347, enforced in-step) and the
   direct-start file's green/red are evidenced by the pushed
   head's CI run, not locally. Exact-head CI retrieval was
   attempted again in round 3 and is blocked (no network or DNS;
   `gh` reports not logged into any GitHub host), so no
   exact-head run URL or actual durations/counts are claimed
   here, and treating a green status as timing evidence would
   only prove Unit ≤140s and Verify ≤175s. A commit cannot link
   its own CI run (this round's head does not exist until the
   coordinator pushes it): after push, link the head's verify
   run in the PR body and extract its evidence with
   `gh run view <run-id> --log | grep '\[agent-dealer\]'`
   (per-file lines, both suite-summary lines,
   `Unit tests step duration`, `Verify job duration`), plus
   `gh run view <run-id>` for the job durations. The
   shared-server teardown repair (recorded-pid assertion at the
   actual first stop, via `stopSharedServer()`) was covered in
   earlier repair rounds by server typecheck plus a
   double-stop/missing-marker probe; its in-file execution proof
   is the head CI run above, and server typecheck is re-run on
   this round's exact tree before handoff.
4. **Poll the real condition; never sleep a fixed duration** to wait
   for async work. Poll every ~10ms with a generous, loud deadline
   (NOT-172 sampler tests in `developer-checkpoint.test.ts`). A fixed
   sleep both wastes the common case and flakes under load.
5. **Clear deadline timers when the raced work settles.** A leaked
   `setTimeout` from `Promise.race` keeps the test process alive for
   its full duration after every test has passed (fixed in
   `outbound-delivery.ts`, `reflect-authority.ts`, `agent-health.ts`
   under NOT-1085; the correct pattern already existed in
   `agent-deck-bind.ts` and `reviewer-browser-probe.ts`). Likewise,
   release stdio pipes + child handles when a spawn times out.
6. **No `--test-force-exit`.** Measured: it exits test files mid-suite
   at random points (routing.test.ts: 67 tests → 40–55), silently
   dropping tests while reporting green. Fix leaked handles at the
   source instead.
7. **Per-child startup is setup cost too.** Every test file pays its
   loader + import graph at spawn; the per-file reporter's wall vs
   `testTime` gap is that cost. Use the lightest loader that loads the
   suite (native transform-types for `.ts`-only suites; tsx only where
   JSX or tsx-specific resolution is needed).

## No wall-clock or ordering dependence

- **Fake clocks for logic, real polling for conditions.** Time-based
  policy (budgets, windows, deadlines) is tested with injected/virtual
  clocks or shortened test-only intervals, never by waiting out
  production durations. Waiting for an observable condition (a
  checkpoint row, a port answering) polls that condition.
- **Isolated scratch roots.** Every run gets its own suite scratch root
  (see TEST_ISOLATION.md R4); fixtures allocate under it via
  `allocateFixtureDir()`. Nothing may depend on another file's
  leftovers, the shared `/tmp` layout, or execution order — files run
  concurrently and in unspecified order.
- **No shared ports.** Fixtures bind ephemeral ports (`listen(0)`) or
  ports derived from their scratch root. The only fixed ports in play
  are the production Deck sentinels (1110/1111), which exist to prove
  nothing connected to them. A test that needs a specific port must
  derive it the way the liveness tests do (same home, deliberate race),
  never hardcode a shared one.
- **Unique identities per test.** Issue ids, branch names, session ids,
  and agent names are unique per test within the shared per-file
  database/repo, so parallel files and repeated tests cannot collide
  through global-FIFO or branch-name lookups.
- **Timeouts are bounds, not expectations.** A test may assert that
  something is *bounded by* a timeout; it must not pass only when the
  full timeout elapses. Raising a timeout to make a slow test pass is
  a budget change and needs the same approval as adding a test.

## Per-ticket test budget

- **Default: +0 new scenarios per ticket.** Most changes are covered
  by existing tests; prove it by naming the covering test(s) in the PR.
- **Without Yusuke's approval, one ticket may add at most one new
  logical scenario and ≤ 2s of added suite time.** Anything beyond
  that (new suites/files, more scenarios, timeout increases, or moving
  a test out of the `verify` run) needs explicit approval recorded on
  the Linear ticket first.
- **Reviewers requesting a test must name the plausible failure** it
  catches and the nearest existing test that almost covers it. "Add a
  test for this" without a failure mode is not actionable feedback.
- **Deleting, skipping, or weakening a test** requires the same
  approval list. Speedups come from setup, polling, build reuse, and
  parallelism — never from coverage. A speedup PR states its
  before/after per-file timings and test counts in the PR body.

## Profiling before optimizing

When the suite slows down, profile per file before changing anything.
Every runner-attached run already prints the profile: the
`[agent-dealer] per-file` lines give each file's wall duration (child
spawn → exit, including loader startup and any post-test hang) next to
`testTime` (tests only), so wall ≫ testTime means startup, leaked
handles, or fixed waits (rules 4–6 above) and wall ≈ testTime means
real work — usually git or process spawns inside the code under test,
which fixture reuse (rules 1–3) is the only safe lever for. For one
file, run the supported direct command with
`--test-reporter=$PWD/scripts/test/per-file-timing-reporter.mjs
--test-reporter-destination=stdout` added, or compare against
`--test-reporter=tap` durations. Note the summed per-file walls are the
suite's total work: at concurrency *n* the step wall is roughly
max(longest file, summed ÷ *n*), and heavyweight per-child loaders
(tsx in a `.ts`-only suite) inflate every file's wall under contention
— prefer the lightest loader that loads the suite. The CI log's
per-file lines for a head are the authoritative after-profile for
that head; local runs are for finding the lever, not for quoting
against CI. To extract a head's profile from its verify run:
`gh run view <run-id> --log | grep '\[agent-dealer\] per-file'`
(the first 15 lines are the 15 slowest files; the two
`suite-summary` lines and the `Unit tests step duration` /
`Verify job duration` echoes are the count and budget evidence, all
enforced in-step so a green check already proves them).
