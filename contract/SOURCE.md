# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts. Nothing in this copy is edited to match Dealer: every file
below the recorded hash is byte-for-byte the source commit's file, and the
hash describes this actual copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `610a01a7083366544926a8fb27e85cf89783e8df` (agent-runner NOT-1451: a self-contained job runs on any capable node, least busy first; this is also the `@not-so-fat/agent-runner` dependency pin `runner-real-outcomes.test.ts` drives)
- Copied: 2026-12-24 (re-copied at NOT-1452 from the pinned commit above. The delta over the NOT-1416 copy (`0c7d4ff66cc1185f2f0fdf518e08128cba3d8730`) is the NOT-1451 placement change: `placement.host` is optional, `{remote: true}` with no host makes a job eligible on any capable node, an empty placement `{}` is rejected, and the Dealer vectors are now v2-native `job` objects — `dealer-developer.json` (placement `{remote: true}`) replaces the old mac/vps pair and `dealer-reviewer.json` gains `{remote: true}` — plus an empty-placement reject vector.)
- Copy hash (sha256): `72c59e3e6916e38b56e26e35b7d3428eb5070328412e57893882a906f4a3e172`

Dealer narrowing note (NOT-1452): the two Dealer vectors' `job` objects in
this copy are Runner's generic v2 shapes. They carry fields Dealer must not
send — `wakeTarget` (from the v1 callback), `outboxReturn`, and
`audit.dealerJob` with its second runtime/model/effort copies and a null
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
self-contained job. There is no second Dealer-authored expected job. When a
Runner release ships `contract/` whose Dealer vectors already express
Dealer's exact shape, re-copy verbatim, update this hash, and drop the
narrowing derivation — do not re-align the copy by hand.

The copy hash is sha256 over, for every file in this directory except this
`SOURCE.md` (sorted by relative path): the relative path, a NUL byte, the
file bytes, and a NUL byte. `scripts/check-runner-contract.mjs` recomputes
it and compares it with the pinned Runner package
(`AGENT_DEALER_RUNNER_PACKAGE_DIR`, else `node_modules/@not-so-fat/agent-runner`,
else the package root of the `agent-runner` binary on `PATH`).

The pinned dependency (`@not-so-fat/agent-runner` at the commit above,
NOT-1452) ships `contract/`, so `npm run check:runner-contract` compares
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
