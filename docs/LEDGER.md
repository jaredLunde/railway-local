# Ledger

Everything the owner asked for on 2026-12-05, one row each. This file is the answer to "how do I
know it was actually done". Rules:

- A row is **open** until its evidence exists. Evidence is a commit, a passing test named here, a
  scoreboard row, or a published page. A sentence is not evidence.
- Rows are closed by an **independent verifier** (an agent that did none of the work and checks the
  evidence against the code and by running it), never by whoever did the work. The verifier writes
  the date and what it ran.
- Nothing is removed. A row that turns out wrong is marked wrong and replaced.
- Read with `docs/DIRECTIVES.md` (the instructions) and `docs/ARCHITECTURE.md` (the system).

Status: `open`, `in progress`, `done, unverified`, `verified <date>`, `blocked: <on what>`.

## A. The root error: the sandbox is the workspace

| # | What must be true | Evidence required | Status |
|---|---|---|---|
| A1 | Research is on record: what a sandbox is, the two patterns, how coding agents and Railway's own products use sandboxes, with sources | `docs/design/workspace.md` section "Research", incl. the monorepo findings | in progress |
| A2 | A replacement design exists: code lives in the sandbox; the agent's tools read, edit, search and run there; a fork is code and data together; work leaves by git; per job, what the user and agent do and see | `docs/design/workspace.md`, reviewed by the owner | open |
| A3 | Inventory of every place the local-checkout assumption is baked in (follower, source upload, records, tools, skill, harnesses, panel, docs) | list with file:line in `docs/ARCHITECTURE.md` "out of place today" | in progress |
| A4 | The repo is cloned into the sandbox at create, at a known commit, with the user's uncommitted work carried in once if they start from a dirty tree | harness check; architecture test | open |
| A5 | The agent has file tools in the sandbox (read, write, edit, search, list) and commands, at interactive speed | MCP tools; unit tests; scoreboard latency rows per tool | open |
| A6 | A save in the sandbox triggers the rebuild there; no sync pipe on the path | loop harness; scoreboard "save → verified" row | open |
| A7 | No tool ever answers on stale code | test that fails if it does | open |
| A8 | A fork carries the workspace: code alternatives can be tried n ways, each fork with its own code and its own data | S9 story with three code alternatives, green, real thread | open |
| A9 | Work leaves the sandbox by git: a branch the user can fetch, review and merge; nothing is stranded when a sandbox is destroyed (destroy refuses or saves unpushed work) | harness check incl. the destroy-with-unpushed-work case | open |
| A10 | Resume returns to the workspace as it was left (code included) | S7 story, green, real thread | open |
| A11 | The local follower is either removed or kept only for the local-Docker job (S8), and the architecture says which | architecture document; architecture test | open |
| A12 | Skill and server instructions teach the right model; nothing tells an agent to edit locally for a sandbox | grep-based test over `mcp/skill/**` and instructions | open |
| A13 | All nine storyboards re-run green on the corrected model by real threads | `test/reports/*` green; ladder | open |
| A14 | Storyboards page, proof page and films redone on the corrected model; the pages published today are marked as showing the superseded model until then | republished artifacts; banner on the old versions | open |

## B. Speed: every job as fast as possible, provably

| # | What must be true | Evidence required | Status |
|---|---|---|---|
| B1 | Scoreboard exists: per job, its own measure, baseline, latest, floor, and seconds still ours, with commits and three runs | `docs/speed/index.html`, `test/reports/bench-boards.json` | in progress |
| B2 | Each job measured as the user story at realistic length, by real thread and by replay | scoreboard columns; counts stated | in progress |
| B3 | Exec floor (2.1 s per call) broken down and cut; batch or session primitive in Backboard | `docs/speed/backboard.md` before/after; Backboard tests; validators green | in progress |
| B4 | Tool calls: one exec each; status waits on the awaited thing; failures immediate; results verified | `docs/speed/mcp.md` before/after per tool | in progress |
| B5 | In-sandbox loop: save → rebuilt → live → known, each pole at its floor; web measured | `docs/speed/loop.md` before/after | in progress |
| B6 | First bring-up: nobody waits for a build already done (automatic templates on current data; needs Backboard data-less capture) | `docs/speed/sandbox.md`; test of the fresh-data rule | in progress |
| B7 | Forks start as the copies they are; isolation guard verified before any container; the 1-of-12 failure explained and fixed | `docs/speed/sandbox.md`; isolation harness | in progress |
| B8 | Per job, residual that is ours is zero or is a listed decision for the owner | scoreboard residual table | open |
| B9 | No speed change turned a storyboard red | ladder clean after the push | open |

## C. Architecture

| # | What must be true | Evidence required | Status |
|---|---|---|---|
| C1 | `docs/ARCHITECTURE.md` exists and is true: layers, state owners, flows per job, invariants with tests, placement rules, the experience per job | the file; verifier spot-checks 20 claims against code | in progress |
| C2 | Boundaries are enforced mechanically | `test/architecture.test.ts` in `npm test` | in progress |
| C3 | Everything listed "out of place today" is moved to its place or is a listed decision | each item closed with a commit | open |
| C4 | The architecture describes the corrected model (section A), not the superseded one | verifier read-through | open |

## D. Keeping it

| # | What must be true | Evidence required | Status |
|---|---|---|---|
| D1 | Directives written where they survive compaction | `docs/DIRECTIVES.md`; memory entry pointing at it | done, unverified |
| D2 | All work committed locally at milestones in both repos | `git log` in both; clean `git status` at each report | in progress |
| D3 | Owner gets push notifications for milestones, results and real decisions | sent at each | in progress |
| D4 | No stray sandboxes, templates, locks or processes left by agents | verifier lists the fixture environment and processes | open |
| D5 | Tracker (`docs/ubersandbox-scope.md`) reflects the corrected model and points here | the file | open |

## E. Waiting on the owner

| # | Question | Status |
|---|---|---|
| E1 | Remove the orphan RBS volume on the dev stacker (one remove call, cannot be undone)? | open |
| E2 | Delete 3.8 GB of raw footage no film uses? | open |
| E3 | Push the monorepo branch / give railway-local a remote (off-machine backup)? | open |
| E4 | Mask the owner's first name on published pages before sharing? | open |
| E5 | Platform review design questions: host freeze; drain and failover; RBS forks product-wide and unmetered | open |
| E6 | `railway login` (CLI config was wiped earlier) | open |

## Verification log

(The verifier appends here: date, row, what it ran, result.)
