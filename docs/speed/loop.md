# Speed: the edit loop (save → rebuild → redeploy → healthy → known), `rlocal check`, and the state feed

Owner: the loop agent. Files: `src/watch.ts`, `src/cli.ts`, `src/compose.ts`, `src/build.ts`, `src/state-feed.ts`,
`src/check.ts`, `src/apply-client.ts` (new), their tests (`test/loop.test.ts`, `test/state-feed.test.ts`), and small
additive pieces in `src/docker.ts` (container events) and `bin/rlocal` (asks the apply server first).

Every number here says where it was measured. "Local Docker" is this Mac (OrbStack), the launchpad app, slice
web + api + db + cache + bucket, with four other agents loading the machine (load average 6 to 18): compare before
and after, not absolutes. "raildev" is a sandbox VM on the local raildev, same app, slice web + api with db forked.

## 1. What an edit costs now, and what it cost

### Local Docker (S8; also the follower's own-machine path)

Save → follower status says applied. Before: commit `1c6528d`. After: `75706c2`.

| Edit | Before | After | What the rest is |
|---|---|---|---|
| api source (one line) | 10.9–11.9 s | 5.6–6.1 s (4 runs) | build 2.1 s, pre-deploy 0.9–1.0 s, replace + healthy 1.3–1.6 s (two replicas), plan 0.3–0.5 s |
| web source | 8.9 s | 4.3–4.4 s | build, replace + healthy; no pre-deploy |
| new migration `.sql` (copied into the image) | 10.9 s | 5.8–7.7 s | as api source: the image changes, so it is rebuilt and the pre-deploy runs it |
| a `.sql` kept out of the image by `.dockerignore` | 24.3 s (bursts ran together) | 0.4–0.6 s | plan + fingerprint; nothing is built or replaced, because nothing that runs changed |
| Railway-file variable | 5.9 s | 2.3–3.6 s | evaluate + plan, pre-deploy, replace + healthy; no build |
| crash on start → feed says crashed with last lines | not measured before | 6.4–7.4 s (the crash itself is at ~6 s: build 2 s + pre-deploy 1 s + replace 1.5 s) | |
| build failure → follower and feed say failed with the builder's lines | not measured before | 5.5 s, of which the failing `npm install` is 4.8 s | |
| `rlocal check` (13 checks) | 2.25 s | 1.15 s | node + plan 0.4 s; probes side by side 0.7 s |

Waterfall, api source, local Docker, after (ms since the save; marks from `RLOCAL_TIMING_FILE`):

```
   100  follow:burst-settled        100 ms of quiet (was 250)
   103  up:start                    the apply server is already running (was: node + imports, 150–220 ms, then 140–170 ms of plugin checks)
   212  up:loaded                   evaluate the Railway file (a node child), plan, ports
   282  up:feed-begun               one docker ps; the feed's first document
  2585  up:built                    railpack prepare 60–200 ms; BuildKit 1.7–2.2 s; pin 150 ms
  2766  up:wave-skipped data        render, diff, one docker ps, feed says "starting"; db and cache are not touched
  3901  up:wave-end pre-deploy      compose up (create 0.2 s after start, run, exit); the migration command itself is 0.15–0.25 s
  5752  up:wave-end services        compose replaces both api replicas; each passes its own healthcheck, asked directly
  5754  follow:applied              the follower records it; the feed says healthy
  +65   up:feed-published
  +170  up:images-pruned            after
  +140  up:changes-published        after
```

Before, the same edit (ms): debounce 252; rlocal start 150–220; plugins 140–170; load 120; guard+feed 240–575;
build 3400–4650; data wave 660–750 (walked though unchanged) after a 450–480 ms gap; pre-deploy 1250–1600; services
3100–3180 (1.5 s of it the fixed hold on the unchanged router); prune 150–175; feed 206–216; then the follower saw
the process exit.

### raildev sandbox

Measured 2026-12-05 21:40–22:25 UTC with one scratch harness (not in the repository: the edits of
`test/bench/speed.ts`, plus a web edit, a crash, a build failure and `rlocal check` timed inside), each run a fresh
sandbox (web + api, db forked), exclusive lock held. Before = a worktree of `1c6528d` run against today's platform;
after = `3dc2cd3`. The machine carried four other agents' work throughout (host load 7–18), and Docker inside the VM
was erratic (one `docker compose up` of a pre-deploy took 1.6 s to 6.6 s): read the pairs, not the absolutes. The
morning's recorded baseline (`test/reports/bench-speed.json`, quieter machine) is given for scale.

Save → follower status says applied (seconds; each number one edit):

| Edit | Before, today | After, today | Recorded this morning (before) |
|---|---|---|---|
| api source, first after the cold start | 36.5 | 25.3 | 23.1 |
| api source, later ones | 24.9, 21.2 | 17.1, 14.6, 24.0 | 16.5, 16.5 |
| web source | 18.0, 27.3 | 13.5, 11.8 | not measured |
| new migration `.sql` | 22.6, 21.9 | 17.8, 14.9 | 17.5, 17.0, 21.6 |
| Railway-file variable | 14.0, 15.1 | 10.6, 11.6 | 12.3, 11.8, 12.5 |
| dependency added (one run each) | 25.7 | 18.7 | 58.7 first, then 21.5, 20.3 |
| crash on start → follower says FAILED | 62.8 ("keeps crashing (restarted 3 times)") | 45.0 ("crashed on start"), feed 43.8 | 40–55 as STARTING (reported) |
| build failure → follower says FAILED | 11.7 (the failing build 5.6) | 17.0 (the failing build 12.5) | not measured |
| `rlocal check --json`, inside the sandbox, 17 checks | 12.7, 9.7 | 10.6, 6.3 (earlier after-runs: 7.1, 7.8, 7.3, 7.0) | 16.5 (the MCP owner's) |

What the after-waterfall of a later api edit is made of (run 3, edit 3, 14.6 s; ms on the sandbox's clock after the
2.4 s it takes the follower's exec to connect and put the file in place):

```
 host    115  quiet period; scan; tar
 host   2420  exec connects, file extracted in the sandbox        (platform + Backboard: not this agent's)
      0       up:start (the apply server; no node start, no plugin check)
    270–420   evaluate + plan
    130–150   one docker ps, events file
    300–380   one docker image inspect of the deployed images
   ~5800      build: BuildKit's own steps sum to ~2.6 s (frontend by digest 0.1 s; builder/runtime tag resolve 0.3–0.8 s;
              copy 0.4 s; export 0.7–1.2 s); the rest is railpack prepare, the buildx CLI and session, and the tag
    260–280   render, diff, docker ps, feed
   2000–7500  pre-deploy: one `docker compose up` (1.6–6.6 s) and the migration command; exit seen by event
   3700–6400  replace both api replicas (compose 3.5–5.8 s) and both pass their healthcheck (asked directly)
      0–5     state saved, applied line; the follower records it
   then       feed 140–270, prune 320–390, changes document 6–30
```

Where the time went compared with before, same edit: rlocal start 180–210 ms and plugin check gone; guard+feed
500–580 → 30–40; image checks 650 → 300–380; data wave 710 → 0 (skipped); the 2.3 s after "live" (prune, feed,
exit) no longer delays "applied"; the services wave no longer holds 1.5 s on the unchanged router. What did not
move: the exec (2.4 s), the build, and Compose's own time for the pre-deploy and the replace, which in this VM is
several seconds and varies by a factor of three between identical edits.

Honest reading: on raildev the edit loop is about a quarter to a third shorter (later api edits 21–25 s → 15–17 s
with one 24 s outlier; web 18–27 → 12–13.5; migration 22 → 15–18; variable 14–15 → 11), not the half measured on
local Docker, because most of what is left there is Docker inside the VM and the exec. The crash is known 5.5 s
after the pre-deploy ends (the replace itself, then the first non-zero exit) instead of after three restarts; in all
three after-runs the build of that one edit took 30–40 s where other api builds took 6–12 s, which is not
understood and is most of the 45 s. The build-failure row is slower after than before in the one pair measured;
the difference is the failing `npm install` itself (12.5 s against 5.6 s: the registry's 404 with retries), not
rlocal: the follower said FAILED 0.3 s after the build ended in both.

Two bugs of this agent's own were found by these runs and fixed before the numbers above (`762cba8`, `3dc2cd3`):
the feed refresher woke on its own writes, and then on every build-log write, running `docker ps` ten times a
second; in the VM that alone doubled build times. The first two after-runs are discarded for that reason.

`rlocal check` floor in the sandbox: ~1.5 s to start and plan; the reference probes 1–4 s (one container per
consumer plus one per database login); the isolation probe 3.5–4 s, which is one `docker run` plus connections that
get no answer and wait out their 3 s (`nc -w 3`). That wait is the check being real: a shorter one is a decision
(7), not an optimisation.


## 2. Floors: what is left, and whose it is

Per api-source edit, after (local Docker figures; the sandbox figures are in section 1):

| ms | What | Whose | Why it stays |
|---|---|---|---|
| 100 | quiet period that ends a burst of file events | ours | A save is several events; applying mid-burst builds twice. `RLOCAL_WATCH_QUIET_MS` lowers it. Decision 3. |
| 110–250 | evaluate the Railway file (a `node` child that imports it) and plan | ours (`src/evaluate.ts`, `src/load.ts`, not this agent's) | Could be skipped when no file the Railway file imports changed; that needs the evaluator to report its imports. Not done. |
| 60–200 | `railpack prepare` | the real build | The plan it writes is the build's definition. |
| 300 | `docker buildx` CLI start and session | the real build | |
| 350 | BuildKit loads the Railpack frontend (by digest now; was +0.5–0.7 s resolving the tag at the registry) | the real build | |
| 300 | the frontend resolves `railpack-builder` and `railpack-runtime` by tag at the registry | Railpack's frontend | It names them by tag; nothing we pass pins them. |
| 600–900 | BuildKit: context transfer, `copy /app`, export, unpack | the real build | All dependency layers are CACHED; this is the copy of the edited tree and the image export. |
| 150 | content-address the image (`docker image inspect` ×2, `tag`) | ours | Two Docker round trips; could be one with buildx metadata. |
| 170–200 | render, diff, one `docker ps`, one feed document | ours | |
| 550–1000 | pre-deploy: `docker compose up` (CLI start ~200 ms, create, start), the command, exit seen from Docker's event | Compose + the real command | Runs on every deployment of the service, as on Railway. Decision 1. |
| 700–1500 | replace: Compose creates the new containers, stops the old (SIGTERM, exits in ~130 ms), starts the new; the app boots; its healthcheck passes | Compose + the real start | Both replicas are replaced at once, as before. |
| 0 | wait for healthy after start | — | The new container's own healthcheck is asked directly every 50 ms until it passes (Docker's own probe comes 500 ms after start). |
| 1000 | only for a NEW container with NO healthcheck (launchpad: the worker) | ours | The one fixed wait left. Decision 6. |

Tried and rejected, with the evidence: one `docker compose up` for pre-deploy and service together (saves one CLI
start and a poll, ~0.5 s). Compose stops the old service containers before the pre-deploy command has run
(events: `kill api-1` at 0.39 s, `start api-predeploy` at 0.86 s). That breaks "the old version keeps serving if the
pre-deploy fails", so the two stay separate waves.

## 3. What changed

- **Apply server** (`src/cli.ts` `serve`, `ensureServer`; `src/apply-client.ts`; `bin/rlocal`). A project that is up
  keeps one `rlocal up --serve` process. `bin/rlocal up --reapply` asks it over a Unix socket and prints what it
  prints; exit 76 from the client means "no server", and the command then runs the long way and starts one. The
  server runs the same `upOnce` under the same apply lock, one request at a time. It leaves when the project's
  containers are gone, on `rlocal down`, when `src/*.ts` changes (never mid-apply), or when another takes its place.
  `RLOCAL_NO_SERVER=1` turns it off. The local follower asks it in-process (`askServer`).
- **Waves** (`src/cli.ts` `apply`, `follow`; `src/compose.ts` `settledKeys`; `src/docker.ts` `ContainerEvents`,
  `execOk`). `follow` waits on `docker events` (and on Compose exiting, and on its own probes), not on a 300 ms
  timer; the 1.5 s hold is gone (a container with no healthcheck counts once Compose is done with it; an exit after
  that is a crash, reported as one). A new container's healthcheck command is run directly, every 50 ms at first,
  then less often. In a re-apply, a service whose rendered definition equals the applied one and whose replicas are
  all running and not failing is not handed to Compose: an unchanged data wave is skipped, and the services wave is
  the changed service only. A person's `rlocal up` hands Compose everything, as before.
- **Applied at the live moment** (`src/cli.ts`, `src/watch.ts`). When the last wave settles: state saved, the
  `@applied` line and the summary printed, the feed published. Pruning old images and the changes document come
  after. The follower records applied on that line (`wentLive`), and failed on `@failed` (`wentWrong`), not at
  process exit; the changes document is shipped after.
- **Failures at once** (`src/cli.ts`, `src/state-feed.ts`). A new container of a re-apply that exits non-zero fails
  the apply at the first exit ("crashed on start"), with its last lines; a first bring-up allows one restart. The
  feed's refresher keeps crashes from Docker's events (`crashStages`): a container that exited non-zero is `crashed`
  for 30 s even while Docker has restarted it and calls it "starting", with its last lines. `up`'s own word about a
  container it just probed stands in for Docker's for 6 s (`SAID_FRESH_MS`), never longer.
- **Feed pushes** (`src/state-feed.ts` `refresh`). The refresher renders on Docker's events and when `up`'s events
  file or a build log changes, at most ten times a second; the 2.5 s interval is the fallback. A refresher from
  older code is replaced (`feed.pid` now holds pid and a code stamp).
- **Build** (`src/build.ts`). A re-apply asks for the Railpack frontend by the digest an earlier build resolved
  (`frontendRef`, kept in `build/railpack-frontend.json`; a person's `up` asks by tag and refreshes it). The
  fingerprint leaves out what `.dockerignore` keeps out of the build context (`contextExcludes`; Railpack reads the
  same file into its plan's `exclude`, verified with `railpack prepare`). So whether a `.sql` rebuilds the image is
  decided by whether the image holds it.
- **Check** (`src/check.ts`). Plain connection probes of one consumer run in one container, side by side
  (`connectAll`); the probe image is the router's, which is always present (no pull, no `busybox`); the isolation
  probes inside the slice's network run at the same time instead of one 3 s wait after another; `--groups a,b` runs
  only those groups (a part check is not published as the feed's check).
- **Feed carries the machine's own facts** (`machine` in the document): what each running container has mounted
  (volume, directory, or `fork` = a directory that is its own filesystem) and the guard's state, each with `readAt`.
  Read when a container starts or goes, the guard every 5 s, and both again by every `rlocal check`.

Boundaries added, moved or crossed (for `docs/ARCHITECTURE.md`):
- new process: the apply server (planner layer), and its record `.railway/local/apply-server.json` + a Unix socket in
  the OS temp directory; `bin/rlocal` now runs `src/apply-client.ts` before `src/cli.ts` for `up --reapply`;
- `src/docker.ts` gained the container event stream and `execOk`; `src/cli.ts` and `src/state-feed.ts` read it;
- `src/state-feed.ts` imports `guardState` from `src/isolation.ts` (reads the guard, never writes it) and the feed
  token names from `src/compose.ts`; `src/compose.ts` reads `.railway/local/feed-token` when it renders the Caddyfile;
- new files in the state directory: `machine.json`, `feed-token`, `router/full/state.json`,
  `router/full/changes.json`, `build/railpack-frontend.json`;
- `IMAGES.probe` is gone; `src/check.ts` exports `PROBE_IMAGE`, `CHECK_GROUPS`, `parseGroups`.

## 4. Per storyboard

| Board | What the job needs from this code | Built | Before → after |
|---|---|---|---|
| S1 iterate | save → live as near instant as the real rebuild allows; "applied" means live | apply server; skipped waves; direct healthcheck; frontend by digest; applied at the live moment | see section 1 |
| S3 build a feature | several files across api and web plus a migration; a failed build or crash shown at once with its lines | builds of api and web still run side by side; a `.sql` rebuilds only if the image holds it; `@failed` and the feed's crash/build-failed states at the moment they are known | see section 1 (web, migration, crash, build failure) |
| S5 debug | reproduce, read logs, edit, confirm: FAILED and healthy transitions without lag | feed renders on Docker events; crashed with last lines from the first non-zero exit, also for a crash long after the apply | see section 1 |
| S2 / S9 n ways | a migration or command applied in a fork | the pre-deploy and apply path is the same code in a fork; the apply server starts with the fork's first `up`. Nothing fork-specific was asked for in `docs/speed/sandbox.md` (no such file at the time of writing) | not measured separately |
| S4 ship | whatever of apply/pre-deploy runs here | none specific; `rlocal check` before a merge is faster | check: section 1 |
| S8 local Docker, no Railway file | the same loop on this machine | everything above is the local path too (the follower asks the server in-process) | section 1, local table. Measured with the Railway file; the no-file path differs only in where the plan comes from (`src/link.ts`), which was not re-measured |

## 5. The public documents: what anyone can read, and what needs the token

Found by the design author, verified first-hand on a running router (`curl` with the canvas host): the canvas site is
served with no credentials on the sandbox's public domain, and it held

- `/_rlocal/changes.json`: every changed file's path and unified diff against HEAD, the base commit's subject;
- `/_rlocal/state.json`: services' last log lines, build output and errors, check rows (variable names, hosts,
  error text), `refs` (variable and output names), warning text, masked connection strings;
- `/`: the canvas page (the plan's picture; no values).

Nothing else is served (directory listing, the Caddyfile and `..` all answer 404). In the repository since its first
commit (`5ae7cad`). Fixed in `75706c2`:

- the site's two documents are projections, marked `"redacted": true` (`publicFeed`, `publicChanges`): phase,
  overall, per service its state, a detail only from rlocal's own fixed vocabulary, replicas, timing, `http` (frame
  facts), volumes, edges (`refs` with `target` only), build `{ state }`; checks as counts and per-row
  `group/ok/subject/to`; warnings as subjects; `machine`; changes as totals and per-service counts, `files: []`;
- the full documents are in `.railway/local/router/full/` (0600) and served at `/_rlocal/full/state.json` and
  `/_rlocal/full/changes.json` to a `GET` with `Authorization: Bearer <token>`; anything else gets 401. The token is
  per stack: `.railway/local/feed-token` (0600), made at the first `up`;
- test: "nothing but status is public" in `test/state-feed.test.ts` walks every file under the site.

What the dashboard panel stops getting from the public documents (`sandbox-panel/rlocalFeed.ts`,
`rlocalChanges.ts`, not this agent's): the Changes tab's file list and diffs; last log lines; build step and error
text; check details; warning text; variable names on edges. It keeps: every state, counts, timings, Edited badges
(per-service change counts), preview frame facts, mounts and guard. The authenticated path for the rest: the same
origin, `/_rlocal/full/*`, with the bearer token. The token has to reach the browser through something that
authenticates the user, which is Backboard: e.g. a field resolved for a member of the sandbox's environment by
reading `/work/<slug>/.railway/local/feed-token` over the exec it already has. That is a Backboard and frontend
change and is not made here. Until it is, the panel shows status without diffs or log lines.

The MCP server (`mcp/remote.ts` `feedOf`, `feedFailures`) still sees `crashed` and build `failed` publicly; the
lines and the build error are in the full document: read the token in an exec it already makes and fetch
`FULL_FEED_PATH`, or `cat` `router/full/state.json` there.

## 6. Two findings from the architecture document

### (a) The guard after a fork or a template boots

The window was: Docker restarts containers by their restart policy when its daemon starts; the guard is an nftables
table in the kernel, gone after a boot, and `rlocal up` reinstalls it only when it runs.

Closed by the sandbox-code owner (`fce7023`, `docs/speed/sandbox.md` section 1): a machine is never copied while
its disk says "restart these" (policies held before the copy, put back after; a boot check stops anything that runs
with no guard). Nothing in Compose could have closed it: a Docker network is `internal` or not, with nothing
between, and removing restart policies would make rlocal the supervisor.

This agent's half:
- `apply()` installs the guard before anything else, in every mode, copy-start included; `test/loop.test.ts`
  ("copy-start skips checks, never the firewall") fails if `ensureGuard` moves behind a condition or behind the
  router, the image checks, a build, the pre-deploy decision or the first `compose.start`;
- the feed's `machine.guard` (`on`/`open`/`none`, with `readAt`) is read by the refresher, which restarts with the
  containers, so a machine with containers and no guard says `open` to every reader within 5 s instead of nothing.
  Not yet read on raildev.

### (b) Secrets on the sandbox's disk

Directive 7e: not pursued (we are designing the experience, not the sandbox's security). Kept: the public feed
serves no source and no logs (section 5). For the record, what this agent's files write in
`/work/<slug>/.railway/local/`, all mode 0600: `compose.json` and `compose.early.json` (every service's resolved
variables), `feed.json` (the list of values the feed blanks), `feed-token`, `router/full/*.json`.

## 6c. A fork's `up`: copy-start (asked in `docs/speed/sandbox.md` section 5)

With `RLOCAL_COPY_OF=<source sandbox id>` in its environment, `rlocal up`:
- installs and verifies the guard first, as always;
- does not check Docker's plugins (the disk is a copy of one that has them);
- proves the images of services that are not built with one `docker image inspect`, and only if one is missing
  goes the long way (`reportDeployed`);
- still fingerprints each built service's tree: unchanged means "no change, not rebuilt"; changed means a build;
- does not run a pre-deploy command again when the step and its service are the same image and the same command
  as the ones last applied (`predeployHolds`, read from `state.json` on the copied disk). The line and the
  `pre-deploy-end` event say `skipped` and why. A changed tree changes the image, so the command runs;
- starts what exists: Compose starts the stopped containers whose definition is unchanged and replaces web and api
  (their variables name the fork's own addresses); readiness is event-driven as everywhere.

Not measured: no fork was brought up by this agent (the lock was held throughout). The 20 s before is the sandbox
owner's number. Decision 5 below is the fidelity question in it.

## 6d. S8: with no Railway file, an edit never went live (fixed in `bc293a4`)

Found by the scoreboard agent, reproduced first-hand on local Docker: after `rlocal link` + `rlocal up --tree api`
in a checkout with no `.railway/railway.ts`, `follow.json` said `stopped: No .railway/railway.ts found here…` while
`rlocal up` had printed "Following the project". Cause: the follower took its scope from `findConfigFile` +
`evaluate`, which throw when there is no file; it exited at start. The apply lock was a no-op for such a project
for the same reason. Fix: `projectRoot` (the file's directory, or the directory rlocal keeps state in), the scope
from the plan (`load()`), and a re-scope before a change is called nobody's (a later `up --tree` changes which
directories are a service's). After: the edit was live 6.7 s after the save (one run by hand).
Checks added: `test/harness/no-iac.ts` scenario "Following: with no Railway file, an edit saved after up goes live
by itself"; `test/loop.test.ts` "a project with no Railway file still has a root, a lock and a scope".

## 7. Decisions for the user (each trades fidelity or safety for speed; only 5 and 6 are in the code)

1. **Skip the pre-deploy command when "its inputs" did not change.** Today it runs on every deployment of its
   service (new image, new variables, new start command), as Railway does. Running it only when the image, the
   command or the variables changed is already what happens (an api source edit changes the image). Going further
   (skip it when only files the command does not read changed) needs the user to say which files it reads; rlocal
   cannot know. Worth 0.9–1.6 s per api edit. Not built.
2. **Sync into the running container and let a dev server reload**, instead of rebuilding the image. Removes the
   build and the replace (3–4 s of the 5.6 s) but runs a different start command and a different filesystem from
   production's. Not built.
3. **A shorter quiet period than 100 ms** (or none): saves up to 100 ms per edit, at the price of sometimes building
   a half-saved tree and building again.
4. **Fail a first bring-up at the first crash** (as re-applies now do) rather than the second: faster FAILED on a cold
   start, but an app that exits once while its database is still starting would be called failed.
5. **In a fork, the pre-deploy command is not run again** when image and command are the ones the source applied
   (section 6c; built at the sandbox owner's request, on by construction in a fork). Railway would run it on a new
   deployment. It is safe for a command that only brings data to a state (a migration); a pre-deploy that does
   something per machine (warms a cache, registers the instance) would be skipped. Say if a fork should always run it.
6. **A new container with no healthcheck waits 1 s** (since its last start) before it is called ready; it was 1.5 s
   for every such container, changed or not. Zero was tried and was wrong: a crash loop was called ready between
   two restarts (`test/run.ts --suite scenarios`, "a service keeps crashing"). A service with a healthcheck never
   waits. Lower it only by accepting that.
7. **A shorter wait in the isolation probe** (`nc -w 3` → 1 s): about 2 s off every `rlocal check` in a sandbox. A
   connection to a private address that gets no answer in 1 s on this network would not get one in 3; but the probe
   is the proof that production is unreachable, and its patience is part of the proof.

## 8. Storyboard beats on these code paths with no check

Asked after S8's "edit → live" turned out never to have been exercised. Each of these has at most a unit test:

| Beat | What exists | What is missing |
|---|---|---|
| S8: edit → live with no Railway file | new scenario in `test/harness/no-iac.ts` | it runs with the api only; web was not edited there |
| S1: a web edit in the sandbox goes live | nothing (the bench edits the api only) | a `web` edit in `test/bench/speed.ts` (asked of the scoreboard) |
| S1/S3: a file `.dockerignore` keeps out of the image does not rebuild | unit test of the matcher; by hand on local Docker | a harness check |
| S3: a build failure / a crash on start reaches the feed and the follower at once, with lines | unit tests; `test/run.ts` scenarios check the text and exit code of a cold `up`; `test/loops/build.ts` checks the transcript | a timed check of the re-apply path (follower FAILED, feed crashed while Docker says starting) |
| S5: a crash long after the apply shows as crashed with its last lines | unit test of `crashStages` | any live check |
| S2/S9: a fork's `up` does not rerun the pre-deploy, and does when the tree changed | unit test of `predeployHolds` | any live check; the fork harnesses do not assert which |
| S4: `rlocal check --groups` | unit test of the parser | a live run of a part check |
| the apply server: stops on `down`, is replaced when rlocal's code changes, declines other arguments | unit test of the client; seen by hand | a harness check of its lifecycle |
| the full feed documents answer 401 without the token on a sandbox's public domain | unit test; `curl` on local Docker's router | the same `curl` against a raildev public domain |

## 9. Not verified

- On raildev: every number in section 1's raildev table is one to four edits in one sandbox on a loaded machine; no
  run was repeated on a quiet one. The 30–40 s build of the crash edit is unexplained. Copy-start in a fork, the
  token route on a public domain, `machine.guard`/`mounts` in a sandbox and `check --groups` were not run there.
- The public documents on raildev: the after-runs read the canvas domain's `state.json` and found no `lastLines`
  on a crashed service (so the redaction is live there); `/_rlocal/full/*` was not requested there.
- `test/harness/no-iac.ts` ran once after the follower fix (70 of 71; the one failure was the config check since
  rewritten in `05b4aed`); it has not been run again since that rewrite.
- `test/run.ts --suite sync,scenarios` ran once in full (114 of 120) before the fixes it led to; the four failing
  scenarios were rerun and pass; the whole suite was not rerun.
- The panel in the dashboard was not opened against the redacted documents.
- The no-Railway-file path of S8 was not measured separately.
- `machine.guard` and the `fork` kind of `machine.mounts` were unit-tested and read on local Docker (where the
  guard is `none` and there are no forks), not yet read in a sandbox.

## 10. Workspace daemon (design v5, build step 5): the two gate runs, and the route contract

Nothing of the daemon beyond the apply server is built yet. These are the two runs that gate the step, and this
agent's answer to the contract the tools owner assumed (`docs/speed/mcp.md` section 7).

### Gate 1: the watcher (design 4.2; open item 7). Run 2026-12-05, no product code

Script: `fs.watch` as the daemon would hold it, in one process, on a git repository of 60 files and on a flush
directory outside it; a second process makes the changes. macOS 15 / Node 22.22 on this machine, and Linux
(`node:22-slim`, Node 22.23) in a container. 100 ms of quiet ends a burst; a generation is counted only when the
content of the non-ignored tree changed.

| | `fs.watch(root, { recursive: true })` | one plain `fs.watch` per directory (added as directories appear) |
|---|---|---|
| Order: a change, then the flush sentinel, 200 times with no pause: was the change delivered first? | **macOS: no, 16 of 200 arrived after their sentinel.** Linux: 200 of 200 in order | macOS 200 of 200; Linux 200 of 200 |
| One generation per change (13 cases) | macOS 13 of 13. **Linux 9 of 13: after a `git checkout` replaced the files, later edits to them produced no event at all** (a write, a delete, a 40-file edit, two saves) | macOS 13 of 13; Linux 13 of 13 |

The 13 cases, with what each must produce: a plain write (1); an atomic-rename save, temp file then rename over (1);
the same bytes written again (0); `git add` + `commit` (0: the worktree does not change, and `.git` is ignored); a
`git checkout` between branches that differ in 60 files (1), and back (1); a write (1); `git stash` then `pop`,
ending as it began (0); a build writing 300 files into ignored directories (0); a new directory with a file (1); a
delete (1); 40 files written over ~400 ms by another process (1); two saves 300 ms apart (2). In no case did a
change arrive after the barrier had answered.

What this decides for the daemon:
- **The watcher is one plain watch per directory, not Node's recursive watch.** On Linux the recursive one goes
  deaf to a file once git (or an editor's atomic save) has replaced it, which would be a silent stale build; on
  macOS it does not keep order with a second directory, which is what the flush sentinel rests on.
- With per-directory watches the sentinel-in-a-second-directory order held on both systems in this run (one run of
  200 each). **It then failed once on macOS in the unit tests of the module built on it** (a write's event arrived
  after the sentinel's; macOS delivers each directory through its own stream). So the barrier as built
  (`src/workspace.ts` `flush`) does not rest on event order: after the sentinel it looks at the tree itself (a stat
  per file, re-reading only files whose size or time moved) and counts a change whose event has not arrived. On
  Linux, where the order holds, that look finds nothing new.
- A generation is a change of content, not an event: bursts with no content change (a rewrite of the same bytes, a
  stash and pop) raise none.
- This also bears on the old path: the follower on the user's machine uses the recursive watch (correct on macOS in
  these cases). An in-sandbox watcher must not.
Not run: an editor's own save sequence beyond write-temp-rename; a `git checkout` of thousands of files (whether a
burst can straddle the 100 ms quiet period: the 40-files-over-400-ms case stayed one burst because each write
restarts the period, and a checkout that pauses longer than that would make two generations, both correct); inotify
watch limits on a large repository.

### Gate 2: can the router hold a request on the daemon's answer (design 4.2; open item 5). Run 2026-12-05

Yes, with the router rlocal already uses (Caddy 2.11.9, the `caddy:2-alpine` image), through `forward_auth`
to the daemon: no extra proxy. Measured against a stand-in daemon and upstream:

| Case | Result |
|---|---|
| daemon answers 200 at once | 200 from the service in 5–19 ms |
| daemon holds 1 s, 3 s, 65 s, then 200 | the request reaches the service after exactly that long (1.01 s, 3.01 s, 65.01 s): Caddy has no timeout of its own here |
| a POST with a body, held 2 s | arrives whole after the hold |
| 20 requests held at once, 2 s each | all answered after 2 s |
| daemon answers 503 with a body and `Retry-After` (build failed) | the client gets that 503, body and header, and the service is not called |
| `X-Rlocal-Wait: 0` | the daemon answers 503 at once (3 ms) |
| daemon not running | 503 with rlocal's own words through `handle_errors` ("…is not answering; this is not your service answering") |
| `X-Rlocal-Generation` on the response | set from the daemon's answer; a client that sends its own value does not get it back |
| the daemon over a Unix socket | works on Linux (a held request passed after 3.05 s); from Docker on macOS a socket on a bind mount is not reachable, so the local target uses TCP on the host gateway |

Two things the Caddyfile must do, both found by getting them wrong first: the three directives go inside a `route`
block in this order (strip the client's `X-Rlocal-Generation`; `forward_auth` with `copy_headers
X-Rlocal-Generation`; `reverse_proxy` with `header_down X-Rlocal-Generation {http.request.header.X-Rlocal-Generation}`),
because Caddy's default order runs `request_header` after `forward_auth` and would strip the daemon's value; and the
hold applies only to the sites on the loopback-published router port (the VM's own shell), never to the sites the
public domain forwards to, which the Caddyfile already keeps apart (`route.external`). `X-Rlocal-Pending` on
public responses needs the same `forward_auth` in a non-holding mode there. Not run: that a request from a workload
container to a sibling is told apart from the VM's own shell (it goes to the sibling's private name, not through the
router's loopback port, so by construction it is not held; no run of it).

### The route contract (`docs/speed/mcp.md` section 7): confirmed or corrected

For the tools owner. The design's section 7.2 is the authority; where the table below says "confirmed", the
daemon will be built to the line as written.

| Line assumed | Answer |
|---|---|
| `POST /read`, `/edit`, `/search`, `/list`, `/run` on the daemon's socket, JSON in and out, one request per tool call | Confirmed. They are added to the apply server's HTTP server (same socket; `POST /apply` stays). |
| `where` = `{ sandbox?: { id, name? }, fork?, branch, generation, applied }` | Confirmed, with one addition: `failed?: { generation, service }` when the newest generation's build failed, so a first line can say "generation 8 failed" without a second request. On the local target `sandbox` is absent. |
| a file hash is the first 16 hex of SHA-256 of the content | Confirmed. |
| `/read` errors `missing / binary / too-large / outside / directory`; 256 KiB per file per call | Confirmed. |
| `/edit` operations `write / replace / delete / rename` with `hash?`; all or none; reply `ok, generation, hashes, rebuilds, refused { index, path, reason, currentHash?, matches? }` | Confirmed. All or none is done as the design says: every hash compared first, temporary files written, then renames; a failure before the renames changes nothing. Correction: `generation` in the reply is the generation the watcher raised for this edit, which the daemon learns by passing its own flush barrier after the renames, so `/edit` answers after one barrier (tens of ms), not before. |
| a whole-file `write` over an existing file the caller never read (no `hash`) is refused as `stale` | Confirmed (the design says a stale edit is refused, never merged; a write with no hash over a file that exists is exactly an edit made without seeing it). A `write` that creates a file needs no hash, and is refused `exists` if the file appeared meanwhile. |
| a `replace` on a file the caller never read must match exactly once | Confirmed (design 7.2), reasons `no-match` / `many-matches` with `matches`. With `all: true` it may match many. |
| `rebuilds` names the services the generation rebuilds | Confirmed, from the build inputs (`src/build.ts`): a path `.dockerignore` keeps out of an image rebuilds nothing; an empty list means "no service is made from these files". |
| `/run`: `in`, `edit?`, `check?`, `once?`, `rerun?`, `name?`, `timeoutSec`; a refused edit runs nothing | Confirmed. `ranOn` is the generation that was applied when the command started (after the barrier); `changedTo` the generation after the flush that follows it. `once` and `unknown` as design 4.5. |
| `/search` `{ pattern, globs?, context, max }`, `/list` `{ path }` or `{ glob }` | Confirmed; both honour the watcher's ignore rules (`src/sync.ts`), and `truncated` is set rather than a silent cut. |

Asked of the tools owner: nothing changes on its side except reading `where.failed`. Asked of the sandbox-client
owner: none of seed, export, seal or fork is specified from this side yet; this agent has not started them.

### Built so far (`src/workspace.ts`, `test/workspace.test.ts`; beside the old path, nothing calls it yet)

- `Workspace`: one plain watch per directory, added as directories appear; the generation, persisted, raised once
  per burst whose content differs (a change made while no process watched is one generation at the next start);
  `flush()`, the barrier's first half, as above.
- `applyEdit`: operations `write / replace / delete / rename` across files, each checked against the hash the caller
  last saw, all or none, written beside the file and renamed into place; reasons as in the contract table.
- `readFiles`, `workspaceFiles`, `hashOf`, `insidePath`.
- Tests, named for the invariant: "W2 (a)" (150 rounds: a flush right after a change counts it), "W2 (f)" (a flush
  raises nothing and writes nothing into the repository), "W2: one generation per change of content…" (the gate's
  cases, including an edit to a file git just replaced, on macOS and in `node:22-slim`), two "W8" tests (two callers
  on one base hash; a native write between read and edit; all or none; CRLF, modes, a deleted file, a case-only
  rename, paths outside and through symbolic links, binary, over the cap; a looping reader over 200 edits sees no
  torn file).

Not built, in the order they come next: the routes on the apply server (`/read`, `/edit`, `/search`, `/list`, `/run`
with `where`); builds started by the generation and coalesced, with `applied` and the barrier's second half; the
lock (`preparing / open / sealing / sealed / closing / failed`); snapshots to `refs/rlocal/<id8>/…`; seal and the
ready procedure's in-sandbox half; restart supervision under each service's policy (W12); the hold in the
Caddyfile (gate 2's recipe) with `X-Rlocal-Pending` (W22); replies kept by request id for a reconnect that resends.
W2 (b) to (e), W6, W7, W12 and W22 have no test yet.

## 11. Decisions on section 7 (the coordinator's, 2026-12-05) and the daemon as it answers now

Decisions: (1) the pre-deploy is not skipped on a guess about its inputs; not built. (2) No sync into a running dev
server; not built. (3) The quiet period stays 100 ms. (4) A first bring-up reports a crash at the first one, worded
as what was seen while the service still retries under its restart policy, and says so if it recovers: built, see
below. (5) In a fork the pre-deploy is not rerun when image and command match: kept. (6) The 1 s settle for a new
container with no healthcheck: kept. (7) The isolation probe waits 1 s, twice, instead of 3 s once: built, see below.

### The daemon: where it is, how to reach it, what it answers (for the tools owner, the probe, the client owner)

It is the apply server's process (`rlocal up --serve`, detached, started by any `rlocal up`; nothing it keeps
depends on stdin). With `RLOCAL_WORKSPACE=1` in the environment of that `up`, the daemon itself watches the tree
and builds each generation, and `up` starts no follower; without it the old path is unchanged and the daemon only
counts generations and answers the routes.

- **Record:** `<project>/.railway/local/apply-server.json`: `{ pid, socket, stamp, startedAt, args, instance, mode? }`
  (`mode: "workspace"` when it builds by itself). In a sandbox the project is `/work/<slug>`.
- **Socket:** the record's `socket` (a Unix socket in the OS temp directory; HTTP; `POST` only).
- **Relay** (what a held stream runs; one JSON line in, one out; exits when its input ends):
  `node --experimental-strip-types --disable-warning=ExperimentalWarning <rlocal>/src/apply-client.ts --relay [dir]`
  (`<rlocal>` is `/opt/rlocal` in a sandbox; `dir` defaults to the working directory, anywhere inside the project).
  In: `{ "id": "<request id>", "route": "/read", "body": { … } }`. Out: `{ "id", "status", "reply" }`. No daemon:
  `status: 503`. From the same machine without the relay: `requestServer(stateDir, route, body, id)` in
  `src/apply-client.ts`, or any HTTP client on the socket with header `X-Request-Id`.
- **Request id:** a reply is kept under its id (400 replies, on disk in `.railway/local/workspace/replies/`, so they
  outlive a replaced daemon). The same id again returns the kept reply and does nothing twice.
- **Routes** (shapes as in `docs/speed/mcp.md` section 7, confirmed in section 10 here), each reply carrying
  `where = { sandbox?, fork?, branch, generation, applied, failed? }`:
  `/read`, `/edit` (answers after the daemon's own flush, with the edit's `generation` and `rebuilds`), `/list`,
  `/search`, `/run` (`in: { workspace: true } | { service }`, `edit`, `check`, `once`, `rerun`, `needs`,
  `timeoutSec`; passes the barrier first; replies `exitCode, output, ranOn, changedTo?, edit?, check?,
  buildFailed?, recorded?`), and `/wait` (`{ needs?, timeoutSec? }`: the barrier alone).
- **Measured on local Docker** (launchpad, one run): `/read` and `/edit` through the relay 0.16–0.22 s (a node start
  each; the daemon's part is a few ms plus one flush); an `/edit` of the api's source followed by one `/run` in the
  api container that fetches `/health`: the new body, `ranOn` = the edit's generation, 6.3 s from the edit.
- **Not there yet:** a `/run` that outlives its limit is not kept running under a `name` (it is killed at
  `timeoutSec`); `once` records "unknown" if the daemon dies mid-command but nothing reads that back specially;
  older builds are not cancelled, only coalesced; no lock states, snapshots, seal/ready, restart supervision, or
  router hold.

### The router's hold (W22), built on gate 2 (2026-12-05)

On the workspace path (`RLOCAL_WORKSPACE=1`) the Caddyfile's local routes (the router's loopback port: the
machine's own shell) ask the daemon first, in a `route` block: strip the caller's `X-Rlocal-Generation`;
`forward_auth host.docker.internal:<port>` with `uri /hold?service=<key>` and `copy_headers X-Rlocal-Generation`;
`reverse_proxy` with `header_down X-Rlocal-Generation`. The port is in `.railway/local/hold-port`, chosen before the
router's file is written; the daemon serves only `GET /hold` there (nothing that reads or changes anything is on that
port, which workload containers can reach). `WorkspaceCore.hold`: passes at once when no generation that rebuilds
that service is pending; else holds up to 60 s for it to be applied; 503 with `Retry-After` and words when the build
failed, the bound passed, or the request carries `X-Rlocal-Wait: 0`.

Live on local Docker (launchpad, one run): idle request 200 in 19 ms with `X-Rlocal-Generation: 2`; a native edit of
the api's source, then at once `curl -H 'X-Rlocal-Wait: 0'`: 503 in 0.29 s, "rlocal: generation 3 is still building
(building); this is not your service answering"; the same without the header: held 6.9 s, then 200 with the new body
and `X-Rlocal-Generation: 3`; a request to web (not rebuilt): 200 in 13 ms.

Tests: "W22: a request from inside the machine never gets the previous build's answer…" (the daemon's answer in each
case) and "W22: the router asks the daemon before a local route's service…" (the Caddyfile). Not built: on public
routes `X-Rlocal-Generation` / `X-Rlocal-Pending` (asking the daemon there would make a person's preview depend on
it; needs a way that fails open); the stale-read count from the router's log; a run of it in a sandbox (whether the
guard lets the router's container reach the machine's gateway address is not known).

### Ready includes the daemon (found by the tools owner's first live run; fixed 2026-12-05)

`rlocal up` on the workspace path used to print "Ready in" and return before the daemon it had started was
listening, so a first call made at once found no daemon. Now `apply` starts the daemon after the last wave and waits
until it has answered a request (`waitForServer`, 20 s bound) before any line that says ready or live; if it does
not answer, `up` fails and says why. Live on local Docker: three stops and starts, each followed at once by a `/read`
through the relay: 200 each time. Test: "ready is never reported before the daemon answers…" in
`test/workspace.test.ts`. **For the tools owner:** the channel's 15 s wait for the record can become a short safety
net (a second or two): after an `up` that returned 0 with `RLOCAL_WORKSPACE=1` the daemon has already answered. It
still matters after the daemon is replaced (rlocal's own source changed: the old one answers 409 and exits, and the
next `rlocal up` or `up --reapply` starts a new one), which is the one moment a call can find none.

### Decisions 4 and 7 as built (`a29c1e2`), and what shows them

- **4.** On a first bring-up, the first non-zero exit of a new container is said at once (a `crashed` event with the
  service's last lines, so the feed says crashed; the line "exited N on start; restarting under its restart policy
  (seen once, still trying)"), and `up` keeps waiting; a second exit fails the bring-up as before ("keeps
  crashing"); if the service comes up instead, its ready line says "recovered: it exited 1 time on start, then came
  up". `test/run.ts --suite scenarios --only "a service keeps crashing"` passes (3 of 3). The recovered wording has
  no test: no fixture exits once and then starts.
- **7.** The isolation probe tries each address twice with one second each (`ISOLATION_WAIT_SEC`), from the machine
  (`accepts`) and inside the slice's network (`nc -z -w 1 … || nc -z -w 1 …`); anything that connects on either try
  is reported open. Shown by: a unit test with the event loop kept busy (a listener reported reachable 20 of 20; a
  closed port refused without waiting; a silent address not reachable after two waits); the same script in a real
  container on local Docker (listener: open; closed port and silent address: not; done in 2 s); and one live run on
  raildev in a functional slot, `test/harness/isolation.ts`, 22:32 UTC: `rlocal check` inside passed 12 of 12 with
  the Isolation rows "refused from the machine and from the slice's network", and the harness's own control check
  (guard lifted for one connect: production's db accepts; restored: it does not) passed. That control uses the
  harness's probe, not rlocal's: rlocal's probe reporting REACHABLE against a really reachable production address
  was not run. The harness ended 30 of 31: the failing check ("with the sandbox's own api stopped, its address
  answers 5xx") saw the sandbox's own api answer 200 within about a second of `docker stop` reporting none running.
  Something started it again; this agent's code starts no container outside an apply. Not traced (the release step
  of an automatic template capture starts "a container that was running when held and died meanwhile", which would
  fit; that is a guess).

### Still not built of step 5

The lock (`preparing / open / sealing / sealed / closing / failed`); snapshots into `refs/rlocal/<id8>/…`; seal and
the ready procedure's in-sandbox half (W6, W7); restart supervision under each service's policy with restart `no`
in Compose (W12); cancelling an older build; named long-running runs; `X-Rlocal-*` on public routes; any run of the
daemon or the hold inside a sandbox. The local follower is not yet replaced by default: the daemon's watcher does
its job only with `RLOCAL_WORKSPACE=1`.

### Starting the daemon in a sandbox: one entry point (for the sandbox client owner; 2026-12-05)

Per the Backboard agent's runs, in a sandbox the daemon must be the command of a durable named session, started by
the client. The entry point is the daemon in the foreground, which reads nothing from stdin:

```
cd /work/<slug> && RLOCAL_WORKSPACE=1 /opt/rlocal/bin/rlocal up --serve --durable
```

- `--durable`: it may be started before the project is up; it waits for the project's containers (30 min at most)
  instead of leaving, and after it has seen them it leaves when they are gone (two looks, 15 s apart), on
  `rlocal down`, or when another daemon takes its place. "No work in hand, after the linger" (design 4.6) is not
  built: today its life is "the project's containers exist".
- The bring-up in the same sandbox runs with `RLOCAL_WORKSPACE=1 RLOCAL_DAEMON=external`: `rlocal up` then starts no
  daemon of its own and waits up to 90 s for the durable one to answer before it says ready (and fails if it does
  not).
- On the local target nothing changes: `rlocal up` starts the daemon itself, detached.
- Requests reach it through the relay (above) run by any later session, or on its socket.
Not run in a sandbox: this entry point has only been started by hand on this machine.

### Snapshots (design 3.2; `src/workspace.ts` `snapshot`; route `/snapshot`)

The daemon takes the snapshot on every generation, coalesced, off the request path: one commit of everything git
would track (tracked files as they are, untracked files that are not ignored and not secret-named), parent HEAD, at
`refs/rlocal/wip/<branch>` in the workspace's own repository. Built with an index of its own
(`.railway/local/workspace/snapshot.index`) by `git commit-tree`, hooks off, a fixed identity: the user's index,
tree and configuration are untouched. Snapshots of branches that no longer exist are dropped first, then the new
one is written. With nothing in progress the branch has no snapshot; a detached HEAD has none.
`POST /snapshot` flushes, takes it now, and replies `{ where, branch, ref?, commit?, leftOut, dropped, branches,
generation }`: `branches` is what an export sends with each bundle; `leftOut` names the untracked secret-named files
that were not included. Tests: three named "W3 (daemon's half)…" (the commit and what it leaves untouched; branches
named `wip`, `wip/main`, `old`, `foo.1`, `rlocal/x`, and the drop-then-write order across deletes and renames; the
daemon taking it by itself) and "W5…". The client's half of W3 (bundles, the fetch, `old/<n>/`) is not this agent's.

### The daemon and the hold inside a raildev sandbox (functional slot, 2026-12-05 22:55 UTC, one run)

A sandbox brought up the old way (web + api, db forked), then inside it `RLOCAL_WORKSPACE=1 rlocal up`:

- **The router's container reaches the daemon through the guard.** `host.docker.internal` resolved to the Docker
  bridge's gateway (`fdd3:…::1`); `wget http://host.docker.internal:45855/hold?service=api` from the router
  answered 200 with `X-Rlocal-Generation: 1`. The guard rejects `fd12::/16` and `10.0.0.0/8`; Docker's bridges there
  are `172.17/16`, `172.18/16` and `fdd3:…/64`, none of them guarded. So the hold works in a sandbox.
- `where.sandbox.id` was the sandbox's id, read from `RAILWAY_SANDBOX_ID` in the exec that started the daemon.
- The first call through the relay (`/read`) answered 200 right after `up` returned.
- Held local routes exist for services with public addresses: `http://api.localhost:80`, `http://web.localhost:80`
  (the router's loopback port there is 80). Idle request: 200 in 143 ms, `X-Rlocal-Generation: 1`.
- A native edit of the api's source in the sandbox (`sed -i`), then at once: with `X-Rlocal-Wait: 0`, 503 in 1.2 s,
  "rlocal: generation 2 is still building (building); this is not your service answering", `X-Rlocal-Pending: 2`;
  without it, held 25.5 s (the rebuild and replace in that VM), then 200 with the new body and
  `X-Rlocal-Generation: 2`; web (not rebuilt) 200 in 17 ms. The public address then served the new body, not held.
- **Found:** a sandbox brought up the old way has no git repository at `/work/<slug>` (the tree is uploaded, not
  seeded), so `where.branch` is empty and no snapshot can be taken there. Snapshots and the ready procedure's git
  steps need the seed by bundle (step 7, the client owner's).
Sandbox destroyed; fixture verified unchanged.

### The lock, seal and the ready procedure (design 4.3, 4.4, 5.2), as built

Routes: `/state` (`{ lock, step?, manifest, headMoved?, changedWhileSealed? }`), `/seal`, `/unseal`, `/close`,
`/ready` (`{ kind: "fork" | "restore", id?, branch?, freshData? }`). The manifest is
`.railway/local/workspace/manifest.json` (`sandboxId, branch, head, generation, sealedAt, preparing?, failed?`).

- **For the sandbox owner, so there is one mechanism:** on the workspace path a copy is taken between `/seal` and
  `/unseal`. A sealed disk holds no workload container (they are stopped and removed), so there is nothing whose
  restart policy needs holding: `/seal` replaces hold, `/unseal` replaces release, and a seal that fails names the
  container and leaves the sandbox open (no copy is asked for). In the copy, start the daemon (it finds a manifest
  naming another sandbox and starts in `preparing`, refusing everything) and call `/ready` once the variables are
  there; it removes containers, installs and verifies the guard, clears stale git locks, checks the repository,
  reports a moved HEAD, puts a fork on its own branch (`<branch>-<id8>`, or the `branch` you pass), writes the
  manifest, and starts the services. The old path's hold/release stays as it is for sandboxes not on this path.
- Not built: `haveVariables` is not wired in `src/cli.ts` (step 8 does not wait there yet: the bring-up already has
  them when it starts the daemon); the teardown prepare file; W7 (a fork's data against the code at the seal) needs
  a real fork and was not run.

### Restart supervision (W12), as built (2026-12-05)

On the workspace path (`RLOCAL_WORKSPACE=1`) every container but rlocal's router is rendered with Docker's restart
policy `no` and carries its own policy in the label `dev.railway.local.restart` (`no`, `always`, `on-failure`,
`on-failure:<n>`; `src/compose.ts`). The daemon applies it (`src/docker.ts` `RestartSupervisor`, started in `serve`):
on a container's exit, `restartDecision` says whether and after how long (never after a stop someone asked for, seen
as Docker's own `kill`/`stop` event; `always` whatever the exit code; `on-failure` for a non-zero exit up to its
limit; waits doubling from 100 ms to a minute; ten seconds up resets the count); nothing is started while the
workspace is sealed, preparing or closing, or while an apply is in hand; at its start it reconciles (a container
that is down and whose policy says it runs is started). The old path is unchanged: Docker applies the policies.

Tests: three named "W12…": the decision table; the rendering on both paths; and one against local Docker with five
real containers (restarted twice then left at `on-failure:2`; never; always, exit 0 included; a `docker stop` not
undone; nothing started while not allowed; one that died with no daemon running started by `reconcile`). **Not
run:** that Docker leaves a `restart: no` container stopped after a daemon restart or a boot from a checkpoint
(restarting Docker on this machine would stop every agent's containers; a boot needs a fork); the guard preceding
the first container start in a booted fork's event log. An apply's own readiness wait (`follow`) counts crashes
itself and, since 2026-12-06, also starts a container of its wave again by that container's labelled policy
(`WaveRetries`, `src/docker.ts`) while the wave may still be tried (a first bring-up allows one exit on start; a
re-apply none): before that, on this path, a service that exited once on a first bring-up was called failed
("exited N") where the old path let Docker restart it. **unit:** "W12 (an apply's own wait, local Docker)…".

### Named runs, `once`, build cancellation, generation headers on public routes (2026-12-05)

- **Runs** (`/run`): every command is started detached, with no stdin, its output and exit status in
  `.railway/local/workspace/runs/<name>/` (`out`, `status`, `pid`, `ranOn`). `timeoutSec` is the call's limit, not the
  command's: a command still running then is reported `{ running: true, name, output so far }`; `/run { name }` with
  no command reads it later (and with `timeoutSec` waits for it). A replaced daemon reads the same files. `once: key`
  is the same thing under the key: finished → its result with `recorded: true`; still running → running; a claim
  with no result and no live process → `unknown: true`; only `rerun: true` starts it again. A restore onto fresh
  data clears the claims (`/ready { freshData: true }`).
- **Cancellation:** the build is handed a signal that is aborted when a newer generation arrives. An image build is
  stopped (`docker buildx` gets SIGTERM) and the apply ends "abandoned for a newer generation before anything was
  replaced" (exit 77, recorded as neither applied nor failed); once the builds are over, nothing is stopped: a
  pre-deploy command and a container replace run to their end. Test: "W2 (b), with cancellation…".
- **Public routes** say `X-Rlocal-Generation` and, while a newer generation is pending, `X-Rlocal-Pending`, read by
  the router from two files the daemon keeps (`.railway/local/router/gen/applied`, `…/pending`); they never ask the
  daemon, so a person's preview does not depend on it. Checked in a throwaway Caddy (present, pending, gone again);
  not seen on a raildev public domain.
- **Counted:** `/state` carries `holds: { passed, held, refused, stale }`; `stale` is a request the hold passed while
  its generation was not applied, zero by construction. The count from the router's own log, and of commands that
  bypass the router, is not built.
- Live on local Docker (one run): three edits 1.2 s apart, then one `/run` in the api container: the third edit's
  body, 11.0 s after the first; `holds.stale` 0; `refs/rlocal/wip/main` present; every workload container on Docker
  policy `no` with its own policy in the label.

### Step 5: what is left

Built: watcher and generation, barrier, `edit`, read/list/search, runs with names and `once`, coalesced and
cancellable builds, `applied`, snapshots, the lock, seal/unseal, the ready procedure, restart supervision, the
router's hold and the public headers, the relay, the durable entry point. Not built or not run:
- the teardown prepare file (`/etc/sandbox/pre-teardown`), which is installed at create by the client side;
- step 8 of ready waiting for variables in `src/cli.ts` (the hook exists in the core and is tested);
- W7 (a fork's data against the code at the seal) and the live half of W12 (Docker restart, a booted checkpoint):
  both need a real fork or a Docker restart;
- the local follower is still the default on the local target: the daemon's watcher replaces it only with
  `RLOCAL_WORKSPACE=1` (the switch of the default belongs to the step that moves S8 over, with its harness run);
- nothing but `/read`, `/edit`, `/wait` and the hold has run inside a sandbox; seal, ready, snapshots and
  supervision have not (and snapshots cannot until the workspace there is a git repository).

## 12. Second daemon agent (2026-12-05, from 23:50 UTC): `/up`, `/git`, the verified record

Marks: **unit** = a named test under `npm test`, run by this agent; **live** = run on raildev or local Docker, the
run named; **read** = read in the code; **not run** says so.

### `POST /up`: a request sent up the held stream (design 6.3). It answers now: for the tools owner

Built to the line format the client owner published (`docs/speed/sandbox.md` section 10, "Requests coming UP the
stream"; `Connection.serve`, commit `9d56a83`), unchanged:

| Direction | Line |
|---|---|
| daemon -> client (the relay's stdout) | `{ "up": "<id>", "route": "<what is asked>", "body": … }` |
| client -> daemon (the relay's stdin) | `{ "up": "<id>", "status": <n>, "reply": … }` |

- **Ask:** `POST /up { route, body, timeoutSec? }` on the daemon's socket (`requestServer(stateDir, "/up", …, id)`).
  The HTTP status and the reply are the client's own, as they are. `route` and `body` are the tools owner's to
  name (the daemon passes them through); for a tool call, `route: "/tool"`, `body: { tool, arguments }` fits what
  `mcp/uplink.ts` carries today. This differs from the line `mcp.md` 8.2 proposed (`{ "up": { id, tool, arguments } }`):
  the client's published format won, because it was already built and tested.
- **No client attached:** `503 { noClient: true, error: "no client attached" }`, at once (**unit**: under a second,
  nothing waits for a client to appear). The same when every attached client answers 501 (nobody serving there).
- **What "attached" is:** a relay holds `POST /attach` open on the daemon for as long as it lives; `/state` carries
  `clients: <n>`. Two clients: the first that serves answers; one that answers 501 is passed over.
- **The stream drops before the answer:** the same line goes up again, same id, on another attached stream or the
  next to attach; the client answers it from what it kept. If none comes in 15 s: `502 { gone: true, error: "… whether
  the request was carried out is not known" }`. No answer in `timeoutSec` (default 120): `504 { timedOut: true }`.
- **The id:** the request's own id (`X-Request-Id`) is the id that goes up, so a caller that asks again after a
  replaced daemon reaches the client's kept answer. 502 and 504 are kept under the id (outcome unknown is never
  retried by itself); "no client attached" is not kept.
- Tests (**unit**, `test/workspace.test.ts`): two named "W21 (daemon's half)…" through a real socket and the real
  relay, and "W21 (both halves)…" against the real `Connection.serve`. **Not run** in a sandbox yet (piece 1's run
  below carries it).

For the tools owner: `sendUp` in `mcp/inside.ts` can become one `requestServer(stateDir, "/up", { route, body }, id)`;
`attachRelay` becomes `connectionTo(target).serve(handler)`; `mcp/uplink.ts` and the second stream can go.

Two things fixed on the way, both in how a reply is kept by request id (**unit**: "a request asked again by its id
while the first asking is still being answered is carried out once…"): a request asked again while the first asking
was still running used to run a second time beside it (a stream that dropped mid-`/run`); and a refusal that is
true only for the moment (404, 423 sealed, 503 preparing or no client) used to be kept and returned for ever under
that id.

### `POST /git`: the repository's facts, outside the barrier (asked in `docs/speed/mcp.md` 8.5)

`POST /git { diff?, paths?, diffBytes? }` -> `{ where, branch, head, tree, base?, seededUncommitted?, commits,
uncommitted: [{ code, path }], stat, diff?, diffCut?, verified? }`: the shape of `Changes` in `mcp/changes.ts`, so
`changesOf` becomes one request and `parseChanges` is not needed. It flushes (so `where` is current) and does not
wait for a build: it answers while the newest generation is building or has failed, and while sealed or closing.
`base` is `head` of the sandbox's own `/work/.rlocal/seed.json` when that commit exists in the repository. Paths
come from `git status -z`, so they are as they are (spaces, quotes). At most 300 uncommitted paths
(`uncommittedCut` says how many there were); the stat's last 60 lines; the diff cut at `diffBytes` (1,000 to
400,000; default 60,000). Nothing is written (`GIT_OPTIONAL_LOCKS=0`; the index is byte-identical: **unit**).
A directory with no repository: the same shape, empty, with `error`. Test: "/git answers the repository's own
facts outside the barrier…". **Not run** in a sandbox yet.

### The verified record (asked in `docs/speed/mcp.md` 8.7)

A `/run { check: true }` whose check passes, on a tree that did not move while it ran, records
`{ generation, head, tree, clean, uncommitted: [path], at }` in `.railway/local/workspace/verified.json`; `/state`
and `/git` return it as `verified`. So what ship pushes as "the verified commit" can be the sandbox's own fact, not
a file in a checkout. Test: "a check that passes records what it proved…". Not done: `refused.near` on `/edit`.

### Seal: the first real one failed, and why (2026-12-06 00:10–00:25 UTC, sandbox 7eb61548, a functional slot)

Reported by the client owner (two runs: "launchpad-api-2 would not stop"), reproduced here (**live**): `/seal` right
after an edit answered after 63.9 s, `ok: false`, "launchpad-api-1 would not stop", and afterwards EVERY container
was still up, db and cache too. So nothing had been stopped. Cause, **measured** in that sandbox: the daemon ran
`docker compose rm --stop --force <keys>` with the service keys of the plan it loaded at its own start. In a sandbox
the daemon is started as `rlocal up --serve --durable` with no slice arguments, so that plan is the whole project
(web, worker, …); the Compose file holds the slice that was brought up (`--only api`). Compose refuses the whole
command for one unknown name: the same command as a dry run with the file's own keys exits 0 and lists every
container as stopped and removed; with `web` added it prints `no such service: web`. The container named in the
answer was only the first row of `docker ps`. Replicas and the restart supervisor had no part in it.

Fix (`33f297b`): a seal asks Docker which services the project has (`Compose.removeAllBut`, `src/docker.ts`), hands
those to Compose (reverse start order, each with its own signal and grace), and stops by Docker anything Compose
will not take; a failure carries Compose's own last line. **unit:** "seal (local Docker)…" (real Compose, a
two-replica service, a container the file does not describe; it shows the old command refusing and stopping
nothing). **live**, same sandbox after the fix: `/seal` ok in 8 s with no build in hand (api-1 and api-2 stopped
with exit 0 and removed; only rlocal's router left), `/unseal` ok, everything healthy again in about 40 s. Seen in
that run and not the daemon's: `cache` (redis) did not exit on SIGTERM within its grace period and was killed (exit
137), so "databases were shut down cleanly" is not true of the cache as its service is configured.

The same staleness is why nothing else in `serve` should trust the plan loaded at the daemon's start for what
exists; what was checked (**read**): the ready procedure's container removal already asks Docker; builds load the
plan anew each time; `runner` and `rebuilds` only look names up in it.

### A snapshot that fails is never silent (regression found by the client owner, fixed in `33f297b`)

An uncommitted change of this agent's (a pathspec excluding `.railway/local` from the snapshot's `git add`) made
git exit 1 wherever that path is already ignored, which is every seeded sandbox, and `snapshot()` swallowed the
failure: no ref, no error, an export that said "complete" with nothing in it. Now: rlocal's own state is removed
from the snapshot's own index after the add (`git rm -r -f --cached --ignore-unmatch`), which works whether or not
the path is ignored; every git step that fails is returned as `error` ("git add failed: …", git's first lines);
`/snapshot` answers `ok: false` with it; `/state` carries `snapshotFailed: { generation, error }` while the last
snapshot failed; a seal is refused over a failed snapshot (a copy would hold the work as files only). **unit:** "W3
(daemon's half): a snapshot is taken where rlocal's own state directory is already ignored … never silent".
**For the client owner:** `exportOnce` should treat `/snapshot`'s `ok: false` as "not complete".
The snapshot's secret rule is now the seed's (`secretUntracked`, `src/seed.ts`): one list.

### A daemon from older code is replaced, not left to leave by itself (found live, fixed in `33f297b`)

**live:** `rlocal sandbox up` again on a running sandbox after rlocal's own source had changed ended "the project's
services are up, but rlocal's daemon did not answer", and the sandbox had no daemon at all: the new durable daemon
found the old one still alive (it notices a changed source only on its 15 s look) and left; the old one then left.
Now a daemon that finds another of different code, mode or arguments tells it to go (SIGTERM by pid), waits for it
(10 s, then SIGKILL), and only then takes the socket's path (a daemon that leaves removes that path, so the order
matters; and a daemon that never listened no longer removes it). The same re-up, **live** after the fix (sandbox 7eb61548): `up` exit 0 in 21 s, the daemon's pid 42102 replaced by 56033.

### The teardown prepare (design 4.4): `src/teardown.ts`, and who installs it

**What `/etc/sandbox/pre-teardown` is:** a three-line `sh` file that runs `node … /opt/rlocal/src/teardown.ts
/work/<slug>`. That does three steps, each with its own limit, each tried whatever became of the one before:
(1) the work in progress is committed to `refs/rlocal/wip/<branch>` with an index of its own (`teardown.index`, so
a snapshot the daemon is taking, or a daemon hung holding its index, is not in its way), 10 s; (2) every container
of the project but rlocal's router is force-removed without waiting (`removeWorkloadContainers`, by the label
`dev.railway.local.root`), 10 s; (3) `sync`, 5 s. The process ends itself at 28 s whatever happens. It never asks
the daemon and never takes the lock. What it did is in `/work/.rlocal/teardown.json` (`{ kind, startedAt,
finishedAt?, sandboxId, generation, branch, commit?, leftOut?, steps: [{ step, ok, ms, detail }] }`): written
before the first step, after each step, and (with the sync's outcome assumed, then corrected) fsynced before the
sync; a record with no `finishedAt` is of a prepare that was cut short. The daemon returns it in `/state` as
`teardown`, so a disk booted from a capture can say how its capture was made.

**Who installs it: the daemon, when it starts in a sandbox** (`installTeardownPrepare`, called in `serve` when
`RLOCAL_WORKSPACE=1` and `RAILWAY_SANDBOX_ID` is set; idempotent). Decided here, for the client owner to object
to: the daemon is what has work to lose, it is started at create by the product path, and a copy of the disk (a
fork, a capture) carries the file and has it rewritten when its own daemon starts. **Nothing is needed from the
client side.** A sandbox with no daemon has no pre-teardown file and its capture says `teardownPrepare: absent`.

**unit** (`test/workspace.test.ts`): "the teardown prepare, as the platform runs it…" (the installed file run by
`sh` against real local containers: one that ignores SIGTERM, one exited, the router, another project's) and "the
teardown prepare never refuses and never hangs…" (git, Docker and sync each hung: cut at their limits, recorded,
the next step still runs; no half-made ref). **live:** see the run record at the end of this file.

### What the router saw: `seen` on `/wait` and `/run`, and the stale-read count from the router's own log

**For the tools owner.** With `RLOCAL_WORKSPACE=1`, every `/wait` and `/run` reply carries
`seen: { generation, errors: [{ service, method, path, status, count }] }`: the 5xx answers the router logged
since `generation` (the live one) went live, the most frequent first, at most 20 rows; `errors: []` means the
router logged none. `seen` is absent when the daemon does not read the router's log (the old path). A 503 that is
the hold's own refusal is not counted (it carries `X-Rlocal-Hold: refused`, new); a 502 for a service that is down
is counted, under that service.

**How.** rlocal's router (Caddy) writes one JSON access-log line per request for every service site, held
(`127.0.0.1:<port>`, the machine's own shell) and public, each under a logger name that says which
(`routerLogName`, `src/compose.ts`); the daemon follows the router container's log (`followLogs`,
`src/docker.ts`, re-attached when Docker ends it; the container's log is capped at 2 files of 5 MB) and hands each
line to `WorkspaceCore.observe`. Before a reply says `seen`, the daemon asks the router for a mark path on its
catch-all site and waits (at most 1 s) for that line to come through the same log, so everything the router
answered before the reply was written has been counted.

**Stale reads, counted from the router's side** (`/state` `router: { local, public, stale, staleSamples?,
errors }`): a request through a held site is logged with the generation the daemon's hold answered it with
(`X-Rlocal-Generation`, copied by `forward_auth`) and its arrival time; it is stale when a generation raised for
that service before the request arrived is newer than the one that answered it. The hold is what makes this 0;
this count is taken from the log, not from the hold's own bookkeeping.

**What this cannot count** (**read**, from how it is built): a request that arrives inside the watcher's quiet
window (100 ms) after a write and before its generation is raised is, to the log, not stale (the flush barrier
covers the machine's own tools, not a request already on its way); lines Docker did not deliver while the log
follower was re-attaching; anything that reaches a container without the router (a service calling another over
the Compose network, `docker exec`); a public request is counted but never judged stale (the public site is not
held); what a person's browser shows from its own cache.

**unit** (`test/workspace.test.ts`): "W22 (the router's own log)…" (the generated Caddyfile is accepted by a real
Caddy and names each site's log), "seen: /wait and /run say what the router saw…", "W22 (counted from the
router's log)…". **live:** see the run record at the end of this file.

### Ready, step 8 (variables), as wired (2026-12-06)

`haveVariables` in `serve` (`src/cli.ts`): true when the project is planned without an environment, or when the
environment's facts are in the project's state (`.railway/local/environment.json`). **read**, and seen in sandbox
7eb61548: the client hands the snapshot to a tmpfs (`/run/rlocal/<slug>/environment.snapshot.json`) and the
`rlocal up` it runs there with `--from-environment <that file>` writes the facts into the project's state, on the
disk (docs/ARCHITECTURE.md R7), before the daemon is started. So a copy of the disk has them and step 8 does not
wait; were R7 changed so that the disk no longer holds them, the procedure stops at step 8, `preparing`, until an
`up` from a client has put them there and `/ready` is asked again. **unit** (the core's half, as before): the
ready procedure's test with `haveVariables` false then true. The one line in `src/cli.ts` has no test of its own.

### Public requests are held too, for clients that are not browsers (docs/decisions.md "public-hold", 2026-12-06)

**Before** (**live**, sandbox 7eb61548, 01:09Z, one rebuild of the two-replica api, `/health` on the public address
asked about three times a second from outside): 30 s of the two old replicas answering 200 under
`X-Rlocal-Generation: 17`, `X-Rlocal-Pending: 18`; then 11 s in which the only answers were 502 (both old replicas
were gone before either new one answered); then 3.5 s of the two new replicas answering under the OLD header; then
`X-Rlocal-Generation: 18`. Old and new replicas were never seen answering side by side.

**Now:** a public site sends every request whose `User-Agent` does not begin `Mozilla/` (and is not rlocal's own
feed's probe, `rlocal-feed`) through the daemon's hold first, exactly as the held local site does: held while a
generation that rebuilds that service is pending, at most 60 s, then passed and labelled with the generation
waited for; or the hold's 503 words (build failed, bound passed, or `X-Rlocal-Wait: 0`). A browser is never held
and never depends on the daemon: the running version, with the two headers, as before. The rule is `PUBLIC_UNHELD`
in `src/compose.ts`.

- **Why the User-Agent alone and not also "no `Sec-Fetch-Mode`":** **live**, the router's log of that sandbox shows
  node's own `fetch` sends `Sec-Fetch-Mode: cors` with `User-Agent: node`; a script an agent writes with `fetch`
  must be held like its `curl`.
- **Who else asks a public address** (**live**, the same log, 269 lines): rlocal's own feed (`rlocal-feed`, from the
  Docker gateway, 204 lines), this agent's sampler and one curl. No request of the platform's own was in it, so
  there is no platform probe to exempt; the feed's is exempted by exactly what it sends.
- **The bound against the edge:** **live**, a server on the sandbox's unused public port that answers after N
  seconds with no byte before: through raildev's edge 20, 45, 70, 100, 130, 190, 250 and 310 s all came back 200
  after N + 0.9 s. So the edge does not cut a silent request inside 310 s, and 60 s is far under it.
- **The header lag** (new code under the old header for 3.5 s): a held client never sees it, because it is let go
  only once the generation is applied and the label is read after that. For a browser it remains, and why: the
  router labels from the daemon's two files; a new replica answers from the moment it is up, and the daemon calls
  the generation applied only when every replica is ready and the apply has ended. What the two headers say
  together stays true: with `X-Rlocal-Pending: n` present the answer is from the labelled generation or from `n`;
  without it, from the labelled one. The header is never ahead of the code.
- **Not covered:** a workload container that calls a sibling by its PUBLIC address is held like any other
  non-browser client (by the internal name it never is).
- **Later, not built: replicas one at a time.** Today an apply hands the service to `docker compose up --scale`,
  which replaced both replicas together (the 11 s of 502 above, which a browser still sees). One at a time would
  take: the services wave started per replica (`up --no-recreate --scale key=n+1` to add one new container, wait
  for it ready, remove one old, repeat), which needs the old and the new definition to coexist under one Compose
  service name (Compose recreates by config hash, so in practice a second service key or plain `docker run` per
  replica), the router to keep spreading over whatever answers (it already resolves the name every second), and
  the apply's readiness wait to count per container. It also makes "old and new side by side" real for a browser
  during the roll, which is not the case today.

**unit:** "public-hold (real Caddy)…" (a real Caddy with the generated file, a stand-in hold and service: a browser
and the feed never ask the hold; curl, node's fetch and a client with no User-Agent are held and labelled with the
generation waited for; `X-Rlocal-Wait: 0` reaches the hold and its refusal is what the caller gets; a generation
header sent from outside is not passed on). **live:** below.

**After** (**live**, the same sandbox with `bac05a6`, 01:20 to 01:25Z, the same edit and sampler, now as two
clients at once; this rebuild took 288 s, the VM and this machine both loaded):

| client | what it got, from the edit until the generation was applied |
|---|---|
| `User-Agent: curl/8.7.1` | four answers of 503 with the hold's words ("generation 19 is still building … after 60 s; this is not your service answering"), each after being held 60 to 70 s; then one request held 30.2 s and answered 200 by a NEW replica under `X-Rlocal-Generation: 19`. No answer from the old version, no 502. |
| `User-Agent: Mozilla/5.0 …` | never held (longest answer 7.9 s, during the swap): 131 answers of 200 from the two old replicas under `18` with `X-Rlocal-Pending: 19`; three 502 while the replicas were swapped (about 20 s this time); then the new replicas under the old header until the apply ended (about 15 s this time); then `19`. |

`/wait` answered at 290.3 s with `seen: { generation: 19, errors: [] }`. So for a client that is not a browser the
first answer after an edit is the edit's generation or words that say it is still building; with a build longer
than the bound it is the words, and the caller asks again.

### Lifetime (design 4.6): the gating run, and what is built on it (2026-12-06)

**The gating run: can a process in the VM outlive the exec that started it without being a session the reaper
counts? Yes.** **live**, raildev, sandbox 7eb61548 (idle timeout 1 minute), 01:26 to 01:30Z:

- From an ephemeral exec, `setsid nohup sh -c '<write the time to a file every 2 s>' >/dev/null 2>&1 </dev/null &`:
  42 s after that exec had ended the process was running, parent 1, a session of its own.
- From a durable exec (`startDurable`) with the same line and `exit 0` after it: the process was running in a
  session of its own. Not expected and not traced: that durable session's own `bash -lc` was still there 40 s
  later; it was ended by pid, and its probe ran on as an orphan.
- The daemon (until now the counted durable session) was ended by pid. At the last exec (01:27:23Z): no daemon,
  both probes writing, six containers up, a file written after the daemon's end and in no snapshot.
- Only list queries after that. The sandbox was RUNNING at +10 s and off the active list at +147 s; the platform's
  capture `teardown.7eb61548…` is from 01:29:42Z (139 s after the last exec), `teardownPrepare: ok`.
- The capture, booted (resume, sandbox daea73f6): both probes' files hold 01:29:31Z, the second the teardown
  prepare finished, so they ran to the end; nothing held the sandbox but its idle timeout.

One run. The reaper took 2.3 idle timeouts from the last exec; the design's bound says 2.

**Piece 4's proof is the same run: the capture holds work no daemon snapshotted.** `/work/.rlocal/teardown.json`
on the booted disk: started 01:29:25.8Z, snapshot ok in 300 ms ("work in progress on launchpad-22bb is
b5866b8dff91"), containers ok in 5.3 s (api-1, api-2, api-predeploy-1, db-1, cache-1, railway-storage-1 removed),
sync ok, finished 01:29:31.5Z, `leftOut: ["apps/api/.env.live"]`. `refs/rlocal/wip/launchpad-22bb` is that commit
(parent HEAD), it holds `apps/api/reap-proof.txt` with the line written after the daemon ended, and no
secret-named file; the work tree has the file too. Resume through the product path (`RLOCAL_RESUME`): exit 0 in
118 s.

**What is built (`src/alive.ts`, `src/cli.ts`, `src/workspace-server.ts`):**

- `rlocal up --serve --durable` in a sandbox, which is what a client starts as the durable session
  (`daemonCommand`, unchanged), is now two processes: that process itself is **`rlocal alive`**, the one counted
  session; it starts the **daemon detached** (its own session, no stdio) and then only asks it `/alive`.
- **Work in hand** is the daemon's to say (`WorkspaceCore.workInHand`): a request being answered; a build running
  or a generation waiting to be built; a run (named or `once`) whose process is alive; a lock state other than
  open. A request and a file change count from when they ended. Asking `/alive` is not work, nor is the router's
  hold. `/alive` answers `{ work: [...], idleMs, lingerMs }`.
- **The linger** is the smaller of ten minutes and half the idle timeout the sandbox was created with, read from
  the seed's record (`/work/.rlocal/seed.json`, `idleTimeoutMinutes`).
- The session exits when the daemon has reported no work for one linger; it records when and why
  (`.railway/local/alive.ended.json`). If the daemon does not answer it starts it again (at most every 30 s) and
  gives up after one linger of silence. A second session for the same project tells the first to go.
- `/state` says `alive: { session: { running, ended? }, work, idleMs, lingerMs }`.

**For the client owner and the tools owner (nothing of yours is changed by this):**

1. `startDurable(daemonCommand(slug))` is still the one call; it is safe to make again at any time (same code: the
   daemon stays, the session is replaced).
2. **After an idle exit and before the reap (up to two idle timeouts) nothing holds the sandbox, and only a client
   outside can start a session.** A call that arrives then is answered by the daemon as always, but it does not
   stop the reaper. So: when `/state` (or any answer you care to look at) shows `alive.session.running: false`,
   start the session again with that same call before going on. Until a client does this, a user who comes back
   in that window works in a sandbox that is about to be taken (its work is in the capture; the next call after
   says idled out).
3. A resume from a capture keeps the captured disk's `seed.json`, so its `idleTimeoutMinutes` is the first
   sandbox's, not the resumed one's (**live**: resumed with 2 minutes, the record says 1, the linger was 30 s).
4. `heartbeat()` on the SDK handle (`src/connection.ts`) is not needed by this and is still called by nothing.

**unit** (`test/workspace.test.ts`): "W17 (the rule, daemon's half)…" and "W17 (the session)…". **live:** below.

**Lifetime, live** (raildev, sandbox daea73f6 booted from the capture above, created with an idle timeout of 2
minutes, its seed's record saying 1 so the linger was 30 s; code as in `5eeee3f`; 01:35 to 01:46Z):

- After a re-`up`: two processes, the session (`rlocal alive`, pid 8724, parent 0: the durable exec's own process)
  and the daemon (pid 8846, a session id of its own); `/alive` answered `{ work: [], idleMs: 15275, lingerMs:
  30000 }`; `/state` `alive.session.running: true`.
- A named run of `sleep 420` was started through the daemon (`/alive`: "a run is going (hold-…)"), the stream was
  closed, and from then only list queries were made. **Held:** the sandbox was RUNNING at every look up to +548 s,
  which is 4.5 idle timeouts with no client attached and no request. **Then reaped:** the run ended at +420 s; the
  sandbox was off the active list at +603 s and its capture `teardown.daea73f6…` is from +596 s (176 s after the
  run ended, so about 146 s after the session's linger ran out), `teardownPrepare: ok`.
- So in one run: a sandbox with a long named run in flight is not reaped, and an idle sandbox with its services up
  IS reaped and captured, which before this it never was.
- Not looked at in this run: the guest's own session list (`sessionsOf`), and the session's recorded end
  (`alive.ended.json`, on the captured disk): both are read at the next boot of that capture and added here.

**After the round-9 decisions** (`26f5844`; docs/decisions.md "lifetime-and-labels", design v9 4.6), what counts:

| 4.6's row | Built | How the daemon knows |
|---|---|---|
| A build, a start, a run through the daemon | yes | its own state; a run by its pid and the absence of a recorded result |
| An export | as far as it passes the daemon | its `/snapshot` is a request. The bundle is made by an exec of the client's, which is a platform session by itself while it runs; the read through the Files API is seen by nobody inside |
| A request from a tool; a file change | yes | counted from its end, one linger; only `/alive` itself is not a request |
| A lock state | sealing and closing: until they end. `failed`, `preparing`, `sealed`: one linger from when entered | the lock |
| A command in the agent's own shell | yes, once the host's server is registered (`/host { pid, providers? }`) | a process descended from that pid whose command line names no provider: while it runs, for at most 2 h of its life |
| A door-A agent turn in flight | only while it burns CPU | a descendant whose command line names a provider and whose CPU time advanced between two looks (5 s apart). **Not detectable from a process table: a long think**, when the provider's process waits on the network and uses no CPU. Until the host's server says "a turn is in flight" itself, a sandbox can idle out under a thinking agent that changes no file for a linger |
| A person attached through door A | **no** | needs the host's server to say so (a connection count would hold a sandbox for an untouched open window) |
| An explicit hold | yes | `/keep { minutes }` (0 ends it; no `minutes` reads it), at most `KEEP_MAX_MINUTES` (240: "the plan's maximum" is known to nothing in the sandbox), on disk, in `/alive`'s `work` with its end |
| not in the table: a request the router held | not work, local or public | so that a third party's monitor cannot keep a sandbox alive |

`rlocal alive` starts a daemon that does not answer again (at most every 30 s) and treats one linger of silence
as the end. The linger comes from `RLOCAL_IDLE_MINUTES` in the session's environment when set, else from the
seed's record: **for the client owner**, a resume should set one or rewrite the other (review q7).

**The contract for a call from outside:** `POST /state` → `alive.session.running`; when false (with
`alive.session.ended: { at, why }` once a session has ended), run `startDurable(daemonCommand(slug))` first, then
the call. Starting it when one runs is harmless: the new session tells the old one to go.

**unit:** "W17 (design 4.6's other rows)…" (real processes for the host's server, a command under it, and a
provider that burns CPU and then does not).

### `/edit` shows what it did (2026-12-06, for the tools owner)

An `/edit` that is applied answers, beside `hashes`, `after: [{ path, from, to, text, cut? }]`: one entry for each
`write` and `replace` of the request, in the order asked (at most 20): the edited region as it NOW stands in the
file with three lines of context each side, `from` and `to` 1-based and inclusive, at most 40 lines; `cut` is the
number of lines of the region left out when it was longer (a written file shows its first 40). It is read from
the content that was written, after every operation of the request (an earlier operation that a later one moved
is shown where it ended up; one that a later operation removed has no entry). A delete, a rename and a refused
edit have none. `AFTER_LINES`, `regionAfter` in `src/workspace.ts`. **unit:** "/edit shows what it did…".

### Third stretch (2026-12-06, 02:00 to 03:45 UTC): what an edit costs, unseal, the hash rule, copy-settle, two live defects

Everything here is in commits `313c1b4` to `5c7c395`. "Measured" means run in raildev sandbox 731bb302 (small, 1 vCPU,
the launchpad fixture's `api` slice, slot 3); "unit" means a test in `test/workspace.test.ts` by the name given; "read"
means found by reading code and not reproduced.

**An edit's cost (measured inside the sandbox, over the daemon's socket, no network).** `scratchpad/loop2/inside-edit.mjs`:
N=20 writes in a row of one file no service is made from, each carrying the hash from the reply before.

| | edit median | p95 | per step (median) | applies started |
|---|---|---|---|---|
| before (the hosted-tools agent's run, same shape) | 1,568 ms | 2,130 ms | not instrumented | not counted |
| snapshot moved beside the daemon only (`6704855`) | 1,449 ms | 2,243 ms | write 1, flush 504, rebuilds 0 | 21 |
| after (`2c47e4c`) | 16 ms | 63 ms | write 1, count 4, rebuilds 0 | 0 (20 generations "unbuilt") |

A read took 10 ms and a refusal 15 ms in the last row. Where the time was: every generation started a whole apply,
whatever changed, and the apply's synchronous beginning held the next request (about 0.9 s of an edit was waiting to
be looked at); the edit waited for the watcher's event, a 100 ms quiet period and two scans of the tree (0.5 s under
load); and the snapshot ran about fourteen git processes synchronously after each generation. What changed:

- the daemon counts its own edit at once (`Workspace.count`: one stat per file; the watcher's event and the quiet
  period are for writers the daemon cannot see);
- a generation whose every changed path is outside every build context and outside the definition's directory is
  applied by being counted (`CoreOptions.affects`, the follower's own rule `affectsStack`; `/state` `builds.unbuilt`).
  Changes that are not known (a generation found at start), a pending failure, or services down after a seal: built;
- the snapshot of each generation is taken beside the daemon (`snapshotAsync`: the same steps as `snapshot`, one
  generator driven two ways), one at a time; a seal and `/snapshot` await theirs.

The floor is the write, one stat per file and the socket: 5 to 15 ms. Unit: "an edit of a file no service is made
from …". **Not cut:** an edit of a service's own source while that service builds. Measured, 20 edits of
`apps/api/src/…` 500 ms apart: median 388 ms, p95 3,620 ms, with `/state` `loop.worstWhileBuildingMs` 3,642 (and
14,264 during a start of every service). The daemon's event loop is held by the apply's synchronous docker calls
(`spawnSync` in `src/docker.ts` and `src/build.ts`) and starved by the build on one vCPU; the lag meter cannot tell
the two apart. The cut that is left is making those calls asynchronous.

Instruments added for this: `/edit`'s reply has `steps`; `/state` has `loop: { worstMs, worstWhileBuildingMs,
samples, snapshotMs }` (how late the daemon's own 50 ms timer fired over five minutes); every HTTP reply of the daemon
has `x-rlocal-ms`, the daemon's own share.

**Seal and unseal (measured, load average 5 to 7 from the bench just before).**

| | /seal | of which stop and remove | /unseal answered | services up |
|---|---|---|---|---|
| before | 6.7 s | 6.1 s | 29.6 s | at 29.6 s (storage 3.9, cache 6.9, db 12.8, pre-deploy 20.3, api 27.7) |
| after (`9950aa0`) | 8.8 s | 8.1 s | 1.2 s (`open` 1 ms) | a held request to api passed, 200, 41.1 s after it was sent |

`/unseal` used to be the whole apply in front of the reply. Now it opens the lock and answers
(`started: { ok: false, pending: true }`); the start runs as a build does. Until it has ended a run, `/wait` and a
check wait at the barrier, the router's hold holds each service and lets each go as it comes up (`serviceReady`), and
a start that fails is reported as a failed build and not tried again until something changes. `/unseal { wait: true }`
answers when the start has ended, with `started` as before. The start after a seal does not run a pre-deploy step
again when that step ran on this data from the same image (`RLOCAL_SAME_DATA`, the copy's rule `predeployHolds` applied
to the same disk): in the after run no pre-deploy container was created. The 41 s was longer than the 29.6 s before
it; the machine was more loaded and one run each is all there is. Unit: "unseal answers when the workspace is open …".

**`/ready { start: false }` (`af69dd6`; unit "W6 (/ready { start: false })"; live by the client's sweep, 3.3 to 4.6 s
per fork against 34.6 to 35.9 s).** Steps 1 to 8, then open with `started: { ok: false, skipped: true }`.

**The hash rule (docs/decisions.md "edit-hash-required"; unit of that name).** Every operation on a file that exists
(write over it, replace, rename, delete) carries the hash the caller read (16 hex, the first 16 of the SHA-256; exact
match, no prefix). None: refused `stale` with `hashRequired: true`; a stale refusal never carries the file's hash
(`65252e5`, decision "copy-settle-2" item 6: only a read gives one). Write and delete already did
this; replace and rename were the hole (the reviewer's case, new containing old, applied twice). Every ok reply has
`hashes` (path to new hash, or null). Several operations on one file in one request carry the hash from before the
request; a file made earlier in the same request needs none.

**Refusals that say what would have matched (`cd2c5dd`; unit "/edit says what would have matched").** `no-match`:
`near: { from, lines, cut?, whitespaceOnly, firstDifferentLine?: { line, has, wanted } }`, absent when nothing in the
file resembles the text. `many-matches`: `matches` (the count) and `matchLines` (the first 50).

**A resent id across a restart (`5c7c395`; unit "a request id is never carried out twice …").** A reply was kept only
after the work, so a daemon that died in between ran a resent id again. Now `/edit` and an unnamed `/run` leave a mark
(`workspace/began/<id>`) before the work; a resent id that finds the mark and no reply is answered 409
`interrupted: true` and is not carried out. Named and `once` runs had their own record already.

**copy-settle as it now is (docs/decisions.md "copy-settle-2", "copy-identity"; `a0b30df`, `dea8f64`; units
"copy-settle (1 …)", "(1c …)", "(2, 3)", "long-think-2 (4, 7) and copy-identity"; nothing of it run live).** One
idempotent step, `settleCopy` in `src/hosts.ts`, keyed by a mark: `.railway/local/workspace/settled-for` holds the id
of the sandbox the disk was last settled for; `src/hosts.ts` is its only writer. It runs at the daemon's start before
it listens, first in the ready procedure (the first row of `steps`), and from a login file with no daemon
(`src/settle.ts`; the line is what `settleShellLine(<project>)` returns: one `cat` and a comparison when the mark is
this sandbox's, silent, status 0 always; without `RAILWAY_SANDBOX_ID` the id is read from `/work/.rlocal/seed.json`).
A mark naming this sandbox: nothing. No mark and no other sandbox in the manifest: the sandbox's own disk, marked,
nothing cleared. Otherwise a copy, and cleared: `keep.json`; `host.json`; every run marked `carried` (the source's
id) and one with no result loses its pid, so it reads `unknown` and is never work; the source's `alive.pid` unless
that pid is an rlocal process here; and each known host (a table with one entry, T3 0.1.x: `server-runtime.json` and
`environment-id` removed, `continueThreadsAfterServerUpdate` set false server-wide and in every project override,
each remembered as absent or its value). Every copy gets a new host identity, a resume too. The version is read at
the settle (`<base>/runtime/versions/<v>/.install-complete`); one that is not 0.1.x is settled the same way and
`claimed: false`. A host whose server already runs on the copy is left as it is and named in `/state`
`carried.unsettled[].why`. A settle that throws leaves the copy `failed` (`carried.failed`, `claimed: false`).
The settings are put back with no `/host` from anyone: the daemon looks for the host's server every 5 s
(`hostTender`), registers it, and restores no sooner than 5 s after first seeing it, when
`orchestration_v2_projection_runs` has no row with `completed_at` NULL (Node's own sqlite, read-only; tried on a
scratch database only), or at 60 s whatever; `carried.restored[].by` says which, `recovery` or `bound`. T3's base
directory is `$HOME/.t3` (and `/root/.t3`).

**A turn in flight is work; the daemon asks for a session (docs/decisions.md "long-think", "long-think-2";
`a0b30df`, `dea8f64`; units "long-think …", "long-think-2 (2) …"; not run live).** With a host registered and its
server found running, a row with `completed_at` NULL is work in hand for two hours from the turn's request; the work
line names the thread and until when. Cost: one `ps` and one read-only query per asking (`/alive`, every 15 s at
most, and the daemon's own 5 s check). While no counted session runs: every reply's `where` has `session: false`;
`/keep` and `/host` say `session: { running: false }` and a `warning`; and when there is also work in hand the daemon
writes `{ "up": id, "route": "/session", "body": { "session": false, "work": [...] } }` up each open held stream, at
most every 30 s (`/state`: `clients`, `sessionAsks`). With no stream open nobody is told.

**Refusals in the daemon's words (`dea8f64`; unit "long-think-2 (6) …").** `refused.message` is the whole sentence
for every reason; it names no tool and, for `stale`, no hash.

**`/host` (`9401bfa`; unit "W17 (door A's host, the rule on process tables)"; live by door A: work [] and idleMs
10.9, 64.6, 137.1 s on an idle registered host).** A command is a process that is not a provider's, descends from a
provider process and was started more than 10 s after it; it counts for at most two hours of its life. Everything
else under the server counts only while it has used 2 s of CPU within 60 s.

**The relay says when the counted session is not running (`313c1b4`; unit "W17 (the returning user)").** In a
sandbox each reply line carries `session: false` while `rlocal alive` is not running, beside `reply`, and nothing
while it is.

**Live defect: a daemon alive with no socket (measured; cause read; fixed in `6704855`).** A resume of launchpad-22bb
hung 791 s in "running rlocal up inside the sandbox". Inside: the daemon's process alive, its record naming a socket
path that did not exist, `alive.ended.json` "the daemon has not answered for 602 s". Two daemons had started at the
same moment; both listened, the second removing the first's path and taking the record; the first, finding the
record not its own, left and removed "its" path, by then the second's. Every later daemon found a live record of the
same code and left. Now a leaving daemon removes the path only while the record names it, a starting daemon replaces
a recorded one whose path is gone, a daemon whose own path is gone exits, and a recorded pid is signalled only if
`ps` shows a daemon (a disk booted from a capture carries another boot's record). The re-up after the fix: 48 s.

**Defect on the local target: no daemon two minutes into a thread (read, not reproduced; `9950aa0`).** A daemon left
within 15 s of any change to rlocal's own source, and on the local target nothing started another until the next
`rlocal up`. It now starts its replacement itself and serves until that one tells it to go.

**Not done in this stretch:** the per-service public label's live proof with the sampler; `/ready`'s steps on a real
fork from this side; the asynchronous apply.

## 13. Fourth stretch (2026-12-06, 03:45 to 07:00 UTC): the freezing seal, the async apply, daemon records on a copy, what a sandbox costs at rest

Commits `ed5a37d` to `f0e27a4`. "Measured" means run in a raildev sandbox (small, 1 vCPU, the launchpad fixture's
`api` slice: api x2, db, cache, storage, router); "local" means this machine's Docker; "unit" means a test by name in
`test/workspace.test.ts` or `test/loop.test.ts`; "read" means found by reading and not reproduced.

### The freezing seal (`RLOCAL_SEAL=freeze`; decided as `seal-freeze` in `docs/decisions.md`)

The run's evidence is `test/reports/seal-freeze.json` (commit `bf95653`): one base and one fork per kind, tree with
`d5bf77e`, slot 3. Measured:

| | stop (today) | freeze, run 1 | freeze, run 2 |
|---|---|---|---|
| seal answered | 13.9 s | 8.2 s | 6.8 s |
| the workload step (stop and remove / freeze) | 10,614 ms | 4,918 ms | 3,615 ms |
| base sealed, start to end | 24.2 s | 30.1 s | 17.4 s |
| copy answered | 7.0 s | 17.9 s | 7.4 s |
| copy `/ready` | 2.3 s | 7.6 s | 3.6 s |
| fork ready | 197 s | 141 s | invalid (my bench had overwritten `apps/api/src/index.ts` in the base) |
| base services back after unseal | 31 to 36 s | 4.9 s | 5.5 s |

- In the copy, before `/ready`: every workload container was `exited` (255) with restart policy `no`; nothing ran
  before the guard; Postgres did crash recovery in about 1.2 s (redo 0.00 s); the row, the Redis key and the bucket
  object written just before the seal were there; `rlocal check` 12 of 12.
- The health hold after a thaw (`ed5a37d`): unseal keeps the barrier until the checks pass again. At Docker's 2 s
  interval it added 4.2 to 4.4 s (measured). Since `94e32f8` the hold runs each container's own check at once and does
  not wait for Docker's tick (10 s since `f0b6cf8`): measured over three rounds (sealed 4 s, 45 s,
  400 s) the freeze step took 2.4, 3.5, 6.2 s, the unseal answered in 0.9, 5.1, 3.2 s and the barrier passed 2.4, 3.7,
  2.9 s after that. Docker called every container `unhealthy` at once after even a 4 s freeze and kept saying so
  until its next check: `rlocal check` right after the barrier said "3 of 12 checks failed" in two of the three
  rounds though the services answered. Since `f0e27a4` `rlocal check` and the apply's follower run a container's
  own check before they believe Docker's `unhealthy`. Measured at `f0e27a4`, three rounds sealed 4 s: the freeze step
  6.8, 2.3, 4.1 s (seal answered in 7.2, 2.8, 4.4 s), unseal answered in 4.5, 1.5, 1.7 s, the barrier passed 6.8,
  4.7, 2.5 s after that; Docker still said `unhealthy` for api, db and cache at the barrier in all three, and
  `rlocal check` said 12 of 12 in all three. (The unseal and seal figures are answer times of the daemon's routes,
  taken inside the sandbox; "barrier passed" is `/wait` answering.)
- The whole-workload fallback (a store whose durable command fails: everything is stopped cleanly instead), against
  real Docker once: seal 14.0 s, unseal 36.4 s, check 12 of 12; `/state.sealFellBack` says why.
- The freeze step is four Docker calls (`b376976`): one pause of the apps, the stores' durable commands in parallel,
  one pause of the stores, and a list only if a pause failed. Local: 347 to 365 ms before, 206 to 208 ms after.
- A booted copy reports the SOURCE machine's boot time (`uptime -s`, `/proc/uptime`) on this platform: boot time
  cannot tell a copy from its source. The sandbox id can.

### The apply no longer blocks the daemon's loop (`9cc26de`, `2473cb6`, `07928d4`)

`docker info`, the feed's and the load's `docker ps`, and the evaluation of the definition (`evaluateAsync`) are
awaited child processes, not `spawnSync`. Measured with `scratchpad/loop2/inside-edit.mjs` (N=20 edits of
`apps/api/src/bench-note.ts` while a build is in hand, small sandbox, load 12 to 13) and a preload that times every
synchronous child (`trace.cjs`):

| | edit median | steady p95 | worst stall |
|---|---|---|---|
| before the async apply | 69 to 109 ms | 272 ms | 5.3 s (the first apply) |
| after `9cc26de` + `2473cb6`, before `07928d4` | 105 ms | not taken | 2,060 ms (loop's worst 2,150 ms) |

The 2,060 ms was `src/load.ts:215` (8 calls, 6,464 ms in all) and `src/evaluate.ts:88` (8 calls, 1,747 ms), both made
asynchronous since. The run on a fresh daemon at `f0e27a4` (same sandbox f9da2192, load 4.0 to 4.4, N=20, 500 ms
between edits, one api build in hand): edit median 68 ms, p95 and max 545 ms, read median 6 ms; the loop's worst lag
500 ms (the lag timer now looks every 250 ms); builds started 2, superseded 1. The target was no stall over 500 ms:
one edit took 545 ms. Still
synchronous per apply and not this agent's: `src/isolation.ts:188` (`nft list table`), `src/bootstrap.ts:36`.

### A daemon replaced while sealed (measured once)

The daemon's code changed while the workspace was sealed: pid 274 was replaced by pid 11439, which read the lock from
disk before it listened. The seal before it took 14,574 ms; the unseal by the new daemon 31.3 s; the workspace was
open and served at the end.

### A copied disk's records name processes of another machine (`f96292f`, `0ed584c`)

Found live (run 18, fork a had no daemon): the copy carried the source's daemon record (pid 201) and its socket file;
pid 201 was some other process in the fork, so the record was believed. Now a record is believed only if something
answers on its socket AS this daemon (`/identity`: pid, sandbox, stamp); a record that names another sandbox is stale
at once and its socket file is removed; `startDecision` never waits without a bound and says what it waits for.
`alive.pid` carries the sandbox id on its second line, and a file that names another sandbox says nothing about this
one. Unit: "a daemon record is believed only ...", "the session's pid file names its sandbox".

### The warning before a build that may not fit (`b09e289`, `22f6797`)

Under 4 GB with two or more services running, the apply says so before it builds (never a refusal); while a build is
in hand `/state.machine` carries the machine's memory, swap, load and out-of-memory kills. In an agent's home (a host
is registered) the warning is said at any number of services, and `/state.homeFit` says a home under 4 GB is under
the floor: one run (door A, 1 vCPU / 2,259 MB: T3's server, an agent, api x2, db, cache, storage, router) reached
memory pressure avg300 84 % and load 52, and then every process in it was killed.

### What a sandbox costs at rest, and the health checks (`f0b6cf8`, `94e32f8`, `22f6797`)

Sandbox f9da2192 (small, 1 vCPU, the stack above, nothing asked of it, slot 2). Instrument:
`scratchpad/loop2/inside-rest.mjs` (one minute: `/proc/stat` CPU and `processes`, `/proc/pressure/cpu`, per-process
CPU deltas, `docker events` exec counts).

Before, taking one thing away at a time:

| | idle | forks/s | dockerd |
|---|---|---|---|
| as it was (checks every 2 s) | 0 to 6.4 % (CPU pressure avg10 98 to 99 %) | 21.1 to 21.5 | 12.6 to 13.5 % |
| every health check at 30 s | 24.6 %, then 55 % (steal 17 %, then 3.4 %) | 5.2 to 6.8 | 7.6 % |
| and the state feed stopped | 78.4 % | 3.6 | 2.3 % |
| and the daemon stopped | 82.6 % | | |

So about half the vCPU was the health checks (each one a `command -v` chain and a `bun` start, about 29 processes;
52 to 54 a minute seen here, 116 a minute counted by the client owner), about 23 % the state feed (`docker ps` every
2.5 s, `nft` every 5 s), about 4 % the daemon (`ps` every 5 s, `docker ps -aq` every 15 s).

After:

| | idle | CPU pressure avg10 | forks/s | health execs a minute |
|---|---|---|---|---|
| `f0b6cf8`, two minutes | 46.9 %, 54.6 % | 36.8 %, 26.0 % | 8.7, 8.9 | 27 |
| `94e32f8`, one minute | 59.6 % | 23.1 % | 9.6 | 29 |

What changed:

- A check of a service with a health path finds its tool once per container and keeps it in `/tmp/.rlocal-probe`
  (`probeTest`, `src/compose.ts`): bash's `/dev/tcp` first (one process, no runtime start), then curl, wget, bun, node,
  python3. It still means an HTTP 2xx on the health path. The bash probe does not follow a redirect: a health path
  that answers 3xx is not healthy.
- Docker asks every 10 s once healthy; while starting every 500 ms with four CPUs or more, 1 s with two or three, 2 s
  with one. The follower of an `up` asks with the same probe, a tenth of a second apart ten times, then slower, and
  never sooner than four times what the last asking took (`nextProbeDelay`).
- Docker's health state is still what `settledKeys`, the follower's `healthy(row)`, `healthBack`, `rlocal check` and
  compose's `depends_on: service_healthy` read; the router's hold does not.
- The daemon reads the process table from `/proc` (no `ps`); a durable daemon asks Docker for its project once a
  minute; its lag timer looks every 250 ms (at 50 ms the timer was the largest part of the daemon's 4.5 %, profiled).
- The state feed asks Docker and the kernel every 30 s at rest, and its loop turns every 10 s at rest (profiled at
  `f0b6cf8`: 9.6 % of the vCPU, turning every 2.5 s and writing the documents again each time; 5.0 % in the minute
  after). An event of Docker's or a file of `up`'s still wakes it at once.

What is left at rest (the `94e32f8` minute; 33 % of the vCPU used): the state feed 5.0 %, the platform's caddy 3.5 %
(not explained), dockerd 2.9 %, the daemon 2.6 %, containerd 2.1 %, redis 1.8 %, each api 0.7 %; about 11 % in
processes that did not live the minute, nearly all of them runc's for Docker's own checks (a census of 40 s: runc
init 39, runc 19, for about 18 checks). `/proc/stat` counts threads: one `docker exec` is about 20 "forks", so the
fork rate is now the price of 27 to 29 checks a minute and only fewer checks would lower it.

One start: `rlocal sandbox up` on the running sandbox said "Ready in 1m1s" at `f0b6cf8` (every container recreated
for its new check) and "Ready in 42.4s" at `94e32f8`. Not measured: a fork's api-health time after the fix (it was
49 s to 130 s in this agent's forks, 193 s in the sweep's; the reading is that the probes starved the start).

### Session and daemon in `ps` (`94e32f8`)

The counted session and the daemon it starts are given the same arguments. Their titles now differ:
`rlocal-session up --serve --durable` and `rlocal-daemon up --serve --durable` (seen in the sandbox). A counted
session does not end because its daemon was replaced; it ends on no work for a linger, on a daemon that has not
answered for a linger, when `alive.pid` names another session (looked at every tick, 15 s at most: unit), or on
SIGTERM from a newer session.

### After a restart of a machine's processes (read, not reproduced; `22f6797`)

When something starts the counted session again, it starts the daemon, and the daemon's `RestartSupervisor.reconcile`
(`src/docker.ts`) starts every exited container whose policy says it runs: same containers, same data, no apply and
so no pre-deploy. A host's server is started by nobody, and its turn's row stays open: `/state.orphanedTurns` says
so (`turnsWithoutServer`, `src/hosts.ts`).

### A carried container that is down is not trusted (`f0e27a4`)

Seen live (the client owner's run 20): a start from an automatic template carried the database's container, exited
255 because it ran when the disk was saved; it was never started and the apply failed it as exited. Why Compose left
it is not established. Before the first wave, a workload service whose every container exited non-zero or is dead now
has those containers removed, and its wave creates them (`untrusted`, `src/compose.ts`; the volumes stay); a
replica down beside one that runs is left to Compose; and when `docker compose up` itself failed, its own reason is
printed with the exited container. Measured on f9da2192, not on a template start: daemon stopped, db and one api
killed, `rlocal sandbox up`: db came back as a new container on the same data, Ready in 1m17s.

## 14. Fifth stretch (2026-12-06, 07:00 to 08:30 UTC): what the slowest edit waited behind, the review's findings, one fork read

Every number here says how it was had: measured (a run, on what), unit (a test, no sandbox), read (code or a log).

### N=20 on a fresh daemon, with the block named (measured; small sandbox, 1 vCPU; tree `b14d278`)

Edit: median 57 ms, p95 and max 402 ms (target: no edit over 500 ms; met). Read: median 5 ms. Refusal: median 1 ms.
`/state.loop`: worst 769 ms, worst while building 208 ms, 1,112 samples. Builds started 4, superseded 2. Load 3.9
to 4.5 during it. `/state.loop.blocks` named one block: 644 ms, `docker inspect`, `src/docker.ts:516`: the restart
supervisor reading a container's policy by a synchronous child when the container died. Since `0b382d0` the
supervisor and the apply's wave retries ask Docker by awaited processes only (unit: a test reads the source for a
synchronous child call between the two classes). Not measured again after the change.

### Caddy and the router at rest (measured, one minute, same sandbox)

They are one process: the host's `caddy run --config /etc/caddy/Caddyfile --adapter caddyfile --watch` has the pid
that is the router container's `State.Pid`, and the host has no `/etc/caddy/Caddyfile`. Section 13's "platform
caddy" and "router container" counted it twice. It used 128 ticks in 60 s: 2.1 % of the vCPU, with no request (0
access-log lines). What it does then is read, not seen: the sandbox has no strace, perf or ltrace and the admin
goroutine dump returned nothing. Its Caddyfile asks DNS for every route's upstream once a second (`dynamic a { ...
refresh 1s }`, `src/compose.ts`) and watches its own file (`--watch`); `lb_try_interval 250ms` runs only while a
request is retried. Left as it is.

### One fork, read after the fact (measured from the fork's own `events.ndjson` and container times; stop seal)

Running 26.4 s after the request, ready 3m20s after it; the fork's `up` took 153.4 s. api `healthy` 20.6 s after its
`starting`. The time is before the api: the data wave's `up` returned about 07:34:35; Postgres logged "ready to
accept connections" at 07:34:48 (12 s after its container started); db `healthy` was said at 07:35:48; the early
`compose create` of the two api containers ended at 07:35:19 (about 44 s); the services' `compose up` ran from
07:35:49 to 07:36:36 (47 s) to start containers that already existed, and ended in the second the database image's
own "collation-refresh" line printed. Every Docker command was slow, not one check. Why is not established: steal
was not recorded (the script's timing file and its watcher were given a relative path and never ran), and
`/proc/stat` in a fork carries the source's totals. Load average right after: 2.04 (1 min), 4.19 (5 min).
What decides `healthy` for a store, read: Docker's word, or the follower's own `docker exec` of the store's check as
planned (`pg_isready -q -h 127.0.0.1 -p 5432 -U $POSTGRES_USER -d $POSTGRES_DB`; no tool lookup for a store);
Docker's check runs every 2 s on one CPU inside a start period of the service's timeout (120 s at most), then every
10 s, with a 5 s limit.

### Review round 17, in the daemon (unit only; none of it run live)

- **y2** (`0b382d0`, `7eabb17`): the restart supervisor starts a container only when the lock is open, no apply is
  in hand, and this process has installed the guard and read it back (`guardGate`, `src/isolation.ts`). It holds for
  the reconcile at the daemon's start and for a restart after a die event; a verification that fails is tried again
  at the next asking. Not on a private network, or with `RLOCAL_NETWORK_GUARD=off`, a start goes through, as in the
  apply. What it left and why is `/state.notStarted` (one line a container, newest ten, gone once started).
  Run 20, read again with this in mind: the window was there (the client's boot check said guard off, the daemon
  was started 3.5 s later, the `up` that installs the guard began after it), but the failed database container's
  log ends with the source's lines of 06:32, a minute before the template was saved: nothing started it on the
  copy. y2 does not explain run 20.
- **y3 item 2** (`7eabb17`): under the freeze, a running service that is not a store and has a volume has no
  command that makes its files durable; it is named before anything is paused and the whole workload is stopped
  instead, said as `sealFellBack`.
- **z4** (`4b05450`, `66c9d4f`; decision `ready-says-data`): `/ready` takes `data: same | copy | fresh` (or the
  older `freshData`). With neither, the daemon reads the disk (`dataFromDisk`): the start's own record
  (`start-data.json` in the daemon's state, of this sandbox); no database store: same; a store that is not there,
  or a mounted volume that holds nothing: fresh; an automatic template with a mounted volume: fresh; otherwise a
  copy. A store Docker keeps that is there and empty decides nothing. Once-claims are cleared whenever the data is
  fresh, whoever called; the manifest keeps what was decided, by whom and why, and step 7's line says it. `rlocal
  up`'s own ready sends no word about the data. One case the disk cannot tell: an automatic template started on
  its own data whose only stores are mounted reads as fresh; the client knows and says.
- **`/saved`** (`4b05450`): an unsealed save asks the daemon to write this sandbox's id into the daemon's own
  manifest, so a start from that save comes up `preparing`. A copy that is not ready answers 503.
- **The teardown prepare's step 4** (`c00cb7c`): the save's manifest, by the client's shell, with what is left of
  26 s (15 s at most; not begun with under 2 s). An earlier save's manifest is removed before step 1. Cut anywhere,
  the capture holds no manifest and its resume reads a crash image; the record says which.

### One fork with a sampler inside it (measured; small, 1 vCPU, stop seal; tree `cc542e1`)

The sampler reads `/proc` only (no process started), one line a second from 08:25:49Z: CPU shares, pressure, MB read
from disk, and every five seconds the processes that used most CPU.

The fork: running 40.9 s after the request, ready 1m24s after it; its `up` took 23.9 s. Postgres "ready to accept
connections" at 08:26:20.52, db `healthy` 0.9 s later; api `starting` 0.66 s after db `ready`; api `healthy` 10.9 s
after its `starting`. Early create 4.9 s, the services' `compose up` 5.9 s. Steal by the client's marks: 18.8 %
(stage), 25.3 % (up). The gaps of the fork read above (60 s, 47 s) did not appear; that fork's steal is unknown and
`cc542e1` lies between the two, so nothing is attributed to `cc542e1`.

| window | user | system | idle | iowait | steal | read from disk | io pressure, highest |
|---|---|---|---|---|---|---|---|
| staging, 08:25:53 to 08:26:08 (16 s) | 28 % | 19 % | 19 % | 20 % | 14 % | 648 MB | 38 % |
| the `up`, 08:26:09 to 08:26:33 (25 s) | 48 % | 19 % | 2 % | 4 % | 27 % | 755 MB | 50 % |

CPU in the `up`, ticks per 5 s window of 500: dockerd 70 to 82, containerd 58 to 79 (together about 30 % of the
vCPU throughout), the `up`'s node process 38 to 53, bun (two api replicas) 30 to 66 once started, caddy 15 to 21,
`docker ps -a` 9, `pg_isready` 8. Memory pressure 0.

What it says: this start was bounded by the CPU (2 % idle for 25 s, a quarter stolen, a third of the rest in
dockerd and containerd), not by a copied disk's first reads (1.4 GB read in 40 s with iowait at 4 % during the
`up`; the fork ran on the base's host, where the platform places a fork that has a forked volume). Read in the
monorepo by a subagent, not re-read line by line: a fork's root disk is a lazy copy-on-write volume fetched on
first read (host cache, then peers, then object storage); prehydration exists and is off for a root disk, and both
that and placement are decided inside the platform, not in what Backboard asks.

`cc542e1` (unit only): while a wave starts, the follower lists the containers on an event, on a start of its own,
when `compose up` ends, or after a second, in place of every turn (a turn comes every 100 ms while a probe of ours
is due), and asks restart counts only when Docker's events cannot be had.

### The home and build warnings use what the sizes report (`a554e1b`, unit)

Found live by the inside door: a medium sandbox reads 4,051 MB of MemTotal and the floor was 4,096, so every medium
home was told it was too small and advised the size it has. The floor is 3,500 MB; a small (2,259 MB) is warned,
named as small, and told a medium or larger.

## 15. Sixth stretch (2026-12-06, 08:30 to 09:40 UTC): asking health without `docker exec`, a seal that says what it waits for, the home's checks, the hold over a capture

Everything in this section is unit tested only unless a line says measured or read. None of it has run in a sandbox
yet.

### Health asked from the follower's own process (`43419cc`)

On Linux the follower asks a new container's health itself, by a connection to the container's address
(`src/probe.ts`): a service's health path must answer a 2xx status line; Postgres must answer a startup packet with
anything but 57P03 ("cannot connect now"), as `pg_isready` judges it; Redis must answer PONG after AUTH. No process
is started in the container for it. An address that cannot be reached, or does not answer healthy within 5 s, falls
back to the container's own check run in the container, as before; `RLOCAL_PROBE=exec` is the old asking throughout.
On one CPU Docker's own start interval is 5 s, since the follower asks. Why: in the sampled fork of section 14,
dockerd and containerd used about 30 % of the vCPU for the whole `up`. What that share becomes is not measured yet.

### A seal says what it waits for (`dd07fd2`), and what run 24's 107 s were (read)

A named save in another owner's run 24 spent 132.3 s in `/seal`, 107.0 s of it in the first step. That step waits
for no `/edit` or `/run` call in flight and no build; the harness had changed a tracked file just before the save (a
rebuild of the api on one vCPU at load 6.5) and had writers running. The client-side marks cannot tell a build from
a command, and no daemon marks were kept, so which it was is not established. From `dd07fd2` the step's line names
what was waited for, `/state.sealing { waitingFor, forMs }` says it while it waits, and the wait is bounded (ten
minutes, or the caller's `waitSec`): at the bound the seal is given up and the workspace reopens with the reason.
The build is still waited for, not aborted: the saved disk holds the image its workspace asks for.

### The settle checks a home's live-written state on every copy (`e6dcd73`)

Before the hosts are settled: `.t3/userdata/statev2.sqlite` and `server-owner.sqlite` by SQLite's own integrity
check (node:sqlite in a child process, opened with the -wal and -shm beside it so recovery runs; 20 s for all); one
that fails is set aside as `<name>.damaged-<UTC stamp>` and the settle's line and `/state.carried` say the home's
thread history did not come back. `.claude.json` must parse, else the newest backup that parses is put in its place.
A `.jsonl`'s cut last line is removed. Found by the test: a database whose main file is garbage but whose -wal holds
the pages passes after recovery and reads back its rows, so a copy must carry the -wal with the main file. Not yet
established: whether the sandbox image's Node has node:sqlite (22.5 or later); without it the check says "could not
be checked" and leaves the file.

### The hold over a capture (`9cb5b40`)

An automatic save was deleted by its own after-check because the daemon built the api during the capture. `POST
/hold { waitSec, forSec, by }` waits (bounded) for the build in hand, a queued generation and edits in flight; then
no build and no apply starts until `POST /release` or `forSec` (60 s at most) has passed. Edits are answered at once
and their generations are one build at the lift; a `/run` is not refused, and one that waited for a generation says
so (`waitedBehindHold`). 409 `{ held: false, waitingFor }` when the wait runs out or the workspace is not open.

### What the router's hold judges a change by (read, then built)

Read for a story's "stale read" (s3-door-b run 2, turn 2): the harness's rule was one of timing; the answer's words
were the edited api's (its not-found for a user, where the unedited api answers an unknown path differently), and
the hold lets a service's requests go when that service's new replicas are ready, before the generation as a whole
is applied. Two gaps read in the same code and closed: the build contexts were those of the plan the daemon started
with, and a change to the project's definition alone held no service (no context holds it). Now the contexts are
those of the plan last applied, and a change to the definition holds every service (`rebuiltBy`, `src/watch.ts`);
`/state.services` gives the generation each service's live replicas run.

### The direct asking measured: it changed neither the up nor Docker's share (measured, 2026-12-06 09:34 to 09:59 UTC)

One small base (1 vCPU, stop seal), nine forks of it. Found first: the direct asking of `43419cc` had never run in
a sandbox. Compose's listing gives twelve-character ids and `docker inspect` answers with whole ones, so no address
matched and every asking fell to the in-container check (`763931c`: the address is keyed by the id asked). Then,
like for like by steal:

| forks | asking | `rlocal up` inside | steal over the up | dockerd + containerd, share of the vCPU |
|---|---|---|---|---|
| one (section 14, `cc542e1`) | exec | 24.1 s | 27 % | 26 % |
| one, alone (fork a) | exec (by the defect) | 29.2 s | 24 % | 22 % |
| four at once (j, k, l, m) | direct | 27.5, 23.6, 23.9, 27.2 s | 27, 31, 30, 26 % | 29, 29, 29, 30 % |

Two earlier fours with direct asking and no sampler: 20.3, 23.6, 22.6, 19.9 s and 29.1, 24.9, 25.8, 26.3 s (two of
the second four sampled: steal 32 and 31 %, share 25 and 24 %). So what dockerd and containerd use while a slice
starts is the starting of the containers, not the asking; section 14's reading of it was wrong. The direct asking
stays (one process tree less per asking, and not slower); starting the services' containers without a second
Compose process (d) is not built: its ceiling by the same marks is the 5.9 s of that `compose up`.

The pace mark (`3e41720`, decision host-pace): ten million steps of a shift-and-xor, timed, at the up's start and
end (`up:pace`), and in the sampler. In these four forks: 22.5 to 43.7 ms wall at the start (22 to 23 ms of CPU),
25.7 to 29.2 ms at the end; an unloaded core here gives 20 ms. This machine over the run: 12 swap-ins, no
swap-outs (`test/harness/host-swap.ts`). A sweep of another owner's the same hour had forks whose up took 196 to
267 s with steal at 8 to 9 %: in its evidence every step was slower by about twenty times from the first line of
the process on (9,983 ms to the up's first mark, 539 ms here), which no process of ours explains; it did not
happen again in these nine forks, and the pace mark is there to say so the next time.

Also seen in the first fork: the settle's home checks on a copy (a damaged database set aside and said,
`.claude.json` replaced from its backup, a cut `.jsonl` line removed; a database whose table was only in its -wal
whole after the check), Node v26.13.0 with node:sqlite and `/usr/bin/sqlite3` in the image, and `/state.services`.

### A base stayed down after every fork (found live, fixed; 2026-12-06 10:00 to 10:30 UTC)

Measured on two small bases that nobody had edited. After a fork's unseal (answered ok, start pending) only the
router ran; the public address answered 503 at once with the reason: the daemon's own start after the seal had been
told "not running here any more: not applying the change", the rule meant for a follower's re-apply after `down`.
A seal removes every workload container on purpose. The base stayed down until a file was edited. A new daemon on
such a disk did nothing either: the failed start was on record, and a failure on record kept it from trying.
Fixed: that start is never refused that way; a start after a seal that fails is tried again by the daemon after
10 s and 60 s and is said in `/state.startFailed`; an unseal and a starting daemon clear the old failure before
they make the start. Seen live after the fix: a new daemon started the down workload by itself in about 30 s; seal,
20 s, unseal without waiting at generation 1: started in 17.8 s, 200 at the public address. Not established: why
the listing of containers was empty when the start was refused (the router was running), nor why a base whose
daemon had built one generation itself did not show it.

### Four findings from the inside door's resume story (`5243c5d`; unit only, nothing live run)

- A save an agent asks for from inside catches its own turn in flight. A seal and `/saved` now record the turns in
  flight at that moment (`turns-at-save.json`); a copy's settle says once that they ended on the source and
  `/state.orphanedTurns` never lists them. A turn the save did not record, and a later turn of a recorded thread,
  still is an orphan.
- A host agent's stdio tool servers were read as "a command is running" when the agent started them again late in
  its life. They are now equipment whenever they start, recognised by the command registered in `~/.claude.json`,
  the project's `.mcp.json` or `~/.codex/config.toml`. A pipe to the agent was not used: a tool call's shell has
  one too. Not covered: an agent running its own tool server's exact command as a tool call.
- The home check said nothing when everything was whole, so silence could mean it had not run. It now says one
  line whenever it ran ("checked, whole: …", or "checked, nothing there").
- The small-machine floor is 3,000 MB (a resumed medium read 3,539 MB, a small 2,259); the size is named from
  `/work/.rlocal/size.json` when it can be read.
- `/hold` asked again by its holder is granted whatever has queued behind it (run 29 of the client owner's: it was
  answered held:false after ten edits under the hold; the hold stood anyway).

### The freeze's three live runs (decision `seal-freeze-2`; 2026-12-06 10:49 to 11:50 UTC, slot 2)

The evidence is `test/reports/seal-freeze-live.json`. Small sandboxes, the daemon inside started again with
`RLOCAL_SEAL=freeze`; the first base's synced `src` equals `01aa989` and the second's `396f892`, file for file
(hashed in the sandbox). Driven by hand with scratch scripts, not by a harness in the repository. All measured.

| | stop seal | freezing seal |
|---|---|---|
| seal answered (same base, pace 57 and 65 ms) | 5.5 s | 1.4 s |
| services back after unseal | 15.9 s | 1.5 s |
| the same, one minute after the base came up (pace 183 ms: not like for like) | 23.9 s, 21.6 s | |

1. **A named save under the freeze, and a start from it: pass.** `rlocal sandbox save` took 32.5 s (seal 3.8 s, of
   which the freeze step 1.0 s; sealed 25.1 s). The client's checks passed as they are, with the five workload
   containers paused: the after-check needs no change for the freeze. A start from the save took 66 s; its disk
   check passed; the lock was preparing and ended open; Postgres said "database system was interrupted; last known
   up at 10:57:56 ... automatic recovery in progress"; the marker row, the whole database's dump (955,004 inserts),
   the Redis key and the bucket object had the same checksums as the base's; 12 of 12 checks.
2. **A crash while frozen.** (a) The daemon killed: the containers stayed paused; the session process started a
   successor within 10 s; it answered sealed and frozen; its unseal thawed in 1.6 s; data equal. Pass. (b) The
   machine going away: inside a guest the machine's processes cannot be restarted. `kill -9 -1` left a sandbox
   with no Docker that the platform still listed RUNNING (exec answered, 502 outside, pid 1 started nothing in ten
   minutes). SIGTERM to pid 1 made it FAILED, and the platform kept no capture of it, so that way there is nothing
   to resume. What the platform can do is a teardown with its capture: the frozen base destroyed that way was
   resumed in 169 s; the capture's check read it as vouched (no file newer than the prepare's mark in six trees);
   Docker came up with no frozen cgroup; the lock was preparing and ended open; Redis and the bucket (the stores
   on the disk) had the base's checksums. Postgres is not shown on this leg: a resume does not carry the mounted
   volume, and I ran it without `--volume db=fork`.
3. **Five forks of the frozen base: pass.** All five ready 88 to 95 s after the request (seal 4.2 s, freeze step
   1.3 s, unseal 1.1 s). In each: the stores answer, Postgres started by recovery, the marker rows, the dump
   (955,006 inserts), the Redis keys and the bucket objects have the base's checksums, 12 of 12 checks. The base
   afterwards: open, 12 of 12, 200 at its public address, its Postgres never restarted. The samplers' least pace
   was 20.2 to 20.8 ms in the five forks; this machine swapped in 16 pages and out none over the step.

Found on the way, not fixed here: the teardown prepare's container step failed on the frozen workload ("docker
ETIMEDOUT" after its 10 s) and the prepare wrote its manifest all the same (cause of the timeout not established:
a forced removal of a paused container takes 0.2 s on this Mac's Docker); a successor daemon's
`/state.frozen.durable` is empty.

### The second slot: the prepare's rule, the resume with the volume forked, the guard gate (2026-12-06 12:10 to 12:28 UTC, slot 2)

Same report, key `secondSlot`. One small base whose synced `src` equals `689b5fe` (hashed in the sandbox). The
stop against freeze figures in the table above are one sample each.

- **The prepare's rule (`689b5fe`, unit).** A prepare whose containers or sync step failed writes no manifest, so
  the capture reads as a crash image; removal kills paused containers first. Live with it, the frozen base's
  prepare removed the workload in 2.7 s and wrote its manifest. In the guest a forced removal of a paused
  container took 603 ms and a kill 437 ms, so the pause does not explain the first slot's 10 s timeout. Its cause
  is not established; it did not happen again.
- **A resume from the frozen base's teardown capture, with `--volume db=fork` (measured).** 78.5 s; the capture
  vouched; the lock preparing, then open; no frozen cgroup; Redis and the bucket equal to the base's by checksum;
  12 of 12. Postgres started by recovery and holds the fixture's counts (5,000 / 200,000 / 150,000 / 600,000),
  but it is the environment's fork, not the base's: a teardown capture does not carry the mounted volume, so the
  base's two marker rows are not there and the dump differs (955,003 inserts against 955,005). "Rows and dump
  equal to the base" cannot be shown on this path.
- **`frozen.durable`** is kept in `lock.json` and restored by a successor (`689b5fe`, unit).
- **The guard gate, live.** The guard is installed at the first need, not when a daemon starts: with its table
  deleted, a new daemon left it absent for the 10 s watched. A service killed by its host pid: the table was
  there 1 s later and the container Up at 3 s. With an `nft` made to fail, the container was held for the 25 s
  watched and `/state.notStarted` said why. Found there: once the real `nft` was back, nobody started what had
  been held. Fixed in `e7f683e` (unit; live with the two files put in: Up 1 s after the successor answered).
  Open: whether the daemon should install the guard at its start; a successor's stale `notStarted` rows.

### The freeze is the default; the guard at the daemon's start (decisions `seal-freeze-3`, `guard-at-start`; unit only)

- `sealKindOf`: freeze unless `RLOCAL_SEAL=stop`. The stop still takes a workload with a service that keeps files
  in a volume and is not a store. One `/seal` may carry `kind: "stop" | "freeze"` for that seal alone, so the two
  can be measured on one base; the reply has `frozen` exactly when the workload was frozen, `fellBack` when a
  freeze was meant and a stop taken. Not yet run live as the default.
- `guardAtStart`: the daemon asks for the guard once as it starts, before the core. The supervisor's gate waits for
  that asking and reads it; it installs nothing. Ready's step 2 and an apply, which install the guard anyway, write
  what they found to the same record. A guard that could not be installed is asked again by the daemon itself, 10 s
  apart for the first minute and then once a minute, and the first asking that holds releases what was held (also
  what was down at the daemon's start and due by its policy). `/state.guard` says
  `{ verified, state, detail, at, attempts, nextAt }`, the detail being the last error. Not yet run live.
- A `notStarted` row ends when its container is started or removed by anybody (the unseal, ready, an apply), not
  only by the supervisor: the stale rows seen live.
- A check is answered where the authority is (unit): a `/run` with `check: true` at a generation and commit already
  recorded as verified answers from the record (`check.fromRecord: true`, `check.verifiedAt`, the recorded
  `results`) and no probe runs. A real run follows an edit, a commit, an apply or a seal (the record then drops the
  check's answer and keeps what was verified), a command in the same request, a check that failed, or
  `again: true`.
- Two defects found by reading (unit): the guard's attached hosts are taken from the plan last applied in every
  asking the daemon makes (its start and retry, ready's step 2), not from the plan it started with; an apply
  installs the guard for the plan it applies, as before. And the write of the daemon's id into its manifest at its
  first start, when it fails, is said in `/state.manifestUnnamed` and tried again at every settle.
- Verified is the last check's answer (decision `verified-is-the-last-check`, review round 19 c1; unit). A real
  check that fails, or passes while the build had failed or the tree moved, replaces the record with a failure:
  `/state` and `/git` then carry `lastCheckFailed { at, generation, head, tree, failures }` and no `verified`. The
  record names its sandbox; under another sandbox's daemon (any copy of the disk) it is said as
  `verifiedInSource { sandbox, at, generation, head, tree }`, `verified` is absent and it answers no check. The
  record answers a repeated check only if, since it was written, no `/run` command started, ended or is running,
  and no workload container died, started or restarted (the supervisor's events, then Docker's start and finish
  times: two `docker` calls an answer, not timed).
- The record answers a repeat only with every service healthy and no agent host (decision
  `record-repeat-needs-health-and-no-host`; unit). Docker's word is asked each time: a container restarting, dead,
  paused, with a health check that is not `healthy`, or ended other than with 0, makes the check a real run. So does
  an agent host registered in the sandbox, since its own shell runs what `/run` never sees. Seen by the daemon:
  only `/run`'s own commands. A container left exited non-zero keeps every check a real run until it is removed.
- The record's limits narrowed (decision `record-limits-named`, review round 20 e2 and e3; unit). The daemon keeps
  when an agent host was last alive (`host-last-alive.json`: at a registration's removal or replacement, and when
  its process is first found dead), and a host alive at any time since the record makes the check a real run. A
  passing record names the workload's container ids; one gone, one made since, or none at all is a change. A check
  that throws is recorded as the last check, failed. A record that cannot be written removes the one before it and
  `/state.checkRecordLost` says so. A named limit, not seen by any of this: a request through the sandbox's own
  address that writes data.

### The seal's holders are counted (decision `one-manifest-per-take`, after run 30-D; unit only)

Read from the code, for run 30-D: the automatic save's `/hold` is not a seal. While it is held the lock is open and
nothing is frozen or stopped; only builds and applies do not start, so the save's capture is of a running base.
`/release` thaws nothing (it only lets queued builds start, and does nothing at all under a seal), so the fork's
seal stood when the save released. Not run.

Built: `/seal { token, by, forSec }` makes its asker a holder. A seal asked while the base is sealed joins (`joined:
true`, the base as that seal left it); asked while another seal is being taken it waits for that seal, not for its
holder. `/unseal { token }` releases that holder only: `stillSealed: true` while others hold, a thaw at the last.
A token that holds nothing is refused in words while others hold; `force: true` lifts them all. A holder with a
token holds for 15 minutes unless it says otherwise (at most 60) or asks again; one whose time runs out is dropped
and said (`/state.sealLapsed`), is told `lapsed: true` if it comes back, and if it was the last the daemon opens the
base. An asker that names no token is one shared holder with no time, as before. `/state.sealHolders` lists them;
lock.json keeps them for a successor.

A hold's renewal by its own holder (the same `by`, or none given) is accepted while a seal is in force (decision
`holds-and-seals-apart`; unit): a save in flight when a fork seals keeps its hold, so nothing is built between the
fork's unseal and the save's release. A new hold, or another asker's, is refused under a seal as before.

### The capture's manifest is its own file; the kind of take is read from the take's own (decision `one-manifest-per-take`; unit only)

The teardown prepare writes `template-whole.capture.<the sandbox's id, letters and digits only>` beside the old
path, by the client's own shell for a manifest told that file. It removes, checks and withdraws only that file and
the old path's; a save's or a fork's own file is left. Until a resume reads the new name
(`captureCheckShell`, the client's), the prepare's shell also leaves the same two files at the old path: one line to
drop then. `savedAs` reads the take's own file (`template-whole.<save|fork|capture>.<token>`, the one written last
if several) and the old path only when there is none, so the client's copy to the old path in a copy can go.

The prepare's copy to the old path is dropped: a resume reads the capture's own file by name (client `d60c96d`).

### A sealing take's manifest and its after-check are the daemon's (decision `take-steps-in-the-daemon`; unit only)

`POST /seal { token, by, take: { kind: "fork" | "named", token, stores? } }` seals (or joins), then writes that
take's manifest into `template-whole.<fork|save>.<token>` by the client's own shell, run by the daemon. The answer
carries `take { ok, file, firstLine, reason?, totalMs, stillMs, wholeMs, stillLookS }` and
`parts { freeze { list, pauseApps, durable, pauseStores }, take { stillMs, wholeMs, totalMs } }`, all ms. A manifest
that could not be written leaves the seal standing and says so in `take`. `POST /take-check { kind, token, stores? }`
runs the client's own after-check for that take and answers `{ ok, said, why?, ms }`, `said` being the shell's
`whole=…` line; the take's file is removed either way. A client that sends no `take` is answered as before.

The one-second look for a still disk is 0.2 s for every sealing take, under a freeze and under a stop alike
(the client's `wholeWriteShell(…, stillS)` with `TAKE_STILL_S`; the daemon's text patch of the shell is gone);
a take with no seal keeps one second. Why that is sound, read
from the client's shells: the mark is touched before the wait and becomes the manifest's `.at`; the after-check
refuses the take if anything vouched is newer than that mark. So every write after the mark is caught by the
after-check however long the wait was, and the wait only decides whether a writer is noticed before the capture
or after it. It must outlast the clock's tick (10 ms at most). Under a freeze the stores have no writer; what the
second waited for there is somebody writing the workspace, the home or rlocal's own tree beside the daemon. Not
measured: what the shorter look and the daemon-run shell save live.

### The third slot: the owed live list under the default freeze, and five fixes it found (2026-12-06 16:32 to 17:30 UTC, slot 1)

Measured on raildev by hand with scratch scripts, one small base (8fc3a4b0, 1 CPU / 2,259 MB) and its forks,
client and daemon from a clean worktree at `6fc7bfb` (`/opt/rlocal/src` in the sandbox hashed equal to
`git archive 6fc7bfb src`, 39 files); no `RLOCAL_SEAL` in any daemon's environment. The figures are in
`test/reports/seal-freeze-live.json`, key `thirdSlot`. This Mac's swap over the slot: 0 pages out.

| Leg | Result | What was measured |
|---|---|---|
| Guard at start, retry, release | pass | table removed and daemon started again: verified at the first look (2.3 s). A failing `nft`: attempts 10 s apart (:19, :29, :39, :49, :59), a killed container held, `/state.notStarted` says why; the failing `nft` removed, the daemon not restarted: attempt 6 verified 9 s later, the container Up 1 s after |
| An apply adding an attached host | pass, one finding | the table held `attached: web` (v6 and v4) after the apply, after a freeze seal and unseal, and after a stop seal and unseal whose ready step 2 asked the guard from the daemon; gone after an apply without it. `/state.guard` was stale (below) |
| A container killed while frozen | pass | stayed Exited(137) under the seal, `notStarted` "the workspace is not open"; unseal 14.2 s (unfreeze 613 ms, start services 13.6 s), the other four untouched, check 12 of 12 |
| The fallback | pass | Redis `SAVE` made to fail: `fellBack` said, stop and remove 9.1 s, unseal 18.3 s, key and row read back |
| Save and fork at once | pass | one freeze, one thaw; `/state.sealHolders` showed the fork's then both for 40 s; the fork's unseal `stillSealed: true` |
| Teardown prepare in a fork (by hand) | pass | 8.7 s: containers 3,259 ms, whole 4,961 ms, the capture's own file written |
| W7, a loop writing row n then file n | pass | fork: 296 rows, none missing, file 296. Base: 0 failed inserts, one 37.4 s gap, on to 661. The fork's Postgres recovered with 11,184 bytes of redo: what committed between the `CHECKPOINT` and the pause is replayed, so "nothing to replay" holds only with no writer |
| Run B: check after a whole-fixture fork on small | 3 of 3 | 23 of 23 at 0, 30 and 68 s after the fork's own `up` ended; the check took 13 to 38 s at load 8 to 14 |
| Run B: the cron job | answered | the scheduler is a workload container and is paused; a mark missed under the seal fires at the thaw (job started 2.5 s after the unseal was asked, before it answered), never while sealed |
| The base's real teardown and resume | pass, one defect | resume exit 0 in 106 s, check 12 of 12, workspace as left; the platform listed "prepare failed" (below) |

**Found, and fixed here (unit; each needs its live proof, owed):**

1. **`/state.guard` reads the kernel's table** (decision `guard-state-reads-the-table`). A client's `rlocal up`
   in the sandbox applies in its own process and installs the guard itself, so the daemon's record of its own
   last install went stale: after the attaching apply `/state` still said "rejected", after the detaching one
   still "except to web". The table was right each time. Now `/state.guard` is the table as read when asked
   (`state`, `detail`, `at` = the time of the read, `read: true`; one read serves a second's askings), with the
   daemon's last own install beside it as `installed`; `verified` stays the daemon's own, which its supervisor's
   gate reads. A read that fails says `readFailed` and leaves the last install as the sentence.
2. **Ready after a thaw is the daemon's own probe** (decision `ready-after-thaw-is-own-probe`). Measured: Docker
   calls a paused container `unhealthy` with a failing streak of 0 and keeps the word until its own next probe
   after the thaw (frozen 120 s: `/wait` answered at 5.7 s with all five `unhealthy`, check 12 of 12 at
   once, Docker's word healthy at 13.9 s; no probe had failed). `healthBack` runs each container's own health
   command, and that is what ready means. While Docker's word is behind, `/state.health` says
   `own probe passed at <time>, Docker's word pending` with the containers; and the check record's change rule
   (`workloadChangedSince`) does not count such a container (unhealthy, failing streak 0, probed since the thaw)
   as changed. One with a failing streak, or not probed since the thaw, still is. The exception ends when
   Docker's word has followed, at any other start or build, and after two minutes.
3. **Not ready until the caller's `up` ends** (decision `not-ready-until-the-callers-up-ends`). Measured in a
   fork: from the ready procedure's end (`start: false`, lock open) `/wait` answered 200 "applied 663" for 54 s
   while 1 container of 12 was up; the copied disk's `applied` equals its generation and `down` was never set.
   Now `ready()` ending with the start skipped sets `down` and waits: `/wait` and `/run` are refused 503 with
   the reason (not held), the daemon starts nothing, edits are open. It ends when the caller's `up` tells
   (`POST /started { ok, reason? }`, sent by `src/cli.ts` at the end of any `up` that is not the daemon's own;
   not ok: `/state.bringUpFailed` and the 503 say why), when every service of the plan is found running with its
   own probe passed (an `up` that never tells), or after one linger, when the daemon starts them itself.
4. **The prepare knows its sandbox** (my defect, `912979b`). The platform runs `/etc/sandbox/pre-teardown`
   with no `RAILWAY_SANDBOX_ID`; the prepare named its manifest from that variable, so at a real teardown it
   looked for `template-whole.capture.unknown`, recorded a sound manifest as "not written" (the platform listed
   "prepare failed"), and its removals aimed at a name nothing has. The fork leg above did not show it: run by
   hand from an exec, the variable is there. Now the daemon writes the id into the file it installs. The tests
   run the prepare with no such variable and show the removals hitting the real names.
5. **The still look is the client's parameter**: `wholeWriteShell(…, stillS)` with `TAKE_STILL_S` for every
   sealing take, freeze and stop alike; the text patch is gone.

**Which wins at a resume, the record or the manifest: the record.** The prepare writes a manifest only after
its container step and its sync ended well, and removes one that a later failure left; so a record that says
a step failed means "do not vouch", whatever file is on the disk, and a record whose four steps ended well
with a closed manifest of this sandbox means "vouch" and nothing is said of a failed step. With fix 4 the two
cannot disagree for a prepare that ran to its end; for one that was cut, the record (written before each step,
"begun and not finished") is the older and safer word. The resume's sentence is the client's
(`src/sandbox.ts`): at this slot it printed both "the teardown step did not finish (failed)" and the vouching
line, from the platform's word and the manifest; that is the client owner's to make one.

**Read, not fixed here (the client's file):** a resume with no slice named takes its slice from
`/work/.rlocal-template.json`, the record a SAVE writes on the disk, not from what last ran. The base had been
saved as the api slice, was then re-applied as the whole fixture, and its resume came up as the api slice.
`upArgs` in the checkout's record is written at each `sandbox up`; nothing on the sandbox's disk is rewritten
at an apply.

**Not measured:** a holder that dies (the lapse) live; a guard retry with an attached host; the once-a-minute
retry pace; a stop seal under the W7 loop; a seal over no cron mark; a platform teardown of a fork; `/seal{take}`
and `/take-check`; the last-check legs; the four fixes above live.

## Run 31-H read: where the base's and the copy's waits go, and the marks to prove it

No live slot: read from the client's timed passes (run 31-H: `sweep`, `again`, `again2`) and from the code.
Each figure says which.

**1. `/seal`: the wait is before the seal is entered, not in it.** The seal's manifest carries the daemon's
own clock (`sealedAt`, written at the end of the step `manifest`), and the forks' evidence kept it. Placed on
the client's clock, with the counted steps before and after it (measured, run 31-H):

| pass | stream open | seal entered (`sealedAt` less the steps before it) | so waited before | seal returned (entered plus all steps) | reply at the client |
|---|---|---|---|---|---|
| sweep | 1.84 s | 7.11 s | 5.27 s | 14.90 s | 15.05 s |
| again | 2.24 s | 7.31 s | 5.07 s | 12.50 s | 12.71 s |
| again2 | 1.70 s | 4.91 s | 3.21 s | 10.60 s | 10.74 s |

The return leg agrees to 0.14 to 0.21 s on all three, so the two clocks agree and the whole unexplained wait
lies between the client's `stream:open` and the daemon entering `seal()`. Read: in the daemon nothing is
awaited there. A request is read, looked up under its id, routed, and `seal()` waits only for another seal
that is being taken (none here) before its step timer starts; after the last step nothing is awaited either
(the reply is kept in a file and written). What is left is the way in: the stream's command in the guest is
`node … src/apply-client.ts --relay`, a process that starts when the stream opens, and the first request waits
for it. The same shows on every fork (measured, run 31-H): the first `/state` on a fork's new stream took
1.76 to 2.17 s where the next took 0.35 to 0.48 s, and when the fork's daemon was not up yet the relay's own
503 came after 2.0 to 2.1 s, which is the stream's exec and the relay's start with no daemon time in it. On
the base the same start costs 3.2 to 5.3 s: one CPU, the workload running, 25 to 48 % of the time waited for
the CPU. Not ruled out by this reading: a synchronous call holding the daemon's loop as the request arrives.

The marks, so the next run says it outright (epoch ms; unit-tested, not run live):

- `parts.request { arrivedAt, readAt, answeredAt, blocks? }`: the daemon's HTTP side, on every reply that
  splits its own time (`steps` or `parts`: a seal, an unseal, a ready). `blocks`: the synchronous calls of
  100 ms or more that ended while the request was here or in the ten seconds before it arrived.
- `parts.seal { enteredAt, sealingWaitMs, stepsMs, returnedAt }`: `seal()` itself.
  `enteredAt + sealingWaitMs + stepsMs` is `returnedAt`.
- `parts.relay { startedAt, relayAt, lineAt, askedMs, wroteAt, n }`: the relay's process began, its code was
  loaded, the request's line arrived, the daemon answered, the reply was written; `n` counts its requests. The
  same object is beside the reply (`relay`, as `session` is) on the first request a relay answers, whatever
  the route, so a fork's first `/state` is split too.

**2. The take's syncs and manifest (3.6 to 3.7 s measured; the split below is read).** The shell is the
client's (`wholeWriteShell`); the daemon only starts it. In order under a freeze: the durable step (which ends
in a `sync` inside the bucket store's container: system-wide), the seal's own `sync` (25, 32, 78 ms measured),
the still look (350 ms measured, of which 200 ms is its sleep: so one walk of every vouched tree and store is
about 0.15 s), then `sync`, a walk for the counts, `docker info`, `docker images` twice, a second walk with
the 200 files written last, each hashed by its own `sha256sum | cut` in a subshell (about 600 processes),
and `sync`. The fork's own disk check runs little but that loop (a `find` and a hash per file) and took 2.5
to 3.4 s (measured, run 31-H), so a process costs about 3 ms there and the loop is most of the 3.6 s. In a
local container, 200 files: the loop 123 ms, one `sha256sum` over the list 4 ms, the lines identical
(measured locally, not in a sandbox).

- Order and duplication only, the client's file: hash the 200 in one process (`xargs -0 sha256sum`, the line
  rewritten to `hash <sum> <path>`); ask Docker for its images once and let that call say whether Docker
  answers; one walk for the counts and the list. The same holds for the after-check and the copy's disk check.
- The syncs are not where the time is (the seal's is 25 to 78 ms with the stores just made durable); dropping
  the seal's own before a take would save that and no more. Not done.
- The manifest of the TREES could be built while the stores are made durable (the apps are paused first, so
  the trees are quiet), but the mark must stay after the stores pause, or the after-check refuses every store
  the durable step wrote. That moves the hashes before the mark: a file changed between the two would be
  caught only if it is one of the 200. It changes what the second witness says; proposed, not built, and
  worth little once the loop is one process.
- The daemon passes on any `<name>_ms=` line the shell prints as `parts.take.split { <name>: ms }`.

**3. `/state` and `/ready` in the copy (3.2 to 5.3 s on the path).** Measured, run 31-H, all twelve forks:
the first `/state` 1.76 to 4.03 s (3.4 to 3.5 s in `sweep`, where the first try was the relay's 503 at 2.0 s),
`/ready` 0.93 to 1.38 s. So the larger part is the first request on a new stream again, not the procedure. Of
`/ready`, a round trip is 0.35 to 0.48 s (a `/state` on the same stream) and the daemon's own blocks in the
forks' `/state` name step 1: `docker ps` 106 to 136 ms and `docker rm` of the carried containers 388 to
535 ms (measured, `again`). The guard's install, the git steps and the manifest are what is left, under about
0.3 s together; the reply's `steps` has each, and the client did not keep them. The wait for "the disk is a
copy" is in the fork's own `rlocal up`, after `/ready`, and found the lock open at once (`up:lock-before`
`open`, 0.5 s after the process began, which is its start).

The base's daemon log was not kept by the harness: the evidence directory holds the forks' files and the
base's facts only.

## The fourth slot: the five fixes, the marks on real streams, a holder that dies (live, at `d0bd0fc`)

Measured on raildev from a clean worktree at `d0bd0fc`: small bases of the api slice, one fork at a time.

**The five fixes of `23a8fa5`, live.**

1. The prepare finds its own capture file. A base that went at its idle timeout (a real platform teardown) is
   listed by the platform as `prepare ok` (before: "prepare failed"). Run by hand in a fork with
   `RAILWAY_SANDBOX_ID` taken out of the environment: exit 0, four steps ok, the record names the fork, the
   manifest is `template-whole.capture.<the fork's id>` with the first line `save <id> capture`, no
   `capture.unknown`, and the six real containers removed. The resume of such a capture is the client owner's
   proof (its resume legs, the same day).
2. `/wait` in a fork, asked once a second from the first exec: 503 "not ready" 19 times over 34 s, each at
   once, then 200 from half a second before the fork's `rlocal up` process was seen gone. Six of seven
   containers were up seven seconds earlier: nothing said ready before the services were.
3. The guard's sentence reads the table: in the fork after the client's in-sandbox up, `guard.read: true`,
   `at` the read's time, `installed.at` the install's, two minutes earlier.
4. After a 45 s freeze Docker called all five containers unhealthy (failing streak 0); `/wait` answered 200 in
   55 ms and `/state.health` said "own probe passed at …, Docker's word pending" with the five names. A check
   then ran and its verified record stood when Docker's word caught up.
5. The fork's take was written with the 0.2 s look (still 484 ms).

**The marks on a fresh stream whose first request is `/seal` with a take** (five runs: three on the base, two
on a fork; seconds from the moment the client sent):

| run | client's `stream:open` | relay's process began | its code loaded | the line arrived | the daemon had it | `seal()` entered | seal returned | reply at the client |
|---|---|---|---|---|---|---|---|---|
| base 1 | 1.09 | 6.20 | 8.38 | 8.45 | 8.46 | 8.46 | 16.80 | 16.92 |
| base 2 | 1.53 | 4.59 | 5.05 | 5.09 | 5.13 | 5.13 | 24.51 | 24.67 |
| base 3 | 2.05 | 8.68 | 9.72 | 9.73 | 9.74 | 9.74 | 15.53 | 15.96 |
| fork 1 | 2.02 | 8.00 | 12.72 | 12.82 | 13.00 | 13.02 | 24.38 | 24.48 |
| fork 2 | 1.51 | 6.65 | 7.17 | 7.20 | 7.21 | 7.21 | 11.33 | 11.45 |

So the inference of the read above is half right. The wait IS before the seal and none of it is the daemon's:
it has the request 10 to 180 ms after the relay has the line and enters the seal within 20 ms;
`sealingWaitMs` is 0 and `enteredAt + stepsMs` is `returnedAt` every time. But the relay's own start is the
smaller part: 0.46 to 4.72 s from the process beginning to its code being loaded (0.16 to 0.26 s when run by
hand in the same guest; `node` there is a mise shim, 37 to 144 ms for `node -e 0`). The larger part, 3.1 to
6.6 s, lies between the client's `stream:open` and the guest starting the command at all, which is the
client's and the platform's side of the stream. The return leg is 0.10 to 0.43 s, so the clocks agree.
`parts.request.blocks` named one call in two of the five seals: the seal's own `sync`, 127 and 196 ms.
(Base 2 was sealed right after an unseal: its freeze took 15.1 s, 10.0 s of it Docker's listing.)

Asked on the same stream while a seal was in flight, three `/state` were answered with lock `sealing` each
time, 0.3 s after the relay was up in the quiet case and 2.4 s in base 2. One stream left idle answered after
2, 5 and 8 more minutes of silence (15 minutes in all, one stream throughout).

**A holder that dies.** A client sealed with a token, a take and `forSec: 20`, and exited. Its `until` was
19:34:31.416; the daemon released it at 19:34:31.422 and, nobody holding, opened: seven seconds later the lock
was open, nothing paused, `/wait` 200, `/state.sealLapsed` naming it. The dead holder's `/unseal` is answered
`ok: false, lapsed: true` with the time; its take's after-check says `whole=the container launchpad-api-1 was
running while a disk with data was taken` and removes the take's file. The take is never vouched.

**The 10 s listing in a seal taken right after an unseal (base 2 above): the listing asked for sizes.** Every
listing of containers used `docker ps --format '{{json .}}'`. The whole row has `Size`, and the engine
measures each container's writable layer whenever the template reaches it (measured locally, Docker 29.8: the
row comes back with `Size: 197kB (virtual 298MB)`; 30 containers list in 0.31 to 0.46 s that way and 0.12 to
0.16 s with the five fields named). A seal waits on no probe and lists once before it pauses anything, so
that one call was the 10 s: a walk of every layer on a one-CPU guest whose stores had just been thawed. That
it is the cause in the sandbox is inferred, not yet measured there. Now every listing (`PS_FORMAT` in
`src/docker.ts`) names `ID`, `Names`, `State`, `Status` and `Labels` and nothing else; the rows read as
before. `parts.freeze.list` already carries the listing's time. The same format is in `mcp/fanout.ts` and
`mcp/remote.ts` (the tools owner's).

## Run 33-B2: a capture called whole whose engine directory was damaged (read; two changes, unit only)

A base had the whole project applied, was destroyed without discard (the platform's word for the prepare: ok),
and its resume vouched for the capture, then failed at ready step 1: the engine could not remove container
`558a…`, `unlinkat …/.tmp-config.v2.json…: structure needs cleaning`. The sandbox is gone; this is read.

- **What the prepare does to Docker** (`src/teardown.ts`, `removeWorkloadContainers`): paused containers are
  killed, every container labelled with the workspace's root but the router is force-removed, then `sync`,
  then the manifest's shell (a still look over the vouched trees and the stores, `sync`, the manifest,
  `sync`). The engine is not stopped or told anything; the router and rlocal's daemon run on. It took the
  removal's exit for the removal, and did not look again.
- **What "whole" vouches**: six trees and, by "nothing was writing", the stores. Not `/var/lib/docker`'s own
  files. A container made, started or still being removed when the disk is taken is outside all of it, and
  `.tmp-config.v2.json…` is the engine's temp for a container's state, written at each change of state (and,
  read from the engine's behaviour here, at each health result: after a freeze Docker called every paused
  container unhealthy, so it had recorded probes while they were paused).
- **Which it was is not known.** A workload container was on the captured disk after a removal that said ok:
  made or started while the removal ran, or its removal not finished on the disk. The kept capture of a rerun
  would say (the container's name and state, the engine's log).

Built: (1) the prepare's removal is believed only when a second listing shows no workload container; the
cron scheduler is removed first and alone (it starts job containers through the engine); what appeared since
the listing is removed once more; if any is still there the step has not ended well, so no manifest is written
and the resume reads a crash image, never "vouched". (2) Ready step 1 that fails with the kernel's word for a
filesystem it will not trust (`structure needs cleaning`, `input/output error`, `read-only file system`) says
so: "this disk's filesystem is damaged … it cannot be made ready. Destroy this sandbox and start again without
this capture", with the engine's words whole and `step.damaged: true`. It still fails: nothing mends a disk.

Proposed, not built: stopping the engine as the prepare's last act before its final sync (after the manifest,
which asks the engine for its images), so that nothing of Docker's can be in flight when the disk is taken;
its cost in the 30 s budget is not measured (the prepare took 8.7 s in the fourth slot). Moving a damaged
container directory aside and restarting the engine in the copy: not proposed, a filesystem the kernel calls
unclean is not one to carry on with. The same exposure under a freeze (a fork, a save): yes in kind, the
engine runs and records the paused containers' probes during the copy; in none of the forks of these slots
did a copy's step 1 fail, and step 1 there removes exactly those directories.

**After run 33-B2: can the filesystem be frozen over the copy (read at first hand in the platform's code, not
run).** The capture of a sandbox's root is two steps (`packages/stacker/gateways/microvm/flush.go`,
`FlushPackstoreVolume`): the guest's init issues FIFREEZE and then FITHAW on the root at once
(`packages/runtime/vm-init/controller/freeze.go`, `FlushBlockstoreFS`: the thaw is deferred to the end of that
same call), and only then the host flushes the dirty blocks and mints the generation the copy is made of. So
the guest writes again before the copy's content is fixed, and a freeze of our own held over the capture makes
the platform's FIFREEZE fail (a second freeze of a frozen filesystem is refused: the same file returns the
ioctl's error, and the capture with it). It cannot be done from inside the guest. For a forked VOLUME the
platform already holds its freeze across the snapshot (`controller/volume_rbs_quiesce.go`; 5 of 5 clean
against 5 of 5 with a journal to replay, `docs/ubersandbox-scope.md`); for the root it does not ("not done:
… the rootfs checkpoint", the same document). The fix that replaces guessing is the platform's: hold the
root's freeze until the generation is minted. A freeze of the root from inside would also stop rlocal's own
daemon at its next write (its lock file, a kept reply), and it is the daemon that must answer `/unseal`.

What the "fsck" of the freeze conditions checked: `git fsck --full` of the workspace's repository, in the
base after the unseal and in each fork (`test/harness/workspace.ts`). No check of a filesystem was ever run.

The true sentence for a fork or a save, until the platform holds its freeze: the stores and the named trees
are vouched; Docker's own state is not, its containers are removed and made again; and a copy whose
filesystem the kernel calls damaged is refused in those words.

Built behind a switch, to be measured live before it is the default: the prepare's fifth step stops Docker's
engine after the manifest and syncs once more (`teardown-stop-engine` beside the record, or
`RLOCAL_TEARDOWN_STOP_ENGINE=1`; by the service manager, else a TERM to its pid; 8 s at most; said as the
step `engine`). Not built: starting the copy's engine without the copied container directories. The engine in
a copy is started by the image at boot, before anything of ours runs, and reads those directories then; to
keep it from them, `/var/lib/docker/containers` would have to be moved aside (one rename, which touches no
file inside) by something that runs before the engine in a boot that knows it is a copy. That is the seed's
and the image's to carry, leaves the old containers' layers behind on the disk, and protects one directory of
a filesystem that may be damaged anywhere.

## The fifth slot: the root has no journal; what writes it under a seal; the engine stop live (2026-12-06 21:20 UTC on, slot 2)

Measured on raildev by hand with scratch scripts, one small base (`482466f1`, then its resume `978f0fbc`; api
slice, db forked) and its forks, client and daemon from a clean worktree at `e33f1dd` (which holds `e4c60fb`),
later `0399346`. Another agent's sandboxes ran on the host throughout: every time here is **host shared** unless
it says otherwise.

### The guest's filesystems (measured)

- **One root for everything of ours.** `/`, `/var/lib/docker`, `/var/lib/docker/volumes`, `/work`, `/opt/rlocal`,
  `/tmp` and `/etc/sandbox` are one ext4 on `vdc` (29 G; `findmnt -T` gives the same mount and `stat` the same
  device number for each). Only a forked volume is its own mount (`/data/db`, ext4 on `vde`). Docker's root is
  `/var/lib/docker`, driver `overlayfs`. Mounted `rw,relatime`. `/dev/shm` and `/run` are tmpfs (about 230 MB each).
- **The root has no journal.** The kernel's words at the boot of the resumed sandbox (`dmesg`):

  ```
  EXT4-fs (vdc): warning: mounting unchecked fs, running e2fsck is recommended
  EXT4-fs (vdc): mounting with "discard" option, but the device does not support discard
  EXT4-fs (vdc): mounted filesystem 00000000-0000-0000-0000-000000000000 r/w without journal. Quota mode: disabled.
  EXT4-fs (vde): mounted filesystem 4f554dec-a18e-42df-9dec-4df5c0c75ad6 r/w with ordered data mode. Quota mode: disabled.
  ```

  The volume has a journal; the root does not. A copy of the root taken while its metadata is being written has
  nothing to replay at its next mount, and nothing checks it ("unchecked fs"). This is what run 33-B2's "structure
  needs cleaning" looks like from the other side. Read on one boot (a resume); the two lines were counted again in
  every fork the loop below made.
- **`fsfreeze` exists and works, and cannot be held over the platform's capture.** `/usr/sbin/fsfreeze`
  (util-linux 2.41.3), uid 0 with every capability. In a fork, `/` frozen for 2 s: a read asked 500 ms in returned
  at once; a write asked then returned at the thaw (2,154 ms); a second freeze asked during it failed
  `Device or resource busy`. That last line is the measured form of what the platform's code says (the section
  above): its own FIFREEZE fails under a freeze of ours.
- No systemd in the guest (`systemctl: not found`; pid 1 is `rlwy-init`). The engine stop's service path never
  applies there: it is always the TERM. `inotifywait`, `fatrace`, `strace` and `blktrace` are not installed.

### What writes the root under a freezing seal (measured: files newer than a mark on tmpfs, and `/proc/<pid>/io`)

One seal of the base, nothing asked for 40 s, then three requests in 10 s. `disk` is `write_bytes`, what reached
the block layer; `wchar` also counts sockets and pipes.

| Window | Files on the root newer than the mark | Processes whose `disk` moved |
|---|---|---|
| open, 20 s | the three running containers' `-json.log` under `/var/lib/docker/containers`, `machine.json`, `probes.json`, the two `state.json` documents, `/tmp` | dockerd 20 KB, five shims 12 to 28 KB each, **the status refresher 2.2 MB** |
| sealed, nothing asked, 40 s | `machine.json`, `probes.json`, `router/full/state.json`, `router/site/_rlocal/state.json` and their directories | **the status refresher 3.7 MB; nothing else** (dockerd, containerd and every shim: 0 bytes) |
| sealed, `/state` twice and `/git`, 10 s | the two `state.json` documents, `workspace/flush` | the refresher 991 KB, the daemon 16 KB |

So under a freezing seal with no traffic the engine wrote nothing in 40 s, and the one writer was rlocal's own
status refresher (`src/state-feed.ts --refresh`): two documents written to a temporary file and renamed into place
every few seconds, which is directory and inode metadata on a filesystem with no journal, through the whole
window in which the platform copies it. The daemon writes when it is asked something (a kept reply, its lock).
**Not quieted and not measured writing here:** the router (not paused; a request held at it is a log line, which
dockerd writes to that container's `-json.log`), the platform's own agent, and the kernel's time stamps (relatime).

### Seal-quiet (`0399346`, `af94e57`, `c368d78`; unit, and measured again below)

- With no switch: **the seal's `sync` is its last write.** The lock file that says "sealed", its kind and its
  holder, and the check record, used to be written after the sync and reached the disk by whatever flushed next;
  a copy's daemon reads exactly those files. They are now written before it (a unit test reads the disk at the
  moment the sync is called).
- With no switch (the coordinator's ruling once it measured 0): **the status refresher writes nothing and asks
  Docker nothing while the lock says sealing or sealed.** The documents stand as they were until the unseal.
- With no switch, where `/dev/shm` exists: the daemon's flush sentinels (one created and removed for every read
  that asks for the tree's state) are in `/dev/shm/rlocal-<slug>/flush`, not on the root.
- With no switch since `a4bb603` (the coordinator's ruling), wherever `/dev/shm` exists: while sealed, the replies
  the daemon would keep, and its lock file when a holder joins, renews or leaves a seal still held, go to
  `/dev/shm/rlocal-<slug>` and to the disk at the unseal. **What a daemon that dies under such a seal loses:
  nothing** (its successor takes the newer lock from there, so every holder and its time is known and the lapse
  rule holds, and it answers a repeated id from the replies there; unit: a successor daemon, a joiner that lapses
  in it). On a machine with no `/dev/shm` everything is written to the disk as it always was; there is no
  memory-only mode. Unit both ways; the default-on form has not been run live (the live runs above had it behind
  the switch file, or off).
- The one switch left (`/work/.rlocal/seal-quiet`, or `RLOCAL_SEAL_QUIET=1`) is the prepare's, below.

**Measured again at `c368d78`, no switch, the same base** (sealed, nothing asked, 40 s; then three requests in
10 s): **no file on the root newer than the mark in either window, and no process with disk bytes in the first**
(the refresher: 0, against 3.7 MB before); in the second the daemon 4 KB and nothing else. Open, for contrast,
unchanged: the refresher 1.4 MB in 20 s. One run with the switch on, taken 90 s after an `up` again, also showed
a second `rlocal-session` starting under the seal and writing its platform session store and `state.json`
(115 KB): that was the `up`'s own tail, it did not recur a minute later, and it is not explained further here.

**Do the refresher's files need the root at all? No: proposed, not built.** `router/site/_rlocal/state.json`,
`router/full/state.json`, `machine.json` and `probes.json` are a feed and the refresher's own caches, rewritten
from Docker and the stack's records on every turn; nothing durable is in them. In a sandbox they could live on
`/dev/shm` always, which takes about 1.4 to 2.2 MB per 20 s of renames off the root while it is open. What it
costs: the two documents are served by the router from a directory bind-mounted into its container, so the
mount's source must move with them (a change to how the router is created, and a re-create of running routers),
and a local stack on a Mac has no tmpfs, so the path must stay a choice. The router's own log line for a held
request (dockerd's `-json.log` on the root) is the other small writer a seal can still see: not measured.
- Behind the same switch, the teardown prepare stops (SIGSTOP) the refresher and the daemon before its sync and
  says so in its record (`quieted`). Like the engine stop, that is only right when the teardown is certain to
  follow. Unit only.
- **Not built: stopping the engine (SIGSTOP dockerd, containerd) over a seal.** It wrote 0 bytes in the sealed
  window measured, and it is needed inside the window: the take's manifest asks it for its images, the thaw is its
  call, and every `docker` call made while it is stopped hangs rather than fails (measured below for an engine
  that is gone). The one engine write a seal can still see is the router's log line; the cheaper cures for that
  are a router whose log is not kept on the root, or pausing the router with the rest. Proposed, not built.

### The engine stop behind its switch, live (measured)

- By hand in a fork, the prepare run as the platform runs it with the switch file on: five steps ok, the engine
  "stopped at a TERM in 2612 ms".
- **With the engine gone, `docker ps` hangs, it does not fail**: the socket file stays, nothing started dockerd
  again in the three minutes watched, and the daemon's own `docker` calls queued behind it. This is why the stop
  must never be the default unless the teardown is certain to follow (noted at the step in `src/teardown.ts`).
- A real teardown of the base with the switch on: the platform listed the capture "prepare ok". Steps: snapshot
  191 ms, containers 4,351, sync 82, whole 2,014, engine 2,648; 9.3 s summed (the record's `finishedAt` is stamped
  before the sync by design and is not the prepare's end).
- The resume from that capture by name: exit 0 in 89 s ("Ready in 28.5s", `/ready` 2,275 ms), the client's
  vouching line printed, dockerd running, seven containers up and healthy, check 12 of 12, an uncommitted marker
  file as it was left. One clean resume shows no harm. It does not show a cure: the damage of run 33-B2 has not
  been reproduced on demand.

### A seal asked right after an unseal, again (measured at `e33f1dd`, which holds `ac37dbb`)

Three rounds on the base: seal, 15 s, unseal waited, and a seal asked at once. The quiet file was written for
the leg, was removed by another agent's script during round one and was put back: **host shared**.

| Round | first seal | of which listing | seal right after the unseal | of which listing |
|---|---|---|---|---|
| 1 | 2,490 ms | 314 | 856 ms | 81 |
| 2 | 1,226 ms | 67 | 785 ms | 71 |
| 3 | 906 ms | 95 | 727 ms | 70 |

The 15.1 s freeze with its 10.0 s listing of the third slot is gone: the listing no longer asks the engine for
sizes (`PS_FORMAT`).

### The harm mark, and the joint last-check leg

- `fsmark.sh` (scratch; given to the client owner for its harness): per copy, the root's
  `/sys/fs/ext4/<dev>/errors_count`, `warning_count`, `first_error_*`, the kernel's `EXT4-fs error|warning` lines
  other than the two that stand at every boot, a `find / -xdev` over every inode, and whether `docker ps -a`
  answers. A clean copy: 0, 0, about 121,000 inodes walked, no words.
- The last-check leg, measured by the tools owner (`test/mcp/lastcheck-live.ts`, 35 of 39, the four its own
  patterns): `verified` after a pass; `lastCheckFailed` with three failures after the db was stopped and a fresh
  check failed, ship refused in those words; `verified` back with a newer `at` and the same generation after the
  start; a plain check after it "not run again", answered from the record in 7.1 s; a fork made while the last
  check was failed carried none of the three fields; a fork made after the pass carried `verifiedInSource` naming
  the base until its own check. `/state` and `/git` agreed at every step and `checkRecordLost` never appeared.
  The base's record lost its `check` field after a fork: that is `forgetCheck`, by design (a seal drops the
  check's answer and keeps what was verified), so the next plain check on the base is a real run. Seen beside
  it: a passing check's result still leads with the router's count of the 503 answered while the db was down.

### The fork loop and the mark; a reproduction that was stopped

- Through the normal fork (`rlocal sandbox fork`, freezing seal), the old refresher writing, five forks one at
  a time: **5 of 5 clean** by the mark (errors_count 0, about 121,380 inodes walked, no words, the two no-journal
  boot lines in each, `docker ps -a` answering).
- A reproduction on purpose, begun for the coordinator and stopped on the owner's word: eight loops in the base
  each writing a 4 KB temporary file, renaming it over a target and creating and unlinking another, no fsync
  (about 6,500 rounds each in ten minutes), and bare platform forks (`sandboxCreate` with the source's id: no
  seal of ours, no rlocal client) one at a time. **7 forks read, 0 harmed**: errors_count 0 before and after the
  directory's removal, no walk errors, no EXT4 error words, removal exit 0. Each copy held the writer's files as
  they were mid-flight (temporary files of 0 bytes beside the eight targets). No control run was made. Host
  shared. Raw output: scratch `loop2/run51`.
- So the damage of run 33-B2 stands at one sighting. What is proven is the condition for it (a root with no
  journal, copied while written, the thaw before the copy is fixed); what is not is its rate.

### The guard's retries: the pace, and an attached host (measured)

- **The pace.** The daemon started with an `nft` that fails: attempts 1 to 7 at 22:26:35.9, :46.0, :56.3,
  :27:06.8, :17.1, :27.2, :37.4 (ten seconds apart for the first minute), then 8, 9 and 10 at 22:28:37.7,
  22:29:38.1 and 22:30:38.2 (once a minute). `/state.guard.nextAt` named each next one.
- **With an attached host.** An apply with `--attach-private-network web`; the daemon started again with the
  failing `nft` and the table removed (read: absent); attempt 2 failed, table still absent; the failing `nft`
  removed at 22:33:06.4, the daemon not started again: attempt 3 at 22:33:07.8 verified "new connections to the
  private network are rejected, except to web", and the table held `attached: web` twice (v6 and v4). The same
  daemon pid throughout. An apply without the attachment then took it out again.

### A stop seal under the W7 loop (measured)

The loop of the third slot (row n committed, then file n written), a `/seal { kind: "stop" }` held by a token,
one fork through the normal path (its seal joined: "the base stays sealed: another take of it is still being
made"), the token's unseal, both read.

- The seal: 9.7 s, of which stop and remove 9.5 s. The unseal: 33.6 s, all of it starting services.
- The fork: 124 rows, none missing, file 124, the harm mark clean. Its Postgres said "database system was
  shut down at 22:35:43" and nothing of recovery: under the stop there is nothing to replay, where the freeze's
  fork replayed 11,184 bytes.
- The base: one gap of 138.7 s at row 125, 532 inserts refused and tried again, then on to 547 with none missing.

### What a passing check says of an earlier failure (`de6a404`; unit for the field's shape, read for the flag)

Found by the tools owner in the last-check leg: a check that failed because the db was down drew a 503 through
the router with its own probe, the router's count keeps it for the generation, and the next check, which passed,
still led with "REQUESTS FAILED on generation 1". True of the generation, not of the workload as last checked.
`seen.errors[]` now carries `lastAt` for each row and `beforeLastPass: true` when that was before this sandbox's
last passing check; the words are the tools' to change (`mcp/workspace.ts`, `mcp/pages.ts`). The flag has no
unit test of its own yet.

### A seal over no cron mark (measured; the whole fixture on the small base)

The crontab's marks are every five minutes. A freezing seal from 22:47:08 to 22:47:53 (45 s; the marks before and
after it 22:45:00 and 22:50:00): the scheduler's container paused, the job's container `created` throughout, and
in the 50 s after the unseal (which ended 73 s before the next mark) the job did not start. Seal 1.9 s, unseal
2.9 s. With the third slot's leg (a mark under the seal fires at the thaw) this is both halves: a thaw fires what
a seal covered, and nothing when it covered nothing.

### Left open at the end of the slot

- **The refresher's files on tmpfs always: ruled to be built, NOT built.** At rest the refresher writes its two
  documents every 10.5 s: 192 KB of disk in 30 s (measured on the base with the whole fixture, nothing going on),
  so about 385 KB a minute on the root while open; in the 20 to 40 s after an `up`, an unseal or an exec it wrote
  1.4 to 3.7 MB, several turns a second, which I did not trace to its cause. Why it is not built: the router
  serves the two documents from one directory bind-mounted into its container, so they need mounts of their own
  whose source is on the tmpfs; a tmpfs is empty at the boot of every copy, and Docker starts the router then,
  before anything of ours runs, with a bind source that is not there. What Docker does with that (create it, or
  refuse to start the router) decides whether every fork and resume comes up with a router: not tested, and not
  something to find out by shipping it. The tools' reader also reads `router/full/state.json` by its path in the
  sandbox (`mcp/remote.ts`). The safe order is a fork leg that boots with the source missing, then the change.
- **A second `rlocal-session` under a seal, unexplained.** Seen once, at 22:17:04 UTC, 92 s after an `up` again
  of the base and 1 s into a seal: a new `rlocal-session up --serve --durable` process (the daemon's own pid
  unchanged), a new directory under `/var/lib/railway/session-store/sdk-…` with eight empty segment files and a
  `meta.json`, `alive.pid`, the project's `state.json` and `workspace/lock.json` rewritten, 115 KB of disk from
  that process. Not seen in the same measurement 90 s later, nor after the two later `up`s. Not looked into.
- The harm mark is in the client owner's hands for its harness; the bare-fork reproduction stands at 7 read and
  0 harmed with no control.

## Dev mode: an edit reaches a dev server (decisions `edits-reach-a-dev-server`, `dev-command-is-found-not-asked`)

All of this was run by the daemon owner in raildev, in one small sandbox (1 vCPU / 2 GB) of the real fixture app
(`web` and `api` with two replicas, `db` a fork) and one medium fork of it (2 vCPU / 4 GB), on 2026-12-07 between
01:02 and 02:40 UTC. Each timed row was taken under the quiet marker; other agents' sandboxes were alive on the
host the whole time (one medium, one medium with a small fork), so every figure is HOST SHARED in that sense. The
detection in these runs is the hand port of the platform's rules plus rlocal's watch form (both services got
rlocal's watch form: `bun --watch run src/index.ts`, `node --watch server.js`); the decision `detection-is-launch`
replaces the port after this table and does not change what these two services run.

### Gate 3 (before any product code): can a watcher be trusted to reload

Twenty api edits with `bun --watch`, the file written into the mounted tree by hand: write to its listening line
333 / 729 / 4187 ms (min / median / max), line to a correct answer 30 / 68 / 196 ms. Two were slow (4.3 s) with
the machine loaded. The restart floor (no watcher, the container restarted on the edit): 1469 / 2012 / 3668 ms.

### The table: write → live through the daemon (`/edit`, then `/wait` answers), ten edits each

"Live" is the time from the tool's write until `/wait` answers; every row was then asked on the service's own port
for the marker the edit put there, and all had it (the reload is not believed on its word).

| what | where | min | median | max | how |
| --- | --- | --- | --- | --- | --- |
| BEFORE: an api edit (image build, redeploy) | small | | 14.6 to 25 s | | build |
| BEFORE: a web edit | small | | 11.8 to 13.5 s | | build |
| BEFORE: ten edits through door B, each verified (round r2612062322) | small | | about 18 s a turn | first api edit 30 to 60 s | build |
| api edit, nothing else running | small | 936 ms | 1222 ms | 4172 ms (the first) | 10 of 10 reload seen |
| web edit, nothing else running | small | 381 ms | 559 ms | 1629 ms (the first) | 10 of 10 reload seen |
| api edit, second sitting | small | 959 ms | 1344 ms | 2139 ms | 10 of 10 reload seen |
| web edit, second sitting | small | 302 ms | 399 ms | 736 ms | 10 of 10 reload seen |
| api edit with a production build in flight | small | 1771 ms | 5890 ms | 20211 ms | 9 reload seen, 1 restarted |
| web edit with a production build in flight | small | 737 ms | 2513 ms | 4937 ms | 9 of 9 reload seen |
| api edit, nothing else running | medium | 379 ms | 704 ms | 3045 ms | 10 of 10 reload seen |
| web edit, nothing else running | medium | 293 ms | 362 ms | 631 ms | 10 of 10 reload seen |
| api edit with a production build in flight | medium | 740 ms | 1409 ms | 2098 ms | 7 of 7 reload seen |
| web edit with a production build in flight | medium | 352 ms | 583 ms | 742 ms | 7 of 7 reload seen |
| a file the server does not load (`NOTES.md`) | small | | 5064 ms | | "not confirmed", nothing restarted |
| a broken save (a syntax error) known | small | | 1332 ms | | `/wait` fails with its lines; `/state modes.api.failed` |
| the fix of it live | small | | 2658 ms | | reload seen |
| a check after edits (17 checks pass) | small | | 91.6 s, of which promotion 81.4 s | | both images built, switched in place |
| the same check asked again | small | | 415 ms | | from the record |
| the first edit after a check or a fork (back to the dev server) | small | | 23.3 s | | an apply: the image is reused, the containers replaced |
| the edit after that | small | | 3541 ms (load 7.4) | | reload seen |
| a lockfile-class change (`package.json`, one dependency added) | small | | 70.7 s | | a real image build |
| a lockfile-class change, nothing added | small | | 53.0 s | | a real image build |
| the same install run in the running container (measured only) | small | | 0.6 s (213 ms by bun's own count) | | not built |
| a fork: the seal's promotion on the base | small | | 26.1 s | | images already built, switched in place **DISTURBED (see below)** |
| the fork ready | medium | | 2 min 7 s after the request | | on the production images |
| the first edit inside the fork | medium | | 29.4 s | | an apply: back to the dev server |
| the second edit inside the fork | medium | | 645 ms | | reload seen |
| a dev command that cannot start (`node --watch nope.js`, set by `/dev`) given up | small | | 382.8 s | | falls back to restarts on edit **DISTURBED (see below)** |
| `/dev` clear: back to the found command | small | | 14.0 s | | dev server **DISTURBED (see below)** |

A sitting disturbed by another full test run on the host (02:06 to 02:12 UTC) was thrown away and run again; it is
kept as `run6-busy-DISTURBED` in the scratch directory and is not in the table.

### DISTURBED rows (marked 2026-12-07)

From 02:21:24Z until 04:02Z a daemon I had started by hand in the base sandbox (with
`RLOCAL_PRODUCTION_BUILD=background` and a 3 s quiet period, for the in-flight rows) was never stopped. It no longer
held the socket and went on watching the workspace: after every edit it built a production image, on the one CPU
every figure was being taken on. By the times of the result files and the process's own start time:

- **Beside it (DISTURBED):** the seal's promotion on the base (26.1 s, 02:33Z), the dev command given up (382.8 s)
  and `/dev` clear (14.0 s) (02:30Z), and everything in "Detection is launch's" below (03:04Z to 03:20Z). The
  382.8 s is the start bound and is not a matter of load; the others are.
- **In the fork, which is another machine with its own daemon (not beside it):** the fork ready, the first and
  second edit inside the fork, and the medium rows.
- **Before it was started (not beside it):** the quiet tables, the unloaded file, the broken save, the check
  (91.6 s, 01:52Z), the first edit after a check (23.3 s), the lockfile-class rows (01:54Z to 01:56Z), and the
  in-flight small rows (02:18Z, taken with the hand-started daemon that this one replaced, by design).
- **Not known for any row:** whether a second daemon from the `sandbox up` itself was alive. The base was synced
  nine times before those rows, and one such sync was later seen to leave two daemons watching (below). Nobody
  looked at the time. Every small-sandbox row is therefore to be measured again with exactly one daemon.

### Measured again with exactly one daemon (2026-12-07 04:40Z to 04:44Z)

One fresh sandbox asked as `medium` (2 CPUs and 4 GB in the guest: what the smallest size now is in CPUs, with
twice its memory), the fixture's `web` and `api` (two replicas), brought up once and then synced once after rlocal's
own code changed (the case that had left two daemons). One daemon before and after, the same process, by `ps` and
by the lock's file. My quiet marker was up for the whole of it; the guest's load was 3 to 6. Every edit through
`/edit`; one sitting, one sample where no count is given.

| what | result | was (small, 1 CPU) |
| --- | --- | --- |
| api edit, write to live, ten | 332 / 522 / 1627 ms (min / median / max), 10 of 10 reload seen | 936 / 1222 / 4172 |
| web edit, ten | 332 / 398 / 1886 ms, 10 of 10 reload seen | 381 / 559 / 1629 |
| a file no server loads | 5089 ms, "not confirmed" | 5064 ms |
| a broken save known; the fix live | 1257 ms; 1065 ms | 1332 ms; 2658 ms |
| a check after edits (17 pass) | 18.4 s, of which promotion 10.8 s: both images were already built by the daemon itself, and were switched in | 91.6 s, promotion 81.4 s |
| the same check asked again | 135 ms, from the record | 415 ms |
| the first edit after a check | 9.9 s (an apply back to the dev server); the next 2.1 s | 23.3 s |
| a dependency added to `web`'s package.json (`confirm`) | 2.7 s, installed in the dev container | 10.3 s; a build was 53 to 71 s |
| the same for `api`, two replicas | 3.6 s | 15.9 s |
| a new migration (`confirm`) | 1.2 s, "pre-deploy run" | 10.8 s before the change |
| a source edit with `confirm`: api; web | 1.2 s; 0.9 s, each reply carrying its own generation's record | |
| those five edits one after the other | every one confirmed in its own reply; no apply | none confirmed, 103 s, an apply: **that was the three daemons**; not reproduced with one |
| `.dockerignore` changed (a build input) | the reply at once with `building: true`; the build 26.5 s | |
| a dev command that cannot start, set by `/dev` | given up in 13.7 s, on "restarts on edit" | 382.8 s before the trial; 27.6 s beside the stray |
| `/dev` clear | 7.2 s | 14.0 s |

Not measured again: the fork rows, the in-flight rows (with two CPUs the production build now runs by itself after
10 s of quiet, so every edit after the first quiet period in this sitting may have had one beside it; that is the
product as it is now, and was not separated), and local Docker.

What it says: the 91.6 s check was the cost of building both production images at the check on one CPU. With two
CPUs they are built in the quiet after the edits, and the check is the switch and the probes. The first edit after
a check is still an apply.

### What the table says

- **An edit is live in about a second on one vCPU and well under a second on two**, against 12 to 25 s. Ten of ten
  reloaded by the watcher's own doing in every quiet sitting; nothing was restarted.
- **A background production build fails its acceptance on one vCPU**: 4.4 times the quiet figure for the api and
  6.3 times for web, and one api edit restarted at 20 s. So on one CPU the image is built when a check, a fork or a
  save asks (`productionQuiet`: this is the default, said in `/state.production.why`). **On two vCPUs it is at the
  limit**: api 2.0 times (1409 against 704 ms), web 1.6 times, nothing restarted, the worst edit 2.1 s. Two CPUs and
  more build by themselves after 10 s of quiet. The 2x rule is met by a hair on two vCPUs with seven edits each: if
  that is too close, the quiet default should move to four CPUs. On the build's CPU weight: the build runs inside
  the Docker daemon's BuildKit, whose steps this process cannot weight (a cgroup parent for BuildKit is a daemon
  setting, not a per-build one), so what protects the dev server is when the build runs, not how.
- **The price of the gate is the first edit after it**: 23 to 29 s once after each check, fork or save, because
  the switch is in place (one set of containers) and the way back is an apply. A turn that checks after every edit
  pays promotion plus this each time. Side by side (the production containers beside the dev ones) would remove
  both; it is not built (the ruling was in place first).
- **A broken save is known as fast as a good one** (1.3 s) and its fix is live in 2.7 s.
- **S6, the two figures**: a lockfile-class change is 53 to 71 s (a real image build) against 0.6 s for the same
  install run in the running container's kept dependency directory. The fixture has almost no dependencies, so the
  second figure is a floor, not a typical install. What the second would cost in fidelity: the dependency directory
  would no longer be what the image build makes (install scripts run with the running container's environment and
  user instead of the build's, removed packages stay unless pruned, a Dockerfile's other steps keyed on the manifest
  do not run), and it lives in an anonymous volume that an apply renews. A check still runs on the built image, so
  correctness would not rest on it. Not built.
- **A fork starts on the production image and an edit inside it goes to a dev server**, as in the base (shown once,
  above). The base is left on its production image by the seal until its next edit.
- **A dev command that cannot come up is given up only at the service's whole start bound** (360 s here), and the
  service is down for that time. `/state modes.<service>.found.candidates[].rejected` then says why, with the port
  and its last lines. Giving up as soon as the command has exited or printed an error (as a broken save is known)
  is not built.

### What is evidence of a reload, and what happens without it

Found live, in this order, each fixed and unit-tested (`test/dev-mode.test.ts`):

1. Any output after the write counted as a reload. The api logs a line per request and something asks it every
   ten seconds; node prints "Restarting" before the new process is up. One web edit was called live before the new
   code answered. Now: the container's own startup line (the first thing it printed when it started, digits made
   one sign) printed again counts at once; any other output that is not a request's line counts once it has been
   quiet for 250 ms; a request's line never counts.
2. The request-line test ran on the line with its digits already replaced, so it never matched (a file the server
   does not load was called "reload seen" on an access log). It runs on the line as written.
3. One api edit of ten had its reload 7.5 s after the write on the loaded small sandbox (the watcher's own delay:
   both replicas printed their listening line together, late). At 5 s the service was mid-restart, so not healthy,
   and the daemon restarted both replicas: 15.9 s. Now a service that is not healthy at the bound and has not
   exited is given as long again; if it answers, nothing is restarted. This is the only late watcher seen, and it
   served new code when it came: no case of a stalled watcher serving old code was seen.
4. No reload seen in 5 s and the service healthy: "synced, reload not confirmed" (`how: "not confirmed"`), in
   `/state.lastLive` and to `/wait`, nothing restarted. Restarted only when the process has exited or is not
   healthy after the second bound. Nothing is demoted on a missed reload.
5. The daemon did not start in the sandbox once (a variable assigned before its declaration in `serve()`, which no
   unit test runs): it showed as "no daemon", and the replacement crash-looped and loaded the machine. Fixed; the
   first two sittings were thrown away.
6. A production build that was superseded while it was still ending left the newer tree unbuilt until the next
   edit. It is asked for again when the superseded one ends.

### What local Docker gets (S8)

The same: dev mode is the render (a read-only bind mount of the source at the image's working directory, the
image's dependency directories kept as volumes, the dev command as the entrypoint) and the daemon's sync branch;
neither is the sandbox's. Not run on local Docker in this stage: read, and covered by the unit tests only.

### The S1 board through door B: before and after (`test/bench/boards.ts`, `test/reports/bench-boards.json`)

The same story both times (bring-up on forks of production, a check, ten edits each verified: api ×5, web ×3, a
new SQL migration ×2, in the order api, web, migration, api, api, web, api, migration, api, web; then a query, a
profile read and a last check), every edit made with the workspace tools (`railway_read` once per file, then
`railway_edit` / `railway_write`), each run a fresh 4 vCPU sandbox on slot 2, three runs a round, the bench's quiet
file held over each whole board. BEFORE is round `r2612062322` (bench `385a5b8`, 2026-12-06 23:22 to 23:58 UTC:
every save built an image). AFTER is round `r2612070305` (tree `bd642c7`, 2026-12-07 03:05 to 03:17 UTC: an edit
reaches a dev server). Detection in the AFTER round: the hand port of the platform's rules plus rlocal's watch
form (`bun --watch run src/index.ts` for the api, `node --watch server.js` for the web, both "found", by rlocal's
rule); it is not yet `launch`.

| measure (seconds; run 1 / run 2 / run 3) | BEFORE | AFTER |
| --- | --- | --- |
| ten edits in a row, each verified | 179.5 / 179.6 / 187.2 | 79.3 / 79.4 / 69.6 |
| the same, a turn | about 18 | 7.9 / 7.9 / 7.0 |
| of the ten: edit made → live on the public address (8 source edits) | 125.2 / 127.7 / 135.3 | 21.6 / 25.1 / 16.8 |
| of the ten: `railway_status` until READY, nothing building | 36.4 / 34.8 / 33.8 | 41.3 / 39.7 / 37.3 |
| of the ten: the verifying request or query | 10.8 / 10.0 / 10.8 | 10.5 / 9.2 / 9.6 |
| of the ten: the read and edit calls themselves | 7.1 / 7.0 / 7.4 | 5.8 / 5.5 / 5.8 |
| the first edit (api), save → verified: the first edit after a check | 47.7 / 29.8 / 60.4 | 13.2 / 19.5 / 11.7 |
| of it: edit made → live on the address | 36.9 / 26.8 / 53.1 | 11.0 / 16.8 / 9.3 |
| a later api edit, save → verified (four a run) | | 4.9 to 7.3 |
| a later web edit, save → verified | 15.6 / 17.7 / 16.6 (the first) | 5.4 to 7.2 (run 1's first: 12.6) |
| a new SQL migration, save → verified (the first of two) | 15.1 / 17.8 / 16.4 | 11.2 / 7.8 / 8.4 |
| ask → running on forks of production and checked | 87.6 / 75.9 / 228.3 | 73.2 / 68.2 / 66.1 |
| the whole story | 283.3 / 273.3 / 431.3 | 184.1 / 178.8 / 169.0 |

Per edit, AFTER (the daemon's own words, read from the status that ended each wait; `facts.editModes` in the
report):

- Edit 1 found the api on its **production image** (the check before it had promoted it) and both services on
  their dev server once READY. Every later edit found its service on the **dev server**. No service was ever in
  "restarts on edit".
- The 21 source edits after the first (api and web, three runs): all 21 **reload seen**. The daemon's own time to
  live: web 340 to 921 ms, api 394 to 989 ms, with two api edits slow (4.6 s in run 1, 2.7 s in run 2; the print
  came 4.5 s and 2.6 s after the write).
- The six migration edits: in five the status that ended the wait still carried the record of the edit before
  (READY, nothing building, one generation old), so the bench does not quote it; the one that carried its own said
  **not confirmed** for the api (a file the server does not load prints nothing; the daemon waits 5 s), with the
  pre-deploy command run for the new file, 8.2 s in all. In all six the query after it found the table.
- The check's promotion as its own step: before the first check (nothing edited yet) 13.6 / 13.5 / 8.7 s, then the
  check itself 11.3 / 11.9 / 12.7 s; before the last check (after ten edits) 18.6 / 18.3 / 19.8 s, then the check
  11.2 / 11.3 / 11.8 s. The first promotion built nothing (both images reused, `built: false`); the last built
  both images (`built: true`). The record has no time per service.
- The first edit after a check is edit 1 above: 9.3 to 16.8 s from the write to the new answer on the address
  (the daemon owner measured 23.3 s on a small sandbox).

What is ours and what is not, in the AFTER ten edits (70 to 79 s):

- **Ours, the product's:** the first edit after a check (9 to 17 s of the 17 to 25 s "made → live"; switch in
  place, side by side is being designed), and the 5 s the daemon waits on a file no server loads (each migration).
  The other seven source edits are live in about 1 s each, most of which is the 150 ms poll and the request.
- **Ours, the tools':** `railway_status` is now the largest share, about 4 s a turn (37 to 41 s of the ten). One
  call costs about 3 s, of which the platform's exec is about 2.3 s (`facts.execFloorMs`, three samples a run);
  an agent that verifies with its own request and skips the status would take about 3 s a turn.
- **The platform's:** the exec floor under every status and every query, and the bring-up's VM and builds.

Read with these: run 2's first three minutes (its bring-up and edit 1, 03:09:35 to 03:12:40 UTC) overlapped three
applies in another agent's small sandbox, started before the quiet file; its edit 1 is the slowest of the three
(19.5 s). No run was marked HOST SLOW or HOST SHARED by the bench; all six were judged late (the 4 vCPU pace was
learnt from these rounds: 21.1 / 21.7 / 23.2 ms BEFORE, 21.0 / 20.8 / 20.8 ms AFTER, against a healthy 22 ms on
1 vCPU). Corrected 2026-12-07: this line first said 24.7 / 24.7 / 23.2 and "21.5 ms each". Those were the first
`up:pace` marks in each sandbox's timing file, and a sandbox started from an automatic template carries the
template's file, so five of the six were the saved sandbox's marks, not that run's (BEFORE run 3 started from
nothing and its 23.2 is its own). The figures here are each run's own first start; the bench now ignores a mark
from before its board began (`67e288a`). No run's verdict changes.
The BEFORE bring-up of run 3 (228 s) was never explained, so the whole-story row is not a fair pair; the ten-edit
rows are. An untimed trial before the AFTER round took 148 s for `railway_up` and 45 s for edit 1 on a first use
of the tree's images; the timed runs' 38 to 41 s bring-ups had them cached. Not understood: after edit 1 the
status carried no live record at all in the three timed runs (it carried a "build" record of 9.1 s in the trial).
The floors the bench prints for edits (the sandbox's events file) do not describe the dev loop and are not quoted.

### Detection is launch's; a failing dev command is given up at once (decision `detection-is-launch`)

The platform's rules are no longer ported: `launch` (v0.3.2, the public program) is run on each service's root and
its `dev` is taken as it is. rlocal adds the watch form of the declared start command and how each command reloads.
The order: set by a request; launch's dev command when it reloads by itself; the watch form; launch's dev command
that does not reload (restarted on an edit); the start command restarted on an edit. Everything found is in
`/state` under `modes[svc].found` and in the `/dev` reply: launch's whole answer, every candidate with its rule and
whose it is, the chosen one, and for each one tried why it was given up.

Run live in one small sandbox (2 vCPU class "small", the fixture app's `web` and `api`); the host was shared with
another agent's board for part of it, so the times are HOST SHARED and are orders of size, not figures to compare.

| what | result |
| --- | --- |
| launch in the sandbox | fetched on first use into the daemon's cache (`launch-v0.3.2/linux-x64`); not in the image |
| `web`, as the fixture is | launch: node, npm, start `npm run start`, no `dev`; chosen: rlocal's watch form `node --watch server.js` |
| `web` after a `dev` script was added to its package.json | chosen: `launch's dev command (launch): npm run dev`; the watch form stays listed as the second candidate |
| edits to `web` under launch's command | 8469 ms (the machine loaded), 1735 ms, 647 ms; each "reload seen" |
| `/dev` with `bun --watch run src/nope.ts` (exits 1) | given up and running on "restarts on edit" in 25.5 s; `rejected` carries exit code 1 and `error: Module not found "src/nope.ts"` |
| `/dev` with `node --watch nope.js` (stays up, prints an error) | 27.6 s; "printed an error and does not answer" |
| `/dev` with `sleep 600` (never answers, never exits) | 48.8 s; "did not answer in 30 s" |
| the same three before this change | the first at 382.8 s (the service's start bound) |
| `/dev` cleared | back on the watch form in 23.6 s |

What it costs and what did not work:

1. Each of those times is an apply (the service's containers are made again with the new command) and then, when
   the command is given up, a second one for the fall-back: about 12 s each on this machine. The verdict itself is
   2 s after the error is printed, or the exit.
2. The first live run of the trial answered `ok: false` after 76 s though the fall-back had come up: the exits of
   the containers the trial removed were counted against the fall-back's own start ("keeps crashing"). The events
   of removed containers are now dropped before the fall-back starts. Found live only; no unit test reaches it.
3. Outside a sandbox launch is used only when it is already there (`RLOCAL_LAUNCH`, or the cache): nothing is
   fetched onto a developer's machine by a daemon. Without it: the watch form, else restart on edit, and `chosen`
   says once that launch was not there.
4. How a command reloads is rlocal's guess from its words (`--watch`, `next dev`, a script called `dev`): launch
   does not say. A wrong guess is said as "synced, reload not confirmed", never as live.

### What the S1 board found, and an edit that confirms itself

- A change of only migration-like paths waited the 5 s reload bound out and was said "not confirmed" (measured by
  me before the change: 10.8 s for one new migration, of which the pre-deploy command about 5 s). It is now the
  pre-deploy command and nothing more: `how: "pre-deploy run"`.
- "READY with the record of the edit before" and "no record after the first edit" were read, not reproduced in the
  daemon: during a sync `/state` says generation N pending on N-1 with the older record, and all three move
  together when the sync ends (run by me). The status tool reads the record before it waits.
- `/edit` asked with `confirm: true` answers when its own generation is live with no build, with that generation's
  record (`lastLive`), or with `buildFailed` when a dev server broke on it; at once with `building: true` when a
  build is what makes it live. Bounded at 30 s (`timedOut`). Run live below.

### A dependency installed in the dev container, live (S6), and what disturbed the sitting

One small sandbox (1 CPU as the guest counts it), the fixture's `web` (npm, one replica) and `api` (bun, two
replicas); each edit through `/edit` with `confirm: true`, the time is the reply's. HOST SHARED: the Mac's load was
11 to 58 through the sitting. One sample each.

| edit | reply | time |
| --- | --- | --- |
| `web`: a dependency added to package.json | `lastLive` of its own generation, `how: "installed"` | 10.3 s |
| `api`: a dependency added to package.json | the same, both replicas | 15.9 s |
| the same edit before this change (stage 3) | a real image build | 53 to 71 s |

It is not "live in about a second": the install itself was about 3 s a replica for bun, run one replica after the
other, then the restart and the health check. What did not work, all found in this sitting:

1. Four edits 30 s apart, the first of them `api`'s package.json, begun right after `web`'s install: none was
   confirmed in its 30 s, and the last was made live 103 s after the first by a whole apply (27 s) instead of a
   sync. Why the install was given up there is not known: the reason was not kept. It is now kept
   (`lastLive.why`, and the record says `build`, not `sync`). Not reproduced alone (the 15.9 s row).
2. A path already made live was synced again with the next edit when the tree had moved on meanwhile: an install
   ran twice. Fixed (only the paths changed since the applied generation stay pending), with a unit test.
3. Three daemons were alive in this sandbox for the first run of this table, each watching the workspace: one I had
   started by hand an hour and a half earlier with `RLOCAL_PRODUCTION_BUILD=background` and never stopped (it built
   a production image after every edit since, beside every figure of the launch table above, on one CPU), and two
   from one `sandbox up` (one detached, started 3 s after the session; one the session's own child, 15 s later).
   The two older ones did not leave when the record named another. With three, the two installs took 531 s and
   581 s. I stopped the two extra by pid. Why two start from one up, and why a daemon that no longer holds the
   record stays, is not found; both are in the daemon's start (src/cli.ts `serve`), and nothing here fixes them.
4. npm's form is `--no-package-lock`, which resolves every dependency anew when there is a lockfile; the fixture's
   `web` has none, so that cost was not measured. pnpm's and yarn's forms have not been run at all.

### The S1 board again: the edit confirms itself (round `r2612070454`)

The same story, the same size (4 vCPU; "small" is 2 vCPU / 2 GB since `two-vcpu` and is not what the board runs
on), three runs on slot 3, tree `c7921d7`, 2026-12-07 04:54 to 05:12 UTC, the bench's quiet file over each whole
board. What changed since `r2612070305`: `railway_edit` / `railway_write` wait for their own generation and say how
it went live, so the story's turn reads the edit's result and asks for a status only when the edit says a build
started; detection is by `launch` (the record under `found.launch`), and both services still run rlocal's watch
form (`bun --watch run src/index.ts`, `node --watch server.js`); a new migration no longer waits 5 s (its
pre-deploy is run and said: "pre-deploy run"). The story also gained one `railway_search` and one `railway_list`
before the first edit (in the story, in no edit's measure).

| measure (seconds; run 1 / run 2 / run 3) | `r2612070305` | `r2612070454` |
| --- | --- | --- |
| ten edits in a row, each verified | 79.3 / 79.4 / 69.6 | 37.3 / 36.7 / 41.9 |
| the first edit (api, the first after a check), save → verified | 13.2 / 19.5 / 11.7 | 15.7 / 14.2 / 18.1 |
| the other nine edits together | 66.1 / 59.9 / 57.9 | 21.5 / 22.5 / 23.8 |
| a later api edit, save → verified | 4.9 to 7.3 | 1.3 to 2.5 |
| a later web edit, save → verified | 5.4 to 7.2 | 2.7 to 3.6 |
| a new SQL migration, save → verified | 7.8 to 11.2 | 2.3 to 4.4 |
| of the ten: `railway_status` calls, and their seconds | 10 a run; 41.3 / 39.7 / 37.3 | 1 a run (edit 1); 0.6 / 0.6 / 0.2 after the address had it |
| of the ten: the read and edit calls (the edit call now holds the wait) | 5.8 / 5.5 / 5.8 | 12.0 / 11.9 / 13.1 |
| of the ten: edit made → live on the address | 21.6 / 25.1 / 16.8 | 16.0 / 15.0 / 19.6 (edit 1 is 13.3 / 11.7 / 16.1 of it) |
| of the ten: the verifying request or query | 10.5 / 9.2 / 9.6 | 8.6 / 9.2 / 9.0 |
| ask → running on forks of production and checked | 73.2 / 68.2 / 66.1 | 80.5 / 67.5 / 68.3 |
| the whole story | 184.1 / 178.8 / 169.0 | 154.7 / 139.0 / 143.5 |

Per edit, all three runs alike: edit 1 found the api on its production image and its result said "building" (the
one status call of the run follows it; the daemon's record: a build of 13.6 / 12.0 / 16.0 s); the other 27 edits
said "live" in their own result and no status was asked: 21 source edits "reload seen" (web 321 to 580 ms, api 251
to 1335 ms by the daemon's clock), 6 migrations "pre-deploy run" (1.2 to 2.7 s). The promotion before the first
check: 22.8 / 14.0 / 14.1 s, nothing built; before the last check: 7.9 / 6.8 / 20.0 s, where runs 1 and 2 built
nothing at that moment (the production images of the last generation were there already) and their check then took
26.5 / 25.5 s, and run 3 built both and its check took 11.0 s. `pgrep -af rlocal-daemon` in the sandbox after the
bring-up and before the teardown: one line each time, the same pid, in all three runs. The two search and list
steps: 0.38 to 0.41 s each. The work of the changes refresh, in the sandbox after the ten edits: 24 to 51 ms, 79 ms
once (4 vCPU; it runs in a process of its own).

What is left in a turn that is not the first after a check (about 2.4 s): the edit call with its wait (about 0.8 s
for a source edit, 2 s for a migration), the verifying request (0.7 s for the api, 1.2 s for the web page, 0.7 to
1.3 s for the query) and up to 0.9 s more before a web edit shows on the public address after the daemon has said
"reload seen" (an api edit shows at once). The first edit after a check is now 39 to 43% of the ten: ours, the
switch back from the production image.

Paces at each sandbox's own first start: 21.2 / 20.9 / 21.4 ms (4 vCPU). No run marked; all judged late.

### Where a call's time goes through door B, per call (`BENCH_CALLS`, rounds `r2612070518` and `r2612070555`)

The nine later edits are about 2.4 s a turn while the daemon's own clock says a reload is 0.25 to 1.3 s. This is
where the rest goes. One 4 vCPU sandbox a sitting (`BENCH_SIZE=large`), three rounds of ten turns; a turn is one
`railway_edit` of the api's health line (the call holds the wait), one new-connection `curl` of the api's public
`/health`, one `railway_run` in the database (`select count(*)` through `psql`) and one `railway_read`. Each tool
call sends exactly one request up the held exec stream; `src/connection.ts` times that request (`stream:reply`),
the edit's result carries the daemon's own time (`lastLive.ms`), and what is left of the call is the MCP server.
Medians of 30 calls, ms; "before" is tree `6435482` (05:18Z, pace 21.6 ms), "after" is `7180883` with
`siteForChannel` (05:55Z, pace 35 ms: the host was busier, and it shows nowhere below).

| call | whole, before | whole, after | MCP server | request and reply on the held stream | the daemon's handling |
| --- | --- | --- | --- | --- | --- |
| `railway_edit`, holding the wait | 775 (428 to 1589) | 694 (348 to 1298) | 57 → 1 | 325 → 326 (319 to 348) | 396 → 354 (228 to 1144); the reload is printed 308 → 326 after the write |
| `railway_read` | 375 (368 to 596) | 318 (314 to 333) | 57 → 1 | 317 → 318, the daemon's part too small to see | in the 318 |
| `railway_run` (a query) | 680 (616 to 1124) | 582 (509 to 830) | 150 → 40 | 530 → 535, the `/run` round trip whole | in the 535: about 210 over a read's round trip |
| `curl`, a new connection, api `/health` | 641 | 647 | none | TLS done at 313 → 316, first byte 324 → 324 after it | under 2 (below) |

Per round, before: edit 1064 / 683 / 784, read 378 / 376 / 375, run 695 / 680 / 679, curl 649 / 645 / 637. After:
edit 706 / 696 / 678, read 321 / 318 / 317, run 627 / 618 / 567, curl 654 / 647 / 647. In both sittings 29 of 30
edits said "live, reload seen" in their own result; the first of each sitting found the api on its production
image, said "building", and the public address did not answer the request that followed (8.7 s before; none in
20 s after, where curl gave up). The bench marks that turn failed; it is the switch back from the production image
that the S1 board already counts, not a new finding.

**The MCP server's share was the Railway file, evaluated on every call.** A local CPU profile put about 54 ms of
each call in `channelFor → siteFor → evaluate` (a child process that evaluates the Railway file), twice in a
`railway_run`. `mcp/remote.ts` `siteForChannel` now keeps the evaluated site per checkout, file, environment and
instance, and evaluates again only when the file's mtime or size changes (branch `mcp-site-cache`, `9c7d34d`).
Live: 57 → 1 ms for an edit or a read, 150 → 40 ms for a run (what is left is the run's local note, two `git`
calls). A turn of edit, run and read is 222 ms shorter by the medians.

**The rest is the path, and the path is distance.** About 320 ms sits in every exchange, whatever it carries:

| read | figure |
| --- | --- |
| where the raildev names resolve (the exec endpoint, Backboard, a sandbox's public host) | loopback: a local agent carries them into raildev, so a connect or a ping to the name measures nothing (0.1 to 0.2 ms) |
| round trip to raildev's gateway on the private network | about 30 ms (TCP connect median 32, ping average 30) |
| round trip to the host behind raildev's TCP proxy backends | 158 to 166 ms, average 162 (20 pings) |
| one curl, the same URL twice: the first transfer, a new connection | TLS done at 321, first byte at 643 |
| the second transfer, on the same connection (no new connection made) | first byte at 322 (315 to 352) |
| the same GET inside the sandbox, to its own router on 127.0.0.1 | 1.9 (the router answered 404 to the Host given: the round trip to the router, not the service's answer) |
| a `/read` up the held exec stream, daemon's part negligible | 318 |

Every exchange from this machine is about 320 ms: the handshake, a request on a connection already open, a request
up the exec stream already held. That is two round trips of about 160 ms, the figure to the far host, and inside
the sandbox the same GET is 2 ms. Nothing of ours holds it: not the daemon's relay (the stream's 318 for a read is
the same as curl's 322 on a kept connection, which touches neither the daemon nor the MCP), not the MCP's stream
(1 ms now). Not shown: that both the sandbox's traffic and the exec stream cross that host, and why an exchange on
an open connection costs two round trips rather than one. Both are the platform's path on raildev and outside what
rlocal can change, so the measuring stops here. What it means for the comparison with a laptop: a save plus a curl
there is under a second with no network in it; here a turn of edit, request and query carries at least five such
exchanges (one for the edit, two for a new-connection request, one for the query, one for a read), about 1.6 s of
its 2.4 s, on raildev from this machine. A sandbox nearer its user would be faster by that much with no change of
ours.

What is still ours in a later turn: the daemon's wait for the reload (354 ms median, 228 at best, the watcher's own
print about 310 to 330 ms after the write), a query's 210 ms in the daemon (`docker exec` and `psql`), and the 40 ms
of the run's local note.

### On the smallest sandbox (2 vCPU, 2.2 GB): where an edit's time goes, and the build beside it (2026-12-07 05:21Z to 05:26Z)

One sandbox, `--size small` (`nproc` 2, MemTotal 2259 MB, swap 511 MB), web + api (two replicas), db forked. One
daemon, counted with `ps`. The quiet marker was this run's own; the host's load average was 12 to 26 all the same
(other agents' sandboxes were running), so read these as HOST LOADED. Rows: `run17-small.jsonl`, `run17-dep.jsonl`.

**Where an edit's time goes** (ten edits each, the first two api edits set aside, see below; ms):

| part | api (bun --watch), median, range | web (node --watch), median, range |
|---|---|---|
| `/edit` answered (hash check, write, count the change) | 20, 11 to 32 | 21, 10 to 37 |
| write until the dev server's own line is printed | 421, 300 to 665 | 335, 237 to 404 |
| printed until healthy (the sync's end) | 40, 9 to 57 | about 0 for seven, then 63, 315 and 462 |
| the sync's end until `/wait` answers | 36, 17 to 52 | 33, 16 to 56 |
| write to live, whole | 498, 356 to 761 | 380, 337 to 753 |

Nine tenths of an edit is the dev server restarting its own process and printing; the daemon adds 50 to 100 ms
around it (the write, the health request, the answer). The same watcher on a laptop takes 0.3 to 0.5 s, so the
median here is the watcher's own time on two shared CPUs, not something the daemon spends. The long ones are of
two kinds: the watcher printing late (api, 665 ms), and web printing in time and answering its health request
late (753 ms: printed at 252).

**The first edit after a dev container is started is not reloaded by bun's watcher** (three of three: after the
bring-up, after an install's restart, after the restart for an unwatched file). It printed nothing in the 1.5 s
now waited for a runtime's own watch form, and the service was restarted: 6.7 s after the bring-up (1.5 s wait,
restart, healthy), 4.4 s and 3.6 s after a restart. The second edit after the bring-up took 2.3 s and was said
"not confirmed" with its marker served. Why the first change is missed is not found.

**A file no server loads** (`apps/api/NOTES-300.md`): 5.1 s, and both api replicas were restarted ("restarted: the
file is not one the watcher follows"). Before the 1.5 s rule it was 5.1 s of waiting and no restart. Markdown is
deliberately not in `neverLoaded`, so a note beside the source now costs a restart of the service.

**The background production build fits in 2 GB.** After edits had been quiet for 10 s the daemon built by itself:
a source-only generation in 18 s, available memory 1313 MB to 1209 MB at its lowest; after a dependency was added
to both services (installs in the dev containers: web 5.3 s, api 4.2 s and 5.3 s), the build of the new manifests
took available memory to 1060 MB at its lowest. No out-of-memory kill in the kernel's log, swap free unchanged
(304 to 322 MB of 511), every container healthy throughout. The bring-up's own builds, the heaviest moment, left
1170 MB available at the lowest sample taken (sampling began after the builds had started).

**It does not fit in the two CPUs without being felt.** Ten api edits made while that build ran (guest load 5.2 to
5.6): 3671, 1312, 2674, 1646, 2041, 697 and 1267 ms while it was building, three of those seven said "not
confirmed" (the watcher printed nothing in 1.5 s; the marker was served each time), then 468, 508 and 384 ms once
the edits had superseded the build (`superseded: 1`). The build yields to an edit only by being abandoned at the
next settle, not at the edit.

**What `/state` says while a sync is in flight** (`modes[service].doing = { what, since }`), polled live every
150 ms: "installing dependencies in the dev container" for 5.1 s, "running the pre-deploy command" for 2.0 s,
"waiting for the dev server to reload" for 1.4 s, "restarting on the edit" for 2.9 s, absent otherwise.

### The same sandbox size after three changes (2026-12-07 05:42Z to 05:50Z; HOST LOADED, load 12 to 15)

Rows: `run19.jsonl`. One small sandbox, one daemon by `ps`, this run's own quiet marker.

1. **A build beside stops at the edit.** What kept it running was in `src/build.ts`: a build that was stopped ends
   with the frontend's name in its last lines, which is what the "frontend could not be had by its digest" retry
   looks for, and that retry (by tag) was started with nothing to stop it. It ran to its end beside the edits that
   had superseded it. Now a stopped build is not built once more, every docker run of a build can be stopped, and
   `production.building` is absent from the moment the edit is counted. Measured as before (a dependency added to
   both services, 12 s, then ten api edits): one build had started (`builds: 1`), the first edit stopped it
   (`superseded: 1`) and it was not started again until the edits ended. The edits: 1458 (the first after the
   install's restart), then 640, 484, 799, 530, 839, 509, 361, 688, 461 ms, all "reload seen". Before: 3671, 1312,
   2674, 1646, 2041, 697, 1267 with three "not confirmed".
2. **A note is "not loaded".** `apps/api/NOTES-600.md`: 254 ms, `how: "not loaded"`, nothing restarted (5.1 s and
   both replicas restarted before). For `.md`, `.markdown`, `.rst`, `.adoc` that no source file of the service
   names (git's own search of the service's directory, prose aside); where that cannot be told, as before.
3. **The first reload after a dev container starts is slow, not missed.** Ruled out with the service's own image in
   a scratch directory and no daemon: bun's watcher reloads on the first change, written in place or by rename,
   4 s or 20 s after its start (133 ms; 507 ms), and node's does (343 ms). Through the daemon, with the container's
   own timestamps: the first api reload was printed 2.2 s after the write and the next ones 0.4 s after; web's
   first 718 ms, then 340 to 420. So the 1.5 s rule restarted a server that was about to answer. Now a service
   whose reload has not been seen since its containers started gets the long wait (5 s): the first edit after a
   bring-up 1523 ms, "reload seen" (6.7 s and a restart before). Why the first reload is slow is not found
   (a trivial program does not show it; the api's does).

Still there: reloads of 1.0 to 1.5 s among the ordinary ones with nothing building (601 to 610: 1523, 474, 1249,
520, 1557, 521, 1048, 538, 494, 756), on a host at load 12 to 15.

### Where a reload's time goes, measured inside the containers (2026-12-07 06:31Z to 06:37Z; HOST SHARED after 06:34:31Z)

Rows: `run22-timing.jsonl`, `run22-timing2.jsonl`. One small sandbox (2 vCPU, 2.2 GB), one daemon by `ps`, api
with two replicas; 48 edits of an api source file, each replica's own log timestamps beside the daemon's clock
and the guest's `/proc/stat` over the same interval.

- **The daemon's figure is the reload's.** What the daemon answers and what the replicas stamp on their own
  reload lines differ by 10 to 30 ms. Nothing is added by watching.
- **The replicas reload together**, not one after the other: their lines are within tens of milliseconds.
- **A reload is CPU-bound.** Over a reload the guest is 93 to 98 % busy, 30 to 55 % of it system time. 21 of 24
  ordinary reloads took 406 to 698 ms.
- **The long tail is the host's.** The reloads above a second had 30 to 45 % steal in the guest over the same
  interval: the two vCPUs were not given the time. Nothing in rlocal shortens that.
- **The first reload after a container starts: 1.48 s and 1.66 s, measured and not ours.** 64 % of the guest's
  time over it is system time, inside bun's first restart of the process. A trivial program does not show it
  and the api's does. Which system calls it is was not looked for; the daemon's part is the long wait a service
  gets until its first reload has been seen (above), so that it is waited for and not restarted.
- **"not confirmed" where both replicas had reloaded: 3 of 48** (their lines 1.8, 2.6 and 4.4 s after the write).
  At the 1.5 s bound the service was not healthy (its process was restarting), a moment later it was, and the
  line had not been printed yet; the answer was given then. Now (branch `not-running-and-late-reload`) the line
  is watched for until 5 s after the write before "not confirmed" is said, and "reload seen" is answered with the
  reload's own time. The cost is on those edits only. Unit-tested; not yet met live, being a tail of a loaded host.

What the 1.5 s bound does, so that it is not misread: for a command that watches by itself (`bun --watch`,
`node --watch`), a source file, and a service that is **healthy** with nothing printed at 1.5 s, the containers
are **restarted** (the file is taken as one the watcher does not follow); "not confirmed" is said at the bound
only for files no service loads (a test, a README). The late watch above is the other case: not healthy at the
bound.

### A command in a service whose container has stopped, live (2026-12-07, same sandbox)

Refused in 70 to 230 ms with why. Two faults found and corrected on `not-running-and-late-reload`: only the
first replica was looked at, and the sentence promised that fixing the edit would start the container, which
it did not where another replica kept the service healthy (api-1, stopped by hand, stayed stopped: the reload
was seen in api-2 and nothing was restarted).

Run live on the corrected code (07:09Z to 07:11Z, api with two replicas, HOST SHARED: this run's own suite was
running):

| | answer | ms |
| --- | --- | --- |
| both running, `hostname` in api | api-1's | 635 |
| api-1 stopped | **api-2's**, exit 0 | 706 |
| both stopped | refused, both named with their state and exit code, no `buildFailed` | 99; 227 |
| both stopped, a command in db | runs | 430; 293 |
| both stopped, a command in the workspace | runs | 70 |
| both stopped, then an edit to an api source file | "restarted" (not healthy at the bound), both running | 8557 |
| both stopped, then an edit that is built (the definition) | new containers; a command in api waited for them | 8564 |

So what starts a service none of whose containers runs is its own next edit (restarted, because its dev server
does not answer) or the next apply, and the sentence says that. The first wording written on this branch ("not
started by an edit its dev server reloads") was false for this case and was corrected after this run. A single
stopped replica beside a running one is not this case: commands run in the other, and it stays stopped until
an apply. `rlocal up` itself was not run here; the built edit is the same apply.

### A check beside the dev servers, live (2026-12-07; two sittings of `test/harness/beside-live.ts`)

Run on raildev, smallest sandbox (2 vCPU, 2.2 GB), launchpad's api with db, cache and media, from branch `beside`
(`c7af6a3` at 06:08Z to 06:20Z, then `c31c87c` at 07:07Z to 07:17Z; decision checks-run-beside-the-dev-servers). Times
are wall times on the machine that ran the harness: `reply` is the daemon's `/edit` with `wait`, `public` is to the first
new answer through the sandbox's public domain (150 ms polls). The second sitting's superseded step fell inside a
Backboard restart (07:12:47Z to 07:13:15Z) and is DISTURBED.

| step | first sitting | second sitting |
|---|---|---|
| first edit after a check (three each): how | reload seen, 3 of 3 | reload seen, 3 of 3 |
| the same: reply | 1.44, 1.00, 1.24 s | 1.06, 1.94, 0.79 s |
| the same: public | 1.47, 1.02, 1.25 s | 1.08, 1.96, 0.84 s |
| dev containers across checks and edits | same ids | same ids |
| check with the image to build (of which the promotion) | 23.0 s (16.9 s) | 22.7 s (16.6 s) |
| check after an edit (of which the promotion) | 18.5, 19.1, 20.5 s (12.5, 11.5, 12.8 s) | 23.6, 21.2, 19.8 s (16.3, 12.0, 13.0 s) |
| the same check asked again | 0.69 s, from the record | 0.58, 1.15, 0.55 s, from the record |
| a check an edit overtakes | not shown (the build ended first) | "superseded by an edit ... Ask again" 4.4 s after the edit; DISTURBED |
| the seal for a fork (of which the set taken down) | 5.5 s (2.9 s), nothing promoted or built | 6.3 s (1.8 s), nothing promoted or built |
| fork ready, in dev mode | 58.6 s | 55.8 s |
| first edit in the fork, and the next | not measured (the harness's own fault) | reload seen 4.66 s, then 0.98 s |
| check in the fork | 21.5 s, image not rebuilt, pre-deploy held from the copied record | 38.6 s after two edits, image built |
| lowest MemAvailable with the set up | not sampled | 1,069 MB of 2,259 MB (268 one-second samples); nothing OOM-killed by Docker's word |

Before this, on 1 vCPU with a check switching modes in place: first edit after a check 23.3 s, first edit in a fork
29.4 s, check after edits 91.6 s (81.4 s building), repeated check 0.4 s. The sizes differ (1 vCPU then, 2 now), so the
check times are not a like-for-like comparison; the first edit after a check is, in kind: it was a build and is a reload.

Not exercised: the prune of old image tags against a set that is up (a manifest edit is an install in the dev
container, 4.9 s, not a build), a service that only consumes, a job on a schedule, the whole app.

**Open: the first edit after a bring-up.** Asked 21 s after READY in the first sitting (a bring-up that built from
nothing, with the automatic template's save to follow): the `/edit` reply came in 0.42 s with `ok`, no `lastLive`,
and `rebuilds: ["api"]`; the first new public answer came 32.5 s after the request; the dev containers were the same
before and after. Captured: the reply's fields named here, `/state`'s lock ("open" for the 21 s before the edit),
`/saved` answering ok, the container ids. Not captured: the reply's other fields, `/state` during the 32 s (whether
a hold, a build beside or the save was in hand), the api container's own log, the client's lines about the template.
So whether the edit waited behind the save's capture, behind a build, or was live sooner and unseen is not known.
In the second sitting (started from that template, no save after it) the first edit, asked 45 s after READY, was
answered in 8.56 s as "synced, reload not confirmed: its dev server printed nothing in 5 s after the write and is
healthy", with the change live; by the daemon owner's reading that is main's late reload watch, changed since
(not-running-and-late-reload), and not this branch's. The edits asked 100 s after READY were reloads in 1.06 s and
0.78 s. The harness now records, for an edit answered with no word of how it went live, the reply's other fields,
`/state` at that moment and the daemon's `/wait` for its generation.

### On a fork, on main f97604d: an edit during a production build, and the install forms (2026-12-07 07:31Z to 07:47Z; HOST SHARED)

One fork of the small sandbox (2 vCPU, 2.2 GB), one daemon by `ps` in it. Other runs' quiet markers were up for
parts of this sitting, so no figure here is a timing to quote; what happened is what is recorded. Rows:
`run24-*.txt` beside the earlier ones.

- **First edits after the api containers started** (stamped by each replica): 896, 928, 643, 874 ms, all "reload
  seen"; the replicas' own lines 798/820, 887/885, 459/602, 801/800 ms after the write and the daemon's figure
  824, 887, 606, 799. The 8.6 s "not confirmed" another sitting saw on a first edit was not met.
- **An edit while a production build is in hand.** Ten seconds after an edit the build began (`building: 71`);
  3 s into it an api edit: 1009 ms, "reload seen", and `/state` at once said `superseded: 1` with no `building`.
  Three more edits 1040, 632, 1118 ms. The build of the last generation was done 18 s after the last edit
  (10 s of quiet and about 7 s of build); 1009 MB of memory available at the end.
- **yarn (classic 1.22): the install form works.** With yarn detected (an apply after the lockfile arrived), a
  dependency added to `package.json`: `yarn install --no-lockfile --non-interactive` in the dev container,
  "installed" in 4.2 s, the module there, `yarn.lock` untouched. Yarn berry was not tried.
- **pnpm (9.15): the install form does NOT work in the dev container.** `pnpm install --no-lockfile` ends with
  `EROFS: read-only file system` on a temporary file it opens in the project directory, which is the read-only
  source mount. The daemon then builds the image instead, as it is written to. Not fixed here.
- **The manager is detected at an apply, not at the edit.** A `pnpm-lock.yaml` added to an npm service was synced,
  and the next dependency was installed with npm's form (4.3 s); pnpm was detected, and in the image, only after
  the next apply.
- **A dependency added to the manifest alone leaves the lockfile behind**, with every manager: the in-place
  installs do not write it. Where the builder installs with a frozen lockfile (pnpm and yarn here), the next
  build of the image fails on it (`ERR_PNPM_OUTDATED_LOCKFILE`; "Your lockfile needs to be updated"). Seen on the
  builds the pnpm fallback started and on a yarn build. The answer "installed ... the production image is
  rebuilt before a check" does not say so.
- A new file that nothing imports is not followed by bun's watcher: "restarted" after the wait (7.2 s; 11.2 s on
  the first after a start). As designed; it is why this sitting's edits change a file that is imported.

### pnpm installs in place; the lockfile left behind is said (branch `second-round`, 2026-12-07 08:07Z to 08:13Z; HOST SHARED)

One small sandbox, one daemon by `ps`; another run's quiet marker was up, so the times are what happened and
not figures to quote.

- **Why pnpm failed:** with no store named, pnpm opens a temporary file (`_tmp_<pid>_<hash>`) in the project
  directory to learn whether it can link from its store, and the project directory is the read-only source
  mount. Reproduced in a scratch container (node 22, pnpm 9.15.4). With a store named it does not. The form is
  now `pnpm install --no-lockfile --store-dir node_modules/.pnpm-store --config.confirmModulesPurge=false`: the
  store is inside `node_modules`, the container's own writable directory. The first such install replaces the
  modules the image was built with (they are linked from the image's store); later ones are incremental.
- **Live:** a `pnpm-lock.yaml` added to web (detected as npm) is now a build, and that apply detected pnpm. Then
  a dependency added to `package.json` alone: "installed" in 2.1 s (the first, with the replacement), and a
  second in 1.7 s; both modules importable in the container, the source directory unchanged, the store at
  `/app/node_modules/.pnpm-store/v3`.
- **The lockfile sentence, as answered live:** "dependencies installed in the dev container; the production
  image is rebuilt before a check. pnpm-lock.yaml was not changed by this edit: if the edit changed the
  dependencies, the image's build, which installs from the lockfile as it is (frozen), will refuse it, as
  production's would. Update pnpm-lock.yaml in the same tree". And it is so: in this same run a manifest ahead
  of its lockfile failed the image's build with `ERR_PNPM_OUTDATED_LOCKFILE` (1m19s on this machine).
- Seen once and not explained: one `/state` request was reset (`ECONNRESET`) while that first pnpm image was
  being built; the daemon had not restarted (same pid, by `ps`).

## Bring-up: where ask → running and checked goes

Measure and proposal only: nothing in `src/` or `mcp/` was changed for this section. The subject is the S1 measure
`s1.ready` ("ask → running on forks of production and checked") of round `r2612070454` (door B, 4 vCPU, started from
an automatic template, railway-local at `c7921d7`): **80.5 / 67.5 / 68.3 s** in its three runs, about half of the
whole story (154.7 / 139.0 / 143.5 s). A laptop's `docker compose up` on built images is a few seconds.

Where each figure comes from, said once and then by letter:

- **R** read in `test/reports/bench-boards.json`, round `r2612070454`, `boards.S1.runs[0..2].steps[0..5]` (`ms`,
  `detail`, `floor`) and `measures["s1.ready"]`.
- **M** read in the bench's own timing-marks files of those three runs (`RLOCAL_TIMING_FILE`, written by `mark(` on
  the client and the MCP server: `gql`, `exec`, `stream:reply`, `create:*`, `vm:*`, `remote:*`, `seed:*`,
  `durable:started`, `copy:ready`, `preview:probed`, `cli:exit`). The bench leaves them in the system's temporary
  directory (`bench-boards-marks-*/marks.jsonl`); they are not in the repository and the report does not carry them.
  All three were still there and were matched to the runs by their sandbox ids.
- **L** one live sitting for what R and M do not split (inside the sandbox): one sandbox of the default size, one
  bring-up, two checks (the second with `fresh: true`), through the MCP server's own handlers as the bench calls
  them, on main at `7d8b115`, 2026-12-07 06:06 to 06:08 UTC, slot 2, under this run's own quiet file. Kept from it:
  the sandbox's `events.ndjson`, the marks of the `rlocal up` inside it (`/work/.rlocal-timing.jsonl`), and the
  host marks. HOST SHARED: another agent's small sandbox was alive. It is ONE sample on a later commit than the
  round, so its figures are used to split a step, never to replace the round's.
- **C** read in the code, not timed.

### The breakdown (seconds; three runs of the round unless marked L)

| # | What | Run 1 | Run 2 | Run 3 | Source | Whose |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `railway_plan` (two reads of the checkpoints, side by side) | 0.68 | 0.64 | 0.68 | R step 1 | ours (tool); one round trip is its floor |
| 2 | `railway_up` → the start job has exited | 37.65 | 37.69 | 37.85 | R step 2 | split in 2a to 2l |
| 2a | handler → `rlocal sandbox up` process → loaded and aimed | 0.4 | 0.4 | 0.4 | M `cli:start` (`sinceProcessStartMs` 140 to 170), `cli:target-ready` | ours |
| 2b | checkpoints list and volumes read (two reads side by side) → create asked | 0.69 | 0.63 | 0.67 | M `create:request` | ours; one round trip |
| 2c | `sandboxCreate` answers (it forks two volumes and creates the machine before it returns, C) | 4.47 | 4.12 | 4.84 | M `gql sandboxCreate.ms` | Backboard's mutation over the platform; not split |
| 2d | CREATING → RUNNING (seven or eight polls, 0.5 s each plus 0.25 s apart) | 5.21 | 5.64 | 4.94 | M `vm:running` | platform |
| 2e | the template's record read, one exec of its own (`template:read how: exec`) | 2.97 | 2.90 | 2.91 | M | ours: the exec is avoidable; its 2.3 s floor is the platform's |
| 2f | the bring-up's exec asked → its first line | 2.52 | 2.72 | 2.58 | M `remote:exec-start` → `vm:reachable` | platform (one exec's floor) |
| 2g | staged on the machine: disk check 0.1 to 0.2; the first answer from Docker and the seed (72 KB, uploaded in 4.1 s on its own channel, ending 1.3 to 1.5 s after the first line) 3.7 to 3.9; data cleared and seed applied 0.45 to 0.6 | 4.20 | 4.37 | 4.34 | M `vm:reachable` → `remote:staged` | mixed: Docker's start on a copied machine is the platform's; which of the two the stage waited for is not split |
| 2h | the daemon's durable session started | 1.09 | 1.07 | 1.11 | M `durable:started` | ours |
| 2i | daemon asked until ready: `/state` 503, wait, `/state` 200 "preparing", `/ready` (0.8) | 2.48 | 2.43 | 2.49 | M `copy:ready` | ours: three round trips and a poll gap around about 1 s of real preparing |
| 2j | `rlocal up` inside the sandbox | 11.95 | 11.84 | 11.81 | M `copy:ready` → `remote:exec-end` | split below (L) |
| 2k | one HTTPS request per public address (frame header) | 1.08 | 0.99 | 1.07 | M `preview:probed` | ours to ask; the edge's round trip |
| 2l | job ended → process exit | 0.49 | 0.48 | 0.48 | M `sandbox-up:end` → `cli:exit` | ours |
| 3 | `railway_status` answers READY after the job exited: the rest of an exec (the look at the containers, 2.5 to 3.0 s, begun as the exec ended), then `sandboxes`, `/git`, `/state`, `/state` one after the other | 3.59 | 2.80 | 2.83 | R step 3; M | ours (tool) |
| 4 | `railway_check`, in all | 37.22 | 25.25 | 25.61 | R steps 4 + 5 | split in 4a to 4e |
| 4a | `/wait` | 0.39 | 0.50 | 0.45 | M `stream:reply /wait` | ours; one round trip |
| 4b | inside `/run`: promotion, the dev servers of ten seconds earlier put on their production images, **nothing built** (`built: false` for both) | 22.78 | 13.97 | 14.06 | R step 5 (`promotion.ms`) | ours |
| 4c | inside `/run`: the probes themselves (17 checks) | 6.67 | 6.14 | 6.60 | M `/run` ms minus 4b | ours; not split |
| 4d | an exec after the verdict (the look for the canvas), then `/git` | 3.59 | 3.18 | 2.87 | M | ours (tool) |
| 4e | the rest: the pages requested from this machine (side by side, C) and the answer put together | 3.8 | 1.5 | 1.6 | R minus M | ours to ask; the edge's round trip |
| 5 | the agent's own request of the web's page | 1.34 | 1.16 | 1.38 | R step 6 | the edge's round trip |
| | **sum** | **80.5** | **67.5** | **68.3** | R `s1.ready` | |

Inside 2j, from the sitting (L; 12.6 s there against 11.8 to 11.95 in the round):

| What | Seconds | Source |
| --- | --- | --- |
| process start, plugins asked (`docker compose version`, `buildx version`: 0.38), file loaded, launch binary (0.00: already on the template's disk), run begun | 1.0 | marks `up:start` … `up:feed-begun` |
| isolation guard | 0.03, state on, before any container | `up:isolation-guard` |
| images checked (0.30; both pinned images of the data services on the disk), builds (0.1: both "cached, skipped"), router served (0.45) | 1.0 | `up:deployed-images-checked` … `up:copy-start`; events `image`, `built` |
| data wave: `docker compose up` exits after 2.5; storage healthy at 2.2, cache at 2.4, **db at 4.7** | 4.7 | `up:wave-start 0` → `up:wave-end 0`; events `healthy.ms` |
| pre-deploy wave: `docker compose up` 0.7, then the command and its exit seen 1.3 | 2.1 | `up:wave-start 1` → `up:wave-end 1` |
| services wave (containers already created during the data wave): `docker compose up` 2.4, then healthy 0.4 to 0.8 | 3.2 | `up:wave-start 2` → `up:wave-end 2` |
| state saved, plan handed to the daemon (0.27), feed, changes, prune, exit | 0.7 | `up:state-saved` … `up:exit` |

Inside the check, from the sitting (L): the first check 23.4 s = `/wait` 0.4, `/run` 15.6 (promotion 7.5, probes
8.1), exec 3.8, `/git` 0.4, pages and the rest 3.0. The promotion by the sandbox's events: 1.2 before `up-start`,
"built" skipped 0.4, **the pre-deploy command run again 2.2** (same image, same command, on the data it ran on 17 s
before), old containers replaced 0.8, web healthy 1.5 and api 2.6 after their start. The second check, with nothing
to promote: **12.0 s** = `/wait` 0.35, `/run` 6.7 (probes only), exec 2.7, `/git` 0.5, pages and the rest 1.6.

### Round trips

Each exchange with the far host is about 315 ms; a GraphQL request measured 0.45 to 0.65 s; a request on the held
stream 0.32 to 0.50 s; an exec 2.3 to 3.0 s before its command runs. Counted in M, ask → checked, per run: the start
job made 12 or 13 GraphQL requests (5 before the machine exists, 7 or 8 polls), 2 execs and 3 stream requests; the
MCP server made 6 GraphQL requests, 3 execs of its own (3 more in the same process are the bench's, off the clock)
and 8 stream requests. Those on the critical path, one after another and not waiting on the platform: 4 GraphQL
(about 2.0 s), 7 stream requests that carry no work of their own (about 2.6 s), and 3 execs that need not be execs
(2e, 3, 4d: 7 to 8.7 s). So about **12 s of the 67.5 s is round-trip floor multiplied by calls** that are serial or
need not be made.

### What is ours, by seconds (rlocal, the MCP server, Backboard), largest first

Savings are stated against run 2 (67.5 s). None is built; each needs its own before and after.

1. **The promotion inside the first check: 14.0 to 22.8 s in the round (7.5 s in the sitting).** What: the bring-up
   starts web and api as dev servers; the check, ten seconds later and with nothing edited, replaces them in place
   with the images the template already held, running the pre-deploy command again. Evidence: 4b; the sitting's
   events. Change, in two sizes. (a) Small: hold the pre-deploy command at a promotion when the image, the command
   and the data are the ones it last ran on, the rule `predeploysHeld` already applies to a fork and to a start
   after a seal: about 2.2 s (L). It touches the decision that a pre-deploy is not skipped on a guess about its
   inputs; here nothing is guessed (same image id, same command, same volume, same generation), but it is the
   coordinator's ruling to make. (b) Whole: the production containers beside the dev ones (already named in "Dev
   mode" above as being designed), started at the end of the bring-up from the images already there, so the first
   check promotes nothing: 7.5 to 14 s here, and the 9 to 17 s of the first edit after a check with it. Risk:
   memory on a small sandbox with two sets of containers; which set the router and the public address serve; the
   pre-deploy still runs once per generation. Owner: `src/workspace-server.ts` (`promote`), `src/cli.ts` (the
   promotion's apply, `applyMode`), `src/compose.ts`.
2. **The check outside the daemon: 4.9 to 7.8 s in the round, 5.3 s of the 12.0 s check that promotes nothing.**
   What: `/wait`, then after the verdict one exec whose only job is the container list and the mounts for the
   canvas (2.5 to 3.8 s), then `/git`, then the pages. Evidence: 4a, 4d, 4e. Change: the daemon is on the machine
   and already holds the container list: its `/run` reply for a check carries the look (containers, mounts, guard)
   and the verified record, and the server's `sandboxCheck` takes them instead of an exec and a `/git`; the pages
   are asked while `/run` is in flight once the generation is known. Expected: 3.5 to 5 s off every check (S1 has
   two; every story checks). Risk: low; it moves a fact to the one process that owns it. Owner: `mcp/server.ts`
   (`workspaceCheck`, `sandboxCheck`), `mcp/remote.ts` (`LOOK_COMMAND`, `noteLook`), `src/workspace-server.ts`
   (the `/run` reply).
3. **The probes of a check: 6.1 to 6.7 s for 17 checks, not split.** `src/check.ts` has marks (`check:start`,
   `check:reference`, `check:isolation-*`, `check:end`) but the daemon that runs the check writes no timing file.
   First step is the measurement: let the daemon write marks when the client's timing is on (`src/sandbox.ts`,
   where the durable session is started). A guess, not a finding: most of it is `docker run --rm` of the probe
   image, once per network and once more for isolation. Owner: `src/check.ts`.
4. **The template's record read by an exec of its own: 2.9 to 3.0 s, serial, before the bring-up's exec** (3.6 s
   in the sitting). `docs/speed/sandbox.md` section 8 lists it at 3.1 s. Change: either the stage prints the record
   as its first line and what depends on it (the slug check, the arguments, the sync key) is settled on the stream
   that exec opens, or the record's few fields are kept with the checkpoint in Backboard and arrive with the
   checkpoints list already read in 2b. Expected: 2.9 s. Risk: the record decides the arguments of the exec that
   would now carry it (a second step on the held stream, 0.3 s, if they differ); a template of another project is
   found one step later, and must still be destroyed. Owner: `src/sandbox.ts` (`readTemplateInside` and its caller);
   Backboard's checkpoint if the second form is chosen.
5. **`railway_status` after the job is done: 2.8 to 3.6 s** (4.2 s in the sitting), and about 3 s on every later
   status ("Ours, the tools'" above). What: an exec for the container list, then four requests in series. Change:
   on the workspace path the status reads the daemon's `/state` (one request, 0.33 s; mounts and guard added to
   it), asks `/git` beside it, and asks `/state` once. Expected: 2.3 to 3.0 s here and per status call. With it,
   the wait can end when the daemon says ready instead of when the start job's process has exited: the frame
   probes (2k) and the exit (2l) leave the path, 1.5 s more. Risk: READY said before the public addresses have
   answered once; the answer already names them and the check asks them. Owner: `mcp/remote.ts` (`containersIn`,
   `mountedIn`), `mcp/server.ts` (status), `src/workspace-server.ts` (`/state`).
6. **Daemon started → ready: 3.5 to 3.6 s (2h + 2i), about 1 s of it real work.** Change: `/ready` waits on the
   daemon's side for the preparing to end (one request instead of `/state`, a gap, `/state`, `/ready`), sent as
   soon as the session is up. Expected: 0.7 to 1.0 s. Risk: low. Owner: `src/sandbox.ts` (the `copy:lock-before`
   loop), `src/workspace-server.ts` (`/ready`).
7. **Compose's own time inside `rlocal up`: 5.6 s of CLI in three calls (2.5 + 0.7 + 2.4), plus 0.38 s asking the
   plugins' versions.** L only, one sample. The services wave is the odd one: its containers were created during
   the data wave and `docker compose up` still took 2.4 s before the first probe. Change to try: start the
   containers already created with Docker directly, and keep "plugins present" in the record a template carries.
   Expected: 1 to 1.5 s, a guess until tried. Risk: Compose's ordering and network work done by hand. The merge of
   the pre-deploy and services waves was tried and rejected earlier (section 2) and is not proposed again. Owner:
   `src/cli.ts` (the waves), `src/compose.ts`.
8. **The poll for RUNNING: 0.75 s a turn**, so about 0.4 s late on average. Small; a wait on Backboard's side
   (the query answering at the change) would remove it. Owner: `src/sandbox.ts`, Backboard.
9. **`sandboxCreate` holds 4.1 to 4.8 s before it answers.** Read in Backboard's create: the volume forks and the
   machine's creation are awaited before the mutation returns. Nothing of ours waits idle meanwhile (the
   environment is read beside it), so returning earlier saves nothing unless the forks and the machine can be
   started side by side there. Not split: it needs Backboard's own timing per step. Owner: Backboard.

Together, 1(b), 2, 4, 5 and 6 are 18 to 27 s of run 2's 67.5 s, by the figures above; with 1(a) instead of 1(b),
11 to 15 s.

### What is the platform's or the workload's, and stays

VM create to RUNNING (2d, 4.9 to 5.6 s; by standing rule not optimised around, no warm pool); whatever of 2c is the
volume fork and the machine's creation; one exec's floor for the bring-up's own exec (2f, 2.5 to 2.7 s); Docker's
start on a copied machine (inside 2g); the database coming up on a forked volume (healthy 3.6 s after its start,
which sets the data wave's 4.7 s); the migration command itself (about 1.3 s with its container); the edge's round
trip for each public request (2k, 4e, 5). In run 2 these are about 22 to 24 s.

### A correction to a floor on the scoreboard

The round's step 2 states "pre-deploy of api 6.0 s" as floor (`detail.preDeployMs` 5990, 6064, 5950). In the
sitting the same event said 6876 ms while the pre-deploy wave took 2.1 s by the marks around it: at a first
bring-up the event's `ms` is counted from the start of the waves, so it includes the data wave. The command and
its container are about 2 s; the floor of step 2 is overstated by about 4 s (the same event in the promotion,
with no data wave before it, said 2279 ms for 2.2 s). Not changed here: the bench is another owner's.

### Not split, and why

- The probes of a check (4c): no marks from the daemon; see item 3.
- `sandboxCreate` (2c): Backboard's steps are not timed anywhere this side can read.
- In 2g, whether the stage waited for Docker or for the seed.
- Why the round's promotion took 14.0 to 22.8 s and the sitting's 7.5 s: another commit (fourteen product commits
  later), one sample, a shared host. The split of the promotion above is the sitting's only.
- The pages in 4e are not timed apart from putting the answer together.
- The sitting's bring-up was 42.6 s against the round's 37.6 to 37.8 s: the tool's tree had changed since the
  template was made (287 KB sent, staged in 8.0 s against 6.8 to 7.2), the record's exec took 3.6 s, the daemon
  was asked twice while preparing (4.0 s against 2.4 to 2.5). Not a regression finding: one sample, host shared.
