Read [ARCHITECTURE.md](ARCHITECTURE.md) first for boundaries, interfaces and deployment.

See [CONTEXT.md](CONTEXT.md) for vocabulary and [Development](README.md#development)
for local setup. Run `npm run build` to build all packages.

## Testing

See [`docs/TESTING.md`](docs/TESTING.md) for time budgets, fixture
reuse, and the per-ticket test budget. The load-bearing rules:

- Default **+0 new test scenarios per ticket**; at most one new logical
  scenario and ≤2s added suite time without Yusuke's approval on the
  Linear ticket. Never delete, skip, or weaken a test — or raise a
  timeout — without that approval. Speedups come from setup, polling,
  build reuse, and parallelism.
- No wall-clock or ordering dependence: fake clocks for time-based
  logic, poll real conditions (every ~10ms, loud deadline) instead of
  fixed sleeps, isolated scratch roots, ephemeral ports, unique ids
  per test. Never rely on file order or shared ports.
- Clear deadline timers when raced work settles, and release stdio
  pipes/child handles on spawn timeout — leaked handles held test
  processes alive 30–60s after passing (NOT-1085). Never use
  `--test-force-exit`: it drops tests mid-file at random.
- Heavy checks live where they belong: unit/integration + boot gate in
  `verify` (which also runs the cheap `release:check` version-consistency
  step), Visual only on UI paths (its `paths` filter is load-bearing —
  do not broaden), heavy release checks (`build:release`, install
  smoke, publish) only on the release path.

## Isolation

Automated tests must never touch operator state (real tmux, Deck
1110/1111, real `~/.agent-dealer`). Every entry point routes through
`applyDealerTestIsolation()`; details in
[`docs/TEST_ISOLATION.md`](docs/TEST_ISOLATION.md). CI workflow
mechanics are in [`docs/CI.md`](docs/CI.md).
