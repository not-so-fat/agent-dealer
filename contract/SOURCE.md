# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts. Nothing in this copy is edited to match Dealer: every file
below the recorded hash is byte-for-byte the source commit's file, and the
hash describes this actual copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `610a01a7083366544926a8fb27e85cf89783e8df` (agent-runner `main`, NOT-1451: a self-contained job runs on any capable node, least busy first; this is also the devDependency pin `runner-real-outcomes.test.ts` drives)
- Copied: 2026-12-24 (re-copied at NOT-1452 from the pinned commit above; the delta over the NOT-1414 copy is the placement schema accepting `{remote: true}` with no host, the new `placement-empty` reject vector, and the Dealer vectors now carrying `placement: {remote: true}` directly — see the narrowing note)
- Copy hash (sha256): `72c59e3e6916e38b56e26e35b7d3428eb5070328412e57893882a906f4a3e172`

Dealer narrowing note (NOT-1452): the two Dealer vectors' `job` objects in
this copy (`dealer-developer.json`, `dealer-reviewer.json`) are Runner's
generic v2 jobs. They carry fields Dealer must not send — `wakeTarget`
(from the v1 callback), `outboxReturn`, and `audit.dealerJob` with its
second runtime/model/effort copies and a null `deckCorrelationId` — and
their `prompt` lacks the temp-ref contract suffix Dealer appends. Their
`placement: {remote: true}` is exactly what Dealer now sends for a
self-contained job (NOT-1452), so the placement narrowing the NOT-1414
derivation applied (delete non-Mac placement) is gone: placement rides
through verbatim. Verified 2026-12-24 against agent-runner `main`
(`610a01a`, NOT-1451): `contract/` is this copy verbatim. The expected
Dealer wire job in
`packages/server/src/coordinator/runner-contract-v2.test.ts` is therefore
DERIVED from these verbatim vectors: the test applies only the frozen
Dealer narrowings (delete `wakeTarget`/`outboxReturn`, slim
`audit.dealerJob` to `{role, issueId, attemptId}`, append Dealer's temp-ref
prompt suffix reconstructed from the vector's workspace/mode) to
`vector.job` and asserts exact deep equality with
`toRunnerWireJob(vector.input)`. There is no second Dealer-authored
expected job. When a Runner release ships `contract/` whose Dealer vectors
already express the frozen shape, re-copy verbatim, update this hash, and
drop the narrowing derivation — do not re-align the copy by hand.

The copy hash is sha256 over, for every file in this directory except this
`SOURCE.md` (sorted by relative path): the relative path, a NUL byte, the
file bytes, and a NUL byte. `scripts/check-runner-contract.mjs` recomputes
it and compares it with the pinned Runner package
(`AGENT_DEALER_RUNNER_PACKAGE_DIR`, else `node_modules/@not-so-fat/agent-runner`,
else the package root of the `agent-runner` binary on `PATH`).

The pinned devDependency (`@not-so-fat/agent-runner` at the commit above,
NOT-1452) ships `contract/`, so `npm run check:runner-contract` compares
the two hashes for real and a mismatch fails the build.
