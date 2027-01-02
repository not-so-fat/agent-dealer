# Runner job contract v2 — copied source

This directory is a verbatim copy of `contract/` from the agent-runner
repository, so Dealer can build and test against the exact job shape the
Runner accepts. Nothing in this copy is edited to match Dealer: every file
below the recorded hash is byte-for-byte the source commit's file, and the
hash describes this actual copy.

- Source repository: https://github.com/not-so-fat/agent-runner
- Source commit: `f22f1060640a8fc8f2b55459a3a19607f6681941` (agent-runner v0.16.1, the commit agent-box pins as `AGENT_RUNNER_COMMIT`; this is also the `@not-so-fat/agent-runner` dependency pin, moved at NOT-1838 so the in-process status poll speaks the same protocol as the dispatcher the box deploys)
- Copied: 2026-12-30 (re-copied from the pinned commit above. The delta over the v0.14.0 copy is additive: a node report schema, node-selection vectors and new reject vectors arrive, and the job schema and agent-result notes are updated. Dealer's wire job is unchanged. `contract/` is byte-identical at v0.16.0, so the 2027-01-01 pin move re-copied nothing; it is unchanged at v0.16.1 too, so the 2027-01-02 pin move re-copied nothing.)
- Copy hash (sha256): `6acf1cff4ad9dd8e398b8f763b6e6360a283b2299e6c35113f231897f929f56a`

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
`SOURCE.md` and the Dealer-owned `itsaplan/` saved replies below (sorted by
relative path): the relative path, a NUL byte, the file bytes, and a NUL
byte. `scripts/check-runner-contract.mjs` recomputes it and compares it with
the pinned Runner package (`AGENT_DEALER_RUNNER_PACKAGE_DIR`, else
`node_modules/@not-so-fat/agent-runner`, else the package root of the
`agent-runner` binary on `PATH`).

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

## It's a Plan saved replies (NOT-1953) — Dealer-owned, not Runner's copy

`itsaplan/` saves the It's a Plan HTTP replies the `itsaplan` ticket source
(`packages/server/src/ticket-sources/itsaplan.ts`) is built and tested
against. These files are Dealer's own fixtures: they sit outside the Runner
copy hash above (`scripts/check-runner-contract.mjs` excludes `itsaplan/`).

- `itsaplan/issue.json` — **recorded**: one real reply recorded on
  2027-01-01 from the owner's It's a Plan instance through its Deck card,
  with the project key replaced by `KEY` and account fields masked
  (`[REDACTED]`). The free text of `title` and `description` is neutral
  placeholder text of the same form; every field name, type and value shape
  is as recorded. Observed on the same instance: the ticket carries no
  state name, state type or URL field — column 11 of project `KEY` is named
  `Triage` with `stateType` `backlog`, read from the project's `columns[]`.
- `itsaplan/project.json` — **shaped from public source, not recorded**:
  built by hand from `croffasia/itsaplan` at commit
  `727fb8e656390f1c9f9fa1f3c13ad6197526ef90` (route paths in
  `apps/api/src/modules/projects/index.ts`; `columns[]` entries carry `id`,
  `name`, `stateType`).
- `itsaplan/issue-development.json` — **shaped from public source, not
  recorded**: the recorded ticket with a populated `development[]` (entry
  shape from `apps/api/src/modules/git/development.ts`: `kind` `branch` or
  `pull_request`, `repository`, `number`, `sourceBranch`, `targetBranch`,
  `state`, nullable `url`). `links` and `development` were empty on every
  ticket of the recording instance and the HTTP routes were not called
  directly, so this reply was never observed live.
- `itsaplan/issue-update.json` — **shaped from public source, not
  recorded**: the reply to the `PATCH /issues/:issueId` move by `columnId`
  (`apps/api/src/modules/issues/index.ts`; 409 refusals include
  `checklist_open` and `wip_limit_exceeded`), shown after the move to the
  completed column.

A real-instance check against a live It's a Plan is an operator step after
merge (with the agent-box wiring ticket), not a merge criterion here.
