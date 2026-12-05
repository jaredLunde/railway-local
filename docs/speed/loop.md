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

RAILDEV_RESULTS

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

## 6. Two correctness findings from the architecture document

### (a) The guard after a fork or a template boots

The window: Docker restarts containers by their restart policy when its daemon starts; the guard is an nftables
table in the kernel, gone after a boot, and `rlocal up` reinstalls it only when it runs. Until then only the
resolver half holds (containers are given public resolvers, so private names do not resolve; a literal private
address is reachable).

Nothing in this agent's files can close it: every way to do it from Compose either removes the restart policy
(then rlocal would have to supervise restarts itself, which is Docker's job) or cannot express "these ranges are
refused" (a Docker network can be `internal` or not, nothing between). The guard has to be in the kernel before
`dockerd` starts containers. Proposed split, for the sandbox-code owner (`src/isolation.ts`, `src/sandbox.ts`):

- `ensureGuard` also writes the rule set without its `attached` exceptions to a file on the disk and a boot unit
  ordered before Docker (`Before=docker.service`) that loads it; a booted fork or template then has "reject every
  private range" in place before any container can start, and `rlocal up` replaces it with the exact rules;
- test for the window: in a booted fork, the guard table's presence is read before `rlocal up` runs and compared
  with the earliest container `StartedAt` since boot.

What this agent's code does for it: the feed's `machine.guard` says `open` with its `readAt` the moment the
refresher (which also restarts with the containers) sees no guard, so the window is visible to every reader instead
of silent; `rlocal check` reports the same in its Isolation group. Not verified on raildev.

### (b) Secrets on the sandbox's disk, which a template captures

Written by this agent's files, in `/work/<slug>/.railway/local/`:

| File | Holds | Mode |
|---|---|---|
| `compose.json`, `compose.early.json` | every service's variables, resolved (`src/cli.ts`, `src/state-feed.ts` `serveEarly`) | 0600 |
| `feed.json` | the list of secret values the feed blanks (`src/state-feed.ts` `publish`) | 0600 |
| `feed-token` | the token for the full documents | 0600 |
| `router/full/*.json` | full state and changes documents (diffs, log lines; secrets known to rlocal blanked) | 0600 |
| `events.ndjson`, `build/*.log` | stage events and build logs; variable values are passed as BuildKit secrets and are not in the logs | 0600 / 0644 |

Written by others: `state.json` (generated secrets, `src/state.ts`), the environment snapshot (`src/sandbox.ts`,
being moved to memory by its owner), and Docker's own record of each container (`/var/lib/docker/containers/*/config.v2.json`),
which holds every container's environment for as long as the container exists.

Smallest change so a template holds none of it: at `sandbox save`, before the checkpoint, remove the containers
(`rlocal down`, which keeps images and volumes) and delete `compose.json`, `compose.early.json`, `feed.json`,
`feed-token` and `router/full/`; `sandbox up --from-template` already hands the environment over again and `up`
writes all of these anew (containers are created rather than started: about a second per service). Moving the
files to memory alone is not enough, because Docker's container records carry the same values. This agent's half
(a `rlocal down --scrub` that also deletes those files) is a few lines and is not built until the owner of
`sandboxSave` wants it.

## 7. Decisions for the user (each trades fidelity or safety for speed; none is taken)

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

## 8. Not verified

- RAILDEV_UNVERIFIED
- The panel in the dashboard was not opened against the redacted documents.
- The no-Railway-file path of S8 was not measured separately.
- `machine.guard` and the `fork` kind of `machine.mounts` were unit-tested and read on local Docker (where the
  guard is `none` and there are no forks), not yet read in a sandbox.
