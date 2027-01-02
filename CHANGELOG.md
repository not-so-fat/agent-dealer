# Changelog

Releases ship as **git tags** (`vX.Y.Z`) and **`npm install -g agent-dealer`** / managed install — see `docs/PUBLISHING.md`.

## Unreleased

## 1.15.0 — 2027-01-01

One ticket-source contract, with It's a Plan as a new ticket source

### Changes

- NOT-1953: agent-dealer: It's a Plan ticket source — queue by key, link the PR, confirm Done after merge (#508)
- NOT-1952: agent-dealer: Read declared blockers through the ticket source, isolated per source (#506)
- NOT-1958: agent-dealer: Define hold, parked, closed unmerged and queued in CONTEXT.md (#507)
- NOT-1951: agent-dealer: Run the after-merge ticket check through the ticket source (readState, markDone) (#505)
- NOT-1950: agent-dealer: One ticket-source contract with a registry and link(); Linear and external unchanged (#504)
- NOT-1939: agent-dealer: Keep reviewer requests for evidence the frozen criteria don't require as advice (#503)
- Dealer: stop git 2.43 partial-clone gc deleting local commits in managed clones, and surface pre-push hook refusals on base-pin push (#500)

## 1.14.1 — 2027-01-01

Bundle agent-runner 0.16.0 so Dealer can poll the deployed dispatcher

### Changes

- Move the agent-runner pin to v0.16.0 so the status poll matches the dispatcher (#501)

## 1.14.0 — 2027-01-01

Repeat reviews converge on the first blocking findings, external-tracker issues, per-owner GitHub credentials, and CI base-failure and closed-blocker fixes

### Changes

- NOT-1933: Pick the GitHub credential per repository owner (#498)
- NOT-1934: Issues from a tracker Dealer does not call link themselves (source external) (#497)
- NOT-1816: agent-dealer: Recheck closed blockers at admission and clear stale warnings after dependency changes (#496)
- NOT-1902: agent-dealer: Rerun CI failures reproduced on the base branch and preserve cancelled-run retries (#495)
- NOT-1901: agent-dealer: Converge repeat reviews on the first blocking findings (#494)

## 1.13.4 — 2026-12-31

Developer prompts no longer name the coordinator headless-shell path, so claude_code developers start

### Changes

- agent-dealer: Resolve the headless shell on the node, not in developer prompts (#492)

## 1.13.3 — 2026-12-31

Agent branches: no conflict-marker main merges, resume salvage of stale or ahead developer worktrees, builder screenshots, and a kept operator merge choice

### Changes

- agent-dealer: Keep an operator's merge choice through Dealer's own base-sync re-review (#489)
- NOT-1889: agent-dealer: Resolve or abort main merges before committing conflict markers (#487)
- agent-dealer: push a simply-ahead developer worktree instead of reporting a remote rewrite (#488)
- NOT-1882: agent-dealer: Release a stale-index developer checkout that Dealer's own branch advance left behind (#486)
- NOT-1802: agent-dealer: Let Claude and Codex builders capture screenshots with the installed headless browser (#467)

## 1.13.2 — 2026-12-31

Runner jobs get the node browser, and a below-minimum runnerVersion during a rollout keeps the issue queued

### Changes

- agent-dealer: Send tool:browser as the top-level Runner job requirement (#483)
- agent-dealer: below-minimum runnerVersion during a rollout keeps the issue queued and retries instead of needs_human (#484)
- Send `tool:browser` as the top-level Runner job `requires` for gated UI developer jobs (the field Runner 0.15.0 reads for node placement and browser attach), keeping the audit copy for traceability; non-UI jobs are unchanged.

## 1.13.1 — 2026-12-30

Runner status polling matches the agent-runner v0.15.0 dispatcher

### Changes

- Move the agent-runner pin to v0.15.0 so the status poll matches the dispatcher (#481)

## 1.13.0 — 2026-12-30

Runner status is polled in-process, Runner screenshots reach the reviewer, and cancelled checks rerun instead of being repaired

### Changes

- NOT-1838: agent-dealer: Poll Runner status in-process instead of starting a CLI per job every 2 s (#474)
- NOT-1845: agent-dealer: Rerun a cancelled or timed-out check instead of repairing it. (#479)
- NOT-1847: agent-dealer: Return screenshots from Runner developer attempts to the reviewer (#477)
- Redact red-first proof entry fields in the reviewer prompt (#478)
- Resync the developer worktree safely on resume after an outside branch rewrite (#472)
- docs: clarify module coupling and ownership approval (#476)
- Document agent-dealer architecture and link the operator guides (#475)

## 1.12.0 — 2026-12-30

Visual QA gets the node browser and delivers screenshots to review

The node browser is requested only when `AGENT_DEALER_BROWSER_PROVIDER` is set. Screenshots reach review from local attempts; a Runner (remote) attempt cannot return them and records `Visual QA: unavailable`.

### Changes

- NOT-1822: agent-dealer: Request the node browser for visual QA and deliver screenshots to review (#469)
- Synchronize R4 abort with TERM readiness and check sleeper identity at resolve (#471)
- Detect operator merges by issue branch when Dealer has no PR number (#470)
- NOT-1825: agent-dealer: Start review when the PR base has zero CI workflows (#468)
- NOT-1800: agent-dealer: Keep the vouch on Dealer's own base-sync head across restart, retry_merge and sync_base (#466)
- NOT-1780: agent-dealer: Park any idle issue with a reason until explicitly resumed (#462)

- NOT-1800: agent-dealer: Keep the vouch on Dealer's own base-sync head across restart, retry_merge and sync_base — a head carrying only Dealer's `base_update_pushed` audit resumes the post-push checks wait pinned to it and merges on green instead of holding as a foreign push

## 1.11.1 — 2026-12-30

Reviewers complete large reviews by reading changed hunks; coverage ledger gate removed

### Changes

- Review changed hunks; remove the reviewer coverage ledger gate (#463)

## 1.11.0 — 2026-12-30

Large checkout reviews read in bounded chunks with line-range coverage, and approved PRs land through one merge lane

### Changes

- NOT-1779: agent-dealer: Complete large checkout reviews with bounded reads and explicit coverage (#460)
- agent-dealer: Operator round does not hold on a sandbox-unavailable command that a [ci] criterion owns (#459)
- NOT-1757: Remove dead files-backend / ledger-file code paths from Dealer operator checks (#458)
- NOT-1739: agent-dealer: Land every approved PR on a busy repository through one merge lane (#456)
- NOT-1741: agent-dealer: Reject coordinator-local paths at intake and allow corrected source reload (#457)
- NOT-1738: agent-dealer: Keep the developer worktree index in sync when publishing the branch tip (#455)
- NOT-1717: agent-dealer: Run the pinned golden helper on clean box syncs after approval (#454)
- NOT-1720: agent-dealer: Grant a full review budget on explicit retry at the limit (#453)
- NOT-1714: agent-dealer: Move an unavailable review to the next healthy reviewer (#452)
- NOT-1700: agent-dealer: Separate reproduction setup from the command and match final-head evidence by test target (#451)
- NOT-1578: agent-dealer: Give reviewers the exact-head screenshots from Tack CI (#450)

- Operator round: a sandbox-unavailable validation command named by a `[ci]` acceptance criterion no longer parks the issue on `needs_human` for operator verification — it is recorded as deferred to CI and decided by the PR-checks gate on the final head; unavailable commands no `[ci]` criterion owns still hold as before.
- NOT-1757: agent-dealer: Record operator-only findings on the Dealer issue instead of leader files — the operator-only branch no longer scans or writes leader directories; the redacted finding stays once on the parent issue's operator round (stable finding key, no coding follow-up scheduled), while coding follow-ups keep their existing intake and replay recovery.
- NOT-1714: agent-dealer: Move an unavailable review to the next healthy reviewer — on a reviewer infrastructure failure (auth, usage cap, Agent Deck bootstrap, or unreadable verdict) the coordinator refreshes reviewer health and retries on the next healthy independent reviewer at the same head and round, recording the reassignment; when every eligible reviewer has failed it holds once, naming the failed profiles and asking for a healthy reviewer assignment instead of cycling.

## 1.10.4 — 2026-12-26

Keep 20 Linear slots free and retry once after archiving on USAGE_LIMIT_EXCEEDED

### Changes

- NOT-1562: agent-dealer: Keep 20 free Linear slots before filing, and archive and retry once on USAGE_LIMIT_EXCEEDED (#448)

## 1.10.3 — 2026-12-26

Recovery keeps a completed Runner job's ref, and reviewers without a JSON verdict are retried then marked unhealthy

### Changes

- NOT-1548: agent-dealer: A reviewer turn that ends without a JSON verdict is retried for the verdict, and a reviewer that keeps doing it is marked unhealthy (#446)
- NOT-1546: agent-dealer: Recovery keeps a completed Runner job's runner ref instead of rerunning from a newer base (#445)

## 1.10.2 — 2026-12-26

Dealer restarts reattach held workers to their running Runner job

### Changes

- Observe Muse child close concurrently with passive usage writes (#442)
- Reattach held Runner workers after Dealer restart (NOT-1544) (#443)
- Remove hardcoded co-author from release commits (#441)

## 1.10.1 — 2026-12-25

Issue-list polls no longer flood the server log

### Changes

- Quiet Fastify info logs for issue list polls (#439)
- Drain passive Muse usage writes before host shutdown resolves (#438)

## 1.10.0 — 2026-12-25

Approved independent PRs merge as a batch without a serial full-CI cycle each

### Changes

- NOT-1543: agent-dealer: Merge independent approved PRs without serial full-CI cycles (#436)

## 1.9.4 — 2026-12-25

Golden-sync runs only for declared conflicts, inside the clean sync worktree

### Changes

- Gate golden-sync on pinned declarations and run its merge in the clean sync worktree (#434)
- Date release:prepare changelog headings in Pacific time (#433)

## 1.9.3 — 2026-12-26

Release the finished developer worktree in post-approval base sync (NOT-1539)

### Changes

- Release the issue's finished developer worktree in post-approval base sync (NOT-1539) (#430)
- Fix admission-queue row overflow at 375px and assert controls on screen in Visual CI (#419)

## 1.9.2 — 2026-12-25

Failed post-approval syncs return to the developer, golden traces regenerate during base sync, and decorative marker lines no longer trip the conflict scan

### Changes

- NOT-1537: regenerate agent-box golden traces during base sync (#428)
- Ignore decorative lines ending in marker runs in conflict scan (NOT-1538) (#427)
- NOT-1534: return failed post-approval syncs to the developer and land green PRs past the sync cap (#425)

## 1.9.1 — 2026-12-25

Reviewers get portable PR evidence and staged screenshots as inputs (NOT-1533)

### Changes

- Keep PR evidence portable for self-contained reviews (NOT-1533) (#424)
- Keep visual uploads non-blocking and retain artifacts for one day (#423)
- Run CI on PRs and manual dispatch only, avoiding a second pass on main (#422)
- Deliver staged visual evidence to self-contained reviewers as inputFiles (#421)

## 1.9.0 — 2026-12-25

Standalone workers bind their own deck and retry cleanly, ticket files travel as inputs, never-startable issues ask for a decision

### Changes

- Dismiss leftover human actions when an issue reaches done/closed (#418)
- agent-dealer: A standalone retry passes the self-contained prompt guard when the earlier failure named a home path (#415)
- Visual CI captures exactly-375px mobile screenshots (#417)
- NOT-1465: agent-dealer: A queued issue that can never start asks for a decision (#407)
- NOT-1470: agent-dealer: Zero-byte frozen attachments are refused before Runner submit (#416)
- NOT-1471: agent-dealer: A standalone local worker binds its agent's own Deck deck, not the default deck (#414)
- NOT-1458: agent-dealer: Developer jobs list the ticket's files as input files (#412)

### Fixes

- Standalone developer retries no longer fail the self-contained prompt guard when the earlier failure named a coordinator-local path: text carried from a prior attempt (retry reason, prior implementation conclusion, verification receipt command/detail, reviewer findings, conflict-repair files, scope/operator repair notes, team guidance, checks summary) now has the coordinator home directory and Dealer's data directory replaced with `~` / `<dealer-data>` before the prompt is built. The guard itself is unchanged — a task description naming those paths still fails before submit.

## 1.8.0 — 2026-12-25

Dealer declares self-contained jobs and runs standalone with no Runner; capped-account rerouting and merge-sync fixes

### Changes

- ci: keep visual.yml artifacts for 7 days (#411)
- NOT-1452: agent-dealer: Dealer declares self-contained jobs, holds no placement setting, and runs standalone with no Runner (#410)
- NOT-1455: stop file-attached developer attempts before the Runner job (#406)
- NOT-1442: agent-dealer: Stop reading Agent Deck's deck lists; an agent's deck is set by an admin (#401)
- NOT-1467: per-repo post-sync checks bound for merge-conflict sync (#409)
- NOT-1466: Dealer: automatic developer fallback never selects Muse Dev (#408)
- NOT-1454: Dealer: a developer item claimed while its developer's cap is already known switches to a healthy developer, never onto the reviewer's profile (#405)
- NOT-1450: reroute pre-spawn capped reviewer claims to healthy fallback (#404)
- NOT-1448: Dealer: a review deferred on a usage-capped reviewer releases its admission slot (#403)
- Re-sync a clean stale base after the one post-approval sync instead of holding (#402)
- Serialize auto-merge finalizers FIFO per repository (NOT-1422) (#400)

### Breaking changes

- **Dealer declares self-contained jobs; there is no placement setting.** `AGENT_DEALER_RUNNER_PORTABLE` now has no effect (the variable is retired and ignored). Eligible developer and reviewer jobs carry placement `{remote: true}` and Runner decides where they run — Dealer never sends a host. Standalone Dealer (no Runner configured) runs attempts locally again on its own host through the in-process Runner dispatcher and worker, with nothing to set and no extra service (NOT-1452). Standalone attempts use the host's existing `gh` login token in any format a default `gh auth login` issues (the token never leaves the host), and require Node >= 22.5.0 (the local durable job queue uses `node:sqlite`); `engines` now says so.

- **Removed `GET /api/agent-deck/decks` and `GET /api/agent-deck/decks/:deckId/playbooks`** (now `404`). Dealer no longer reads Agent Deck's deck lists: an agent's deck (UUID plus a caller-supplied `deckName` on `POST`/`PATCH /api/agents`) is set by an admin through box setup (`DEALER_AGENT_DECK`) and is read-only on the Agents page. Agent health replaces `deck_unauthorized` with `deck_refused`, derived from Runner's `deck_bind_failed` / `deck_key_missing` refusals, and `GET /api/agent-deck/status` no longer reports `deckCount` / `deckAccessError` fields (NOT-1442).

## 1.7.6 — 2026-12-24

Dealer honours Runner-reported usage caps instead of leaving jobs queued

### Changes

- Honour Runner-reported usage caps instead of leaving jobs queued (#398)

## 1.7.5 — 2026-12-24

Drop the dead Deck wait, surface Runner refusals, pin base-sync checks to the pushed head

### Changes

- Pin the base-sync checks poll to the head it just pushed (#396)
- Show Runner refusal messages alongside submit error codes (#395)
- Remove the obsolete Agent Deck wait from developer and reviewer jobs (#394)

## 1.7.4 — 2026-12-24

Dealer requests no per-run Deck grant

### Changes

- Dealer stops requesting per-run Deck grants; workers bind their deck by header (Agent Deck 4.0.0, NOT-1393) (#392)

## 1.7.3 — 2026-12-23

Outcome fixture for Runner contract v2 jobs (NOT-1416)

### Changes

- NOT-1416: agent-dealer: Outcome fixture for Runner contract v2 jobs (#389)

## 1.7.2 — 2026-12-23

Dealer builds Runner jobs to contract v2 and shows Runner failure codes on every failed job

### Changes

- NOT-1361: show Runner failure code and reason on every failed Dealer Runner job (#387)
- NOT-1414: agent-dealer: Build Runner jobs to contract v2 and hold unschedulable work with Runner's reason (#386)
- NOT-1390: agent-dealer: Recover published work from unsuccessful Runner edits (#382)

## 1.7.1 — 2026-12-23

Dealer holds for visual evidence only on UI changes in repos with a Visual workflow, routes portable work by live Runner capabilities, and gates final review on ready-head CI

### Changes

- NOT-1406: agent-dealer: ready-head CI gate ignores a concurrency-cancelled run when a duplicate run at the same head passed (#383)
- NOT-1407: pair expected_fail reproductions after leading setup steps (#381)
- NOT-1392: agent-dealer: Remove per-attempt Deck setup and assert the developer binding (#379)
- NOT-1389: agent-dealer: Runner failure tails and wait reasons reach Dealer; unknown status is an error (#374)
- NOT-1404: agent-dealer: hold for visual evidence only when the PR changes UI files in a repo with a Visual workflow (#376)
- NOT-1401: agent-dealer: Route portable work by live Runner capabilities and remove the Mac model list (#378)

### Fixes

- NOT-1406: a ready-head CI run cancelled by workflow concurrency no longer holds a green PR as red CI when a duplicate run of the same workflow at the same head passed; a head whose only fresh runs are cancelled is reported as cancelled after the wait window instead of failed.

## 1.7.0 — 2026-12-23

Dealer omits unset model and effort in Runner jobs, marks PRs ready before final review, and polls Runner every 2s

### Changes

- NOT-1403: agent-dealer: mark the PR ready before final review so required CI runs on the reviewed head (#372)
- Omit unset dealerJob.effort instead of sending null (#377)
- Omit unset model from Runner jobs so Claude Dev reviews launch (#375)
- NOT-1384: agent-dealer: Pin conflict repairs to a two-parent merge commit (#371)
- NOT-1391: default Runner CLI polling to 2s and make it configurable (#373)
- Pin portable Dealer attempts to model-capable Macs and back off Runner setup retries (#370)
- Open Dealer PRs ready when base CI skips drafts so reviewers see checks (#369)

## 1.6.5 — 2026-12-23

Dealer on Runner imports developer, operator and reviewer session reports again and classifies Runner terminal states (caps, lost nodes) before import.

### Changes

- Classify Runner terminals before developer import and reuse recorded imports (#367)
- Decode Runner final answers across Dealer session reports (#366)

## 1.6.4 — 2026-12-23

Runner reviewer verdicts are decoded from the assistant message, so valid verdicts no longer fail as session_failed

### Changes

- Decode Runner reviewer verdicts and preserve log record boundaries (#364)
- Verify scoped grant headers at the worker MCP listener (NOT-1338) (#363)

## 1.6.3 — 2026-12-23

reviewer reads the change with git in its Runner checkout (NOT-1377)

### Changes

- NOT-1377: Read the pinned PR change with Git in the Runner reviewer checkout (#361)

## 1.6.2 — 2026-12-23

Dealer limit removals: no coordinator/spawn/turn caps, no wall clocks, no-output stall watchdog

### Changes

- Remove Dealer concurrency, turn and verification caps and watch output for stalls (#359)
- agent-dealer: no default coordinator/spawn caps; session wall clocks become a 6 h hang guard (#358)

## 1.6.1 — 2026-12-22

admission drops the Runner capacity gate; warn-only CI budgets

### Changes

- agent-dealer: drop the Runner capacity gate from admission (#356)
- ci: make Unit/Verify time budgets warn-only (#355)

## 1.6.0 — 2026-12-22

Runner-dispatched portable coding attempts for Mac worker nodes

### Changes

- agent-dealer: Submit portable coding attempts directly to the Runner dispatcher (#353)
- Default operator follow-ups and replacements to Ember Dev (#352)
- NOT-1315: Remove Dealer local worker execution (#351)
- NOT-1168: Keep the worker kill guard active in Node-spawned bash (#350)

## 1.5.1 — 2026-12-21

reviewer git diff 64 MiB buffer (NOT-1310)

### Changes

- Allow large reviewer diffs before prompt truncation (#348)
- Include development tools in Dealer validation installs under NODE_ENV=production (#347)
- NOT-1308: Stream Dealer workflow changes including Runner queue waits (#345)
- NOT-1305: Replace the five-issue ceiling with live Runner capacity (#346)
- NOT-1303: Offload verification commands to weighted Runner jobs (#344)
- NOT-1302: Run Dealer attempts via leased Runner jobs (#343)
- NOT-1338: Bind Dealer workers to scoped grants and release failed Muse probes (#342)
- NOT-1337: Recover pending Dealer grant revocations after restart (#341)
- NOT-1336: Use Deck’s issued Runner grant contract in Dealer (#337)
- Restore 20% timing margin for Dealer CI Unit and Verify without reducing coverage (#338)
- Lead Linear follow-up titles with the child identifier (#340)
- Route operator-only follow-ups to the owning leader’s ledger (#339)
- NOT-1335: Allowlist Dealer CLI child environments across runtime profiles (#336)
- NOT-1301: Import a fenced temporary attempt ref into Dealer (#334)
- NOT-1307: Require authenticated Dealer API access before remote binding (#333)
- Stop visual-evidence hold from entry files in non-web repos (#332)
- NOT-1323: Auto-sync approved PR after operator round when main moved (stale base) (#331)

## 1.5.0 — 2026-12-20

Ember Dev developer agent and usage-capped worker reroute

### Changes

- NOT-1257: Reroute usage-capped Dealer workers or park the issue visibly (#329)
- NOT-1256: Add Ember Dev developer agent (Claude Code on Meta muse-ember-1.1) (#328)
- NOT-1251: Require red-first proof before the Dealer reviewer approves feature and bug-fix work (#327)
- NOT-1250: Record red-first proof for each new test in the Dealer developer handoff (#326)

## 1.4.18 — 2026-12-18

Linear dependency-fetch fix (PR 318) so one malformed externalId cannot stall queued issues

### Changes

- Use Muse Dev’s configured model for build checks and identify model access failures (NOT-1191) (#322)
- NOT-1195: Admit ready issues in startup recovery instead of only logging not_queued (#324)
- Dealer: policy_escalation repair must sync base on stale-base hold (#323)
- agent-dealer: port sentinel must not instruct stopping Deck; block worker agent-deck stop (#320)
- NOT-1185: Clear Dealer’s stale Codex cap when a fresh single window shows capacity (#321)
- Keep one malformed Linear id from failing the whole dependency fetch (#318)
- Route rendered-UI issues to Claude Dev and switch Muse to Claude after an evidence-only review (#317)

## 1.4.17 — 2026-12-17

Dealer no longer false-holds on finding-slug redaction, keeps PRs draft until exact-head green CI, and ships more merge-safety fixes

### Changes

- Keep install smoke hermetic when the caller exports PORT (#315)
- NOT-1145: Verify fixed reviewer decks without rebinding and retry Agent Deck failures once (#313)
- NOT-1146: Enable valid Muse Visual QA receipts for static builds with Playwright shell discovery (#314)
- NOT-1117: set Unit/Verify budgets to 149s/189s after 140s failed on a slow runner (#312)
- NOT-1117: Share fixtures in the five heaviest agent-dealer test files and lower Unit and Verify budgets (#311)
- Count per-file test results when Node 20 omits file summaries (#310)
- NOT-1085: Speed up agent-dealer unit tests without deleting any, keep Visual path-specific, add docs/TESTING.md (#305)
- NOT-1107: Keep finding fingerprints intact when a slug segment starts with a secret prefix (#308)
- NOT-1106: Never summarise skipped-on-draft CI as checks success (#309)
- NOT-1093: Report recovery's queued verdict only for issues in the admission queue (#307)
- NOT-1059 Keep required pull_request CI visible across YAML comments in Dealer (#300)
- NOT-1087: Require Dealer reviewers to judge desktop and 375px screenshots against UI Principle before approval (#306)
- NOT-1081: Let operator reports record expected-fail reproductions and sandbox-unavailable commands without a false hold (#304)
- NOT-1080: Re-ask on a malformed operator-round report instead of accepting a nested object as the report (#303)
- NOT-1060 Hold Dealer merges when the live PR target differs from the approved branch (#301)
- NOT-1083: Keep long finding-slug fingerprints out of operator-round redaction (#302)
- NOT-1050: Keep PRs draft through review and require exact-head green CI on the latest base after every push (#299)
- NOT-1044: Keep polling the same ready-head CI run past the wait window until verdict or stall (#297)

## 1.4.16 — 2026-12-15

Operator reports are re-asked or extracted instead of failing, and auto-merge waits up to 45 min for running ready-head CI

### Changes

- NOT-1025: Wait for running ready-head CI before holding Dealer auto-merge (#296)
- NOT-1024: Extract operator reports from wrapped JSON and retry once on parse failure (#295)
- NOT-1008: Re-ask the operator once when its operator-round report is malformed (#294)

## 1.4.15 — 2026-12-15

Divergent retry branches merge cleanly before the developer launches, and deferred base syncs run before CI repair

### Changes

- NOT-991: Accept null followUp on fixed Dealer operator findings (#292)
- NOT-987: Merge cleanly divergent retry branches before launching the developer (#291)
- NOT-976: Run a base sync that was deferred because a worker was active, before the next CI repair (#290)
- NOT-975: Keep Muse sandbox mountpoint markers out of developer commits (#289)

## 1.4.14 — 2026-12-14

Reviews that exhaust their rounds get one automatic operator round, and MCP sessions close cleanly

### Changes

- NOT-967: Refresh Visual evidence after draft promotion before asking an operator (#287)
- NOT-965: Keep the Dealer header within the 390px viewport (#286)
- NOT-961: Resolve exhausted reviews with one automatic operator round (#284)
- NOT-964: let self-contained reviews skip Deck bootstrap when tools are absent (#285)
- NOT-960: Terminate MCP sessions on close (#283)

## 1.4.13 — 2026-12-14

Dealer wait reasons show short slot and Linear blocker text instead of ticket titles

### Changes

- NOT-921: compose slot waits and Linear blocker IDs in Dealer wait reasons (#281)

## 1.4.12 — 2026-12-14

Muse Dev can select Ember 1.1 and stale retry worktrees are refreshed before Codex launches

### Changes

- NOT-919: Let Muse Dev select Ember 1.1 and log the confirmed session model (#279)
- NOT-917: Refresh stale retry worktrees before launching Codex and identify sandbox blockers (#278)
- NOT-813: Reject non-reviewer agents as issue reviewer (#277)
- NOT-802: Agent Dealer tests: enforce Deck isolation at every entry point, private HOME, no shared tmux, scratch cleanup (#276)

## 1.4.11 — 2026-12-10

Stop Dealer from keeping Muse capped after quota resets (NOT-789)

### Changes

- Dealer keeps Muse Dev capped after quota resets despite fresh capacity (#272)

## 1.4.10 — 2026-12-09

Kill a worker's whole process tree on abort and reconcile in-flight issues at startup

### Changes

- NOT-787: Aborting a worker must kill its whole process tree before deleting its temp dir (#273)
- NOT-779: Reconcile in-flight issues at startup against worker liveness and PR state (#271)
- NOT-772: Isolate Dealer tests from the production Deck and honor per-run TMPDIR (#270)
- Document deploy-time tags and batched releases (#269)

## 1.4.9 — 2026-12-03

Require reviewed SHAs for auto-merge and fresh CI for ready PRs

### Changes

- NOT-747: Agent Dealer: Require the reviewed SHA at auto-merge (#267)
- 2026-12-03-gha-budget: CI baseline for agent-dealer (#266)

## 1.4.8 — 2026-12-02

Re-probe stale capacity, support account switches and manual re-checks, and mark externally merged work done

### Changes

- NOT-733: Agent Dealer: re-check live capacity before honoring a cached usage cap (#264)
- NOT-734: Agent Dealer: mark externally merged issues done from every active state (#263)

## 1.4.7 — 2026-12-02

Clean up worker scratch

### Changes

- NOT-728: Agent Dealer: give each developer/reviewer worker session a per-session scratch root (TMPDIR) removed when the session completes (#261)
- docs: require Agent Deck for developer and reviewer workers (#260)

## 1.4.6 — 2026-11-25

Derive the CI gate from Actions runs and commit statuses when check-run reads are denied (NOT-670)

### Changes

- NOT-670: read PR checks from Actions runs and commit statuses when a fine-grained token cannot read check runs (#258)

## 1.4.5 — 2026-11-20

Restore the simultaneous-run limit control, report host sandbox start failures as host problems, and publish from GitHub Actions

### Changes

- NOT-644: Release: publish agent-dealer to npm from GitHub Actions (trusted publishing) so an agent runs the whole release (#256)
- NOT-643: Restore the simultaneous-run limit control on Dealer’s Issues page (#255)
- NOT-641: report host sandbox start failure as host problem, not version regression (#254)

## 1.4.4 — 2026-11-18

Worker prompts go over stdin, so large reviews no longer fail with spawn E2BIG on Linux

### Changes

- Developer and reviewer prompts no longer go in a command-line argument: Claude Code and Codex read them from stdin, Cursor from a private temp file. Linux caps one argument at 128 KiB, so a large review (diff plus findings) failed every attempt with `spawn E2BIG` and stopped the issue in `needs_human`. An argument that is still too large now fails early with `prompt_too_large_for_argv`. (NOT-635, #252)

## 1.4.3 — 2026-11-15

Dealer PR descriptions follow the repo template, checks use the newest run, reviewer diff limit 600k

### Changes

- NOT-628: Dealer: let the developer write the PR description and refresh it every round (#249)
- NOT-630: Dealer reviewer: raise the diff limit to 600,000 characters and send larger PRs to the operator (#248)
- NOT-629: Dealer: judge PR checks by the newest run of each check on the same commit (#247)
- NOT-575: Dealer: operator-verification gate misses real [operator] criteria and reviewer cannot read PR-body evidence (#246)

## 1.4.2 — 2026-11-05

Include cache tokens in usage_events tokens_in

### Changes

- Include cache tokens in usage_events tokens_in (#244)

## 1.4.1 — 2026-11-04

Visual QA: a failed browser probe no longer ends the developer session

### Changes

- Visual QA: a failed browser probe must not end the developer session (#242)

## 1.4.0 — 2026-11-04

Let a separate GitHub identity submit Dealer's PR review (AGENT_DEALER_REVIEWER_GH_TOKEN)

### Changes

- Let a separate GitHub identity submit Dealer's PR review (AGENT_DEALER_REVIEWER_GH_TOKEN) (#240)

## 1.3.5 — 2026-10-30

Skip the visual-evidence merge gate for repos without visual.yml

### Changes

- NOT-538: repos without visual.yml skip the visual-evidence merge gate (#238)

## 1.3.4 — 2026-10-15

Make auto-merge the default for new issues and let operators enable it on queued and in-flight issues

### Changes

- NOT-490: Let operators turn on auto-merge for queued and in-flight Dealer issues (#236)
- NOT-489: Make auto-merge the default for every new Dealer issue, including agent/API/CLI creation (#235)

## 1.3.3 — 2026-10-13

Preserve provider reset timestamps across every hard usage-cap path and reconcile active runtime caps into compact capacity displays

### Changes

- NOT-440: Reconcile active runtime caps into compact capacity displays (#233)
- NOT-439: Preserve provider reset timestamps across every hard usage-cap path (#232)
- Release script: verify the previous version tag before mutating anything (#231)

## 1.3.2 — 2026-10-12

Newest-first Latest view with reverse control, SHA-bound CI visual artifacts for reviewers, in-sandbox visual QA receipts, browser probe timeout fixes, amended execution contracts at product-scope pauses

### Changes

- NOT-422: Adopt amended execution contracts at product-scope pauses (#229)
- NOT-399: Agent Dealer (dealer side): inventory what agent-dealer has versus what Botmancers would need for a queue, status listener and non-laptop runner (#228)
- NOT-385: Agent Dealer: make “Latest” newest-first and add a reverse-order control (#227)
- NOT-384: Dealer: give reviewers SHA-bound CI visual artifacts and treat missing ones as unverified (#226)
- NOT-381: Prefer in-sandbox visual QA on browser-capable developer runtimes and persist SHA-bound receipts (#222)
- NOT-382: Reviewer browser probe: --timeout-ms and --cancel-after-ms controls never trigger (#225)
- NOT-383: CI visual job: required viewports, route interactions, base-vs-head diff, and width assertion (#224)

## 1.3.1 — 2026-10-08

Raise the configurable global execution limit to 5 and add a browser-capable reviewer sandbox probe

### Changes

- NOT-380: Prove a browser-capable read-only reviewer sandbox contract (#221)
- NOT-378: Raise the configurable global execution limit from 2 to 5 (#220)

## 1.3.0 — 2026-10-07

Run independent issues in the same repository concurrently

### Changes

- NOT-371: Allow independent same-repository issues to execute concurrently (#218)

## 1.2.16 — 2026-10-07

Keep the host awake during Dealer work, park runtime login failures for a human, and fix agent-dealer stop crash on macOS

### Changes

- NOT-369: Keep the host awake while Dealer work is active: hold a macOS sleep assertion and warn when the sleep timer is short (#216)
- NOT-370: `agent-dealer stop` crashes after success with undici setTypeOfService EINVAL on macOS (#215)
- NOT-368: A runtime login failure mid-run is retried as a generic crash: park it for a human instead of burning the infra budget (#214)

## 1.2.15 — 2026-10-07

Linear attachment download auth fix, hard-delete Dealer-local issues, and capacity probe now records why it is unavailable

### Changes

- NOT-367: Linear-hosted attachment snapshot fails with HTTP 401 because download omits LINEAR_API_KEY (#212)
- NOT-365: Hard-delete a Dealer-local issue without deleting its Linear source (#211)
- NOT-366: Claude capacity probe has failed silently since Oct 4: store the unavailable reason instead of an empty header (#210)
- docs: clarify Agent Dealer positioning (#203)

## 1.2.14 — 2026-10-07

Linear intake: attachments reach Builder sessions, editable task text, and source-issue advance verification

### Changes

- NOT-364: Snapshot Linear file attachments and expose them to Builder sessions (#208)
- NOT-362: Merged work silently leaves its Linear source issue stale: carry Linear's branch name and verify the issue advanced (#207)
- NOT-363: Reload a Linear-sourced Dealer issue and edit its task text before execution (#206)

## 1.2.13 — 2026-10-06

Inline Linear intake filters for large workspaces; parked swap box expanded by default

### Changes

- NOT-361: Add inline Linear intake filters for large workspaces (#204)
- NOT-359: show parked developer/reviewer swap box expanded by default (#202)

## 1.2.12 — 2026-10-04

Swap developer/reviewer agent on a parked issue, park usage-cap waits for a human, release pipeline script.

### Changes

- NOT-358: Swap developer/reviewer agent on a parked issue, and park a usage-cap wait for a human (#200)
- Release pipeline: scripts/release.mjs (prepare/finish/check), CI version-consistency gate, PUBLISHING.md reduced to the commands. (#199)

## 1.2.11 — 2026-10-04

Patch over 1.2.10: base conflicts are caught before the first push, and a merge no longer leaves sibling PRs conflicting.

### Changes

- **Probe for base conflicts before the first push (NOT-355)** — a conflict with the base is detected up front and the developer gets a repair round before the PR exists.
- **Post-merge sibling scan (NOT-356)** — after Dealer merges a PR, the other idle open PRs on the same repo and base are probed with `git merge-tree`; a conflicting one gets the push-only base sync (never force or rebase) and at most one conflict-repair round per episode, then re-enters the checks wait.

## 1.2.10 — 2026-10-03

Patch over 1.2.9: a developer PR that conflicts with its base while CI is pending no longer waits forever, and a Muse session that already finished no longer holds the worker until the 1-hour wall.

### Changes

- **Conflicting PR during the CI wait syncs the base instead of waiting (NOT-354)** — a PR with no checks that GitHub reports as `CONFLICTING` (no merge ref, so `pull_request` CI never starts) was read as "CI queued" and deferred indefinitely. The checks wait now reads the PR's mergeable state and routes into the NOT-310 base sync (plain push, never force or rebase; one sync and one conflict-repair round per episode), re-polling the synced head or escalating once with the conflicting files.
- **Finished Muse sessions are reaped after a short grace (NOT-342)** — a Muse session that already emitted a terminal event is killed after a 30s grace (`MUSE_TERMINAL_GRACE_MS=0` disables it) instead of at the 1-hour wall, and a provider transport failure is recorded by its real cause, not as a timeout.

## 1.2.9 — 2026-10-03

Patch over 1.2.8: CI becomes a first-class verifier (pending checks wait, screenshot artifacts, separate retry budget), operator-verified ACs gate auto-merge, and developer worktrees come with dependencies installed.

### Changes

- **CI as verifier (NOT-311)** — pending checks wait instead of timing out the session; "no checks yet" is no longer treated as a pass.
- **CI verification failures get their own retry budget (NOT-313)** — separate from infra attempts.
- **Browser screenshot CI job (NOT-312)** — PR artifacts let UI ACs be verified without the builder running a browser.
- **Operator-verified ACs (NOT-314)** — `[operator]`-tagged criteria block auto-merge until a human records the result.
- **Provision dependencies in developer worktrees (NOT-315)** — no in-session `npm install`.
- **Builder prompt states sandbox limits (NOT-316)** — plus `[agent]`/`[ci]` tag semantics, derived from launch flags.
- **Re-enqueue reviewer when a resume round leaves the head unchanged (NOT-333)**.

## 1.2.8 — 2026-10-02

Patch over 1.2.7: auto-merge recovers from a moved base branch, Planner tickets compile into frozen execution contracts, Muse developer sessions get a no-progress watchdog, and Muse capability checks stop blocking admission while unconfirmed.

### Changes

- **Sync the base and retry the merge instead of escalating (NOT-310)** — when auto-merge fails as not mergeable, Dealer syncs `origin/<base>` into the PR branch (coordinator-owned worktree, plain push, checks polled) and retries the merge once. Textual conflicts abort the sync and queue one conflict-repair developer round whose prompt names the base branch and conflicting files; a still-conflicting merge then escalates once with the file list. Bounded to one sync and one repair round per merge-failure episode; any refusal or infra failure degrades to the previous escalation. "Retry merge" is covered too.
- **Planner tickets compile into frozen execution contracts (NOT-306)** — a shared compiler parses the canonical ticket headings into a versioned `ExecutionContractV1` (mode, non-goals, exit predicate, one-PR boundary, criteria with optional evidence). Tickets using the headings are strictly validated with actionable 400s; legacy tickets are unaffected. The contract is frozen into the task snapshot, rendered in developer and reviewer prompts (reviewer may report `exitPredicateAssessment`), and shown read-only in issue detail.
- **Muse developer no-progress watchdog and timing logs (NOT-307)** — a session with no stdout bytes and no `session.jsonl` activity for 20 minutes (`MUSE_IDLE_TIMEOUT_MS`) is killed and classified `muse_no_progress`, salvaged like a normal timeout and retry-budgeted. Per-event timing is logged. Healthy but very quiet sessions have been measured up to ~40 minutes between recognized events, so the bound may need raising after the first real idle kills.
- **Muse update check no longer blocks admission while unconfirmed (NOT-308)** — admission blocks and escalates a `muse_capability` human action only on confirmed capability loss; inconclusive checks retry with bounded 1/2/4-minute backoff, then escalate.
- **Playbook-use receipts and failure signals to Deck (NOT-305)** — Dealer records which playbooks a run actually used and sends `signal_only` failure reports to Deck, correlated by a Deck correlation id across all four runtimes.
- **Muse Dev visual QA preflight (NOT-303)** — headless Chrome aborts in the Muse sandbox, so UI tickets now get a loud preflight verdict instead of a silent missing screenshot; developers end with a `Visual QA:` line and reviewers state "visual QA not run" rather than treating a missing screenshot as a pass.
- **Capacity probe failures carry their cause (NOT-300)** — failure kind and a sanitized message are recorded in `muse-probe.log` and the fallback stderr line.
- **Compact top bar** — the shell header drops the Agent Deck / Agent Dealer blurb and uses tighter padding.

## 1.2.7 — 2026-09-28

Patch over 1.2.6: friend-path dashboard polish (guided first issue, concise recovery actions, capacity severity colors) and a README landing refresh.

### Changes

- **Guided first-issue strip and calmer Issues home (NOT-287)** — a fresh profile (zero issues, including closed) sees a compact, dismissible strip above the Issues list pointing to the next step: Agents until a healthy developer and a healthy reviewer exist, then New issue. Filtered-empty lists never trigger it; dismissal persists per local profile and creating the first issue retires it. Empty admission collapses to one muted status line while queued entries, errors and human actions keep full presentation. The shell subtitle now maps the products (Agent Deck carries the method; Agent Dealer runs the issue queue).
- **Concise, safe worktree and policy recovery actions (NOT-288)** — a shared action-presentation layer and compact action card (with Details) now render human actions consistently in the home Needs-attention panel and the issue detail view.
- **Top-bar capacity numbers use shared severity colors (NOT-290)** — capacity values are colored at the same thresholds as the rest of the capacity UI.
- **README landing refresh (NOT-283)** — GTM one-liner and overview video.

## 1.2.6 — 2026-09-28

Patch over 1.2.5: Claude capacity refresh timing fix and managed-update version-switch safety.

### Fixes

- **Claude capacity refreshes before the 15-minute freshness deadline (NOT-281)** — the free `claude -p "/usage"` refresh now triggers when either 5H or 1W window is missing or at least 14 minutes old (previously only when every observation was older than 60 minutes), at most once per 14 minutes, so the async refresh normally completes before the UI marks the reading stale. Requires restarting the deployed server after upgrade to load the new trigger.

- **Managed updates no longer switch versions under a running backend, and `status` shows what is actually running (NOT-279)** — a background-downloaded managed version used to activate on the next `start`/`doctor` even while an older server kept serving, so the installed CLI version claimed fixes that were not live. The backend now reports its own version at `GET /api/version`; `agent-dealer status` shows the running backend version (or "running version unknown" for older backends — never the installed CLI version), the installed CLI version, any pending download, and "restart after current execution finishes: agent-dealer start --force" when they differ. A pending version activates only in `agent-dealer start` once no backend is live (health probe and the server's `server.pid` marker), or after `start --force` has successfully stopped the old one; a failed forced stop leaves it pending and starts nothing. `doctor` and other commands only download.

## 1.2.5 — 2026-09-27

Patch over 1.2.4: Claude capacity refresh reliability fix, CI-failure escalation and merge-base regression gate fixes, Muse developer-capability auto re-validation, and two coordinator hardening fixes.

### Fixes

- **Claude capacity refresh is now a free `/usage` command instead of a paid model turn — and it actually works** — 1.2.4's paid fallback (`claude -p "Reply with exactly: ok" --model haiku ...`) was proven a recurring paid no-op: three live attempts each overspent the $0.01 cap on ambient context alone, never emitted a usable signal, and never refreshed Claude Code's own `~/.claude.json` cache (which, per a decompiled trace, is written only by the interactive `/usage` view). A second live proof found the real fix: `claude -p "/usage"` resolves as a **local slash-command** — no model call, $0 cost, ~300ms — and returns exact 5H/1W percentages directly in its output while also refreshing the cache file, reproduced across multiple runs. The probe now uses this, default-on again (`AGENT_DEALER_CLAUDE_CAPACITY_REFRESH=off` to disable); `doctor` only speaks up when you've explicitly turned it off. Hardened per review: the cheapest-model/one-turn/no-tools bounds stay in the argv as a structural safeguard against a future CLI build where `/usage` might fall through to a real prompt, and any result lacking the local-command marker or reporting nonzero cost is rejected outright (no windows ingested, backoff engages) rather than trusted. See `docs/RUNTIME_CAPACITY.md` for both live proofs.
- **CI-failure escalation no longer hides real errors that aren't near the log tail (NOT-276)** — the excerpt builder ranked candidate windows by generic failure-keyword density alone, so this repo's own coordinator tests (which are *about* escalation/conflict/timeout handling) could out-rank a real, sparser failure elsewhere in the log; a new `STRONG_FAILURE_LINE_PATTERN` (TAP's `not ok` marker, GitHub Actions' `##[error]` annotation) now carries a large ranking weight so an explicit failure marker always wins. Also fixed: an anchored `not ok` pattern never matched `gh run view --log-failed` output (each line is prefixed with `<job>\t<step>\t<timestamp>`), and the final character-budget cap could still let an earlier, lower-ranked verbose region crowd out the real failure even after it lost the line-budget ranking — the window-selection pass now tracks a running character total in the same rank-ordered pass instead of blind-tail-slicing at the end.
- **CI's "pre-existing test failure" claim is now verified against the merge-base, not trusted (NOT-274)** — a repair round could previously assert a failing test predates the change under review with no independent check; CI now re-runs the claimed-failing test against the actual merge-base commit and only accepts the claim if it also fails there.
- **Muse Code developer shell/write capability is auto re-validated after every version change instead of pinned to a version string (NOT-277)** — Muse Code auto-updates itself, and one such update previously stopped granting developer sessions the shell/write tool silently, surfacing only as repeated generic `dirty_worktree` escalations. Each newly reported `muse --version` now runs one real developer-posture probe session (cached and persisted per version, on the on-disk binary rather than the possibly-stale long-lived serve host): capable → recorded as the confirmed baseline, admission proceeds with no manual step; missing → developer admission blocked with a `runtime_capability` issue naming the old → new version and the lost capability; probe error/timeout → fail closed with a distinct "could not verify" message, retried after a backoff.
- **Muse capacity polling's `muse serve` host no longer inherits the server process's ambient working directory (NOT-273)** — the long-lived host `MuseCapacityHost` spawns to poll usage had no `cwd` at all, so it ran wherever the Dealer server process happened to be started from; it could in the worst case run real git commits against a maintainer's own dev checkout. It now always spawns into a dedicated `resolveMuseHostCwd()` directory. Separately, real developer/reviewer spawns — whose `cwd` was already explicit — gain a defensive `assertWorktreeCwd` guard that refuses to spawn (reported as a failed start, never silently) if the resolved path doesn't look like a coordinator-managed worktree, as a safety net against a future worktree-resolution regression.
- **A clean developer-session exit that leaves the worktree dirty is now salvaged instead of escalated (NOT-275)** — a session that did real ticket-scoped work but exited cleanly (exit 0, no timeout, no usage cap) without running `git commit` previously hit the same `dirty_worktree` escalation as a crash. It's now salvage-committed the same way the crash/timeout path already handles, falling through to push/PR as if the agent had committed itself; escalation with recovery commands only fires if the salvage commit itself fails.
- **A human note on a `product_scope_decision` resolution is threaded through to the developer prompt (NOT-272)** — resolving a scope-decision human action can now carry an optional free-text note (validated the same way as `resolvedBy`/`choice`: a non-string value 400s, never 500s) that's threaded through `resolveHumanActionAndAdvanceAsync` into the next developer round's prompt, so a human's rationale for the resolution isn't lost.

## 1.2.4 — 2026-09-27

Patch over 1.2.3: Claude and Muse capacity refresh reliability fix.

### Fixes

- **Claude capacity paid fallback is now default-on instead of opt-in** — the 1h-stale, single-flighted, backed-off (60m→8h) minimal-cost probe introduced in 1.2.3 now runs by default; set `AGENT_DEALER_CLAUDE_CAPACITY_REFRESH=off` to disable spending (previously required an explicit `=paid-after-1h` to enable it).
- **Muse 5H/1W no longer stays N/A after the free host loses its observation** — capacity refresh now tries the existing no-cost same-host read first, then defaults to one restricted minimal paid turn only when either window has been unavailable or stale for an hour. The fallback is background, single-flight, time-bounded, backed off through eight hours after failures, and preserves last-good values; `AGENT_DEALER_MUSE_CAPACITY_REFRESH=off` disables it, and `agent-dealer doctor` warns whenever the paid fallback is armed.

## 1.2.3 — 2026-09-26

Patch over 1.2.2: real desktop-backed Cursor Individual capacity, a free local Claude capacity cache, Muse capacity moved onto an owned long-lived host, and provider logo/header cleanup.

### Features

- **Cursor Individual capacity reads the real desktop login (NOT-267, experimental)** — the opt-in adapter now resolves Cursor's own desktop `state.vscdb` login first (per-OS paths), falling back to the Agent `auth.json` credential; a usable login from either source wins, an unusable desktop login degrades to `unparsable`, and total absence skips the request entirely. `doctor` reports which source (if any) was found, with no paths or secrets printed.
- **Claude capacity gets a free local cache with a paid one-hour fallback (NOT-268)** — `GET /api/runtime-capacity` now reads Claude's own on-disk utilization cache directly (no cost) and normalizes it onto the same account-wide 5H/1W window keys the event path already writes, so the freshest source always wins. When no sample is under an hour old, an opt-in (`AGENT_DEALER_CLAUDE_CAPACITY_REFRESH=paid-after-1h`), single-flighted, backed-off (60m→8h) minimal-cost probe can refresh it; every attempt is logged with cost/outcome, never prompt or output.
- **Muse capacity moves onto an owned, long-lived host (NOT-269 research, NOT-270)** — research proved a one-shot `usage/read` can never observe real capacity, since Muse only reports usage to the serve host that ran the turn, and Dealer runs turns via short-lived `muse exec`. Capacity polling now maintains one server-owned `muse serve` host per process, ingests `usage/changed` as it arrives, and takes a throttled `usage/read` as the final read — newest-observed-wins, with honest `missing`/N/A until a real turn is routed through an owned host.

### UI

- **Capacity header shows exactly one pair per provider (NOT-266)** — Claude/Codex/Muse show only their tagged 5H/1W pair (missing half shown as N/A) and Cursor shows only its 1M billing-cycle window; internal sentinels, extras, and diagnostics no longer leak into the header or tooltips as bogus "other" rows.
- **Real Codex/Muse logos, icon-only capacity labels (NOT-271)** — the generic `Cx`/`Mu` glyphs are replaced with checked-in first-party-sourced logos shared across all four runtime icons; the top-bar capacity blocks drop their text label in favor of the icon plus an accessible `aria-label`, narrowing each block.

## 1.2.2 — 2026-09-23

Patch over 1.2.1: an opt-in Cursor Individual capacity adapter, configurable Linear repository mappings, a two-window top-bar capacity display, and Muse/Codex capacity repairs.

### Features

- **Cursor Individual capacity adapter (NOT-250, experimental, off by default)** — an opt-in adapter reads usage from Cursor's own account dashboard via the local Cursor login session, behind `AGENT_DEALER_CURSOR_INDIVIDUAL_CAPACITY=experimental`; unset, it stays fully disabled. The Agents page gains a corresponding experimental billing card. A poll is shared and single-flighted across the billing card and the capacity strip so both read one dashboard fetch; a transient auth/transport/rate-limit/redirect failure keeps the last-known value (served as stale) instead of overwriting it, while a malformed response or a changed credential does overwrite it to unparsable.
- **Configurable Linear label-to-repository mappings (NOT-260)** — repository resolution for a Linear ticket now also checks a persisted, editable label-to-repository mapping (`GET`/`PUT /api/settings/repository-mappings`, inline settings editor, shared picker) before falling back to the existing `repo:` label convention; a matched mapping overrides a `repo:` label when both are present, and the old `repo:` convention still applies unchanged when no configured mapping matches the ticket's labels.
- **Top bar shows both 5H and 1W capacity windows (NOT-264)** — the shell header's per-runtime summary now shows both windows as a two-line block instead of one collapsed number. Each provider's account-wide 5H/1W pair is now tagged server-side (`criticalRole` on `CapacityWindowSnapshot`, with a `runtime_capacity_snapshots` migration) so the client no longer has to infer it from labels — a fix for Codex windows getting misidentified by a hardcoded limit id and for Muse never being recognized at all. Either critical window at 0% marks the block exhausted; a partially unknown pair shows the known value plus a labeled N/A rather than guessing. The Agents-page strip also gains red/yellow coloring for runtimes under 10%/30% remaining.

### Fixes

- **Muse capacity polling repaired; Codex windows deduplicated (NOT-263)** — repairs the Muse MSP handshake (serve argv, `initialize`, `usage.window`) that had stopped returning readable windows, and deduplicates Codex's rate-limit aggregate against its own detailed buckets so the same window no longer counts twice.
- **Issues page heading duplication corrected (NOT-258)** — 1.2.1 removed the wrong duplicate: the page-level `<h2>Issues</h2>` is restored, and the actually-redundant list-section `<h3>Issues</h3>` is removed instead.

### UI

- **Issues filters collapse behind a show/hide toggle (NOT-261)** — the Issues page filter bar starts collapsed so the list is primary; a compact "Filtered" badge marks an active filter while collapsed. Apply/Reset and URL persistence are unchanged.

## 1.2.1 — 2026-09-23

Patch over 1.2.0: a merge-repair loop fix, a removed duplicate Issues heading, and a top-bar capacity summary.

### Fixes

- **Merge-repair round no longer loops on `adapter_failure` after a legitimate undraft (NOT-255)** — `validatePrIdentity` required `isDraft`, but a failed `retry_merge` undrafts the PR (`gh pr ready`) before the squash-merge attempt, so a repair/resume round on that PR always failed identity verification and never exited the loop. Draft-ness is no longer checked; branch, base, PR number, and head SHA still verify exactly as before.

### UI

- **Duplicate Issues page heading removed (NOT-258)** — the Issues screen labeled itself twice (nav link plus a content `<h2>`); the redundant content heading is gone and the New-issue action row is right-aligned in its place. List section header, counts, controls, and routing are unchanged.
- **Top-bar capacity summary (NOT-262)** — the shell header now shows a compact per-runtime capacity summary, fed by the existing `GET /api/runtime-capacity` source on the shell poll, visible on every shell route including Issues and the inline new-issue flow. Only a window that's still current renders a percent (the same freshness rule as the Agents-page strip); loading, unavailable, and stale/unknown states are distinct and never show a stale number. Separate from the Agents page's runtime-capacity strip.

## 1.2.0 — 2026-09-23

Minor over 1.1.10: three new capacity-strip adapters (Claude, Codex, Muse), a Cursor Team billing card, and a developer-prompt fix.

### Features

- **Claude capacity adapter (NOT-248)** — persists naturally observed `unifiedWindows` from Claude sessions (per-event `observedAt`, newer-row guard) so the runtime capacity strip can show Claude usage without polling an API.
- **Muse capacity adapter (NOT-247)** — reads stable MSP usage windows via `muse serve`; `GET /api/runtime-capacity` throttles a best-effort background refresh (default 5 min, `AGENT_DEALER_MUSE_CAPACITY_REFRESH_MS` to tune or disable) that never blocks or fails the read, and clears the failure sentinel on a successful or all-unparsable read.
- **Cursor Team capacity adapter (NOT-249)** — integrates the official Cursor Admin API (`POST /teams/spend`, Basic auth, paginated) to read team spend (summed per-member cents, never a team hard limit), cycle start, member count, and per-member override counts; adds a snapshot table and a 60s failure backoff. The Agents page gains a Cursor Team billing card.
- **Codex capacity adapter (NOT-246)** — reads official Codex App Server rate-limit windows (nested `rateLimitsByLimitId`, versioned handshake) with an on-demand refresh on `GET /api/runtime-capacity`.

### Fixes

- **Round-1 developer prompt states the dedicated branch is already checked out (NOT-253)** — the first-round developer prompt no longer says "implement on a fresh branch"; it now correctly states the issue's dedicated branch is already checked out by Dealer, avoiding a redundant/confusing branch-creation step.

## 1.1.10 — 2026-09-22

Patch over 1.1.9: runtime capacity visibility, simpler Linear repository selection, and richer CI-failure retry evidence.

### Features

- **Runtime capacity foundation (NOT-245)** — a new `GET /api/runtime-capacity` endpoint returns normalized per-runtime capacity snapshots (source `supported_protocol`/`observed_event`/`experimental_api`/`unavailable`; reason `unsupported`/`missing`/`expired`/`unparsable`/`stale`), backed by a new `runtime_capacity_snapshots` table and multi-window fixtures/adapters. The Agents page gains a **Runtime capacity** strip under the header showing per-runtime chips (e.g. `5H 50%`) with a distinct N/A state per reason; existing hard usage caps and the connection-health bar are unchanged. No polling yet — the strip loads once per page mount.

### Fixes

- **Linear intake no longer blocks on repository confirmation (NOT-251)** — removes the NOT-242 confirmation gate: a Linear ticket's `repo:` label now silently fills the repository field only when it resolves to exactly one valid repository, and any existing selection is otherwise preserved — switching tickets or source mode never clears it. Conflicting or invalid labels show a compact warning instead of blocking; Kick/Create goes back to ordinary required-field validation (title, valid repository, developer, reviewer), with no separate confirm step.
- **`checks_failed` retries carry the actual failing check name and a log excerpt (NOT-252)** — after a PR's checks report failure, the developer/reviewer retry reason is now the real evidence: failing check names, workflow, conclusion, and a sanitized, length-capped excerpt from `gh run view --log-failed` (ANSI/control stripped, tokens and secrets redacted, URLs stripped of query/fragment) — instead of the generic "Developer's PR checks failed." A head-SHA mismatch or lookup failure falls back to the generic reason as before; this is best-effort and never blocks or changes the retry route.

## 1.1.9 — 2026-09-22

Patch over 1.1.8: confirmed-repository Linear intake, clearer execution-report evidence, and a distinguished GitHub-timeout health state.

### Features

- **Linear intake requires an explicit repository confirmation (NOT-242)** — when a Linear ticket carries a `repo:github.com/<owner>/<repo>` label, intake resolves it via case-insensitive prefix matching and surfaces a `RepositoryConfirmRow` on the New issue form: the label's canonical repository, its provenance ("From Linear label …"), a **Change** link back to the repository control, and an explicit **Confirm** action. Kick/Create stays disabled until the confirmation matches the canonical identity exactly; changing the ticket, repository, or source mode clears any prior confirmation. Unresolved, conflicting, or invalid labels block with copy naming the problem instead of guessing a repository.

### UI

- **Execution report splits success evidence from the percentage (NOT-244)** — summary and cohort success cells on the Execution report now show the percentage as the primary figure with its evidence count (e.g. `(74/86 closed)`, `(74/86 terminal)`) rendered separately so it wraps independently. Missing coverage/success values, null P50/P95, null cohort retry rates, and null failure shares all read **N/A** instead of a blank or misleading zero. Presentation only — `GET /api/execution-report` is unchanged.

### Fixes

- **GitHub timeout reported as a network problem, not "gh CLI not found" or "Run gh auth login" (NOT-195)** — the GitHub health check now tells a `gh` timeout apart from a missing CLI or a logged-out account: missing CLI stays `ENOENT`/not-found only, a spawn timeout or connection/DNS/TLS failure now reports the new `github_unreachable` code ("Can't reach GitHub (network or keyring timeout) — check your VPN; Dealer will retry"), and everything else keeps the existing logged-out/invalid-token behavior. The dashboard's GitHub status dot and the worker's health-gated defer path both treat `github_unreachable` as a blocker, same as `github_auth`.
- **Reviewer resume re-pins to the PR live head (NOT-226)** — resolving `resume` on a reviewer-origin escalation now re-checks the PR's live head (`gh pr view`) when the issue has a PR: if the branch moved while parked, the reviewer is queued at the live head, `issues.head_sha` moves with it, and the intent reads `Reviewer re-evaluating at <live8> (was <pinned8>)`. A matching head, a missing PR, or a failed lookup keeps the previous pinned-head behavior.
- **NUL-safe runner args and surfaced setup errors (NOT-225)** — `spawnCli` sanitizes every argv entry before `spawn()`, replacing each NUL byte with the visible text `\u0000`, so a reviewer prompt embedding a PR diff with a raw NUL starts instead of throwing `ERR_INVALID_ARG_VALUE` with no pid and no log. Setup/spawn failures in the reviewer and developer effects now return `session_failed` with a `could not start: <error>` reason (logged with issue, session, and round) instead of a reason-less failure; post-spawn verification failures keep their existing `adapter_failure` behavior.

## 1.1.8 — 2026-09-22

Patch over 1.1.7: close unused ready issues, edit repository/agents before execution, and a leaner Execution report.

### Features

- **Close issue for unused ready work (NOT-239)** — a `ready` issue with no active workflow can now be retired without running it: `POST /api/issues/:id/close` atomically moves it to `closed`, removes any queue entry, and records a human-authored `issue.closed` event; repeating the call on an already-closed or `done` issue is a no-op (`alreadyClosed: true`). In the UI this is a low-prominence **Close issue** control under More actions on eligible issues, behind a two-step confirmation naming its consequences. In-flight work still uses **Abort workflow**; terminal issues show neither. The default paginated `GET /api/issues` view now excludes `closed` work (unless the `status` filter names it or the issue is opened by direct URL); `done` issues are unaffected.
- **Edit repository, developer and reviewer before execution (NOT-240)** — Issue Detail gains a **Configuration** section, always visible, showing repository, developer and reviewer. While the issue is `ready` with no active workflow, all three can be edited and saved together (repository takes the same GitHub URL / `owner/repo` forms as issue creation); a queued issue keeps its queue position and has its wait reason rechecked. After a workflow starts, the frozen inputs are read-only. Saved changes are recorded on the timeline via the existing `issue.reassigned` event, extended to carry the before/after repository alongside developer/reviewer.

### UI

- **Leaner Execution report (NOT-238)** — the report's bottom Issues list and its own Previous/Next pagination are removed as a duplicate of the Issues page; failure-evidence issue links, summary/cohort/failure analysis, filters and URL persistence are unchanged.

## 1.1.7 — 2026-09-21

Patch over 1.1.6: restores the AgentDealer name in the dashboard header.

### UI

- **AgentDealer header name restored (NOT-231)** — the dashboard header shows **AgentDealer** again (link name and title "AgentDealer — go to Issues", still linking to `/issues`), reverting the 1.1.6 display name "Monaco". The wordmark is set in the monospace `font-mono` token again, instead of 1.1.6's Avenir-first `font-ui-display`.

## 1.1.6 — 2026-09-21

Patch over 1.1.5: a filterable, paginated Issues list, a more readable Execution report, and a tidier navigation shell.

### Features

- **Issues list filters and pagination (NOT-228)** — the Issues page history now has a filter bar (search across title and external label, status, exact repository, Needs attention) that applies on **Apply**, with applied filters and the page persisted in the `/issues` query string so views are linkable and survive reload. The list shows `Showing X–Y of N` with Previous/Next, and a filter-specific empty state with **Reset** (distinct from the first-run empty state). The New issue form, Admission queue and Needs-attention panel stay global and unfiltered.
- **Paginated `GET /api/issues` (NOT-228)** — passing `page` and/or `limit` (default 25, max 100) returns `{ issues, page, limit, total, totalPages }` in stable `updated_at DESC` order, and enables the filters `q` (title / external label), `status` (comma-separated), `repo` (exact) and `needsAttention` (`1` or `true`). Filters apply only in paginated mode; without `page`/`limit` the endpoint returns the legacy array exactly as before (still honouring `status` only), so existing API consumers are unaffected.

### UI

- **Readable Execution report (NOT-229)** — clearer hierarchy on the Execution report page: percentile and coverage values are laid out as labelled figures, missing data reads **Unavailable**, large token counts are compact (e.g. `1.2K`, `1.2M`), and the failure section is now titled **Why attempts failed**. Presentation only: the `GET /api/execution-report` response is unchanged.
- **Dashboard header name and nav order (NOT-227)** — the dashboard header now shows **Monaco** as its display name (previously "AgentDealer"; unrelated to the Monaco font), and Issues now comes before Reports in the nav. The browser tab title, CLI, npm package name and `agent-dealer` command are unchanged.

## 1.1.5 — 2026-09-21

Patch over 1.1.4: execution analysis — see where time and retries go per issue and compare runtimes and models across a fleet — plus small UI and CLI polish.

### Features

- **Per-issue execution analysis (NOT-173, NOT-174)** — Issue Detail now shows execution phases, failure state, observational silence intervals, and failed-attempt/retry waste with per-attempt reuse badges. Backed by new issue and cohort execution-analysis APIs that carry quality/coverage metadata; cohort aggregates cover the full matching window (not just the current page), and attempt filters (role/runtime/model/status) scope waste, retry, reviewer and failure metrics too.
- **Runtime and model execution-comparison report (NOT-175)** — a new Execution report page under **Reports** in the nav (`/reports/execution`, backed by `GET /api/execution-report`) compares runtimes and models with URL-persisted filters, coverage tables, failure buckets, per-row waste/retry columns and cohort deep links.
- **Version on `start` (NOT-224)** — `agent-dealer start` now prints `Agent Dealer version X` (not in supervisor mode), and `agent-dealer status` labels its existing version line the same way instead of `CLI package X`.

### UI

- **New issue panel placement (NOT-223)** — the New issue form now renders directly below the header, above the admission queue. Presentation order only.
- **Avenir for UI chrome, Monaco for values (NOT-222)** — the `--font-ui-display` token now resolves to an Avenir-first system stack for navigation, headings and buttons; form fields and value-bearing selects stay in Monaco.

### Internal

- **Activity and checkpoint evidence (NOT-170, NOT-172)** — structured session activity is persisted (new `session_activity_events` table, migrated automatically on start) and silence intervals are derived from it. First-checkpoint and retry-reuse evidence is emitted from developer sessions, with the worktree HEAD captured at session start as the sampler baseline. This is the evidence the analysis above reads. It is observational only: the new emitters are best-effort and never fail or alter an attempt.

## 1.1.4 — 2026-09-21

Patch over 1.1.3: queue controls (configurable concurrency, Execute now, queued agent reassignment), safer push/repair recovery, and durable failure-cause and timing evidence.

### Features

- **Configurable active-issue concurrency (NOT-215)** — the Issues page header now sets how many issues run at once (1–2, default 1, persisted across restarts and clamped to the worker/spawn ceiling). At most one active issue per repository; same-repo waiters stay queued with a concrete reason. Lowering the limit never preempts running issues. Adds `GET /api/queue/status` and `PUT /api/queue/settings`.
- **Execute now and queued agent reassignment (NOT-217)** — a queued issue can be started immediately (`POST /api/issues/:id/execute`, `issue execute` in the CLI, and a UI action) with the same eligibility and capacity checks as normal admission; it only bypasses queue order. A queued issue's agent can be changed in the UI without losing its queue position, with an `issue.reassigned` audit event.
- **Push with lease on diverged pushes (NOT-221)** — when an `unpushed_commit` escalation has a diverged branch, the dashboard shows the diverging SHAs and offers **Push with lease** alongside Resume and Close.
- **System display font for navigation and headings (NOT-216)** — navigation, headings, buttons, selects and links now use a single `--font-ui-display` design token (a system font); Monaco is kept for operational content. It is a design token, not a user setting.

### Fixes

- **Repair rounds start from the pushed tip (NOT-219)** — a repair round is now cut from the fetched `origin/<branch>` tip rather than the clone's stale local issue branch, and the local ref is fast-forwarded (best-effort) after push. A fetch failure defers the round instead of starting from stale state.
- **Diverged push auto-recovery (NOT-220)** — when the remote tip is Dealer's last-known head and the local branch is patch-equivalent, the push is recovered automatically with a lease pinned to that SHA (auditable `branch.pushed` event, no escalation).

### Internal

- **Normalized failure causes (NOT-171)** — a shared failure-cause contract and classifier is applied to observed failures and recovery reclaims, persisted append-only in `failure_causes` with raw error/reason/log/events untouched. Legacy rows are backfilled as inferred on read.
- **Durable timing evidence (NOT-168, NOT-169)** — queue and admission wait history is now recorded as `queue.*` events. New `agent.started`, `agent.completed` and `host.suspended` events let setup, agent-process, validation and host-sleep intervals be derived exactly.

## 1.1.3 — 2026-09-20

Patch over 1.1.2: three review-loop and queue fixes so a stale base or a hand-merged PR no longer stalls issues or their dependents.

### Fixes

- **Issue branches start from the latest base (NOT-197)** — a fresh developer branch is now cut from a freshly fetched `origin/<base>` instead of the cached clone's possibly stale local base, so PRs no longer conflict with work merged while the issue was queued. The fetched SHA is recorded as the issue's `base_sha`. If the fetch fails or times out, no branch is created and the issue is deferred and retried automatically, without spending an infra attempt or a review round. Reusing an existing branch is unchanged.
- **Merge failure after approval offers Retry merge (NOT-194)** — when auto-merge fails after the review is approved, the parked action now offers **Retry merge**, **Another repair round** and **Close** instead of only Resume development or Close. The failure text is shown verbatim.
- **Closing an issue whose PR was already merged (NOT-196)** — when a human action is resolved with `close` (or an issue is aborted) and the issue's PR is `MERGED` on GitHub, the issue now ends `done` with an event recording the external merge, so its dependents are released. If the PR is open, closed unmerged, or absent, the issue is `closed` as before; if the PR state cannot be read, it is `closed` and the event records that the merge state was unknown, never `done`. `blockerVerdict` is unchanged, and an abort from a status with no route to `done` still ends `closed`.

## 1.1.2 — 2026-09-20

Patch over 1.1.1: internal groundwork for Muse Code isolation; no change to how existing runs behave.

### Internal

- **Muse Code per-attempt config (NOT-180)** — adds a module that builds the isolated config for one Muse Code attempt (single Agent Deck MCP server, sandbox on, approvals never, filtered env, reviewer write/shell disabled) and refuses restrictions that cannot yet be enforced. It is not yet wired into the Muse runner, so Muse runs are unchanged.

## 1.1.1 — 2026-09-20

Patch over 1.1.0: stop/start safety fixes (`stop` for isolated homes, `start --force` port check) and a false usage-cap deferral fix.

### Fixes

- **`agent-dealer stop` with an isolated home** — with an explicit `AGENT_DEALER_HOME` and no `run.json`, `stop` no longer falls back to the default port and terminates whatever listens there (previously it could stop your real install). It now only stops the pids recorded in that home's own `run.json`.
- **`start --force` port check** — exits with an error whenever an agent-dealer is still listening on the port after the forced stop (for example one owned by a different home), instead of launching a second server onto an occupied port.
- **False Claude usage-cap deferral** — for Claude rate-limit events, only a rejected plan-window `status` now defers an issue; a rejected `overageStatus` alone (orgs with pay-as-you-go disabled, `status` still allowed) is ignored. Other usage-cap signals (billing errors, cap error text) are unchanged.

### Internal

- `install:smoke` only runs its cleanup `stop` while its temp `run.json` still exists, so a release smoke can no longer take down the developer's running instance.

## 1.1.0 — 2026-09-20

Minor over 1.0.5: an opt-in trial of native Muse Code as the developer agent, plus review-loop, retry and Linear-error refinements.

### Features

- **Muse Code developer trial (opt-in per issue)** — supervised trial only: the PoC recommended “retry later”, and contributor-tier content may be used for product improvement, so pick non-sensitive tickets. Choose a Muse Code developer profile (pinned model) and the issue runs the normal Dev-review workflow, with Codex/Claude as reviewer (Muse cannot review). Muse gets no MCP and no Agent Deck, so a deck outage never parks it; token counts are recorded when Muse reports them, and cost is always empty (NOT-178, NOT-179, NOT-181).
- **Muse health checks** — tells a missing CLI from missing credentials from an unexplained probe failure (NOT-178).
- **Muse failure handling** — auth failures retry as infra without spending a review round, usage caps defer the issue, and a session that used Muse’s `cron_*` tools is failed and escalated to you with no retry. That last check runs after the fact and cannot prevent a job from firing (NOT-181).
- **`usage_events.model`** — developer usage records now store the model (the confirmed model for Muse, the profile’s model otherwise); reviewer rows stay empty. An automatic migration adds the column and older rows stay empty (NOT-181).

### Improvements

- **Early escalation on repeated blockers** — a file with a blocking review finding in each of the last 3 rounds raises a policy escalation naming the file(s) instead of queuing another developer round; resuming spends the skipped repair round, and three fresh rounds are needed before it can fire again (NOT-184).
- **Edit, then retry** — an issue parked at `attempts_exhausted` now lets you edit its title, description and acceptance criteria (`PATCH /api/issues/:id`); retrying re-freezes the task snapshot if any changed and records a `task_snapshot.refreshed` event (NOT-185).
- **Findings resolve themselves** — a later completed review that no longer reports a finding marks it resolved (NOT-186).
- **Clearer Linear blocker errors** — names the cause, and the rate-limit reset ETA, when blocker state is unavailable (NOT-158).

### Internal

- **Muse evaluation** — budget-first evaluation contract, headless/orchestration spike, PoC results, and the committed PoC harness in `scripts/muse-poc/` (NOT-176, NOT-177, NOT-183, NOT-187). Opt-in paid real-CLI check: `MUSE_SMOKE=1 npm run smoke:muse`.
- **Execution analysis** — contract and evidence-quality rules for analysing runs (NOT-167).

## 1.0.5 — 2026-09-19

Patch over 1.0.4: Agents list shows the effective model for profiles saved before NOT-71.

### Fixes

- **Agents list model badge** — shows the effective model (`defaultModel`, falling back to the legacy execute/plan model), so older profiles no longer show a blank model badge (NOT-80).

### Internal

- Regression tests lock the agent form's model/budget field set (NOT-80).

## 1.0.4 — 2026-09-19

Patch over 1.0.3: stop false agent-health failures from parking the queue (Claude MCP + reviewer-vs-developer admit).

### Fixes

- **Claude mcp-launch stdio** — dealer health no longer treats Claude’s MCP launch stdio as “MCP not registered”, which stuck the queue forever (NOT-155).
- **Admission role health** — only the developer must be healthy to admit; reviewer health is checked when review is due, so one unhealthy reviewer no longer parks the whole queue before development starts (NOT-156).

## 1.0.3 — 2026-09-19

Patch over 1.0.2: diagnose Linear API-key burns, and stop sleep/wake Cursor probes from parking the queue.

### Fixes

- **Linear API-key usage observability** — always-on per-operation GraphQL counters, `GET /api/debug/linear-usage`, and durable JSONL at `$AGENT_DEALER_HOME/logs/linear-usage.jsonl` (no env flag required; `AGENT_DEALER_LINEAR_TRACE=1` is stderr-only) (NOT-159).
- **Cursor probe timeouts** — soft-fail so host sleep/wake does not park the queue as unhealthy (NOT-157).

## 1.0.2 — 2026-09-18

Patch over 1.0.1: queue UX, Linear observability, docs landing, and migrate hygiene.

### Product

- **Queue reorder** — move queued issues in the UI/CLI/API (NOT-112).
- **Architecture docs** — independent-workflows design + plan + CONTEXT/README (NOT-69).

### Fixes

- **Linear GraphQL failures** — log HTTP status and rate-limit headers; 429-aware backoff for dependency fetches (NOT-152).
- **Direct-start temp home** — interrupt/`process.exit` no longer abandons the temp `AGENT_DEALER_HOME` (NOT-140).
- **Builtin agent seed** — migrate only seeds Claude/Cursor/Codex when the agents table is empty (do not resurrect deleted defaults).

## 1.0.1 — 2026-09-18

Patch over 1.0.0: auto-merge + reviewer contract fixes for the issue Dev→PR→Review path.

### Fixes

- **Auto-merge after portable repos** — merge `gh` uses the managed clone path, not `github.com/…` as cwd (that looked like `spawn gh ENOENT`). Missing clone fails with a clear reason; bad-cwd vs missing-`gh` are distinguished.
- **Friend-path docs** — install/setup tips and PROD_SETUP state `gh` + `gh auth login`, prefer managed `~/.local/bin`, and doctor green before kicking issues.

### Reviewer contract

- **Blocking / truncate ⇒ changes_requested; shippable ⇒ Merge** — reviewer + coordinator verdict contract (NOT-150) so incomplete or blocking findings cannot read as shippable.

## 1.0.0 — 2026-09-18

First major release: **issue queue + Dev→PR→Review** replaces the older run-oriented plan/execute product.

### Breaking

- **Dashboard is Issues + Agents only** — Operations, Inbox, Done, and the standalone Human actions screen are gone with the legacy run UI.
- **No more plan/execute runs** — kick an issue, watch Dev→PR→Review, resolve what needs you. Existing data stays; old outbound-delivery blockers remain resolvable.

### Product

- **Needs your attention on Issues** — open human actions live on the Issues home (count in the nav); open an issue or resolve inline.
- **Deep links** — shareable URLs for issues, issue detail, and agents.
- **Linear kick** — freer inbox filters and lookup; pick a recent repo and optional auto-merge per issue.
- **Re-import is a no-op** — a Linear ticket that already finished as an issue will not mint a duplicate.
- **Repos by GitHub repo URL** — no Agent workspace/playbook path in the product surface.

### Execution

- **One issue at a time** — new issues enqueue; Start moves one to the front. Survives crash/restart; Abort, guidance, and evidence are first-class.
- **Agent Deck from the profile** — workers use the profile’s deck; playbooks are checked before spend.
- **Reasoning effort on profiles** — set once; frozen for the run.
- **Runs recover instead of dying quietly** — caps, sleep, and timeouts no longer strand work; the issue UI shows live progress and why something failed.
- **Retries keep what already worked** — verified steps and pushed commits are reused; unpushed work shows how far the branch diverged.

### CLI

- **Issue lifecycle** — create, list, start, guidance, evidence, and actions from the CLI as well as the dashboard.

### Install path (unchanged)

- Managed: `curl …/scripts/install.sh | bash` → `agent-dealer setup` → `agent-dealer start --open` → http://localhost:2222
- Compat: `npm install -g agent-dealer`

## 0.3.0 — 2026-09-09

### Runtimes

- **`codex_local`** — first-class local Codex CLI runtime (`codex exec --json`): phase sandboxes, JSONL→artifact mapping, QA allowlist, health/models/UI, and Claude-parity session resume on feedback execute / QA
- **Model picker** — Codex models from `~/.codex/models_cache.json` (`visibility=list` only), with `gpt-5.6-sol` / `terra` / `luna` fallback
- **Health** — `codex login status` for auth; remediation points at `OPENAI_API_KEY`

## 0.2.0 — 2026-07-30

### Managed CLI install + auto-upgrade

- **Recommended install:** `agent-dealer install` (or `scripts/install.sh`) → `~/.agent-dealer/versions/` + `~/.local/bin/agent-dealer` — **existing config/queue/logs untouched**
- **Auto-update on by default** for managed installs (background check; activate on next `start` / `doctor` / `upgrade`)
- **Opt out:** `AGENT_DEALER_DISABLE_AUTOUPDATER=1`
- **`upgrade`:** managed path activates the version tree; npm-global path still uses `npm i -g` (compat)
- **doctor:** reports install kind + managed current / pending
- **Docs:** README + PUBLISHING friend path

### After upgrade

- New users: `curl -fsSL …/scripts/install.sh | bash` then `export PATH="$HOME/.local/bin:$PATH"`
- Existing `npm i -g` users: optional `agent-dealer install` (CLI binary only — no data migration)
- Restart any running daemon after managed activate

## 0.1.13 — 2026-07-21

### Review drawer

- **Arrow keys in fields** — Left/Right no longer advance the review queue while the caret is in an input, textarea, or other editable control

### Build / CI

- **Lockfile + CLI workspace pins** — CLI `@agent-dealer/shared` / `server` match the release version so `npm ci` resolves workspaces (fixes main CI 404 on unpublished scoped packages)

## 0.1.12 — 2026-07-21

### Manual task identity

- **Manual runs mint `external_id`** — set to the first run’s `id` at create (same stable task-key pattern as Linear); copied on retry. `external_label` stays null for manual.

## 0.1.11 — 2026-07-14

### Review drawer — reading surfaces

- **Result** — expand/collapse like Plan (`Show full result` / `Show summary`); defaults to full natural height instead of a tight scroll box
- **Deliverable / Document** — render markdown instead of a raw readonly textarea

## 0.1.10 — 2026-07-13

### Outbound soft gate

- **Execute may `call_service_tool`** — no longer denied mid-run so Linear/GitHub/Docmost (and similar) writes can complete; plan / reflect / qa still deny the tool
- **Prompt** — prefer draft → Approve & send for Slack/email; do not claim the tool is blocked
- **Draft schema** — `actionType: service_tool_call` → `service_draft` artifact for optional gated delivery of arbitrary deck-service writes

## 0.1.9 — 2026-07-12

### CLI — daemon lifecycle

- **`agent-dealer start --daemon`** — detached supervisor; survives terminal close; logs under `~/.agent-dealer/logs/`
- **`agent-dealer status`** — PID, port, health, log paths
- **`agent-dealer stop`** — graceful shutdown of a running daemon
- **`start --force`** — replace an existing listener on the port

### Execution pipeline — reliability

- **Orphan recovery** — `running` rows left by a restart are swept to `failed` at startup (retryable)
- **Cancel safety** — cancelling a run kills the child process; late completions no longer crash the daemon
- **Empty-plan cap** — repeated empty plan results fail after 3 attempts (no infinite spend loop)
- **Wall-clock timeouts** — plan (15m) and execute (60m) kill stalled agents and free concurrency slots
- **Global spawn cap** — plan, execute, reflect, and Q&A share `MAX_CONCURRENT_RUNS`
- **Live transcripts** — stdout streams to ndjson during the run; `/log-tail` works on in-flight runs

### Outbound send gate

- **Sent-before-deliver** — draft marked `sent` atomically before MCP call; reverted to `pending` on failure (no double-send race)
- **Retry guard** — `/retry` returns 409 while a deliver is in flight
- **Deliver timeout** — MCP outbound calls time out after 60s (`DELIVER_TIMEOUT_MS`)
- **Review drawer** — edit outbound message body before approve/send

### Security

- **Localhost only** — API binds `127.0.0.1` (not `0.0.0.0`)

### Docs

- **README** — story-first rewrite of the product path
- **PROD_SETUP** — daemon commands and ops notes

## 0.1.8 — 2026-07-11

### Playbook learning (Agent Deck 1.4.0)

- **Reflect → proposal queue** — post-review reflect posts item-delta patches to Agent Deck `POST /api/playbook-patches` (`source: dealer`) instead of inline apply/dismiss in the review drawer
- **Review drawer** — shows proposal id, rationale, and **Review in Agent Deck** link; accept/reject happens in the deck dashboard
- **Prompt** — reflect outputs `{ rationale, ops[], evidence? }` (prefer `add_item` gotchas over full-body rewrites)

### CI

- **GitHub Actions** — build, typecheck, unit tests, and `flow:verify` API gates on every push/PR to `main`
- **flow:verify** — CI-safe when Claude CLI is absent (retry gate before approve; accepts fast-fail execution states)

## 0.1.7 — 2026-07-08

### Fixed

- **Cursor CLI** — resolve and invoke `cursor-agent` directly (`cursor-agent login`, `-p`, `--list-models`, `status`). Fixes `cursor_local` on machines that only have the standalone CLI from `cursor.com/install`, without the editor's `cursor agent` shim.

## 0.1.6 — 2026-07-08

### Plan review UX

- **Replan with feedback** — compact button under Plan review expands a comment box; agent revises from your notes (`draft-plan` accepts `feedback`)
- **Edit & replan / execute** — direct markdown edit with **Replan**, **Execute**, or **Cancel** (cancel warns and reverts unsaved edits)
- **Pipeline panels** — In Planning / In Progress ticket overlays use solid `#0F0F0C` so lists are readable over Review Plan
- **Drawer scroll** — plan, result, done, and Q&A markdown panels flow in the main drawer scroll (no nested scroll traps)

### CLI

- **`agent-dealer upgrade`** — install a specific or latest published version (`--to`, `--yes`)
- **Update check on start/doctor** — throttled npm registry check; optional prompt or `AGENT_DEALER_AUTO_UPGRADE=1`

### Changed

- **Result Q&A** — `cursor_local` runs can ask questions (ask mode + session resume fallback)
- **API** — `POST /api/runs/:id/draft-plan` accepts optional `feedback` and `editedMarkdown` for guided replans

## 0.1.5 — 2026-07-08

### Result Q&A (`docs/superpowers/specs/2026-07-07-result-qa-and-plan-delegation-design.md`)

- **Ask the agent** — question box in the review and done drawers; a new read-only `qa` phase resumes the execute session (`Read,Glob,Grep,Skill` only, fixed 6-turn / $0.25 cap) instead of re-running execution
- **Append-only thread** — each exchange persists as a `result_qa` artifact; latest artifact per `exchangeId` wins; one pending question at a time
- **Retry carries the discussion** — answered exchanges render as `## Review Q&A` in the execution prompt, inherited from the lineage parent, so a retry needs no copy-paste
- **Graceful fallback** — expired execute session answers from artifacts (approved plan, execution outcome, deliverable) and the UI flags it; a failed Q&A never changes run status
- **API** — `POST /api/runs/:id/qa`; `qa` usage lines roll up as `Q&A` in the usage summary

### Changed

- **Approving a plan with open questions is now an explicit delegation.** The button reads "Proceed — agent decides", the approve route records a `plan_answers` artifact with the new `delegated` outcome, and the execution prompt lists the unanswered questions under `## Unanswered plan questions`. Previously the questions were silently dropped, so the executor never learned the planner had flagged the plan as underspecified.

## 0.1.4 — 2026-07-08

### Outbound send gate (`docs/PRD_SEND_GATE.md`)

- **Enforcement** — `--disallowedTools` blocks `call_service_tool` in all phases; execute gains `list_service_tools`; `Bash` removed for communication/email tasks
- **Draft contract** — execute replies end with a fenced JSON outbound block; server extracts `slack_draft` / `email_draft` artifacts (pending) and strips the block from stored results
- **Approve & send** — result review delivers stored `toolCall` verbatim via Agent Deck MCP, persists `send_receipt`, then transitions to done; deliver failure keeps run in review
- **Dashboard** — outbound section in review drawer; `pendingSendCounts` on snapshot; done runs show sent badge when receipt exists
- **Verification** — `packages/server/src/queue/send-gate.test.ts`; `scripts/poc/agent-deck-send.ts` (skip when Slack env unset)

## 0.1.3 — 2026-07-07

Plan questions, review-drawer execution config, and correctness fixes from code review.

- **Plan questions (F2/F3/F4)** — structured option cards; free-form answers trigger replan; 2-round cap; self-triage auto-approve for trivial plans; needs-answer lane + badges
- **Review drawer** — execution model/budget on plan approve, plan answers, kick, and retry; usage lineage rollup with at-cap highlights; collapsible trace/replan sections
- **Correctness** — guard execute model/budget passthrough (null Default no longer wipes seeded values; null clears run-level budget override); snapshot usage caps at persist time; plan approve marks triage consumed before transition; redraft path skips execution config; triage fence stripped on parse fallback
- **API** — `POST /api/runs/:id/plan/answers`; snapshot fields `awaitingAnswerRuns`, `openQuestionCounts`, `autoApprovedRunIds`

## 0.1.2 — 2026-07-06

Configurable per-phase budgets; real runs default to Claude runtime limits (no CLI caps).

- **Budget model** — plan and execution resolved separately; omit `--max-turns` / `--max-budget-usd` when unset (runtime default)
- **Agent defaults** — optional plan/execution max turns and USD on Agents page
- **Per-run overrides** — plan review (replan + approve) and execution kick accept phase budgets
- **UI** — `PhaseConfigRow`: model · turns · max USD in one row per phase
- **Testing** — `flow:verify` passes explicit test caps; legacy `budget_json` maps to execute-only

## 0.1.1 — 2026-07-06

Patch: production config loading for npm install users.

- CLI `start` / `doctor` load `~/.agent-dealer/.env` before port resolution and server spawn
- Bundled install listens on **2222** (ignores legacy `PORT=2221` in old templates)
- `doctor` reports `LINEAR_API_KEY` and effective port; setup template defaults to 2222

## 0.1.0 — 2026-07-06

First agreed daily-driver release (git tag `v0.1.0`).

### Operations & review

- Four-column Operations layout: narrow In Planning / In Progress strips + Review Plan / Review Result
- Markdown preview for plans, deliverables, and approved plan in review drawer
- Lineage **usage rollup** (plan, execute, retry, total) and **chronological reasoning trace**
- Execution **retry** re-runs with same approved plan (not replan); Linear → In Progress
- Retry continues prior work (`--resume`, deliverable seed, prompt/trace context)

### Integrations

- Linear write-back at plan / review / retry / done milestones
- Post-review playbook reflect + propose-confirm patch (Agent Deck)

### Install

```bash
npm install -g agent-dealer
agent-dealer setup
agent-dealer start --open
```

Dashboard + API on **http://localhost:2222** (bundled static UI).
