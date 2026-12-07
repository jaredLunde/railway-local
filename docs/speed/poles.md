# Poles per job

The instrument for directive 2a (docs/DIRECTIVES.md): each job's time broken down by pole and owner, so that every
pole that is ours is either removed or kept for a stated correctness reason.

Built on 2026-12-07 only from reports in `test/reports` as they are on local main. No run was made for it.

## How to read it

- **Wall**: for S1, S2, S9 the sum of every step of a run (the story plus the teardown the board also times); the
  story's own figure is given beside it. For the thread jobs, `threadWallSeconds`.
- **Seconds** are means of the warm runs of the latest round; the cold run is its own column where the round has one.
- **Owner**: *ours* (rlocal, the MCP server, Backboard, the frontend) or *not ours* (VM boot, the platform's fork,
  the real build, the real command, the model's own time). *bench* marks the board's own verification calls, which a
  user's story does not contain.
- **Known**: *measured* names the report field; *inferred* says from what; *unknown* means the report does not carry
  the split.
- **Unattributed** rows are findings: the report holds the seconds and not what they were spent on. Each names the
  timing mark that is missing.
- A code line is given only where it was read for this table. "not read" means the line was not looked at, not that
  there is none.

Report fields used, per step of a run in `bench-boards.json`: `ms`, `floorMs` and `floor` (the board's own split:
platform seconds from this machine's marks, build and pre-deploy seconds from the sandbox's events), `execs`,
`execMs`, `gqlMs`, `detail.platformMs`, `detail.buildMs`, `detail.preDeployMs`; per run `facts.checks[]`
(`promotion.ms`, `promotion.set.steps[]`), `facts.editModes[]` (`confirmed.ms`, `synced.<service>.printedAfterMs`,
`editSaid`), `facts.upFirstLines`.

## What has no report

- **S4** and **S6**: no report on either scoreboard file carries a timed run of them. `bench-boards-threads.json`
  holds no S4 or S6 entry and `bench-boards.json` has no S4 or S6 round. No table can be made.
- **S3, S5, S7, S8** have only real-thread rounds, marked in the report "under load: measured beside other
  functional runs, not a quoted timing". Their tables split the wall by tool only.
- **S9**'s latest board round is on ab9a8b6 (r2612070859), two code rounds old; S1 and S2 are on 8419664.

## S1: iterate (r2612071537, product code 8419664)

Wall (sum of steps): cold 286.3 s, warm 150.6 and 137.7 s (mean 144.2). Story: cold 275.6 s, warm 135.4 and 126.3 s.

| Pole | Warm s | Share | Cold s | Owner | Known |
|---|---|---|---|---|---|
| `railway_up`: platform, sandbox asked for to first exec answers | 14.4 | 10% | 13.4 | not ours (VM create and boot) | measured: `detail.platformMs` |
| `railway_up`: the builds | 0 | 0% | 95.6 | not ours (the real build) | measured: `detail.buildMs` |
| `railway_up`: the api's pre-deploy command | 7.7 | 5% | 11.9 | not ours (the real command) | measured: `detail.preDeployMs` |
| `railway_up`: the rest | 19.7 | 14% | 36.1 | unattributed | unknown: `ms` minus the three above |
| check 2 (turn 3): the check itself | 22.3 | 15% | 8.3 | unattributed (ours, probes and two pages) | unknown: step `ms` after `promotion.ms` is taken off |
| check 1: the check itself | 10.4 | 7% | 9.7 | unattributed (ours, probes and two pages) | unknown, same |
| check 2: promotion, the set's steps | 11.2 | 8% | 9.6 | ours, split below | measured: `facts.checks[].promotion.set.steps[]` |
| check 2: promotion, production build at check time | 0 | 0% | 15.5 | not ours (the real build); when it is paid is ours | measured: `promotion.ms` 25.1 minus the steps' sum 9.6, with `services.*.built: true` |
| check 1: promotion, the set's steps | 10.4 | 7% | 12.5 | ours, split below | measured, same field |
| `railway_down destroy` | 11.3 | 8% | 10.1 | unattributed (ours: the client's `sandbox destroy`) | unknown beyond `gqlMs` 1.1 to 1.6 s |
| edits: the board's own verification (curl, `railway_run` in db) | 8.9 | 6% | 9.4 | bench | measured: step `ms` |
| edits 2 to 10: `railway_edit` and `railway_read` calls | 6.9 | 5% | 7.1 | ours and distance | inferred: about 0.6 to 0.8 s a call; one exchange is about 0.32 s of distance (docs/speed/loop.md) |
| edit 1, first after the check: `railway_edit` | 5.4 | 4% | 1.1 | ours, see below | measured: `facts.editModes[0].confirmed.ms` 5.6 and 3.2 s, `printedAfterMs` 5.4 and 3.1 s |
| edit 1: wait until visible | 0.2 | 0% | 33.3 | ours (the hold of the automatic save) | measured: step `ms`; cause from the reply |
| edits 2 to 10: wait until visible | 4.7 | 3% | 2.9 | not ours (the web dev server's own reload) | measured: step `ms`, all booked as floor |
| two migration writes | 3.8 | 3% | 3.7 | not ours for 76 to 88% (the pre-deploy command) | measured in an earlier round: `lastLive.ms` against the call |
| search, list, curls, one `railway_run` | 3.8 | 3% | 3.9 | bench | measured |
| platform: the sandbox leaves the live list | 2.0 | 1% | 0.5 | not ours | measured |
| `railway_plan` | 0.7 | 0% | 0.7 | ours | measured |

Promotion, the set's steps (seconds, the six checks of the round, lowest to highest):

| Step | s | Owner | Code | Kept for |
|---|---|---|---|---|
| start the services and the router | 3.1 to 8.2 | ours | `src/beside.ts:248` | not read what it waits on |
| wait for every service to be healthy | 1.5 to 3.3 | ours, bounded by the service's own health probe | `src/beside.ts:295` | correctness: the check must run against a set that answers |
| pre-deploy | 0.9 to 3.1 | not ours (the real command) | `src/beside.ts` (between 220 and 248) | correctness: the set runs on the data its image expects |
| create the containers and the network | 1.0 to 2.1 | ours | `src/beside.ts` (between 205 and 220) | not read |
| join the shared stores to its network | 0.5 to 1.0 | ours | `src/beside.ts:220` | correctness: the set reads the same data as the dev servers |
| remove what was left of an earlier set | 0.05 to 0.17 | ours | `src/beside.ts:205` | correctness |

Notes on the ours poles:

- **The hold after a cold start, 33.3 s.** The board's `floor` books these seconds as "build", which is wrong: no
  build of this edit ran. In the same position in round r2612071315 the reply said "generation 2 (generation 1 is
  live; 2 is written and waits for a hold)" and `editSaid` was "none"; the daemon's record of the generation says
  reload seen, 371 ms. The hold is `src/workspace-server.ts:1249` to `1288` ("no build and no apply starts while a
  save of this machine is being taken"). It is there so that the disk a save captures is whole. Whether a dev
  server's reload needs to wait for that is the question of the fix in flight (fifth-round-hold). Removable for a
  reload; the report cannot say for a build.
- **First edit after a check, 5.4 s against 0.6 to 0.8 s for a later api edit.** The call waits for the dev
  server's own reload line (`src/dev-mode.ts`, the sync's wait; line not read), and that line came 3.1 and 5.4 s
  after the write. Why the reload is slow right after a check is unknown: the report does not say what else ran in
  those seconds. This is `s1.edit.api` 7.9 s against its 0.5 s floor.
- **The production build after a dev edit.** In the cold run it was paid inside the turn-3 check (15.5 s). In the
  warm runs the turn-3 check found new image tags with `built: false`, so the build had run before the check; the
  report holds no time for it.
- **`railway_up` 10 execs cold, 3 or 4 warm.** `execMs` sums to 171.5 s cold and 33 to 42 s warm, more than the
  step, so the execs overlap and one of them is the start itself. The count is not seconds; no split by exec is in
  the report.
- **`railway_check` 2 execs** on each of its two steps, in the cold run only (7.2 s of exec time); 0 in warm runs.

Missing marks: the phases of the start inside the sandbox (the board reads only `up:pace` from
`/work/.rlocal-timing.jsonl`, `test/bench/boards.ts` in `notePaces`); the check's probes and its pages as separate
times in `railway_check`'s result (`mcp/server.ts:1503`, `sandboxCheck`; pages asked at `mcp/server.ts:2899`); the
client's `sandbox destroy` phases (`mcp/server.ts:1644`, `sandboxDown`).

## S2: verify a migration three ways (r2612071419, product code 8419664)

Wall (sum of steps): cold 289.0 s, warm 136.8 and 138.2 s (mean 137.5). Story: cold 266.3 s, warm 124.3 and 122.1 s.

| Pole | Warm s | Share | Cold s | Owner | Known |
|---|---|---|---|---|---|
| forks online: the platform's copies | 13.5 | 10% | 51.3 | not ours (platform fork, one copy at a time) | measured: `detail.platformMs` |
| forks online: the rest | 25.4 | 18% | 25.1 | unattributed (fork VM boot is not ours; the slice coming up in each is) | unknown: `ms` minus `platformMs` |
| `railway_up`: platform | 13.7 | 10% | 12.4 | not ours | measured: `detail.platformMs` |
| `railway_up`: the build | 0 | 0% | 77.3 | not ours | measured: `detail.buildMs` |
| `railway_up`: pre-deploy | 6.8 | 5% | 14.6 | not ours | measured: `detail.preDeployMs` |
| `railway_up`: the rest | 15.5 | 11% | 33.8 | unattributed | unknown |
| `railway_down destroy` (base and the kept fork) | 12.4 | 9% | 12.2 | unattributed (ours) | unknown beyond `gqlMs` 5.0 s |
| `railway_down keep` (deletes two forks) | 10.8 | 8% | 11.2 | unattributed (ours) | unknown beyond `gqlMs` 2.2 s |
| local try: `railway_up` on this machine | 10.4 | 8% | 11.3 | unattributed (local Docker and ours) | unknown: no floor is recorded for a local start |
| local try: `railway_status` with nothing running | 8.0 | 6% | 8.0 | ours | measured: step `ms`; `gqlMs` 0.5 s; the other 7.5 s unattributed |
| `railway_fork` call | 4.2 | 3% | 5.6 | ours | measured: step `ms`, 1 or 2 execs |
| the board's own verification | 4.1 | 3% | 4.6 | bench | measured |
| `railway_status` after the fork job was done | 3.3 | 2% | 3.8 | ours | measured: step `ms`, 3 calls |
| edit in the surviving fork | 2.7 | 2% | 2.3 | ours and distance | measured |
| `railway_run` in each fork | 2.6 | 2% | 2.4 | not ours for 1.5 s (the candidate's own run) | measured: `floorMs` |
| platform: the sandboxes leave the list | 1.8 | 1% | 10.5 | not ours | measured |
| local: down | 1.6 | 1% | 1.6 | ours and local Docker | measured |
| `railway_plan` | 0.7 | 1% | 0.7 | ours | measured |

Notes:

- **A status on a machine where nothing runs takes 8.0 s** in all three runs, with `wait_seconds: 0`. The code path
  is `toolStatus` and `localStatus` (`mcp/server.ts:734`, `792`); it loads the project and, when stopped, asks for
  the environment's listing. Which of the two holds the 7.5 s is not in the report. Nothing in it is a correctness
  wait that I could read; removable until shown otherwise.
- **`railway_down`** runs the client's `sandbox destroy` (`mcp/server.ts:1661` and `1696`). The comment there says
  nobody waits for the platform to act, yet the call takes 10.8 to 12.4 s with 2 to 5 s of API time. What the other
  7 to 9 s wait on in `src/sandbox.ts` was not read. `keep` is in the story; `destroy` is teardown.
- **Forks online, the rest: 25 s** warm and cold alike, so it does not depend on the platform's copy. It holds the
  fork VMs' boot (not ours) and the slice coming up in each fork (ours). The report has `execMs` 75 s over three
  forks at once and no phase split.

Missing marks: per fork, copy done, VM reachable, slice up (`test/bench/boards.ts`, the "forks online" step reads
only the first copy asked for and the last fork RUNNING); the local start's phases.

## S9: fan out and compare, four forks (r2612070859, product code ab9a8b6)

Wall (sum of steps): 158.9, 159.8 and 132.7 s (mean 150.5), all warm. Story: 139.7, 142.6, 119.8 s. No cold run is
in this round. The round is two code rounds old.

| Pole | Warm s | Share | Owner | Known |
|---|---|---|---|---|
| forks online: the platform's copies | 16.8 | 11% | not ours | measured: `detail.platformMs` |
| forks online: the rest | 25.3 | 17% | unattributed, as in S2 | unknown |
| `railway_up`: platform | about 19 | 13% | not ours | measured: `detail.platformMs` (20.6 s in run 2; the mean is the step's floor less the pre-deploy) |
| `railway_up`: pre-deploy | about 6.7 | 4% | not ours | measured: `detail.preDeployMs` |
| `railway_up`: the rest | 16.1 | 11% | unattributed | unknown |
| `railway_sweep`: the slowest candidate's own run | 11.8 | 8% | not ours (the real command) | measured: `floorMs`, the tool's per-candidate ms |
| `railway_sweep`: the rest | 9.8 | 7% | ours | measured: `ms` minus `floorMs`; 6 or 7 execs, `execMs` 56.6 s over four forks |
| `railway_down destroy` | 14.6 | 10% | unattributed (ours) | unknown beyond `gqlMs` 7.0 s |
| `railway_down keep` (deletes three forks) | 13.2 | 9% | unattributed (ours) | unknown beyond `gqlMs` 5.9 s |
| `railway_fork` call | 5.7 | 4% | ours | measured, 1 or 2 execs |
| `railway_status` after the fork job | 3.7 | 2% | ours | measured, 3 calls |
| edit in the surviving fork | 2.5 | 2% | ours and distance | measured |
| `railway_status` after the start job | 2.1 | 1% | ours | measured |
| platform: leaves the list | 1.8 | 1% | not ours | measured |
| `railway_plan` | 1.1 | 1% | ours | measured |

Notes: the sweep's 9.8 s over its candidates' own run is where its 7 execs go (`mcp/server.ts:2102`, `toolSweep`;
what each exec is was not read). Nothing in the report says whether they run one after another.

## S9 as a real thread (t2612071513, 52 of 56, not green)

Thread wall 760 s; tools 647 s; model and the rest 113 s (not ours).

| Pole | s | Share | Owner | Known |
|---|---|---|---|---|
| `railway_status`, 3 calls | 411.9 | 54% | unattributed: the waits for the start, the forks and the sweep | measured: `toolSecondsByTool`; nothing inside |
| model and the rest | 113 | 15% | not ours | measured: `modelAndOtherSeconds` |
| `railway_run`, 5 calls | 108.7 | 14% | unattributed (the command's own time is not recorded) | measured by tool only |
| `railway_sweep`, 1 call | 101.6 | 13% | unattributed | measured by tool only |
| `railway_down` | 16.4 | 2% | ours, as above | measured |
| the frame's own refreshes | 490.9 s over 163 calls, 3.0 s a call | beside the wall, not in it | ours | measured: `frameRefreshes` |

The frame's refresh at 3.0 s a call with forks on screen (0.35 s a call in S1's thread, 0.85 s in S2's) is the view
pole of fifth-round-view. It is not the agent's time; whether it slows the agent's calls on the same server is not
in the report.

## S3: build fails, crash, fix (thread t2612071410, green 39 of 39)

Thread wall 306 s; tools 252 s; model and the rest 54 s. The start was cold ("this start builds from nothing").

| Pole | s | Share | Owner | Known |
|---|---|---|---|---|
| `railway_status`, 4 calls | 232 | 76% | unattributed: VM, the builds, the crash, and ours | measured: `toolSecondsByTool` |
| model and the rest | 54 | 18% | not ours | measured |
| `railway_check` | 7.2 | 2% | ours | measured by tool |
| `railway_logs`, 2 calls | 6.1 | 2% | ours | measured by tool |
| `railway_plan` | 3.7 | 1% | ours | measured by tool |
| the rest (up, edit, read, search) | 2.7 | 1% | ours and distance | measured by tool |

Milestones the report does carry (`numbers`): ask to the build failure shown 110 s, to the crash 222 s, to green
293 s; the last fix saved at 229 s, green 64 s after it. Each of the two edits said "api is rebuilt for it (it runs
its production image)", so both fixes paid a real build.

## S5: debug on a copy of production (thread t2612071316, green 46 of 46)

Thread wall 347 s; tools 262 s; model and the rest 85 s. The start was cold.

| Pole | s | Share | Owner | Known |
|---|---|---|---|---|
| `railway_status`, 2 calls | 184.7 | 53% | unattributed | measured by tool |
| model and the rest | 85 | 24% | not ours | measured |
| `railway_check`, 1 call | 63.7 | 18% | unattributed (promotion, a production build, probes, pages) | measured by tool only |
| `railway_plan` | 7.3 | 2% | ours | measured by tool |
| the rest | 6.8 | 2% | ours and distance | measured by tool |

Milestones: ask to ready 198 s; edit to visible 24 s (one api edit on a dev server). The 24 s is the same shape as
S1's hold after a cold start; this report does not hold the reply's words, so that is inferred.

## S7: start from a template (thread t2612071239, green 37 of 37, two threads)

Thread wall 261 s (163 and 98); tools 190 s; model and the rest 71 s.

| Pole | s | Share | Owner | Known |
|---|---|---|---|---|
| `railway_status`, 4 calls | 112.7 | 43% | unattributed | measured by tool |
| model and the rest | 71 | 27% | not ours | measured |
| `railway_check`, 2 calls | 35.9 | 14% | unattributed | measured by tool |
| `railway_save` | 26.7 | 10% | unattributed (the platform's capture and ours) | measured by tool |
| `railway_run`, 7 calls | 7.2 | 3% | ours and the commands | measured by tool |
| plan and up | 7.8 | 3% | ours | measured by tool |

The report's own pair (`numbers`): bring-up from nothing 52.1 s (sandbox 13.9 s, ready 21.8 s), from the template
36 s (sandbox 7.9 s, ready 13.1 s).

## S8: no IaC file (thread t2612071239, green 32 of 32, on this machine)

The report says `threadWallSeconds` 0. That is a fault of the instrument, not a time: the harness
(`test/harness/no-iac-t3.ts`) writes no `timings`, and the board summed nothing. Its turn check says 50 s. Fixed in
`test/bench/thread-wall.ts` on this branch for the next round; the stored round still says 0.

| Pole | s | Share of 50 s | Owner | Known |
|---|---|---|---|---|
| model and the rest | about 21 | 42% | not ours | inferred: 50 s from the check's detail, minus tools 29 s |
| `railway_plan`, 2 calls (10.6 and 2.7 s) | 13.3 | 27% | ours | measured: `toolSecondsByTool` and `observations.serverTrace` |
| `railway_status`, the wait | 10.2 | 20% | unattributed (local Docker and ours) | measured by tool |
| `railway_up` | 3.1 | 6% | ours | measured by tool |
| check and logs | 2.3 | 5% | ours | measured by tool |

The first `railway_plan` at 10.6 s plans from the linked environment. What it waits on was not read.

## Ours and removable, ranked across jobs

Only poles that are ours, that the report measures, and for which no correctness reason was found. Seconds are per
occurrence.

| # | Pole | Seconds | Job | Known |
|---|---|---|---|---|
| 1 | A start that goes cold when a template was evicted or the slice is a superset | 115 (157.0 against 41.8) and 102 (138.1 against 36.0) | S1, S2; S3 and S5 threads start cold | measured: the `railway_up` step, cold against warm in one round; the cause from `facts.upFirstLines` and the template's saved time. 77 to 96 s of it is the real build, which a warm start does not run |
| 2 | The automatic save's hold on the first edit after a cold start | 33.3 (22.8 and 33.4 in earlier rounds) | S1 cold; 24 s in S5's thread, inferred | measured: step `ms`; cause from the reply's words |
| 3 | The frame's refresh with forks on screen | 3.0 a call, 490.9 over a thread | S9 thread | measured: `frameRefreshes`; its cost to the agent's wall is unknown |
| 4 | `railway_down keep` and `destroy` beyond their API time | 7 to 10 of 10.8 to 14.6 a call | S2, S9, S1 | measured: step `ms` against `gqlMs` |
| 5 | `railway_status` on a machine where nothing runs | 7.5 of 8.0 | S2 local try | measured: step `ms` against `gqlMs` |
| 6 | `railway_sweep` beyond its slowest candidate's own run | 9.8 | S9 | measured: `ms` minus `floorMs` |
| 7 | First `railway_plan` from a linked environment | 10.6 | S8 | measured: `observations.serverTrace` |
| 8 | First api edit after a check | 4.7 (5.4 against 0.7) | S1 warm | measured: `confirmed.ms`, `printedAfterMs`; why the reload is late is unknown |
| 9 | `railway_fork` call | 4.2 to 5.7 | S2, S9 | measured: step `ms` |
| 10 | `railway_status` after a job is already done | 2.1 to 3.7 | S2, S9 | measured: step `ms` |

## Ours or part ours, not rankable until split

These are larger than most of the list above and the reports do not say how much of each is ours.

| Pole | Seconds | Job | Mark that is missing |
|---|---|---|---|
| `railway_status` holding a start, forks or a sweep, in a thread | 112 to 412 | S3, S5, S7, S9 threads | the start job's phases in the thread board (`test/bench/threads.ts` keeps seconds by tool only) |
| forks online, beyond the platform's copies | 25 | S2, S9 | per fork: copy done, VM reachable, slice up |
| `railway_up` warm, beyond platform and pre-deploy | 15.5 to 19.7 | S1, S2, S9 | the start's phases from the sandbox's timing file |
| the check itself, beyond promotion | 8 to 22 a check, 63.7 in S5's thread | S1, S5, S7 | probes and pages as separate times in the check's result |
| promotion: start the services and the router | 3.1 to 8.2 a check | S1 | what the step waits on (`src/beside.ts:248`) |
| a local start | 10.4 | S2 | the local start's phases |
