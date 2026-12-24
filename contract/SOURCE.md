# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts (NOT-1414).

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `e9dd99bcb3989079896b64e0cd98674381926ee2` (agent-runner `main`, NOT-1409: job contract v2)
- Copied: 2026-12-23
- Copy hash (sha256): `cb1c93e9480421b4d93dffef1037cee451c8e553e8dc36050b07b0f6a49cac7b`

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
