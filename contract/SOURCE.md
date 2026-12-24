# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts (NOT-1414). Nothing in this copy is edited to match
Dealer: every file below the recorded hash is byte-for-byte the source
commit's file, and the hash describes this actual copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `e9dd99bcb3989079896b64e0cd98674381926ee2` (agent-runner `main`, NOT-1409: job contract v2)
- Copied: 2026-12-23
- Copy hash (sha256): `cb1c93e9480421b4d93dffef1037cee451c8e553e8dc36050b07b0f6a49cac7b`

Dealer narrowing note (NOT-1414): the three Dealer vectors' `job`
objects in this copy are Runner's generic v1->v2 converter outputs.
They carry fields the frozen NOT-1414 Dealer builder must not send —
`wakeTarget` (from the v1 callback), `outboxReturn`, the `host: vps`
placement stamp, and `audit.dealerJob` with its second
runtime/model/effort copies and a null `deckCorrelationId` — and their
`prompt` lacks the temp-ref contract suffix Dealer appends. Verified
2026-12-23: no Runner revision yet ships Dealer vectors in Dealer's
narrowed shape (agent-runner `origin/main` at the commit above and the
open NOT-1410 branch head `d027aeb` both leave `contract/` unchanged).
Dealer's expected wire jobs therefore live OUTSIDE this copy, as
Dealer-owned fixtures in
`packages/server/src/coordinator/runner-contract-v2.test.ts`, derived
from the frozen NOT-1414 builder spec; that test asserts exact equality
against those fixtures and cross-checks the wire job field-by-field
against these verbatim vectors (core fields equal, only the mandated
deletions/narrowings differ). When a Runner release ships `contract/`
whose Dealer vectors already express the frozen shape, re-copy
verbatim, update this hash, and switch that test to direct equality
with `vector.job` — do not re-align the copy by hand.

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
