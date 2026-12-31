# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts. Nothing in this copy is edited to match Dealer: every file
below the recorded hash is byte-for-byte the source commit's file, and the
hash describes this actual copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `0d89c25eb8be04e49907595f20329a35d139c767` (agent-runner v0.14.0, the commit agent-box pins as `AGENT_RUNNER_COMMIT`; this is also the `@not-so-fat/agent-runner` dependency pin, moved at NOT-1838 so the in-process status poll speaks the same protocol as the dispatcher the box deploys)
- Copied: 2026-12-30 (re-copied at NOT-1838 from the pinned commit above. The delta over the NOT-1458 copy (`1cdea69ffb95512ad8a87fbebd53129fc36b2074`, v0.8.0) is additive: the job schema gains the `requires` capability array and `placement.node`, the placement description names both, the Dealer vectors carry a fixture deck UUID, and new leader/reject vectors arrive. Dealer's wire job is unchanged and still valid under the new schema.)
- Copy hash (sha256): `1800c01ba0cd6601dcc580ba66fab714a5d89305294a8d752e7e81eaf2c5de90`

Dealer narrowing note (NOT-1452, extended NOT-1458): the Dealer vectors'
`job` objects in this copy are Runner's generic v2 shapes. They carry fields
Dealer must not send — `wakeTarget` (from the v1 callback), `outboxReturn`,
and `audit.dealerJob` with its second runtime/model/effort copies and a null
`deckCorrelationId` — and their `prompt` lacks the temp-ref contract suffix
Dealer appends. The expected Dealer wire job in
`packages/server/src/coordinator/runner-contract-v2.test.ts` is therefore
DERIVED from these verbatim vectors: the test applies only the frozen
narrowings (delete `wakeTarget`/`outboxReturn`, slim `audit.dealerJob` to
`{role, issueId, attemptId}`, append Dealer's temp-ref prompt suffix
reconstructed from the vector's workspace/mode) to `vector.job` and asserts
exact deep equality with `toRunnerWireJob(vector.input)`. Both Dealer
vectors are self-contained jobs, so their `placement: {remote: true}`
survives the derivation unchanged and Dealer sends it verbatim for every
self-contained job. The `dealer-developer-inputs` vector's `inputFiles`
also survives unchanged: Dealer sends the frozen ticket files' declared
`{path, sha256, sizeBytes}` verbatim on a developer job and omits the key
entirely on every other job. There is no second Dealer-authored expected
job. When a Runner release ships `contract/` whose Dealer vectors already
express Dealer's exact shape, re-copy verbatim, update this hash, and drop
the narrowing derivation — do not re-align the copy by hand.

The copy hash is sha256 over, for every file in this directory except this
`SOURCE.md` (sorted by relative path): the relative path, a NUL byte, the
file bytes, and a NUL byte. `scripts/check-runner-contract.mjs` recomputes
it and compares it with the pinned Runner package
(`AGENT_DEALER_RUNNER_PACKAGE_DIR`, else `node_modules/@not-so-fat/agent-runner`,
else the package root of the `agent-runner` binary on `PATH`).

The pinned dependency (`@not-so-fat/agent-runner` at the commit above,
NOT-1838) ships `contract/`, so `npm run check:runner-contract` compares
the two hashes for real and a mismatch fails the build.

The pin is a git URL, not a registry version: agent-runner is a private
package (`"private": true`; the npm registry returns 404 for
`@not-so-fat/agent-runner`, verified 2026-12-24), so no registry release
carries this commit yet. It is a runtime dependency (not
devDependency) because standalone Dealer loads
`@not-so-fat/agent-runner/jobs` in-process at runtime. Consequence,
recorded honestly: the staged published package
(`scripts/stage-npm-package.mjs` copies server dependencies) resolves
agent-runner from git on install, so `npm install -g agent-dealer`
needs git plus GitHub access until agent-runner ships a registry
release — switch this pin to that release version as soon as one
exists, and re-copy `contract/` from it per the rule above.
