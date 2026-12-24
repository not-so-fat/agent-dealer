# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts (NOT-1414). Nothing in this copy is edited to match
Dealer: every file below the recorded hash is byte-for-byte the source
commit's file, and the hash describes this actual copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `0c7d4ff66cc1185f2f0fdf518e08128cba3d8730` (agent-runner `main`, NOT-1412: contract v2 + eligibility + failure codes; this is also the devDependency pin `runner-real-outcomes.test.ts` drives)
- Copied: 2026-12-23 (re-copied at NOT-1416 from the pinned commit above; the #79 delta over the NOT-1409 copy is `agent-result.md` plus one schema `description` line — the golden/reject vectors are unchanged, so the narrowing derivation below is unchanged)
- Copy hash (sha256): `85c380903faa501884e3c684a1b927a60ed861ea3d247332ad8fe1e2aa8fa6f9`

Dealer narrowing note (NOT-1414): the three Dealer vectors' `job`
objects in this copy are Runner's generic v1->v2 converter outputs.
They carry fields the frozen NOT-1414 Dealer builder must not send —
`wakeTarget` (from the v1 callback), `outboxReturn`, the `host: vps`
placement stamp, and `audit.dealerJob` with its second
runtime/model/effort copies and a null `deckCorrelationId` — and their
`prompt` lacks the temp-ref contract suffix Dealer appends. Verified
2026-12-23 and re-verified 2026-12-24 against agent-runner `main`
(`b08617a`, NOT-1410): `contract/` is unchanged (empty diff from the
source commit above), so no Runner revision yet ships Dealer vectors
in Dealer's narrowed shape. The expected Dealer wire job in
`packages/server/src/coordinator/runner-contract-v2.test.ts` is
therefore DERIVED from these verbatim vectors: the test applies only
the frozen NOT-1414 narrowings (delete `wakeTarget`/`outboxReturn`,
delete non-Mac `placement`, slim `audit.dealerJob` to
`{role, issueId, attemptId}`, append Dealer's temp-ref prompt suffix
reconstructed from the vector's workspace/mode) to `vector.job` and
asserts exact deep equality with `toRunnerWireJob(vector.input)`.
There is no second Dealer-authored expected job. When a Runner
release ships `contract/` whose Dealer vectors already express the
frozen shape, re-copy verbatim, update this hash, and drop the
narrowing derivation — do not re-align the copy by hand.

The copy hash is sha256 over, for every file in this directory except this
`SOURCE.md` (sorted by relative path): the relative path, a NUL byte, the
file bytes, and a NUL byte. `scripts/check-runner-contract.mjs` recomputes
it and compares it with the pinned Runner package
(`AGENT_DEALER_RUNNER_PACKAGE_DIR`, else `node_modules/@not-so-fat/agent-runner`,
else the package root of the `agent-runner` binary on `PATH`).

The pinned devDependency (`@not-so-fat/agent-runner` at the commit above,
NOT-1416) ships `contract/`, so `npm run check:runner-contract` now compares
the two hashes for real and a mismatch fails the build.
