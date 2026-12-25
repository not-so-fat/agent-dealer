# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts. Nothing in this copy is edited to match Dealer: every file
below the recorded hash is byte-for-byte the source commit's file, and the
hash describes this actual copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `1cdea69ffb95512ad8a87fbebd53129fc36b2074` (agent-runner NOT-1457: a node puts a job's input files into its checkout before the agent starts; includes NOT-1456: a job can list input files, and the dispatcher takes and keeps their bytes; this is also the `@not-so-fat/agent-runner` dependency pin `runner-real-outcomes.test.ts` drives)
- Copied: 2026-12-24 (re-copied at NOT-1458 from the pinned commit above. The delta over the NOT-1452 copy (`610a01a7083366544926a8fb27e85cf89783e8df`) is input files: `inputFiles` on the job (relative POSIX `path`, `sha256`, `sizeBytes`; not allowed with a `{path}` workspace), the new `dealer-developer-inputs.json` Dealer vector carrying one, and the reject vectors for bad input-file entries.)
- Copy hash (sha256): `b95d7129a608fbb07a1cc9f1f1e6dadf7ba4d07f8618b3e424339c8ff20f7e4f`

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
NOT-1458) ships `contract/`, so `npm run check:runner-contract` compares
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
