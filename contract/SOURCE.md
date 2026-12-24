# Runner job contract v2 — copied source

This directory is a copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts (NOT-1414). See the Dealer-vector alignment note below
for the one deliberate deviation from a verbatim copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `e9dd99bcb3989079896b64e0cd98674381926ee2` (agent-runner `main`, NOT-1409: job contract v2)
- Copied: 2026-12-23
- Copy hash (sha256): `75669db5d7bed7df706480adcaef392481c617ed27ac763148bc4ee15074b45e`

Dealer-vector alignment (NOT-1414 repair): the three Dealer vectors'
`job` objects are aligned to Dealer's frozen v2 builder output — no
`wakeTarget`, no `outboxReturn`, `placement` only for the Mac developer
vector, `audit` slimmed to `{role, issueId, attemptId}`, and `prompt`
carrying the temp-ref contract suffix Dealer appends — so
`toRunnerWireJob(vector.input)` can be compared to `vector.job` exactly,
with no rewriting of the expected job in the test. Everything else in
this copy is verbatim from the source commit above. Consequence: once a
pinned Runner release ships its own `contract/`, its Dealer vectors may
differ in exactly these Dealer-builder fields; a hash mismatch then
means re-copy and re-apply this alignment (and update this hash), not
that Dealer's builder drifted — the vector equality test is the
drift proof for the builder itself.

The copy hash is sha256 over, for every file in this directory except this
`SOURCE.md` (sorted by relative path): the relative path, a NUL byte, the
file bytes, and a NUL byte. `scripts/check-runner-contract.mjs` recomputes
it and compares it with the pinned Runner package
(`AGENT_DEALER_RUNNER_PACKAGE_DIR`, else `node_modules/@not-so-fat/agent-runner`,
else the package root of the `agent-runner` binary on `PATH`).

No published Runner release ships `contract/` yet (the installed 0.6.x
package has no `contract/` directory), so until the pin ships it the check
prints a visible warning and passes against the recorded hash above; once
the pinned package ships `contract/`, a hash mismatch fails the check.
