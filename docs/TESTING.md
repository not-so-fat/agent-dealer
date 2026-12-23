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

`AGENT_DEALER_SKIP_SERVER_BUILD=1 npm test -w @agent-dealer/server`
skips the server workspace rebuild when `dist/` is already current (CI
Build step, or a prior `npm run build -w @agent-dealer/server`).
Worker-bin shims import `../dist`; without a build they fail fast.

## Time budgets

**Budgets are speed targets, not gates (owner, 2026-12-22).** An overrun
emits a GitHub `::warning::` annotation and a job-summary note (the Unit
step names its five slowest files) and never fails a run whose tests
passed. Only failing tests, the test-count floors, the boot gate or the
job `timeout-minutes: 30` hang guard turn `verify` red. Where the history
below says "fails" or "enforced", read "warns" from 2026-12-22 on.

- **Ready end-to-end ≤ 4 minutes**: from a PR becoming ready to all
  required checks reporting. This is the budget the merge path waits on,
  so suite growth is visible there immediately.
- **Unit tests step target ≤ 182s** in the `verify` job (server +
  ci-visual + web), reported by the step itself: it prints the elapsed
  seconds and warns (never fails) when a run exceeds 182s. Baseline when the
  budget work started (2026-12-15): median 183.5s across the last 12
  green PR runs. NOT-1085 (timer-leak fixes, native TS loader, one more
  concurrent file) brought it to 144s on CI (run 49759399903), and the
  budget was set to that measured reality plus a few seconds of
  headroom; the original 90s target did not hold on the 4-vCPU runner,
  which is now CPU-bound (summed per-file wall ÷ 4 ≈ step wall).
  NOT-1117 (shared fixtures in the five heaviest files, rule 3 below)
  lowered it to 149s. A first cut to 140s failed on a slow runner
  (main run 49902495378: 141s, all tests green). The measured runner
  variance in the NOT-1117 timing table below sets the headroom, not
  the fixture saving. The step warns loudly (and still prints the per-file
  profile) when a slow runner exceeds it. Change the budget only with
  a new measurement.
- **Whole `verify` job ≤ 224s** (install + version check + build + unit
  + boot gate), reported by the job's final step: it prints
  `Verify job duration: <seconds>s (budget 224s)` measured from its
  first step and warns (never fails) when over budget. Baseline median was
  233s; after NOT-1085 the job was about 177s (32s before the Unit step
  + 144s Unit + ~1s boot gate), so 189s was the 149s Unit budget plus
  that fixed (~35s) overhead, capped below the former 190s (NOT-1117
  timing table below). Both limits were restored to a 20% margin over
  the measured p90 on 2026-12-20 (next paragraph).
  There is no separate Type check
  step in CI: every workspace build already runs `tsc` over the same
  program (and fails on type errors), so a second typecheck pass was
  pure re-checking (~12s on CI; `npm run typecheck` remains the local
  entry point).
  **2026-12-20 margin restoration (ledger
  `2026-12-20-dealer-ci-budget-margin`).** The 149s/189s limits stopped
  holding: PR [#337](https://github.com/not-so-fat/agent-dealer/pull/337)
  (NOT-1336) failed green-but-over-budget twice (Unit 165s then 151s vs
  149s; Verify 202s then 185s vs 189s; `fail=0` both attempts). The
  sample below is the most recent 16 success/timing-failure CI runs
  through 50714303831 (Unit = "Unit tests step duration", Verify = job
  duration), pooled across main (7) and PR (9) events.
  [50710423169](https://github.com/not-so-fat/agent-dealer/actions/runs/50710423169)
  is excluded: it is an actual test failure with baseline work, not a
  timing sample (a failed Unit may also omit the boot gate, so its
  Verify duration is not comparable). Nearest-rank p90 is the 15th of
  16 sorted values: **151s Unit / 186s Verify**, leaving −2s/+3s under
  the old limits. New limits are the smallest integers at ≥20% over
  p90: `ceil(1.20 × 151) = 182s` Unit and `ceil(1.20 × 186) = 224s`
  Verify (+31s/+38s over p90). Both PR #337 attempts fit the new
  limits (165s/202s and 151s/185s), as does every sample run (maxima
  165s/202s). Verify-minus-Unit overhead across the 16 runs is
  24–39s (median 30.5s, mean 31.2s): checkout/setup, `npm ci`, version
  check and build before Unit, plus the `/health` boot gate after —
  so the 224s − 182s = 42s gap covers the largest observed overhead.
  Medians are 126s Unit / 156s Verify; typical runs still finish far
  under the limits, and the limits bind only slow-runner tails.

  | Run | Event | Unit | Verify |
  | --- | --- | --- | --- |
  | [50588305307](https://github.com/not-so-fat/agent-dealer/actions/runs/50588305307) | main | 127s | 158s |
  | [50611436644](https://github.com/not-so-fat/agent-dealer/actions/runs/50611436644) | main | 147s | 186s |
  | [50623518889](https://github.com/not-so-fat/agent-dealer/actions/runs/50623518889) | main | 91s | 118s |
  | [50631760463](https://github.com/not-so-fat/agent-dealer/actions/runs/50631760463) | main | 110s | 134s |
  | [50704249280](https://github.com/not-so-fat/agent-dealer/actions/runs/50704249280) | main | 144s | 180s |
  | [50706005203](https://github.com/not-so-fat/agent-dealer/actions/runs/50706005203) | main | 113s | 140s |
  | [50712243112](https://github.com/not-so-fat/agent-dealer/actions/runs/50712243112) | main | 90s | 118s |
  | [50587313538](https://github.com/not-so-fat/agent-dealer/actions/runs/50587313538) | PR | 145s | 178s |
  | [50611095533](https://github.com/not-so-fat/agent-dealer/actions/runs/50611095533) | PR | 115s | 143s |
  | [50623197277](https://github.com/not-so-fat/agent-dealer/actions/runs/50623197277) | PR | 116s | 143s |
  | [50631368138](https://github.com/not-so-fat/agent-dealer/actions/runs/50631368138) | PR | 143s | 176s |
  | [50703950749](https://github.com/not-so-fat/agent-dealer/actions/runs/50703950749) | PR | 94s | 124s |
  | [50705585077](https://github.com/not-so-fat/agent-dealer/actions/runs/50705585077) | PR | 147s | 183s |
  | [50711597575](https://github.com/not-so-fat/agent-dealer/actions/runs/50711597575) | PR (#337) | 165s | 202s |
  | [50711859720](https://github.com/not-so-fat/agent-dealer/actions/runs/50711859720) | PR | 125s | 154s |
  | [50714303831](https://github.com/not-so-fat/agent-dealer/actions/runs/50714303831) | PR (#337) | 151s | 185s |

  Performance work considered before raising the limits: file
  concurrency already defaults to `os.availableParallelism()` (4 on
  the CI runner) and the suite is CPU-bound (summed per-file wall ÷ 4
  ≈ step wall), so more concurrency cannot help and less would slow
  it; the native transform-types loader, build reuse
  (`AGENT_DEALER_SKIP_*_BUILD`, no separate typecheck step) and the
  NOT-1117 fixture sharing in the five heaviest files are already in,
  with small CI savings (summed five files 163.5s → 154.2s on slow
  runners) dwarfed by the 90s → 165s runner spread above. Running the
  server and web suites concurrently was rejected: each runner
  already expands to 4 files, so overlap would oversubscribe the
  4 cores and contend on the port sentinels/scratch roots. No lower
  limit is claimed without optimized measurements showing the same
  20% margin, so the finite 182s/224s limits stand until a paired
  before/after profile proves a saving.
- **Boundary probes for the 182s/224s budgets** (replayable, no network,
  no servers, no sleeps; ~0.3s total). `scripts/probe-ci-budgets.sh`
  extracts the actual `run:` blocks from `ci.yml` and executes them
  with stubbed `date`/`npm`/`git`, so the assertions exercise the
  workflow's own comparisons. Exact commands:

  ```bash
  bash scripts/probe-ci-budgets.sh limits-pin          # ci.yml limits == 182/224
  bash scripts/probe-ci-budgets.sh unit-limit          # 182s green -> exit 0
  bash scripts/probe-ci-budgets.sh unit-over           # 183s green -> exit 0, ::warning:: names 182s limit + slowest files, summary note
  bash scripts/probe-ci-budgets.sh unit-over-and-failing # 183s + npm exit 1 -> nonzero (tests still gate)
  bash scripts/probe-ci-budgets.sh unit-failure        # npm exit 1 -> nonzero + tests_failed=true
  bash scripts/probe-ci-budgets.sh unit-count-floor    # 2962 server / 346 web -> nonzero
  bash scripts/probe-ci-budgets.sh verify-limit        # 224s -> exit 0
  bash scripts/probe-ci-budgets.sh verify-over         # 225s -> exit 0, ::warning:: names 224s limit, summary note
  bash scripts/probe-ci-budgets.sh verify-missing-start # no start file -> exit 0 with a warning
  bash scripts/probe-ci-budgets.sh changes-workflow    # .github/* -> code=true; docs-only -> false
  bash scripts/probe-ci-budgets.sh changes-draft-not-skipped # changes job has no draft skip (NOT-1404 r4)
  bash scripts/probe-ci-budgets.sh                     # all cases (15 assertions)
  ```

  2026-12-22 warn-only change: all 14 assertions PASS (15 after the
  NOT-1404 r4 `changes-draft-not-skipped` case). Before it,
  `unit-over`, `verify-over` and `verify-missing-start` asserted a
  nonzero exit on a green run.

  Observed in the NOT-1336 repair: all 11 assertions PASS (exit 0) at
  the 182s/224s limits; run against the pre-margin workflow
  (149s/189s) the same script fails 7 assertions and exits 1, with
  the workflow's own output naming the measured duration and the
  (old) limit, e.g. `Unit tests step duration: 182s (budget 149s)`.
  The genuine-failure case proves `tests_failed=true` is exported
  only when the test command itself fails, so baseline reruns still
  happen for actual test failures and still do not run for
  count-only failures. Draft PRs skip `verify` by design;
  `ready_for_review` re-runs it, so a workflow-touching PR must be
  marked ready at its head to produce a verify log there — and
  `.github/*` paths always classify as `code=true`, never docs-only.
- A count-only failure of the Unit step does **not** run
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
   Test counts are unchanged (87/34/53/75/5) and every case and
   assertion is kept. The shared direct-start server's recorded-pid
   check runs at its actual first stop (`stopSharedServer()`).

   **NOT-1117 timing table** (measured 2026-12-16).

   Pre-change CI, same 4-vCPU `ubuntu-latest` runner class. The five
   file times are per-file wall times:

   | Run | Event | Unit | Verify | dev-effect | rev-effect | git-worktree | auto-merge | direct-start |
   | --- | --- | --- | --- | --- | --- | --- | --- | --- |
   | [49791789124](https://github.com/not-so-fat/agent-dealer/actions/runs/49791789124) | PR | 144s | 178s | 60.0s | 31.3s | 26.6s | 23.3s | 22.3s |
   | [49792712368](https://github.com/not-so-fat/agent-dealer/actions/runs/49792712368) | main | 90s | 121s | 31.7s | 15.7s | 14.0s | 12.2s | 16.0s |
   | [49875943722](https://github.com/not-so-fat/agent-dealer/actions/runs/49875943722) | PR | 90s | 121s | 31.6s | 15.7s | 14.0s | 11.9s | 15.4s |
   | [49876501985](https://github.com/not-so-fat/agent-dealer/actions/runs/49876501985) | main | 103s | 128s | 48.1s | 26.8s | 21.2s | 18.9s | 14.2s |

   After-change CI on the same runner class ("Five files" is the
   summed wall time of the five files):

   | Run | Event | Unit | Verify | Five files | Server summed |
   | --- | --- | --- | --- | --- | --- |
   | [49901893703](https://github.com/not-so-fat/agent-dealer/actions/runs/49901893703) | PR #311 head | 90s | 124s | 85.7s | 325.3s |
   | [49902495378](https://github.com/not-so-fat/agent-dealer/actions/runs/49902495378) | main after #311 | 141s | 174s | 154.2s | 508.7s |

   Typical runners take 90–103s Unit and 121–128s Verify both before
   and after. Slow runners take 141–144s Unit and 174–178s Verify:
   every file is slower, including the untouched web suite, and
   summed server time reaches 509–521s against 325–378s on typical
   runners. On CI the fixture saving is small: the five files went
   from 88.6–89.6s summed to 85.7s on quiet runners, and from 163.5s
   to 154.2s on slow ones. The variance between runners is far larger than that saving. The budgets then
   set (149s/189s, the highest values that ticket allowed, below
   150s/190s) kept 5s/11s of headroom over the slowest runner observed
   at the time; they were superseded by the 182s/224s limits in the
   2026-12-20 margin restoration above. 140s/175s was tried first and
   failed on the 141s run.

   Local full `npm run test:unit`, base `main` 35649db vs head (main
   merged in). Both were built first as in CI and ran back to back
   on the same 4-core host at load average about 27–30, inside a
   private network namespace because the host's Deck holds port
   1111:

   | Side | Server tests / pass | Web tests / pass | Server summed | Five files summed |
   | --- | --- | --- | --- | --- |
   | base | 2967 / 2966 | 347 / 347 | 2174.7s | 746.5s |
   | head | 2967 / 2965 | 347 / 347 | 1799.4s | 602.3s |

   The local failures are environment-bound and are not in the five
   files. `deck-guard-acceptance` R1 needs npm network access and
   fails on both sides. The `session-progress` NOT-172 sampler test
   is load-sensitive: it failed on base in an earlier run on the same
   host and on head here.

   Five files on head, same host: each file passes alone (87, 34,
   53, 75 and 5 tests), and all five together twice give 254/254 at
   72s and 80s wall (198.4s and 234.4s summed). No test processes
   or scratch directories were left behind, and the tree was clean
   afterwards.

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
