# Workspace: one sandbox, the same work through either door

Status: v30, 2026-12-07 (v29 corrected to the review of v29, round 24, minors j1 to j4, with the fourth code round folded in: each change is marked "(v30)" and 0.17 lists them. v29 was v28 corrected to the review of v28, round 23, minors i1 to i3, with the third code round folded in: each change is marked "(v29)" and 0.16 lists them. v28 was v27 brought to main as it stood when the document was frozen for review: what landed after v27 is folded in, marked "(v28)" and listed in 0.15. v27 was v26 corrected to the review of v26, round 22, findings h1 to h10. Sections 4 to 16 were read whole for it, by four readers, not by search; each correction is marked "(v27)" and 0.14 lists them. v26 was v25 with what it called planned now built: a check and a status are one exchange each with the daemon, a look is asked by name, and `railway_plan` says when the two Railway files differ; marked "(v26)", listed in 0.13. v25 was v24 with the check beside the dev servers as the model built: 0.3 rewritten, and each sentence elsewhere that said a check or a seal switches the services to the production image corrected in place (two were missed, in 4.2 and 4.4, and are corrected in v27), marked "(v25)"; 0.12 lists what v25 changed. v24 was v23 with sections 4.4, 5.2, 5.3 and 16 read whole against the code and the decisions, marked "(v24)"; 0.11. v23 was v22 with sections 4.4, 5, 10, 14, 15 and 16 re-read, marked "(v23)"; 0.10). It describes the system as it is built on main at `8419664`. It answers the review of v21 as it stood after the build (`docs/design/workspace-review.md`, round 21: 2 major, 6 minor). v21 passed round 20 at `c3f5617` (0 blocker, 0 major, 4 minor); round 21 then found it stale against what was built. v22 to v25 were never reviewed. Round 22 reviewed v26: does not pass; 0 blocker, 1 major, 10 minor. v27 answered it; v28 added what landed since. Round 23 reviewed v28 (commit `b87290b`, describing main at `ab9a8b6`): passes; 0 blocker, 0 major, 3 minor. v29 answered the three and added the third code round. Round 24 reviewed v29 (commit `6903b18`, describing main at `fb849eb`): passes; 0 blocker, 0 major, 4 minor. v30 answers the four and adds the fourth code round. v30 has not been reviewed.

## 0. The model as built (v22). Read this first

**How to read this file.** This section is the design of what is built now. Sections 1 to 16
are the design that round 20 passed. They are kept, and they are corrected in place where
round 21 found them stale; each correction is marked "(v22)". Where a later section and this
one differ, this one is right and the later text is history. The notes between this section
and "Words" are the record of earlier rounds; they are history too.

**The marks in this section.**

- **built**: the writer read it in `src/` or `mcp/` at `8419664`. The file and the name to
  search for are given. Nothing was run for this revision.
- **measured**: a figure from `docs/speed/loop.md`, measured on raildev by its owner. Not
  run again here.
  (v25) Where 0.3 and 0.12 quote a run, they say who ran it, as that file or the
  decision says. "Read" means the writer read it in code and nobody ran it for this.
- **planned**: decided or under way, and not on main.
- **unknown**: nobody has shown it.

**What did not change.** The sandbox holds the code. The agent reaches it through one of two
doors. There are six workspace tools. A fork copies code and data together. Work leaves as
git refs. The seal, the ready procedure and ship's rule stand as sections 4 to 6 say. Round
21 found none of these touched by the build. What changed is how an edit goes live, and that
the old path is gone.

### 0.1 One path, and no way back

The workspace model is the only way a sandbox runs. Nothing chooses it and nothing turns it
off.

| Fact | Mark | Where |
|---|---|---|
| A sandbox is always on the workspace path. | built | `src/sandbox.ts`, `workspacePath` |
| No switch asks for the old path. `RLOCAL_WORKSPACE` and `RAILWAY_MCP_WORKSPACE` are named nowhere in `src/` or `mcp/`. | built | `test/architecture.test.ts`, "there is no workspace switch" |
| Nothing follows a local tree into a sandbox. The follower process and the watcher of `rlocal up --watch` are deleted, with the part of `src/sync.ts` that batched their changes. | built | `test/architecture.test.ts`, "no follower is started anywhere"; `src/sync.ts` now holds only the ignore rules and the file listing |
| `rlocal up --watch` is refused, in words. The daemon already watches. | built | `src/cli.ts`, `WATCH_REFUSED` |
| A sandbox command aimed at Railway's production platform (target `railway`) is refused before anything is read. The MCP server refuses the same way. | built | `src/sandbox.ts`, `noWorkspaceRefusal` (called in `src/cli.ts` before the project is loaded); `mcp/remote.ts`, `backendRefusal` |
| A start is refused, with what to do, from a directory that is not a git repository, is a subdirectory of one, is a shallow clone, or has no commit. It is refused before a sandbox is created. No repository is made for the person. | built | `src/seed.ts`, `seedable`; called from `src/sandbox.ts` before the create |
| Nothing falls back to sending a local tree. | built | `src/sandbox.ts`: no code sends the project's tree; `stageSync` sends only rlocal's own code |
| Submodules are not carried into a sandbox. They are named in a warning. | built (the warning); planned (carrying them) | `src/seed.ts`, `submodules`; `src/sandbox.ts`, "submodules are not carried into a sandbox yet" |
| Git LFS files are not handled by the seed. What a project with LFS files gets is not known. | unknown | nothing in `src/seed.ts` names LFS |

**What the deletion left in the tree** (round 21, g5). The decision workspace-is-the-only-path
named more for deletion than was deleted. These are still there, read at `8419664`:

- `shipChanges` (`src/state-feed.ts`). It is still called from `src/cli.ts`. For a sandbox it
  returns before it computes or sends anything, because `workspacePath()` is true.
- `treeDifference` (`src/sandbox.ts`). Nothing in `src/` or `mcp/` calls it.
- `editInFlight` (`src/watch.ts`). Nothing in `src/` or `mcp/` calls it.
- The reading and stopping of a follower that an older version left running
  (`src/watch.ts`, `following`, `stopFollowing`). `rlocal sandbox up` and a fork call it to
  stop such a leftover. Nothing starts one.
- The spawn of `railway sandbox exec` for the bring-up (`src/sandbox.ts`).
- The checkout's records (0.7).

None of these sends a local tree into a sandbox. The first three are dead code and are owed
by that decision: **planned**, not done. The fourth goes when no older version can have left
a follower. The last two stay; 0.7 says why for the records.

### 0.2 How an edit goes live

**An edit does not build an image unless it has to.** (Decisions edits-reach-a-dev-server,
dev-command-is-found-not-asked, detection-is-launch.)

Each service is in one of three modes. `/state` says which, per service, in these words
(**built**: `src/dev-mode.ts`, `ModeSaid` and `modesOf`; `src/plan.ts`, `ServiceMode`):

| Mode | What runs | What an edit does |
|---|---|---|
| `dev server` | The service's dev command, in its own container. The container is made from the image that was built once. The service's source directory is mounted over the image's, read-only. The image's dependency and output directories are kept as the container's own. | The dev server sees the file and reloads by itself. |
| `restarts on edit` | The production start command, on the same mounted source. | The daemon restarts the service's containers. |
| `production image` | The image exactly as built. | A real image build. |

The mount is **built** in `src/compose.ts` (the lines under "Dev mode", which add
`<source>:<mount>:ro` and the kept directories).

**How the dev command is found.** Nobody is asked for it and no settings file names it.

1. The daemon runs the public program `launch` on each service's directory
   (`launch <root> --format json`) and takes its `dev` answer. **built**: `src/launch.ts`
   (`discover`, `LAUNCH_VERSION` 0.3.2, each release archive pinned by its SHA-256 in
   `LAUNCH_ASSETS`); `src/dev-mode.ts`, `launchAt`.
2. Where `launch` gives none, rlocal uses its own watch form of the start command the
   project declares (`node --watch`, `bun --watch`, `deno run --watch`). **built**:
   `src/dev-command.ts`, `watchFormOf` and `detectDev`.
3. The command is then tried. If it exits, prints an error and does not answer, or does not
   answer in 30 s, it is given up and the service runs as `restarts on edit`. The reason is
   kept and shown. **built**: `src/dev-mode.ts`, `devTrialVerdict`, `DEV_TRIAL_MS`,
   `recordRejected`.
4. A person or an agent can set a command, forbid one, or clear the choice, with the
   daemon's `/dev` request. **built**: `src/workspace-server.ts`, route `/dev`;
   `mcp/workspace.ts` sends it. The choice is kept in `.railway/local/dev.json` in the
   workspace, so a fork, a save and a resume carry it (`src/dev-mode.ts`, `readDevState`).
5. If the `launch` program is missing or fails, there is no second set of rules. Step 2
   applies, else `restarts on edit`. **built**: `src/dev-command.ts`, `detectDev`.

`/state` keeps `launch`'s whole answer and every command considered (`found`), so a
fall-back is chosen from real candidates (`src/dev-mode.ts`, `ModeSaid.found`).

**What an edit needs is decided per edit** (**built**: `src/dev-mode.ts`, `classifyEdit`;
`src/plan.ts`, `forcesBuild` and `preDeployDue`):

- A change in the source of a `dev server` or `restarts on edit` service needs no build.
- A change to a dependency manifest or lockfile, to the Dockerfile or what the builder
  reads, to `.dockerignore`, or to the project's definition forces a real build. One case is
  lighter: a manifest or lockfile change in a dev container is first tried as an install in
  that container (`EditTarget.install`); if the install cannot run, it is a build
  (`SyncOutcome.buildInstead`).
  (v28) Three things about that install, each **built** and **run live** by the daemon's
  owner (`docs/speed/loop.md`, "pnpm installs in place; the lockfile left behind is
  said"; one small sandbox, host shared, so no time from it is quoted as a figure):
  - **pnpm installs in place.** Its form is `pnpm install --no-lockfile --store-dir
    node_modules/.pnpm-store --config.confirmModulesPurge=false`. With no store named,
    pnpm wrote a temporary file into the source directory, which is mounted read-only,
    and every dependency change became an image build. The first install in place
    replaces the modules the image was built with; later ones add to them.
    (`installInPlace`, `src/dev-command.ts`.) yarn classic's form was seen to work too;
    yarn berry was not tried.
  - **The lockfile left behind is said at the edit.** An install in place writes no
    lockfile, and the image's build installs from the lockfile as it is. So when an edit
    changes the manifest and not the lockfile, the answer "installed" adds that the
    lockfile was not changed and that the image's build will refuse it, as production's
    would; the reply carries `lockfileNotChanged`. (`syncEdit`, `src/dev-mode.ts`.) Seen
    live: such a tree failed the image's build.
  - **Another package manager's lockfile added to a service is a build**, and that apply
    detects the manager anew. A service that installs with bun is left out, because bun
    installs from another manager's manifest. (`otherManagersLockfile`,
    `src/dev-mode.ts`.)
- The pre-deploy command runs on an edit only when the edit touches a migrations-like
  directory or a file the command names.
- A change in a service on the `production image` is a build.

**An edit is confirmed in its own reply.** The tools send `/edit` with `wait: true`
(**built**: `mcp/workspace.ts`; `src/workspace-server.ts`, route `/edit` and `editLive`,
bound `EDIT_WAIT_MS` 30 s). The reply says, per service the edit touched, how it went live
(**built**: `src/dev-mode.ts`, `Synced.how` and `syncEdit`; the tool's words are
`mcp/workspace.ts`, `editOutcome`):

| The reply says | It means |
|---|---|
| `reload seen` | The dev server printed its reload after the write, and the service is healthy. Confirmed. |
| `restarted` | The daemon restarted the service on the new files, and it is healthy. Confirmed. |
| `served on request` | The dev command serves each request from the files as they are. Nothing reloads. The service is healthy. Not a seen reload. |
| `not confirmed` | The dev server watches, printed nothing in the wait, and is healthy. Nothing was restarted. The file may not be one it loads. (v25) Where the service was not healthy at the bound and then is, the reload line is watched for until 5 s after the write, and at least 1 s more, before this is said (`RELOAD_WAIT_MS`, `src/dev-mode.ts`). |
| `not loaded` | The file is prose (`.md`, `.markdown`, `.rst`, `.adoc`) and no source file of the service names it. Nothing was waited for or restarted. |
| `installed` | A dependency was installed in the dev container and the service restarted. (v28) If the edit did not change the lockfile, the answer says so, and says the image's build will refuse a manifest that is ahead of it. (v29) `railway_edit` carries that sentence to the agent, in the service's line and again in the last line: the lockfile "was NOT changed by this edit", the production image's build installs from it as it is and will refuse it, as production's would, so update it ((v30) the sentence now says where: "in the sandbox (railway_run where="workspace", or railway_edit)", or "in this directory" on local Docker; `lockfileWhere`. v29 quoted "in the same tree"). **built**: `mcp/workspace.ts`, `lockfileLeft`, from the daemon's `lockfileNotChanged` (`src/dev-mode.ts`). Read; unit-tested (`test/mcp/tools.test.ts`, `test/dev-mode.test.ts`); not seen live by the writer. |
| `pre-deploy run` | Only a migration changed. The pre-deploy command ran to its end. |

If a build is what makes the edit live, the reply says `building` at once and does not wait
for it. If the wait runs out, the reply says so.

**A broken save is known at once.** If the dev server exits, or prints what reads as an
error and is not healthy, the edit's reply is a failure with the server's own last lines. It
does not wait for a build or for the health bound. **built**: `src/dev-mode.ts`,
`readsAsBroken`, `SyncDeps.broken`, `BROKEN_AFTER_MS`; `/state` keeps it as
`modes[service].failed`. Pinned by `test/dev-mode.test.ts`, "a broken save is known as fast
as a good one". **measured**: 1.3 s, and the fix live in about 1 to 2.7 s.

**While an edit is being made live**, `/state` says what is being done in each service and
since when: `modes[service].doing`, one of "running the pre-deploy command", "installing
dependencies in the dev container", "waiting for the dev server to reload", "restarting on
the edit". **built**: `src/dev-mode.ts`, `SYNC_STEP` and `ModeSaid.doing`; set in
`src/cli.ts`.

**A command still runs when the last edit failed.** A run in the workspace, or in a service
that is running, is carried out against what ran before the failed edit, and the reply says
so first. A check is refused, and so is a command in a service that is itself down.
**built**: `src/workspace-server.ts`, `ranBesideFailure` and `serviceRunning`.
(v25) "Running" means any replica. A command in a service runs in any replica of it that
is running. It is refused as "not running" only when none is. The refusal names the
containers and says what starts them: the next edit to the service's own files (its dev
server does not answer, so they are restarted) or the next apply. **built**:
`src/workspace-server.ts`, the reply's `notRunning`; `src/cli.ts`. **Run live** by the
branch's builder, one sandbox, api with two replicas, host shared
(`docs/speed/loop.md`, "A command in a service whose container has stopped"): with one
replica stopped the command ran in the other in 0.7 s; with both stopped it was refused
in 0.1 to 0.2 s; an edit to an api source file then restarted both, 8.6 s. A single
stopped replica beside a running one stays stopped until an apply.
(v24) The tool's result leads with the failed generation and why, then the command's own
output (`mcp/workspace.ts`, where `ranBesideFailure` is read). While a sync is in flight,
status prints under the service "RIGHT NOW: <what is being done> (since <time> UTC)" and
says that `railway_run` and `railway_check` wait for it. **built**: `mcp/workspace.ts`,
the line that reads `row.doing`.

**measured** (`docs/speed/loop.md`, "Dev mode"; 2 vCPU sandboxes, one sitting each): a
source edit is live in about 0.4 to 0.5 s at the median ((v27) the slowest of ten were 1.6 s for api and 1.9 s for web in the sitting of "Measured again with exactly one daemon", a medium at guest load 3 to 6; and 0.76 and 0.75 s in the small sandbox's table, with the first two api edits set aside there; v22 wrote "1 to 1.5 s at worst", which understated the first) on a loaded
host. Before this model every save built an image: 12 to 25 s.

### 0.3 Live is not verified: a check runs beside the dev servers

(v25) This section is rewritten. Through v24 a check switched every service to its
production image in place, and the first edit after a check paid the switch back. That is
no longer the model. (Decision checks-run-beside-the-dev-servers, which corrects
edits-reach-a-dev-server.)

A dev server is not what ships. So "live" and "verified" are two things. They now run
side by side.

- **The production image is built in the background.** Once edits have been quiet for 10 s,
  the daemon builds the production image of the current generation by itself, on a machine
  with two CPUs or more. On one CPU it builds only when asked. **built**:
  `src/dev-mode.ts`, `productionQuiet`; `src/workspace-server.ts`, `productionRun`.
  `/state` says which rule applies and why (`production`).
- **That build stops when an edit arrives.** **built**: `src/workspace-server.ts`,
  `productionAbort`; `src/build.ts`, `options.abort`.
- **A check starts a production set beside the dev servers.** The set is a second Compose
  project, named `<slug>-v`. It is made from the same plan: the same services, variables
  and private names, each service on its production image, started as production starts
  it. It has its own network and its own router. It publishes no port on the host and has
  no mount. **built**: `src/beside.ts`, `besideUp`; `src/compose.ts`, `renderBeside` and
  `besideProject`; `src/workspace-server.ts`, `promote("a check")`.
- **The stores are shared.** The dev project's stores (the database, the cache) are joined
  to the set's network under their private names. There is one set of data.
  **built**: `src/beside.ts`, `joinStores`. A limit the decision names: while the set is
  up, a shared store is on both networks, and from the store a service's private name
  resolves to the production container.
- **A check changes no dev mode.** The dev servers are not stopped, restarted or applied.
  The check's probes run from the set's containers and through the set's router.
  **Run live** (below): the dev containers kept the same ids across checks and edits.
- **`verified` names the set.** The record holds the generation, the commit, the tree, the
  production image each service ran, the set's containers and the stores it shared.
  **built**: `src/workspace-server.ts`, `VerifiedRecord.images` and
  `VerifiedRecord.production`. An edit that is live is never called verified.
- **A repeat check with nothing changed answers from the record.** The set stays up for
  its generation so that this is cheap. **Run live**: 0.55 to 1.15 s.
- **The set never outlives its generation.** It is taken down after the next edit's own
  sync has ended. The edit does not wait for it. **built**: `src/workspace-server.ts`,
  `endBeside`; `src/beside.ts`, `besideDown`.
- **An edit during a check's build stops the build**, and the check answers "superseded
  by an edit", ask again. **built**: `promote`, `superseded`. Seen once live, in a step
  that fell inside a Backboard restart; the run's owner marks it disturbed.
- (v29) **The set is of the plan in force.** (v30, round 24's j2: v29 said this of an
  `up` "with another slice" only, which is narrower than the code.) Every `up` that
  applies hands its plan to the daemon (`/plan`), whether or not it differs from the one
  in force. Nothing compares the two. Each hand-over takes down a set that is up, and
  the last check's record stops answering until a check has run since. So the first
  check after any `up` is a real run. A start that fails after it has replaced
  the containers hands its plan over all the same, so the daemon does not go on
  describing what is no longer there. **built**: `src/workspace-server.ts`,
  `planChanged`, `recordOfPlanBefore` and `checkFromRecord`; `src/cli.ts`, where a
  failed `up` still calls `writeAppliedPlan` and posts `/plan`. Read, and in the decision
  `set-follows-the-slice` (`docs/decisions.md`); unit-tested (`test/beside.test.ts`,
  `test/dev-mode.test.ts`); not run by the writer.
- (v29) **A set with a service that is not healthy is kept for the check that asked.**
  It used to be taken down at once, and the check said only that the start failed. Now
  isolation, the references and the other services are probed beside it. The check
  fails, and says first "<service> did not come up healthy on its production image: the
  rest of the production set was checked beside it". Nothing is verified. The set is
  then taken down. **built**: `src/beside.ts`, `notHealthy` in what `besideUp` returns;
  `src/workspace-server.ts`, the `/run` route. Read; not run by the writer.
- (v29) **A set that cannot start still asks isolation.** An example is a pre-deploy
  step that exits because the database was left out of the slice. Such a set has nothing
  of its own to probe. The isolation rows alone are asked, of what is running, and
  follow the rows of the failed start. The check fails, nothing is verified, and no
  service is probed on its dev server. The answer says "its services were not checked
  (isolation was, on what is running)". **built**: `src/workspace-server.ts`, the `/run`
  route, which asks the check for the group `Isolation` only. Read; not run by the
  writer.
- (v29) **A service whose reference is off in the slice fails its start in 30 s.** A
  service can read a variable that points at a service the slice leaves out. It then
  starts, answers its health request, and answers with a failure for as long as anyone
  waits. The rule: once the health request has answered, and has failed without a break
  for 30 s, the start is called failed, and the line names the reference as the likely
  cause. This holds for the bring-up's own HTTP request, on Linux, for a service with a
  health path. A service that has not answered at all keeps its ordinary budget. So do
  the other kinds of check (no health path, a store, the exec probe); they name the dead
  reference when they fail. The bring-up does not then give up the dev command and wait
  a second time. The production set of such a slice waits 30 s for health, not the whole
  budget. **built**: `src/cli.ts`, `DEAD_REFERENCE_START_MS`; `src/plan.ts`,
  `deadReferences`; `src/probe.ts`, `failingSince`. Read. (v30, round 24's j1) **Reported
  by the fix's builder and on no record**: such a bring-up now fails in about a minute
  (857 s before, by the decision: two waits of about 425 s), and the harness's legs
  without the database passed. v29 gave 64.7 s and 13 of 13 for these. Neither figure
  is in a file, so neither is given as a figure here. They are the only report that the
  30 s rule was run at all.
- (v30) **A check fails a code service whose image is not built from the workspace as it
  is.** Found live: a commit that could not build passed a check, on the image the
  environment had deployed. Every full check now adds one row for each code service,
  in the Health group, named "image":
  - A service built here passes only when its build record says the image was built
    from the tree as it is, and that image is the one probed.
  - With no build record, or no word on which image was probed, it cannot be told. That
    fails: "it cannot be told whether ... is built from the code in this workspace".
  - In a sandbox, a service whose code is in the workspace and which runs another image
    (the one its environment deployed, or one the slice names) fails: "nothing in this
    workspace was checked for <service>".
  - A store, a service that is an image by its definition, and, outside a sandbox, a
    service the slice leaves on its deployed image get no row.
  With a production set up, the set's images are judged against the build records read
  when the set was started. With none, what is applied is judged against the records
  as they are now. A check asked for one group only (the isolation rows of a set that
  cannot start) adds no such row. **built**: `src/build.ts`, `imageOfTree`;
  `src/cli.ts`, the daemon's `check`. Read; unit-tested (`test/workspace.test.ts`); the
  live figure is in 0.17.
- **A pre-deploy step runs for the set** only when its image or command differs from its
  last good run on that data (`predeployHolds`, `src/compose.ts`). Read, and seen once: a
  check in a fork held it from the copied record.
- **A seal neither promotes nor builds.** It takes the set down first, then freezes the
  dev containers (4.4). So a copy holds the dev servers' containers and the built images,
  and no production set. **Run live**: the seal for a fork took 5.5 and 6.3 s, of which
  the set's removal 2.9 and 1.8 s, with nothing promoted or built.
- **A fork starts in dev mode.** Its first edit is an edit, not a switch. **built**:
  `src/beside.ts`, `applyMode` (`RLOCAL_MODE=dev` or `production`, if set, is obeyed first; otherwise on the workspace path every apply is dev mode unless it
  is the start after a stopping seal, which comes back as last applied). So does a resume.
- (v28) **`RLOCAL_MODE` says what an apply runs each service as.** It is a variable of
  one apply (`PER_APPLY_ENV`, `src/apply-client.ts`), with the value `dev` or
  `production`, and every apply reads it first (`applyMode`, `src/beside.ts`). The
  daemon sets `dev` in two places in `src/cli.ts`: the build an edit falls back to when
  an install in place cannot run, and the apply after a dev command is set, forbidden or
  cleared (`/dev`). Nothing in `src/` or `mcp/` sets `production` since the check moved
  beside; a person can. **read**, not run for this.
- (v28) **What the daemon and the CLI say about this now agrees with it.** The refusal of
  `rlocal up --watch` says the daemon "makes each edit live as it is saved", with an
  image built only for an edit that changes what the image is made from
  (`WATCH_REFUSED`, `src/cli.ts`). On one CPU, `/state` gives as the reason that the
  production image "is built when a check asks for it", with no mention of a fork or a
  save (`productionQuiet`, `src/dev-mode.ts`). Round 22's h11 named both; **read**.
- **A ship builds nothing and pushes the commit the last check recorded.** **built**,
  traced for v23 in `mcp/ship.ts`, function `ship`: it refuses unless that commit is in
  the person's repository and its tree equals the verified tree; then `push` runs
  `git push <remote> <commit>:refs/heads/<branch>`. It runs `git` and `gh` only. So what
  ships is what a check ran as a production set.

**Run live, by the builder of the branch `beside`** (`docs/speed/loop.md`, "A check beside
the dev servers, live": two sittings of `test/harness/beside-live.ts` on raildev, the
smallest sandbox, 2 vCPU and 2.2 GB, one service with a database, a cache and media).
Nothing was run again for this revision.

| | First sitting | Second sitting |
|---|---|---|
| First edit after a check, three each | reload seen; 1.0 to 1.4 s | reload seen; 0.8 to 1.9 s |
| A check with the image to build | 23.0 s | 22.7 s |
| A check after an edit | 18.5 to 20.5 s | 19.8 to 23.6 s |
| The same check asked again | 0.69 s | 0.55 to 1.15 s |
| Fork ready, in dev mode | 58.6 s | 55.8 s |
| First edit in the fork, and the next | not measured | 4.66 s, then 0.98 s |
| Least memory free with the set up | not sampled | 1,069 MB of 2,259 MB; nothing killed |

Before this, with the switch in place on 1 vCPU, the first edit after a check was 23 s
and the first edit in a fork 29 s. The sizes differ, so the check times do not compare.
The first edit does, in kind: it was a build and is now a reload. On local Docker the
decision gives 0.27 s for it (3.29 s before).

**Not exercised**, by that file's own list: a service that only consumes; a job on a
schedule; the whole app; the prune of old image tags while a set is up. (v29) The whole app
has been run since, on small and on large (0.16). **unknown**: the
set on one vCPU. (v27) One CPU is not reached by shortage: only by asking for the
platform's default size by name, in a sandbox made before the sizes changed, or on
local Docker with one CPU (0.5).

**Open: the first edit after a bring-up.** Once, 21 s after ready, an edit was answered
in 0.42 s with no word of how it went live, and the first new public answer came 32.5 s
after the request. Nobody knows why: what the daemon held during those seconds was not
captured. Once more, 45 s after ready, the first edit took 8.6 s and said "reload not
confirmed". The daemon's owner attributes that one, by reading, to the late reload watch,
which has changed since (0.2). Neither has been run again. Edits 100 s after ready were
reloads in about a second. (v28) **Run once more, in the freeze check** (`docs/speed/mcp.md`, "The freeze check
of `c8c85ed`"; run by the agent that made that check, one sample): the first edit, 11 s
after ready, was a reload in 2.6 s; the second, 46 s after ready, 2.3 s; then 1.5 and
0.8 s. The slow case did not occur. One run does not show it is gone, and nobody has
explained the 32.5 s. It stays open.

(v26) **Built since v25**: a check and a status are one exchange each with the daemon,
and `/state` and `/run` take a look by name, never a caller's shell string. 0.13 has it.
`unseal-returns-to-dev`, which v24
called planned, is dropped: nothing switches at a seal any more, so there is nothing to
return from.

### 0.4 The daemon

- **One daemon per workspace.** A daemon takes a lock file (`daemon.lock`, created
  exclusively) before it watches or serves, and holds it for its life. A second daemon from
  the same code does not start; one from newer code tells the old one to go first.
  **built**: `src/apply-client.ts`, `takeDaemonLock` and `DAEMON_LOCK_FILE`. Found by name
  in `test/workspace.test.ts`. It was added after one bring-up was found to have left more
  than one daemon watching the same workspace.
- **The daemon's plan follows the last `up`.** The daemon sorts each edit against a plan.
  That plan is the one last applied, not the one the daemon started with. An `up` that
  applies writes its arguments to `applied-up.json` and tells the running daemon
  (`POST /plan`), which loads the plan again. The daemon is not restarted for it.
  **built**: `src/applied-plan.ts`, `DaemonPlan` and `writeAppliedPlan`; `src/cli.ts`.
  (v24) **The hand-over is answered at once.** The daemon takes the new plan when the
  request arrives, and takes it once more after whatever its queue holds. It never takes it
  from behind the queue: the `up` that asks still holds the apply lock, so a queued job
  that waits for that lock would make the `up` wait for itself. `/state` says which plan
  the daemon goes by (`plan`: when it was applied and when the daemon took it). **built**:
  `src/applied-plan.ts`, `handOver`; called for `POST /plan` in `src/cli.ts`.
- **What `/state` says about the loop**: `modes[service]` (mode, why it was chosen, the
  command, the image, what was found, when a reload was last seen, a failure after an edit,
  what is being done now); `production` (the rule, and the generation being built);
  `lastLive` (how the last edit went live, per service). **built**:
  `src/workspace-server.ts`, `modesState`; `src/dev-mode.ts`, `ModeSaid`.
- **The contract.** rlocal stays TypeScript for now (decision no-rust-rewrite-now). The
  daemon's requests and `/state` are what a later daemon would serve unchanged.

### 0.5 The smallest sandbox

No sandbox of ours is 1 vCPU. The sizes are small 2 vCPU / 2 GB, medium 2 vCPU / 4 GB,
large 4 vCPU / 8 GB. **built**: `src/sandbox.ts`, `SANDBOX_SIZES`. The reason is 0.3: on one
CPU the production image is never built in the background, so every check after edits paid
for the build (**measured**: 91.6 s on 1 vCPU against 18.4 s on 2).

**measured**, one small sandbox: the background build fits in 2 GB beside running services.
**unknown**: whether a host places as many 2 vCPU forks at once as it placed 1 vCPU ones;
what it costs. **What happens when the size asked cannot be had** ((v27) rewritten to the code;
**built**, read in `src/sandbox.ts`: the two nested `try` blocks around `create(size)` in
`sandboxUp`, `smallerAfterNoRoom` and `noRoomError`; decision
smallest-sandbox-is-two-vcpu):

1. If the sandbox fails to boot ("is FAILED", "did not reach RUNNING"), the same size is
   asked once more after 10 s. A failed boot says nothing about room.
2. If the create still fails, and the error is not "please try again" or a missing
   template, there was no room. Then the small size is asked for, once, if what was asked
   is larger than small. The person is told which size was not available and which is
   asked for now.
3. If small has no room either, or small was what was asked, the start ends with a
   refusal in words: "No sandbox could be made at a size rlocal runs on ... Nothing
   smaller was asked for: rlocal does not run on 1 vCPU". It says what to do: free room
   (list and destroy this checkout's sandboxes and forks) or try again later.
4. The platform's own default size is asked for only by name, with
   `RLOCAL_SANDBOX_SIZE=default`. The refusal says so, and says what it costs: slow
   builds, and no production image built in the background.

So shortage never gives a 1 vCPU sandbox. One CPU can occur in three ways only: the
default size asked for by name; a sandbox made before the sizes changed (it is still
called small, and its forks ask for today's small: `forkResources`); and local Docker on
a machine with one CPU. v23 to v26 said here that the create fell back to the platform's
default with the words "using the default size", and called asking for small first
planned. That was the code when v23 read it. It changed before v26 was written and v26
did not read it again; the reviewer of v26 found it (h1). The platform's default is
1 vCPU / 1 GB by the decision's word, not read in the platform.

### 0.6 What a person sees in the dashboard

The sandbox serves two documents about itself: state, and changes (what the workspace
differs from its git HEAD).

- **The public copies are summaries.** The public changes document says how much changed
  and in which services. It lists no file and no diff, and says `redacted: true`.
  **built**: `src/state-feed.ts`, `publicChanges` and `publicFeed`.
- **The full copies need the stack's token.** They are served under `/_rlocal/full/` only to
  a request that carries it. **built**: `src/compose.ts`, `FULL_FEED_PREFIX`, `feedToken`
  and `caddyfile`. (v29) The token is made the first time it is asked for, and the
  router's render asks for it. Before, a first start whose build failed left the
  router's file with no token, and the full documents answered 401 until a later start.
  **built**: `src/compose.ts`, `feedToken` (it reads the token or makes it, 32 random
  bytes in a file only the owner can read). Read; the 401 was found live by the fix's
  builder, by the code's own comment.
- (v30) **The router's file carries an id, and the feed judges a front page only under
  the file its routes name.** The router takes a new file up by itself, a moment after
  it is written. Until then it serves the routes and frame headers of the file before.
  An apply used to publish the feed's routes and write the file together, so for that
  moment the feed judged the old router by the new mode: after a switch to the app's
  own headers the feed said the web service could not be framed, and that stood until
  the next probe, ten seconds later. Now:
  - The file has an id, the hash of the rest of it, answered at `/_rlocal/router-file`
    on the router's own port.
  - An apply waits, up to 15 s, for the router to serve the id of the file it wrote,
    before it says ready or live. Past the bound it says so and goes on.
  - The feed records the id with the routes. Its refresher asks a front page only of a
    router that serves that file; at once when the answers on record were asked under
    another; and after 20 s all the same.
  - The answers on record are dropped when the routes move to another file. An answer
    that came back while the routes moved is not written.
  - The bring-up's "Preview:" line is asked as the feed asks (its User-Agent, which the
    daemon's hold never holds), and once more at ready when the first answer was not
    the app's. An app that still did not answer as itself gets a line that says its
    frame policy "could not be read just now". It is never left out silently.
  **built**: `src/compose.ts`, `ROUTER_FILE_PATH`, `routerFileId` and `caddyfile`;
  `src/state-feed.ts`, `routerServing`, `routerTookUp`, `probeTurn`,
  `ROUTER_FILE_WAIT_MS`, `publish` and `refresh`; `src/cli.ts`, `apply`;
  `src/sandbox.ts`, `previewLine` and `headersOf`. Decision `router-file-id`
  (`docs/decisions.md`). Read; unit-tested (`test/preview-headers.test.ts`). The "could
  not be read" line is unit-tested only. What was seen and measured is in 0.17.
- **So the panel's Changes tab cannot list files today.** The panel reads the public
  document and holds no token (read by search in the monorepo at `6f6c85bcf0`:
  `packages/frontend/src/components/sandbox-panel/useRlocalChanges.ts` names none). It
  shows the counts.
- **Decided (the owner, 2026-12-07), being built, not shown live.** The frontend may be
  changed. Backboard hands the panel the feed token for a member of the sandbox's
  environment; the panel fetches the full document with it and lists the files; the
  per-service badges come from the summary's own per-service counts. None of this was read
  in code for this revision, and nobody has shown it live. Until it is, the tab shows
  counts only. Section 8's S6 says what a reviewer has meanwhile.
  (v25) **Seen live once since, by the panel's builder** (decision
  dashboard-bridge-sends-an-origin): the token is handed over and the Changes tab shows
  the file tree and inline diffs. It is uncommitted in the monorepo, and whether the
  origin it sends is accepted in staging and production was not checked. So: built and
  seen once on raildev, not merged.
- The agent is not affected: the MCP server asks the daemon (`/git`; `mcp/changes.ts`).
- (v24) **A view's own status call does not hang on a busy sandbox.** One look at a
  sandbox is one exec there. A sandbox that is building the production images for a check
  can take longer to answer than a view waits. So a view's look is given 6 s. Past that
  the view is answered from what the MCP server last read there; the look goes on, and the
  next call has it. With nothing read yet, the look is waited for. This is for a view
  only: an agent's own `railway_status` call looks afresh. **built**: `mcp/server.ts`,
  `VIEW_LOOK_MS` and `viewLook`. The canvas titles an old result "Snapshot" and says
  "as of <time>" (`mcp/app/canvas.html`, `dataset.asOf`); that is set for an old result
  the host hands back to a frame. **unknown**: whether an answer from a kept look is
  marked with its own time; the writer did not find where.

### 0.7 What a checkout holds about a sandbox

Round 21 (g3) found that core rule 7 and W13 said "no fact about a sandbox is owned by a
checkout", and that the code keeps three files there. This is the rule as built.

A checkout holds **pointers**. A pointer says where to look. It is never the truth about
whether a sandbox exists; the platform is asked.

| File in the checkout | What it points to | Why it is a pointer |
|---|---|---|
| `.railway/local/sandbox.raildev.json` | The sandbox and forks this checkout started; their domains, size and last `up` arguments. | Before it is reused, the platform is asked whether the sandbox still runs. **built**: `src/sandbox.ts`, `readSaved` (the file) and `stillThere` (the question). |
| `.railway/local/sandbox.raildev.destroying.json` | Sandboxes this checkout destroyed that the platform has not yet said are gone. rlocal's word for them is "destroying". | An entry is closed only when the platform no longer lists the sandbox. A question that could not be asked closes nothing. **built**: `src/sandbox.ts`, `destroyingName` and the code beside it. Seen live once: `test/reports/destroying-live.json`. |
| `.railway/local/mcp/target-<instance>.json` | Whether this MCP server last started the project locally or in a sandbox. | It only picks where a call goes. **built**: `mcp/remote.ts`, `targetFile`. |

A tool call that names no target follows these, in the order the decision
no-target-follows-the-checkouts-sandbox gives. A tool call can also name any sandbox of the
environment, and that is answered from the platform's list, not from the checkout.

What is still true: the platform's id is the identity, `Sandbox.name` is the name, the
workspace's git holds the code, the daemon holds the generation, and nothing is written to
the person's git configuration. Section 3.3's last sentence ("the checkout's records are
deleted") did not happen and is withdrawn.

### 0.8 The nine jobs and their bars

Each job is judged against what a developer already has on their own machine. A measure that
is defined by our own mechanism ("R plus the real build") is a defect in the measure.
(Decision jobs-are-judged-against-a-laptop.) Section 8 has each story beat by beat, corrected
to this.

| Job | The bar | Where it stands |
|---|---|---|
| S1 iterate | Save to live in about a second. | **built**, **measured**: 0.4 to 0.5 s median for the edit; a later verified turn 1.3 to 3.6 s through door B; ten verified edits 37 to 42 s (4 vCPU, three runs). The first edit after a check was 14 to 18 s of that. (v25) It is now a reload, 0.8 to 1.9 s (run live, 0.3); the ten verified edits have not been timed again on the board. Open: the first edit after a bring-up (0.3). (v24) Before the first edit there is the bring-up: 67.5 to 80.5 s from the ask to running and checked, broken down in 0.11. |
| S2 verify a migration n ways | (v27) A fork starts in dev mode on the code and data of the base as sealed, and what is verified in it runs beside its dev servers (0.3); an edit in a fork is as fast as in the base. The decision jobs-are-judged-against-a-laptop still says "a fork starts on the production image"; checks-run-beside-the-dev-servers corrected that, and 0.3 is what is built. | **built** (0.3). A new migration is live in 1.2 to 2.7 s (**measured**, in the base). (v27) In a fork: a source edit 4.66 s for the first, then 0.98 s (**run live**, one sitting, 0.3); a migration in a fork is not measured. (v28) The whole story on the board: 126 to 139 s, three runs (0.15). |
| S3 build | A broken save is known as fast as a good one, from the dev server's own output. Status says the dev server failed and shows its error. | **built**, **measured**: 1.3 s (0.2). |
| S4 ship | No laptop bar is faster: a ship runs on the production image by design. | **built** (0.3; 6.5). |
| S5 debug | A log line added is live in about a second. The service's output is readable at once. A failed edit does not stop a command. | **built** (0.2). The log line is a source edit: **measured** as S1. |
| S6 review | Checking out a teammate's branch costs a checkout, an install and a restart. A lockfile change should not cost a whole image build. | **built**: a manifest or lockfile change made by an edit in the sandbox is installed in the dev container. **measured**: 2.7 to 5.3 s against 53 to 71 s for the build. (v29) By an edit only (`classifyEdit`, `src/dev-mode.ts`): a start from a checkout does not install in place. It builds the image, or reuses one whose build context is the same. So a reviewer's wait for a teammate's branch is the bring-up (section 8, S6). The panel's Changes tab cannot list files yet (0.6): (v25) seen live once by its builder, not merged. |
| S7 resume | A laptop resumes in seconds. Ours is the platform's boot plus our start; the split is shown. | The platform's part is the platform's. (v27) The services come back in dev mode (0.3; read in `applyMode`, not run). Whole resumes on record, one sample each, each on the code of its day: 99.7 s and 127.2 s by name (5.3, runs 24 and 29) and 106 s after a real teardown (`docs/speed/loop.md`, "The third slot", 2026-12-06). **unknown**: how any of them splits between the platform's boot and our start, and what a resume takes since the check moved beside the dev servers; none has been run. |
| S8 local, no Railway file | The same loop as the sandbox. | **built**: the same daemon and the same dev mode run on local Docker. Unit tests only; not measured on local Docker (`docs/speed/loop.md`, "What local Docker gets"). |
| S9 n ways | As S2. | As S2. (v28) At four forks the whole story took 126 to 139 s, three runs (0.15). (v29) On the frozen commit: 120 to 143 s, three runs (0.16). **unknown**: twenty forks at 2 vCPU on one host (0.5). |

### 0.9 Round 21's findings, and where each is answered

| | Finding | Answer | Where |
|---|---|---|---|
| g1 | major: the edit loop described is not the one built | The loop as built is 0.2 and 0.3. Core rule 2, section 4.2, 5.1, 5.3, 6.5, 7.2, section 8 and W2, W19, W22 are corrected in place. | 0.2, 0.3, 0.8; each "(v22)" note in those sections |
| g2 | major: the old path described as present; a refused behaviour promised | One path and what is refused: 0.1. Section 3.1's row and "One model" paragraph, 9.2 and section 13 are rewritten in the past tense. Target `railway` is said in 0.1 and in "Words". | 0.1; 3.1; 9.2; 13 |
| g3 | minor: a checkout does hold facts about a sandbox | They are pointers; the platform is asked. Core rule 7, 3.3 and W13 are corrected. | 0.7; section 2 rule 7; 3.3; W13 |
| g4 | minor: I8 restated two ways | Section 11 takes the decision's words (agent-outside-is-door-b-only). | section 11, last paragraph |
| g5 | minor: the deletion named is wider than the deletion done | The list of what is still in the tree, and which of it is owed. | 0.1; 9.2; section 13 step 12 |
| g6 | minor: the design's own standing is out of date; one source missing | The status line; the round 19 table's d1 row and 4.4 (six of the ten conditions shown); 6.5 carries file-copy-never-merges and record-limits-named; the "Okteto" sentence no longer claims a source. | line 3; d1; 4.4; 6.5; section 1 |
| g7 | minor: sections 8 and 13 contradict 5.1 on the fork's order | S2, S9 and step 9 now say n copies of the one sealed base, under one seal. | section 8 S2, S9; section 13 step 9 |
| g8 | minor: round 20's e4 (what the harness records against what it judges) | 4.4 says "records" for the redo and the marker, which the harness does not judge, and says who read them. | 4.4 |

### 0.10 What v23 added to v22

v22 leaned on "section 0 governs" for sections it had not re-read. v23 re-read them.

| What | Where |
|---|---|
| Decisions 73 to 82 and 84 of `docs/decisions.md`, each laid against 4.4 and 5 | new section 5.5; notes in 5.1 step 2 and 5.3 |
| Section 10 (failure handling): rows for the dev loop, one daemon, the refusals; stale rows corrected | section 10 |
| Section 14: said as history, with what the architecture document still lacks | section 14 |
| Section 15 (open items): a current list first; the freeze's and the sweep's lines corrected | section 15 |
| Section 16 (production home): what the dev loop changes there and what it does not | section 16, the note at its head; 16.2, 16.3, 16.7 |
| The panel's token: decided, being built, not shown live | 0.6 |
| The size fall-back, as the code has it | 0.5 |
| The ship path, traced | 0.3 |

**Left unknown, plainly.** Whether the router holds a request the same way while a dev
server reloads as it does during a build (W22). How a resume's time splits between the
platform's boot and our start (S7). What a project with Git LFS files gets.

### 0.11 What v24 added to v23

v23 re-read sections 4.4, 5 and 16 with long lines cut short. v24 read 4.4, 5.2, 5.3 and
16.0 to 16.7 whole and corrected them in place. Each correction is marked "(v24)".

| What | Where |
|---|---|
| The seal puts every service on the production image first; what an unseal starts (v25: withdrawn, 0.12) | 4.4, first paragraph |
| The freeze as the default has been run; which conditions are in | 4.4 |
| One manifest per take: what the teardown prepare and an after-check remove | 4.4; 5.3 |
| A sealing take's manifest and after-check are the daemon's (`/seal`, `/take-check`) | 5.3 |
| A copy left for its caller's `up` is not ready, and what the daemon does if the caller died | 5.2; 16.2 |
| Workload containers are created with restart policy `no` | 5.2 |
| A copy's services start on the production images (v25: withdrawn, 0.12) | 5.2; 5.3 |
| The hand-over of a plan; a view's bounded look; a run beside a failed edit, in the tool's words | 0.4; 0.6; 0.2 |
| Where the bring-up's time goes | below |
| Section 14's list of what the architecture document lacks, cut to what is still so | section 14 |
| 16.0's figures for the daemon's share of an edit; 16.1 said as not re-read; four rows of 16.2, 16.3 and 16.5 | section 16 |

**Decisions made while v24 was written** (`docs/decisions.md`, 2026-12-07:
one-checkout-one-home, checkout-records-are-pointers, client-plans-from-the-checkouts-file,
local-env-comes-from-the-checkout, apply-lock-stays-on-the-checkout). They keep 0.7 and
16.3 as written: the checkout's records are pointers, and the plan the tools draw comes
from the Railway file in the checkout while the daemon plans from the file in the
workspace. One of them adds a line to `railway_plan` that says when the two files
differ. v24 marked it planned. (v26) It is **built**: 0.13.

**The line numbers in 4.4, 5.2, 5.3 and (v27) 6.5, and anywhere else in sections 4 to 16.** A citation there of the form `file:line` is as
the writer of that sentence read it, at the commit its `[code-NN]` tag names. The files
have moved since. The name beside it is what to search for. v24 checked that each name
it touched is still in the file; it did not re-check every line number.

**Where the bring-up's time goes** (**measured**; `docs/speed/loop.md`, its last section,
"Bring-up: where ask → running and checked goes"). That section is a measure and a
proposal. Nothing in it is built.

- The measure is S1's "ask → running on forks of production and checked", round
  `r2612070454`: door B, 4 vCPU, started from an automatic template. Three runs: 80.5,
  67.5 and 68.3 s. That is about half of the whole story (154.7, 139.0 and 143.5 s).
- The parts, in the three runs: `railway_plan` 0.6 to 0.7 s; `railway_up` until the start
  job has exited 37.7 to 37.9 s; `railway_status` 2.8 to 3.6 s; `railway_check` 37.2,
  25.3 and 25.6 s; the agent's own request 1.2 to 1.4 s.
- Inside the check, the promotion to the production images took 22.8, 14.0 and 14.1 s
  with nothing built. Inside the bring-up, `rlocal up` in the sandbox took about 12 s.
- About 12 s of the 67.5 s is the round trip's floor times the number of calls. The
  platform's and the workload's share is about 22 to 24 s in the second run.
- Five of its proposals together would be 18 to 27 s of the 67.5 s. **planned**: none is
  built, and each needs its own before and after.

Its caveats, kept: the timing-marks files it read are not in the repository. What it
splits inside the sandbox comes from one live sitting, on a later commit than the round,
on a shared host: one sample, used to split a step and never to replace the round's
figures. One floor on the scoreboard is overstated by about 4 s, by its own reading.
Nothing was run again for this revision.

### 0.12 What v25 changed in v24

| What | Where |
|---|---|
| A check runs a production set beside the dev servers; a seal promotes nothing; a fork starts in dev mode | 0.3, rewritten; 4.4; 5.1; 5.2; 5.3; 6.5; sections 8, 10 and 15 |
| A command runs in any running replica; what "not running" says | 0.2 |
| The reload line watched for until 5 s on the not-healthy path | 0.2 |
| The names of a fork's credentials are in the record as soon as the sync is staged | below |
| The panel's Changes tab: seen live once, not merged | 0.6 |
| The first edit after a bring-up: open | 0.3 |

**Three v24 sentences are withdrawn.** v24 wrote that a seal first puts every service on
the production image, that services stay on production images after an unseal, and that
a copy starts on production images. All three were true of main when v24 was written and
are false now. They are corrected where they stand.

**0.11's bring-up figures are older than this model.** The 22.8, 14.0 and 14.1 s for "the
promotion" inside a check were the switch in place. With the set beside, the same step
was 11.5 to 16.9 s in the two sittings of 0.3, on a smaller sandbox. The bring-up as a
whole has not been measured again.

**A fork's credentials.** A forked volume's data was created with credentials. Their
names, never their values, are written to the checkout's record of the sandbox when the
sync says "staged", not when the bring-up ends. So a status asked while the bring-up
still runs can name them. **built**: `src/sandbox.ts`, `recordCredentialNames` and
`lacksCredentialNames`. Read, not run for this revision.

### 0.13 What v26 changed in v25

What 0.3 called planned is on main. Marks as before; "run live" names who ran it.

- **A `railway_check` is one exchange with the daemon.** One `/run` with `check` and
  `look: "containers"`. The reply carries the verdict, the daemon's own look at the
  containers (`look`), the repository's facts and the check's standing (`git`), how long
  the whole check took in the daemon (`checkMs`), and for each probe row when its answer
  was in (`ms`). Before, a check was `/wait`, `/run`, an exec and `/git`. **built**:
  `src/workspace-server.ts`, the `/run` reply and `lookNamed`; `src/check.ts`;
  `mcp/server.ts`.
- **A `railway_status` asks `/state` once**, with the look and the git facts beside the
  state. The first answer from a sandbox's daemon is given 10 s, because the connection
  has to be opened; each later one 4 s. Past the bound the status falls back to an exec
  in the sandbox and says so in a line, with the bound it used. It also keeps the exec
  while a start is still running. A view never asks the daemon this way (0.6).
  **built**: `mcp/server.ts`, `STATE_FIRST_MS`, `STATE_LOOK_MS` and `stateBound`. The
  result says which was used (`lookedBy`: `daemon` or `exec`).
- **A look is a name.** `/state` and `/run` take `look: "containers"`. The command behind
  the name is the daemon's own, kept in one place, and the MCP server's exec uses the
  same text. A name the daemon does not know is refused in words and nothing is run.
  `/state` stays a read. **built**: `src/docker.ts`, `LOOKS`; `src/workspace-server.ts`,
  `lookNamed`.
- **`railway_plan` says one line when the sandbox's Railway file differs from the
  checkout's** (decision client-plans-from-the-checkouts-file). It adds no request: the
  plan's one `/git` request also asks for the sandbox's diff of that file against the
  commit it was seeded from, and the checkout's own diff against that commit is compared
  with it. Nothing is said when it cannot be told. **built**: `mcp/changes.ts`,
  `fileDiffers` and `PLAN_FILE_DIFFERS`; `mcp/server.ts`, `checkoutDiff`.

**Run live, by the tools' owner, before `beside` was merged** (`docs/speed/mcp.md`, "A
check and a status are one exchange with the daemon each"; `test/mcp/exchanges-live.ts`,
38 of 38): one large sandbox, 4 vCPU; the old server and the new asked the same things in
turn, four rounds; the host was loaded by other runs.

| Call | Before | After |
|---|---|---|
| `railway_check`, a repeat check asked fresh | `/wait`, `/run`, `/git` and one exec; median 14.2 s | `/run`, no exec; median 8.6 s |
| `railway_status` | `/git`, `/state` twice and one exec; median 4.5 s | `/state`, no exec; median 1.6 s |

- The two pictures were the same: the daemon's look and the exec's gave the same
  containers and states, and the status text was the same word for word.
- A shell string sent as a look was refused and was not run.
- The plan's line was not said with the same file on both sides, and was said once the
  file was changed in the sandbox only.
- Not measured: a check right after an edit. The 10 s first bound was added after the
  run; unit only.
- **The caveat.** That run was of a sandbox whose checks switched modes in place. Nothing
  has been run live since the two were merged together: **unknown** what the figures are
  with the production set beside the dev servers. (v28) **That check has run** (`docs/speed/mcp.md`,
  "The freeze check of `c8c85ed`"; by the agent that made the check; a large sandbox,
  4 vCPU; one sample of each, so each figure is what happened once): a check right after
  an edit took 22.1 s in one exchange and no exec, of which 14.2 s was the production
  set coming up and 6.0 s the probes; the same check again 1.2 s, from the record; a
  status 1.3 s by one `/state`; the first status of a new server process 3.9 s, by the
  daemon, inside the 10 s bound; time to ready 40.4 s; a fork listed ready 40.2 s after
  the fork call returned ((v29) v28 said "after it was asked"; the call itself took
  3.6 s, so 43.8 s from the ask), and its first edit a reload in 0.8 s. So the sentence above is no longer
  so: these are figures with the set beside. The four-round comparison has not been
  repeated.

**The pages rule is stricter than it now needs to be.** A check also fetches the preview
pages from the machine the MCP server runs on. They are asked while the check runs only
when the server last saw that sandbox end a check with nothing changed since, under five
minutes ago; and the early answers stand only by the daemon's word (`unchangedMs` longer
than the wait, no promotion in the reply, every page answered by the checked generation).
Otherwise they are asked again after the verdict. So in practice the pages overlap only a
repeat fresh check. The rule was written when a check restarted the services. It no
longer does (0.3), so the pages could go out beside every check, the one after an edit
included. The rule is still correct. It has not been loosened: that needs its own live
run. **built**: `mcp/pages.ts`, `standingPages`; `mcp/server.ts`, `onProduction`.

(v29) **Pages asked after a check are asked until what serves them has settled.** Found
live in a real thread: a check that had just built an image and started the set asked
eleven pages at once, right after its verdict. None answered in 20 s, the result led
with a failed page, and the same address answered 200 a moment later. Now:

- At most four pages are asked at a time.
- A page that gives no answer, or a gateway's 502, 503 or 504, is asked again: after
  2 s, then 4 s, then every 8 s, until 60 s from the first ask. What it says last is its
  result, with how many times it was asked and over how long.
- A page that answered only when asked again is listed as slow, not as failed: "slow
  while the sandbox was busy, not failing".
- A 500 is the service's own answer. It is not asked again.
- A page that fails is a failed check, except where the tool could not read which
  services the sandbox runs: there the pages are listed and not judged. It is counted
  with the other failures in the words, the structured result and the trace. Where the
  result draws a frame, its verdict begins "Not verified". (v30, round 24's j4: v29 did
  not give the exception, and said the verdict string of every result. The workspace
  reply's `check` gets the count and the failure lines and no verdict string.)

The rule above, for pages asked while the check runs, is unchanged. **built**:
`mcp/pages.ts`, `requestSettled`, `SETTLE_MS`, `PAGES_AT_ONCE`, `unsettled`,
`pageEvidence` and `recordPages`; `mcp/server.ts`, `traceOf`. Read; unit-tested
(`test/mcp/tools.test.ts`); the writer did not see it live.

**What a check's length is made of** (**run live**, the same run; the daemon's own stamps,
four checks): health and routes are in within 0.15 s; the thirteen reference rows by 2.3
to 5.7 s; the two isolation rows last, by 5.7 to 6.8 s; the whole check 6.6 to 8.2 s in
the daemon. Nothing is made faster yet: **planned**, isolation first.

### 0.14 What v27 changed in v26: round 22's findings

Round 22 (`docs/design/workspace-review.md`, "Review of v26") found 1 major and 10
minor. h11 is words in the code and is not this document's to fix.

| | Finding | Answer | Where |
|---|---|---|---|
| h1 | major: the size fall-back said is not the code's | Rewritten to the code: once more after a failed boot; then small once; then a refusal in words; the default only by name. When one CPU can occur at all is said | 0.5; 0.3; section 10's row; section 15 |
| h2 | 4.2 and 4.4 still stated the withdrawn model | Both reworded to 0.3; the status line no longer says every sentence was caught | 4.2, "Applied is not verified"; 4.4, the pre-deploy paragraph; line 3 |
| h3 | section 0 disagreed with itself about a fork | S2's bar says a fork starts in dev mode; the fork's edit figures are given, and a migration in a fork is said as not measured | 0.8, S2; section 15 |
| h4 | a worst case understated | The maxima as `docs/speed/loop.md` has them, with which sitting | 0.2 |
| h5 | old sums around section 8 and in 7.4 | Each marked as from before the dev loop, with the measured figure beside it; the broken sentence mended | section 8's opening; 7.4 |
| h6 | S6 and S7 thin | S6 has the beat for a teammate's branch, with what is not built; S7's ready beat says dev mode, and 0.8 gives the whole resumes on record and says the split is unknown | section 8, S6 and S7; 0.8 |
| h7 | LFS and submodules said as carried | 7.1, 9.2 and W18 corrected to 0.1 | 7.1; 9.2; section 11 |
| h8 | present tense for things not built | The bare clone and `rlocal forget` said as designed, not built; the panel's reading with a token said as seen live once and uncommitted | 3.1; 3.2; 9.5; 16 |
| h9 | the tail's standing | The tail points at the status line and gives the rounds since | "Design review" |
| h10 | leftovers, and one unsaid case | Each corrected where it stands; what an automatic template holds of a production set is traced in code and said, with what is still unknown | 5.1; 5.2; 5.3; 7.1; 7.4; 4.6; 16.5; 4.2; 0.11 |

**How v27 was read.** The reviewer's h2 was what search had missed. So sections 4 to 16
were read whole, line by line, by four readers who first read section 0: section 4;
section 5; sections 6 and 7; sections 8 to 16 and the tail. Each reported the line, the
sentence and what it contradicts. The writer checked the code behind each correction that
names code, by opening the file at the name, and marks it "read". Nothing was run. The
older lists of section 15 and the history of earlier rounds were skimmed, not read.

**What that reading found beyond the review**, each corrected where it stands:

- Things said in the present that are not built: `rlocal sandbox open`;
  `railway_open --terminal`; `RLOCAL_WAIT` and an `rlocal wait` command; a write over
  64 KiB sent as a file; an automatic template saved after the first open through door
  A; a status that lists and marks dead environments; an import into a running sandbox.
- Things said as not built or not run that are: the daemon's settle at its start; the
  turn read from the host's own state, and gate 6c's rerun; the session started again
  on a later call; the hash required on an edit; a fork of a fork.
- The stopping seal described as the seal in 4.3, 4.4, 5.1 and 5.2, where the freeze is
  the default.
- Figures from before the dev loop given as current in 5.1, 5.3, 6.7, 16.0 and section
  8's opening.

**Not settled by reading; unknown, each said where it stands:**

- What Docker does with a production set carried on an automatic template between the
  boot and the daemon removing it; and whether a check asked during an automatic save
  makes the save be taken again (5.3). (v30) A start from an automatic template now
  drops the set's files from the state directory before anything reads them (0.17).
  What Docker does with the set's containers in that time is still unknown.
- What becomes of a background production build in flight when a seal is asked (4.4).
- Whether the teardown prepare removes a production set's containers (4.4).
- What the router does with a request while the base is frozen for a fork (5.1), and
  while a dev server reloads or a service restarts on an edit (4.2; 0.10).
- With whose addresses the daemon starts a copy's services after the linger (5.2).
  (v30) For a fork, and for a start from a named save or a capture, the copy's own
  addresses are now written into its state and its handed plan before its daemon starts
  (0.17). Unit-tested only; not seen live, so the question stays open until it is.

**Words in the code that the design contradicts**, beside round 22's h11 and like it not
this document's to fix: the local-change note (`localChangeNote`, `mcp/workspace.ts`)
told the agent the changes "can be brought in: import them into the sandbox, then merge
there". No import into a running sandbox is built (7.3). (v28) Corrected in the code
since, with the two other places that promised one; and h11's `WATCH_REFUSED` and
`productionQuiet` are reworded (0.3).

### 0.15 What v28 added to v27

v28 is the last revision before the review. It adds what landed on main after v27 and
changes nothing else, except eight one-line leftovers of v27.

| What | Where |
|---|---|
| pnpm installs in place; the lockfile left behind is said; another manager's lockfile is a build | 0.2 |
| `RLOCAL_MODE` named; the daemon's and the CLI's reworded sentences | 0.3 |
| The tools promise no import into a running sandbox | 7.3; 6.5; section 8, S4 and S6; 0.14 |
| The freeze check's figures; the first edit after a bring-up, still open | 0.13; 0.3 |
| The boards on the merged tree; the whole app on small and on large | below; 0.8 |
| The data line after a start from an automatic template | below |

**The boards on the merged tree** (**run** by the bench's owner; read in
`test/reports/bench-boards.json`, the rounds whose notes say "src and mcp of main
`f97604d`"; door B; three runs each):

- **S2**, three forks: the whole story 126.2, 135.3 and 138.8 s. Three forks asked for
  to all three online: 46.6 to 53.7 s. The edit in the surviving fork after one is kept:
  2.3 to 3.5 s, a reload. In the round before the check moved beside, the same edit
  took 15.3 and 28.6 s and the story 199 to 300 s (two runs, one of them failed).
  (v29) These rounds are of `f97604d`, not of the commit that was frozen for review.
  The boards on the frozen commit are in 0.16.
- **S9** at four forks: the whole story 125.7, 132.4 and 139.3 s. Four forks online in
  45.8 to 55.5 s; the sweep's four verdicts in 19.0 to 22.6 s; the survivor's edit 3.7
  to 5.2 s. Twelve and twenty forks have not been run: **unknown** (0.8).
- **The whole app on small and on large.** As the bench's owner reported it to the
  coordinator: the whole app fits on a small sandbox, with 979 MB the least memory
  free; the first check took 82 s on small and 51 s on large, most of it the first
  production builds. The writer did not find these written in `docs/speed/` or in the
  report, so they are quoted as reported, not read. (v29) They are written now, in three
  report files, and 0.16 gives them as read there.

**The data line after a start from an automatic template** (**built**; read in
`mcp/model.ts`, `describeSandbox`, and `src/sandbox.ts`, the record's
`environmentData`). A start from an automatic template forks the environment's volumes
as they are now; nothing of the data is the template's. The line used to say the data
was "saved in template ... not the environment's rows now". The data was always right
and the words understated it. The line now says a fork of the environment's volume "as
it was when this sandbox was created". A start from a named save, which carries its own
data, keeps the older words. Unit-tested (`test/mcp.test.ts`); not seen live by the
writer.

**The local data line** (**built**; read in `mcp/server.ts`, `dataLine`): a named volume
is called "NEW EMPTY" only when it was looked for on this machine and is not there. One
that exists is said to be this machine's own, kept between runs, and not said to be
empty. Where nobody looked, neither is claimed.

### 0.16 What v29 changed in v28

Round 23 passed v28 at `ab9a8b6` with three minor findings. v29 answers them and adds
what the third code round changed in behaviour. Nothing else is changed. The document
then described main at `fb849eb` ((v30) now `8419664`, 0.17).

| What | Where |
|---|---|
| i1: install in place is an edit's, not a start's; S6's wait is the bring-up alone | 0.8, S6; section 8, S6 |
| i2: the whole-app figures, now read in three report files | below; 0.15; 0.3; section 15 |
| i3: the not-merged words are in `describeShip`, `mcp/workspace.ts`; the fork was ready 40.2 s after the fork call returned | 7.3; 0.13 |
| The set is of the plan in force; a set with a service not healthy is kept and checked; a set that cannot start still asks isolation; a dead reference fails the start in 30 s | 0.3; section 10 |
| `railway_edit` carries the sentence about the lockfile left behind | 0.2 |
| Pages after a check: four at a time, asked again for up to 60 s, slow listed and not failed, a failed page a failed check | 0.13 |
| The feed token is made at the router's render | 0.6 |
| `railway_up` says how the start will begin, by the start's own decision | below |
| The lean status rows say how each fork differs | below |
| The boards on the frozen commit | below; 0.8, S9 |

**`railway_up` says how the start will begin** (**built**; read in `mcp/remote.ts`,
`startChoice` and `automaticOf`, and `mcp/server.ts`, `passedBySaves`). The note in the
start's answer used to guess. It now asks the rule the start itself applies
(`chooseStart`, `src/sandbox.ts`) over the same list of saves. From an automatic
template it names the template, and says the code is this checkout's, put in fresh, and
what the data is. It says "builds from nothing" only when that is the decision. It
promises no image: which images are reused is found by the apply. The list is waited
for 1.5 s; when it was not read in time the note claims neither, and says
`railway_status` tells how the start began. Unit-tested (`test/mcp/tools.test.ts`); not
seen live by the writer.

**The lean status rows say how each fork differs** (**built**; read in `mcp/model.ts`,
the structured `forks` rows and `describeForks`). A status that draws no frame used to
say what sets a fork apart in words only. Each row of the structured result now carries
`differs` (its code against the base's, and its data), with `forksReadAt`, the time the
tree was read. In the words, what every fork shares is said once. Read; not seen live by
the writer.

**The boards on the frozen commit** (**run** by the bench's owner; read in
`test/reports/bench-boards.json`, the three rounds whose notes say "on the frozen commit
`ab9a8b6`"; door B; three runs each; every run passed). These are of `ab9a8b6`, before
the third code round. Nothing in that file is of `fb849eb`.

- **S1**: the whole story 135.6, 144.8 and 139.5 s. Time to ready 68.6 to 73.7 s. Ten
  verified edits took 30.4 to 37.1 s together. One edit to the api 4.0 to 7.7 s, to the
  web 4.4 to 5.6 s, a migration 2.3 to 4.8 s.
- **S2**, three forks: the whole story 145.6, 152.6 and 191.3 s. Three forks online in
  54.7 to 65.8 s. The edit in the surviving fork 2.4 to 3.0 s. These are slower than the
  rounds of `f97604d` in 0.15 (126 to 139 s). (v30, round 24's j3: v29 said the file
  does not say why and offered the host's load. The file says where.) By the file's
  steps, round `r2612070848` against `r2612070735`: in the second run the fixes run in
  the three forks took 32.3 s against 3.9 s, 28 s of that run's 191.3 s; the forks were
  online 8 to 12 s later (54.7 to 65.8 s against 46.6 to 53.7 s); and the bring-up was
  6 to 10 s longer in two runs. Why is not known: nothing in the file ties it to the
  code between the two commits or to the host.
- **S9** at four forks: the whole story 119.8, 139.7 and 142.6 s. Four forks online in
  46.5 to 54.7 s; the sweep's four verdicts in 18.7 to 23.6 s; the next edit 2.1 to
  2.8 s. Twelve and twenty forks are still not run: **unknown**.

**The whole app on small and on large** (**run** by the bench's owner, one run each;
read in `test/reports/whole-app-small.json`, `whole-app-large.json` and
`whole-app-small-cold.json`; door B; the whole app with nothing left out, the database
forked; the code of `c8c85ed`). Each figure is what happened once.

| | Small, from an automatic template | Large, from an automatic template | Small, from nothing |
|---|---|---|---|
| Memory in the sandbox | 2,259 MB | 7,891 MB | 2,259 MB |
| Time to ready | 84.5 s | 67.3 s | 484.0 s, of which the builds 318.2 s |
| First check after an edit | 82.0 s, of which the set 63.3 s | 51.3 s, of which the set 37.5 s | 108.4 s, of which the set 81.0 s |
| The same check again | 11.4 s | 1.7 s | 2.5 s |
| The edit after the checks | 1.5 s, a reload | 1.8 s, a reload | 3.4 s, a reload |
| Least memory free | 979 MB | 5,141 MB | 781 MB |
| Killed for memory | nothing | nothing | nothing |

- In each first check the web and the api images were built and the worker's was
  reused. That is most of the set's time.
- So the whole app fits on a small sandbox with the set up beside the dev servers:
  the least free was 781 MB of 2,259 MB, in the run from nothing, during the first
  check.
- The repeat check on small took 11.4 s where the others took about 2 s. The file does
  not say why.
- v28 gave 979 MB, 82 s and 51 s as reported. They are as the files have them.
- Not run: the whole app on one vCPU; more than one run of each.

### 0.17 What v30 changed in v29

Round 24 passed v29 with four minor findings. v30 answers them and adds what the fourth
code round changed in behaviour (`fb849eb..8419664` on main: the merges and the code,
read whole in `src/` and `mcp/`). Nothing else is changed. The document now describes
main at `8419664`. The writer ran nothing live; each fact below says who did.

| What | Where |
|---|---|
| j1: the 30 s rule's two figures are on no record, and are no longer given as figures | 0.3 |
| j2: every `up` that applies takes the set down, not only one with another slice | 0.3 |
| j3: where S2's slower round lost its time, by the file's steps; the cause unknown | 0.16 |
| j4: pages listed and not judged where the services could not be read; the verdict string is the frame's; the hand-over note | 0.13; below |
| A start from a template keeps the disk for its built images only (automatic) or with this sandbox's addresses (named save, capture, fork) | below; 5.3; section 10 |
| A check fails a code service whose image is not built from the workspace as it is; "cannot tell" fails | 0.3; section 10 |
| No automatic template from a sandbox that runs such an image | below; 5.3 |
| An edit's reply: "does not reach it"; "Written, not building" under a save's hold | below; 0.2 |
| The router's file has an id; an apply waits for it; the feed drops its answers when the routes move | 0.6 |
| A fork has a row from the moment it is asked for | below |
| Replies say the work is in the sandbox and leaves by `railway_ship`; idle and capture sentences; named saves lead | below |

**A start from a template** (**built**; read in `src/sandbox.ts`, `TEMPLATE_RECORDS`,
`templateRecordsShell` and the `templateDisk` option of `bringUp`). The rule: nothing
another bring-up recorded decides what this one runs. Found live: a template's disk
whose earlier bring-up had forked a volume made a later start run the image the
environment deployed, in place of a build of the code in the sandbox. The records on
the disk are now settled after the disk is checked and before the daemon is started or
anything is planned.

- **An automatic template** is kept for its built images and nothing else. Dropped from
  its disk: the plan the daemon was last handed; the link to an environment and its
  snapshot; the dev commands another tree proved; the feed's record of routes and
  probes; the record of what was verified there; the production set's files. Dropped
  from its state: the environment, the image decisions, the slice and the start
  timeout. The bring-up says "the template's disk is kept for its built images only",
  with how many records it dropped. Each image is used only where its build record
  matches the code in the sandbox.
- **A named save, a capture and a fork's base** keep all of those: they are the work
  that was saved. Only the addresses and the frame origins are replaced with this
  sandbox's own, in the state and in the plan the daemon was last handed, before the
  daemon starts.
- **Kept on both**: the build records and their images, the generated secrets and
  ports, the hold port and the feed's token.
- If the step says nothing, the bring-up says the records "could not be settled" and
  goes on. It never fails the start.

Unit-tested (`test/sandbox.test.ts`). That a fork's addresses are its own before its
daemon starts is **unit-tested only**. **Measured by the daemon's owner**, on raildev,
on a host shared with other runs, as reported to the coordinator and found in no file
by the writer: a commit that cannot build, started from a template, now fails at Build
in 58 s. Before, the same start said "Ready in 20.6s", on the wrong image.

**No automatic template from a sandbox that runs an image it did not build**
(**built**; read in `src/sandbox.ts`, `automaticSaveRefused` and `sandboxSaveHeld`;
`src/workspace-server.ts`, the route `/images`; `src/cli.ts`, `imagesOfTree`). Before
the automatic save takes the disk it asks the daemon, of every code service, whether
the image it runs is built from the workspace. One service on another image, one
record that does not match, or a daemon that does not answer in 30 s: no template is
saved, and one line says why ("No automatic template was saved from sandbox ..."). For
this question a dev server's image passes while nothing that forces a build has changed
since it was built. Unit-tested (`test/sandbox.test.ts`, `test/workspace.test.ts`); not
run by the writer.

**What an edit's reply says in two more cases** (**built**).

- **"This edit does not reach it."** An edit to a service whose image is not made from
  this workspace used to be answered "<service> is rebuilt for it". Nothing rebuilds
  such a service. The reply now says "<service>: this edit does not reach it: it runs an
  image that is not built from this workspace, and nothing here rebuilds it". Read in
  `src/workspace-server.ts`, `NOT_REACHED`, and `mcp/workspace.ts`, `describeModes`.
  Found live, by the code's own comment; unit-tested (`test/workspace.test.ts`).
- **"Written, not building."** While the automatic save holds the sandbox, an edit
  starts nothing. The files are written, and a dev server takes them from the mounted
  tree by itself. The reply used to read as "building" for as long as the hold ran (34 s
  once, with the dev server reloaded in one). It now carries the hold, and the tool
  says: "Written, not building: a dev server reloads by itself from the file, and the
  public address holds clients that are not browsers until the <holder> ends ...; a
  build, if this edit needs one, starts then." Read in `src/workspace-server.ts`, the
  edit's `hold`, and `mcp/workspace.ts`, `describeEdit`. The sentence is **unit-tested
  only** (`test/workspace.test.ts`).

**The router's file and the feed** (0.6 has the rule). **Seen** by the framing's
builder, in a sandbox on `63c5871`, by the decision's own account: over four switches of
the preview headers, the routes were published 1.1 to 1.5 s before the file was written,
the router reloaded within a second of the write, and the answer of the mode before
stood in the feed for 2 to 4 s after READY. **Measured by the same builder**, as
reported to the coordinator and found in no file by the writer: states in which the
feed and the router contradicted each other, 13 on `63c5871` and 0 on `e37f1c7`, over
five rounds per mode. Not covered by that decision, by its own word: a template's disk
that carries another bring-up's frame origins. The paragraph above on templates is what
covers it.

**A fork has a row from the moment it is asked for** (**built**; read in
`mcp/remote.ts`, `startFork`, `askedNotSeen` and `forkTree`; `mcp/app/canvas.html`;
`mcp/server.ts`, `traceOf`). Seen in a real thread: the fork tree was drawn with the
base alone while the forks came up, and a frame handed a tree with no fork row asked no
more.

- The names asked for are written on the fork job's record when the job is started.
  Until the job writes its own progress, each has a row that says "asked for: the fork
  job is starting". A name left by a job that died is not shown.
- The frame `railway_fork` opened asks again for two minutes while its tree has no fork
  row. This guard is **unit-tested only** (`test/mcp/tools.test.ts`).
- The trace records how many fork rows a result's tree held.

Unit-tested (`test/mcp/tools.test.ts`); not seen live by the writer.

**Words that changed** (**built**; read in `mcp/workspace.ts`, `mcp/remote.ts` and
`mcp/server.ts`; not seen live by the writer).

- **Where the work is.** After an edit in the sandbox, and in a status, the note on the
  old copy on this machine now says: do not write the change here; the work is in the
  sandbox, on its branch, and leaves it by `railway_ship` when the person says so
  (`behindAfterEdit`, `behindInStatus`, `workIsThere`). The note on local changes says
  the same, and tells the person's way (commit, start a new sandbox) from the agent's
  (make the edit in the sandbox) (`localChangeNote`). Seen in real threads: the agent
  wrote the sandbox's fix into the checkout by hand.
- **Idle and capture.** The replies give only figures the code holds. A sandbox
  "removes itself when idle (this server asks for <n> idle minutes when it creates
  one)"; it is no longer said to go "after two idle hours" or within a multiple of its
  timeout. Of a sandbox that is gone, status says the platform captured its disk and
  `resume` carries on from it; how long a capture is kept is said as a reading, "7 days
  by rlocal's reading" (`idledOut`, `idleAsked`, `CAPTURE_KEPT`).
- **Named saves lead.** A disk the platform captured when a sandbox was removed is not a
  save anyone named. It no longer leads the listing or is offered as "its newest own
  save". Captures are listed apart, the latest three, each with the `resume` that
  carries on from it (`isTeardownCapture`, `ownSaveLead`, `describeSaves`,
  `passedBySaves`).
- (round 24's j4, third part) **The hand-over note**, changed in the third round and
  not listed in 0.16: its last check is "a copy of the last verified record as it was
  read at <time> ... the note is not updated afterwards" (`handoverNote`, `mcp/open.ts`).

## History of earlier rounds (v21 and before)

Everything from here to "Words" was written for v21 and earlier versions. It is kept as the record. It is not the standing of this file: the status line and section 0 are.

v21's own status line read: "v21, proposed 2026-12-06. Replaces v20, which did not pass review (round 19, `7cb3555`: 0 blocker, 1 major, 4 minor). The last version to pass review is v16 (round 16, `97a7862`)." It then passed round 20.

**A further pass on v21, 2026-12-06, before its review** (the version stays v21). Read
since `442f324`, first-hand, nothing run, every commit that touches `src/` or `mcp/` up to
`f1edae3`: `d6f573c` (the record answers a repeat only with every service healthy now and
no agent host registered; two wordings made true; 6.5) and `f1edae3` (a ship asked from
inside has the person's machine look at production; 6.5). There is no other. One decision
since: record-repeat-needs-health-and-no-host. **Seen live since, and raised below from
"owed" to "seen once"** (the owners' reports, read, not re-run): a check run by the
sandbox's own daemon, and a merge by a ship relayed from inside (door A, the ship story,
run 3, 44 of 44, `a6113d1`, tree `15868ff`); a sweep's "reused" line (door B, the
try-it-n-ways story, run 2, 51 of 51, `e16e27e`, tools at `90eadb8`). With these every
story is green through both doors by the owners' reports. **Still not seen live**: the
last-check rule of `a57422b` and `d6f573c` in any part (both green runs were on trees
before `a57422b`), a check asked from the laptop and run by the daemon, and everything
else the lists below call owed. Where a sentence below says "in flight" or "no report at
`442f324`" of those two runs, this note is the later word; the sentences that named them
are corrected in place.

**What changed in v21.** v21 answers the review of v20 (`docs/design/workspace-review.md`,
"Review of v20 (round 19)", `7cb3555`) and carries the decisions made on it
(`docs/decisions.md`: verified-is-the-last-check; hosted-ship-needs-a-person, which
hosted-ship-follows-destructive-rule then replaces). Every finding of round 18 is closed
by the reviewer's own reading of the code; round 19's major is new ground. A short pass
again: sections keep their numbers.

`[code-21]` is the reading of this repository at `442f324`, first-hand, nothing run. Every
commit of `a79506d..442f324` that touches `src/` or `mcp/` was read by `git show`, and the
lines cited were read in the files at `442f324`: `90eadb8` (the sweep tries its measure
before any fork, and reuses unused forks; 9.4), `41e0b34` (the guard for the plan last applied; the unnamed manifest
said and retried; 5.2), `a57422b` (verified is the last check's answer; 6.5), `362b526`
(`nameChecked` asks the platform's list first; 5.3 point 5; its harness half is the
sweep's ten conditions, 4.4), `442f324` (ship's two refusals in words; 6.5). There is no
other. "Unit" is by each commit's own account; the writer ran no test. Two reports were
not there at `442f324` and are there now: door A's third ship run and door B's second
try-it-n-ways run (the further pass, above). Read in the platform's monorepo at `6f6c85bcf0`, by
the writer, for d3: the three Backboard passages the decision cites (16.2).

**Round 19 findings.**

| | What the design now says | Commit | How it is known |
|---|---|---|---|
| c1 | **Verified is the last check's answer, not the last pass** (verified-is-the-last-check; 6.5). A real check that fails withdraws an earlier pass, and ship refuses in words. The record answers a repeated check only while, since it was written, no `/run` command started, ended or is running and no workload container died, started or restarted. The record names its sandbox; on a copy it is said as the source's, answers no check there and lets no ship go: a copy checks for itself first. Since the further pass: only with every service healthy now and no agent host registered (record-repeat-needs-health-and-no-host). The daemon's own further choices, and the one limit that stays, are listed in 6.5. | `a57422b`, `442f324`, `d6f573c` | read, unit. **Not seen live, any part.** |
| d1 | **seal-freeze-3 is decided, not shown.** 4.4 lists the reviewer's ten things as the conditions under which it is called shown, and who runs which: the sweep harness 1, 2, 3, 5, 6, 7; the daemon owner's live slot 4, 8, 9, 10. The harness records and checks its six (`362b526`). | `362b526` (the harness) | read at v21. **(v22)** Since then six of the ten are shown: 1, 2, 3, 5, 6 and 7, by the sweep's run 30-A (decision seal-freeze-shown-so-far). 4, 8, 9 and 10 are still owed. So the freeze is "decided, shown in part" |
| d2 | `nameChecked` no longer decides "nothing under the name" by an error's words: it asks the platform's list first. One exact message is still read, for one race. Its first live success is owed (5.3 point 5; section 10). | `362b526` | read, unit; not seen live |
| d3 | A hosted ship's merge is gated exactly as Backboard already gates a destructive tool, with no rule of its own (hosted-ship-follows-destructive-rule). 16.2's cell, 16.3's row and 6.5's host sentence are rewritten to it. | none: **decided, not built** | the Backboard lines read by the writer |
| d4 | Both defects v20 called "being fixed" are fixed: the guard is asked for the plan last applied; a failed write of the daemon's id is said in `/state.manifestUnnamed` and tried again at every settle (5.2). What is weaker meanwhile, and what is still not shown live, is said there. | `41e0b34` | read, unit; not seen live |

**The reviewer's note under its first question, kept** (5.1): a fork request the platform
never answered is counted as taken after its look, so the after-check can run while the
platform is still making a copy nobody will be handed. The rule holds, since that copy is
never handed over; what is left is a sandbox left behind. The sweep counts them
(`leftBehind`, `test/harness/sweep-facts.ts:113`; `362b526`; not run).

**The live legs owed, by the reviewer's table of round 19**: guard-at-start and its retry;
a capture read as a crash image; the freeze taken as the default (the ten conditions);
every check of a sandbox run by its daemon, asked from the laptop; `nameChecked`'s success
path, once; a check answered from the record, on the new rule; and, owed to W23 and not to
a pass, a merge by a relayed ship. None had run at `442f324`. **Since, seen once**: the
merge by a relayed ship, and a check run by the sandbox's own daemon, asked from inside
(the further pass, above). The rest have not run.

**What changed in v20.** v20 answered the review of v19 (`docs/design/workspace-review.md`,
"Review of v19 (round 18)", `9b50a1e`) and carries the decisions made on it and since
(`docs/decisions.md`: capture-one-take, fork-copies-together, ready-data-unknown,
named-save-never-neither, home-is-where-you-run, seal-freeze-3, guard-at-start; and two made
and built while this was written, ship-confirmation-one-rule and data-line-says-when, which
6.5 and 5.1 state, unit only). It is a short pass: sections keep their numbers, and
only what the findings and the new commits require is changed.

`[code-20]` is the reading of this repository at `a79506d`, first-hand, nothing run: every
commit of `ae2c7b5..a79506d` that touches `src/` or `mcp/` was read by `git show`, and the
lines cited were read in the files at `46e12cc` (`a79506d` changes only `mcp/` after it,
and its lines are cited from its own diff). They are, in order: `396f892`, `699a780`,
`f97dbc0`, `7cb4234`, `4dbb3ed`, `e521b30`, `446084f`, `30c42d6`, `48de9bc`, `689b5fe`,
`a484c79`, `e7f683e`, `7f95542`, `dc8f273`, `4a68b34`, `1fd53f5`, `884e9f9`, `47e3f94`,
`2f2f619`, `d42da5d`, `a79506d`. Each is placed in the text below. The working tree held
other owners' uncommitted changes to `mcp/`; nothing is cited from them. Four commits the tools' owner
names are ancestors of v19's own commit and are placed too: `4655cb4`, `9551b09`
(whose save), `4e3c199` (ship's closing lines), `5243c5d` (turns at a save, tool servers;
finding b4). "Unit" means unit-tested by the commit's own account; the writer ran no
test. The reports read whole: `test/reports/seal-freeze-live.json` (`1b200c0`), and the
story reports `s2-door-a.json`, `s9-door-a.json`, `s4-door-a.run1.json`,
`s4-door-a.run2.json` (`f020c95`), `s2-door-b.json`, `s4-door-b.json`, `s7-door-b.json`,
with their write-up in `docs/speed/door-a.md` (4a), `docs/speed/loop.md` (section 15, the
last three parts) and `docs/speed/mcp.md` (8.4, 8.12).

**Round 18 findings.** One row a finding. "Unit" and "seen live" are as defined above;
where a row says both, the text says which part is which.

| | What the design now says | Commit | How it is known |
|---|---|---|---|
| a1 | **A manifest vouches for one take** (capture-one-take; 5.3 point 6). The source's after-check removes the manifest from the live disk. A resume from a teardown capture passes only on a closed manifest whose first line is `save <id> capture`, for the sandbox the platform says the capture is of; then any vouched tree holding a file newer than the mark is a crash image for that tree. The pass line says what was and was not checked. What is detected and what is not is written in the reviewer's words. | `396f892`; the prepare's side `689b5fe` | read, unit. Seen live: the vouched case, twice (`seal-freeze-live.json`). **The crash-image cases: unit only.** |
| a2 | **n forks are n copies of the one sealed base, under one seal, with one after-check on the base** (fork-copies-together; 5.1). That is the default. The chain is behind `RLOCAL_FORKS_CHAIN=1`, and there the first fork's vouched trees are checked against the mark it inherited, after the last sibling is answered, and a sibling is handed over only on that. `RLOCAL_FORKS_TOGETHER` is no longer read. | `396f892` | read, unit. Together: run live five times with no fork refused (5.1). **Not measured against the chain. The chain's second check: unit only.** |
| b1 | **A daemon writes its sandbox's id into its manifest when it first starts on a disk that names none** (ready-data-unknown; 5.2). So every copy of a disk a daemon ever ran on comes up `preparing`; `/saved` is no longer what that rests on. `rlocal cron run` starts a found container only behind the guard's gate. | `30c42d6` | read, unit. **Not seen live.** |
| b2 | **Where the disk cannot tell, the data is `unknown`, not fresh, and once-claims stand** (ready-data-unknown; 5.2, 4.5, W9). | `30c42d6`, `1fd53f5`, `f97dbc0` | read, unit. **Not seen live.** |
| b3 | The freeze's store test and volume test read **the plan last applied** (4.4). | `30c42d6` | read, unit |
| b4 | 5.3's open list no longer says "in no commit read" of things in the design's own parents: the turns in flight at a save and the tool servers are built (`5243c5d`), whose save is built and seen live. The list of commits above is the account the finding asks for. | `5243c5d`, `4655cb4`, `9551b09`, `699a780`, `7cb4234` | read; whose save seen live (the tools' run 6) |
| b5 | Point 3 opens with **three classes**: vouched, checked at start, not trusted (5.3). | text | decided (save-vouched-2) |
| b6 | **A named save never leaves neither** (named-save-never-neither; 5.3 point 5): the earlier save is renamed aside, the new one renamed to the name, and only then is the earlier one deleted; a failed rename puts the earlier one back. | `396f892` (`nameChecked`) | read, unit. **Not seen live in any record read**, the success path included: the renames seen live (run 29; the freeze's run 1) were on trees before it. |
| b7 | "Edits are unmoved under the hold" now reads **"not slower in ten edits, once"** (5.3). "The platform's copy is not a point in time" stays `[reported]`, with what was read first-hand and what nobody on this side has read (5.1). | text | one line read by the writer |

**The reviewer's two required live legs, as they stand.**

- *The guard gate.* Seen live as it was built then (`seal-freeze-live.json`, second slot,
  tree `689b5fe`): a killed service was restarted with the guard in place 1 s after; with
  the guard made to fail the container was held and `/state.notStarted` said why; a
  successor then left it down, which was found, fixed (`e7f683e`) and seen after the fix.
  **The same run found that the guard was installed at first need, not at the daemon's
  start.** guard-at-start (`dc8f273`) and its retry (`47e3f94`) were built after that run
  and are **unit only**. "On a disk that comes up open nothing starts before the guard" has
  not been run as a leg.
- *A capture read as a crash image.* The vouched case was seen live twice (a resume from a
  frozen base's teardown capture read as vouched, no file newer than the mark in 6 vouched
  trees). **The crash-image cases (a stale manifest, another sandbox's, a file newer than
  the mark, a prepare whose step failed) are unit only.** The one live capture whose
  prepare had a failed step was taken before `689b5fe` and read as vouched, which is the
  defect that commit fixes.

**Not live at the time of writing; none of these is rounded up below.** Together by default
measured against the chain (the headline sweep is owed; the harness has the passes
`sweep`, `chain`, `again`, `stop`); the freeze as the default under the client's checks in
a sweep; guard-at-start and its retry; the data read as `unknown`; the unchecked save's
failure and leftover paths; `nameChecked`'s failure paths; a repeated check answered from
the record; every check of a sandbox run by its daemon, from the laptop, against a real
daemon; a merge by a ship relayed from inside (`a79506d`). No report for any of them was
found under `test/reports` or `docs/speed` at `a79506d`. One sighting bears on the last: a check asked from inside a home was recorded
by the home's daemon and the ship then pushed the verified commit (door A, the ship story,
run 2, tree `dc8f273`; a red run, 32 of 44, stopped at the merge's confirmation; 6.5).

**What changed in v19.** v19 is a short pass over v18, made when the builders' commits were
in. It makes no rule of its own: what changed in the rules was decided since v18
(ready-says-data, auto-template-on, host-pace) or forced by a run (a home's live-written
state). It raises each "decided, not built" of v18 to what is built and what
was seen live, with the run named, and it corrects what v18 says that those commits make
false. `[code-19]` is the reading of this repository at `2aad98c`, by `git show`; "unit" in
this list means unit-tested by the commit's own account, not run by the writer. The records
read: `docs/decisions.md` after seal-freeze-2 (ready-says-data, s8-inside-door,
auto-template-on, host-pace, host-pace-2); `docs/speed/sandbox.md`, runs 23 to 29;
`docs/speed/loop.md`, sections 14 and 15; `docs/speed/mcp.md`, 8.12; `docs/speed/door-a.md`,
4a and 5.

- **What a save vouches for is built to the rule, and a home's live-written state left the
  vouched class** (5.3). The stillness test is by time against a mark, a save has its name
  only after its check, a save with data is refused without a seal, a copy is asked its own
  question. **v18's table put a home's host state in the vouched class; that could not be
  kept** (a home with a host's server in it could not be saved at all: door A, S7 run 1).
  It is now a third, named class: checked at the start by the daemon's settle.
- **Every copy comes up `preparing`** (5.2, 4.4, W6, section 10): built on both sides, and
  read live as `preparing` before `/ready` on a start from a template and from a named save
  (run 29).
- **Whoever makes a copy ready says what its data is** (decision ready-says-data; 5.2, W9):
  v18's open defect z4 is decided and built; unit only.
- **A fork owes what a save owes** (5.1): built, and run live in run 27.
- **The automatic save is taken under the daemon's hold** (5.3, 4.2): built, and seen live
  once kept at the first take with no retry (run 29).
- **The automatic template is on again** (decision auto-template-on; 5.3). v18's "door B's
  stories start with the automatic template off" is withdrawn.
- **The freeze** (4.4, W7): the fallback for a service with a volume is built, unit only.
  **The three live runs that make it the default: none done.**
- **A start after a seal is finished by the daemon** (4.4, section 10): found live (a base
  stayed down after every fork), fixed, seen live after the fix.
- **In the daemon besides** (4.1, 4.2, 4.4): health asked by a connection from the
  follower's own process; the hold's build contexts are those of the plan last applied and a
  change to the definition holds every routed service; `/state.services`; a seal says what
  it waits for and its wait is bounded.
- **How runs are compared** (section 15): the pace mark and this machine's swapping beside
  steal (decisions host-pace, host-pace-2). By it the copy order stays open: run 27's three
  passes are not comparable (5.1).
- **Still open, each said in its section and in section 15**: the freeze's three runs; the
  copy order and what used a fork's CPU; a save taken from inside carries its own turn as
  an orphan, and the agent's tool server counts as a command; the listing of saves by
  whose they are, built and not seen live; the Backboard field for a named save's source;
  teardown captures get detection only; S8 with the agent inside is a product question
  (decision s8-inside-door).

**What changed in v18.** (v18 was superseded by v19 before it went to review; its "decided,
not built" marks are the ones v19 raises.) v18 answers the review of v17 (`docs/design/workspace-review.md`,
"Review of v17 (round 17)", `192634f`: 0 blocker, 3 major, 4 minor) and carries the three
decisions made on its majors (`docs/decisions.md`, `be614ae`). All three majors are about
what a copied disk is when the copy was not taken of a stopped, sealed, manifest-carrying
disk. `[code-18]` is the reading of this repository at `be614ae`. **Each rule below is
marked "decided, not built" where the code read does not yet do it**; the client's owner
and the daemon's owner are building them.

- **y1: what a save vouches for** (decision save-vouched; 5.3, 5.1). v17's rule named the
  wrong instant and would have passed the template with 3,637 empty files. The rule is now
  six points: stillness proven after the platform's acknowledgement; a manifest that names
  what it vouches for; every tree vouched or not trusted, with no third class; a store
  vouched by having no writer; a start that checks first; a capture this side does not take
  gets detection only. `97e137e` is what is built, with its limits. A fork gets the same
  sentence.
- **y2: every copy comes up `preparing`** (decision copy-always-preparing; 5.2, 4.4, W6).
  Every save, the automatic one included, writes the manifest with its sandbox's id; the
  ready procedure is the one path to a running container; and the daemon starts no carried
  container in a boot whose guard it has not verified. Decided, not built: at `be614ae` a
  disk with no manifest comes up open, where the daemon's own start can start a carried
  container with no guard.
- **y3: the freeze's condition is runs, not a review** (decision seal-freeze-2; 4.4, W7).
  A pass of this or any later version does not turn the switch. Three live runs do. W7 is
  rewritten to recovery. A service with a volume that is not a known store makes the whole
  workload fall back to the stop. "Restart policy `no`" is cited as the renderer's rule.
- **z1**: a settle that fails at the daemon's start makes the copy `failed` (5.2 row (a),
  not-claimed case 6, W24 leg 3a). v17 said `preparing`, of a daemon that no longer exists.
- **z2**: the six leftover sentences corrected, and one more of the kind found (7.2).
- **z3**: the marks changed exactly as the review asks: three raised, one lowered, one
  kept, with the limit on "a disk with no manifest comes up open".
- **z4**: stated as an open defect, with the daemon's owner (5.2): the last resort makes a
  copy ready as if its data were not fresh, whatever the data is.
- **Since v17, as found**: the same-slice fallback is on by default (`30eb591`; runs 19 and
  22), so v17's "that condition is not met" is no longer true (5.3).

**What changed in v17.** v16 passed (`docs/design/workspace-review.md`, "Review of v16 (round
16)": 0 blocker, 0 major, 3 minor, x1 to x3). v17 is not an answer to a failed review: it
brings the text to what was decided, built and measured after v16, and closes the three
minors. Every claim is marked by how it is known; `[code-17]` is the reading of this
repository at `b4772d6`.

- **The seal can freeze the workload** (decision seal-freeze; 4.3, 4.4, 5.1). Behind
  `RLOCAL_SEAL=freeze`, with the stop as today's default. (v17 added "the decision makes it
  the default when this section passes review"; seal-freeze-2 withdraws that, v18's y3.) Measured once on one small sandbox; what is not yet
  shown is listed.
- **The order of copies for a sweep is OPEN** (decision sweep-chain-2, which withdraws
  sweep-chain; 5.1). 5.1 says what one clean run must show. Two things of sweep-chain stand:
  nothing is synced to a sealed base, and a daemon keeps the seal across its own replacement.
- **A copy comes up `preparing` and somebody must ask for the ready procedure** (4.3, 5.2):
  who asks in each case, with `rlocal up` as the last resort (`98764be`). The lock is on disk
  and survives the daemon.
- **Three rules of resume, each found live** (5.3): a start from a named save keeps the
  workspace its disk carries, uncommitted work included (`01f05ab`); a name resolves to the
  sandbox that owned it, not to a fork's exported copy of its branch (a defect, fixed in
  `a43b2b3`, not run live since; seen live by v19, 5.3);
  uncommitted work of a destroyed sandbox is in the snapshot ref beside its branch
  (`8823bb0`).
- **A save is taken only of a disk whose writes are on it** (5.3): a new rule, after an
  automatic template saved mid-write gave every copy 3,637 empty files. The mechanism is
  open with the client's owner. (The rule as v17 wrote it named the wrong instant; v18's
  y1 replaces it.)
- **Templates** (decisions template-per-slice, fallback-default; 5.3): one automatic template
  per slice; the same-slice fallback behind `RLOCAL_NEAREST_TEMPLATE=1` until its live test
  passes. (It has since passed and is on by default, `30eb591`.)
- **What a disk carries is not trusted** (5.2): a daemon record, the session's pid file, a
  workload container that is down.
- **Built since v16 where v16 said "not built"** (4.6, 5.2, 7.2, W17): the daemon's notice
  has a sender (`dea8f64`) and **gate 6c, run again on it, passed 10 of 10 with a stated
  limit** (`e78f922`); the turn's bound is two hours; the login files start with the settle
  line; a resume is described as a new environment; the refusal's sentence is the daemon's.
- **The daemon as it is at rest, under load and after a restart** (4.1, 4.6): the health
  check, what a sandbox costs at rest, the apply off the daemon's loop, the warning before a
  build that may not fit (decision build-fit), `orphanedTurns`.
- **How runs are compared and kept apart** (section 15, opening): decisions steal-compare,
  door-locks, check-at-generation, s4-ship-copy-2. The door's port (decision door-port-copy)
  is in 6.1.
- **Product gaps said as gaps** (16.7): no port forward of the product's own; no failure
  reason for a dead sandbox; nothing of a home comes back by itself after a machine's
  processes restart; the public address not answering from inside the sandbox.
- **The minors of round 16.** x1 (section 10, S9: two "not built" sentences corrected); x2
  (5.2, not-claimed case 6, W24 leg 3a: a settle that fails at the daemon's start on a copy
  nobody makes ready); x3 (`[code-16]` cites `e10ec3b`).

**What changed in v16.** v16 answers the review of v15 (`docs/design/workspace-review.md`,
"Review of v15 (round 15)", `c56731b`: 0 blocker, 1 major, 6 minor, w1 to w6) and carries the
decision made on its major (`docs/decisions.md`, copy-identity, commit `838efc2`). Round 14's
major is closed.

- **The major: "a resume keeps the host's identity" could put one identity on two live
  sandboxes.** Decided (copy-identity) by withdrawing it: **every copy gets a new host
  identity, a resume included**; the settle never needs to know which kind of copy a disk is;
  after a resume the host application lists the sandbox as a **new environment holding the
  carried threads, and the old entry stays dead**; `continues` stays in the copy's record as
  a fact and decides nothing; keeping the identity across a resume is a proposal that needs
  two things the platform does not say today. 5.2, 4.6, 5.3, 6.6, S7, section 10, W24 and 15
  item 15 carry it; the sentence is removed everywhere it stood.
- **w1: the design now reports its own parents** `[code-16]`. v15 read this repository at
  `d986a0a` and said of long-think-2 "none of it is at a commit" and of the settle that its
  first point was not built. Both were wrong on the day: `a0b30df` and `04823ae` precede
  v15's commit. 4.6 and 5.2 now say what is built by commit: the settle at the daemon's start
  and first in ready, `src/settle.ts`, the mark, the restore with no `/host`, a turn as work.
  **Decided against built, two places**: the turn's bound is decided **two hours** and built
  **six** (`src/hosts.ts:163` at `a0b30df`); a host found already running on a copy is left
  unsettled and said so, which is a not-claimed case the list lacked (now case 8).
- **w2**: the daemon's upward notice has a receiver and no sender in `src/`; W17 (b5) cannot
  pass as built (4.6 item 3, W17).
- **w3**: the notice reaches only a client whose stream is open, which today is the door's
  stand-in; for every other client the next reply is all there is (4.6 item 3, W17).
- **w4**: the slow-person paragraph carries the section's own marks: the readings of the
  reaper's part do not agree, gate 6c's is added as a fourth, and "the host's threads come
  back" is `[unverified]` there as elsewhere (4.6).
- **w5**: "one reading serves both" corrected: past the bound a never-closed row is no longer
  work and still says the recovery has not run, so the restore falls to the forced time
  (4.6 item 6).
- **w6**: the words of `FORK_CARRIES` claim more than the design does; noted as a tools-side
  wording to fix, with the design's claim beside it (5.2).
- **Section 16's sentences that described the hosted branch at `96122e539c` as the present
  are rewritten** to the branch as read at `97c39b5619`, instead of leaning on v15's header
  note.

**What changed in v15.** v15 answers the review of v14 (`docs/design/workspace-review.md`,
"Review of v14 (round 14)": 0 blocker, 1 major, 6 minor, v1 to v6) and carries the decision made
on its major (`docs/decisions.md`, long-think-2, commit `167e1d8`). Round 13's major is closed.

- **The major: long-think held a sandbox without bound, and its forward rule contradicted the
  rule that an open, idle host holds nothing.** Decided (long-think-2): a turn in flight is
  work for **two hours from its request** and no longer, the bound set in the host's entry;
  long-think's item 3 (restart the session "when traffic passes through a forward") is
  **withdrawn** and replaced (the daemon tells an attached outside client when there is work
  and no session; every reply to a request from outside carries the no-session fact); an open
  host with nothing in flight is no work and no rule contradicts that; and what a person meets
  who is slow to answer is said in one paragraph. 4.6 and W17 carry it. (v15 added "all of it
  is decided and none of it is at a commit"; that was wrong, v16's w1.)
- **Gate 6c is traced** (`test/door-a/runs/gate/idle-think.captured-disk.txt`, `9112d81`): the
  counted session had ended by linger nine seconds before the turn was requested, and the
  keeper's hold, renewed to the end, held nothing. 4.6 and 6.7 item 11 say so in place of
  "cause untraced".
- **The minors.** v1 (principle 6, 4.6, section 10's two rows, W17's title: "keeps itself
  alive" qualified everywhere, and the row gate 6c ran written as failed); v2 (5.2: what the
  mark is, the rule for no mark; and a rule for a resume that v16 withdraws); v3 (5.2: three more
  not-claimed cases); v4 (7.2, W8: the refusal's sentence is the daemon's; the hosted row
  brought to `97c39b5619`); v5 (4.6, 5.2, W17: a carried run on a copy is not work; two legs);
  v6 (4.6: the marks on long-think's facts; the door's sentence set beside the trace).

- **Built since v14, said as found** `[code-15]`. The tools (`f1ab050`, unit tests only): no
  hash in any refusal of the stand-in; `railway_open` removes nothing of a host's state; home
  read at run time; the login-file lines; the counted session started on open. **The hosted
  tools are on the branch**: `road-to-glory` (the owner's working branch) is at `97c39b5619`, which holds the held
  default, the required hash, the give-up words, the session's start and the refusal with no
  hash. That raildev was reloaded on it (03:12:39Z) and lists the six tools is `[reported]`;
  their live proofs are in flight and not done. **Every sentence below that says the hosted
  side is "in a worktree, on no branch" was true through v14 and is superseded by this**;
  7.2, 9.1 item 8, 16.0 and W17 are corrected where they state it as the present.

**What changed in v14.** v14 answers the review of v13 (`docs/design/workspace-review.md`,
"Review of v13 (round 13)": 0 blocker, 1 major, 8 minor, u1 to u8) and carries the decision made
on its major (`docs/decisions.md`, copy-settle-2, commit `95707af`). Round 12's second major
(whose hash) is closed.

- **The major: the ready procedure does not stand between a copy and a host's server.** Only
  the rlocal client sends `/ready`, and a host's own launcher passes through none of it; v13
  moved the settle there with an argument that applied to the new place as well. Decided
  (copy-settle-2): the settle is **one idempotent step** run at the earliest points the core
  has (the daemon's own start, before it listens; first in ready; and the login profile, which
  covers a host launched through a login shell, **if** the host's launcher uses one:
  `[unknown]` for T3 until door A's run). **What that still does not cover is listed as NOT
  CLAIMED** (5.2). W6's "runs nothing" is scoped to the daemon's own routes and services. The
  restore needs no `/host` from anyone. The daemon is the one owner of a copy's carried
  identity and its mark; `railway_open` removes nothing of a host's state. Home, for the tools,
  is read from the sandbox's own record or the platform's identity. 5.2, 6.1, 6.6, section 10,
  W6, W24 and 15 item 14b carry it.
- **The minors.** u1 (7.2, W8, section 10: a refusal gives no hash; the built words quoted
  only where built); u2 (5.2: the session's pid file, the runs' pids, where the settle sits);
  u3 (5.2, 6.1: one owner); u4 (5.2: the source of home); u5 (5.1, 5.2: the two interim
  results are decided words, in no code); u6 (5.2: door A's mid-turn evidence as committed at
  `978607b`); u7 (7.2, W8, W21: a sweep's per-fork edit); u8 (5.2: the restore's timing lives
  in the host list, with a bound). Each is marked where it is closed.
- **Built since v13, said as found** (mark `[code-14]`): the daemon's hash rule and a first
  settle in ready (`9950aa0`), the stand-in's hash contract (`2850922`), and a request id not
  carried out twice across a daemon's restart (`5c7c395`, which closes s6 of round 11; 16.0).
  Each is to the decisions before copy-settle-2, and 5.2 and 7.2 say where each now differs
  from what is decided.

- **Folded in before v14 was sent for review, each checked against the commit named:** what
  the daemon's owner built and measured (`6704855`, `2c47e4c`, `9950aa0`, `5c7c395`, `cd2c5dd`,
  `65252e5`; numbers in `docs/speed/loop.md`, `86a00c6`): 4.4, 5.1, 7.2, 7.4. What run 12
  measured of a fork (`docs/speed/sandbox.md`, `a4b61f0`): 5.1. What door A's owner read of T3's
  launcher: 5.2, 6.1. **And a gate that failed, written as failed**: gate 6c, a long think with
  the door gone, was reaped (4.6, 6.7 item 11, W17), with the decision made on it
  (`docs/decisions.md`, long-think, commit `cf7d3d8`): 4.6, W17.

**What changed in v13.** v13 answers the review of v12 (`docs/design/workspace-review.md`,
"Review of v12 (round 12)": 0 blocker, 2 major, 9 minor, t1 to t9) and carries the two decisions
made on its majors (`docs/decisions.md`, edit-hash-from-the-caller and copy-settle, commit
`ff92715`). Both majors were sentences that promised more than the mechanism under them. Amended once after
acceptance and before its review, without a new version number: 5.2 gains what door A's owner
has since run live on a fork taken mid-turn from outside (the T3 mechanism held, once, done by
a stand-in), and what that leaves unproven; 6.1 says why the settle cannot rest on the open.

- **Major 2: the hash on an edit is the caller's, in both homes** (edit-hash-from-the-caller;
  **decided, and built in neither stand-in nor daemon at a commit**). The agent passes the hash
  its last read, or its last edit's result, gave it. The prototype's server stops attaching one
  from its own memory and stops reading an unread file inside the call; `7d0a000`, which made it
  do that, is withdrawn. v12 said in 6.4 and 7.2 that the rule "holds through the prototype's
  server" until the daemon enforces it: **that was false**, the reviewer ran the prototype's
  edit twice and the line was in the file twice with a hash on both, and every sentence that
  said the prototype was already safe is corrected (6.4, 7.2, 16.0, W8, W15, W20, section 10).
  Where it stands per home is in 7.2: the daemon, not built at any commit (an uncommitted
  change in the working tree begins it); the hosted tools, built in a worktree
  (`04c57fe1c2`), on no branch; the prototype's server, to be changed by the tools' owner.
- **Major 1: the settle lives in the ready procedure, and the invariant is said per host**
  (copy-settle, which replaces the mechanism of fork-open-for-host and keeps its aim;
  **decided, unbuilt, and for T3 unproven: a stated hazard until door A's run on a fork taken
  mid-turn**). 5.2 gains what every copy's ready clears; 6.6 step 2, W24, W6 and section 10's
  row are rewritten to it; the mark that tells carried from own holds the sandbox's id (t2); a
  fork made from inside is always taken mid-turn and is worded as the ordinary case (5.1, 6.7);
  the tools' registration reads home at run time (6.1, 6.3's rule in 5.2).
- **The minors.** t1 (5.2: what a copy carries); t2 (5.2, 6.6, 16.7); t3 (section 10's row,
  W20); t4 (6.7 item 8: what gate 6a does not show); t5 (6.7 item 9: one sequence, one run;
  cited at `ae2957e`); t6 (6.1, 6.4, 6.6 step 3, 6.7 item 10, 15 item 11: gates login and 1,
  the first open at 99 s, the pairing link run); t7 (6.7 item 2: gate 3's failed wiring check
  and its second home line); t8 (16.0: the give-up words for a run name the run, in the
  worktree); t9 (the marks `[code-12]`, `[measured-D]`; W24's row has four cells). Each is
  marked where it is closed ("t1" and so on, in brackets).

**What changed in v12.** v12 answers the review of v11 (`docs/design/workspace-review.md`,
"Review of v11 (round 11)": 0 blocker, 1 major, 11 minor, s1 to s11), carries one decision made
on that review (`docs/decisions.md`, edit-hash-required, commit `d9dd595`), and writes down what
door A's owner measured live in gates 2 to 6a2, with one decision on it (`docs/decisions.md`,
`fork-open-for-host`, commit `02097c6`). Amended once after acceptance and before its review,
without a new version number: the evidence is cited as committed (`33ff39b`), 6.6 step 2 says
how the settle is now understood, and 6.7 gains items 8 and 9.

- **The major: an edit of a file that exists must carry its hash, for every caller** (decided;
  being built by the daemon's and the hosted tools' owners; **not built at the commits this
  document cites**). 7.2 states the rule; 6.4, 16.0, 16.1, 16.2 and W8 carry it; 15 item 9a has
  the run. 16.0's sentence "for an edit the hash decides ... nothing is written twice" was false
  of an edit that carries no hash and is withdrawn. The hosted give-up words become "not known
  whether carried out". Two things are **known and not closed**, and 16.0 states them: a command
  that is not `once` may run twice on a repeat, with its first copy still running under a name
  the caller never got (s7); a daemon that restarts between carrying a request out and keeping
  its reply runs a resent id again (s6).
- **The minors.** s1 (16.0: "slowest of 20", and the tail is not removed for an edit); s2 (three
  sums, in section 8 and 16.0); s3 (the hosted lifetime said as it is, and what is built for it
  in a worktree: 16.0, 16.2, 16.5, 9.1, W17, 15 item 9a); s4 (4.6 and section 11: the harness leg
  is uncommitted); s5 (4.6: the decision is amended in `d9dd595`); s6, s7 (16.0); s8 (9.1's
  heading, section 14, and a new invariant W25); s9 (16.2, 16.3: who starts a copy's services);
  s10 (9.4, 6.2, section 8: the stand-in's names; section 11: W9); s11 (16.0: the table's only
  records). Each is marked where it is closed.
- **Door A, measured** (new 6.7; mark `[measured-D]`): a real turn inside the sandbox; a fork
  made from inside through the relay; what a fork's disk carries of the host's state and what
  the host does with it, including **a turn that ran again in a fork with nobody asking**; that
  public addresses do not connect from the agent's own shell on raildev; what a turn as root
  needs. **Decided on it** (the coordinator's, given to the writer for this revision): opening a
  fork for the host removes the carried environment identity and settles carried in-flight runs
  before the host's server starts, so no turn ever runs in a fork unasked. Not built: a stated
  hazard until it is (6.6, 6.7, W24). 16.7 lists the product capabilities this showed missing.

**v21 has not been reviewed.** The last verdict is on v20 (round 19, `7cb3555`): does not pass; 0 blocker, 1 major, 4 minor. v19 did not pass (round 18, `9b50a1e`); v18 was not sent. v16 passed (round 16, `97a7862`).

**What changed in v11.** v11 carries one decision (`docs/decisions.md`, production-home-3), closes
the nine minors of the review of v10 (`docs/design/workspace-review.md`, "Review of v10 (round
10)", r1 to r9), and says what three commits built since v10 do. No mechanism of sections 1 to 15
changes beyond those three.

- **Section 16: the production home of the six workspace tools is decided.** It is Railway's
  hosted MCP in Backboard, over a stream held per sandbox and per Backboard process; an exec per
  call is only how a stream is first opened. The rule "Backboard holds no session" becomes
  **"Backboard holds no session; it may hold a stream"**, and 16.0 (new) says why the stream is a
  cache that correctness never rests on, carries the measured table, and lists what is unknown and
  what is unit-tested but not proven live. Candidate L stays only as the prototype's stand-in.
  Every sentence that said the question was open, or that the held mode was not part of the
  design, is rewritten: section 16's opening, 16.1, 16.2, 16.3, 16.5, 16.7, and 7.1, 9.1 and
  section 10 where they state the rule.
- **The nine minors.** r1, r2, r3 in 4.2; r4, r5, r6, r7, r9 in 4.6; r8 in 16.2. Each is marked
  where it is closed ("r1" and so on, in brackets).
- **Built since v10, now said** (marks `[code-11]`, `[unit-11]`): the relay's reply line carries
  `session: false` while the counted session is not running, and the connection starts the
  session on seeing it (4.6; commits `313c1b4`, `87f1f40`); `/ready { start: false }` ends the
  ready procedure open without starting services (5.2; `af69dd6`, `56a1c76`); the tool tree is
  compared by digest before it is sent (16.2, the daemon's row; `56a1c76`).

- **Made true after the first draft of v11, at the coordinator's word**: 7.1 says what the
  daemon keeps of replies (400 in all, by request id) and what follows for a resend; 7.4 keeps
  30 ms as the target for the daemon's work and puts the measured 1.5 s for an edit beside it;
  section 8 labels its sums as the prototype's and puts the hosted sums beside them; 4.6's row on
  the linger after a resume says what `87f1f40` does; section 11 opens with which named tests
  exist; 16.0 names the bench script as the table's source and gives medians with p95.

v11 was reviewed in round 11 and did not pass (0 blocker, 1 major, 11 minor).

**What changed in v10.** v10 answers the review of v9 (`docs/design/workspace-review.md`, "Review
of v9 (round 9)": 3 majors, 8 minors) and carries one decision, `docs/decisions.md`
lifetime-and-labels. Beyond what that entry decides, it is text.

- **4.2: the per-service release is carried through everything that depends on it.** The label
  on an answer is defined (a service's label is the newest generation that service is ready at;
  a generation that does not rebuild a service makes it ready at that generation at once); item 1
  of 4.2, the two headers, the stale-read count and `/state`'s `stale`, section 8's rows and W22
  follow it; and the text says which generation a tool's result names and which an answer from a
  service names.
- **4.6, three rules decided.** A lock state that does not end by itself (`failed`, `preparing`
  waiting at ready step 8, `sealed`) counts as work for one linger after it is entered and then
  no longer, so an unvisited fork idles out; 5.2 step 8 and S9 say so. A daemon that does not
  answer `rlocal alive` is started again at most every 30 s, and one linger of silence is no
  work. **Every call from outside checks that the alive session is running and starts it first**,
  so a user who comes back after an idle exit is not working in a sandbox about to be taken; W17
  has the leg. The last is not built in any client yet.
- The bounds of 4.6 (two idle timeouts, 2.5, 12.5 minutes on Free) are no longer stated as fact
  beside a measurement of 2.3; W17 (f) records the time. Section 15 items 6 to 9, dropped from v9
  by accident, are restored. The statements about the build were checked against the working
  tree this time and carry a mark, `[code-10]`.

v10 passed review (round 10). The verdict printed at the bottom of this file is the one on v5;
the later rounds are in `docs/design/workspace-review.md`.

**What changed in v9.** The public hold of 4.2 changed again (`docs/decisions.md`: public-hold,
public-hold-2, public-hold-3): a browser is told by its `User-Agent` alone; the hold on a service
is released when that service's new replicas are all ready; the router fails open when the hold
cannot be reached; every caller the hold reaches is named. The run that gated build step 6 came
back yes, so 4.6 stands as written and the fallback v8 wrote was removed.

**What changed in v8.** v8 changed one mechanism: 4.2, a request to a sandbox's public address
from a client that is not a browser is held like one from the VM's own shell (through v7 no
request from outside the VM was held). It said that the build does not yet follow 4.6, named the
run that gates step 6, and answered the review of v7 (1 major, 9 minors). 6.5 item 4 had gained
two steps in v7 that the build already had; v8 said so and described the pinned push as the code
does.

**What changed in v7.** v7 answered the review of v6 ("Review of v6 (round 6)": 6 majors, 7 minors,
all in section 16 and in the sentences v6 added) and r1 of the review of v5, and carried the two
decisions that followed v6 (`docs/decisions.md`: production-home and its correction
production-home-2, both dated 2026-12-06 in UTC). Section 16 was rewritten. Outside it, 3.2 ("Who
exports"), 6.5's opening, 6.5 item 4's last point and item 5 were corrected.

**What changed in v6.** No mechanism changed and nothing that is built changed. v6 said where each
piece would live in production, which v5 did not: "rlocal" and its client on the user's machine are
a prototype's stand-ins, not product pieces, and no program named rlocal would be installed on
anyone's machine. Section 16 was new. The words "stand-in for" appear where the design names the
client (Words, 3.1, 3.2, 6.1, 6.3, 6.5, 9.2). The relay of 6.3 stays the one route built, for the
reason 6.3 already gave: it is the only one that can be run on raildev. Decision recorded in
`docs/decisions.md` (2026-12-05, client-on-users-machine).

v5 answers the two majors and seven minors of the
re-review of v4 (`docs/design/workspace-review.md`, "Re-review of v4"; "Responses to the re-review
of v4" there says where each is resolved), follows directives 7c, 7d and 7e, and folds in the T3 remote-environment spike (`docs/design/t3-remote-spike.md`) and
what was built since v2 (the apply server, commit `1b7ab54`; the public feed fix, commit
`75706c2`). Not final until the review recorded at the bottom passes it. `docs/ARCHITECTURE.md`
becomes the authority as each build step lands (section 14). Paths starting `packages/` are in
the platform's monorepo; `sdk/` is the SDK's own repository.

**What this document designs.** A user experience (directive 7e): what a person asks, what they
see and wait for, and how it is the same sandbox, the same code, the same data and the same
results whichever way their agent reaches it. Four product behaviours are fixed and are each
stated once, in section 2: production is never written; a sandbox's data is a fork; the public
feed serves no source or logs; an untracked secret file is not turned into a commit. Where the
agent's model login lives is not a concern of this design: the agent logs in where it runs.

**How to read it (directive 6b).** Sections 2 to 11 are a design. None of it is built and none of
it has been run, except where a mark says otherwise. Every statement about what git, the
filesystem, Docker, T3 Code or the platform does carries one of these marks; a statement with no
mark is a proposal.

- `[ran]`: run by the writer on 2026-12-05 in a scratch repository on macOS, git 2.54.0. No
  raildev run.
- `[code]`: read first-hand in the code by the writer, at the file named.
- `[measured-A]`: measured on raildev 2026-12-05 by the authors of v1 and reported to the writer.
  Not re-run.
- `[measured-S]`: measured or read on 2026-12-05 by the spike agent
  (`docs/design/t3-remote-spike.md`; one plain raildev sandbox; no provider was logged in; the
  desktop app was not driven). Not re-run.
- `[measured-B]`: measured on raildev 2026-12-05 by the Backboard agent (n=200; to be recorded in
  `docs/speed/backboard.md`) and reported to the writer through the coordinator. Not re-run.
- `[reviewer]`: stated by the reviewer from its own reading or run. Not re-checked.
- `[reported]`: told to the writer by another agent; checked by nobody the writer knows of.
- `[unverified]`: nobody has run or read it. A decision that depends on it is written as a rule.

Section 16 was written for v6 to v11 by different writers and uses marks of its own, so that its
facts are not mistaken for the earlier writer's:

- `[code-6]`: read first-hand on 2026-12-05 by the writer of v6, at the file and lines named:
  the platform's monorepo at `343d3765cc` (branch `road-to-glory` (the owner's working branch)), or this repository's `mcp/` and
  `src/` as they stood in the working tree that day. Nothing was run.
- `[doc-6]`: read by the writer of v6 in a comment or a document that describes code the writer did
  not read (the Railway CLI's source is not in the monorepo). A lead, not a reading of the code.
- `[code-7]`: read first-hand on 2026-12-05 by the same writer for v7: the Railway CLI's public
  source (`https://github.com/railwayapp/cli`) at tag v5.77.2, commit `1a71951`, cited as `cli:`;
  the monorepo's commit `7121419547`; the monorepo at `343d3765cc` where v6 had not read; and this
  repository's `mcp/` and `src/` in the working tree, by function name. Nothing was run.
- `[code-8]`: the same, read on 2026-12-05 for v8, in this repository's working tree. v9 read no
  new code: what it takes from the build is the builder's record and the reviewer's reading,
  marked `[reported]` and `[reviewer]`.
- `[code-10]`: read on 2026-12-05 for v10 in this repository's working tree, by function name.
  Much of it is the daemon owner's work in progress and **not committed** (`src/cli.ts`,
  `src/compose.ts`, `src/workspace-server.ts` were modified and uncommitted that day;
  `src/alive.ts` is in commit `5eeee3f`). It says what the files held that day and may change.
- `[code-11]`: read first-hand on 2026-12-06 for v11 by its writer: this repository at commit
  `d78c1e2` (`src/workspace-server.ts`, `src/alive.ts`, `src/apply-client.ts`,
  `src/connection.ts`, `src/sandbox.ts`, `src/compose.ts`; `src/workspace-server.ts` carried
  another agent's uncommitted change that day, which touches none of what is cited), and
  the platform's monorepo on branch `road-to-glory` (the owner's working branch) at `96122e539c`
  (`packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspace.ts`,
  `sandboxWorkspaceTransport.ts`, `sandboxWorkspaceConnector.ts`), by function name. Nothing was
  run.
- `[unit-11]`: a unit test for it exists in this repository's `test/`, in the file named, read by
  its name or in the commit that added it. The writer of v11 did not run it (`npm test` was not
  run for this revision).
- `[unit-H]`: a unit test for it exists in the monorepo at `96122e539c`,
  `packages/backboard/tests/handlers/http/routes/mcp/tools/sandboxWorkspace.test.ts`, read by its
  name. Not run by the writer. A unit test here drives the transport against a stand-in socket,
  not a sandbox.
- `[measured-H]`: measured on raildev by the hosted-tools agent, N=20 per cell, through the hosted
  route, and recorded in `docs/decisions.md` (production-home-3). Not re-run. The writer of v11
  found no other record of the run in this repository: the entry is the source.
- `[code-12]`: read first-hand on 2026-12-06 for v12: the monorepo's commit `f33b97b5bb`
  ("sandbox workspace tools keep a returning user's sandbox alive"), which is in the hosted-tools
  owner's worktree, on no branch, and not what raildev runs; its diff and its test titles. Also,
  in 6.7 item 7, `test/door-a/keeper.mjs` in this repository, read the same day [t9].
- `[code-13]`: read first-hand on 2026-12-06 for v13, nothing run: this repository at `cb457d6`
  (`mcp/workspace.ts`, `mcp/open.ts`, `mcp/inside.ts`, `test/door-a/lib.ts`), the uncommitted
  change to `src/workspace.ts` as it stood in the working tree, and the monorepo's commit
  `04c57fe1c2` ("sandbox edits require the file's hash; a call with no answer says so"), the tip
  of the hosted-tools owner's worktree, on no branch and not what raildev runs.
- `[code-14]`: read first-hand on 2026-12-06 for v14, nothing run: this repository at `95707af`
  (`src/workspace.ts`, `src/workspace-server.ts`, `src/cli.ts`, `src/hosts.ts`,
  `mcp/workspace.ts`, `mcp/open.ts`), and, said as such where used, the uncommitted change to
  `mcp/inside.ts` in the working tree. Door A's mid-turn evidence is read as committed at
  `978607b`.
- `[code-15]`: read first-hand on 2026-12-06 for v15, nothing run: this repository at `d986a0a`
  (`test/door-a/door.ts`, `test/door-a/runs/gate/idle-think.captured-disk.txt` as committed at
  `9112d81`), and the monorepo's commit `97c39b5619` ("a refused sandbox edit prints no hash"),
  the head of `road-to-glory` (the owner's working branch). Things only in a working tree are said as such.
  Nothing was run. **v15 did not read `a0b30df` or `04823ae`, which were its parents** (w1).
- `[code-16]`: read first-hand on 2026-12-05/06 for v16, nothing run: this repository at
  `034f8e8` (`src/hosts.ts`, `src/settle.ts`, `src/workspace-server.ts`, `src/connection.ts`,
  `src/sandbox.ts`, `src/seed.ts`, `mcp/open.ts`, each by `git show`, so line numbers are
  that commit's), `git log --oneline -14`, and the monorepo's branch `road-to-glory` (the owner's working branch) at
  `97c39b5619` (`sandboxWorkspace.ts`, `sandboxWorkspaceTransport.ts`,
  `sandboxWorkspaceConnector.ts`). `src/hosts.ts`, `src/settle.ts`, `src/workspace-server.ts`
  and `src/workspace.ts` carried another agent's uncommitted changes that day; what is said
  of them is said as working tree only. Also a parent of v16 and not named then [x3]:
  `e10ec3b` ("seed: 'continues' is a fact and decides nothing"), which is what makes 5.2's
  sentence about `continues` true of the client's own comment.
- `[code-17]`: read first-hand on 2026-12-06 for v17, nothing run: this repository at
  `b4772d6`, each line cited read by `git show b4772d6:<file>` (`src/workspace-server.ts`,
  `src/hosts.ts`, `src/apply-client.ts`, `src/cli.ts`, `src/docker.ts`, `src/compose.ts`,
  `src/sandbox.ts`, `src/alive.ts`, `src/build.ts`, `src/check.ts`, `src/state-feed.ts`,
  `src/evaluate.ts`, `src/isolation.ts`, `mcp/open.ts`). The list of what to read was the
  daemon owner's (nineteen points, in no commit); each line was checked before it was cited,
  and a point that was not checked beyond its function's name is marked `[reported]`.
- `[code-18]`: read first-hand on 2026-12-06 for v18, nothing run: this repository at
  `be614ae`, by `git show` (`src/workspace-server.ts`, `src/cli.ts`, `src/docker.ts`,
  `src/compose.ts`, `src/sandbox.ts`, `src/isolation.ts`), and the commits `97e137e` and
  `30eb591` by their diffs and messages. Where the round-17 reviewer read a thing and the
  writer read it after, the line is the writer's reading; where only the reviewer read it,
  the mark is `[reviewer]`.
- `[code-19]`: read first-hand on 2026-12-06 for v19, nothing run: this repository at
  `2aad98c`, by `git show` (`src/workspace-server.ts`, `src/cli.ts`, `src/docker.ts`,
  `src/isolation.ts`, `src/sandbox.ts`, `src/hosts.ts`, `src/watch.ts`, `src/probe.ts`,
  `src/build.ts`, `mcp/remote.ts`), and each builder's commit by its message and the lines
  it names. The working tree held other owners' uncommitted changes to `src/`; nothing is
  cited from them. A line number with an older mark (`[code-17]`, `[code-18]`) is the line
  at that mark's commit and has moved since. Live facts raised in v19 are the owners' own
  records: `[measured-C]` for `docs/speed/sandbox.md`, `[measured-L]` for
  `docs/speed/loop.md`, `[measured-T]` for `docs/speed/mcp.md`, `[measured-D]` for
  `docs/speed/door-a.md`; the writer ran none of them. Runs 23 to 29 keep their evidence
  outside the repository, by their record's own word.
- `[code-21]`: read first-hand on 2026-12-06 for v21, nothing run: this repository at
  `442f324` (every commit of `a79506d..442f324` that touches `src/` or `mcp/`, and the
  lines cited, in the files at that commit); and, in the platform's monorepo at
  `6f6c85bcf0`, three passages of Backboard's MCP route named in 16.2.
- `[code-20]`: read first-hand on 2026-12-06 for v20, nothing run: this repository at
  `a79506d`. Every commit of `ae2c7b5..a79506d` that touches `src/` or `mcp/` by
  `git show`, and the lines cited in `src/sandbox.ts`, `src/workspace-server.ts`,
  `src/cli.ts`, `src/isolation.ts`, `src/docker.ts`, `src/teardown.ts`, `mcp/server.ts`,
  `mcp/workspace.ts`, `mcp/changes.ts`, `mcp/remote.ts`, `mcp/open.ts` in the files at
  `46e12cc`, the last commit before it that touches them. A line number with an older mark is the line at that mark's commit and has
  moved since. Live facts raised in v20 are the owners' records, read whole and not
  re-run: `test/reports/seal-freeze-live.json` (driven by hand from scratch scripts, by
  its own word, and not by a harness in the repository) and the story reports named in
  "What changed in v20".
- `[measured-L]`: measured by the daemon's owner on raildev on 2026-12-06 and recorded in
  `docs/speed/loop.md` section 13 and `test/reports/seal-freeze.json` (`bf95653`). One small
  sandbox, one sample unless said. Not re-run.
- `[measured-C]`: measured by the client's owner on raildev and recorded in
  `docs/speed/sandbox.md` (runs 11 to 20) and the `test/reports/workspace-*.json` it names.
  Not re-run. **None of the sweep times before run 18 was taken with host steal recorded**
  (decision steal-compare; section 15).
- `[measured-T]`: seen live by the tools' owner, `docs/speed/mcp.md` 8.12 and
  `test/reports/tools-from-inside.json` (38 of 42 at `8823bb0`). Not re-run.
- `[measured-D]`: measured live on raildev on 2026-12-06 by door A's owner, in gates login, 1 and 2 to
  6a2 [t9]
  (one base sandbox, `launchpad-69e6`, and one fork of it; rlocal at `26f5844` with uncommitted
  changes, listed in each gate file's `run.gitStatusAtUp`; T3 Code's server 0.1.13; the model
  Sonnet 5.5). The writer read the evidence, `test/door-a/runs/gate/` as committed at `33ff39b`
  (`gate-login.json`, `gate-1.json`, `door-base.first-open.json`, `gate-2.json` to
  `gate-6a.json`, `gate-2.addendum.json`, `gate-5.fork-rerun.txt`) and, for gate 6a2, at
  `ae2957e` (6.7, item 9, says why), and re-ran nothing. One run
  of each. Where a figure was given to the writer and is in none of those files, the sentence
  says so and is marked `[reported]`.
- `[unknown]`: the writer of v6 to v12 looked and could not establish it. Each carries a rule or is listed
  in 16.7.

Words:

- **Workspace**: the git repository the work happens in: `/work/<project>` on a sandbox's disk, or
  the user's directory for the local target.
- **Core**: everything that is true of a workspace whoever edits it. It lives with the workspace.
- **Daemon**: the one rlocal process per workspace that runs the core. It exists today as the
  apply server: `rlocal up --serve`, one detached process per project, answering HTTP on a Unix
  socket (`POST /apply` re-applies the working tree), one request at a time under the apply lock,
  replaced when rlocal's own source changes (`src/cli.ts` `serve`, `src/apply-client.ts` `[code]`).
  This design adds routes and state to that process.
- **Home**: the workspace the agent is running beside. An agent has exactly one.
- **Door A**: the agent's home is the sandbox. The host's server and the agent's session run in
  the VM (T3 Code's remote environment); the agent edits its home with its own file tools.
- **Door B**: the agent's home is the user's machine. It reaches the sandbox through the
  workspace tools.
- **Workspace tools**: read, write, edit, search, list, run. **They are how any agent reaches any
  sandbox it is not running in**, wherever the agent runs.
- **Client**: rlocal's code that talks to Backboard and to sandboxes, on the user's machine. **It
  is a stand-in for** two things that exist and one that does not: Railway's hosted MCP server and
  the Railway CLI (through door B), and a sandbox that reaches Backboard, its forks and the user's
  git remote by itself (through door A). Section 16 says which duty goes where. **(v22)** It
  talks to Railway's development platform (raildev) only. A sandbox command aimed at the
  production platform (target `railway`) is refused before anything is read (0.1).

## 1. What is known: the research

**The two patterns** (LangChain `[reviewer]`): agent in the sandbox, or sandbox as a tool with the
agent outside. They differ in where the agent's loop runs. The code is in the sandbox in both.
Railway's own quick start runs the agent inside (`packages/frontend/src/routes/sandboxes[.]md.ts`
`[code]`: `railway sandbox exec -- bash -lc 'cd /app && claude -p "fix the failing test"'`, and
"sign agents in once. Checkpoint the result"); Cloudflare's tutorial and Fly.io's write-up do too;
Deep Agents and OpenAI's sandbox agents keep it outside with one tool set whose backend is the
sandbox; Docker Sandboxes by default mounts the host tree and only its clone mode leaves the
user's tree alone `[reviewer]`. A disk fork (Vercel's, Railway's) restarts the machine; processes
are not copied (`controllers/sandboxes/CLAUDE.md` `[code]`). Editing locally and syncing in
is the pattern the first build used; directive 7b rules it out. (v22: earlier versions named
Okteto here. No source was read for that, so the name is dropped. Nothing rests on it.) Directive 7c:
both patterns are supported, seamlessly, on the same sandbox.

Sources for the paragraph above, as the first review listed them (`docs/design/workspace-review.md`,
"Sources"; by that review's own note it read LangChain, Deep Agents, Docker and Vercel's fork
directly and the rest through search summaries):

- LangChain, the two patterns: https://www.langchain.com/blog/the-two-patterns-by-which-agents-connect-sandboxes
- Deep Agents sandboxes: https://docs.langchain.com/oss/python/deepagents/sandboxes
- Docker Sandboxes, git: https://docs.docker.com/ai/sandboxes/workflows/git/
- Vercel Sandbox fork: https://vercel.com/changelog/vercel-sandbox-supports-forking
- OpenAI sandbox agents: https://developers.openai.com/api/docs/guides/agents/sandboxes
- Cloudflare, coding agent runner: https://developers.cloudflare.com/sandbox/get-started/build-a-coding-agent-runner/
- Fly.io, background coding agents: https://fly.io/learn/background-coding-agents-pr-workflow/

Railway's own use is read in the monorepo, not on the web: the quick start quoted above and the
findings under "Read in the code" below.

**What each door costs, measured on raildev.**

| | Door A (home in the sandbox) | Door B (home on the user's machine) |
|---|---|---|
| One file operation by the agent | 0.004 to 2 ms `[measured-S]` | one round trip: the user's round-trip time to the gateway plus the gateway's to the VM; 316 ms on this raildev `[measured-B]` (section 7.4) |
| What pays the network hop | the UI stream: 315 ms per message on one held forwarded connection `[measured-S]` | every tool call |
| Opening it | T3 server cold launch 43 s, warm 9 to 14 s; an SSH connection 2.5 s `[measured-S]` | a connect: unmeasured |
| Where the thread lives | in the sandbox (`~/.t3`); it goes when the sandbox goes `[measured-S]` | on the user's machine; it outlives the sandbox |
| Reaching forks | through the workspace tools (section 6.3) | through the workspace tools |

**The platform today.**

| Path | On raildev | Latency | Mark |
|---|---|---|---|
| Sandbox `RUNNING` after the create request (no volumes) | | 34.1 s | `[measured-S]` |
| Token mint, valid 300 s | works | 558 ms | `[measured-A]` |
| `/ws/exec`, new socket per command | works | 1,076 ms | `[measured-A]` |
| `/ws/exec`, several commands on one socket | did not work | n/a | `[measured-A]`. Cause not known; "raildev's tcp-proxy build predates reuse" is `[reported]`; reuse needs both proxy and guest support `[reviewer]`. |
| `/http/exec` | failed, cause not captured | n/a | `[measured-A]` |
| `/ws/files` on one open socket | works | stat 314 ms; read 1 KB 640; write 1 KB 946; list 785; read 1 MB 904; write 1 MB 1,975 | `[measured-A]` |
| `railway sandbox exec` CLI (what rlocal uses today) | works | ~2,300 ms | `[measured-A]` |
| A gateway-to-VM request of any size | | ~310 ms | `[measured-A]` |
| One message on a held forwarded SSH connection | works | 1 B 315 ms; 1 KB 316; 64 KB 522; 1 MB 1,211 | `[measured-S]` |
| SSH: connect and run `true`; exec over a ControlMaster | works; about 1 connection in 15 failed transiently | 2.51 s; 0.50 s | `[measured-S]` |
| One message on a held-open `/ws/exec` stream to a helper process in the sandbox | works | median 316 ms, p90 320; open to first reply 1,282 ms; 200 requests sent without waiting: 21.7 ms each; 1 MB in 7.8 s, 1 MB out 1.33 s | `[measured-B]` |
| WebSocket ping, client to gateway, on that socket | | 159 ms | `[measured-B]` |

Read in the code `[code]` unless marked:

- The idle timer is reset to its full length by `sandboxHeartbeat` (`heartbeat.ts`,
  `sandbox-lifecycle/index.ts`). When it fires, the reaper defers if the guest reports a session
  running now or one that ended within the idle window (`sandbox-lifecycle/activities.ts`). An
  ephemeral exec is not in the guest's session list `[reviewer]`. A held `ssh -N -L` tunnel showed
  no session entry, and by code reading does not stop idle destroy `[measured-S]`.
- Idle reap, every signalled destroy, and environment deletion all call `teardownSandbox`
  (`destroy.ts`); the destroy activity has a 10 minute timeout (`sandbox-lifecycle/index.ts`).
- A checkpoint is a row of an environment, deleted with it (`schema.prisma`). A checkpoint of a
  sandbox takes a per-source lock, waiting up to 60 s (`controllers/sandboxes/CLAUDE.md`). A
  disk-only checkpoint (`includeVolumes: false`) and `sandboxExecBatch` exist uncommitted.
- The `Sandbox` row has a nullable `name`, not unique, not in the GraphQL type or create input, and
  not set by `create.ts`. Lineage is `sourceSandboxId`.
- Backboard sets `RAILWAY_SANDBOX_ID` in SSH sessions' environment (`controllers/ssh/index.ts`).
  Whether a `/ws/exec` exec gets it is `[unverified]`.
- The SDK (`railway` on npm) is a dependency of this repository (`package.json`, `^3.20.3`) and
  offers `Sandbox.connect`, `exec` with open stdin, `ephemeral` execs, durable sessions by name,
  `files`, `heartbeat` (`sdk/src/sandbox/`). Stdin is flow controlled at 8 × 16 KiB
  (`exec_streams.go`). New socket upgrades: burst 50, 120 a minute per principal `[reviewer]`.
- Since commit `75706c2` the public site serves a status projection only; full state and changes
  documents are served at `/_rlocal/full/*` to a request carrying the stack's token (commit
  message and diff read).
- T3 Code v0.1.13 `[measured-S]`: its SSH launcher runs `sh -l` with a script on stdin, installs a
  self-contained server under `~/.t3`, forwards a port with `ssh -N -L`, and pairs. On the stock
  sandbox image the launcher exits 2 (`SHELL` is not in the exec environment; `/root/.profile` is
  bash-only and `/bin/sh` is dash); one guard line at the top of `/root/.profile` fixed it, and the
  server then answered HTTP 200 through the forward. `claude` and `codex` are in the image. The
  desktop app has no command to add an SSH environment; a headless route exists (`t3 serve` on the
  host, forward the port, `t3 auth pairing create --json`, a `t3code://pair` link) whose last step
  was not tested. T3's docs say not to run its server as root, or to set
  `T3CODE_SERVER_BROWSER_SANDBOX=0`; the sandbox runs as root.

## 2. The model

```
   user's machine                          base sandbox                       forks
 +------------------+   door B: tools   +--------------------+   tools    +-----------+
 | host + agent     | ----------------> | CORE (daemon)      | <--------- |           |
 | (home here)      |                   | repository         |            |  CORE     |
 +------------------+                   | watcher,generation |            |  each     |
                                        | builds, guard      |   tools    |  fork     |
 +------------------+   door A: host    | snapshot, export   | ---------> |           |
 | host UI          | ---- session ---> | seal, fork, ready  |            +-----------+
 +------------------+   runs in the VM  | agent (home here)  |
                                        +--------------------+
```

**Seamless means, concretely:**

1. **Same sandbox.** Either door opens onto a sandbox the other started. Nothing is converted.
2. **Same code.** One repository in the sandbox. An edit through one door is in the next read
   through the other.
3. **Same data.** One set of forked volumes. A migration run through one door has been run.
4. **Same results.** A check, a log, a run give the same answer through either door, at the same
   generation.
5. **Same life.** A sandbox with work in hand stays alive, and an abandoned one idles out,
   whichever door is in use and whether or not the user's laptop is awake (4.6).
6. **Same ship.** "Ship it" is one request with one meaning from either home (6.5).
7. **Same next step.** After "keep that one", "carry on" works from either home (6.6).
8. **No setup the user has to think about.** Opening a door is one request. rlocal prepares the
   sandbox for the host; the user signs the agent in where it runs, as on any machine.
9. **The work is always in the user's repository**, as branches, whichever door made it.

**The core, the same through both doors.**

1. **The workspace is a git repository** with history, on a branch named for the sandbox.
2. **The core learns of every change from its watcher**, not from a door. Each change moves a
   counter, the **generation**. **(v22)** The daemon then makes that generation live in the
   cheapest way that is correct: a dev server reloads, or a service is restarted, or an image
   is built (0.2). A core operation that reads the running code (run, check, logs, status)
   does not start until the current generation has been applied, and says which generation
   its result reflects (section 4.2). **"Applied" has two kinds**: live in a dev server or by
   a restart, and running the production image. Only the second can be verified; a check, a
   fork and a named save put every service on the production image first (0.3). (v25) Not any more: a check runs its production set beside the dev servers, and a seal takes that set down and promotes nothing (0.3).
3. **A fork is a copy of disk and data, restarted**, taken from a sealed source and usable only
   when ready on its own branch (section 5).
4. **Work leaves as git refs, continuously**: a work-in-progress snapshot on every generation
   change, exported to the user's repository by an attached client (section 3.2).
5. **Nothing is stranded**: eager export, plus Backboard's capture of the disk before a destroy
   that no client has declared safe (section 5.4, section 8 "What can be lost").
6. **Lifetime is decided from inside the sandbox, and held through a session only a client
   outside can start** [v1]. Work in hand keeps it alive **where an outside client has started
   the counted session**; nothing else does: not an open host, and not a sleeping laptop
   taking it away (4.6). Through v14 this read "owned from inside"; a sandbox on which no
   outside client started a session is held by nothing, and the one live run of a door-A turn
   with the laptop gone failed for that reason (gate 6c; 4.6).
7. **The platform's sandbox id is the identity and `Sandbox.name` its name.** **(v22)** A
   checkout holds pointers to its sandboxes, never the truth about them: the platform is
   asked before a pointer is used or closed (0.7). Nothing is written to the user's git
   configuration.
8. **Nothing blocks or intercepts the host's own tools or the user's own files.**

**The agent and the tools.**

9. **An agent has one home, and one instruction about it.** Every `railway_status` result begins
   with it: "Your workspace is `<where>`. Edit it with `<your own file tools | the workspace
   tools>`." Own file tools when the agent runs beside the workspace (door A; and the local
   target, where the workspace is the user's directory). The workspace tools when the workspace is
   a sandbox the agent is not running in (door B).
10. **Any sandbox the agent is not running in is reached through the workspace tools**, the same
    six, wherever the agent runs. A fork is always such a sandbox. So S2 and S9 are the same story
    through either door: fork, work in each fork through the tools, compare, keep one.
11. **The `railway_*` tools are present in both homes** and say the same things. Status, check,
    logs, fork, sweep, save and down do not depend on the door.

**Product behaviour, fixed; one line each.**

- Production is never written: environments are read with queries, volumes are forked.
- A sandbox's data is a fork, and the isolation guard is verified before any workload container
  starts, on every boot (section 5.2).
- The public feed serves no source and no logs (commit `75706c2`).
- An untracked secret-named file is not turned into a commit: work-in-progress and seed snapshots
  leave it out and name it (`secretFile`, `src/sync.ts` `[code]`, with one change: a `*.pem` or
  `*.key` is left out only if it contains a private-key marker, so a test certificate is not). A
  file the user or agent commits deliberately is a commit like any other, so no export is ever
  refused.

## 3. Core: code in, work out

### 3.1 Code in

**Seed (once, at create).** The client makes a git bundle on the user's machine and sends it in.
This needs no setup in the sandbox: no clone URL, no sign-in for git. The bundle from the checkout
is a **stand-in for** a `git clone` in the sandbox at create, which needs nothing on the user's
machine when the start commit is on the remote; uncommitted and unpushed work is the part that
still needs the user's machine (section 16).

1. Source: the user's checkout when the work starts from one. (v27) That is the only source
   built: a directory that is not a git repository is refused, with what to do (`seedable`,
   `src/seed.ts`). v21 added here "otherwise a bare clone the client
   makes under the rlocal home (`~/.rlocal/repos/<sandbox-id>.git`) with the user's own git";
   that was designed and is **not built** (no such path is in `src/` or `mcp/`, by search).
2. `git bundle create` of the history reachable from the start commit, sent through the Files API
   with its SHA-256. In the sandbox the daemon compares the SHA-256, runs `git bundle verify`,
   fetches into `refs/remotes/host/*`, and checks out the work branch. A bundle with a branch and
   an extra ref verified and fetched into such refs in an empty repository `[ran]`.
3. The user's uncommitted changes go as one separate commit built with a temporary index
   (`GIT_INDEX_FILE`, `read-tree HEAD`, `add -A`, `write-tree`, `commit-tree`). This left the
   user's HEAD, index and `git status` unchanged, did not run a failing `pre-commit` hook, and
   left out ignored files `[ran]`. It is labelled `rlocal: uncommitted at seed`; the work branch
   starts from it; export and ship report it apart from real commits.

A truncated bundle (cut at the head or the tail) still passed `git bundle verify`; the fetch from
it failed and created no ref `[ran]`. So integrity rests on the SHA-256 and on the fetch.

**Import (any time after).** A thin bundle of what the sandbox lacks, fetched into
`refs/remotes/host/*`; it verified where the prerequisites existed and failed `verify` where they
did not `[ran]`. Import never touches the working tree; using it is a `git merge` in the workspace.
After creation nothing outside overwrites the working tree. There is no re-seed.

| Case | Rule |
|---|---|
| History | Full history of the seeded branch. Seed time is unmeasured (build step 1). Rule: if a large repository's seed is over the budget set from that measurement, the remedy is a template that already holds the history, not a shallow seed. |
| Shallow checkout | Refused before create with "run `git fetch --unshallow`" (built: `src/seed.ts`, `seedable`). A bundle made in a depth-1 clone was created without error and then failed to fetch `[ran]`. |
| Submodules | **(v22) Not built.** A submodule is not carried into a sandbox; it is named in a warning (`src/seed.ts`, `submodules`). What follows is the plan, with what was run for it. Planned: each submodule's repository is seeded the same way and placed at its path at the recorded commit. Rebuilt this way with the submodule's URL unreachable, `git submodule status` showed the recorded commit, the superproject was clean and `git submodule update` exited 0 `[ran]`. Nested submodules `[unverified]`. An uninitialized submodule stays uninitialized and is named. Each submodule exports to the user's submodule repository under the same ref prefix. |
| Git LFS | **(v22) Not built, and what an LFS project gets today is unknown**: nothing in `src/seed.ts` names LFS. What follows is the plan. Planned: the LFS objects the seeded commit names travel with the seed, as files from the checkout's `.git/lfs/objects` into the sandbox's; new ones travel out with export. A needed object missing from the checkout refuses create, naming it. All `[unverified]`: git-lfs is not on the writer's machine and whether the sandbox image has it is not known. Rule: build step 8 runs it; if the image lacks git-lfs the daemon installs it at seed; if that cannot be done, a project with LFS is refused at create with the reason and the finding goes to the owner. The old upload is not kept for it. |
| Not a git repository | **(v22) Refused before create**, with what to do (`git init`, add, commit). No repository is made for the person. Built: `src/seed.ts`, `seedable`. |
| A project that is a subdirectory of its repository | **(v22) Refused before create**: a sandbox is seeded from a repository's top directory only, for now. Built: `seedable`. |
| A repository with no commit | **(v22) Refused before create**: commit once first. Built: `seedable`. |

**One model, and nothing falls back (v22).** The workspace path is the only path a sandbox
has (decisions workspace-is-the-only-path, no-workspace-means-refused; 0.1). The old upload
of a local tree is deleted for every project. Where the workspace path cannot run, the
command is refused in words and nothing else is tried: a directory that cannot be seeded
(the four rows above), and the production platform as a target. Submodules and LFS were to
be proven in build step 8 before the deletion. They were not: the deletion happened first,
submodules are warned about and not carried, and LFS is unknown. Both are owed.

### 3.2 Work out

**The export target is chosen at create and recorded in the sandbox's manifest**: the user's
repository when the work started from a checkout; otherwise the bare repository under the rlocal
home. A second machine exports to its own target by the same rule.

**Snapshot (daemon, on every generation change, coalesced).** The work-in-progress commit, built
with a temporary index as above, parent HEAD, at `refs/rlocal/wip/<branch>`. Untracked
secret-named files are left out and named. It is taken whether or not a client is attached.

**Export (attached client, when the daemon reports a new snapshot or commit; latest wins).** The
daemon writes a thin bundle against the tips the client's target has, with its SHA-256; the client
reads it through the Files API, checks the SHA-256, verifies, and runs `git fetch --atomic` with
explicit refspecs. With `--atomic`, a fetch in which one ref update was rejected exited non-zero
and created neither `[ran]`. The refs in the target are the record of what was exported.

**What the user sees in their repository: branches, and no remote.**

- `refs/remotes/rlocal-<first 8 of sandbox id>/<branch>`: commits, and nothing else. Shown by
  `git branch -r`. Never force-updated.
- `refs/rlocal/<id8>/wip/<branch>`: the work in progress. Replaced each time.
- `refs/rlocal/<id8>/old/<n>/<branch>`: the earlier tip of a branch the sandbox rewrote.

The last two are in a namespace no branch name can enter, so no branch can collide with them.
`status` names them; `git branch -r` does not show them. The collision the reviewer found in v3's
layout, reproduced: with the snapshot at `refs/remotes/rlocal-<id8>/wip/main`, fetching a branch
named `wip` failed ("cannot lock ref"), and under `--atomic` the other branch in the fetch was not
created `[ran]`. With the v4 layout the same fetch, with branches named `wip`, `old`, `foo.1` and
`feature`, exited 0 and created all of them; a sandbox with a branch named `wip/main` and one named
`rlocal/x` exported both beside the snapshots of `main` and of `wip/main` `[ran]`. The
`refs/rlocal/` refs and their objects survived `git gc --prune=now` and `git fetch --all --prune`,
and a plain `git push origin` did not send them `[ran]`.

**A branch deleted or renamed in the sandbox does not stop export.** The daemon sends its list of
branches with every bundle. Before the fetch, for each exported branch the target has that the
sandbox no longer has, the client moves the target's ref to
`refs/rlocal/<id8>/old/<n>/<branch>` and deletes that branch's snapshot ref, in one
`git update-ref --stdin` transaction; then it fetches. Nothing is lost: the old tip stays
reachable. The daemon does the same in the sandbox, in this order: drop the snapshot of a branch
that no longer exists, then write the new snapshots. Ran, each as one export after the change:
`wip/main` deleted and `wip` created; `fix` renamed to `fix/login`; `feat/login` renamed to
`feat`; a branch deleted with nothing in its place. In all four the transaction and the
`--atomic` fetch exited 0, the new branch was created, and the old tip was reachable under
`old/<n>/` `[ran]`. Without the move the first case fails with "cannot lock ref" (the reviewer's
finding, reproduced `[ran]`); and with the daemon's two steps in the other order the new
snapshot fails the same way `[ran]`, which is why the order is stated. If the client dies between
the transaction and the fetch, the vanished branch is already under `old/` and the next export
carries on. `status` shows such a branch as "deleted in the sandbox at generation `<n>`; its last
exported tip is kept at `refs/rlocal/<id8>/old/<n>/<branch>`".

No remote is configured and `.git/config` is not touched. With no remote of that name,
`git branch -r` listed the exported branches, and `git fetch --all --prune`,
`git remote update --prune` and `git gc --prune=now` left them in place `[ran]`. Editors and
hosting sites were not checked `[unverified]`. The refs are removed by the user
(`rlocal forget <sandbox>`; (v27) designed, **not built** as a command: `forgetRefs` in
`src/export.ts` has no caller, 16.2; until it is, the user deletes the refs with git's own
`git update-ref -d`) or by a destroy with `discard`.

Switching to a branch that conflicts with the user's uncommitted changes is refused by git and
changes nothing `[ran]`, so the tools never check an exported branch out in the user's tree; they
say how to look at it (`git worktree add`, `git diff main...<ref>`). Shipping is section 6.5.

**Who exports.** The **attached client**: one loop of client code on the user's machine (connect,
export on notification, relay for the tools of 6.3, ship). Through door B it runs inside the MCP
server. Through door A it is the process that holds the door open (6.1). As an exporter it is a
**stand-in for** a place off the sandbox that the work reaches with no process on the user's
machine. Where that place would be in production is a proposal with unknowns (16.4); in no home is
work in progress pushed to a branch. The fetch into the user's local repository is what is built,
because it runs on raildev with no git host and no sign-in. **One exporter per
target:** when two clients on one machine are attached to the same sandbox (a door-B MCP server and
a door-A process), the first to take a lock file in the target's git directory
(`rlocal-export.lock`, naming its process) is the exporter and the one that answers relayed
requests; the other reads the result. If the holder exits, the other takes the lock. What having
no attached client means is stated once, in 6.3.

### 3.3 Identity

| Fact | Owner | Where |
|---|---|---|
| A sandbox exists; state, domains | Platform, through Backboard | unchanged |
| Id, environment, lineage, **name** | Backboard | `Sandbox` row |
| Project, slice, export-target kind, seeded-from commit, HEAD at last seal | The sandbox | `/work/.rlocal/manifest.json`, daemon only |
| Branch, commit, uncommitted changes | The workspace's git | in the sandbox |
| Generation, applied, lock state, once-claims | The daemon | `/work/.rlocal/state.json`, `/work/.rlocal/once/` |
| What has been exported | The export target's refs | the user's repository or the rlocal home |

**Names.** Backboard exposes the existing `Sandbox.name` (9.1): set at create, returned on the
type, unique among an environment's live sandboxes. Resolving a name is one query, needs no stream
to any sandbox, and works while a sandbox is still preparing. A name is fixed at create. Destroyed
sandboxes can have shared a name: resume by name lists every capture and save with that name,
newest first, with id and time, and asks for the id if there is more than one.

On the user's machine: the export target's refs; `.railway/local/link.json` (which environment
this directory means); MCP job logs; and, in the attached client's memory only, the connection,
the last generation and hashes seen, and the local-change baseline. **(v22)** The checkout
also holds its pointers: the sandbox record, the "destroying" list beside it, the record of
what of rlocal's own code was sent, the template list, and the MCP server's
`target-<instance>.json`. v21 said build step 12 deletes them. It did not, and 0.7 says what
they are and why none of them is the truth about a sandbox.

## 4. Core: the daemon

### 4.1 What exists and what is added

As built `[code]`: HTTP on a Unix socket; `POST /apply` runs the same `upOnce` as
`rlocal up --reapply`, one at a time, under the apply lock; 409 and exit when rlocal's source
changed; 412 for other arguments than its own; starts are event driven. Added to that process: the
watcher and generation; the lock; routes for the barrier, `edit`, read, search, list, run,
snapshot, bundle, seal, ready, manifest. (v27) And since: what 0.2 to 0.4 and 0.13 name (`/dev`, `/plan`, the background production build, the production set, the daemon's lock, the named look). Because the process is replaced when rlocal changes,
everything it must keep is on disk. Callers: anything in the same machine (the `rlocal` CLI, the
MCP server when home is here), and the **connector** (7.1) for callers elsewhere.

**As the daemon is at `b4772d6`, where the text above and below does not say it** `[code-17]`
(numbers `[measured-L]`, `docs/speed/loop.md` section 13):

- **The apply does not block the daemon's loop.** The definition's evaluation
  (`evaluateAsync`, `src/evaluate.ts:136`), Docker's listings, the plugin probe and the guard
  (`ensureGuard`, `src/isolation.ts:234`) are awaited child processes. `/state` `loop.blocks`
  names every synchronous child that held the daemon 100 ms or more in the last five minutes
  (`watchSyncCalls`, `src/workspace-server.ts:1944`). Measured at `f0e27a4`, N=20 edits with
  a build in hand on one small sandbox: edit median 68 ms, slowest 545 ms, the loop's worst
  lag 500 ms. The target was no stall over 500 ms; one edit missed it by 45 ms.
- **A build is reused per service** by a fingerprint of its whole build context
  (`reuseBuild`, `src/build.ts:375`).
- **The health check is one process**, its tool found once per container (`probeTest`,
  `src/compose.ts:300`). It still means an HTTP 2xx on the health path; under the shell probe
  a 3xx is not healthy. Docker asks every 10 s once a container is healthy
  (`HEALTH_INTERVAL_SEC`, `:324`) and every 500 ms, 1 s or 2 s while it starts, by CPU count
  (`healthStartIntervalMs`, `:331`). **Docker's `unhealthy` is not believed until the
  container's own check has been run** (`ownCheckPasses`, `src/docker.ts:213`; used by the
  unseal's hold, the follower of an `up` at `src/cli.ts:1758` ((v27) "follower" here is the part of an `up` that waits for health, not the deleted process of 0.1 that followed a local tree), and `rlocal check` at
  `src/check.ts:139`): after a thaw Docker said `unhealthy` for containers that answered.
- **A new container's health is asked from the follower's own process**, by a connection
  to the container's address (`directProbe`, `src/probe.ts:120` `[code-19]`; `43419cc`,
  and `763931c`, without which no address matched and every asking fell back): an HTTP 2xx
  on the health path, Postgres's answer to a startup packet, Redis's PONG. No process is
  started in the container for it; an address that cannot be reached or is not healthy
  within 5 s falls back to the container's own check, and `RLOCAL_PROBE=exec` is the old
  asking throughout. **What it bought, measured: nothing in time** `[measured-L]`
  (`docs/speed/loop.md`, section 15: nine forks of one small base, like for like by steal;
  an `up` inside a fork took 24.1 and 29.2 s by exec and 23.6 to 27.5 s direct, and Docker's
  share of the vCPU was 22 to 30 % either way). What Docker uses while a slice starts is
  the starting of the containers, not the asking. It stays: one process tree less per
  asking, and not slower.
- **What a sandbox costs at rest.** On one small sandbox (1 vCPU: the small size when this was measured; small is 2 vCPU now, 0.5; (v27)) with the fixture's stack
  and nothing asked of it, the vCPU was 0 to 6 % idle with every check at 2 s, and about 60 %
  idle after the changes above. About half had been the health checks. At rest the daemon
  reads the process table from `/proc` (`procTable`, `src/workspace-server.ts:79`), asks
  Docker once a minute, and looks at its own lag every 250 ms; the state feed asks every 30 s
  and turns every 10 s, so the feed document's time moves every 10 s at rest.
- **A warning before a build that may not fit, never a refusal** (decision build-fit).
  Under 4 GB with two or more services running the apply says so and goes on
  (`buildFitWarning`, `src/build.ts:560`); `/state` `machine` carries memory, swap, load and
  out-of-memory kills while a build is in hand. **A home with a registered host needs at
  least 4 GB**, and `/state` `homeFit` says when it is under that (`homeFitWarning`, `:573`).
  Reason, seen live through door A `[measured-D]`: a home of 2,259 MB carrying T3's server,
  an agent and the stack stalled (CPU and memory pressure 90 and 84 %, `08fcc4b`), and a
  medium one passed the same story (`392994e`).

### 4.2 Generation and the flush barrier

- `generation` only increases and is persisted on every change.
- The watcher (on the workspace; ignoring `.git`, dependencies, build output, and what
  `.gitignore` excludes, the rules of `src/sync.ts`) raises it for every change, whoever made it: a
  native write through door A, an `edit` through the tools, a terminal, a `git checkout`. A burst
  is one generation. An `edit` request is one generation, returned in its reply.
- **(v22) Not every generation is built.** The daemon sorts each change (`classifyEdit`,
  `src/dev-mode.ts`): made live with no build (a dev server reloads, or the service is
  restarted on its mounted source), or built, or nothing at all when no running service is
  made from what changed (0.2).
- Builds coalesce on the latest generation. A build for an older one is cancelled when safe (an
  image build, a container replace not yet started) and left to finish when not (a pre-deploy
  command, a container mid-start). The background production build is stopped when an edit
  arrives (0.3).
- `applied` is the newest generation that is live: its dev servers reloaded or its services
  restarted and healthy, or its build finished and its containers run. A failed build, and a
  dev server that broke on an edit, are recorded against the generation.
- **(v22) Applied is not verified.** A generation that is applied in a dev server has not run
  as the production image. (v27) A check starts the production set of the generation beside
  the dev servers and changes no dev mode (`promote`, `src/workspace-server.ts`; `besideUp`,
  `src/beside.ts`), and only a check that passes there writes `verified` (0.3; 6.5). A seal
  starts nothing: it takes the set down and neither promotes nor builds. v22 wrote here
  that before a check or a seal the daemon puts every service on the production image;
  v25 withdrew that model and missed this sentence (round 22, h2).
- **Flush barrier.** A core operation that reads running code waits until (1) the watcher has
  flushed and (2) `applied` is at least the generation current after the flush, or at least a
  `needs` the caller passed. A failed build returns the failure, never an older result. (v27) For a check that is still so. A run is no longer refused: it is carried out against what ran before the failed edit and says so first (0.2, `ranBesideFailure`).
- **The flush sentinel is not a change.** The daemon writes a file in `/work/.rlocal/flush/` and
  waits for its own event. That directory is outside the repository, is watched by the same
  watcher, raises no generation, and is in no snapshot, bundle or build input. This rests on the
  watcher delivering events from two directories in order, which is `[unverified]`; W2 (a) is the
  test that fails if it does not.
- After a command run through the daemon exits, the daemon flushes again and reports a new
  generation if the command changed files.

**Verification from the agent's own shell (door A) must not silently hit the previous build.**
After a native edit the agent's reflex is `curl` or its test command in its own shell. Two things
make that right without the agent remembering anything:

(v27) **What "rebuilds" means below, and what is not known.** The hold's test is whether the
change falls in a service's build context (`rebuilds` in `src/workspace-server.ts`, from
`rebuiltBy` in `src/watch.ts`), whatever mode the service is in. Everything below was
written, and measured, when such a change led to a build. Whether a request is held the
same way while a dev server reloads, or while a service restarts on an edit, is
**unknown**: not traced and not run (0.10, W22). What a browser sees during a restart on
an edit is unknown too.

1. **The router waits.** Inside the VM every service is reached at the address `railway_status`
   gives (`http://localhost:<port>`, served by rlocal's own router; (v28) the inside skill gives the form `http://<service>.localhost`, `mcp/skill-inside.ts`). A request arriving there from
   the VM's own network namespace (the agent's shell) for a service that the pending generation
   rebuilds is held until that service is ready at that generation (its own new replicas all
   ready; "During a build", below), for at most 60 s. A request from one workload
   container to a sibling by its internal name is never held, so a build of one service does not
   stall the others by that route (a sibling called by its PUBLIC address is held: below); nor
   are requests to a service the pending generation does not touch. Then it is passed on, with the response header
   `X-Rlocal-Generation: <n>`, the service's label (defined below). If the bound passes, or the build failed, the router answers 503
   with a body the agent can read: "rlocal: generation `<n>` is still building (`<stage>`)" or
   "generation `<n>` failed to build: `<first lines>`; this is not your service answering". So an
   own-shell `curl` or test sees its change, or an explicit "still building". A 503 carries
   `Retry-After` and the same words. **A caller with a short timeout** has two outcomes, neither a
   silent stale answer: if it sends `X-Rlocal-Wait: 0` ((v27) the header `x-rlocal-wait` is built; `RLOCAL_WAIT` and an `rlocal wait` command were not found in `src/` or `mcp/`: **not built**; the skill gives test suites
   `RLOCAL_WAIT=0` and `rlocal wait` to run first) it gets the 503 at once; if it does not and its
   own timeout is shorter than the hold, it gets its own client's timeout error. Every response from the router, held or
   not, public ones included, carries `X-Rlocal-Generation: <the service's label>` and, while a
   generation is not yet applied as a whole, `X-Rlocal-Pending: <n>`.
   **`X-Rlocal-Pending` is not built on the held local site** [r3]: there the hold's answer
   leaves it out when the label equals the generation `[reviewer]`, and the site copies only
   `X-Rlocal-Generation` from the hold to the response (`heldSite` in `src/compose.ts`:
   `copy_headers X-Rlocal-Generation`) `[code-11]`, so an answer from the VM's own shell carries
   no `X-Rlocal-Pending` at all. The public site carries it. Nothing a caller concludes from the
   header is wrong either way: its absence on a local answer says nothing, and a local answer is
   always a held one. The sentence above is the design; the local site is to follow it.
   The router is rlocal's (`src/compose.ts` `[code]`), so nothing of the host's is touched. That
   the router (Caddy) can hold a request on an answer from the daemon was `[unverified]` through
   v7; it is built with `forward_auth` and was run on local Docker (`docs/speed/loop.md`, "The
   router's hold") `[reported]`.
2. **`railway_run`, `railway_check`, `railway_logs`** pass the barrier, as through door B, and
   `rlocal wait` is the barrier alone.

**The same at the public address, for every client that is not a browser** (`docs/decisions.md`:
public-hold, public-hold-2, public-hold-3; new in v8, changed in v9). A door-B agent's reflex
after an `edit` is the same `curl`, aimed at the sandbox's public address. Through v7 that request
was not held and saw the running version. In the first filmed thread on the product's tools the
agent verified that way in 4 of 5 change turns, twice as a 60-try polling loop
(`docs/speed/probe.md`) `[reported]`. What a poller there saw before the hold, live, one rebuild of
a two-replica service: 30 s of the old replicas, then 11 s in which every answer was 502, then
3.5 s of the new replicas under the old generation's header (`docs/speed/loop.md`, "Public requests are held too") `[reported]`.

*The rule.*

- **Who is held.** A request to the public address whose `User-Agent` does not begin `Mozilla/`
  is held exactly as one from the VM's own shell is: only while a generation that rebuilds its
  service is pending; the same label on the answer; the same 503 with `Retry-After` and the same
  words when the build failed or the bound passed; `X-Rlocal-Wait: 0` gets the 503 at once. A
  client that sends no `User-Agent` is held.
- **A browser is never held, and never depends on the daemon.** A client whose `User-Agent`
  begins `Mozilla/` is a browser. It sees the running version, with the two headers. A person's
  preview must not hang on a build. The test is the `User-Agent` alone: node's own `fetch` sends
  `Sec-Fetch-Mode: cors` with `User-Agent: node`, read live in the router's log, and a script an
  agent writes with `fetch` must be held like its `curl` `[reported]`. v8's "or sends
  `Sec-Fetch-Mode`" is withdrawn (public-hold-2).
- **rlocal's own feed is exempt** by the `User-Agent` it sends (`rlocal-feed`). **Nothing of the
  platform's is exempted, because nothing of the platform's was seen asking**: of 269 lines of one
  sandbox's router log, 204 were the feed's, the rest the builder's own sampler and one `curl`,
  and none was the platform's `[reported]`. One sandbox, one log. The rule stays for the day one
  appears: whatever of the platform is found asking is exempted by name.
- **The bound is 60 s, by decision.** It has to be shorter than the edge's own timeout, or the
  caller gets the edge's error in place of the words. On raildev it is far under it: a request
  answered after 20, 45, 70, 100, 130, 190, 250 and 310 s with no byte before came back 200
  through raildev's edge every time `[reported]`. Production's edge is not measured, and this
  project does not touch it. There is today no separate bound for a public hold: the public
  site's question carries `public=1` and the hold's server ignores it `[reviewer]`. If production
  needs a shorter one, that parameter is where it would be read.

*Who that is, besides the agent, and what each gets.* The rule is not "the agent's `curl` is
held". It is "every caller of the public address that is not a browser is held, or told". The
callers:

- **The agent**: its `curl`, its test command, a script it writes. This is who the hold is for.
- **A workload that calls a sibling by the sibling's PUBLIC address** (a web service that renders
  on the server and calls its API at the API's public domain). It is held like any client that is
  not a browser. By the sibling's internal name nothing is held. The cost, stated: a person's
  browser asks the web service and is not held; the web service's own request to the API is held
  while the API rebuilds; **the person's page then hangs for that time, at most the bound.** That
  is accepted by decision (public-hold-3, item 2), and it is the reason for the per-service
  release below. Neither case was run.
- **Webhooks, callbacks, API clients and monitors of other parties.** They are clients that are
  not browsers. They cannot send `X-Rlocal-Wait: 0`. During a rebuild of the service they call
  they are held up to 60 s, which is past many senders' own timeouts, where through v7 they
  reached the running version. Accepted by decision (public-hold-3, item 3): a sandbox is where
  the code is being changed, and an answer from the old code is the wrong answer for whoever is
  testing the new.

*During a build, and after one fails.*

- **The hold on a service is released when THAT service's new replicas are all ready**, not when
  the whole generation is applied; and the label `X-Rlocal-Generation` on a service's answers is
  that service's: the newest generation whose replicas of it are all ready (public-hold-3, item
  1). Why: one generation that rebuilds two services, one of which calls the other's public
  address while starting, would otherwise wait on itself for the bound and could fail the apply.
  It also closes most of the time in which new code answers under the old label. This is the
  hold's rule on both sites, the VM's own shell included. **The flush barrier is unchanged**:
  `railway_run`, `railway_check`, `railway_logs` and `rlocal wait` ((v27) the daemon's `/wait`; no such command is built) still wait for the whole
  generation to be applied. (v27) Except a run after a failed edit, which is carried out beside the failure (0.2).
- **The label, defined** (lifetime-and-labels, item 4). A service's label is the newest
  generation that service is ready at. A generation that rebuilds the service makes it ready
  when its new replicas are all ready. **A generation that does not rebuild the service makes it
  ready at that generation at once**, so an agent that edits (generation `n`) and then asks a
  service its edit did not touch gets `X-Rlocal-Generation: n`, not the number of the last
  generation that happened to rebuild that service. A label is therefore never below the applied
  generation, may be ahead of it, and is never ahead of the code that answered.
- **Two numbers, and which is which.** There are now two generations a caller can be told.
  **A tool's result names the generation it waited for**, which is applied as a whole:
  `railway_run`, `railway_check`, `railway_status` ("generation `n-1` applied, `n` pending").
  **An answer from a service names that service's label.** So a `curl` can carry `n` a moment
  before `railway_status` says `n` is applied; both are right. `X-Rlocal-Pending: n` says that
  generation `n` is not yet applied as a whole; on an answer whose label is already `n` it says
  nothing against that answer. With it present an answer is from the labelled generation or from
  `n`; without it, from the labelled one.
- **What a stale answer is** (the same item). An answer given under a label older than a
  generation that was raised **for that service** before the request arrived. A generation that
  does not rebuild a service is not raised for it. For a held client the count is zero by
  construction; this is the definition of the stale-read count below and of `stale` on the
  daemon's `/state`. It replaces "while `applied` was behind `generation`", which the
  per-service release made false: a correctly released request to the first of two rebuilt
  services is answered while `applied` is still behind.
- **A build longer than the bound.** The held client gets the 503 with the words after the
  bound, and asks again. Live, one rebuild that took 288 s: a `curl` client got four 503s with
  the words, each after 60 to 70 s, then one request held 30.2 s and answered by a new replica
  under the new generation; no answer from the old version and no 502 `[reported]`. That is what
  the agent's 60-try loop meets on a slow build.
- **A build that stays failed.** For as long as it stays failed (until a newer generation
  builds), a client that is not a browser gets the 503 with the failure's words at once, every
  time; a browser gets the running, older version with the two headers (public-hold-3, item 3).
  So a sibling or a third party is refused by a service that is up. That is the truth an agent
  needs and a cost to every other such caller; it is accepted by decision and said here.
- **A public request does work in the daemon.** Each request that reaches the hold makes the
  daemon flush its watcher, and one to a service with a pending generation starts that build if
  it has not started `[reviewer]`. So a caller outside the sandbox can start a build ((v27) today: can start a generation being made live, which is a reload, a restart or a build, 0.2; not traced again). It is cheap
  and it is intended.

*When the hold cannot be reached.* Since v8 a caller that is not a browser depends on the daemon
answering the hold; a browser does not. The daemon does not answer while it is being replaced by
newer code (the old one is told to go before the new one listens `[reviewer]`) or after a crash.
**Rule: the router fails open, on both sites.** The request is passed on unheld with
`X-Rlocal-Daemon: gone` and **no generation label** (public-hold-3, item 4). The router never
invents a generation, and the missing label is how a caller can tell that this answer was not
checked against a build. **Who counts such a pass** (q6): the daemon was not there, so it cannot
count it as it happens. The router logs the pass with the header, and the daemon reads the
router's log when it is back and counts it as `daemonGone` on `/state` `[code-10]`. A pass that
happened while a build was pending cannot be told from one that did not by the daemon alone, and
no count on `/state` says it: `unheldWhilePending` does not include these passes (below) [r2].
**The source of that count is the router's log joined to the daemon's build log**: the router's
log has every such pass with its time (`daemonGone` in `parseRouterLog` `[reviewer]`), the build
log has when a generation was pending, and the passes that fall inside a pending build are the
count. The transcript is used only to say which of them were the agent's own requests; it cannot
be the source, because it shows the agent's `curl` and not the `X-Rlocal-Daemon: gone` header
unless the agent printed headers `[reviewer]`. **`stale` is blind across a restart of the daemon**:
what was raised for which service is kept in the daemon's memory (`raised` in
`src/workspace-server.ts`, a field of the process, written to no file) `[code-11]`, so a request
answered before a restart and read from the log after it is compared against nothing. For a story
run the join above covers that window too.

*Built, in two commits* ((v27) v21's heading said "and decided but not yet built"; the second bullet says it is built).

- **Built** (commit `bac05a6`): the `User-Agent` test and the feed's exemption (`PUBLIC_UNHELD` in
  `src/compose.ts`) `[code-8]`; the public site asking the same hold as the local one, with the
  same bound and words. Proven by a unit test against a real Caddy with the generated file
  (`curl`, node's `fetch` and a client with no `User-Agent` are held; a browser and the feed never
  ask the hold) and by one live run through raildev's edge, by its builder (`docs/speed/loop.md`, "Public requests are held too")
  `[reported]`. As built at that commit ((v27) changed in the next bullet's commit) the hold passed when the whole generation is applied, the label is the
  generation's, and a hold that does not answer fails the request with the router's own error
  (there is no error handler in the generated file) `[reviewer]`.
- **Decided, and built: committed in `26f5844`** [r1] (public-hold-3; read `[code-10]`, and
  `[reviewer]` for the commit): the
  per-service release and label (`readyAt`, `serviceReady`, `liveOf` in
  `src/workspace-server.ts`; a label file per service that the router reads,
  `serviceGenerationFile` in `src/compose.ts`); failing open (`failOpen` in `src/compose.ts`: an
  error while the hold is being asked passes the request on with `X-Rlocal-Daemon: gone`); and
  the counts on the daemon's `/state`, under `router`: `local`, `publicHeld`, `publicUnheld`,
  `stale` (expected 0), `unheldWhilePending` (a count, not a fault: requests the router does not
  hold, which are a browser's and the feed's, answered while a build was pending. **It does not
  count fail-open passes** [r2]: `observe` adds to it only for a request that was not one the
  router holds, and a fail-open pass of a held client is counted as `daemonGone` and nothing else
  `[code-11]`; v10 said otherwise and was wrong), `daemonGone`, and up to ten `staleSamples`.
  **Since `2259fd3`** `[code-19]`: which services a change rebuilds is judged against the
  build contexts of the plan LAST APPLIED, not of the plan the daemon started with, and a
  change to the project's definition alone holds every routed service (`rebuiltBy`,
  `src/watch.ts:417`; called at `src/cli.ts:994`); `/state.services` gives the generation
  each service's live replicas run (`servicesState`, `src/workspace-server.ts:958`). Unit
  only. Before it a change to the definition held no service. One hold of 61.1 s that then
  answered 503 with the reason in words was seen by the daemon's owner `[reported]` (it is
  in no committed record the writer read). `stale` is
  counted as defined above (`observe`), with one limit the code states: on a public site the
  label is the daemon's own file, not the replica's word, so the count proves that the hold let
  nothing through early and cannot prove which replica answered. **A service the
  generation does not rebuild is marked ready at once, at the moment the generation is raised**
  [r1]: `onGeneration` calls `relabel` before it publishes `[reviewer]`, and `relabel` walks the
  generations raised since the service's own label, in order, and moves the label past each one
  that does not rebuild the service (`relabel` in `src/workspace-server.ts`) `[code-11]`. It
  moves **under two conditions, both conservative**: what the generation rebuilds is known (a
  raise with no list of services stops the walk), and the generations are consecutive (a raise
  that is not the label plus one stops it). Where either fails, or the generation rebuilds the
  service, the label stays until the generation is applied and the request is held instead. So a
  label is early only when it is known to be right. None of this has a live run in the committed
  record `[reviewer]`.

- Still not held: a request to a sibling by its internal name; a request to a service the pending
  generation does not rebuild; a browser; the feed.

**Known and not built: a window of 502 that a browser sees.** Replicas of a service are replaced
together `[reported]`. Between the old containers stopping and the new ones answering, the public
address answers 502: 11 s in one run and about 20 s in a second, both with two replicas
(`docs/speed/loop.md`, "Public requests are held too") `[reported]`. A held client waits through it and never sees it. A browser, which is
never held, does, on every edit that rebuilds a service with more than one replica ((v27) that is now only an edit that forces a build, 0.2); section 8's
row for S1 says so. Replacing replicas one at a time would close it; the builder's record sketches
it, and it would make old and new answer side by side for a browser during the roll. It is not
designed here and not built. **The header lag**: after the swap the new replicas answered under the
old generation's label for 3.5 s in the first run and about 15 s in the second. The cause is
known: the router labels from the daemon's two files; a new replica answers from the moment it is
up; the daemon calls the generation applied only when every replica is ready and the apply has
ended `[reported]`. What holds: the label is never ahead of the code; with `X-Rlocal-Pending: n`
present the answer is from the labelled generation or from `n`; without it, from the labelled
one. A held client never sees the lag. The per-service label shortens it for a browser.

**From inside the sandbox, the agent verifies at the in-VM addresses; the public address is what
the person opens** (6.7, item 5). On raildev a request from the agent's own shell in the
sandbox to the sandbox's own public address, or to its fork's, does not connect (`curl` exit 7,
"could not connect" after 32 ms), while the same addresses answer 200 from outside
`[measured-D]`. Whether that is raildev's topology alone or true of the platform is `[unknown]`.
The design does not depend on which: inside, every service is reached at the address
`railway_status` gives (item 1 above), the router holds there, and **the tools' words in that
home must give the in-VM addresses for verifying and name the public address as the one to hand
to a person**. In gate 3 the agent tried the public addresses, got nothing, and reported "I
could not reach `try-1`'s addresses from this machine" `[measured-D]`: the words it had been
given did not tell it which address was for what. (v27) Built in the inside skill (`INSIDE_WHERE`, `mcp/skill-inside.ts`: the public addresses "may not connect from here"); the three tools' own words were not checked. v21: To be built in the wording of the inside
skill and of `railway_status`, `railway_fork` and `railway_check` from inside.

**Not covered, said plainly:** a command that bypasses the router: `docker exec` into a container,
a container's own address, a direct database connection, a process the agent started itself. Those
see whatever is running.

**Counted.** Every story run records a **stale-read count**: held requests, from the VM's own
shell or at the public address, that were answered under a label older than a generation raised
for that service before they arrived (the definition above; zero by construction through the
router; the router's log proves it, and the daemon reports it as `stale` on `/state`); own-shell commands that bypassed the router while a build was
pending (from the transcript against the daemon's build log); and, through door B, the agent's
own requests to the public address that were not held while a build was pending, which are only
those sent as a browser (a browser tool, or a `curl` given a browser's `User-Agent`) and those
passed while the daemon was gone. The requests sent as a browser are counted from the transcript
against the daemon's build log, not from the router's log: the log cannot tell an agent's browser
from a person's. The passes while the daemon was gone are counted from the router's log joined to
the build log, with the transcript saying only whose they were ("When the hold cannot be
reached", above) [r2]. As
built ((v27) through v9; since then the public site is counted too, with the limit said above) a stale read is counted from the router's log for the held local site only `[reviewer]`. A
request to the public address from a client that is not a browser, with the daemon answering, is
zero by construction, as inside. Every tool result names the
generation that is live, so the agent can tell. What cannot be counted: requests from a person's
browser, and anything the agent does that is not in the transcript. A run with a non-zero count is not
green. First measured by the probe (7.3).

### 4.3 The lock

| State | Meaning | Requests to the daemon |
|---|---|---|
| `preparing` | a freshly booted disk is running the ready procedure (5.2), **or is a copy that nobody has yet made ready** (step 0) | refused with 503 and the step; only `/state` and `/ready` are answered |
| `failed` | a ready step could not be completed. Terminal. | refused, with the step and reason; the sandbox is listed as failed and can only be destroyed |
| `open` | normal | served |
| `sealing` → `sealed` | requests drained; no git process running; (v27) the production set taken down if one is up (0.3); workload containers frozen, or stopped and removed as the fall-back (4.4); synced | reads served; `edit` and run wait, bounded, then report "sealed for fork/save" |
| `closing` | set by destroy; never left | `edit` and run refused; reads served |

The lock orders requests to the daemon. It cannot stop a process in the VM writing a file directly
(a door-A agent, a terminal), and the design does not try. The watcher keeps counting; if the
generation moved while sealed or closing, the result lists the files that changed.

**The lock is on disk and survives the daemon** `[code-17]` (`takeLock`,
`src/workspace-server.ts:643`). A daemon that replaces another reads the lock before it
listens: `sealed` and `closing` are kept, and frozen containers stay frozen for the
successor's unseal to thaw. A lock file that names another sandbox is not taken (the disk is
a copy). A seal that was caught at `sealing` is not a seal: nobody was told "sealed", so the
workspace opens, its services are started again, and `/state` says the seal was interrupted.
A daemon is never replaced while `sealing` (`src/cli.ts:1136`). Measured once
`[measured-L]`: a daemon replaced while sealed came back sealed, and the unseal by the new
one took 31.3 s on the stopping seal. **This is what "the daemon keeps the seal across its
own replacement" of decision sweep-chain asks**; before it, a base whose daemon was
replaced under a seal came back open and four copies were taken of an unsealed base (run
13 `[measured-C]`; no workload ran in a copy). **The client sends nothing to a sealed base**
(`6d6d27f`), which is what had replaced that daemon.

### 4.4 Seal, and the teardown prepare

**Seal** ((v27) this paragraph describes the stopping seal, which is now the fall-back; the notes under it say what the default does) (fork and save, where data must be clean): take the lock; wait for requests in flight and
the build; confirm no git process is running; build the work-in-progress commit; stop workload
containers in reverse start order with their normal signal and remove them; record HEAD, branch and
generation in the manifest, **with this sandbox's id** (`src/workspace-server.ts:789`
`[code-17]`: that id is what makes a copy of the disk come up `preparing`, 5.2); `sync`. If a
container will not stop in time the seal fails, the lock reopens, and the fork or save is
refused naming the container. Unseal starts the services again.

**(v24) What the paragraph above leaves out, as built.**

- (v25) **The seal promotes nothing and builds nothing.** v24 said here that it first
  puts every service on the production image. That was so until the check moved beside
  the dev servers. Now the seal takes the production set down, if one is up, and then
  freezes or stops the dev containers as they are (0.3).
- **The freeze is the default kind of seal** (below): the containers are paused, not
  stopped and removed. The stop is the fall-back.
- **A sealing take's manifest is written by the daemon, inside `/seal`**, in that take's
  own file (5.3; decisions take-steps-in-the-daemon and one-manifest-per-take).
- (v25) **After an unseal the services are as they were: dev servers.** A thaw leaves
  them as the seal found them. A start after a stopping seal comes back as last applied
  (`applyMode`, `src/beside.ts`), and the last apply was not a promotion. v24's sentence
  that they are on production images, and its planned `unseal-returns-to-dev`, are
  withdrawn; that branch is dropped.

**A seal says what it waits for, and its first wait is bounded** (`dd07fd2`;
`src/workspace-server.ts:986-995` `[code-19]`; unit). The first step waits for requests in
flight and the build in hand. While it waits, `/state.sealing { waitingFor, forMs }` says
for what; the step's line keeps it; the wait ends at ten minutes or the caller's `waitSec`,
and then the seal is given up and the workspace reopens with the reason. The build is
waited for, not aborted: the saved disk must hold the image its workspace asks for.
(v27) "The build" is the generation being made live, and a check in flight. A seal itself
builds nothing (0.3). What becomes of a background production build that is in flight
when a seal is asked was not found in the code: **unknown**. Why: a
named save spent 132.3 s in the seal, 107.0 s of it in this step, and nothing said whether
it was a build or a command (run 24 `[measured-C]`). Seen live since: a named save's seal
printed that it waited 28.0 s for "generation 10 is being built and applied" (run 29
`[measured-C]`).

**The start after an unseal is the daemon's to finish** (`b5fc2e3`; `[code-19]`). Found
live `[measured-L]` (`docs/speed/loop.md`, section 15, "A base stayed down after every
fork"): on two small bases nobody had edited, after a fork's unseal only the router ran and
the public address answered 503. The daemon's own start after the seal had been refused
with "not running here any more", the rule meant for a follower's re-apply after `down` ((v27) the old follower, deleted: 0.1); a
seal removes every workload container on purpose. The base stayed down until a file was
edited, and a new daemon on such a disk did nothing either. As built now: that start is
never refused that way (`src/cli.ts:1373-1376`); one that fails is tried again by the
daemon after 10 s and 60 s and said in `/state.startFailed`
(`src/workspace-server.ts:746-752`); an unseal and a starting daemon clear the old failure
first. Seen live after the fix, by the same record: a new daemon started the down workload
by itself in about 30 s; seal, 20 s, unseal: started in 17.8 s, 200 at the public address.
Not established, by the record's own word: why the listing of containers was empty when the
start was refused.

**The freezing seal** (decided: `docs/decisions.md`, seal-freeze). In place of "stop and
remove": the apps are paused, each store runs its own durable command, the stores are
paused (`freezeWorkload`, `src/docker.ts:170`; the thaw is `thawWorkload`, `:199`)
`[code-17]`. **If any store's durable command fails, the whole workload is stopped cleanly
instead**, as above, and the seal's reply and `/state` `sealFellBack` say why
(`src/workspace-server.ts:733`).

**The freeze is the default seal** (decided: seal-freeze-3, after seal-freeze-2's three
runs, below). **Built** `[code-20]` (`dc8f273`; `sealKindOf`, `src/docker.ts:147`: the
freeze unless `RLOCAL_SEAL=stop`; asked at `src/cli.ts:930`). The stop stays in two
places: as the fallback (a store whose durable command fails, a store of an unknown kind,
a service with a volume that is not a store), and behind `RLOCAL_SEAL=stop`. One `/seal`
may say its own kind (`{ kind: "stop" | "freeze" }`, `src/workspace-server.ts:1967`), so
both can be measured on one base; the reply holds `frozen` exactly when the workload was
frozen and `fellBack` when a freeze was meant and a stop taken. The client sends a kind
only when `RLOCAL_SEAL` is set in its own environment, and records the kind the daemon
says it took, not the kind asked (`sealAsked`, `sealTook`, `src/sandbox.ts:726-739`;
`1fd53f5`). Unit. **(v27: as it stood at v21; the next note says what has run since) The three runs were made with the daemon started under the old switch,
`RLOCAL_SEAL=freeze`. The freeze taken as the default, with no switch, under the client's
checks in a sweep, has not been run live.** (v24) It has been since: the sweep's run 30-A took the freeze as the
default with no switch set (decision seal-freeze-shown-so-far; the decision was read, the
run's own files were not).

**What made it the default: three live runs, reported. Not a review** (decided:
seal-freeze-2, which amends seal-freeze on y3 of round 17). A pass of a version did not
turn the switch. It turned when each of these had run live and was in a report:

1. **a named save taken under the freeze and started**, with `git fsck` and the check of
   5.3 (what the save vouches for);
2. **a crash while frozen recovered**: the daemon killed and the machine's processes
   restarted with the workload frozen, and the workspace comes back sealed, thaws, and
   serves (unit-tested only when this list was set; (v27) run live since, below: the daemon killed while sealed and frozen passed);
3. **five forks of one frozen base, each valid**: every store answers, and rows and
   checksums equal the base's at the seal.

This is the same bar the same-slice fallback was held to (a live test before a default).

**The three runs are in** (`test/reports/seal-freeze-live.json`, `1b200c0`; the daemon
owner's record, read whole, not re-run; small sandboxes, two slots, driven by hand from
scratch scripts by the report's own word). What each shows and does not:

1. **A named save under the freeze, and a start from it: pass** (tree `01aa989`). The save
   took 32.5 s; the seal answered in 3.8 s and the base was sealed 25.1 s; the client's
   checks passed with the five workload containers paused, and the save was renamed from
   its unchecked name. The base's containers were never restarted. The start from the save
   took 66.3 s: disk check passed, lock `preparing` before `/ready`, Postgres "was
   interrupted ... automatic recovery ... redo done", 12 of 12 checks. The database's dump
   (955,004 inserts), the Redis key and the bucket's object were equal on the base before,
   the base after and the copy. *Not shown*: `git fsck` is not in the report's record of
   this run.
2. **A crash while frozen.** (a) **The daemon killed while sealed and frozen: pass.** The
   containers stayed paused; a successor daemon was there within 10 s and read the lock as
   sealed and frozen; the unseal thawed in 0.4 s and the data was equal, Postgres never
   restarted. (b) **The machine going away: shown only as far as the platform allows.**
   Every process in the guest killed: the platform went on listing the sandbox RUNNING,
   exec answered, the address answered 502, and nothing was started again in ten minutes.
   The guest's init ended: the platform listed the sandbox FAILED and **kept no capture**,
   so there was nothing to resume (done twice). A frozen base destroyed with its capture:
   the resume read the capture as vouched (5.3, point 6), came up `preparing`, found no
   frozen container, and Redis and the bucket were equal to the base's; **the database was
   not the base's, because a teardown capture does not carry the mounted volume** (seen
   again in the second slot with the volume forked: the resume's database was the
   environment's fork, started by recovery, without the base's marker rows). So "a frozen
   Postgres reaches a resume through a teardown capture" is not shown and, by these three
   platform facts, cannot be on this path. Postgres starting by recovery from a paused
   state is what runs 1 and 3 show.
3. **Five forks of one frozen base, each valid: pass** (tree `396f892`, so the five were
   five copies of the one sealed base). Seal answered in 4.2 s, the client's after-check
   ok, the forks running after 42 s and ready after 88 to 95 s. In each fork the stores
   answered, rows and checksums equalled the base's (955,006 inserts), Postgres started by
   recovery, 12 of 12 checks. The base afterwards: open, 200 at its address in under a
   second, the same Postgres process.

**Decided, not shown** (d1 of round 19; (v24) this paragraph is as v21 had it, and six of the ten conditions have been shown since: see the note under the table below). The three runs were enough to decide: the data
was equal on the base before, the base after and every copy, and the stop is one variable
away. They do not meet seal-freeze-2's conditions to the letter, and no sentence here says
they do: condition 1 asked for `git fsck`, which is not in the record; condition 2 asked
for the machine's processes restarted, which the platform would not do, and that leaves
unshown the case that can happen (Docker gone or a container dead while the lock says
frozen, where the unseal finds nothing to thaw and must start the services: `thawWorkload`'s
`missing`, unit only); all three were driven by hand with `RLOCAL_SEAL=freeze` set, so
`sealKindOf` as the default and the client's `sealAsked` and `sealTook` had not run then ((v27) they have since, in run 30-A); and
one prepare's container step timed out for a reason nobody knows.

**seal-freeze-3 is called SHOWN when the first default-freeze sweep has these ten in its
report** (the reviewer's list, kept in its order). Until 1 to 6 are in, W7's freeze leg is
"seen by hand behind the old switch". (v24) Conditions 1, 2, 3, 5, 6 and 7 are in, by run 30-A. Condition
4 is not, so by this sentence's own test 4, 8, 9 and 10 are what is owed before the word
is "shown".

| # | What must be in the report | Who runs it |
|---|---|---|
| 1 | No `RLOCAL_SEAL` in the daemon's or the client's environment, and the seal's reply says frozen and not `fellBack`, each pass | the sweep harness |
| 2 | The base's after-check ok with the workload paused, and no fork refused | the sweep harness |
| 3 | In every fork: Postgres's log says it recovered and the redo was empty ((v27) restated below as "a redo of a few records, data equal"); a marker row written just before the seal is there; rows and checksums equal the base's at the seal; the Redis key and the bucket's object equal; `rlocal check` n of n | the sweep harness |
| 4 | W7's leg as written: a loop writing rows and files until the seal, and the fork's last row matches its last file | the daemon owner's live slot |
| 5 | `git fsck --full` and `git status` in the base after and in each fork | the sweep harness |
| 6 | The base after the unseal: the same container processes (start times unchanged), 200 at its address, the time from unseal to the barrier, and how long it was sealed for n forks, with pace and steal | the sweep harness |
| 7 | The `stop` pass on the same base, at like pace, for the comparison | the sweep harness |
| 8 | At the end a teardown of a fork and of the base: the prepare's container step timed and its manifest written | the daemon owner's live slot |
| 9 | Once: a container killed while frozen, then the unseal: services started and data equal | the daemon owner's live slot |
| 10 | Once: a service with a volume that is not a store, and the reply says it fell back | the daemon owner's live slot |

The harness records its six and counts sandboxes left behind (`362b526`; `sealFacts`,
`test/harness/workspace.ts`; the rules in `test/harness/sweep-facts.ts`, unit by the
commit's account). **(v22, round 20's e4.)** "Records" is the word, not "checks", for two
things: the database's redo after a freeze, and the marker at the seal. The harness writes
both down and judges neither. They were read by a person in the run's evidence files
(decision seal-freeze-shown-so-far): the marker is a real Postgres row and is in every
fork; the redo is not empty but 88 to 208 bytes, done in 0.00 s. So condition 3's "empty
redo" is restated as "a redo of a few records, data equal". **Where the ten stand (v22)**:
1, 2, 3, 5, 6 and 7 are shown by the sweep's run 30-A; 4, 8, 9 and 10 are still owed. This
writer read the decision, not the run's files.

**Stop against freeze, one sample each at like pace** (the same report): the seal answered
in 5.5 s against 1.4 s, and the services were back 15.9 s against 1.5 s after the unseal.
A direction, not a distribution. **Not established**: why one teardown prepare's container
step timed out at 10 s on the frozen workload; it did not recur, a paused container was
removed in 0.6 s in the guest, and since `689b5fe` such a prepare writes no manifest (below).

**Which services can be frozen** (seal-freeze-2). **The two tests read the plan last
applied, not the plan the daemon started with** (`30c42d6`; `src/cli.ts:936-940`
`[code-20]`; unit; finding b3), so a service or a volume added by an edit after the
daemon started counts. A store is a database service or the
bucket store (`src/cli.ts:903` `[code-18]`), and each has a durable command the freeze knows
(Postgres `CHECKPOINT`, Redis `SAVE`, the bucket store's files by `sync`; `DURABLE`,
`src/docker.ts:156`). A store of any other kind is not frozen, and the whole workload is
stopped instead: built. **A service that has a volume and is not a known store has no
durable command, so its presence makes the whole workload fall back to the stop: built**
(`7eabb17`; `src/cli.ts:923-931` `[code-19]`: the freeze is given a second test, a service
that is not a database and mounts a volume, and such a service is named before anything is
paused; `/state` says `sealFellBack`). Unit only; not run live. Before it such a service (an
app that keeps uploads or an embedded database file) was paused wherever it stood; the stop
gives it its signal and lets it finish. The decision's "the stop bought nothing the freeze does not hold" was measured on a
fixture with no such service.

- **What a copy of a frozen disk is.** It boots with every workload container `exited`
  (255) and no workload process. **Docker starts none of them at boot because their restart
  policy is `no`, and that is a rule of the renderer, not something that happened to be
  seen**: on the workspace path each service's real policy travels in a label and Docker's
  own is set to `no` (`src/compose.ts:249-257` `[code-18]`). The freeze depends on that
  rule: Docker would start an exit-255 container whose policy was `always`. The ready procedure removes them before
  it installs the guard and starts anything. Seen twice `[measured-L]`: the guard was on
  3.6 s and 4.5 s before the first container started, and nothing of the workload ran before
  it. So the rule of 5.2 ("a container found on a booted disk never runs before the guard")
  holds for a frozen disk by the same two means, not by the disk holding no container.
- **What the data is.** A store was made durable and then paused; it was not shut down.
  **A copy of a frozen disk starts its database by recovery, not from a clean shutdown**
  (seal-freeze-2; 5.1 and W7 say the same). In
  the one fork read `[measured-L]`: the row written just before the seal, 5,000 users and
  200,000 posts, the Redis key and the bucket's object were there, `rlocal check` passed 12
  of 12, and Postgres started by crash recovery with an empty redo, ready about 1.2 s after
  its first line against 0.11 s after a clean stop. **Cost accepted by the decision**: a
  fork's database starts by recovery.
- **Unseal under the freeze holds the barrier until each container's own check passes**
  (`healing`, `src/workspace-server.ts:562`; `healthBack`, `src/docker.ts:235`), not until
  Docker says healthy (4.1). (v24) While Docker's own word lags, `/state` says so:
  "own probe passed at <time>, Docker's word pending", with the services still pending
  (decision ready-after-thaw-is-own-probe; `healthLag` and `ownProbePassedAt`,
  `src/workspace-server.ts`).
- **Measured, one small loaded sandbox, one fork of each kind** `[measured-L]`
  (`test/reports/seal-freeze.json`): the seal answered in 13.9 s by the stop and 8.2 and
  6.8 s by the freeze; the base's services were back 31 to 36 s after the unseal by the
  stop and 4.9 and 5.5 s by the freeze; one fork was ready in 197 s by the stop and 141 s by
  the freeze, one sample each under load. The second freeze fork's readiness is invalid by
  the report's own word. The fallback ran once against real Docker: 14.0 s, data intact.
- **Not yet shown**: twelve forks of a frozen base; a store of a kind the fixture does not
  have; a container dead after the thaw (unit only). (v24) No longer in this list: the
  freeze as the default with no switch, and the freeze under a headline sweep; both ran
  in run 30-A. Shown since v19, above: a named save
  under the freeze and started; the daemon killed while frozen; five forks.
- **What the lock file keeps** (`689b5fe`; `src/workspace-server.ts:880-900` `[code-20]`;
  unit, not asked live): the list of what the freeze made durable, so a successor daemon's
  `/state.frozen.durable` is not empty. Found live: it was empty.

**A pre-deploy step is held only when the apply is told the data is the same** `[code-17]`
(`predeploysHeld`, `src/compose.ts:634`). An unseal ((v27) the start after a stopping seal; a thaw applies nothing) tells it the data is the same, a fork
that the data is a copy of it; with that, and with image and command unchanged, a one-shot
step that already ran is not run again. A start from a template or a resume tells it
nothing, so every step runs. That is the rule behind 5.1's "no pre-deploy runs again".
(v27) **The same hold is built for a check's production set.** When the set is started,
a one-shot step is held if its image and command are what its last good run on that
data had (`besideUp` asks `predeployHolds`, `src/beside.ts` and `src/compose.ts`; read).
Seen once: a check in a fork held it from the copied record (0.3). v24 wrote here that
the promotion before a check ran the pre-deploy step again (measured once, 2.2 s, when a
check still switched modes in place) and that holding it was planned. It is built; v25
said so in 0.3 and missed this paragraph (round 22, h2).

**The teardown prepare** (the machine is about to be deleted; nothing may refuse or hang): a file
rlocal installs at create, `/etc/sandbox/pre-teardown`, which Backboard runs before a teardown
capture. Three steps ((v27) then the manifest, and an engine stop behind a switch: the code's step names are `snapshot`, `containers`, `sync`, `whole`, `engine`, `src/teardown.ts`), each with its own limit, continuing past any that fails: build the
work-in-progress commit (10 s); force-remove workload containers without waiting (10 s), so a disk
booted later has none to start ahead of the guard ((v27) a production set that is up: `src/teardown.ts` names nothing of it, and whether `removeWorkloadContainers` reaches its containers by their label was not checked, **unknown**; a copy's daemon removes a carried set at its start, 5.3); `sync` (5 s). It records which steps completed
in `/work/.rlocal/teardown.json` and never waits on the daemon or the lock.

**As built** `[code-20]` (`src/teardown.ts:83-180`, read line by line for v20; v19 had
not). Its first statement removes any save's manifest the disk holds (`:85-89`), so a
capture cut short carries none. (v24) Since one-manifest-per-take that sentence is too
wide. The prepare removes its own capture's file from an earlier prepare
(`template-whole.capture.<token>`, the token being this sandbox's id) and the one old
shared file (`template-whole`). A save's or a fork's own file is another take's and is
left; a resume ignores it. **built**: `src/teardown.ts`, `captureManifestFile` and the
first lines of `teardownPrepare`. Paused containers are killed before they are removed
(`689b5fe`). Its last step writes the capture's own manifest (5.3, point 6), with what is
left of the time. **A prepare whose container step or sync did not end well writes no
manifest** (`689b5fe`; `:150-156`; unit), and one whose manifest step did not finish
removes what it left: the capture's resume then reads a crash image. Found live under the
freeze (`seal-freeze-live.json`): the container step timed out and the manifest was
written all the same, so a resume read "vouched" beside "the teardown step failed". Seen
live after the fix, on a frozen base: the container step ended in 2.7 s and the manifest
was written. **The fixed case itself, a failed step and no manifest, is unit only.**

### 4.5 Commands that must not run twice

A migration is run with `once=<name>` ((v27) when the agent runs it as a command; a migration that is part of the pre-deploy step runs on the edit that changes it, 0.2), in a platform durable named exec session
(`sdk/src/sandbox/exec.ts` `[code]`). The claim is a file, `/work/.rlocal/once/<name>`:

| Claim | A call with the same name |
|---|---|
| absent | passes the barrier, creates the claim with an exclusive create (command hash, session name, start time), runs |
| started, session running | reattaches by name and streams the output |
| started, result recorded | returns the recorded exit code and generation |
| started, no session, no result | **"started, outcome unknown"**, with the start time. Does not run. Runs again only when the user says `rerun=<name>`. |

The same name with a different command hash is refused. A fork inherits claims (its data has had
the command run); a restore onto fresh data clears them. **Where nobody can tell whether the
data is the same, it is `unknown`, and the claims stand** (decided: ready-data-unknown; 5.2):
running twice is what `once` exists to prevent. That a durable exec keeps the reaper from
firing mid-run is `[unverified]` (W9).

### 4.6 Lifetime: owned from inside, by work in hand

**A long think, after gate 6c failed** (decided: `docs/decisions.md`, long-think, commit
`cf7d3d8`, and long-think-2, commit `167e1d8`, on the major of round 14, amended by
copy-identity, `838efc2`; (v27: built since, and items 2 and 3 run live once together, in gate 6c's rerun; v17's words follow) **built in part, at `a0b30df` (the daemon) and `04823ae` (the
client), with no live run recorded: each item below says which part** `[code-16]`; the rest
of this section stands as written except where this says otherwise).

*The facts.*

1. **A counted durable session holds a sandbox; detached processes and running containers do
   not** `[reported]` (`docs/speed/loop.md` at `86a00c6`, "Lifetime", the gating run, as the
   round-14 reviewer read it).
2. **"Nothing inside a sandbox can start a counted session"** stays `[reported]` [v6]: that
   record holds no attempt to start one from inside, so it is the daemon owner's reading and
   not a measurement. The decision's word "measured" for it is not borne out by a file.
3. A hold (`/keep`) or a host registration (`/host`) posted from inside while no counted
   session is running holds nothing: **seen, in gate 6c's trace** (next).
4. **Gate 6c, traced off the captured disk** `[measured-D]`
   (`test/door-a/runs/gate/idle-think.captured-disk.txt`, `9112d81`: the fork's teardown
   capture started as a bare sandbox and read, with nothing of rlocal or T3 started in it).
   The fork's counted session **ended by linger at 02:55:04.097Z** ("no work in hand for
   180 s"), with the door still attached. The turn's run was **requested at 02:55:13.999Z**,
   nine seconds later; it is the one row of T3's runs with no completion time. The keeper saw
   it at 02:55:29Z and from then its `/keep` was answered every 20 s and `keep.json` renewed,
   the last time at 03:01:30.69Z. The disk's last write is 03:01:45.9Z: **reaped 6 min 41 s
   after the session ended**, on a six-minute idle timeout, 15 s after a renewed hold. That
   the turn was sent through a one-off exec is `[reported]` (the coordinator's word; the file
   does not say how it was sent). So the cause is not a missing mechanism inside: the session
   had already ended, the turn started nine seconds into "no session", and nothing that then
   ran inside could hold the sandbox.

*Set beside this section's own sentence* [v6]. Below, 4.6 says "through door A the door's
process holds the same connection and so does the same", that is, starts the session when a
reply says it has ended. In gate 6c the door was attached when the session ended and for 28 s
after, and no session was started. Either no reply reached the door in those seconds (the
turn was sent by another route, and the door made no request of its own), or the stand-in did
not do what the sentence says; the trace does not tell which. What it shows is that **a
session that ends under an attached client with no request in flight stays ended**, and
item 3 below is the answer to exactly that. The harness's door has since been changed
(`d986a0a`; next paragraph).

*Decided:*

1. **Whoever opens a sandbox for a host starts the counted session there**, on every sandbox
   it opens, forks included, before it reports the sandbox open. A fork flow does the same
   for each copy.
2. **A turn in flight in a host whose server is found running is work in hand, for a bounded
   time**: read by the daemon itself from the host's own state through the host list of 5.2
   (for T3: a run with no completion time), **for two hours from the turn's request and no
   longer**, the same bound as a shell command. The bound is in the host's entry. So a long
   think that uses no CPU keeps the session with no keeper process and no `/keep` from
   anyone; and a hung or stopped agent, a host that crashed its turn without closing the row,
   or a turn waiting on a person who has left, holds a sandbox for two hours and then does
   not. **Decided against built** [w1]: the reading is built (`turnsInFlight` in
   `src/hosts.ts`, counted by the daemon's work in hand, `a0b30df`; only where the host's
   server is found among the processes), and **the bound in T3's entry was six hours at `a0b30df`**
   (`turnMaxMs: 6 * 3600_000`, `src/hosts.ts:163`) `[code-16]`. **Two is the number decided
   (copy-identity says so again: "the build has six: change it")**. **Two since `dea8f64`**
   `[code-17]`, and the daemon's work line says until when. The keeper of 6.7, item 7, is a superseded stand-in. (The daemon owner's proposal that
   a registered host alone keeps the session was not taken: an idle host would then hold a
   sandbox for ever. v14 took the turn without a bound, which had the same fault.)
3. **Withdrawn: "a client that holds a forward restarts an ended session when traffic passes
   through it"** (long-think, item 3). A forward carries bytes and cannot tell a person's
   message from the app's own retries, and the app retries by itself with nobody at the
   keyboard (6.7, item 9). **In its place, two rules.** While an outside client holds a
   connection to the daemon, **the daemon tells it over that connection when there is work in
   hand and no counted session is running**, and the client starts the session. And **every
   reply to a request that reaches the daemon from outside, by any route, carries the fact
   that no session is running** (the `session: false` of this section, said of every route).
   **Who the first rule reaches** [w3] (copy-identity): only a client whose stream is open
   when the work appears. A client holds its stream only while it serves or has something to
   send `[reported]` (the client owner's statement, as the reviewer has it). Today that is
   one client: door A's door, and the door is the harness's stand-in. An idle door-B server
   holds no stream and cannot be told; nothing says the hosted transport answers the notice.
   **So the first rule is the door's, and for every other client the second rule, the reply
   to its next request, is all there is.**
   **As built** [w2] `[code-16]`: the second rule is built (`a0b30df`: `session: false` in a
   reply's `where`, `src/workspace-server.ts:961`). Of the first rule only the receiver is
   built (`04823ae`: a connection answers the daemon's `/session` by starting the session,
   `SESSION_ROUTE` in `src/connection.ts:72` and `:240`); **nothing in `src/` or `mcp/` sends
   it** (`git grep SESSION_ROUTE` and `"/session"` at `034f8e8` find the receiver only). The
   first rule is the answer to gate 6c's exact sequence, and at v16 it was the half that was
   missing. **Built since** `[code-17]` (`dea8f64`): the daemon sends one line up each open
   stream, at most every 30 s while there is work and no session (`tellSession`), and
   `/state` says how many streams are open (`clients`) and what was asked and answered
   (`sessionAsks`).
   **Gate 6c, run again on it, passed 10 of 10** `[measured-D]` (`e78f922`;
   `test/door-a/runs/s1/think2.out`, `think2.limit.txt`): the session ended by its linger
   with the door attached; a turn was started; the agent was stopped mid-turn; the daemon
   asked its one attached client once, was answered 200, and the session ran again; the door
   was killed; with no keeper and no hold the sandbox was still there after nine minutes on
   a six-minute idle timeout; continued, the turn completed. **Its limit, in the run's own
   words**: the daemon listed two things as work at the end, the turn in flight and two
   finished shell children of the stopped agent, left defunct. So the run shows the turn
   counted while the sandbox was held, not that the turn alone is sufficient. A run with the
   agent stopped before it starts any shell separates the two and has not been made.
4. **An open host with nothing in flight is no work.** Nothing is said to anyone, and the
   sandbox idles out. No rule above or below contradicts this one.
5. **`/keep` and `/host` answer plainly when no counted session is running**: "this has
   nothing to hold through until a client outside starts the session ((v27) that is: nothing here can hold this sandbox alive until then)". Built at `a0b30df`
   `[code-16]`, in the daemon's words: "No counted session is running in this sandbox, so
   nothing here can keep it: it goes at its idle timeout after the last call from outside.
   Only a client outside can start the session ... this request was recorded"
   (`src/workspace-server.ts:1251`). Not run live.
6. **A carried run on a copy is not work** [v5]. Only a turn in a host **whose server is
   found running** counts, so a copy with a carried in-flight run and no host's server idles
   out as an untouched fork does. Once a server starts, a listed host's own recovery closes
   the carried row (5.2); a host or version whose recovery never closes it holds the copy for
   the bound of item 2 and no longer. v15 said "one reading serves both" here; **with the
   bound it is two readings of one query** [w5]. The recovery has run when no run lacks a
   completion time. There is work when a run lacks one **and is younger than the bound**. So
   a row that is never closed stops being work at the bound and goes on saying "the recovery
   has not run" for ever: on such a host the restore of 5.2 never comes by the recovery and
   **falls to the forced time** in the host's entry, which is not-claimed case 7. Built so
   (`recovered` and `turns` in `src/hosts.ts`, `a0b30df`) `[code-16]`.
7. **Not claimed:** a turn started in a sandbox whose session has ended and to which no
   outside client is attached, for example through a host's own launcher on a route none of
   our code is on. It lives for the idle timeout after the last touch from outside, and no
   longer. This is the lifetime side of 5.2's not-claimed list.

**The person who is slow to answer** (long-think-2, item 3; copy-identity; the commonest
moment of door A is reading the answer). After a turn ends, the session lasts one linger.
How long the sandbox then lasts is the reaper's part, **and the readings of it do not agree**
[w4]: "When it stops, and the bound", below, has them (1.2, 1.95 and 2.3 idle timeouts from
the session's end or the last exec, and now gate 6c's 1.1), so "its idle timeout after the
last touch from outside" is the least that has been seen and not a rule. A person who
answers later than that meets a sandbox that is gone, and resumes it. The code and the
uncommitted work come back from the capture; the data is a fresh fork unless a save with
data was made; **that the host's threads come back is `[unverified]`** (as in "What the user
sees after an idle-out", below) until door A's resume gate shows it. **The resumed sandbox
is a new environment in the host application** (copy-identity; 5.2): the person finds a new
entry holding the carried threads, and the old entry stays in the list, dead. **Nothing
detects a person attached; it is not built, and no signal for it is known.** What the app
shows while the sandbox is gone is `[unknown]` (section 15, item 15).

**As found in the harness** `[code-15]`: at `d986a0a`, committed after the decision, the door of
`test/door-a/door.ts` passed the app's bytes itself and restarted the session on "a real
message" (a chunk over a size it set) and every half linger while a connection was open: the
withdrawn rule, with a byte count standing for a person's message. **It was taken out again
at `35f5ce3`.** A run made through the door of `d986a0a` does not test items 3 and 4.

**Built for item 1** `[code-15]` (`f1ab050`, unit-tested; seen live in gate 6c's rerun, where `railway_open` on the fork reported "counted session: running", the client's bring-up having started it, `test/door-a/runs/s1/door-in-1.railway_open.txt` `[measured-D]`; the "started now" branch has not been seen live): `railway_open`
asks the daemon's `/state` and, where no counted session runs, starts one from outside
(`ensureSession` in `mcp/open.ts`, through `startSession` in `src/connection.ts`), and its
result says "counted session: running", "started now" or "NOT DONE". **Of the other items**
`[code-16]` `[code-17]`: item 2 is built, with the decided bound since `dea8f64`; item 3's
two rules and item 5 are built; item 4 follows from what counts as work; item 6 is built as
stated there. Items 2 and 3 were run live once together (gate 6c's rerun, item 3), with the
limit stated there; the rest have unit tests only.

**Session and daemon** `[code-17]`. They are started with the same arguments and now have
different titles in the process table, `rlocal-session` and `rlocal-daemon` (`serveTitle`,
`src/alive.ts:76`). A session does not end because its daemon was replaced.

**After a machine's processes restart: a gap, said as one** (16.7). When something starts
the counted session again, the session starts the daemon, and the daemon starts every
exited container whose policy says it runs: the same containers and data, no apply, so no
pre-deploy `[reported]` (read by the daemon's owner, `docs/speed/loop.md` section 13, "read,
not reproduced"). **Nothing starts the counted session by itself, and nothing starts a
host's server again.** A turn that was in flight stays an open row with no server to close
it; `/state` `orphanedTurns` says so (`turnsWithoutServer`, `src/hosts.ts:514`), and by
item 6 such a row is not work, because no server of that host is running.

*What this changes in the text below.* "Owned from inside" is true of **deciding** when
there is work; **holding** needs a session that only an outside client can start, so a
sandbox no outside client has started a session on is owned by nobody. The rows below that
count a door-A turn by a process's CPU, and the candidate signal, are replaced by item 2,
which is built ((v27); v17 wrote "when it is built"); the row "a person attached through door A ... for one linger after the last
input" is **not built and has no known signal**, and the paragraph on the slow person is what
holds in its place. **W17's long-think leg was FAILED as built until it was run again on the new
code.** (v27) It was: gate 6c, run again, passed 10 of 10 (item 2 above).

**Who keeps a sandbox alive.** The daemon, from inside, by a means the platform's reaper already
counts. When a client first attaches it starts one durable named exec session, `rlocal-alive` ((v27) the design's name; in the code the session's command is `rlocal up --serve --durable`, `sessionCommand` in `src/connection.ts`, and its process title is `rlocal-session`),
running `rlocal alive`: a process that asks the daemon whether there is work in hand and exits when
there has been none for the linger time. **The linger is the smaller of 10 minutes and half the
sandbox's own idle timeout.** A durable session outlives the client that started it
(`sandboxes[.]md.ts`: "Commands outlive the client" `[code]`), and the reaper defers while the
guest reports a command session whose process is running, attached or not
(`sandbox-lifecycle/activities.ts`, `sessionRunningNow`; the workflow's comment names "a detached
long-running exec whose client disconnected" as the case `[code]`). The spike saw every exec
listed as a session `[measured-S]`. **That a detached durable session holds the reaper off past
the idle timeout is measured**: on a sandbox with a one-minute idle timeout, a durable exec
running `sleep 150`, its client's socket ended 2 s after start, kept the sandbox alive while the
command ran, and the sandbox was destroyed 117 s after the command exited; a held ephemeral
stream and a held files socket did not hold it (`docs/speed/backboard.md`, "What keeps a sandbox
alive") `[measured-B]`. One run; the first leg of W17 repeats it for three idle timeouts. The
rule v5 kept for the other outcome (drive `sandboxHeartbeat` from the attached client) is no
longer needed.

**The build, and where it stands against this rule.** Through build step 5 ((v27) history: section 13) the durable session a
client started was the daemon itself, which never left while services were up, so such a sandbox
was never reaped for being idle. Since commit `5eeee3f` the same command a client starts
(`daemonCommand`, unchanged) is two processes in a sandbox: the process itself is `rlocal alive`,
the one counted session, and it starts the daemon detached and then only asks it whether there
is work (`alive` in `src/cli.ts`, `src/alive.ts`) `[code-10]`. It takes that path when
`RAILWAY_SANDBOX_ID` is set in the exec, which makes section 15 item 7 load-bearing. Proven by
unit tests, and **the builder's record now has one live run of an idle exit** [r5]
(`docs/speed/loop.md`, "Lifetime, live", committed in `a4c7342`; sandbox `daea73f6`, booted from a
capture, created with an idle timeout of 2 minutes, its linger 30 s because its seed's record
said 1; code as in `5eeee3f`) `[reported]`: a named run of `sleep 420` started through the daemon
held the sandbox, with the stream closed and no client attached, at every look up to +548 s (4.5
idle timeouts); the run ended at +420 s; the sandbox was off the active list at +603 s and its
capture is from +596 s, which is 176 s after the run ended and about 146 s after the linger ran
out; the teardown prepare reported ok. That run did not record the guest's session list or the
session's recorded end. One run is not W17: W17 has not passed, and 6.6's "the base is gone
within the bound", S9's "untouched forks idle out" and the idled-out message are not shown of the
build until it has. What is still not built is said at each rule below.

**Step 6 made the build conform to the rule above ((v27) built, `5eeee3f`). The run that gated it came back yes.** In
4.6 as written two processes outlive the client: `rlocal-alive`, which is the one session the
reaper counts, and the daemon, which must keep running and must not be counted, or the sandbox
would never idle out. The question was whether a process in the VM can outlive the exec that
started it without being a session the reaper counts. Run by the daemon's owner, live on raildev,
once (sandbox `7eb61548`, idle timeout 1 minute, 01:26 to 01:30Z; `docs/speed/loop.md`, "Lifetime")
`[reported]`:

- A process started with `setsid nohup ... &` from an ephemeral exec, and one started the same
  way from a durable exec, each outlived its exec: parent process 1, its own session id.
- With the daemon, which was the one counted durable session, ended, and both probes and six
  containers still running, **the sandbox was reaped**: gone from the active list 147 s after the
  last exec, the platform's capture created about 139 s after it, the teardown prepare reported
  ok. So neither a detached process nor running containers hold a sandbox.
- **The time, and why it is not yet a measurement of the design's bound.** The reap came about
  2.3 idle timeouts (139 s on a 60 s timeout) **after the last exec**, not after the session's
  end: the counted session had been ended before that exec. The other measurement
  (`[measured-B]`, above) took 117 s on 60 s, 1.95, from the durable command's exit. So "about two
  idle timeouts after the session ends" has been seen as 1.95 once and has not been broken, and
  2.3 is what a user would see from their last call. Two runs, both on a one-minute timeout;
  whether the excess is a fixed cost of the teardown or grows with the timeout is `[unknown]`.
- One thing seen and not traced: the durable session's own `bash -lc` was still present 40 s
  after its command's `exit 0`. If a session's shell lingers after its command, a session may be
  counted for longer than its work; that could be part of the difference between the two readings ((v28) the text said "the 0.3"; the readings differ by 0.35). The run did not record the
  guest's session list, which is what the reaper reads (`docs/speed/backboard.md`), so "reaped"
  observes it only indirectly.

**So 4.6 stands as written: the daemon is started detached, in its own session, and is not a
session of the platform; `rlocal alive` is the one counted session.** v8 wrote out a fallback for
the other outcome (the daemon as the session, exiting by the work-in-hand rule, started again by
the next call from outside). It was considered and is not needed; the review of v8 found that it
left a door-A turn that starts after the exit unwatched, and it is deleted.

**A daemon that does not answer** (lifetime-and-labels, item 2; as built). `rlocal alive` asks
the daemon whether there is work in hand. When the daemon does not answer, `rlocal alive` starts
it again, detached, at most every 30 s; **one linger of silence counts as no work**, and the
session ends, recording why (`aliveDecision` in `src/alive.ts`) `[code-10]`. So a crash costs a
restart and not the sandbox, with the laptop asleep too; and a daemon that cannot start does not
hold a broken sandbox for ever. v9 proposed that silence never count as "no work" and said the
builder's rule did not include a restart; both were wrong, and the decision takes what is built.

**Every call from outside that finds the session ended starts it again, on that call's own
answer** (lifetime-and-labels, item 3; the choice between "before the request" and "on its
answer" is made here [r7]). After `rlocal alive` exits and before the reaper takes the sandbox
(the readings are below) the daemon still answers, and nothing holds the sandbox: a request on a
held stream is not a session. A door-B host left open over lunch is attached already, so its
next call is not an attach. v10 wrote that the client reads `running` "on the answers it already
gets" and "only then sends the user's request". That cannot work as written: the answer a client
already has is from before the user went to lunch and says `true` `[reviewer]`. There were two
safe ways to do it: a request of the client's own before the user's, which costs every call a
second round trip and breaks W15; or starting the session on the answer to the user's request,
just after it. **The design takes the second, and it is what is built.**

- **The daemon's side says so on every reply while the session is not running.** In a sandbox,
  the relay a held stream runs (`relay` in `src/apply-client.ts`) writes each reply line as
  `{ id, status, reply }` and, while the counted session's process is not there, adds
  `"session": false` beside `reply`, outside it. It says nothing while the session runs, and no
  route's reply changes. Whether the session runs is read per reply from the pid the session
  recorded (`aliveRunning` in `src/alive.ts`); "in a sandbox" means `RAILWAY_SANDBOX_ID` is set
  in the relay's exec (commit `313c1b4`) `[code-11]`. Outside a sandbox (the local target)
  nothing is added. This too rests on section 15 item 7.
- **The connection starts the session on seeing it.** A reply line that carries
  `session: false`, or a reply that carries the daemon's state with
  `alive.session.running === false` (`/state` and the replies that include it), makes the
  connection start the session: the one call that create makes,
  `startDurable(target, sessionCommand(projectDir))`, which is safe at any time (the daemon
  stays, the session is replaced). The reply is handed to its caller without waiting for the
  start, so **no round trip is added to the call** and W15 stands. One start at a time; none
  again for 30 s after one; a start that failed is tried again by a later reply. Every user of
  the held connection gets this with the connection (`sessionEnded`, `restartSession`,
  `connectionTo` in `src/connection.ts`; commit `87f1f40`) `[code-11]`.
- **What the order costs.** The user's request is answered while nothing yet holds the sandbox,
  and the session starts within the time one exec takes to open (2.3 to 3.4 s on raildev
  `[reported]`). The request is itself work in hand for one linger once the session is back. A
  call that lands in the last seconds before the reap can still lose the race; the same was true
  of starting it first. The work is then in the capture and the next call says idled out.
- **How it is known.** Unit-tested: the relay's line with the session running and not running
  (`test/workspace.test.ts`, added in `313c1b4`), and the connection starting the session once
  on such a reply, not twice at once, and again after a failed start (`test/connection.test.ts`,
  added in `87f1f40`) `[unit-11]`. A leg of the story harness that reads the connection's count
  of starts ((v27) is committed since, `a4b61f0`, by `git log -S sessionStarts`; no record of a live run of it was found) existed at v11 **only in the working tree, uncommitted, in another agent's change**
  (`test/harness/workspace.ts`; no commit that holds it was found by searching the file's
  history for `sessionStarts`) [s4]. It is cited here as that and as nothing more; no record of
  a live run of it was found. W17 (h) is that run and has not passed.
- **The decision says the same now** [s5]. lifetime-and-labels item 3 read "starts it first".
  It is amended in `docs/decisions.md` (edit-hash-required, commit `d9dd595`): a call that finds
  the counted session ended starts it beside its own answer, not before it. The amendment's
  reason that the sandbox cannot be reaped in between is that "the call itself resets the idle
  timer": that is true of a hosted call (16.0) and is not something the prototype's connection
  does, where what covers the gap is the reaper's own delay.

Through door A the door's process holds the same connection and so does the same **on a reply
it receives**; in gate 6c the session ended under an attached door that was receiving none,
and stayed ended (above) [v6]. A door-A turn
with no client attached is the "no session and no client" paragraph below. v10's sentence "this
is not built: nothing in `mcp/` or `src/sandbox.ts` reads `alive.session.running`" is overtaken:
the reading is in `src/connection.ts`, which both use. **The hosted tools of section 16 do not do
this**: 16.2, the session's row.

**Lock states** (lifetime-and-labels, item 1). `sealing` and `closing` are work in hand and end
by themselves. `preparing` before ready step 8 is covered differently [r6]: the ready procedure
runs inside the request that drives it, and a request being answered is work, so the state needs
no rule of its own while the procedure runs. Three states do not end by themselves: `failed`;
`preparing` waiting at ready step 8 for a client (5.2); and `sealed`, for a base whose client
died between seal and unseal. **Each counts as work for one linger after the state is entered,
and then no longer.** So the next caller has a linger to read why a sandbox failed; a fork that
no client ever visits idles out, is captured and stops being billed; and a seal whose client died
does not hold a sandbox for ever. **This is built** [r6] (commit `26f5844` `[reviewer]`):
entering any lock state resets the daemon's clock of last work, `sealing` and `closing` are named
as work until they end, and `failed`, `preparing` and `sealed` are work at the moment they are
entered and for one linger after, like a request (`lockSeen` in `workInHand`,
`src/workspace-server.ts`) `[code-11]`. v10's "`preparing` and `sealed` are counted for as long
as they last; bounding those two is to be built" was true of the tree v10 read and is not now.

**The rule as built, against the table below** (`workInHand`, `hostWork`, `keep` in
`src/workspace-server.ts`, in the working tree then and committed since `[code-10]`; the builder's record is
`docs/speed/loop.md`, "Lifetime"):

| 4.6's table | As built | |
|---|---|---|
| A build, a start, a `run` through the daemon | a build running or a generation waiting to be built; a run whose process is alive | The same. |
| An export | the daemon's part of an export is requests (seal, snapshot, the git routes) and a lock state, all counted | The same for the daemon's part. **The client's download between those requests is not seen by the daemon**: it is covered only while it is shorter than one linger (30 s on a one-minute idle timeout). Stated, not fixed. |
| A fork: the base, `sealed`, while the platform takes the one fork (5.1) [r9] | `sealed` counts for one linger from when it is entered; during the platform fork the daemon gets no request | **The same shape as the export's download.** A platform fork that takes longer than one linger lets the session end under the seal. The unseal that follows is a call from outside, and by the rule above its answer starts the session again, so the base is held again from the unseal on. Between the session's end and the unseal the base is held by nothing but the reaper's own delay (the readings are under "When it stops"). Stated, not fixed; how long one platform fork takes against a linger is unmeasured. |
| A request from a tool; a file change: one linger after the last | a request and a file change count from when they ended | The same. Every route counts, a polling `railway_status` included, except three: `rlocal alive`'s own question, the reply to a relayed request, and **a request held by the router, which is not work**. That last matters since v8: public requests reach the daemon's hold, and a third party's monitor must not keep a sandbox alive. |
| The linger: the smaller of 10 minutes and half the sandbox's own idle timeout | the same sum, with the idle timeout read from the seed's record | **The same for a copy, since commit `87f1f40`.** Before it, a sandbox resumed from a capture kept the captured disk's record, so its linger came from the first sandbox's idle timeout (seen live: resumed with 2 minutes, the record said 1, the linger was 30 s) `[reported]`. Now the bring-up of every copy (a fork, a restore from a capture or a save) writes the copy's own facts over the seed's record before the daemon reads it: its id, name and branch, and the idle timeout it was created with; what it was seeded from and where its work goes back to are kept (`seedRecordScript` in `src/seed.ts`, staged in `bringUp` in `src/sandbox.ts`) `[code-11]`. Two limits read in the same code: the idle timeout is written only when the bring-up was given one, so a copy brought up without one keeps its source's figure; and `RLOCAL_IDLE_MINUTES` in the session's environment, when set, is read before the record (`src/cli.ts`). Unit-tested (`test/seed.test.ts`, "a copy's seed record is made its own") `[unit-11]`; no live run found, so the live reading above has not been repeated on the new code. |
| not in the table through v9 | `sealing` and `closing` until they end; `failed`, `preparing` and `sealed` for one linger from when entered | Decided above, and built (`26f5844`) [r6]. |
| A door-A agent turn in flight; a long command in the agent's own shell | a process under the host's server that is not a provider's counts while it runs, for at most two hours; a provider's process counts when its CPU time has advanced since it was last looked at | In the working tree. **A provider process that is alive and using no CPU, a long think waiting on the network, leaves no sign** (the code's own comment). Section 15 item 10 stands. **Run live, and it failed** (gate 6c; 6.7, item 11) ((v27) before item 2; the turn is now read from the host's own state, built, and gate 6c's rerun passed 10 of 10): a fork whose agent was stopped mid-turn, with the door gone and the keeper inside, was reaped at about its idle timeout. |
| A person attached through door A | not found | Not built, and no signal for it is known (above). (v27: "Door A is build step 10" was the plan; section 13 is history.) |
| An explicit hold | `keep`: the daemon's route `/keep { minutes }` (0 ends it; no `minutes` reads it), kept on disk so a restarted daemon knows it | **Built in the daemon only** [r4]. It is bounded by a constant, 240 minutes (`KEEP_MAX_MINUTES`), not by the plan's maximum, because "the plan's maximum is known to nothing in the sandbox" (the code's own comment `[reviewer]`); it is shown with its end in `/alive`'s `work` and in `/state` under `alive.work` (`keep`, `setKeep`, `workInHand`) `[code-11]`. **No tool sets it** (nothing under `mcp/` names `/keep`, searched `[code-11]`) **and `railway_status` does not show it** `[reviewer]`. The design's row below (bounded by the plan's maximum, shown in `status`, set by `hold minutes=<n>`) stands as the design; the tool and the line in `status` are to be built. |

**So the user's laptop sleeping does not destroy a working agent's sandbox, with the
qualification the table above gives it.** Through door A the agent, the host's server and
`rlocal alive` are all in the VM. The tunnel drops, the turn carries on, the sandbox stays, and
when the laptop wakes the door reconnects to the same threads. That holds while the turn shows as
work in hand: while it makes requests, changes files, runs commands or uses CPU within each
linger. A turn that only waits on its provider for longer than a linger was not seen when
this was written. (v27) It is seen now as a turn in flight in the host's own state, for two
hours, where an outside client has started the session (item 2, built).

**Work in hand**, as the daemon can observe it, the same through both doors:

| Work | How the daemon sees it | Counts until |
|---|---|---|
| A build, a start, a `run` through the daemon, an export | its own state | it ends |
| A request from a tool | it arrives at the daemon | the linger after the last one (the agent thinking between calls) |
| A file change | the watcher | the linger after the last one |
| **A door-A agent turn in flight, a long think included** | the host's server has an agent process that is running a turn. Candidate signal: a provider process under the host's server whose output or CPU time advanced. Which signal is reliable for each provider is `[unverified]` and is item 10 of section 15. **As built at v16 this row did not hold for a long think: gate 6c failed** (6.7, item 11). (v27) Built since (`a0b30df`; the two-hour bound since `dea8f64`), and gate 6c's rerun passed. **Decided** (long-think-2, above): the daemon reads a turn in flight from the host's own state through the host list, where an outside client has started the session; not built. | the linger after the last sign of it, **and at most two hours from the turn's request** |
| **A long command in the agent's own shell** (a ten-minute test run that changes no file) | a process descended from the host's server, other than the server and the provider process themselves, is running | it exits; at most 2 hours, so a forgotten `sleep` does not hold a sandbox for ever |
| A person attached through door A | the host's server has a connected client | while connected, for one linger after the last input, so an open but untouched window does not hold it |
| An explicit hold | `hold minutes=<n>`, bounded by the plan's maximum, shown in `status` with its end | the hold ends |

**When it stops, and the bound.** With none of the above for one linger, `rlocal alive` exits.
The platform's reaper then applies its own rule, which also counts a session that ended within
the idle window `[code]`: by that reading the sandbox is reaped about two idle timeouts after the
session ends. **Three readings of the reaper's part, and they do not agree** [r5]: 1.95 idle
timeouts from a durable command's exit and 2.3 from the last exec of the gating run, both on a
one-minute timeout (above); and about 1.2 on a two-minute timeout (about 146 s from the end of
the linger to the capture, in the live run of sandbox `daea73f6`, above) `[reported]`. So "about
two" has been seen as 1.2, 1.95 and 2.3, on two timeouts, one run each; why the third is shorter,
and whether the time is a fixed cost or grows with the timeout, is `[unknown]`. By the code's
reading an idle sandbox is gone **about 2.5 times its idle timeout** after its last work (a
linger of at most half, then about two), against the platform's own two for any sandbox that has
run an exec; by the third reading it was gone 1.5 timeouts after its last work.
**A fourth reading, gate 6c's** [w4] `[measured-D]` (the trace of this section's facts, item
4): on a six-minute timeout the fork was reaped 6 min 41 s after its session ended, **1.1
idle timeouts**, shorter than all three; and 6 min 13 s after the last exec `[reported]`
(the reviewer's figure; the captured disk names no exec at that time). So "about two" has
now been seen as 1.1, 1.2, 1.95 and 2.3 on three timeouts. W17 (f) still asserts against
2.5 as the upper bound; nothing here supports a lower bound, and no sentence in this design
should promise a sandbox any time after its session ends beyond "it has been seen to go in
1.1 idle timeouts".
On Free (5 minutes) the reading of the code gives about 12.5 minutes.
None of these is a bound until W17 (f) has measured it; it records the time and asserts it with
the measured margin, and it is the place that settles which reading holds. The sandbox is then prepared and captured (5.4). An abandoned sandbox, an
untouched fork, a host left open on an idle thread: all idle out. The attached client's own
heartbeat, which is designed and not built, would cover only what the daemon cannot see: a
request that has been sent and has not arrived.

**Work that starts inside with no session and no client.** Only a client outside can create a
platform session, so the daemon cannot start `rlocal-alive` by itself. `rlocal alive` does not
exit while the host's server has a turn queued or running, which covers an agent's own follow-on
turns **only while that session is still running, and for at most two hours of one turn**
[v1]: a turn that starts after the session has ended starts nothing, which is gate 6c, run
and failed. (v27) That is the case with no client attached. With one attached the daemon
asks it to start the session (`tellSession`, `src/workspace-server.ts`; item 3), and the
rerun passed. The case left: the session has ended, no client is attached, and something in the VM starts
work by itself. Rule: the daemon snapshots as always, records "work since `<time>` is not holding
this sandbox alive: no client was attached to start a session", and `status` shows it to the next
caller; the sandbox can be reaped at its idle timeout with that work unfinished. The files are in
the capture; the running process is lost. The loss table has the row. The answer to the next call
from outside starts the session again (above).

**What the user sees after an idle-out.** The next call that names the sandbox returns: "sandbox
`<name>` idled out at `<time>`. Its disk was captured (kept until `<date>`); your repository has
its work up to generation `<n>`. **Its data is gone**: resume gives a fresh fork of the environment
as it is now. To carry on: `railway_up target="sandbox" resume="<name>"`: code, uncommitted changes and build cache
come back." Resume is not automatic, because the data changes. Through door A the host shows the
environment as disconnected `[unverified]`; `railway_status` from the user's machine gives the
same message, and resume followed by `railway_open` returns the user to the same code and, from
the captured disk, the same threads `[unverified]`, **in a new environment of the host's
list; the old entry stays dead** (copy-identity; 5.2).

## 5. Core: fork, save, resume, teardown

### 5.1 Fork

Source: `open → sealing → sealed → ((v27) n platform forks of the one sealed base, asked together under one seal; v21 said "one platform fork") → open`. Fork: `booting → preparing → open`
or `failed`.

**n forks are n copies of the one sealed base** (decided: `docs/decisions.md`,
fork-copies-together, on a2 of round 18; **built**, `396f892`, `[code-20]`). The default
order, in the client (`src/sandbox.ts:2761-2767`, `forkOrder`, `:2089`):

1. Seal the base (4.4: frozen by default, else stopped). **(v25)** The seal takes the
   production set down and promotes nothing (0.3). Each fork starts in dev mode, so its
   first edit is an edit as in the base (`applyMode`, `src/beside.ts`). v22 said the seal
   put every service on the production image and each fork came up on those images.
2. Under the seal, make the base's disk still, sync it and write its manifest (5.3). **(v23)**
   The daemon does this itself as part of `/seal`, and step 4's after-check is the daemon's
   `/take-check` request. No `sandbox exec` process is on this path (take-steps-in-the-daemon;
   5.5).
3. Ask the platform for all n forks of the base at once (`sourceSandboxId: base`).
4. When the last of the n is answered, run the after-check on the base, once. Then unseal.
5. Each fork is handed over only on that check, and checks its own disk first. All n run
   the ready procedure, side by side.

**The base is sealed for all n copies**, not for one. That is the known cost of this
order, and it is paid for correctness: one source, one check. What it has cost, one sample
each (`docs/speed/door-a.md`, 4a; the stopping seal was the default on those trees, and
the write-up does not name the seal taken):
the home was sealed **60.7 s for three forks on a slow host** (door A, the migration
story, run 2) and **37.4 s for four on a healthy one** (door A, the try-it-n-ways story).
Under the freeze, five forks of one base were running 42 s after the request
(`seal-freeze-live.json`, run 3; the sealed time is not in that record). **Together has
not been measured against the chain; the headline sweep that does it is owed** (below).

**The chain, behind `RLOCAL_FORKS_CHAIN=1`, kept for measuring.** It is the order v19 had
as the default, and its steps are these:

1. Seal the base.
2. Take **one** platform fork of it, F1: `sandboxCreate(sourceSandboxId: base)`.
3. Unseal the base. Its services are back ((v27) under the default freeze they are thawed, never stopped; the times in this step are of the stopping seal). Since `9950aa0` `/unseal` opens the workspace and
   answers at once, and the services start behind the barrier and the router's hold (`wait:
   true` asks for the old shape); no pre-deploy runs again on the same data and image.
   Measured by the daemon's owner on one small sandbox (`docs/speed/loop.md`, `86a00c6`; not
   re-run) `[reported]`: the reply went from 29.6 s to 1.2 s; a request sent to the api right
   after was held and answered 200 after 41.1 s, longer than the 29.6 s before; the seal took
   6.7 s before and 8.8 s after. So the base is *answering* sooner and *serving* no sooner.
4. F1 has booted and started nothing: it is in `preparing` and already quiet. Take the other n−1
   forks from F1 (`sourceSandboxId: F1`), before F1's ready procedure starts any service.
5. All n run the ready procedure, side by side.

The platform's own description allows a fork of a fork ("a sandbox fork re-forks each fork its
source holds", `controllers/sandboxes/CLAUDE.md` `[code]`); ((v27) it has been run since: runs 11 and 27, on the chain) it had not been run by anyone the
writer knows of `[unverified]`. Lineage then reads base → F1 → the rest; ((v28) on the chain only, which is not the default) the tools show all n as
forks of the base and say which was the intermediate. (v27: this rule is history. The order is decided and built, copies together, as the next paragraph says; which is faster is still not measured.) Rule: build step 1 measures both ways (n
forks under one seal; one fork under the seal and n−1 from it). If a fork of a not-yet-ready fork
does not work, n forks are taken under the seal and the downtime is n checkpoints; the story
numbers say which.

**The order of the copies is decided for together; which is faster is still not measured**
(decided: fork-copies-together, which settles what sweep-chain-2 left open; v19 said
"Neither is decided" and named a switch, `RLOCAL_FORKS_TOGETHER`, that is no longer read:
`src/sandbox.ts:2085-2089`). The decision is on correctness, not speed: a sibling copied
from a booted first fork rested on nothing (below), and one source with one check is the
simple rule. Speed is measured by the headline sweep and is not traded against it. The
harness has the passes for that sweep (`sweep` and `again` together, `chain`, and `stop`
for the stopping seal: `test/harness/workspace.ts:580-597`); **no run of them is recorded
at `a79506d`.** The history of the question follows, as v19 had it.

- *What was thought, and why it does not stand.* Run 13 asked four copies of the sealed
  base at once and they were answered after 35 to 37 s, against 6.1 s for the chain's first
  copy in run 11 `[measured-C]`. sweep-chain decided the chain on that. Within the hour its
  owner withdrew it: run 13's base had lost its seal and was restarting its daemon when the
  copies were asked (4.3), so the run does not show what a quiet sealed base does.
- *Against it.* The old model asked four copies of one held base at once and all were
  answered 4.5 to 5.7 s after the hold; run 11 asked three copies of one fork at once and
  had them in about 5 s `[measured-C]`. Backboard shares one checkpoint among concurrent
  forks of one source `[reported]` (`controllers/sandboxes/checkpoint.ts`, read by a
  delegate of the client's owner; the writer did not read it).
- **What one clean run must show before the faster is known** ((v27) the order itself is decided, above): the sweep run twice on one
  sealed base, once by the chain and once together; from a pinned tree; the base sealed by
  one daemon through every copy, and said so; the machine's load and the host's steal
  recorded over each measured step; and the two compared only if their steal is within five
  points (decision steal-compare; section 15). The faster is then decided, with both
  numbers. Run 18 tried exactly this and failed 12 of 17 for two causes outside the copy (a
  copied daemon record believed, and health checks starving a small machine; both fixed
  since, 5.2 and 4.1) and gave no usable times `[measured-C]`.
- **Run 27 ran it and decides nothing** `[measured-C]` (`docs/speed/sandbox.md`, "Three
  fork passes on one base", tree `828c17c`, 17 of 17, the fork pair in). Four forks ready:
  the chain 468.7 s, together 335.1 s, the chain again 89.9 s, at 3.3, 3.6 and 4 % steal.
  The three are within the steal rule and still not comparable: by the pace mark (section
  15, host-pace) the first two passes are host slow, 18 to 37 times and 4 to 6 times the
  healthy figure, and the same chain took 468.7 s and 89.9 s. **So chain against together
  is still not measured.** (v27: the order is decided for together; what is open is which is faster.) What the run does say: (v28: history; the old figure is no longer the bar, 5.5) 89.9 s on a healthy host does not beat the
  old model's 69.8 s (which was taken with no steal recorded); about 18 s of the last fork's
  path is the fork pair below; and in the two slow passes each fork spent four to five
  minutes of CPU inside its own `rlocal up` on one saturated vCPU. **What used that CPU is
  not established**; it is not the fork's creation, which was done by 77 s in every pass.
  The run that measures must be one whose passes all read a healthy pace at their start.
- *What the base's downtime is.* By the chain the base is sealed for one copy. Taken
  together it is sealed for all n: 60.7 s for three and 37.4 s for four, one sample each,
  the first on a slow host, on trees whose default was the stopping seal (above). What it is on a quiet base, and
  under the freeze, is the number the headline sweep is for.
- *Like for like against the old model's 69.8 s for four forks* ((v27) history: that figure kept no marks and is no longer the bar, 5.5, headline-is-ours) (the client owner's table,
  `docs/speed/sandbox.md`; parts measured in runs 11 to 13, none with steal recorded): the
  seal costs about 10 s more than the old hold, the chain about 11 s more than four at
  once, Docker coming up in four booting copies about 5 s, the settle 1.7 s, and the fork's
  own start about 10 s less. Four forks were ready in 98.8 s (run 11) and 106.1 s (run 13).

**Where a fork's time goes, one fork from inside** (run 12, `docs/speed/sandbox.md`, `a4b61f0`;
one small base; not re-run) `[reported]`: 79.6 s in all. The seal replied at 13.5 s, the
platform's fork was RUNNING at 24.3 s, `/ready { start: false }` answered at 41.3 s, and the
fork's own `rlocal up` took 36.7 s: two compose waves one after the other (data 14.1 s,
services 19.2 s, of which health was 4.5 s and 8.8 s), with nothing pulled or built and the
pre-deploy not run again. Staging rlocal's tree took 11.4 s with no file sent, so not
sending files saved nothing measurable. A fork's start is no cheaper than a cold one's. (v27) Measured in run 12, before dev mode, and not run again. 0.3 has what a fork that starts in dev mode took: ready in 55.8 to 58.6 s.

**What the preview shows while the base is sealed** ((v27) the words quoted below are in no file of `src/` or `mcp/`, and step 3 above saw a request held and answered 200; what the router does under the freeze was not traced: **unknown**)**:** the router stays up and answers 503 with
"sealed for a fork; back in a moment", not a connection error.

The disk checkpoint and each volume fork are taken at different instants `[code]`. The source is
sealed, or has not started anything, across all of them: no workload container runs ((v27) frozen under the default seal, removed under the stopping one; v21 said "exists"), so nothing
writes to a volume in between. The instants differ; the contents do not; databases were shut down
cleanly (under the freezing seal, 4.4, they were made durable and paused, and a fork's
database starts by recovery). The first sandbox is different by nature: its volumes are forks of production's, which
cannot be sealed; they are filesystem-consistent where the platform could freeze the volume,
crash-consistent otherwise `[code]`, and a database recovers on first start. `rlocal check` proves
it accepted connections, and the DATA line states the consistency. **The data line says
when** (decided: `docs/decisions.md`, data-line-says-when; **built**, `a79506d`, read by
its diff `[code-20]`; unit; not seen live): a forked volume's line never says "real rows"
alone. From the environment: as of the time this sandbox forked it. From a save: the
save's name and when it was taken, and that these are not the environment's rows now. A
ship says what rows the verified check ran on. Why: a template older than the real data
would prove a migration on stale rows while saying real rows (door A, the ship story).
Beside it, from inside (`7f95542`; unit): the line says a store on a volume the platform
mounted is the data the sandbox was started with, not "a mounted directory".

A door-A agent writing files while its own sandbox is forked is not stopped. The fork's result
lists files that changed during the capture.

**A fork is taken by the same capture as a save, and the same sentence applies to it**
(decided: save-vouched; 5.3). The seal quiets the daemon and the workload. It does not
quiet a host's server writing its own database, and a fork asked for from inside is taken
mid-turn by construction. The platform's copy is reported not to be a point in time
`[reported]` (the guest's root is frozen and thawed at once and the guest runs on while the
blocks are claimed; `97e137e`'s message, read in Backboard and the stacker by the client's
owner, not by the writer). **The whole save rule stands on this report, and this is what
has been read at first hand** [b7]. One line, by the round-18 reviewer and then by the
writer: `docs/rfc/vm-shutdown-sequence.md:32` in the platform's monorepo names a guest
flush, in a proposal about how a VM is stopped, as "FIFREEZE then FITHAW inside the
guest". That agrees with half of the report: a freeze that is lifted at once. It is a line
about a stop, not about a checkpoint. **That the blocks are claimed while the guest goes
on writing has been read by nobody on this side at first hand**; whoever read it has not
given a file and line. What this side has seen is the effect, once: 3,637 names without
contents (5.3). So a file written during the capture can reach the copy **as a
name without its contents**, not only as an older version; "lists files that changed" does
not say that, and the settle of 5.2 then edits exactly that state. The rule: what a fork
uses without rebuilding is vouched by the seal's manifest and checked after the
acknowledgement as a save's is, or it is not trusted. **Built** (`30555d3`; `[code-19]`):
under the seal the base's disk is made still, synced and given its manifest before any copy
is asked for; it is checked again after the last copy is answered and before the unseal;
each fork checks its own disk in its first exec; a fork whose disk is not vouched is
destroyed, not handed over (mark `fork:not-vouched`, `src/sandbox.ts:2701`).

**What a sibling fork rests on, under each order** (a2 of round 18; `396f892`,
`[code-20]`). In one sentence: **together, every fork is a copy of the sealed base, so
every fork rests on the base's one after-check, run after the last copy is answered; in
the chain, a sibling is a copy of the first fork, so it rests on a second after-check, run
in the first fork after the last sibling is answered and before anything is started
there, and it is handed over only on that.** v19's "Built" was true of the one copy of the
base and of no sibling; the chain was then the default, so it was untrue of every fork
but the first.

- *Together, the default.* Every fork waits for the base's check before it is handed over
  (`baseVouched`, `src/sandbox.ts:2846-2847`; the check, `:2992-2999`). A fork's own check
  (`whole_copy`, `:1920-1926`) proves only that its manifest is whole; it says nothing of
  movement and is not meant to (5.3). The after-check then removes the manifest from the
  base (5.3, point 6); each fork holds its own copy of it.
- *The chain, behind the switch.* The first fork owes its copies what the base owes its
  own: its vouched trees against the manifest and mark it inherited (`wholeTreesShell`,
  `:1950`; asked at `:2852-2860`; a sibling waits on it at `:2861-2864`). Its stores are
  not asked: it has booted and its Docker has written its own directory. If the first fork
  fails before the check, its siblings are destroyed (`:2918-2922`). **What that check
  does not cover is said here and not claimed**: a write to the first fork's stores, and a
  write that leaves no newer file in a vouched tree. That is one reason the chain is not
  the default.
- *A request the platform never answered* (the round-19 reviewer's note; `[code-21]`).
  A fork request that gets no answer at all is looked for once, 5 s later, among the
  platform's sandboxes; found, it is adopted as that fork (`src/sandbox.ts:2838-2847`);
  not found, the request fails and is counted as taken all the same, so the after-check
  can run while the platform is still making a copy. **That copy is never handed over,
  so the rule holds. It is a sandbox left behind**, and nothing in the client removes
  it. The sweep counts any sandbox copied from the run's base or forks that nobody
  received (`leftBehind`; `362b526`; not run).
- *How it is known.* Read, and unit by the commit's account. Together has run live with
  no fork refused: five forks of a frozen base, data equal in each
  (`seal-freeze-live.json`, run 3); three and four forks from inside a home with the home
  answering 200 afterwards (door A, the migration story run 2, 37 of 37, `5fd342c`; the
  try-it-n-ways story, 35 of 35, `a541a07`); three forks from outside with the base
  answering 200 afterwards (door B, the migration story, 57 of 57, `4f7867b`). **No fork
  was refused in any of them, so a refusal by the base's check, the chain's second check,
  and the destroy of an unvouched fork are unit only. The chain has not been run since
  `396f892` in any record read.**

**Run live before `396f892`, on the chain**
`[measured-C]` (run 27, three passes): the base's first exec about 10 s (the stillness wait
1 s, sync and manifest 5.5 to 6.7 s), the after-check 5.2 to 8.1 s, each fork's disk check
2.3 to 3.1 s; the base was sealed 30.0 to 63.6 s (38.1 s in run 10, without the pair). No
fork was refused in that run, so the destroy of an unvouched fork is unit only. A home's
live-written state is not in the pair: it is checked by the settle on the copy (5.3, 5.2).

**A fork asked for from inside is always taken mid-turn, and that is the ordinary case** (decided:
copy-settle, item 4). The turn that asks for the fork is in flight when the fork is taken, so
every fork of S2 and S9 through door A carries that turn marked as running in the host's state
on the copied disk, and what it carries is the instruction that made the fork, which may itself
say fork, ship or keep. A host's server started on such a copy continued it unasked, once, in
the one run there is (6.7, item 4). So this is not a race to be avoided: it is what a copy is,
and 5.2 says what is cleared on every copy and when. **Decided words** [u5]: a fork's result, asked for from inside, says that the copy carries
the asking turn. In the tools since `f1ab050` (`FORK_CARRIES`) `[code-15]`, unit-tested; forks
were asked for from inside in the tools' runs 3 and 4 `[measured-T]`, whose record does not
show these words; as written at v16 ((v27) changed since at `d657d4f`: 5.2, "The tools' wording") the words said the carried turn "does not go on there by itself",
which is true only where 5.2's settle has run and the host is one it is claimed for.

### 5.2 The ready procedure

Run by the daemon whenever the sandbox id it is given differs from the manifest's: that is what
tells a copy from an original. The id comes from `RAILWAY_SANDBOX_ID` if the starting exec has it
`[unverified]`, else from the client.

**A copy comes up `preparing`, and somebody must ask for the procedure** `[code-17]`. A seal
writes the manifest with the sealing sandbox's id (4.4). A daemon that starts on a disk
whose manifest names another sandbox sets the lock to `preparing` at step 0, "this disk is
a copy of ...: waiting for the ready procedure" (`src/workspace-server.ts:438`), and answers
503 on every route but `/state` and `/ready` (`:1610`).

**Every copy comes up `preparing`, and the ready procedure is the one path to a running
container** (decided: copy-always-preparing, on y2 of round 17). **Built, both halves**
`[code-19]`; the first seen live.

- **Every save, the automatic template included, writes the manifest with its sandbox's
  id.** A save under a seal has it from the seal. A save not under a seal asks the daemon,
  by `POST /saved`, to write this sandbox's id into the daemon's own manifest before the
  save's last sync (`saved`, `src/workspace-server.ts:893`; asked at `src/sandbox.ts:3000`;
  `4b05450`, `a528066`). The daemon is the one writer of that file; an earlier build wrote
  it by exec, at the wrong path. A copy that is not ready does not answer the route: its
  manifest names its source and must go on doing so. So no disk rlocal saved at these
  commits comes up open; "a disk with no manifest" is a disk rlocal never saved, or a save
  made by an older tree. **Seen live** `[measured-C]` (run 29, `docs/speed/sandbox.md`): on
  a start from an automatic template and on a start from a named save, the copy's lock was
  read as `preparing` before `/ready` was asked (mark `copy:lock-before`,
  `src/sandbox.ts:707`), and the client's `/ready` then opened it (6.0 s and 2.3 s). In run
  26 it was inferred, not read. A template with no manifest, saved by an older tree, was
  deleted at its start and the bring-up went on from nothing (run 24; 5.3).
- **"Every save" was true of every save and not of every capture** (b1 of round 18). A
  sandbox started from nothing, never saved and never forked, had no id in its manifest,
  and a resume from its teardown capture came up open. **What guarantees it now: a daemon
  writes its own sandbox's id into its manifest when it first starts on a disk whose
  manifest names none** (decided: ready-data-unknown; `30c42d6`;
  `src/workspace-server.ts:572-589` `[code-20]`; unit). So every copy of a disk a daemon
  ever ran on names its source and comes up `preparing`, and `/saved` is not what that
  rests on (the route stays: it records the turns in flight at a save, 5.3). Two limits,
  by the code. A disk already another sandbox's by its settle mark is not named: it
  prepares (`:580-582`). And a disk no daemon ever started on names nobody; a copy of it
  holds no workspace of rlocal's to prepare. **The first-start write no longer swallows its failure**
  (d4 of round 19; `41e0b34`; `nameManifest`, `src/workspace-server.ts:841-855`
  `[code-21]`; unit). v20 named it as a defect: an empty `catch`, so a disk whose
  manifest could not be written went on open and silent, and a later copy came up open.
  Now the reason is kept, `/state.manifestUnnamed` says it, and the write is tried again
  at every settle until it holds. **What is weaker meanwhile, and only meanwhile**: W6's
  "every copy comes up `preparing`" does not hold for a copy taken while
  `manifestUnnamed` is set; `/state` says so, and nothing stops a save or a fork on it.
  **Not seen live**: a resume from the capture
  of a never-saved sandbox reading `preparing` has not been run. The resumes that were
  run (4.4, two) read `preparing`, of bases that had been sealed.
- **The daemon installs the guard and reads it back at its own start, before anything is
  started or carried** (decided: guard-at-start; `dc8f273`; `guardAtStart`,
  `src/isolation.ts:310`, made at `src/cli.ts:875` before the core `[code-20]`). The
  supervisor's gate installs nothing: it waits for the start's own asking to end and
  reads the answer (`gate`, `src/isolation.ts:361-364`). **Exactly what "at its start"
  is, as built**: the asking is begun before the core is made and is not waited for
  there; the gate waits for it. So nothing found on the disk is started before the
  answer, but the daemon can listen and `/state` can answer while the first asking still
  runs, and `/state.guard` is then absent until it ends. (v24) When `/state` is asked, `guard` is read from the kernel's own table then, not from what the daemon last installed (decision guard-state-reads-the-table; 5.5). **The guard is asked for the plan last
  applied** (d4 of round 19; `41e0b34`; `src/cli.ts:877` and `:992` `[code-21]`; unit):
  in every asking the daemon makes, at its start, in its retry and at ready's step 2;
  an apply installs it for the plan it applies, as before. v20 named the defect: the
  hosts let through were those of the plan the daemon started with, so a host attached
  by a later edit was cut off until an apply (an error on the closed side; b3 again in
  another place). **Still not shown live, of both fixes and of guard-at-start whole**:
  the guard installed at a daemon's start in a real sandbox; its retry; a host attached
  by an edit let through after a daemon's restart; `manifestUnnamed` said and cleared.
  Ready's step 2 and an apply,
  which install the guard anyway, write what they found to the same record. **A guard
  that could not be installed is asked again by the daemon itself**, 10 s apart for the
  first minute and then once a minute, **and the first asking that holds releases what
  was held** (`47e3f94`; `guardRetryDelay`, `:297`). What was held is finished by
  somebody: the supervisor asks again every 30 s, keeps what it owes in the state
  directory, and a successor daemon takes it as due whatever its exit code says
  (`e7f683e`; `src/docker.ts:571-630`). `/state.guard` says verified or not, the
  attempts, the last error and when it asks next; `/state.notStarted` says what was left
  and why, and a row ends when anybody starts or removes that container. Not on a private
  network, or with `RLOCAL_NETWORK_GUARD=off`, a start goes through, as in an apply.
  **`rlocal cron run`, a person's own command, starts a container found on the disk only
  behind the same gate** (`30c42d6`; `src/cli.ts:2166-2169`); v19 had it start with no
  look at the guard.
  *How it is known.* The gate as it was built before guard-at-start was **seen live**
  (`seal-freeze-live.json`, second slot, tree `689b5fe`): a service killed by its host
  pid was restarted with the guard's table present 1 s after; with an `nft` made to fail
  the container was held for the 25 s watched and `/state.notStarted` said why; a
  successor daemon with the real `nft` then left it down and said nothing, which is the
  defect `e7f683e` fixes, and with that fix put in the successor started it 1 s after the
  guard answered. **The same run found the guard absent for the 10 s watched after a
  daemon's start: it was installed at first need, against this section's text.**
  guard-at-start is the answer to that, and **guard-at-start, its retry and
  `/state.guard` are unit only; nothing of them has been run in a sandbox in a record
  read.** A unit test cannot show `nft` in a sandbox, so this needs its live leg (W6).

*What this closed* (v18 stated it as a hazard, by code, at `be614ae`). A disk with no
manifest came up open, and at the daemon's start the supervisor's reconcile started each
exited container whose labelled policy was `always`, or `on-failure` with an exit code
other than 0, 137 and 143. A carried container is exited 255, which qualifies, and
`on-failure` is the default policy `[reviewer]` (`src/plan.ts:570-574`). The guard was
installed in two places only, ready step 2 and the apply. So on a copy that came up open, a
daemon that started before an apply could start the source's containers, with the source's
variables, before the sandbox had a guard. **It is not what happened in run 20**, by the
daemon owner's reading `[measured-L]` (`docs/speed/loop.md`, section 14): the window was
there (the client's boot check said guard off, the daemon started 3.5 s later, the `up`
that installs the guard after it), but the failed database container's log ends with the
source's lines, a minute before the template was saved: nothing started it on the copy.
Why it had failed on the source is not established. This is the fourth of the family "what
a copied disk carries is not trusted" (below), and W6 has its leg.

**Who asks:**

| The copy is | Who sends `/ready` | With |
|---|---|---|
| a fork | the client (`:2699`; `makeReady`, `src/sandbox.ts:694` `[code-19]`) | kind fork, its own branch; data: a copy |
| a resume from a capture | the client (`src/sandbox.ts:2325`) | kind restore; data: a copy when the capture came with its data, else fresh |
| a start from a named save | the client (`:2327`, since `01f05ab`) | kind restore; data: a copy |
| a start from an automatic template | the client (`:2309`, since `a528066`; before it such a start came up open and nobody asked) | kind restore; data: fresh, or a copy when the template's own data was asked for |
| any copy that nobody made ready | **`rlocal up` itself, before it applies** (`readyBeforeUp`, `src/cli.ts:556`, since `98764be`) | kind restore, `start: false`, **and no word about the data**: it does not know how the copy was made, and the daemon reads the disk (`:574-575`; below) |

The last row is the last resort, and it exists because the case was met live: a start from
a named save came up with a daemon that ran and answered, its lock `preparing`, nobody
asking for the procedure, every route 503, and the bring-up's wait ending "did not answer
within 90 s" (`98764be`, the commit's own account) `[reported]`. **What `rlocal up` does on
each lock state** (`upOnLock`, `src/apply-client.ts:255`): open, or no daemon answering:
apply. `preparing` at step 0: ask `/ready`, then apply. `preparing` at a later step: wait,
120 s at most. `failed`, `sealed`, `sealing` or `closing`: refuse in one line and apply
nothing. **Still nobody's**: a copy made by the platform with no rlocal client and on which
no `rlocal up` is ever run stays `preparing` (not-claimed case 2, below).

**Whoever makes a copy ready says what its data is** (decided: `docs/decisions.md`,
ready-says-data; v18's open defect z4). **Built** `[code-19]` (`4b05450`, `66c9d4f`,
`a528066`); unit only.

- `/ready` takes `data: same | copy | fresh | unknown`. The client says it by how the sandbox began
  (`dataAtStart`, `src/sandbox.ts:685`; the "With" column above) and leaves the same word
  on the disk, in the daemon's state directory, as `start-data.json` naming this sandbox
  (`startDataShell`, `:691`).
- A caller that does not say is not taken to mean "the same". The daemon reads the disk
  (`dataFromDisk`, `src/workspace-server.ts:353`), in this order: the start's own record,
  if it is of this sandbox; no data store in the plan: same; a store that is not there, or
  a mounted volume that holds nothing: fresh; an automatic template's disk with a mounted
  volume: **unknown** (v19: fresh; below); otherwise a copy. A store Docker keeps on the disk that is there and empty
  decides nothing.
- **Once-claims are cleared whenever the data is fresh, whoever called** (step 7,
  `:1164-1172`); the manifest keeps what was decided, by whom and why, and step 7's line
  says it.
- **The one case the disk cannot tell reads `unknown`, and under `unknown` the claims
  stand** (decided: ready-data-unknown, on b2 of round 18; **built**, `[code-20]`; unit).
  An automatic template's disk with a mounted volume and no record of this sandbox's
  start: the volume was forked anew, or it is the template's own copy of the data, and
  the disk cannot say which. v19 had this read as fresh, which cleared the claims and let
  a `once` command run a second time on data it had run on. Now `dataFromDisk` answers
  `unknown` with the reason (`src/workspace-server.ts:393-394`, `30c42d6`); step 7 clears
  the claims only for `fresh` (`:1238`) and its line says "unknown: once-claims stand";
  `/state.data` says the word after ready too. The client reads the daemon's word, sends
  the fresh flag only for `fresh`, and does not guess for a daemon that does not say
  (`readyDataOf`, `dataIsFresh`, `src/sandbox.ts:688-702`, `1fd53f5`). The tools say it in
  words with the home lines of open and status: the claims stand, and a migration may not
  have run on new data (`dataOf`, `mcp/open.ts:260`, `f97dbc0`). **The cost of this
  direction, accepted**: where the volume really was forked anew, a `once` migration does
  not run by itself and a person must name it (`rerun=<name>`, 4.5). **Not seen live.**
- **Seen live**: on a start from a named save made ready by the client, the daemon's
  manifest read "data is a copy, said by the caller" (door A, S7 run 2 `[measured-D]`).
  **Not run**: the leg W9 names (a resume from a capture without data, the client killed
  before `/ready`, completed by `rlocal up`: the claims are cleared).

| Step | If it cannot be completed |
|---|---|
| 0. **The settle** (below): clear what the disk carried that can act or hold by itself, then write this sandbox's id as the mark. First, before any step that can fail; the same step the daemon runs at its own start. Decided (copy-settle-2); built first since `a0b30df` (`settleCopy`, `src/hosts.ts:403`; `ready`, `src/workspace-server.ts:855`) `[code-17]`. **Since `e6dcd73` it first checks a home's live-written state** (`checkHome`, `src/hosts.ts:415` `[code-19]`; 5.3, "checked at start"). | `failed`, having cleared what it could |
| 1. Remove any workload container without starting it, (v27) and any production set the disk carried (`besideDown`, called from `removeContainers` in `src/cli.ts`). | `failed` |
| 2. Install the isolation guard and verify it (a probe to the private range is rejected). | `failed` |
| 3. Remove stale git lock files (safe: nothing has run since boot). | `failed` |
| 4. `git status` succeeds and HEAD resolves. | `failed` |
| 5. Compare HEAD with the HEAD recorded at seal. | Not a failure: report "HEAD moved after the seal: X → Y" and continue. |
| 6. Fork: create its own branch at HEAD and switch (`git switch -c` kept a modified and an untracked file `[ran]`). Restore: keep the branch. | `failed` |
| 7. Write the manifest with this id and what the data was taken to be (the caller's word, else read from the disk). Fresh data, whoever called: clear once-claims. Unknown: they stand. | `failed` |
| 8. Receive the environment's variables from a client. | waits in `preparing` for a client; not a failure. The wait is work in hand for one linger after it begins and then no longer (4.6): a fork that no client visits idles out and is captured, still `preparing`. |
| 9. Start services, (v27) in dev mode (0.3); `open`. **Or, when the caller asked with `start: false`: start nothing; `open`.** | a service that fails is reported as today; with `start: false` nothing is started, so nothing can fail here |

**Step 9 can be left to the caller: `/ready { start: false }`** (commits `af69dd6`, `56a1c76`).
A copy's disk remembers its source's arguments, and a fork is created with public addresses of
its own (6.6). Services started by the ready procedure from the copied disk would come up under
the source's addresses, and the bring-up's own `rlocal up`, which follows at once and carries the
copy's own addresses, would then start them a second time. So the caller can ask for the
procedure to end without step 9:

- **The daemon** (`ready` in `src/workspace-server.ts`) `[code-11]`: with `start: false` it runs
  steps 1 to 8 as written, names step 9 "leave the services to the caller's own up", starts no
  service, and ends `open`. Its reply carries `started: { ok: false, skipped: true }`: skipped,
  not a failure. With `start` absent or true it starts services as before.
- **Who asks so**: the client's bring-up of every copy, a fork and a restore alike (`makeReady`
  in `src/sandbox.ts` sends `start: false` on each `/ready`), and then runs `rlocal up` in the
  copy with the copy's own arguments `[code-11]`.
- **What `open` then means.** The workspace is served and nothing of the workload runs until the
  caller's `rlocal up` has. The lock table of 4.3 is unchanged: `open` never said that services
  are up. If the caller dies between the two, the copy is open with no service and no work in
  hand: the `/ready` request was work for one linger, and an open workspace with no build, run or
  start in hand is not work, so it idles out and is captured like any untouched fork (4.6). The
  next caller's `rlocal up` starts the services.
  **(v24) That is no longer what is built** (decision not-ready-until-the-callers-up-ends).
  The procedure still ends with the lock `open`, so edits are taken. But the workspace is
  not ready: the daemon holds the barrier and the router as for services that are down,
  and refuses `/wait` and `/run` with the reason, "waiting for the caller's up". It ends
  in one of three ways. The caller's `up` says it ended (`/started`): ready, or failed
  with the reason kept in `/state`. Or every service of the plan is found running with
  its own probe passed. Or one linger passes with no word: then the daemon starts the
  services itself, as it does after a stopping seal. So a copy whose caller died does not
  stay without services. **built**: `src/workspace-server.ts`, `awaitUp`, `awaitingUp`
  and `callersUp`. With whose addresses the daemon then starts them was not traced:
  **unknown**.
- **How it is known.** Unit-tested: `test/workspace.test.ts`, "W6 (/ready { start: false })"
  (ends open, starts no service, says skipped, holds nothing beyond one linger ((v27) the test of that day; what happens after the linger now is the (v24) note above); absent or true
  starts them as before) `[unit-11]`. The cost it removes is given in the commit and the code's
  comment as 12.7 s per fork, measured in one run of the builder's `[reported]`; the writer of
  v11 found no record of that run and none of a live run with `start: false` honoured.
- The guard is not affected: step 2 verifies it before step 9 in either case, and the caller's
  `rlocal up` starts containers only after `/ready` has answered `open`.

**The settle: what a copy carried is cleared at the earliest points the core has** (decided:
`docs/decisions.md`, copy-settle, `ff92715`, and copy-settle-2, `95707af`, on the major of round
13; amended by copy-identity, `838efc2`. **Built in the daemon at `a0b30df`, unit-tested by
its commit; seen live once with the daemon doing it, inside gate 6c's rerun (`/state`
`carried` listed the identity and the turns as cleared, 4.6), which is a sighting and not
a leg of W24; the T3 mechanism seen to hold once, from outside, by a stand-in; what is not covered is listed below as not claimed**).

*Why not "in the ready procedure", as v13 had it.* v13 moved the settle out of the open because
"nothing that must happen before a host's server starts can rest on a step that no tool of ours
performs". The same sentence was true of where it was moved. `/ready` is a request a client
sends; its one sender is the rlocal client's `makeReady` (`src/sandbox.ts`), and the hosted
tools send none `[reviewer]`. It gates the daemon's own routes and nothing else. A host's
server is started over SSH by the host's launcher and asks the daemon nothing, so it could meet
an unsettled disk on a copy still `preparing` (the mid-turn fork of the evidence was READY
199 s after it was asked for, `idle.json`), on a copy that ended `failed` before the settle,
and on a copy rlocal did not make.

*One step, idempotent, run at each of three points* (copy-settle-2, item 1). The step is: "this
disk's mark names another sandbox's id: clear what was carried, then write this sandbox's id".
Run again on a settled disk it does nothing.

**What the mark is, and the rule for no mark** [v2] (long-think-2). The mark is one
record the daemon owns, holding the id of the sandbox this disk was last settled for. v14
added "or there is no mark: clear"; that was not the decision's, and it would have cleared
live things on an original: every sandbox that exists when the mark is first written, and any
whose daemon replaces itself with new code, has none. The rule: **no mark, and the sandbox's
own record (its manifest) names this sandbox: it is an original; write the mark and clear
nothing.** No mark and the record names another sandbox: a copy; clear, then write.
**Built so** `[code-16]` (`a0b30df`): the mark is the file `settled-for` in the workspace's
state directory, one line holding the sandbox's id (`MARK_FILE`, `settleCopy` in
`src/hosts.ts`); beside it `settled.json` says when, from which sandbox, and what was
cleared, and `/state` gives that as `carried`. The mark is written last, so a step killed
half-way is done again by the next caller.

**Every copy gets a new host identity, a resume included** (decided: copy-identity,
`838efc2`, on the major of round 15; it withdraws long-think-2's item 4, which v15 carried
as "a resume keeps the host's identity").

| The copy is | The host's identity | Everything else in the table below, carried in-flight turns included |
|---|---|---|
| a fork | a new one (the carried one removed) | cleared |
| a start from a template | a new one | cleared |
| a resume, from a capture or from a save | **a new one** | cleared |

- **The settle never needs to know which kind of copy the disk is.** Its earliest points (the
  daemon's start, the login files) run before any client has said anything, with the
  source's record still on the disk. With one rule for every copy they are right by
  construction; with a rule that depended on the kind they could not have been.
- **What the person meets after a resume, said plainly**: the host application lists the
  resumed sandbox as a **new environment** holding the carried threads, and **the old entry
  stays dead** in the list (6.6, "Dead environments": T3 has no command to remove one
  `[measured-S]`; `railway_status` names the dead ones). That the carried threads show in
  the new environment is `[unverified]` for a resume; it was seen for a fork (below).
- **`continues`** stays in the copy's record as a fact for people and tools **and decides
  nothing**. The client writes it on a resume from a capture or a save that has a source
  (`src/sandbox.ts:1685`, `seedRecordScript` in `src/seed.ts:215`, `04823ae`) `[code-16]`.
- **Why the rule was withdrawn** (the decision's reason, from the round-15 major). As the
  client decides it, "the sandbox no longer exists" is a name match (`chooseResume` in
  `src/sandbox.ts`) `[reviewer]`. So a save resumed while its source still runs, one capture
  resumed twice, or a source that is only stopped would each put one identity on two live
  sandboxes, which is the hazard the identity is cleared for (the application takes the copy
  for the original and saves nothing, 6.7 item 3). Nothing on the platform today says that a
  source is gone for good, or that a capture was used once.
- **Proposed, not decided**: keeping the identity across a resume, so the application finds
  its saved environment again. It needs both of those from the platform first.
- **As built** `[code-16]`: the daemon at `a0b30df` removes the identity on every copy and
  reads `continues` nowhere (`settle` in `src/hosts.ts:125-128`), **which is the decision**.
  The two things v16 listed against it are gone: `railway_open` says of every copy, a
  resume included, that the host takes it for a new environment (`d657d4f`), and
  `keepIdentity` is in no commit and not in the tree at `b4772d6` `[code-17]`.

| Point | Covers | State |
|---|---|---|
| (a) The daemon's own start, before it listens | every copy on which a daemon starts, with no client and no `/ready` | **Built** (`a0b30df`): `settleNow` in `start()`, before the workspace starts and before the daemon listens (`src/workspace-server.ts:345`) `[code-16]`. **A failure there makes the copy `failed`** [z1]: the catch sets the lock to `failed` at step 0 with the reason and writes it to the manifest (`src/workspace-server.ts:444-453` `[code-18]`, since `dea8f64`). Seen live once, without a failure, in gate 6c's rerun; no leg of W24 run |
| (b) First in the ready procedure (step 0) | a copy whose daemon was already up when the id changed under it; and it makes "nothing of ours is served before the settle" true by order | **Built first** (`a0b30df`): the first thing `ready` does, failing as step 0 (`src/workspace-server.ts:645`); where (a) already ran it finds the disk settled and reports what that settle cleared `[code-16]`. (At `9950aa0` it sat after the guard `[code-14]`.) Not run live as a leg |
| (c) The login profile: the prepare already writes a guard line into `/root/.profile` (6.1, step 1); the settle step goes with it | a host launched through a login shell on a copy, before its server starts, with no daemon running | **The lines are written by the prepare since `f1ab050`** (`mcp/open.ts`: a settle slot, `IS_SANDBOX=1`, `T3CODE_SERVER_BROWSER_SANDBOX=0` and the guard, into `/root/.profile` and into `.bash_profile` or `.bash_login` when one exists) `[code-15]`; **the settle command exists** (`src/settle.ts`, committed at `a0b30df`: `settleCopy` with no daemon, comparing the mark with `RAILWAY_SANDBOX_ID`, exit 0 whatever it finds, exit 1 with no id) `[code-16]`, **and since `5527531` the login files' block begins with the line that runs it** (`settleShellLine` of `src/settle.ts`, a pinned crossing; the command reads the sandbox's id from the seed record when the shell has none, `dea8f64`) `[code-17]`. (At `034f8e8` the slot was empty and the two halves were not joined; v16 said so.) Unit-tested with `dash -l` and `bash -l` on scratch homes `[measured-T]`; which login files the image has was not read. **Whether it covers T3 is `[unknown]`**: the spike found T3's launcher runs `sh -l` `[measured-S]`, which is why the guard line exists, and door A's owner has since read the launcher in 0.1.13's desktop bundle `[reported]` (read, not run; the writer did not read it): the app runs the system's `ssh` with a login shell (`$SHELL -l -c` for bash, zsh, ksh, fish and nu, else `sh -l`), the script on stdin; it reuses a server it finds through `~/.t3/userdata/server-runtime.json`, else starts one with `nohup env T3CODE_NO_BROWSER=1 <runner> serve --host 127.0.0.1 --port <p> --base-dir "$HOME/.t3"`. **So the profile's step stands before T3's launcher if `/root/.profile` is read by that shell on the image, which was being checked when this was written and (v27) has no result recorded: not checked.** Whether the app can reach a raildev sandbox by its own `ssh` at all has not been run, so the launcher route stays not claimed (case 4 below) |

*What it clears* [t1] [u2]:

| Carried on the disk | Why it cannot stay | Cleared how | As built at `95707af` `[code-14]` |
|---|---|---|---|
| The explicit hold (`keep.json`: an absolute end time, up to 240 minutes) | A fork inherits its base's hold and stays up with no work until it ends | removed | removed, in ready |
| The host's registration (`host.json`: a pid) | The pid names whatever process has that number on the copy | removed | removed, in ready |
| The pid of each run that was in flight on the source (`runs/<name>/pid` with no `status`) | The daemon answers "running" for any live process with that number. v13 listed these runs as "carried and left alone"; that was wrong [u2] | the pid file removed; the run then reads "unknown", which is true on a copy | removed, in ready |
| The counted session's pid file (`alive.pid`) | A carried pid can name a live process on the copy | **Not removed outright** [u2]: on a copy the client starts `rlocal alive` before any `/ready`, and that session overwrites the file with its own pid, so an unconditional removal would remove the copy's own. Removed only when its pid is dead; a carried pid that happens to be alive is replaced when the copy's own session starts | removed when its pid is dead (`settle` in `src/cli.ts`) |
| For each host in the host list: its carried identity | The host's app takes the copy for the original and saves nothing (6.7, item 3) | For T3: `~/.t3/userdata/environment-id` removed; the server mints its own | in `src/hosts.ts` (`settleHosts`), called from ready |
| For each host in the host list: its carried in-flight turns | The host's server, started on the copy, runs them again with nobody asking (6.7, item 4) | For T3 0.1.x, below | the same |

*As built at `a0b30df`* `[code-16]`, where it differs from the last column: all of it is one
function, `settleCopy` in `src/hosts.ts`, called from the three points and nowhere else.
Each of the source's runs is marked `carried` with the source's id, and one with no result
loses its pid. The session's pid file is removed unless its pid is an rlocal process of this
machine. For T3 the source's server record (`userdata/server-runtime.json`) is removed too,
which the table does not list. **A host whose server is already running on the copy is not
touched** (not-claimed case 8, below).

*The host list, and what T3's entry holds.* One list in the daemon (`src/hosts.ts` `[code-14]`),
and the only place in `src/` that names a host: for each, where its state is, how to settle it,
how to tell that its recovery has run, what to restore, **what its server looks like among the
processes, and every time that only that host explains** [u8]. The cost, said plainly: the core
knows the names of a host's files. That is against the spirit of W19 and is taken on purpose,
confined to this list.

For T3 0.1.x `[reported]` (read in 0.1.13's bundle by door A's owner,
`test/door-a/runs/gate/gate-5.fork-rerun.txt`, item 4; the writer did not read the bundle):
at startup T3 reads `userdata/settings.json` once, at the top of its startup reconcile, then
cancels every run its stored state marks as active and continues one only where
`continueThreadsAfterServerUpdate` holds for the thread's project: the server-wide key (default
true when absent) or that project's own under `projectSettingsOverrides`. So the settle sets
the key false server-wide **and in every override**, remembering what each was; the cancelling
is T3's own and nothing of ours edits its run rows. Recovery is done when no row of
`orchestration_v2_projection_runs` in `userdata/statev2.sqlite` has a null `completed_at`.

*The version* (copy-settle-2, item 3): **read at settle time from what is installed.** A
version with an entry is settled and claimed. A version with none is settled the same way,
and marked not claimed. For T3 the version on disk is the directory under
`~/.t3/runtime/versions/<v>/` that holds `.install-complete` `[reported]` (read in the bundle
by door A's owner). Nothing read a version at `95707af` `[reviewer]`; (v27) since `a0b30df` the settle does, as the paragraph below says. A server installed later
by the launcher, of a version the list does not know, is in the not-claimed list below.

*The restore needs no `/host` from anyone* (copy-settle-2, item 3). v13 had the daemon put the
settings back "when that host's server registers (`/host`)". `/host` is posted by
`railway_open` when it finds a server already up, and by the harness; with the product's
order (the open first, then T3's own launcher) nothing registers, and the setting would stay
false on every copy for good `[reviewer]`. Decided: **the daemon itself finds a known host's
server among the processes** (the host list names what to look for), registers it, and puts
the host's settings back when that host's recovery has run. The same finding is what counts
that host's work (4.6), so a host that started itself is not uncounted. **The bound** [u8]:
the restore waits for the recovery, and where that cannot be told it waits a fixed time and
then restores; both times are the host's entry's. As built at `95707af` the restore starts
only on `/host` (`hostRegistered` in `src/cli.ts`), on a timer in the daemon's memory that is
lost with the process, with T3's two times (not before 5 s; forced at 60 s whatever the
recovery says) in the command line's code and not in the list `[code-14]`. **All three are
changed at `a0b30df`** `[code-16]`: a tender (`hostTender` in `src/hosts.ts`) finds a listed
host's server among the processes, registers it as `/host` would, and restores when the
server has been up for the entry's minimum and its recovery has run, or at the entry's
bound whatever it says; the two times are T3's entry's (`restoreAfterMs: 5000`,
`restoreByMs: 60_000`); what was changed is kept in a record on the disk, named for this
sandbox's id, and not in the daemon's memory. The version is read at the settle
(`version` in the entry) and an unknown one is settled and marked not claimed. Not run live.

*One owner of a copy's carried identity and its mark: the daemon* [u3] (copy-settle-2, item 4).
The mark holds **the sandbox's id, never its name** [t2] (names are unique among live
sandboxes only, 9.1 item 2). **`railway_open` removes nothing of a host's state.** At
`95707af` there are two owners deciding by different marks: the daemon's stash under its own
state directory, deleted at restore, and `railway_open`'s `/root/.t3/rlocal-opened-for`
(`HOST_OPENED_FOR` in `mcp/open.ts`) `[code-14]`. On a copy the daemon settled and T3's
launcher opened, a later `railway_open` with the server stopped finds no mark of its own and
removes the copy's own identity `[reviewer]`. The opener's removal and its mark, and the
harness's host script, go in the same change that gives the daemon the mark. **The opener's
half is done** (`f1ab050`) `[code-15]`: `railway_open` removes nothing of a host's state and
writes no mark of its own. **The daemon's half is done too** (`a0b30df`) `[code-16]`: the
mark and the identity are `settleCopy`'s, so there is one owner, by reading; W24's leg 9 has
not been run. (v15 said the daemon's mark was in no commit; it was in v15's own parent.)
**A resume keeps nothing that a fork does not** (the table above): a save or a capture taken
mid-turn does not continue that turn when it is resumed; the person asks again.

*What a copied disk carries is not trusted* `[code-17]`. Three records on a disk name
things of the machine they were written on, and a copy is another machine. (v24) There is
one more since the daemon's lock was added: `daemon.lock` (0.4). A lock a copy carries
names a daemon of another machine and is taken as stale (`takeDaemonLock`,
`src/apply-client.ts`). (v25) A copy's services start in dev mode
(`applyMode`, `src/beside.ts`); v24 said production images, which was so then.

- **The daemon's record.** It is believed only if something answers on its socket as that
  daemon (`/identity`: pid, sandbox, stamp), and a record that names another sandbox is
  stale at once and its socket file removed (`recordStale`, `src/apply-client.ts:68`). Found
  live: in run 18 four of twelve forks carried the base's record, its pid was some other
  process there, every daemon started in them left, and `/ready` never answered
  `[measured-C]`; fixed in `f96292f`, not run live when this was written ((v28) forks have passed since, run 27 in 5.1; this cause was not looked for again). Boot time cannot tell a copy from
  its source on this platform: a booted copy reports the source's `[measured-L]`.
- **The session's pid file** carries the sandbox's id on its second line
  (`aliveFileText`, `src/alive.ts:57`); a file that names another sandbox says nothing here.
- **A workload container that is down.** A service whose every container exited non-zero or
  is dead has those containers removed before the first wave, and its wave creates them
  (`untrusted`, `src/compose.ts:618`; `src/cli.ts:1448`); the volumes stay. Found live: a
  start from an automatic template carried the database's container, exited 255, which was
  never started and failed the apply (run 20 `[reported]`: the daemon owner's paragraph in `docs/speed/loop.md` section 13, which says "Why Compose left it is not established"; run 20's own report was lost with its worktree). When `docker compose up`
  itself fails, its own reason is printed (`src/cli.ts:1751`).

*Home, for the tools* [u4] (copy-settle-2, item 5): in a process the host's launcher started,
home is read at run time **from the sandbox's own record on its disk, or the platform's own
identity file**, never from the environment of whoever registered the server. Why not the
environment: a fork's copy of the registration named the base (`RAILWAY_MCP_INSIDE=<the base's
id>`, `gate-5.json`, check 3) `[measured-D]`, and a server started over SSH by the host's
launcher may not have `RAILWAY_SANDBOX_ID` at all (the comment in `mcp/inside.ts` says that is
why the registered variable exists). Why the record is right in time: the settle writes this
sandbox's id as its first act at each of the three points, before a host's server starts where
it is claimed at all. As it stands `[code-15]` (`f1ab050`, unit-tested): `selfOf` in
`mcp/inside.ts` takes `RAILWAY_SANDBOX_ID` of the process, else `sandbox` in
`/work/.rlocal/seed.json`, else the registered value. **The stated hazard**: on a copy whose
process has no `RAILWAY_SANDBOX_ID` and whose seed record has not yet been rewritten, that
order resolves to the base, until the daemon's settle rewrites the record; the seed record is
rewritten by ready today, not by the settle.
Where the platform's identity file is, and that it is present in a session the launcher
started, is `[unknown]` and is a leg of W24.

*What is promised, and what is NOT CLAIMED* (W24; copy-settle-2, item 2). "No turn runs in a
copy unasked" is claimed **per host**: for a host with an entry in the host list at a version
the entry covers (today T3 0.1.x, once the legs of W24 pass), and for a host that keeps no
turn that restarts by itself (a terminal; Claude Code run by hand, `railway_open --terminal`).
**It is not claimed for:**

1. **A host started on a copy through no login shell before any daemon has started there.**
   Nothing of ours has run on that disk.
2. **A sandbox rlocal did not make** (the platform's own fork of a sandbox, from the
   dashboard, the CLI or a hosted tool): no daemon need ever start there.
3. **A host, or a version of one, with no entry in the host list**, including a server the
   launcher installs after the settle.
4. **For now, T3 started by its own launcher**, whatever the above: that route has not been
   run against a raildev sandbox, and that the image's login shell reads the profile is not
   yet checked. It leaves this list when W24's legs 5 and 12 pass.
5. **The login-profile point where the launcher's shell cannot learn this sandbox's id** [v3]
   (long-think-2, item 7). The step compares the mark with this sandbox's id; a shell the
   host's launcher started may lack `RAILWAY_SANDBOX_ID`, and where the platform's own
   identity file is, and that it is there in such a shell, is `[unknown]` until read on a
   real sandbox ("Home", above, has the same unknown). Without an id the step can settle
   nothing, so point (c) is not claimed until that is read.
6. **A copy on which the settle itself failed** [v3] [x2] [z1]: **the copy is `failed`**, at
   whichever point the failure is met, and its guarantee is not claimed. At the daemon's own
   start the failure sets the lock to `failed` at step 0 and writes it to the manifest; in
   the ready procedure the same (`dea8f64`; long-think-2, item 7). `/state` says so under
   `carried` (`failed`, `claimed: false`). A `failed` copy serves nothing of ours; a host's
   launcher is not bound by that (W6's scope), and what the disk carried may still act
   there. v17 said such a copy "stays `preparing`, neither settled nor `failed`"; that
   described the daemon before `dea8f64`. W24 leg 3a.
7. **A restore forced after a fixed time** [v3]: where a host's recovery cannot be told, **or
   never reads as run because a row is never closed** (4.6, item 6), the settings are put
   back after the time in the host's entry. The claim then rests on that time being long
   enough for the host to have read them; it is not proven for any host.
8. **A host found already running on a copy when the settle first runs** [w1]
   (copy-identity). Its identity is in use and its recovery has already read the settings,
   so nothing is changed under it: **it is not settled**, and `/state` and the opener's
   result say so. This is case 1 seen from the daemon's side. Built `[code-16]`: "NOT
   settled: its server was already running on this copy (pid ...); its identity and its
   turns are as the disk carried them" (`src/hosts.ts:117-119`, `a0b30df`, reported in
   `/state` as `carried`), and `railway_open` says "A host's server is ALREADY RUNNING
   here ... this tool cannot tell which" (`mcp/open.ts`, `034f8e8`).

A host opened by its own launcher gets no result from a tool of ours, so "opening a copy in
one says so" has no speaker there. **Decided words** [u5]: where a tool of ours
does the opening (`railway_open`), its result says the invariant is not claimed for that host;
`railway_status` on a copy says which of the cases, if any, the copy is in. The fork's and
the open's words about a carried turn and the not-claimed hosts are in the tools since
`f1ab050` (`FORK_CARRIES` in `mcp/open.ts`) `[code-15]`, unit-tested, not run live; the
status line is in no code.

**The tools' wording, changed since v16** `[code-17]` (`d657d4f`, `mcp/open.ts:147`):
`FORK_CARRIES` now says the fork's daemon "settles what was carried before a host starts
there", followed by a sentence that this was seen once, from outside, with a stand-in, and
is not to be relied on; `describeCopy` claims it for no host. That is the design's claim,
below. What v16 found [w6], for the record: `FORK_CARRIES` told the agent "the turn it carried
does not go on there by itself ... (claimed for T3 0.1.x; for another host, or one started
on the fork before its daemon, NOT claimed)", and `describeCopy` said "That is claimed for"
each listed host. **The design claims it for no host**: the paragraph "Not proven", below,
and 15 item 14b say the claim is made for T3 0.1.x only once W24's legs pass, and none has
been run with the daemon doing the settle. A product sentence is ahead of its proof
(directive 6b). The words are the tools owner's, who has been told; until they changed ((v27) at `d657d4f`, as this paragraph's first sentence says), the
design's sentence is the true one: **decided and built for T3 0.1.x, proven for no host.**

**W6 is scoped accordingly**: "a copy that is `preparing` or `failed` runs nothing" is true of
**the daemon's own routes and services**. It does not bind a host's launcher. A `failed` copy
on which the settle could not run still holds the carried identity and turn; that is case 1
unless a daemon started there.

*Seen live, once, from outside, by a stand-in* `[measured-D]` [u6] (door A's owner, 2026-12-06,
rlocal at `cb457d6` with uncommitted changes; evidence committed at `978607b` in
`test/door-a/runs/gate/`: `idle.json`, `fork-open.settled.txt`, `door-idle-1.out`,
`door-idle-1.json`, `door-idle-1.host.txt`, `door-idle-1.after-open-again.txt`,
`idle-pair.trace.txt`, `fork-alive.readings.txt`, `idle-fork.out`). A fork (`idle-1`, small,
six-minute idle timeout) was taken from outside while a turn was in flight in the base.
Before T3's server was started on it, `railway_open` removed the carried `environment-id` and
wrote its mark with the fork's id. Then:

- T3's own recovery cancelled the carried run (requested 02:39:38.578Z, cancelled
  02:44:39.670Z) and wrote its `server-recovery` notice at the same instant; there was no
  `restart-continuation` item and no run after it; no agent process was running; the keeper
  logged "idle: no run in flight". The check is named "a minute after T3's server started on
  the fork".
- Afterwards the setting was as it had been (the key absent, which is its default) and
  nothing had started. The earlier thread was listed and readable.
- T3 minted an identity of its own for the fork, different from the base's.
- **The app paired with the fork on the first click** (`idle-pair.trace.txt`: the app's own
  trace, a pairing registered at 02:48:31Z and `ConnectionDriver.connect` to the fork's new
  identity in 3.9 s). `idle.json` records that check as FAIL: the harness looked for the
  fork's hostname in the app's Connections text 6 s after the click and did not find it; the
  cause of the text miss is untraced. v13 marked the pairing `[reported]` for want of a file;
  the file exists since.
- **What no file records: the setting being written false, or its value when T3 read it**
  [u6]. The files hold the outcome and the end state. That the write is the cause rests on
  the harness's source and on one run against one: gate 5, where no write was made and the
  turn ran again, and which differed in another way too (its fork was made from inside). So
  this is "the outcome was seen once; the write is the harness's code", not a proof of the
  cause.

**Not proven, each named:** the settle done by **the daemon** at any of its three points
(built since, `a0b30df`, and not run; it was done here by `railway_open` and the door's
script); **a fork made from inside**, the
ordinary case (5.1); a server started while the copy is `preparing`; a copy that failed
before the settle; a copy the platform made with no rlocal client; T3's own launcher with no
`/host` from any tool and the setting back afterwards; the per-project override; a second
plain restart; a template start and a resume, with the new identity each gets; a save
resumed while its source runs and one capture resumed twice; a host already running when
the settle first runs; the login-profile point. W24 has each as a leg. **The claim is made for no host until they pass.**

*An idle host is not work, on that fork* (4.6; commit `9401bfa`) `[measured-D]` [u6]
(`fork-alive.readings.txt`). With the host's server registered (`["claude"]` alone, the
second registration; the first, by the stand-in's script, listed five entries, and no reading
was taken between them) and no turn, `/alive` answered `work: []` four times: `idleMs` 10,905;
about 130 s later 137,102, with no reset between; then a request the harness sent on purpose
reset it to 7; about 65 s later 64,574, with no reset. The linger there was 180,000. **So
the longest stretch seen with no reset is 137 s, under the 180 s linger, and the harness
reset the clock itself**: no copy with a registered idle host has been seen to idle out. The
readings as first relayed (10.9, 64.6, 137.1 s as one climb) were in the wrong order, as the
file says. Readings 2 to 4 were copied into the file from the session's output, not written
when taken.

*Carried and left alone*, because each is inert or already designed: `once` claims (inherited
on purpose, 4.5); kept replies; the hand-over note. *Carried and worth knowing*: the host's
pairings (the fork's server listed two clients paired through the base's door beside its own,
`gate-5c.json`, check 4 `[measured-D]`) and the provider's sign-in. **Decided: both are
left**, a copy being the same user's; a pairing made through another sandbox's door answers at
no address of the copy's.

**A container found on a booted disk never runs before the guard.** (v27) The next sentence was true of the stopping seal. A copy taken under the freeze carries its containers, and one taken under a hold carries every container, a production set's included (5.3). The rule below is what covers them. Sealed captures and a
completed teardown prepare leave no workload container on the disk. A capture whose prepare was
cut short can hold some. The rule that covers that case does not depend on the capture: workload
containers are created with Docker's restart policy `no` ((v24) **built**: `restart: "no"` for a
workload service on the workspace path, `src/compose.ts`; the router and rlocal's own helpers keep
`on-failure`. v21 said "today `on-failure`, or the service's own `restart`"), and the daemon, which already follows container events,
applies each service's configured policy itself: never, on failure with its retry limit, or
always. When the daemon starts (after a crash, or replaced by new code) it reconciles: every
service that should be running and is not is handled by its policy before anything else is
served. Docker then starts no workload container by itself at boot, and step 1 removes what it
finds before step 2 verifies the guard. That Docker on the sandbox image leaves a `restart: no`
container stopped after a boot from a checkpoint is `[unverified]`; W12 runs exactly that case, on
a flagged capture.

### 5.3 Save and resume

**Save**: seal, `sandboxCheckpointCreate` with `includeVolumes: false`, unseal; key
`<name>.<id8>`. **(v25)** A named save's seal promotes nothing, as a fork's does not (0.3); v22 said it
put every service on the production image first. The automatic template is saved without a seal, under a hold; it is taken for its built
images only. (v30) Two rules now hold it to that (0.17). A start from it drops what the
bring-up it was saved from recorded on its disk. And none is saved from a sandbox where a
code service runs an image that is not built from the workspace, or where that cannot be
told.

(v27) **What an automatic save holds of a production set that is up.** Read in code, not
run:

- **The set is on the saved disk.** Nothing on the automatic save's path takes it down. A
  hold does not: `takeHold` in `src/workspace-server.ts` waits for the build in hand, a
  queued generation and edits in flight, and never calls `endBeside`. The client's path
  (`sandboxSaveHeld`, `src/sandbox.ts`) calls nothing of `src/beside.ts`. So the template
  carries the set's containers, its router, its network and the stores' attachment to
  it. This is likely the ordinary case: the save starts right after a verified bring-up,
  which is when a check is run.
- **A start from the template removes it.** A daemon removes any production set it finds
  when it starts (`besideDown`, called in `serve`, `src/cli.ts`: "one that came with a
  copied disk"), and again in ready's step 1. It is found by its Compose project label,
  not by a file. The set's services are created with restart policy `no`. So rlocal
  never starts a carried set.
- **unknown**, not settled by reading: whether Docker in a booted copy leaves the
  carried set's containers stopped until the daemon removes them (the same open point as
  W12's restart policy, 5.2); and whether a check asked during the save, which a hold
  does not stop, builds an image and so makes the save's after-check read the disk as
  moved and take it again. Nothing was run.

A save (named) holds the workspace with its uncommitted work, the build cache, and whatever
else is on the disk, the agent's sign-in and a door-A thread history among them (which is what
the product's "sign agents in once, checkpoint" intends). No data, unless saved with data.
Measured once `[measured-C]` (run 16, 14 of 14): a named save under the seal took 104.4 s,
of which the seal was 84.7 s with a build in flight, the platform's checkpoint 15.3 s and the
unseal 0.9 s; the resume from it by name took 99.7 s, with `git fsck --full` clean and the
uncommitted file there.

**Three rules of a start from a saved disk, each found live.**

1. **A start from a named save keeps the workspace the disk carries, uncommitted work
   included.** The checkout's code goes in only when the disk holds no workspace at all. A
   capture and a resume already did this; a template a person named did not, and the start
   seeded the checkout's commit over the saved repository (found by the resume story;
   fixed in `01f05ab`). The rule as built `[code-17]` (`workspaceOnStart`,
   `src/sandbox.ts:1514`): a named save, a capture and a resume inherit; an automatic
   template, which is a disk taken for its built images and whose repository is another
   sandbox's, is seeded over; so is a start from nothing. The harness has a leg for it
   (`1803a40`, `b679e36`: uncommitted work, a named save, the base destroyed, the start,
   `git status` and both files' hashes equal). **Seen live** `[measured-C]`: the named
   save and its start passed on the reviewed rule in run 24 (start by name 127.2 s) and in
   run 29 (the save 121.8 s with data, sealed 61.8 s; the start 69.4 s, with the same
   commit, branch, `git status`, bytes and rows); and through the inside door
   `[measured-D]` (S7 run 4, `3367a32`, 39 of 39: the agent saved its own home from
   inside in 46 s, the home came back from the save in 54 s, code and data as left).
2. **A copy comes up `preparing` and somebody must make it ready** (5.2). For a start from a
   named save that is the client since `01f05ab`, and `rlocal up` when nobody has
   (`98764be`).
3. **A name resolves to the sandbox that owned it, never to a fork's exported copy of its
   branch.** The owner is the sandbox this repository seeded, else the only one that holds
   no other branch; candidates that cannot be told apart are listed with what each is, and
   none is guessed. The build did not keep this, seen live twice `[measured-T]`: after a
   sweep, a resume by name of a sandbox that was gone was refused in a second with "Nothing
   named ... can be resumed", though the repository held its branch. The sweep's two forks
   had each exported their own copy of the base's branch, so three refs ended in the name
   and the refs case wanted exactly one. **Fixed in `a43b2b3`** `[reviewer]` (read in
   `src/sandbox.ts` by the round-17 reviewer, the owner rule and `severalSaid`, and its unit
   test run by them: it is as this item states). **Seen live on the fix**: a resume from
   the repository after forks passed in run 25 `[measured-C]` (301.4 s), and after a
   sweep's forks in the tools' runs 3 and 4 `[measured-T]` (`docs/speed/mcp.md`, 8.12:
   "RESUMED from the exported branch, case 3 of 3", a new sandbox, the uncommitted edit
   back; it had failed in runs 1 and 2). No capture was listed in
   that run because none is taken after a destroy whose export was verified (5.4), by the
   same commit's account.

**Where a destroyed sandbox's uncommitted work is.** Not on its branch: the branch is at
its last commit. It is in the snapshot ref beside it, `refs/rlocal/<id8>/wip/<branch>`
(3.2). The tools' words named the branch alone and were wrong for uncommitted work; since
`8823bb0` the result of a destroy names the snapshot ref beside the branch, and the edit
was read there with git `[measured-T]`.

**A save is believed only for what it vouches for** (decided: `docs/decisions.md`,
save-vouched, on y1 of round 17).

*What was found* `[measured-D]` (`test/door-a/runs/s3-run2/template-disk.empty-files.txt`):
an automatic template was saved while a later step was still writing (an `npm install`
started by `railway_open`), and every copy made from it had 3,637 files of zero bytes under
`/opt/rlocal/node_modules`, all 3,637 of them, 111 of 111 `package.json` among them: the
names had reached the disk and the contents had not. The same file lists empty files
outside that tree written in the same minutes, so **the exposure is the whole filesystem**,
not rlocal's tree.

*Why v17's rule was wrong.* v17 said: flush before the capture is asked for, a manifest
written last and verified at the start, a failing template not used. On that night's order
of events all three would have been satisfied: the save's own record says it was saved at
06:43, and the empty files are stamped 06:44:13 to 06:44:21. The flush and the manifest
came first; the damage came after, while the platform took the disk. **The rule named the
wrong instant.** What matters is that nothing a start will trust changed between the flush
and the platform's acknowledgement, and that the manifest says what it vouches for. Two
more facts v17 did not state: the automatic save's flush was not a sync of the disk at all
(`FLUSH`, `src/isolation.ts:76` `[code-18]`: `sync` with file arguments, the hold's own
files and Docker's host configs, and a plain `sync` only if that fails); and the platform's
copy is reported not to be a point in time (5.1) and may not be changed by this project.

*The rule, six points.*

1. **Stillness is proven after the platform's acknowledgement, on the source.** No file in
   a vouched tree is newer than the manifest, by modification and by change time (the
   second sees a rewrite in place that a count does not), and the count is the manifest's.
   A save that fails this is deleted, and the result says so.
2. **The manifest names the trees it vouches for.** It is written after a whole-disk
   `sync` and is synced itself.
3. **Every tree a start uses is in one of three classes: vouched, checked at start, or
   not trusted. Nothing is used unjudged** (decided: save-vouched-2; b5 of round 18).

   | Vouched: not newer than the save's mark | Checked at start: judged on the copy by its own integrity | Not trusted: rebuilt, emptied or reinstalled by the start, and said |
   |---|---|---|
   | rlocal's own tree, with what is installed beside it | the host server's state (`/root/.t3`) | anything in neither other column |
   | the workspace, for a named save | the agent CLI's sessions and registration (`/root/.claude`, `/root/.claude.json`) | an automatic template's workspace (the checkout's seed replaces it, rule 1 above) |
   | Docker's image store, by the ids of the images the save exists to carry | its caches (`/root/.cache`) | an automatic template's data stores (emptied; below) |
   | a home's login profile files and the hand-over note | | |
   | the stores, under a seal (point 4) | | |

   **Why the middle column exists: v18 put a home's live-written state in the first, and
   that could not be kept.** The host server's state (`/root/.t3`), the agent CLI's sessions and
   registration (`/root/.claude`, `/root/.claude.json`) and its caches (`/root/.cache`)
   are written by the very turn that asks for a save, so they are never still, and under
   v18's table a home with a host's server in it could not be saved at all (found live:
   door A, S7 run 1 `[measured-D]`: "Nothing was saved ... server.trace.ndjson was written
   after the disk was synced"). They are **checked at the start, not vouched** (`ecc4e19`;
   `HOME_FILES`, `src/sandbox.ts:1713`, and the manifest's `checked-at-start` lines,
   `:1799` `[code-19]`): out of every stillness test, synced like everything else, named
   in the manifest, and judged on the copy by the daemon's settle, each by its own
   integrity (below). On a copy nothing is judged by times or counts read there: a copy
   is asked its own question (below).

4. **A data store is vouched by having no writer, not by hashes.** Under a seal the stores
   are stopped or paused, so their files cannot be caught mid-write. The after-check
   asserts that no store container ran between the seal and the acknowledgement and that
   nothing under a store's volume is newer than the manifest. **A save with data taken
   without a seal is refused.**
5. **A start checks first, and acts on the kind of save.** An automatic template that
   fails is deleted and the start goes on from nothing. A named save that fails is refused
   with what failed; it is never thrown away. **And a named save never leaves a person
   with neither** (decided: named-save-never-neither, on b6 of round 18; **built**,
   `396f892`, `nameChecked`, `src/sandbox.ts:2055-2082` `[code-20]`; unit, the platform's
   calls passed in; **not seen live, on any path**). v19 deleted the earlier save of that
   name before the new one was renamed into its place, so a failed rename left neither.
   **It asks the platform's list first whether a save stands under the name**
   (d2 of round 19; `362b526`; `templateExists`, `src/raildev.ts:497`; asked at
   `src/sandbox.ts:2068` `[code-21]`; unit): v20's build decided "nothing under the
   name" by matching `/not found/i` in the rename's error, so had the platform said it
   another way, the first save of any new name would have failed. Not knowing is not
   "no": if the list cannot be read, nothing is renamed and the error says so. One
   message is still read by its words, `Sandbox checkpoint not found`, and only for a
   save that was listed and is gone before its rename aside; Backboard answers a rename
   of a missing checkpoint with that sentence and no code or type `[reported]` (the
   client owner's reading, in the commit's message; not read by the writer). **The first
   live success of this path is owed: every named save goes through it.**
   Now: the earlier save is renamed aside (`replaced.<time>.<name>`); the new one is
   renamed to the name; only then is the earlier one deleted. A new one that cannot be
   renamed puts the earlier one back, and if that fails too the earlier one stays under
   its aside name and the error says so. An earlier one that cannot be deleted is kept
   and said. At every point a save a person can start from stands under the name or
   under the aside name.
6. **A capture this side does not take gets detection only, and a manifest vouches for one
   take and no other** (decided: capture-one-take, on a1 of round 18). A teardown capture,
   or any copy the platform makes with no rlocal client, has no after-check: the machine
   is gone. The teardown prepare writes the same manifest as its last step, and a resume
   checks it.

   **Why a save is sound, in one sentence, and where that argument has nothing to stand
   on.** The source's after-check is the whole guarantee, and a save cannot get its name
   without it; so a copy of a named thing was vouched on its source, and the copy's own
   check need only show its manifest is whole: it proves nothing about movement and is
   not meant to. (The after-check, `whole`, `src/sandbox.ts:1914`: the counts; nothing
   newer than the mark by content or inode in any vouched tree or store; the hashes; the
   image ids; no workload container running where there is data. The copy's question,
   `whole_copy`, `:1920-1926`, excuses any hashed file newer than the mark as the copy's
   own and looks at no file outside the 200, so by itself it would excuse exactly the
   3,637 empty files.) A teardown capture has no source left to ask. For it the rule is
   stricter, and it is this (`396f892`; `captureCheckShell`, `:1980-1997` `[code-20]`;
   unit, and the shells also run in a plain Debian image by the commit's account):

   - **The manifest must be this capture's.** Closed, and its first line exactly
     `save <id> capture`, where the id is the sandbox the platform says the capture is of.
     None, one cut short, a save's or a fork's left on the disk, another sandbox's, or a
     capture the platform names no source for: **a crash image, whole.** (The word is `capture`, as the code has it, written only by the teardown
     prepare, `teardownWholeShell`, `:2019`. The decision's "the kind teardown" means this
     word.)
   - **A manifest on a live disk does not outlive its take.** The source's after-check
     removes the manifest and its mark from the live disk once it has its answer, pass or
     fail (`wholeAfterShell`, `:1938-1942`); the taken copy holds its own. And the
     teardown prepare removes any it finds as its first statement (4.4). (v24) Since
     one-manifest-per-take each of these means the take's own file only. An after-check
     reads and removes the file of its own take. The prepare removes its own capture's
     file and the old shared one. Another take's manifest found on a disk or in a copy
     is ignored: it is never a vouch and never counts as a newer file. v19's "cut
     anywhere, the capture holds no manifest" was true only of a prepare that began: a
     capture taken with the prepare not begun, of a sandbox once saved or forked from,
     carried a closed manifest of an earlier day and read as vouched.
   - **Any vouched tree holding a file newer than the mark, by content or by inode, is a
     crash image for that tree.** A tree the manifest does not name counts as one. The
     remedy is by tree: rlocal's own tree is sent again and what was installed beside it
     installed again; the workspace is put through `git fsck` and, failing it, taken from
     the exported branch and its snapshot ref, or the resume is refused and says there is
     no export; a home's profile file is used as the disk holds it, and said. If the
     copy's own boot wrote into a tree, that costs the remedy and never a wrong answer.
   - **The pass line says what was and was not checked** (`captureDiskSaid`,
     `:2000-2016`). Checked: the manifest is its own teardown step's, closed, of this
     sandbox; no file in the vouched trees is newer than the moment that step found the
     disk still; the 200 hashed files are what it saved. **Not checked, and said: a write
     between that moment and the capture that left no newer file, and the data stores,
     which recover by themselves.**

   **What is detected, and what is not** (the reviewer's words, kept). Detected: no
   manifest; a manifest cut short; a manifest that is not this capture's; one of 200 files
   that is older than the mark and differs; and, since `396f892`, anything newer than the
   mark in a vouched tree. Not detected: a change that leaves no newer file; anything
   outside the vouched trees; the stores. The daemon and a host's server are not stopped
   by the prepare, so a write after its mark is possible; it is now read as a crash image
   for its tree where v19 excused it as the copy's own.

   **A crash image, whole**: the workspace is taken from the exported branch and its
   snapshot ref when `git fsck` fails, rlocal's tree is reinstalled, stores recover by
   their own means or start fresh, and the tools say which of these happened. v17's
   first bullet promised the flush "for ... a teardown capture alike"; with the platform
   out of this project's hands that cannot be promised, only detected.

   **How it is known.** Read, and unit. **Seen live, the vouched case, twice**
   (`seal-freeze-live.json`; the client at `0e4b428` and at `e7f683e`, both with
   `396f892`'s check): a resume from a frozen base's teardown capture passed as vouched,
   "no file in 6 vouched trees is newer than the step's mark; the 200 hashed files are
   what was saved", so that copy's boot wrote into no vouched tree before the check.
   **Seen live, three platform facts that bound this path**: a sandbox that ends FAILED
   keeps no capture; a guest whose processes are all dead stays listed RUNNING; a
   teardown capture does not carry the mounted volume. **Not seen live: any crash-image
   case.** The first of the two resumes was of a capture whose prepare had a failed
   container step and a manifest written all the same; it read as vouched. That is not a
   pass of this rule: it is the defect `689b5fe` closes on the prepare's side (4.4), and
   the closed case is unit only.

*What allowed the failure.* An automatic template was saved on the hold ((v27) the container hold of that time, restart policies set to `no`; not the daemon's `/hold`), without a seal and
without a sync of the disk. v16's "a named save is taken under the seal; automatic
templates stay on the hold" recorded that as a fact with no rule behind it.

*What is built* `[code-19]` (`src/sandbox.ts`; `0791db4`, `ecc4e19`, `be1ea3a`, `8c7712a`,
`a528066`, `aa1d445`, `f194ed8`, `e00499d`; the daemon's `9cb5b40`, `c00cb7c`, `e6dcd73`,
`601af7e`, `797384c`). v18 listed five places where `97e137e` was short of the rule; each
is answered here, and the fifth only in part.

- **Before the take** (`wholeWriteShell`, `:1787`): (v24) for a take under a seal (a fork, a named save) this is done by the daemon inside `/seal`, and the after-check below is asked of the daemon as `/take-check`; the same shell, with no exec from the client (decision take-steps-in-the-daemon; `underSeal` in `src/sandbox.ts`; `takeCheck` in `src/workspace-server.ts`). The client's own exec is used when that daemon cannot be asked, and for the automatic save, which holds and does not seal. What the shell does: a mark is touched and the vouched trees
  and stores are waited on until nothing in them is newer than the mark, by content and by
  inode, so one large file being written is seen (v18's first two shortfalls); two minutes
  at most, and then nothing is saved. `sync`; the manifest written last
  (`/work/.rlocal/template-whole`; **(v23)** one file per take since one-manifest-per-take, `template-whole.<save|fork|capture>.<token>`, 5.5). It holds: the sandbox and the kind, each tree with its count,
  Docker's image ids, each store, the `checked-at-start` paths, the 200 files written last
  with their hashes, a closing hash); `sync` again.
- **After the take**: the same test against the mark on the source, and Docker's images
  against the manifest (the third shortfall: the image store is vouched by its ids). A
  save whose disk moved is deleted; an automatic one is taken again, four rounds at most; a
  named one is refused and says so. **Whatever the answer, the check then removes the
  manifest and its mark from the source** (`396f892`; point 6): a manifest vouches for the
  one take it was written for, and that take holds its own copy.
- **Its name** (`8c7712a`): every save is taken as `unchecked.<sandbox id8>.<time>` and is
  renamed to the name asked for only after the after-check has passed. An unchecked save
  is never listed and never started from; one left by a save that died is deleted at the
  next save of its sandbox, or after an hour. Why: the platform completes a save whose
  client was killed, and one appeared twenty minutes later under the name the agent had
  been told `[measured-D]` (door A, S7 run 1). A name that begins `unchecked.` cannot be
  asked for (`:2952`). How the checked save then takes its name without ever leaving a
  person with neither is point 5 (`nameChecked`, `396f892`).
- **A store** (the fourth shortfall): vouched only under the seal, with no workload
  container running; a save with data and no seal is refused (`0791db4`).
- **A save exits, and refuses before the seal what can be known before it** (`23087ae`,
  `f194ed8`, `e00499d`): the platform answers and the trees a seal does not quiet are
  still, waited for as long as the save itself would wait (two minutes), with nothing
  stopped meanwhile; a save refused after sealing says ((v27) in the code's words now: "held (frozen, or stopped) for that time and are running again", `src/sandbox.ts`) its services were stopped and
  started again. Before these the command did not exit after its error, and the tool's
  time limit turned a failed save into "still copying" (S7 run 1). The tools now say a
  save they stopped waiting for as what is known (`828c17c`).
- **At the start, a copy is asked its own question** (`be1ea3a`). A copy has booted before
  the first exec reaches it: Docker has rewritten its volume directory and a volume is
  mounted over a store. So nothing on a copy is judged by what is newer than the save: the
  stores are not read; a file the copy wrote since is its own; the manifest must be
  closed, and every hashed file the copy has not written since must be what was saved. An
  automatic template that fails is deleted, its sandbox destroyed, and the bring-up goes
  on from nothing; a named save that fails is refused, its sandbox destroyed, the save
  kept. (Found live: a start from a named save was refused by the stricter check, on
  exactly Docker's own rewriting; `docs/speed/sandbox.md`.)
- **The home's live-written state, on the copy** (`e6dcd73`, `601af7e`, `797384c`;
  `checkHome`, `src/hosts.ts:415`): first in the settle (5.2, step 0), before anything is
  served. T3's two databases by SQLite's own integrity check, opened with the write-ahead
  log beside them, bounded in time; one that fails is set aside as
  `<name>.damaged-<stamp>`, and the settle's line and `/state.carried` say the home's
  thread history did not come back. `.claude.json` must parse, else the newest backup that
  parses takes its place. A `.jsonl`'s cut last line is removed. A copy must carry the
  write-ahead log with the main file: a database whose pages are only in the log passes
  and reads back its rows.
- **The automatic save is taken under the daemon's hold** (`aa1d445`, the daemon's
  `9cb5b40`; `takeHold`, `src/workspace-server.ts:674`; asked at `src/sandbox.ts:3043`).
  `POST /hold` waits, bounded, for the build in hand, a queued generation and edits in
  flight; then no build and no apply starts until `/release` or the hold's own time, 60 s
  at most. (v27) **What a hold does in the dev loop** (read in `src/workspace-server.ts`, not run): the file is written at once, and a dev server that watches sees it through its mount by itself; the daemon's own part of the sync (the reload watch, a restart, an install, a pre-deploy) waits for the lift (`pump` returns while held), so the edit's reply says nothing of how it went live; the background production build does not start under a hold; a check is not stopped by a hold (`promote` does not look at it), and a set that is up stays up. v21's sentence, from when every edit was a build: Edits are answered at once throughout and their generations are one build at
  the lift; a `/run` is not refused, and one that waited says so (`waitedBehindHold`). A
  daemon with work in hand answers that it holds nothing and the save is put off; a daemon
  with no such route is saved without a hold, where the after-check and the retry remain
  the guard. The automatic save stops nothing: it is not a seal.
- **Teardown captures** (the fifth shortfall, and point 6): the teardown prepare's last
  step writes the capture's manifest, with what is left of its time (`c00cb7c`;
  `src/teardown.ts:148-180`, read line by line for v20 `[code-20]`). A prepare cut
  anywhere, or one whose container step or sync failed (`689b5fe`), leaves no manifest,
  and its resume reads a crash image and says so. A resume's check is point 6's
  (`captureCheckShell`). **Detection only, as decided: this stays.** There is no
  after-check, because the machine is gone.

*What was seen live* `[measured-C]` (`docs/speed/sandbox.md`, runs 23 to 29; the times are
one sample each and, by the pace rule, none of run 29's is set against an earlier run).

- **The named save and the start, on the reviewed rule**: run 24 and run 29 (rule 1 of the
  three above has the numbers), and the inside door's S7 run 4.
- **The automatic save kept under the hold, with no retry** (run 29): the hold was refused
  three times while the daemon built and the save put off each time; given on the fourth
  ask; the first copy taken under it was kept, after-check ok. Held 20.6 s. (v24) A hold is not a seal (decision holds-and-seals-apart): it keeps builds and applies from starting, the base runs, and this save's whole guarantee is its own after-check against its own manifest. A hold's renewal is accepted while a seal is in force. A take whose seal lapsed is never vouched (`sealEnded`, `src/sandbox.ts`). Ten edits with
  nothing held: median 379 ms; ten under the hold: median 337 ms ((v27) measured before dev mode; not run again). That carries **"not
  slower in ten edits, once"** and no more [b7]; v19 wrote "edits are unmoved under it",
  which ten edits each way in one run do not show. Before the hold, run 25's automatic save was deleted because a build moved
  the image ids, and run 26's pass rested on the retry.
- **The rename** (run 29): both saves were taken under an `unchecked.` name and renamed
  after their check, in 953 and 962 ms.
- **The copy's own check and its lock** (run 29): the start from the template read the lock
  as `preparing` before `/ready`, the disk check took 2.2 s, the pre-deploy ran again by
  Docker's record in the copy, and the written tree was whole (1,501 files, none empty).
- **A template with no manifest** (run 24): deleted at its start, and the bring-up went
  from nothing.
- **The home's checks on a copy** `[measured-L]` (`docs/speed/loop.md`, section 15, the
  first of nine forks): a damaged database set aside and said, `.claude.json` replaced
  from its backup, a cut `.jsonl` line removed, a database whose table was only in its
  write-ahead log whole after the check; the image has Node with `node:sqlite` and the
  `sqlite3` program.

*What a save costs the workload*, by the same record: under the stop seal a named save with
data has every service down for the seal (42.9 s in run 23, 158.8 s in run 24, 61.8 s in
run 29); the automatic save stops nothing. Under the freeze, the default since `dc8f273`,
the services are paused for the seal and not restarted: in the one named save measured
the base was sealed 25.1 s and its containers' uptimes ran on (4.4, run 1; one sample).

*Not seen live*: the refusal of a save with data and no seal; an unvouched fork destroyed;
a named save refused at its start; an unchecked save that failed its check and was
deleted under its unchecked name, on a named save; an unchecked save left by a dead save
and removed; `nameChecked` on any path, and each of its failure paths; a teardown capture
read as a crash image, whole or by tree; the chain's second after-check; the hold's own
time running out under a capture. Each of these is this side's own logic and is unit
tested by its commit's account; the capture read as a crash image is about what a real
capture's disk holds and needs its live leg (the round-18 reviewer's table; W12).

*Found with the save from inside* `[measured-D]` (door A, S7 runs 2 and 4), **and where
each stands** [b4]. v19 listed the first two as open "in no commit read". Both were
built in `5243c5d`, an ancestor of v19's own commit, which v19 had not read.

- **The save's own turn was carried as an orphan.** A home resumed from a save the agent
  took from inside led every status with "NOTHING IS CARRYING OUT A TURN" for the turn
  that called the save, which finished long ago on the source. **Built** (`5243c5d`;
  `src/hosts.ts:665-670` `[code-20]`; unit, nothing live run by the owner's own record,
  `docs/speed/loop.md` section 15): a save records the turns in flight when it is taken
  (at a seal and at `/saved`); a copy's settle says once that they ended on the source,
  and `/state.orphanedTurns` does not list them. A turn the save did not record, and a
  later turn of a recorded thread, is still listed.
- **The agent's tool server counted as a command.** **Built** (the same commit;
  `toolServers`, `src/hosts.ts:699`; unit): a host agent's registered stdio tool servers
  are equipment whenever they were started, known by their registered command line. Not
  covered, by the code's own comment: an agent that runs its own tool server's exact
  command as a tool call. It bears on 4.6: what is counted as work in hand in a home.
- **Which save is this checkout's own.** Door B's S7 resumed from another checkout's
  save, because the list was the environment's, newest first (`0816b22`, 53 of 54). The
  tools put this checkout's own saves first, say the others are another checkout's or
  machine's, and lead a status with the checkout's own save when its sandbox is gone
  (`4655cb4`, `9551b09`, both ancestors of v19; `7cb4234`; `ownedView`,
  `mcp/remote.ts:951`). **A save taken of this checkout's sandbox by another caller is
  its own too** (`699a780`; `ownedByLineage`, `mcp/remote.ts:1028` `[code-20]`): by the
  platform's source field when it is filled, and until then by the record the save left
  on the sandbox's own disk, read while a sandbox of this checkout is alive. **Seen
  live** `[measured-T]` (`docs/speed/mcp.md`, 8.12, run 6 at `7cb4234`, 115 of 118; two
  checkouts, a sandbox and a save each, one environment): each status led with its own
  save, listed its own first and the other's as "saved from another checkout or
  machine", and a status by name of the other's sandbox said it was made elsewhere. The
  three failures were two of the harness's anchor and one late listing, since fixed,
  unit only. Not seen live: the by-another-caller case of `699a780`. A second machine of
  the same person still has no record of its own.
- **The platform's field for a named save's source**: a change to Backboard is prepared
  and not applied `[reported]` (the coordinator's word; the writer read no diff). The
  tools read the field where the platform fills it (`mcp/remote.ts:951-955`); whether
  raildev fills it today was not read.
- **A listing has bounds of its own** (`446084f`, `e521b30`, `4dbb3ed`; unit, and timed
  by the owner without reaching a sandbox): a sandbox whose id is held is located by id;
  inside a listing's 8 s, 3 s to read where a sandbox keeps its workspace and 4 s for
  its daemon's answer; one that does not answer in its time is a row that says so by
  name; a listing that ran out of time behind the server's own token says that.

Beside it, in the tools: `railway_open` judges its own server by starting it and getting
`initialize` and `tools/list` answered (`bc5cae6`), not by finding its directory, which is
how a home started from the poisoned template was told its dependencies were present.
Seen live `[measured-T]`: "19 tools, 1.4 s for the asking", with a fresh install (the
tools' run 3). The reinstall and the stale registration were not exercised live. The
poisoned template was deleted by name (`d358286`).

**The automatic template is on again** (decided: `docs/decisions.md`, auto-template-on),
for trees at `f194ed8` or later. v18 said door B's stories start with it off until the fix
is proven live (`9a26242`); the proof the decision names is runs 24 to 26: the manifest-less
template deleted and the start from nothing (24); a copy whose disk moved deleted (25, 26);
a kept template started in 85.8 s with a 1,501-file tree equal on both sides and no empty
file (26). The decision left one thing resting on chance, whether a template is KEPT while
an agent edits, until the daemon's hold was live; run 29 is that (above), once. Door B's
stories have it on by default since `db52bfc`; the tools' own live runs still ran with it
off.

**Automatic templates** (decided: `docs/decisions.md`, template-per-slice, fallback-default).
Ordinary source is not in an automatic template's name; the name hashes the slug, the slice,
the volume list, each service's build recipe and its top-level dependency files. A start
from one took 216.6 s against 426.5 s from nothing (run 14 `[measured-C]`; (v27) history: 0.11 has 67.5 to 80.5 s from an automatic template).

- **One is kept per slice, not one per project** (three slices and fourteen days at most).
  Before this, saving one deleted every other of the project, so two people on different
  slices evicted each other; a teammate's bring-up took 667 s from nothing for that reason
  `[reported]` (the stories' run, as the decision records it).
- **The same-slice fallback is on by default since `30eb591`**, with
  `RLOCAL_NEAREST_TEMPLATE=off` as the way out (`nearestWanted`, `src/sandbox.ts:1649`
  `[code-18]`): with no template of the exact name, the latest of the same slice is started
  and the daemon rebuilds only what differs. The decision's condition was a live test on
  the api and web slice, and it is met `[measured-C]` (`docs/speed/sandbox.md`, runs 19 to
  22; run 19's report is `test/reports/workspace-template.json` at `5ff702d`, 14 of 14):
  on the api slice 160.5 s against 418.5 s from nothing (run 19), on api and web 168.3 s
  against 723.4 s (run 22), with the service whose inputs were the template's not rebuilt.
  None is a time on a quiet host. (v17 wrote this at `b4772d6`, where the switch was still
  `=1` and the condition unmet.) Run 20 failed before reaching the check, on the carried
  container of 5.2, and run 21 failed its first check `[reported]`.
- **The any-slice tier is not built** and waits for the same proof with a service added and
  removed.
- **Data never comes from a template.** Volumes are forked from the environment as now, and
  a start from an automatic template empties the stores its disk carries
  (`templateDataShell`). Checked live in runs 19 and 22 `[measured-C]`: every Docker volume the disk carried was removed and made again, and the database was a fork of the environment as it then was.

**Resume**, three cases, tried in order; the result says which applied.

| Case | What the user gets | From where |
|---|---|---|
| 1. Still running | The same workspace, data, services, and through door A the same threads. | Any machine with access to the environment. |
| 2. Gone; a save or teardown capture exists | A new sandbox from that disk: code, uncommitted work, build cache, same branch, and through door A the host's state as it was on the disk. **Data is a fresh fork of the environment now**, unless saved with data; once-claims are cleared. If the capture's prepare did not finish, the result says which steps were skipped. (v24) The checkout's record of what was running is used only if it is of this sandbox; a record of another sandbox is ignored and the disk's manifest decides, and with no slice named the disk's last applied state comes back (decision resume-record-is-of-this-sandbox; 5.5). (v25) The services start in dev mode (0.3). How the time splits between the platform's boot and our start is **unknown** (0.8, S7). | Any machine with access to the environment; found by name or id without a boot. |
| 3. Only exported refs exist | A new sandbox seeded from the export target; the work-in-progress tree is restored as uncommitted changes with `git restore --source=<wip> --worktree -- .`, which reproduced modified, deleted and untracked files `[ran]`. Everything is rebuilt; data is a fresh fork. Ignored files and a door-A thread history are not restored. | A machine that holds the refs. |

### 5.4 Teardown and capture

Before any destroy that Backboard performs without `discard`, it runs the prepare (bounded, its
outcome recorded, never decisive), captures the disk, keeps the capture 7 days (9.1). A client that
has verified its export complete, with no file changed after the final snapshot, destroys with
`discard`: no capture is taken, because none is needed. So keep-one of twelve forks takes no
captures and evicts none.

### 5.5 (v23) The decisions made after v21, against 4.4 and 5

Round 21 said decisions 73 to 82 and 84 of `docs/decisions.md` were not laid against 4.4
and 5. Here each is. "Built" means the writer found it in the code at the name given; none
was run for this revision. Where a row says a sentence above is corrected, the sentence
is in 4.4, 5.1, 5.2 or 5.3 as named, and this row is the later word.

| Decision | What it says | What it corrects above | Built where |
|---|---|---|---|
| one-manifest-per-take | Each take of a disk (a save, a fork, a teardown capture) writes its own manifest file, named by kind and the asker's token. An after-check reads and removes only its own. Another take's manifest found in a copy is ignored and removed; it vouches for nothing. | 5.3 point 6 and 4.4 speak of "the manifest" as one file, `template-whole`. It is one file per take. Takes may overlap. | built: `src/sandbox.ts` (the comment "The manifest of ONE take"), `src/teardown.ts` (the capture's), `src/workspace-server.ts` (`Take`, and "who holds the seal") |
| holds-and-seals-apart | Only seal holders are counted. The base stays sealed from the first seal taken to the last released. The automatic save's hold is not a seal: the base runs, and that save rests on its own after-check alone. A take whose seal ran out (`lapsed`) is never vouched; its copies are destroyed. | 4.3's lock and 5.3's automatic save: a hold never sealed anything. 5.1: a fork whose seal lapsed is destroyed like any unvouched copy. | built: `src/sandbox.ts`, `sealEnded` and `nameAfterSeal`; `src/workspace-server.ts`, routes `/hold`, `/release`, `/seal`, `/unseal` |
| headline-is-ours | The headline of a fork run is our seconds on the critical path. The platform's and the workload's are shown beside it, never inside it. | Every fork time in 5.1 is a whole time. None is split. Run 30-A pass 3, by the decision: ours 31.3 s, platform 38.6 s, workload 21.2 s of 91.1 s. The old model's 69.8 s kept no marks and is no longer the bar. | a rule for reports, not code |
| take-steps-in-the-daemon | The manifest of a sealing take is written by the daemon inside `/seal`. The source's after-check is a daemon request. No `sandbox exec` process on a fork's or a named save's critical path. | 5.1 steps 2 and 4, and 5.3's save: v21 has the client do these by exec. | built: `src/workspace-server.ts`, routes `/seal` and `/take-check`; `src/sandbox.ts`, `underSeal` |
| ready-after-thaw-is-own-probe | After a thaw, ready means every workload container's own health command has passed once since the thaw, run by the daemon. It does not wait for Docker's health word, and `/state` says so while Docker's word is behind. | 4.4's unseal after a freeze, and 6.5's "healthy by Docker's own word": a container whose own probe passed since the thaw counts as healthy. | built: `src/workspace-server.ts` (`ownProbePassedAt`); `src/docker.ts` |
| guard-state-reads-the-table | `/state.guard` reads the kernel's table when asked. The daemon's last own install is kept beside it as history. | 5.2's guard step and section 10's guard row: `/state.guard` is a reading now, not the daemon's memory. | built: `src/workspace-server.ts`, `guardState`; `src/isolation.ts` |
| not-ready-until-the-callers-up-ends | When ready ends with the start left to the caller's own `up` (a fork, a start from a save), the daemon is `down` with the reason "waiting for the caller's up". That holds `/wait`, `/run` and the router. The caller's `up` clears it; if the caller died, the daemon clears it itself when every service runs and its own probe passed, and after one linger starts the services. | 5.2's last step: a copy read "open" while one container of twelve was up. Ready now means ready. | built: `src/workspace-server.ts`, `awaitingUp` and `callersUp`; `src/cli.ts` |
| resume-record-is-of-this-sandbox | At a resume, the teardown step's record decides only when it names this sandbox. A record of another sandbox, or none, is ignored and the manifest decides. A resume with no slice named brings back what the disk says was last applied. | 5.3's resume cases and point 6: a stale record no longer refuses a resume. | built: `src/sandbox.ts` (the comment naming the decision, in the resume path). Unit only, by the decision. |
| exec-start-is-the-platforms | The seconds between the client's stream opening and the relay's process beginning in the guest are the platform's. They get their own row and are not counted in ours. Measured: 3.4 and 3.5 s. | Any fork or save time in 5.1 and 5.3 that includes opening a stream. | a rule for reports, not code |
| fork-job-borrows-the-servers-stream | When an MCP server already holds a connection to the base, the fork job sends its daemon requests over it, lent through a unix socket. If the socket is gone the job opens its own stream. A seal taken over a lent stream is held by the job's token. | 5.1 assumes the fork's client opens its own stream. Through the tools it borrows one. The terminal's `rlocal sandbox fork` is unchanged. | built: `src/connection.ts`, `lendConnection` and `lentPathFor`; `mcp/remote.ts` |
| a-copy-vouches-stores-and-trees-not-docker | A fork, a save or a capture vouches for the stores and the named trees. It does not vouch for Docker's own state: containers are removed and made again in the copy. A copy whose filesystem the kernel calls damaged is refused in those words, never recovered. | Every "whole" in 5.2 and 5.3: Docker's directory is not among what is checked. And 4.4's conditions: the "fsck" there is `git fsck` of the repository; no filesystem check was ever run. A root copy is not one point in time; the fix is the platform's and is a proposal to it. | built in part: the `damaged` step, `src/sandbox.ts` and `src/workspace-server.ts`. The teardown's second listing and the engine stop behind its switch: read in the decision, not traced. |

**Not checked by this table**: decisions before line 73 were laid against these sections by
the rounds that passed them. The dev-loop decisions (lines 89 to 94) are section 0. (v27) So are the later ones that changed 4.4 and 5: checks-run-beside-the-dev-servers (0.3) and smallest-sandbox-is-two-vcpu (0.5). "Line" here is the line of `docs/decisions.md` as it stood at v23; the names are what to search for.

## 6. The doors

### 6.1 Opening door A, without hand work

`railway_open <sandbox>`, on a sandbox started either way, does ((v27) v21 also named `rlocal sandbox open` here; no such command is built):

1. **Prepares the sandbox for the host**, idempotently. Proposal: rlocal writes, at creation, the
   `/root/.profile` guard line the spike found the stock image needs
   (`[ -n "${BASH_VERSION:-}" ] || return 0` `[measured-S]`), so a fork, save or capture carries
   it. `T3CODE_SERVER_BROWSER_SANDBOX=0` is set
   for the server because the sandbox runs as root (T3's documented switch; run in gate 4, with
   `IS_SANDBOX=1` beside it, which a turn as root also needs: 6.7, item 6 `[measured-D]`).
2. **Starts or reuses the host's server in the sandbox**, working directory `/work/<project>`, by
   T3's own launch script (the script alone: cold 43 s, warm 9 to 14 s `[measured-S]`; the whole
   open is longer, below). **As built this step is not `railway_open`'s** [t6]: the tool
   prepares the sandbox and leaves the server to T3's own launcher (the header of
   `mcp/open.ts`) `[code-13]`; in the gates the harness's door started it
   (`test/door-a/door.ts`). **Decided: `railway_open` does not start the host's server; the
   product's launcher is the host's own.** That is why the settle is in the ready procedure
   and not here: nothing that must happen before a host's server starts can rest on a step
   that no tool of ours performs (5.2). By the same argument it cannot rest on `/ready`
   alone either, which only a client of ours sends: 5.2 binds it to the daemon's start, to
   the first step of ready, and to the login profile this prepare writes. One more thing the
   launcher's route lacks, read in the same bundle `[reported]`: it sets no `IS_SANDBOX`, so
   a turn as root in full-access mode started that way would be refused as in 6.7, item 6,
   unless the variable reaches the server some other way. Since `f1ab050` the prepare writes
   it into the login files for that reason `[code-15]`; not run through the launcher. **`railway_open`
   removes nothing of a host's state** (decided, copy-settle-2; at `95707af` it still
   removes a carried `environment-id` by a mark of its own, which goes) `[code-14]`. (v27) Built since: `mcp/open.ts` says in its own words that `railway_open` removes nothing of a host's state and writes no mark of its own (read).
3. **Holds the door open**: one process on the user's machine holds the port forward and is the
   attached client (export, relay, ship). When it exits the door's UI disconnects; the sandbox,
   its work, and an agent turn in flight are untouched (4.6). This process is a **stand-in for**
   three things the platform does not do today: a sandbox reaching Backboard and its own forks by
   itself (the relay), a sandbox pushing work to the user's repository by itself (export), and an
   address at which the host's window reaches the host's server in the sandbox (the forward).
   Section 16 gives each its production home. The forward is designed and not built: no code in
   `src/` or `mcp/` holds one (the header of `mcp/open.ts` says so `[code-6]`). **This is a
   gap in the product, not a part of the design** (16.7). **The local port** (decided:
   door-port-copy): a copy that has a new host identity never opens on a local port an
   earlier identity used, because T3 silently adds nothing when a new link reuses a dead
   entry's port (seen live through door A `[reported]`, the decision's record). The record
   of port to identity is `~/.cache/railway-local/doors.json` (`965dd0b`); whatever holds a
   forward asks it, and today that is door A's harness.
4. **Adds the environment to the host.** T3 has no command for adding an SSH environment
   `[measured-S]`. The route that needs no typing: create a pairing in the sandbox and open the
   `t3code://pair` link for the forwarded server, so the desktop app adds it with at most one
   click. **Run once: it completes** [t6] (gate 1, `test/door-a/runs/gate/gate-1.json`, 7 of 7)
   `[measured-D]`: given the link, the app asked one question ("Add the backend at
   http://127.0.0.1:<port>?"), and after one click on Confirm the sandbox's project was in its
   sidebar 31 s later; nothing of the owner's keychain or `~/.t3/userdata` was written. The
   app was a second, isolated instance the harness started with the link as its argument; a
   link opened by the system on a clean machine is not shown. Rule: if it does not complete, `railway_open` prints
   the exact host, port and user for T3's "add SSH environment" dialog (`ssh.<host>`, the port,
   `sbx:<environmentId>:<sandboxId>` `[measured-S]`), and that one dialog is the hand work; how
   the UI takes a user name with colons is `[unverified]`.
5. **Configures the agent's tools in that home**: the `railway-dev` MCP server and the skill are
   present in the sandbox and registered with the host's agent there, pointed at the local daemon.
   The registration says only "inside": home is read at run time from the sandbox's own
   record or the platform's identity (5.2; decided; (v27) built and committed since, read in
   `mcp/inside.ts`).
   How T3's remote server picks up an MCP server configuration is `[unverified]`; rule: it is
   registered the way the provider CLI in the sandbox reads it (for Claude Code, its own
   configuration under the home directory), which the spike showed T3 drives.

The user signs the agent in on first use, where it runs, as on any machine; a sign-in is on the
sandbox's disk and so is there after a resume.

**What the user sees during the first open.** `railway_open` reports each stage as it happens, in
the thread or terminal that asked: "preparing the sandbox", "installing the host's server
(185 MB)", "starting it", "forwarding", "pairing", "open: `<name>`". **The first open on a disk
took 99 s by the door's own clock** [t6] (gate 1 and `door-base.first-open.json`: prepare
41.5 s; the host's stage 36.7 s, of which the cold install of 185 MB was 17.6 s and the server's
start 12.8 s; adding the project 9.7 s; the forward 2.5 s; the pairing 6.1 s), and the app was
connected 31 s after the one click `[measured-D]`. Opening again with the server still running
took 36.9 s (6.7, item 9), and a warm open on a fork 114 s (6.7, item 3). One run of each, on
a medium sandbox, "under load" by the harness's word. Through v12 this paragraph gave the
spike's 43 s and 9 to 14 s as the open's time; those were T3's launch script alone
`[measured-S]`. A save is a copy of the disk, so a sandbox resumed from a save or a capture opens warm; rlocal's
automatic template is saved after the first open when door A has been used in the project ((v27) designed; no code that ties a save to a first open was found by search: **not built**), so new
sandboxes open warm too.

**Arriving with context.** `railway_open` writes a hand-over note the door-A agent is shown by its
first `railway_status`: what the user asked for, what has been done (commits and uncommitted
changes since the base), what is running, and the last check. It lives at
`/work/.rlocal/handover.md`, outside the repository.

**Dead environments in the host's list.** A destroyed sandbox leaves an entry in T3's list, and T3
has no command to remove one `[measured-S]`. `railway_status` on the user's machine ((v27) designed; no code that lists them was found by search: **not built**) lists the
environments rlocal added and marks the dead ones, with the one action that removes each in the
host's UI. **A sandbox resumed from a capture or a save is a new environment to the host**
(decided, copy-identity; 5.2): the settle removes the `environment-id` the disk carried, so
the old entry is one more dead one and the list says which. v15 and earlier hoped the resume
would reuse the entry; that is the proposal 5.2 leaves open, and it is not the design.

For a host that is a terminal program (Claude Code), door A is `railway_open --terminal` ((v27) designed, **not built**: no `terminal` option is in `mcp/open.ts` or `mcp/server.ts`): an SSH
session in `/work/<project>` running the agent, with the same tools configured; the session it
holds is the attached client's work in hand.

### 6.2 What the agent has in each home

The tool names in this table are the prototype's (a stand-in: 9.4, and section 8's opening) [s10].

| | Home on the user's machine (door B) | Home in the base sandbox (door A) |
|---|---|---|
| Its home workspace | the base sandbox, through the workspace tools | the base sandbox, with its own file tools and shell |
| `railway_status`, `check`, `logs`, `run` on home | one round trip to the daemon | the daemon's socket, in the same machine |
| A fork, or any other sandbox | the workspace tools, naming it | the workspace tools, naming it |
| `railway_fork`, `sweep`, `save`, `down`, `up` | the client on the user's machine | relayed to the client on the user's machine (6.3) |

### 6.3 The tools from inside a sandbox

An agent whose home is the base sandbox is outside every fork. It reaches them with the same six
tools. Every request from inside that concerns Backboard or another sandbox is **relayed through
the attached client** on the user's machine, over the stream that client already holds to this
sandbox's daemon. The relay is a **stand-in for** the sandbox's MCP server dialling Railway's
hosted MCP server itself, which is how a cloud agent's machine reaches the platform today
(section 16.1). It is still the one route built.

```
agent in base sandbox -> MCP server (in the VM) -> local daemon -> held stream -> attached client
                                                                   (user's machine) -> Backboard
                                                                                    -> fork's daemon
```

**Why the relay is the one route built**, on what is known, not on a race that cannot be run
fairly: it needs no second Railway login inside the sandbox (seamless, item 8); it works on
raildev, where the gateway's address resolves to the developer's own machine and a VM cannot reach
it `[measured-S]`, so a direct route would fail there by topology whatever production would show;
and export and ship need the client anyway (in the prototype: section 16 says what they would need
in production). A direct route (sandbox to gateway to fork) is not built. Cost of the relay: two messages per tool call on a fork, about twice the user's round trip,
with independent calls pipelined (unmeasured).

**With no client attached, in one place:**

| Still works | Waits for a client |
|---|---|
| The agent's home: its files, its dev servers and builds, the barrier, the router, `railway_status`, `check`, `logs`, `run` on home | Tools on a fork; `railway_fork`, `sweep`, `save`, `down`, `ship` |
| Snapshots on the disk | Export to the user's repository |
| The sandbox's life while there is work in hand (4.6) | |

A tool that waits says: "no client is attached on your machine; this needs it. Your work here is
safe on this sandbox's disk and is not yet in your repository."

This was to be run before it was built ((v27) and it was, once, as the next sentences say): the daemon sending a request up the held stream and getting a
reply; the MCP server starting inside the sandbox image; the host's agent seeing it. **All three
were run once, in gate 3** (6.7, item 2) `[measured-D]`: an agent inside the base called
`railway_fork` with no tool named in its prompt, the attached client made the fork, and it was
ready 210 s after the call.

### 6.4 Moving between doors on one sandbox

- **Started through B, opened through A.** The user asks `railway_open`. Within the open time (99 s
  the first time on that disk and 36.9 s with the server already running, one run of each, 6.1
  `[measured-D]`) the sandbox appears in the host as an
  environment whose folder is the same repository at the same commit with the same uncommitted
  changes the door-B thread made. Nothing is copied or converted. The door-B thread keeps working.
- **Both at once.** Every change from either is a generation. A door-B `edit` of a file the door-A
  agent changed since the caller last read it carries a stale hash and is refused with the current
  one, so the tools never overwrite a native write unknowingly. **That "never" holds for an edit
  that carries the hash its caller read, and by decision every edit of an existing file must**
  (edit-hash-required, corrected by edit-hash-from-the-caller; 7.2). **The daemon
  enforces it since `9950aa0` and the stand-in passes the caller's hash since `2850922`; the
  hosted tools require it since the branch moved to `97c39b5619`; none of the three has a
  live proof recorded** (7.2). (v27) 7.2 records two since: the prototype's server from inside a sandbox, and the hosted tools once with their own sentence. v12 said here that it held through the
  prototype's server, which attaches a hash itself: that was wrong. A hash the server attaches
  is the server's newest, not what the model saw, so it protects against another writer only
  as far as the server has kept up, and not at all against the model's own repeat (7.2).
  An edit with no hash is refused in both homes and by the daemon. The reverse is the
  host's own behaviour. Checks and runs from either side pass the same barrier and name the same generation.
- **Back to B.** The user closes the environment or the door's process. The sandbox, the code and
  the data stay; the door-B thread reads the door-A agent's changes on its next read.
- **What does not move: the conversation.** A thread lives with its host's server: a door-B thread
  on the user's machine, a door-A thread in the sandbox. What the next thread finds is the work
  (the repository's commits and uncommitted changes, the data, the check results), not the
  transcript. `railway_status` in either home gives the newcomer the state in one call: branch,
  commit, what changed since the base, what is running, last check.
- **Forks.** A fork's disk is a copy of its source's, so it carries the host's state too. During
  an n-way story forks are reached through the tools (rule 10). Making a kept fork the agent's
  home is 6.6.

### 6.5 Ship: one operation, the same from either home

**(v22) What `verified` names.** (v25) A check starts the production set of the current
generation beside the dev servers, then runs its rows there (0.3); v22 said it put every
service on the production image. The record it writes names the generation, the
commit, the tree, and the production image each service ran (`VerifiedRecord.images`,
`src/workspace-server.ts`). An edit that is live in a dev server is not verified, and the
tools say so in the edit's own result. A ship builds nothing: it pushes the commit that
record names. So what ships ran as production images under a check (0.3). (v25) The
record also names the set's containers and the stores it shared (`VerifiedRecord.production`).

`railway_ship` runs on the attached client, on the user's machine, with the user's own git and the
user's own login to their hosting site. From door B it is called directly; from door A it is
relayed (6.3). The agent calls it when the user says "ship it". Running it there is a **stand-in
for** a push from the sandbox and a pull request opened through the hosting site's API, neither of
which needs the user's machine (section 16, "Ship").

**The same in every home**: the tools push only the verified commit to a branch (item 2; on item
4's pinned push the commit that reaches the target can be a merge commit whose tree is the
verified tree; and what an agent with a shell can push by itself where its repository has a
remote is 16.4 (c), on which this rule then depends); nothing merges on an unverified tree (item
4); **the confirmation to merge is the person's approval of the `railway_ship` tool call in
their own agent host, through either door** (decided: ship-confirmation-one-rule; built,
`a79506d`; unit only; a relayed merge seen live once, door A's third ship run, `a6113d1`), and
where the host asks for no approval of tool calls, that setting is the person's standing answer
and the result is to name it ((v27) that sentence is **not built**, as this section says further down; `shipConfirmation` in `mcp/server.ts` adds nothing for a door-B call); the statement of item 5. **Different in a home with no process
on the user's machine** (16.2, "Ship"; none of it is built): whose identity pushes and opens the
pull request (here the user's own git and `gh`; there a credential Backboard issues, Railway's
GitHub app or the owner's own token, and who then authors the pull request is `[unknown]`); where
the question before a merge is put (here by a process on the user's machine; there by the host's
window, if it can show one); where the merge is predicted (here in the user's repository; there in
the sandbox's, after a fetch of the target); and which remotes can be shipped to (here any the
user's git can push to; there only those the platform holds a credential for). Items 3 and 4 below
describe the prototype.

1. It takes the verified commit of the named sandbox (the commit, tree and base that the last
   green `railway_check` recorded) and makes sure it is exported.

   **Whose record "verified" is: the sandbox's daemon's, and nobody else's** (`7f95542`,
   `884e9f9`, `d42da5d`, the daemon's `4a68b34` and `2f2f619`; `[code-20]`; unit).
   - **Every check of a sandbox is run by that sandbox's daemon**, from the laptop or from
     inside: one `/run` with `check: true`, (v27) `look: "containers"` (0.13), and no command (`daemonCheck`,
     `mcp/server.ts:2403`). The daemon records only a check it ran itself (below). Its answer carries each check's row
     (`4a68b34`), from which the laptop builds its per-probe view.
   - **The daemon's record is the one authority.** Ship and the hand-over note read it.
     The file on the user's machine (`verified-<id8>.json`) is a copy, read only when the
     sandbox cannot be asked, and the answer then says that is what it is (`fromFileSaid`,
     `mcp/changes.ts:94`; `verifiedFrom` in the result). v19's 16.3 had ship take "the
     newer of it and the daemon's"; that is removed.
   - **There is no route by which anything tells the daemon what passed.** `7f95542`
     posted a laptop-run check to a `/verified` route; `884e9f9` removed the call, and the
     daemon never had the route. Why: a record must not be a claim the daemon did not see.
     A caller that could write "verified" could write it for a tree no probe ever ran on,
     and ship would push it.
   - **Verified is the last check's answer, not the last pass** (decided:
     verified-is-the-last-check, on c1 of round 19; **built**, the daemon's `a57422b`, the
     tools' `442f324`; `[code-21]`; unit; **not seen live, any part**). (v27) Two parts have been seen live since: an answer from the record (0.3: 0.55 to 1.15 s), and a check asked from the tools' machine and run by the daemon (0.13). The rest of the list below is still not seen. v20's record was
     written only by a pass and removed by nothing, and the reviewer showed three holes by
     the code: a pass survived a later failed check of the same tree; a repeated check was
     answered from the record after a command or a crash; and every copy carried its
     source's record with no name on it. By code a ship could have merged on each. The
     rule, three sentences:
     1. **A real check that fails withdraws the record.** Every real run writes the record
        anew (`recordCheck`, `src/workspace-server.ts:2207-2213`; called at `:2389-2393`): a
        pass as what was verified, a failure as a failure. `/state` and `/git` then carry
        `lastCheckFailed { at, generation, head, tree, failures }` and no `verified`
        (`verifiedState`, `:2117-2123`). Ship refuses in words: "The last check of
        <sandbox> FAILED at <time> ... not shippable until one passes. An earlier pass
        does not count" (`lastCheckSaid`, `mcp/changes.ts`). Status, plan and the hand-over
        note say the same sentence.
     2. **The record answers a repeated check only while nothing a probe could see has
        happened since it was written** (`checkFromRecord`, `:2149-2167`): the same
        generation, applied; the same commit and tree; no `/run` command that started,
        ended or is running since (`commandSince`, `:2170-2186`); no workload container
        that died, started or restarted since (the supervisor's events, else Docker's own
        start and finish times, `workloadChangedSince`, `src/docker.ts:549`). Otherwise,
        and with `again: true` (sent only for `fresh=true`), every probe runs. The result
        says which: "NOT RUN AGAIN ... verified at <time> at generation N", against
        "Every probe was RUN NOW" (`mcp/workspace.ts`; structured `check.ran`). After an
        apply or a seal the record keeps what was verified and drops the check's own
        answer, so the next check is a real run. (v27) After a seal that is so for a second reason too: the seal took the production set down (0.3).
     3. **The record names its sandbox** (`ownRecord`, `:2126-2128`). Under another
        sandbox's daemon, which is any copy of the disk, it is said as
        `verifiedInSource { sandbox, at, generation, head, tree }`; `verified` is absent;
        it answers no check there; and ship refuses: "... is a copy, and its record is
        its source's: verified in sandbox <source> at <time> ..., not here ... run
        railway_check in this sandbox first". **Decided for every kind of copy alike, a
        fork included: a copy checks for itself first.**
   - **The daemon's own choices beyond the decision's words** (`a57422b`; its commit
     message and `docs/speed/loop.md`, section 15, last part). Each errs toward a real
     run or toward no record:
     - a command that **started** or **is running** counts, not only one that ended (the
       decision says "ended");
     - **a pass that cannot stand is recorded as a failure**: the check passed, but the
       build had failed or the tree changed while it ran;
     - if Docker cannot be asked, or the record's own time cannot be read, the check
       runs;
     - with no commit to name, the record is removed;
     - a record that names no sandbox (one written before this commit) is read as a
       source's, on its own sandbox too: one more real check, never a wrong answer;
     - on a copy, a source's *failed* record is said as nothing at all;
     - the two questions to Docker cost two `docker` calls an answer; not timed.
   - **The laptop's copy follows the last check** (`442f324`): it is removed when the
     daemon answers that it has no verified record. **(v22)** Round 20 (e1) found that this
     is not enough: a pass withdrawn by a check asked from inside can live on in the laptop's
     copy when the sandbox cannot be asked. Decided and built since (file-copy-never-merges;
     `mcp/server.ts`, `fileCopyShip`): a ship that had to read this
     machine's copy pushes the branch and names the pull request, and does not merge, even
     when `merge=true` was asked. The result says why.
   - **(v22) The record's limits, named** (record-limits-named, on round 20's e2 and e3;
     built: `src/workspace-server.ts`, `hostLastAlive` and `checkFromRecord`). The record
     also stops answering a repeat once an agent host has exited since it was written, and
     when a workload container that existed then is gone. A failure that cannot be written
     removes the record, and `/state` says so. One limit stays and is said: a request
     through the sandbox's address that writes data is not seen by the daemon.
   - **And only with every service healthy now, and never in a sandbox with an agent
     host in it** (decided: record-repeat-needs-health-and-no-host, on v21's own reading
     of `a57422b`; **built**, `d6f573c`; `checkFromRecord`, `src/workspace-server.ts:2157`,
     the two tests at `:2168-2172`; `workloadChangedSince`, `src/docker.ts:551`; unit, the
     whole suite 665 of 665 in a clean worktree by its owner's word `[reported]`; not seen
     live). The record answers a repeat only if every workload container is well by
     Docker's own word, asked each time: one that is restarting, dead or paused, one that
     has a health check and is not `healthy`, or one that ended other than with 0, makes
     the check a real run. And only if no agent host is registered and alive in the
     sandbox (`host`, `:1880`): an agent working there runs commands in its own shell
     that `/run` never sees, so through door A a repeated check is always a real run.
     Two consequences, as the owner gives them (`docs/speed/loop.md`, section 15, last
     part): **the health is Docker's word, not a value the daemon keeps**, so a service
     with no health check of Docker's is judged by its state alone; and **a container
     left exited non-zero keeps every check a real run until it is removed**. The same
     commit makes two wordings true: the comment no longer says "any door" of what is
     seen, and `manifestUnnamed` says "tried again each time a build or an apply ends".
   - **What remains a stated limit, not claimed away** (the same decision). A command run
     beside the daemon, by an agent's own shell, a `docker exec` or a person's terminal,
     may have changed the sandbox's data after the check that passed. In a sandbox with
     a host registered the next check is a real run and will see it; ship is unchanged:
     **what ship merges is the verified tree, and the tree's equality is enforced**
     (items 4 and 5), so the limit is about the data a check saw and never about the code
     that lands. Where no host is registered and a command is run by hand in the VM, the
     record can still answer a repeat; `fresh=true` asks again. The record's time is its
     file's modification time.
   - *How it is known.* Read, and unit. **Why it was built** `[measured-D]` (door A, the
     ship story, run 1, `e754362`, 30 of 44): a check passed three times from inside the
     home and the ship, relayed to the laptop, refused four times with "No passing
     railway_check is on record": the check had run in the inside server's own process
     and the daemon never saw it. **Seen live once after `7f95542`** (the same story, run
     2, tree `dc8f273`, `f020c95`, 32 of 44, a red run): the check from inside was
     recorded and the ship pushed the verified commit, predicted the merged tree equal to
     the verified tree, and stopped at the merge's confirmation (item 4). **Not seen
     live**: a check asked from the laptop and run by the daemon (`884e9f9`; door B's
     green ship, 52 of 52, was at `0e4b428`, before it); the copy read with the sandbox
     gone; an answer from the record; a pass withdrawn by a failure; a ship refused on a
     copy; a real run forced by a command, a container's death, an unhealthy
     container or a registered host. **Seen live once since** `[measured-D]` (the same
     story, run 3, `a6113d1`, tree `15868ff`, 44 of 44, green): both checks were "RUN NOW
     by the sandbox's own daemon" (at generation 1, and at generation 2 before the ship,
     `fresh=true` asked), and one `railway_ship` from inside merged the verified tree,
     which then deployed into the ship copy and was read live. That is the first live
     sighting of a daemon-run check on `884e9f9`'s path, asked from inside; asked from
     the laptop it is still not seen. The tree is before `a57422b`, so it shows nothing
     of the last-check rule.
2. It pushes that commit to a branch on the user's remote:
   `git push <remote> <sha>:refs/heads/<branch>`. Pushing a commit from an exported ref this way
   put exactly that commit on the remote and left the user's branch, index and uncommitted changes
   untouched `[ran]`. A seed-snapshot or work-in-progress commit is pushed only if the user names
   it.
3. `pr=true`: it opens a pull request with the user's own `gh`, if present; otherwise it prints
   the address to open one.
4. `merge=true`: **nothing merges on an unverified tree.** Before merging, the client fetches the
   target branch and computes the tree the merge would produce
   (`git merge-tree --write-tree <target> <verified commit>`), and compares it with the verified
   tree.
   - Equal: the merge may go ahead. With the base unmoved the predicted tree equalled the verified
     tree, and a squash merge produced the predicted tree `[ran]`.
   - Different, or the merge would conflict: **refused.** The result says which paths differ, that
     the base moved from Y to Y′, and what to do ((v28) not as v21 has it in the rest of this sentence: no import is built, and the tool now says to merge in the checkout, start a sandbox from it, check and ship, 7.3): `railway_ship` offers to import the new base,
     merge in the sandbox, verify again, and ship that. With the base moved in another file the
     predicted tree differed from the verified one in exactly that file; with the base moved on
     the same line `merge-tree` exited 1; the user's branch and files were untouched by the
     computation in every case `[ran]`.
   - **The merge is confirmed by the person's approval of the tool call in their own agent
     host, through either door** (decided: `docs/decisions.md`, ship-confirmation-one-rule;
     **built**, `a79506d`, `shipConfirmation` in `mcp/server.ts`, read by its diff
     `[code-20]`; unit, and (v27) seen live once through each door, below). The client asks no second question. A ship asked from inside a
     sandbox is relayed to the client on the person's machine and merges on that approval
     exactly as one asked outside does; no process that has no way to ask is put in its
     path. A host the person has set to approve tool calls without showing them shows no
     question: that is the person's standing answer, through both doors alike. **The
     sentence that says so in the result is still to be built** (below); v20 said in this
     place that the result "names" the setting, which it does not yet. **In the hosted
     home the gate is Backboard's own for a destructive tool, with no rule of ship's own**
     (decided, not built: hosted-ship-follows-destructive-rule; 16.2, "Ship"): a client
     that takes a question is asked; a person's client that cannot be asked runs on its
     own host's permission prompt; a cloud agent or an unattended turn has the merge held
     on a card a signed-in person answers in Railway. The result of a relayed ship says who did what: asked from inside,
     the verified commit exported from the sandbox, pushed and merged on the person's
     machine by the client there, with the person's own git. Every other refusal stands: no
     record, code moved, uncommitted work, a tree that differs.
     *What this replaced.* Through v19, and in the code up to `46e12cc`, only a call that
     did not come by relay was taken as confirmed; a relayed one waited for a question the
     door's process had no way to put, so it never merged. Seen live `[measured-D]` (door
     A, the ship story, run 2, `f020c95`, 32 of 44): the verified commit was pushed and the
     ship stopped at "NOT MERGED: the merge needs the person's confirmation on their
     machine, and it could not be asked for here". A designed stop that nothing could
     satisfy; the decision removes it.
     *How it is known.* Read by the commit's diff, and unit by its account. Door B's merge
     on the host's approval was seen live (the ship story, 52 of 52, `8e7eeb9`). **Through
     door A a merge by this tool was seen live once** `[measured-D]` (the ship story, run
     3, `a6113d1`, 44 of 44): one `railway_ship` from inside merged on the tool call's
     approval, and the record read "merged tree equals the verified tree". The sentence that names the host's setting in a door-B result ("if
     your host approves tool calls without showing them, that setting is what confirmed
     it") was not found in the diff read; it is still to be built.
   - The merge is requested for the verified commit only (the hosting site's "merge if head is
     `<sha>`"). **That pins the pull request's head, not the base** (review of v5, r1). A push to
     the pull request's branch between the check and the merge stops it. A push to the target
     branch does not: the client reads the target once more just before it asks for the merge and
     refuses if it moved, and a push that lands in the window after that read is merged onto by
     the site. It is not prevented; it is reported, by the record of item 5. What the site does in
     that window has not been run against a real hosting repository. Where the
     target is not protected there is an exact alternative for that window, and the client uses
     it when there is no `gh` or no pull request (`push` and the merge path of `mcp/ship.ts`
     `[code-7]`, corrected in v8 after the reviewer's reading): it pushes to the target itself
     with `--force-with-lease=refs/heads/<target>:<the head it read at the prediction>`, so the
     remote refuses the push if the target moved, and the comparison and the update are one act.
     What it pushes is the verified commit when the target's head is its ancestor; otherwise a
     merge commit it makes with `git commit-tree` over the verified tree, with the target's head
     and the verified commit as parents. The target's head is an ancestor of what is pushed in
     both cases, so the lease overwrites nothing.
5. It returns one statement: "pushed `<sha>` to `<branch>`: this is the verified commit"; and,
   after a merge by this tool or by the person on the site, the record: "merged tree equals the
   verified tree", "squashed: a different commit, the same tree", or "not what was verified: the
   base moved from Y to Y′" (which this tool can produce only through the window of item 4, and
   which is also reported if the person merged it themselves).
   **Asked from inside a sandbox, the person's machine looks at production itself**
   (`f1edae3`; read by its message and diff `[code-21]`; unit by its tests' presence, not
   run; not seen live): the agent inside cannot request production through the network
   guard, so after the merge the relay on the person's machine makes a read-only GET of
   production (the health path where known; only addresses the remote's own lines named
   or the Railway file declares; at most four, 5 s each) and the closing line holds what
   it saw. `railway_ship look=true` makes the same look later and ships nothing. Why:
   door A's ship story, turn 4, was told to `curl` an address it could not reach.

A door-A agent's repository has no remote of its own (code came in as a bundle), so `git push`
there has nowhere to go; the skill in that home says: to ship, call `railway_ship`. This is true
of the prototype. In a home where code comes in by clone it is not, and 16.4 (c) says what then
keeps unverified commits off a branch.

### 6.6 After keep-one: the kept fork becomes home

"Keep that one, and carry on" is one request: `railway_down keep=<fork>`. The winner has the
winning code **and** the winning data, so home moves to it; the code alone could be merged back,
the data cannot.

**Through door B** home is only the tools' target. The result says "home is now `<fork>`", and
every later tool call without a name acts there. Nothing else changes.

**To an agent inside a sandbox, "home" names one sandbox: the one its host runs in**
(decided: `docs/decisions.md`, home-is-where-you-run; **built**, `48de9bc`, `a484c79`,
`mcp/workspace.ts:291-318` and `:754-764` `[code-20]`; unit). After a keep asked from
inside, the kept fork is "where the work continues", never "home"; the agent is told it
is still running in the base. **A call from inside that names no fork still goes to the
kept fork, and the words say so.** That is the reading the code implements, and the
decision gives the reason: moving bare calls back to the base would silently change
where run, check, save and the file tools act. Outside, the wording is as it was. So
this section's title is door B's sentence; through door A the kept fork does not become
home until the host is opened on it (below). Why: in door A's try-it-n-ways story the
agent told the person the kept fork "is now the home sandbox" while it went on living in
the base `[measured-D]` (`a541a07`). **Not seen live since the fix**: both green stories
that keep a fork from inside (the migration story run 2, the try-it-n-ways story) ran on
trees before `48de9bc`.

**Through door A** the host's environment has to follow the work:

1. Before the base is touched, the daemon in the base writes the hand-over note for the fork: what
   was asked, the candidates, each verdict, why this one was kept.
2. The kept fork's ready procedure already rewrote its identity (manifest, branch). For door A it
   also gives the fork its own host environment identity, because its disk carries a copy of the
   base's `~/.t3/userdata/environment-id` `[measured-S: by reading]`, now measured: the fork's
   file held the base's id, and with it the app treated the fork as the same environment and
   saved nothing (6.7, item 3) `[measured-D]`. How T3 takes a regenerated identity is no longer
   unverified: with the carried file deleted before its server starts, T3's server gives itself
   a new one and the app lists both `[measured-D]`.
   **Decided** (`docs/decisions.md`, copy-settle, commit `ff92715`, which replaces the
   mechanism of fork-open-for-host, `02097c6`, and keeps its aim; and copy-settle-2,
   `95707af`): **the settle is one step the daemon owns, run at its own start, first in ready
   and from the login profile; not in the open** (5.2). A kept fork has been through ready,
   so by then the carried identity is removed, the carried in-flight turns set aside, and the
   carried hold and pids cleared; a host's server started on it afterwards, by a door or by
   the host's own launcher, finds an identity to mint and no turn to continue. **That
   sentence is true after the settle has run, and v13 wrote it as if nothing could come
   before**: a host's server started on a copy before any of the three points is not covered
   and is listed as not claimed (5.2). Why not in the open, as v12 had it: the product's own tool does not
   start the server, so a rule bound to "before the opener starts it" covered only the
   harness (6.1, step 2). **What is promised is promised per host** (5.2, W24): for T3 0.1.x
   once the legs of W24 pass, and for a host that keeps no turn that restarts by itself; 5.2
   lists what it is not claimed for. (v27) Built since at the daemon's start, first in the ready procedure, and from the login profile (`settleCopy`, `src/hosts.ts`; `src/settle.ts`; read in the code and its comments, not seen live). What is owed is W24's legs. v21's sentence follows. **Built in part and to the earlier decision only (a
   settle inside ready, restored on `/host`); the T3 mechanism was seen to hold once, from
   outside, by a stand-in. Until the daemon does it at its start and the legs pass, this is
   a stated hazard**: a host's server started on a copy whose source had a turn in flight can
   run that turn again, on the copy's code and the copy's data; and a fork asked for from
   inside always has one (5.1).
3. `railway_open <fork>` runs: the fork appears in the host as a new environment. The host's
   server is already on the fork's disk, so the open is a warm one: **114 s in the one run on
   a fork**, of which the host's stage was 53 s (6.7, item 3) `[measured-D]` [t6]; an
   unforked disk with its server still running reopened in 36.9 s (6.7, item 9).
4. **The thread.** A thread lives with its server. The fork's disk holds the base's threads as
   they were when the fork was taken; the base's thread, with the sweep and the decision in it,
   stays in the base. So the user sees: a new environment named for the fork, a first thread that
   starts from the hand-over note, and, if T3 shows them on a copied disk `[unverified]`, the
   earlier threads up to the moment of the fork. The conversation does not move; the note carries
   what matters of it.
5. The base stays until the user closes it or it idles out, so its thread can still be read.

**The base after keep, through either door.** It is not destroyed by `keep`. Untouched, it has no
work in hand and is gone in about the time 4.6 gives (about 2.5 times its idle timeout; not yet a
measured bound), captured; until
then it costs what a running sandbox costs. The result of `keep` says so and gives the one call
that removes it now (`railway_down <base>`).

**The addresses change.** A fork does not inherit its source's public domains
(`controllers/sandboxes/CLAUDE.md`, Forking `[code]`); each fork is created with its own. The
result of `keep` therefore says: "the preview is now `<the kept fork's address>`; the address you
had open, `<the base's>`, is the base and still shows the base".

**Until this has been run** (section 15, item 14), this is what a door-A user gets after keep,
said plainly in the result: "kept `<fork>`. Your agent's home is still `<base>`. It can carry on
in `<fork>` through the tools from here (each file operation is a relayed call), or you can
continue from your machine through door B. Opening `<fork>` as its own environment is not offered
yet." Both of those work by this design without the run. The hand-over is tested (W24).
Since the gates of 6.7, opening a fork as its own environment has been done once by hand of the
harness (the identity removed, the app listing both); it stays "not offered" in the tool until
5.2's settle is built at the daemon's start and W24's legs pass for the host in question, because
a host's server started on a copy without it can run a turn unasked.

### 6.7 Door A, as measured (gates login, 1 and 2 to 6a2)

(v27) These gates ran when every edit built an image. "36.7 s from the agent's own Edit to
the daemon having applied the generation" and "the daemon builds it" below are of that
model. An edit now reaches a dev server (0.2). No gate has been run again since.

Measured live on raildev by door A's owner on 2026-12-06 `[measured-D]`: one base sandbox
(medium, `launchpad-69e6`), one fork of it (`try-1`), T3 Code's server 0.1.13 in the sandbox,
the desktop app on the owner's machine, the model Sonnet 5.5, rlocal at `26f5844` plus
uncommitted changes. One run of each gate. The evidence is
`test/door-a/runs/gate/gate-2.json`, `gate-3.json`, `gate-4.json`, `gate-5.json`,
`gate-5b.json`, `gate-5c.json`, `gate-6a.json`, `gate-6a2.json`, with `gate-2.addendum.json`
and `gate-5.fork-rerun.txt`, and for item 10 `gate-login.json`, `gate-1.json` and
`door-base.first-open.json`, which the writer read, committed at `33ff39b` (gate 6a2's passing
reading at `ae2957e`: item 9); the harness that made them is `test/door-a/`. Times are the harness's own and are
"under load" by its word.

1. **A real turn inside the sandbox, through T3's server, with the agent's own tools.** A thread
   started on T3's server in the sandbox; its turn completed in 90 s (from sending the prompt to
   the thread reading settled, polled every 2.5 s). The agent edited the file with its own Edit
   tool: one own write, and no `railway_edit` or `railway_write` call. The change was in
   `/work/<project>`, uncommitted; no file on the user's machine was touched; the daemon saw the
   native write (generation 1 to 2, applied 2); the public address answered 200 from outside
   with `X-Rlocal-Generation: 2` and the new field. **No tool of ours was in the write path**:
   this is core rule 2 (the core learns of every change from its watcher, not from a door), run.
   From the agent's own Edit to the daemon having applied the generation: 36.7 s
   `[measured-D]` (`test/door-a/runs/gate/gate-2.addendum.json`: the Edit at 02:06:25.413Z,
   the `updated_at` of the agent's file-change item in T3's own state in the sandbox; applied
   at 02:07:02.091Z, the modification time of the daemon's `applied.json`; both read after the
   turn, on the sandbox's clock; the turn was not run again for the number). One reading. It
   is an interval between two records, not a timed apply: what the daemon spent inside it is
   not broken down.
2. **The agent inside forked from inside, through the relay.** With no tool named in the prompt
   it called `railway_status`, `railway_fork`, `railway_status`, `railway_run`,
   `railway_check`; the inside skill was served and read; `railway_status` from inside began
   with the home line of rule 9 ("Your workspace is this sandbox ... edit it with your own file
   tools and shell. Reach any other sandbox, and every fork, through the workspace tools,
   naming it"); the fork was made by the attached client on the user's machine, and the platform
   listed it. The fork answered ready 210 s after the `railway_fork` call, by T3's own
   timestamps; the whole turn took 326 s. This is 6.3's "to be run before this is built", run:
   the daemon sending a request up the held stream and getting a reply, the MCP server starting
   in the sandbox image, the host's agent seeing it. Once.
   **Two things of that turn that v12 left out** [t7] (`gate-3.json`, notes) `[measured-D]`.
   (a) *The fork's wiring check passed 16 of 17.* By the agent's own reply the one failure was
   `web GET /health` through the sandbox's router, `ECONNREFUSED 127.0.0.1:8101`, in a run in
   which `web` reported healthy and `web /` answered 200; the agent called it "transient" and
   did not run it again, and neither did the gate. The check also reported two 502s on
   `api /` from earlier in the fork's life. So "the fork answered ready" above is the status
   tool's READY, not a clean check. (b) *A second home line, contradicting the first.* Asked
   about the fork from inside the base, `railway_status` began "Your workspace is sandbox
   launchpad-69e6-try-1 (fork try-1): the code is in the sandbox. Read and edit it there with
   the workspace tools ... not with your own file tools: files on this machine are not what
   runs". That told an agent whose home is the base that its workspace was the fork, in the
   same turn as the home line quoted above as passing. It was rule 9 broken, as measured. The
   words were changed afterwards (`cb457d6`: from inside, a fork is another sandbox); that
   change has not been run through a gate.
3. **A fork's disk carries the base's whole `~/.t3`, and the host takes the fork for the same
   environment.** The fork's `environment-id` was the base's; the server's files and the base's
   two threads were there; no server ran in it; and the fork's copy of the agent's tool
   registration still named the base as its home. Opened that way (`railway_open` on the fork, a
   warm open of 114 s in all by the door's own clock, of which the host's stage was 53 s), the
   app asked "Add the backend at ...?", was confirmed, and **saved nothing new and paired no
   client on the fork**. With the carried `environment-id` deleted before T3's server started on
   the fork, the server gave itself a new identity, and after one click the app had saved a
   second environment and listed both. **T3 names an environment by the VM's hostname**
   (`fvm-<id>-1-0`), not by the sandbox's name, so the two are told apart in the app by strings
   no user has seen before. So 6.6 step 2's "gives the fork its own host environment identity"
   is: delete the carried file before the server starts (decided since to be part of every
   copy's ready, 5.2).
4. **A fork taken while a turn is in flight runs that turn again, unasked; and a fork made
   from inside is always such a fork.** The fork in this run was made by the turn that was in
   flight (gate 3's, by its own `railway_fork` at 02:10:52Z), as every fork asked for from
   inside is (5.1). The fork's copied state carries the run marked running. T3's server, started on the fork, cancels it and starts
   a `restart-continuation` run by itself: the agent's turn ran again, in the fork, with nobody
   asking `[measured-D]` (`test/door-a/runs/gate/gate-5.fork-rerun.txt`: the fork's own T3
   state, read on the fork. Three runs: gate 2's, carried complete; gate 3's, requested
   02:10:21Z, carried running, marked cancelled at 02:21:42.112Z with a `server-recovery`
   notice when the server first started on the fork; and a third, 02:21:47.421Z to
   02:23:58.955Z, whose first item is a `restart-continuation` message. The file is the
   command output saved from the session that ran the queries; the fork was destroyed at
   02:34Z, so the rows cannot be read again). What the continued run did, by the same file:
   model output, one `railway-dev` tool call and one shell command, all in the fork; the
   fork's door answered no tool call from inside, and the platform listed no sandbox beyond
   the base and this fork, so nothing was relayed or forked by it. The tool that ran believed
   it was in the base (5.2: the carried registration). This is the finding 6.6 step
   2 and 5.2 answer. It is also a correction to 5.1's "a door-A agent writing files while
   its own sandbox is forked is not stopped. The fork's result lists files that changed during
   the capture": true, and not the whole of it, because the fork also holds the agent's turn
   and a host that will resume it.
5. **From the agent's own shell in the sandbox, public addresses do not connect** on raildev:
   `curl` exit 7 against the fork's web and api addresses, which answered from outside. 4.2 has
   the consequence.
6. **T3's server runs as root, and a turn as root needs `IS_SANDBOX=1`.** The server ran as uid
   0 in `/work/<project>`, started with `T3CODE_SERVER_BROWSER_SANDBOX=0` and `IS_SANDBOX=1`.
   Without `IS_SANDBOX=1` the provider refused the turn in full-access mode
   ("--dangerously-skip-permissions cannot be used with root/sudo privileges"). So 6.1 item 1
   gains a second variable: (v27) the prepare writes both into the login files for whatever starts the server (6.1, step 2; `PROFILE_EXPORTS`, `mcp/open.ts`); v21 said `railway_open` sets both for the server it starts. That it is the
   provider's variable, set by us on the user's behalf to allow full access as root in a
   sandbox, is said in the open's result.
7. **"The host says a turn is in flight" has a stand-in.** 4.6's row for a door-A turn, a long
   think included, needs a signal the daemon cannot get from a process table (section 15 item
   10). The gates ran a keeper in the sandbox beside T3's server
   (`test/door-a/keeper.mjs`, read `[code-12]`): it reads T3's own state database read-only
   (`~/.t3/userdata/statev2.sqlite`, the runs with no completion time), and while any run is in
   flight and the server is alive it renews a two-minute `keep` on the daemon every 20 s, and
   ends it when the last run ends. **It is a stand-in for the host's server saying so itself, and superseded by decision** (long-think, 4.6: the daemon reads the host's state itself; with the keeper running, gate 6c still failed):
   it reads a private schema of one version of one host, and breaks when that changes. It is in
   `test/`, not in the product. 16.7 lists the capability it stands in for.

8. **With the door's process gone, a turn carries on and the daemon builds it** (gate 6a,
   `test/door-a/runs/gate/gate-6a.json`, 7 of 7 checks) `[measured-D]`. A turn was started in
   gate 2's thread; while it was in flight the door process on the user's machine was
   signalled and exited, and its forward no longer answered. The turn completed in the
   sandbox 122 s after the door exited; the edit it made after the door was gone was in the
   workspace; the daemon built it (generation 2 to 3, applied 3); the public address answered
   200 with generation 3. Meanwhile the app showed the environment as "Reconnecting…" (its
   Connections page, as the gate saved it). **What this shows is that a turn does not need
   the door's process. It does not show that a turn does not need the user's machine** [t4]:
   throughout, the harness on that same machine was running execs into the sandbox to watch
   the thread and to read the daemon's state every 5 s (`threadSettle`, `daemonState` in
   `test/door-a/gate.ts`), and each exec is a call from outside that resets the platform's
   idle timer. Nor does any check read the daemon's count of attached clients, so "with no
   client attached", which v12 wrote, is not something the gate recorded. And it is not W17
   (b): the gate records no idle timeout and says nothing of the reaper. One run, a turn of
   about two minutes.
9. **Reopening the door reuses the server, and the app reconnects by itself, slowly** (gate
   6a2, `gate-6a2.json` as committed at `ae2957e`, 4 of 4 checks) `[measured-D]`. Starting the
   door again on the same local port took 36.9 s by the door's own clock (prepare 20.1 s,
   agent settings 2.3 s, host 3.5 s, project 4.3 s, forward 2.5 s, pairing 4.2 s) with the
   server in the sandbox still running, so nothing was installed or started. With no new link
   and no click the app connected to that server again and showed the same thread with the
   reply of the turn that had finished while the door was shut. **The wait was the app's own
   retrying** [t5]: by its trace its attempts came 3 s, 7 s, 9 s, 27 s, 54 s, 68 s and then
   153 s apart; the forward answered again at 02:32:58Z and the attempt that connected was at
   02:35:16Z, 2 min 18 s later. **That is one sequence of eight attempts in one run.** It
   looks like a backoff that grows with how long the door was shut; one sequence does not
   establish the rule, its cap, or whether anything resets it. Nothing of ours shortens it; a
   user who wants it now has no button from us. **About the file**: the first reading, taken
   5 s after the door reported open and before the app had reconnected, recorded 2 of 4; it
   is what `33ff39b` holds under this name and is kept as `gate-6a2.too-early.json` since
   `ae2957e`, which holds the reading described here.
10. **The login, and the first open** (gates login and 1; `gate-login.json`, 3 of 3;
   `gate-1.json`, 7 of 7; `door-base.first-open.json`) `[measured-D]` [t6]. Claude Code in the
   sandbox answered a one-line prompt with the login given only as an environment variable,
   and as root with permissions bypassed it ran when `IS_SANDBOX=1` was set (item 6). The
   first open of the base took 99 s by the door's clock; its stages, the one question the app
   asked, the one click and the 31 s to connected are in 6.1. The app named the environment
   by the VM's hostname; the server in the sandbox listed the desktop app as a paired client.

11. **FAILED: a long think with the door gone did not keep the sandbox alive** (gate 6c;
   `test/door-a/runs/gate/idle-think.out`, committed whole and with personal details removed
   at `35f5ce3`; the copy at `978607b` ends before the wait) `[measured-D]`. A fork with a six-minute idle
   timeout (linger three minutes); a turn started on the fork's own T3 server; mid-turn, while
   its shell command ran, the agent's process was stopped (`SIGSTOP`: a think the daemon
   cannot see); the door's process exited; the keeper of item 7 was running inside. The
   harness then touched nothing in the sandbox and read only the platform's list: **RUNNING at
   minutes 1 to 6, gone at minute 7.** The three checks that follow are recorded FAIL: the
   sandbox was not there after 9 minutes; what held it could not be read; the daemon's count
   of attached clients was not read. **Traced since, off the captured disk** (`idle-think.captured-disk.txt`,
   `9112d81`; 4.6 has it in full): the fork's counted session had ended by linger at
   02:55:04Z with the door still attached; the turn was requested nine seconds later; the
   keeper's hold was renewed every 20 s to 15 s before the reap and held nothing; the reap
   came 6 min 41 s after the session ended. So
   4.6's row for a turn in flight "a long think included" does not hold as built, and W17's
   long-think leg fails. Gate 6a's pass (item 8) does not contradict this: there the harness
   kept touching the sandbox, which is exactly what item 8 says it does not show.

What these do not show: any size but medium; any provider but Claude; the pairing link on a
clean machine; T3's diff and terminal views; a second run of anything.



## 7. The workspace tools (door B's home tools; every agent's fork tools)

### 7.1 Transport

One channel per sandbox from the client: one exec stream with stdin held open, running the
**connector** ((v27) built as `src/apply-client.ts --relay`, `relayCommand` in `src/connection.ts`; v21 named it `rlocal connect`), which turns each JSON line on stdin into an HTTP request on the
daemon's socket and each response into a line on stdout. Requests carry ids and are multiplexed;
the daemon can also send a request up the stream (the relay of 6.3).

- The stream needs its token only at connect: it was still answering at 6 minutes, past the 300 s
  expiry. It survived a Backboard reload (39 of 39 round trips while Backboard was down 26 s): no
  part of Backboard is on the per-message path. The gateway pings it every 10 s. Requests are
  pipelined: 200 sent without waiting for replies took 21.7 ms each. All `[measured-B]`. Still to
  run ((v27) and still not run: section 15): two clients on one sandbox; a drop and reattach; 330 s with no traffic.
- Neither socket reuse nor a batch exec is needed.
- The client uses the SDK: `Sandbox.connect`, `exec` with `stdin: true` and `ephemeral: true`,
  `files`, `heartbeat`. A single exec with open stdin needs no socket reuse `[reviewer]`. That the
  SDK's public surface holds one against raildev was `[unverified]` when this was written; (v27) it is built: `src/connection.ts` (`Sandbox.connect`, an exec with `stdin`). Rule: if it
  cannot, the SDK is changed; rlocal grows no second client.
- The connector is ephemeral and exits when its stdin closes; it is not in the guest's session
  list `[reviewer]`, so it keeps nothing alive.
- A reconnect is a new connector to the same daemon; a resent request id returns the stored reply.
  **What the daemon keeps** (`handle`, `KEPT_REPLIES`, `NOT_KEPT`, `prune` in
  `src/workspace-server.ts`) `[code-11]`: each reply as a file under its request id, **at most
  400 in all**, the oldest removed first; not per client, because the id is the key and nothing
  else is. A reply with status 404, 423 or 503 is **not kept**: it says nothing was done, for a
  reason that can change (no such route; preparing or sealed; no client attached). Through v10
  this line said "the last 1,024 per client", which was the design's figure and never the
  build's. **What follows for a resend**: (1) a request the daemon carried out is answered from
  the kept reply and not carried out again, for as long as fewer than 400 newer replies have
  been kept since; (2) a request asked again while its first asking is still being answered gets
  that same answer when it comes, never a second run beside it; (3) a request that was answered
  404, 423 or 503 is carried out afresh when resent, which is right, since nothing was done the
  first time; (4) a request with no id is never kept and a repeat of it is a new request. A
  resend comes seconds after the drop, within one call, so 400 is far more than it needs; a
  caller that resent an id after 400 later requests would have it run again.
- Bulk transfer goes through the Files API, not the stream: seed and export bundles; (v27) not LFS, which is not handled (0.1), though v21 went on: and LFS
  files. On the stream 1 MB in took 7.8 s (stdin flow control, 8 credits of 16 KiB per round trip)
  and 1 MB out 1.33 s `[measured-B]`; a 1 MB write through `/ws/files` took 1.98 s `[measured-A]`.
  Backboard holds no session; the uncommitted `sandboxExecBatch` has no caller and is being
  reverted `[reported]`. (v27) As reported then; not checked since.
- **Backboard holds no session; it may hold a stream** (production-home-3; 16.0). Everything in
  this section describes the prototype's channel, held from the user's machine. In production
  the six tools are served by the hosted MCP, and the stream is held by the Backboard process
  that served a call, as a cache. 16.0 says what that changes in this section's measured
  properties: Backboard is then on every call's path.

### 7.2 The tools

(v27) Two exceptions, both in 0.13: a status falls back to an exec past its bound, and a check also fetches the preview pages. Each call is one request and one reply: **one round trip. A round trip costs the user's distance
to the sandbox, so one per tool call is the design, not an optimisation.** `edit` requests are
small; a write over about 64 KiB of new content is sent as a file through the Files API ((v27) designed, **not built**: `src/connection.ts` says of bulk on this stream "Not built here") and
referenced by the request, because the stream is slow inbound.

| Tool | Request | Reply |
|---|---|---|
| `read` | several paths, optional line ranges | per file: content and hash, or why not (missing, binary, over 256 KiB per file per call, outside the workspace) |
| `write`, `edit` | one `edit` request: operations across files (create, overwrite, exact-string replace, delete, rename), each with the hash the caller last saw; all or none. **(v22)** The tools ask the daemon to wait (`wait: true`) | the generation produced; new hashes; on refusal, which operation. **(v22)** And how the edit went live, per service it touched: `reload seen`, `restarted`, `served on request`, `not confirmed`, `not loaded`, `installed` or `pre-deploy run`; or the dev server's own error lines when the save broke it; or `building` when an image build is what makes it live (0.2). Live is not verified |
| `search` | pattern, globs, context lines | matches with context, so no read follows |
| `list` | directory or glob | entries with type and size |
| `run` | command; where (`workspace` or a service's container); optional `edit` operations first; optional `check`; optional `once` | exit code, output, the generation it ran on, the new generation if it changed files, the check result |

Every result's first line names where it acted: sandbox name and id (or "local"), branch,
generation. A `run` that outlives the call's limit is reported as running, with a name, and read
later by that name. `edit` is compare-and-replace inside the daemon: compare each file's hash, then
write temporary files and rename; nothing changes if any operation fails; a stale edit is refused,
never merged.

**An edit of a file that exists must carry the hash of the file as the caller last read it,
and the caller is the agent** (`docs/decisions.md`: edit-hash-required, 2026-12-06, on the major
of round 11; corrected by edit-hash-from-the-caller, 2026-12-06, on the second major of round
12).

- **The rule.** Replace, rename, delete, and overwrite by write, of a file that exists: the
  operation carries the hash, and **the daemon refuses one without it, for every caller in every
  home**. **The refusal says to read the file, and gives no hash** [u1] (copy-settle-2, item 6:
  "only a read gives a hash", in the daemon and in both homes). Through v13 this sentence
  said the refusal "carries the current hash"; with the hash in the refusal a model that never
  read the file is handed what it needs to edit it unseen on its next call, and a repeat
  refused as stale lands on the third call, so "read it first" was words only. That holds for
  a refusal for no hash and for a stale one alike. A refusal for no match still shows the
  nearest text. **The words of a refusal are the daemon's** [v4] (long-think-2, item 6): the
  daemon's reply carries the sentence, and each home prints it as given, adding only the names
  of its own tools. Built in the daemon (`refused.message`, `dea8f64`) and printed as given
  by the prototype's server (`5527531`); not read in the hosted tools, whose own sentence
  is what ran live there. Creating a file that does not exist needs no hash, and is refused if the
  file exists. Through v11 this section said "for a file the caller never read, an exact-string
  replace must match exactly once"; that sentence is withdrawn. The cost is one read before a
  first edit of a file.
- **Whose hash.** The agent's: the one its last read of the file returned, or the one its last
  edit's result returned. It is an argument of the tool in both homes. **No server between
  the agent and the daemon supplies it**: the stand-in attaches nothing from its own memory
  and reads nothing inside the call to get one. An edit that arrives at either home's tool
  without a hash is refused with "read it first", there or by the daemon, the same words.
- **Why the caller's and no one else's.** The reviewer ran one replace with no hash twice, its
  new text containing its old (a line added beside an anchor, which is how agents add a line):
  both calls answered `ok`, and the line was in the file twice `[reviewer]`. A repeat of a call
  is not a rare thing: it is what any caller does after a lost reply (16.0). Only a hash the
  caller holds makes the caller's own repeat harmless: the second sending carries the hash of
  the file as it was before the first, and is stale. **A hash attached by a server is not
  that.** The reviewer ran the prototype's `railway_edit` twice with one such edit (round 12,
  at `cb457d6`): the server noted the hash the first edit returned and attached it to the
  second, both answered ok, and the line was in the file twice, **with a hash on both**
  `[reviewer]`. v12 said the prototype did not have this hole, after round 11's review said
  so; both were wrong, and the decision's first reason ("the prototype's server already
  attaches it") is withdrawn with them. The other reasons stand: one contract in both homes,
  and the stories are filmed on the stand-in and must show the product's contract.
- **`7d0a000` is withdrawn.** That commit (four minutes older than the amended v12, and not in
  it) made the prototype's server read a file the thread had not read inside the call and
  attach the hash of that moment (`attachHashes`). It is the opposite of this rule: the model
  edits a file it never read and is not refused; and it is a second request inside one call,
  which W15 does not allow. Decided: it goes.
- **A sweep's per-fork edit** [u7] (copy-settle-2, item 7) carries the hash of the file **in the
  base, as the agent read it there**. A fork is a copy, so that is the fork's hash too until
  something edits the fork. It follows that a candidate run against a fork that has been
  edited since is refused as stale, which is right: the agent has not read that fork's file.
- **What the code does, per home, as found at `95707af`** `[code-14]` (hosted: `[code-13]`):

  | Where | State against the decisions | What it does |
  |---|---|---|
  | The daemon (`src/workspace.ts`) | **The rule: built** (`9950aa0`), unit-tested (the reviewer ran its test on the tree it was then in, round 13). **The refusal without a hash: built** (`65252e5`) | Every operation on a file that exists is refused without the hash, as `stale` with `hashRequired: true`. A `stale` and an `exists` refusal carry no `currentHash`. A `no-match` and a `many-matches` refusal still carry it: those are reached only by an edit whose hash already matched, so it tells the caller nothing it did not send. They also say what would have matched (`near`, `matchLines`; `cd2c5dd`) |
  | The hosted tools | **Built, and on the branch**: `road-to-glory` (the owner's working branch) is at `97c39b5619` `[code-15]`. On raildev since a reload at 03:12:39Z `[reported]`; live proofs in flight, none done. (v27) Since: run live once with their own sentence (16.0). **The refusal without a hash: built** | `editOperations` refuses a replace, rename or delete with no hash before asking the sandbox; the hash is the tool's argument. A refused edit prints no hash; its words are the tool's own: "the file is not what the hash you passed names (it changed since you read it, perhaps by an earlier sending of this same edit, or you passed no hash for a file that exists). Read it with sandbox-read, then pass its hash". Through v14 this row said "in a worktree, on no branch"; at `96122e539c`, where the branch then was, `hash` was optional |
  | The prototype's server (`mcp/workspace.ts`) | **The contract: built** (`2850922`). **The refusal without a hash: built** (`f1ab050`), unit-tested | `hash` is an argument of edit, write, run's edits and a sweep's candidates; `attachHashes` is gone and `Seen` is "NOT a source of the hash an edit carries" by its own comment. An edit with none is answered "The edit of <path> needs hash: the file's hash as you last saw it ... Nothing was changed". Since `f1ab050` a stale refusal reads "the file is not what the hash you passed names: it changed since the read that hash came from (or you passed no hash for a file that exists). If you were repeating an edit, it may ALREADY BE APPLIED. Read the file with railway_read and look before deciding: only a read gives the hash an edit needs", and no refusal carries the hash "in words or in data" (its own comment) |

- **So the two homes now agree on the same call** (the reviewer found the two contracts the
  same text almost word for word, round 13). The daemon gives no hash in a stale refusal since
  `65252e5`, the hosted tools print none since `97c39b5619`, and the stand-in none since
  `f1ab050`. **Three places, three sentences** ((v27) so the homes agree on the call, a hash required and no refusal giving one, and not yet on the words): W8 asserts one, the daemon's, printed by both homes. That
  is built in the daemon (`dea8f64`) and the prototype's server (`5527531`) and not read in
  the hosted tools. Run live: the prototype's server from inside a sandbox `[measured-T]`,
  and the hosted tools once with their own sentence (16.0).

For the local target (S8) the same tools reach the daemon on the user's machine directly.

### 7.3 Local files when home is the user's machine

The host's own Read, Edit and Bash stay enabled and point at local files; nothing blocks them.

1. One instruction, stated by `railway_status` on every call (rule 9): for a sandbox, "edit it
   with the workspace tools"; for the local target, "edit it with your own file tools". The six
   tools also work on the local target, and the second film of S8 uses them because the user asks
   for it in that story's prompt.
2. The tools are the better choice: one round trip, several files per call, results that carry
   build and check state and say where they acted.
3. **The note, where the mismatch bites.** At attach the MCP server records a baseline of the
   checkout (`git status`, HEAD, hashes of modified files); no process watches the tree. After
   every tool call it compares again, off the reply path. Every `run`, `check` and `status` result
   carries the note when a project file changed locally: which files; that this run did not see
   them because they are not in the sandbox; that they can be brought in (import, then merge). (v27) **Not built: there is no import into a running sandbox.** No route or command takes a bundle after the create (search of `src/` and `mcp/`; 3.1's "Import (any time after)" was run by hand for the design and never built). What works: commit, and start a sandbox from that commit; or make the same edit in the sandbox. (v28) **The tools' words now say exactly that**, and no longer promise an import. The note says nothing made on this machine since the start reaches the sandbox, and gives those two ways (`localChangeNote`, `mcp/workspace.ts`). A ship that is not merged, and a push that is refused because the branch moved, say "no tool brings <branch> into a running sandbox" and give the route: merge the branch into the work in the checkout, commit, start a sandbox from that checkout, check, then ship; or leave the merge to the pull request ((v29) the not-merged words are in `describeShip`, `mcp/workspace.ts`; the refused push's are in `mcp/ship.ts`. v28 cited `mcp/server.ts` for the first, and they are not there). The reason, in the coordinator's words: the workspace is seeded from a bundle with no remote, and `railway_run` runs in a service's container. Read in the code; so the words "import, then merge" just before this note are v21's and describe nothing built.
   Nothing is refused.
4. **The probe, before anything was switched (build step 2; (v27) history: the workspace path is now the only one, 0.1).** A thin prototype of the six tools,
   in `test/`, over today's exec, against a sandbox whose workspace was seeded as a repository by
   hand; good enough for real threads. Three kinds of thread, in T3 Code and Claude Code, three
   runs each: S1 from the user's machine, ten edits; **S8 and then S1 in one thread**, which is
   where a habit of native edits would carry over; and S1 with the agent started inside the
   sandbox by hand, with the router's wait prototyped. Recorded here per run: the **local-touch
   count** (local project files modified, by tree comparison; native file-tool calls on project
   paths, from the transcript) and the **stale-read count** of 4.2.
5. **The rule.** A story run with a non-zero local-touch count or stale-read count is not green. The response is a
   change to tool design or wording, tracked on the scoreboard with the count before and after.

Through door A there is no second copy of the code for the agent to touch, so the count is zero by
construction there; it is still recorded.

### 7.4 Speed

**The model.** Transport time of a tool call = round trips × R, where R is the round-trip time of
one message from where the agent's tools run to the sandbox's daemon: the caller's round trip to
the gateway plus the gateway's to the VM. The design fixes the first factor at one. R is geography,
not a property of the design.

**What was measured** `[measured-B]`, raildev, n=200, one held-open `/ws/exec` stream to a helper
process in the sandbox: one message round trip median 316 ms, p90 320. A WebSocket ping between
client and gateway on the same socket: 159 ms. 200 requests sent without waiting for replies:
21.7 ms each. So the cost is per message and it is distance: 316 ≈ 159 (client to gateway) + 157
(gateway to VM). The explanation reported with the numbers: this raildev's gateway VM is in
Amsterdam, reached through a Tailscale relay (ICMP 184 ms). The spike's 315 ms on a forwarded SSH
connection `[measured-S]` and the 310 ms per gateway-to-VM request `[measured-A]` are the same
distance seen on other channels.

**What is not measured.** Production is never touched. Reasoned, not measured `[reported]`: in
production the gateway and the VM are in one region, so a message would cost about the user's own
ping to the gateway. This design claims no production figure. From inside a sandbox to a fork the
round trip is VM to gateway to VM; unmeasured.

| Beat | Transport cost | On this raildev |
|---|---|---|
| read, search, list, edit | R | 316 ms `[measured-B]` plus the daemon's work. **Target: 30 ms.** Measured for an edit: about 1.5 s in the daemon, with no network (below). (v27) That figure is from before the dev loop: the daemon now answers `/edit` in tens of milliseconds and the edit is live 0.4 to 0.5 s after the write at the median (0.2). A read was measured apart from the network at 10 ms (below). |
| run, check, logs | R + the barrier's wait + the command. (v22) The barrier's wait is the reload or restart of 0.2, about a second, and a real build only for a change that forces one | |
| k independent calls (reads in several forks, twelve edits in twelve forks) | pipelined: about R in all, not k × R | 21.7 ms per extra request `[measured-B]` |
| a tool call on a fork from inside the base sandbox | VM to gateway to VM, or two messages by the relay (6.3) | unmeasured |
| a file operation in the agent's home through door A | none | 0.004 to 2 ms `[measured-S]` |
| the same tools on the local target | none | budget under 20 ms; unmeasured |
| opening the stream | once per sandbox per session | 1,282 ms to first reply `[measured-B]` |
| export after a change | off the reply path, through the Files API | unmeasured; budget 5 s |

**The daemon's own work: the target, and what was measured.** The budget of 30 ms for the
daemon's share of a read, search, list or edit stays, as the target. Beside it, the one
measurement there is: **(v27: this paragraph is history, from before 0.2; the daemon's share was cut by the dev loop) an edit costs about 1.5 s inside the daemon**, measured by the
hosted-tools agent from a process in the VM to the daemon's socket, so with no network at all,
N=20 (`docs/decisions.md`, production-home-3; 16.0) `[measured-H]`. That is fifty times the
target, and on raildev it is more than the whole transport of an edit. The daemon's owner is
cutting it now; the target given for this cut is under 200 ms for an edit that rebuilds nothing
`[reported]`. **Cut since, for one case** (`2c47e4c`: the daemon counts its own edit at once,
and a generation whose changes no service is made from is applied without an apply; `6704855`:
the snapshot of a generation is taken beside the daemon). Measured by the daemon's owner inside
one small sandbox, over the daemon's socket, N=20 (`docs/speed/loop.md`, `86a00c6`; not re-run)
`[reported]`: **an edit of a file no service is built from went from a median of 1,568 ms to
16 ms**, 63 ms in the table's second column (which that table calls p95; at N=20 it is the
slowest or next to it); a read 10 ms, a refusal 15 ms. **The 30 ms target is met for that case
and not for the other**: an edit of a service's own source while that service builds, twenty
edits 500 ms apart, had a median of 388 ms and 3,620 ms in the second column, the daemon's
event loop being held by synchronous docker calls. So an edit's cost (v27: then; now 0.2) is R plus about 16 ms
when it rebuilds nothing, and R plus hundreds of milliseconds to seconds under a build.

**What a turn costs: transport only, on the prototype's channel.** One edit and one verified run:
2R on transport. Ten verified edits in a row
(directive 5b): 20R, which is 6.3 s on this raildev, where today each exec costs about 2.3 s
`[measured-A]`. A model call takes seconds. These sums leave the daemon's own work out; with the
edit's 1.5 s they are about 2.1 s for one edit and one run and about 21 s for ten ((v27) these sums are history: a verified turn was since measured at 1.3 to 3.6 s and ten verified edits at 37 to 42 s, 0.8). Through the
hosted route the sums are different again: section 8's opening has them.

**The gate: passed on the round trip; four legs open** ((v27) three: the request sent up the stream by the daemon was run once, in gate 3, 6.3)**.** Measured: one message on a held stream
costs one round trip and nothing else; the stream holds without reuse; Backboard is not on the
path. Not yet run ((v27) the build order is history, section 13: these are owed runs, section 15): two clients on one sandbox; a drop and the time
until requests are served again; 330 s with no traffic; a request sent up the stream by the
daemon. Rule: if a leg fails, the fix is in the client's reconnect or keep-alive, and step 3 does
not start until the leg passes. A tool call that needs more than one round trip is a defect in the
tool.

## 8. The nine stories, through each door

For each story: what the user does, sees and waits for, beat by beat. "B" is home on the user's machine;
"A" is home in the base sandbox. R is one round trip to the sandbox (316 ms on this raildev
`[measured-B]`; the user's distance to the gateway, 7.4).
Times marked "real" are the build or command itself. Times with no mark are unmeasured. (v27) Except where a cell cites 0.2, 0.3, 0.8 or 0.11: those are measured.

**(v22) Read 0.8 first.** Each job is judged against a developer's own machine, not against
sums of R and a build. The tables below were written when every edit built an image. They are
corrected where they said so: an edit is made live by a dev server or a restart, and a build
happens only for the changes 0.2 lists. The sums of R that remain describe the transport
only, and are not a job's measure.

**Whose sums these are.** Every "R", "2R", "about 3R" in the tables below is **the prototype's**:
one message on a stream held from the user's machine, 316 ms on this raildev, transport only.
That is what runs today and what the nine stories are filmed on. In the production home the same
beats go through the hosted route (16.0), and the sums are these, from 16.0's table, medians of
N=20 on the same raildev `[measured-H]`. Unlike R they are whole calls: Backboard's share, the
round trip and the daemon's work are all inside them. A sum of medians is an estimate of a
sequence, not a measurement of one; no story has been run through the hosted route.

| Beat | The prototype (through B), transport only | Hosted, held stream, whole call |
|---|---|---|
| one read | R = 316 ms | 945 ms |
| one edit | R = 316 ms for the request; (v27) the edit is live 0.4 to 0.5 s after the write at the median (0.2). v21 had "plus about 1.5 s in the daemon (7.4)", which is history | 2,188 ms, measured before the dev loop and not since |
| one verified run of a command that does nothing | R = 316 ms | 1,019 ms |
| S1, one turn: one edit and one verified run | 2R = 0.6 s, transport only; (v27) measured as a whole turn: 1.3 to 3.6 s through door B (0.8). v21's "about 2.1 s with the daemon's edit" is history | 3.2 s, a sum from before the dev loop |
| S1, ten verified edits in a row | 20R = 6.3 s, transport only; (v27) measured: 37 to 42 s (0.8), when the first edit after a check was still 14 to 18 s of it; not timed again since the check moved beside. v21's "about 21 s with the daemon's edit" is history | 32 s, a sum from before the dev loop |
| S5, one attempt: edit, run, read logs | about 3R = 0.9 s | not summed: logs were not measured through the hosted route |
| twelve edits in twelve forks | pipelined, about R in all | not measured: each is its own call to Backboard (16.0) |

Every figure in the right-hand column is added to the real command, as R is, and to whatever makes the edit live: (v22) a reload or a restart, and a real build only for a change that forces one (0.2).
**What is unknown, and it is the larger part**: about 540 ms of each hosted call on raildev is
raildev's Backboard answering any authenticated request, on a laptop, and what a production
Backboard takes for that was measured by nobody (16.0). The 3.2 s turn is two hosted calls, so
two such shares: about 1.1 s, a third of it [s2]. So the right-hand column is raildev's and is not a forecast of production in
either direction; and (v27) it was measured when about 1.5 s of each edit was the daemon's work and every edit led to a build; it has not been measured since the dev loop, so what it is now is unknown
(7.4).

**Whose tool names these are** [s10]. Every `railway_*` tool named in the stories below, and in
6.2, is the prototype's local MCP server's: a stand-in (9.4). In the production home the six
workspace tools are `sandbox-read`, `sandbox-search`, `sandbox-list`, `sandbox-edit`,
`sandbox-write` and `sandbox-run`; each call names its environment and its sandbox; there is no
`fork` argument and no "home" that a call without a name acts in (16.0). A fork is a sandbox
like any other and is named. `railway_status`, `check`, `logs`, `fork`, `sweep`, `save`, `down`,
`ship` and `open` have no hosted tool yet (16.2 says where each would live). The stories are
written, run and filmed with the prototype's names; "Names the user sees" in 16.2 is the row for
what becomes of them.

**What is identical in every story, through both doors:** the sandbox, its repository and
branch; the generation each edit produces and how it is made live (0.2: a reload, a restart or a build, the same rule through both doors); the barrier in front of
every check, log and run; the work-in-progress snapshot and the export to the user's repository;
the fork procedure; the isolation guard; what keeps the sandbox alive; what "ship" and "keep" do;
the wording of `railway_*` results.

**Bring-up, common to S1, S2, S3, S5, S9** (the first beat of each):

| Beat | The user sees | Waits for |
|---|---|---|
| "Run this in a sandbox" | the plan drawn | in process |
| create and seed | "creating", then "seeding `<n>` commits" | VM boot (34 s on raildev with no volumes `[measured-S]`; volume forks add to it); the seed bundle |
| build and start | services building, starting, up, in the inline view. (v22) A first start is in dev mode: each service's image is built once, then its dev command is tried on it (0.2) | the real builds, once |
| ready | "ready: sandbox `<name>`, branch `<name>`, generation 1", the preview address | |
| A only: "open it" | the environment appears in the host | 43 s the first time on a disk, 9 to 14 s after `[measured-S]`; one sign-in of the agent the first time |

### S1 Iterate: "change this, show me", ten edits in a row

| Beat | Through B | Through A |
|---|---|---|
| The agent reads the code | `search`, `read`: R each | its own tools: milliseconds |
| The agent edits | `edit`: R plus the reload. (v22) The reply says "generation n" and how it went live: "reload seen" in about half a second, or one of the other answers of 0.2. No status call is needed | a native write; the watcher makes it generation n |
| The edit goes live (v22) | no image is built. The service's dev server reloads by itself; a service with no dev command is restarted. An image is built only for a lockfile, Dockerfile or definition change (0.2) | the same |
| A broken save (v22) | the edit's own reply is the failure, with the dev server's last lines, in about the time a good save takes | the daemon knows it as fast; the agent sees it in `railway_status` or the service's logs |
| The agent verifies | `railway_run`, or a request to the address: R, with no build to wait for when the edit said it is live. `railway_check` is the heavier step: (v25) it starts the production set beside the dev servers (0.3), and the first edit after it is a reload like any other. Where a build is in hand: R + the build's remaining time; the result says "generation n, applied"; or its own `curl` of the public address, which the router holds the same way (4.2); on a build longer than 60 s that `curl` gets "still building" every 60 to 70 s and asks again. The tool's result names the generation applied as a whole; the `curl`'s header names the service's label, which can be `n` a moment before status says `n` is applied (4.2) | the same tools, local; or its own `curl` or test, which the router holds for the build's remaining time and answers with `X-Rlocal-Generation: n`, or with "still building" after 60 s |
| The user closes the laptop mid-turn | the thread is on the laptop: the turn pauses with it; the sandbox lives one linger past the last call, then the reaper's own delay (4.6: read as 1.2 to 2.3 idle timeouts); the answer to the first call after that linger starts the session again | the turn carries on in the sandbox; the sandbox stays while it does; on waking, the door reconnects to the same thread |
| The user sees it | (v22) the preview updates when the dev server has reloaded, about a second after the save; for a change that builds, when the build finishes. A browser is never held: it shows the old version until the swap. Where the service has more than one replica it first shows 502 for the swap (11 s and about 20 s in two runs): known, not built (4.2) | the same |
| Per turn, on top of the model (v22: measured, not summed) | a later verified turn is 1.3 to 3.6 s through door B; the first after a check was 14 to 18 s and is (v25) a reload, 0.8 to 1.9 s (0.3) | not measured for this revision |
| It ends | "your work is on `rlocal-<id8>/<branch>` in your repository" | the same line, from the attached client |

### S2 Verify a migration three ways: "which of these is safe on real data"

Identical through both doors after the first beat: the forks are sandboxes the agent is not in.

| Beat | The user sees | Waits for |
|---|---|---|
| Bring-up with `volumes={"db":"fork"}` | DATA line: what is mounted, its consistency; PRODUCTION line: unreachable | adds the volume fork |
| "fork it three ways" | the fork tree filling in: sealing, forking, preparing, ready; the preview says "sealed for a fork" for one fork's time | seal (v25: the production set is taken down, nothing is promoted, and the dev containers are frozen, or stopped as the fall-back; 4.4); three platform forks of the one sealed base, asked together under that one seal; one after-check; unseal (5.1, fork-copies-together); three ready procedures side by side. (v25) Each fork starts in dev mode |
| the agent prepares each candidate | per fork: `edit` in that fork, naming it. (v22) The edit goes to a dev server in the fork as in the base; a new migration runs the pre-deploy command and says "pre-deploy run" | R each from B, pipelined across forks; from A by the relay, about 2R (unmeasured); (v27) plus the reload: the first edit in a fork was 4.66 s and the next 0.98 s, one sitting (0.3) |
| `railway_sweep` | a table: one row per fork, command, exit, verdict, the generation it ran on | each migration's real time, side by side; each runs `once` |
| the connection drops mid-migration | on retry: the same rows, each reattached or finished; none run twice | |
| "keep the second, and carry on" | "kept `<name>`; home is now `<name>`; its preview is `<new address>` (the one you had open is the base's); branches of all three are in your repository. Its data lasts as long as it runs: `save data=true` keeps it. The base idles out by itself; `railway_down <base>` removes it now." | a verification that each loser's export is complete, then destroy with `discard` |
| carrying on, through B | the next tool call acts in the kept fork | nothing |
| carrying on, through A | once 6.6 has been run: the kept fork opens as a new environment with the hand-over note (a warm open). Until then: the agent continues in the kept fork through the tools from the base, and the result says so. | a warm open; or 2R per file operation |

### S3 Build: "build this feature", across services, through failures

| Beat | Through B | Through A |
|---|---|---|
| edits across services | one `edit` request can carry all the files: R | native writes |
| a save breaks a service (v22) | the edit's own reply says the dev server failed, with its lines, as fast as a good save; `/state` and `railway_status` say it too (`modes[service].failed`). The next edit clears it. A command in the workspace or in a service still running is not refused meanwhile | the same failure in status and the logs |
| a build fails (a Dockerfile or definition change, or (v27) a lockfile change whose install could not run in the dev container; 0.2) | `railway_check` returns the failing stage and log lines for generation n, not an older result | the same |
| a long install | `run` returns "still running as `<name>`"; read later by name | the agent's own shell, or the same tool |
| fix, repeat until green | (v22) per round: the edit and its reload, about a second; a real build only for the changes that force one. `railway_check` at the end runs on the production image | the reload |
| It ends | as S1 | as S1 |

### S4 Ship: "ship it"

The same through both doors, beat for beat: the agent calls one tool, and the tool runs on the
user's machine with the user's git (6.5).

| Beat | The user sees | Waits for |
|---|---|---|
| "ship it" | the agent calls `railway_ship`; the host asks approval as for any tool | |
| verification | "verified: commit X on base Y, tree Z" (the last green check; run again if the code moved since). (v22) A check runs on the production image of the generation, never on a dev server (0.3) | the check, if it has to run; with it (v25) the start of the production set beside the dev servers |
| push | "pushed X to `<branch>` on `<remote>`: this is the verified commit" | an export if one is owed; the user's `git push` |
| pull request, if asked | its URL | the user's `gh`, or a link to open one |
| merge, if asked | first the check: "the merge would produce the verified tree" and the person's approval of the tool call in their host as the confirmation (6.5), then the merge; or "refused: the base moved from Y to Y′; `<paths>` differ from what was verified", with (v28) the route that exists: merge the target into the work in the checkout, commit, start a sandbox from that checkout, check, ship; or leave the merge to the pull request (7.3). v21 had an offer to import the new base and merge in the sandbox, which is not built. | a fetch of the target branch; the user's confirmation |
| after a merge, by the tool or by the person on the site | the record: "merged tree equals the verified tree"; "squashed: a different commit, the same tree"; or, only when the person merged it themselves on a moved base, "not what was verified" | a fetch |
| production | changed by the platform's own deploy; `railway_status` says when the copy is behind | the platform |

Through A the call is relayed to the client on the user's machine: R more, and it needs that
client attached; without it the tool says so (6.3).

### S5 Debug: "production does X; why"

| Beat | Through B | Through A |
|---|---|---|
| bring-up on forked data | as S2's first beat | the same, then open |
| reproduce | `railway_logs`, `railway_run`, the preview address: R each, behind the barrier | the same tools locally; and its own shell on the data directly |
| attempts | (v22) edit, run, read logs: about 3R per attempt plus the reload, about a second. A log line added is a source edit and is live as one. No build, unless the change forces one. A failed edit does not refuse the next command: it runs against what was running before, and says so | the reload only |
| the fix is proven | `railway_check` on forked rows at generation n | the same |
| It ends | a fix on an exported branch | the same |

### S6 Review: "let me look"

| Beat | The user sees | Through |
|---|---|---|
| the preview | the app, live | the sandbox's public address; identical |
| (v27) the branch under review gets into a sandbox | **Built**: a sandbox started from a checkout that is on that branch. The seed is that checkout's commit and its uncommitted work (3.1). (v29) A start does not install in place. A branch whose lockfile differs from what the image was built with has its image built at the bring-up, or rebuilt where an automatic template's image was built from another context. Install in place is for an edit to a manifest made in the sandbox afterwards (`classifyEdit`, `src/dev-mode.ts`): 2.7 to 5.3 s against 53 to 71 s (0.8). v27 and v28 credited it to the start. **Not built**: bringing a branch into a sandbox that is already running. There is no import after the create (7.3), and the sandbox's repository has no remote to fetch from. So a reviewer who wants a teammate's branch beside their own work starts a second sandbox from it. (v28) The tools say the same in their own words (7.3) | the bring-up: 67.5 to 80.5 s from an automatic template, measured before the check moved beside (0.11). (v29) The bring-up alone: an install is the wait only for a manifest edited in the sandbox afterwards |
| what changed | (v22) in the dashboard panel: how many files changed and in which services, from the public summary. The file list and the diff need the stack's token, which the merged panel does not have: the hand-over of the token and the file list were seen live once by the panel's builder and are uncommitted in the monorepo (0.6). The agent's tools read the diff from the daemon. The person's own repository has the exported branch | the dashboard panel, either door; and through A the host's own diff view reads the same repository |
| a comment | said to the agent in whichever thread the person is in | |
| approval | the person's own merge (S4). The panel has no approve control. | |
| after the sandbox is gone | the panel shows it destroyed; the exported commit, and a pull request if pushed, remain. (v22) Between the platform's acknowledgement of a destroy and its teardown, which can be minutes, rlocal's own word for the sandbox is "destroying" (0.7) | |

A review is of a commit id.

### S7 Resume: "carry on from yesterday"

| Beat | Through B | Through A |
|---|---|---|
| the sandbox is still running | the thread continues; `railway_status`: R | the environment reconnects (9 to 14 s `[measured-S]`); its threads are there |
| it idled out overnight (the usual case) | the first call returns the idled-out message (4.6), which says the data is gone; the user says resume | the host shows the environment disconnected `[unverified]`; `railway_status` from the user's machine gives the same message |
| resume from the capture | "resuming `<name>` from its capture of `<time>`: code, uncommitted changes, build cache; data is a fresh fork" | the same, then `railway_open`: **a new environment in the host's list, the old entry dead** (5.2); that the threads saved on the disk show in it is `[unverified]` |
| ready | VM boot from the disk, fresh volume forks, the ready procedure, service start with no build, (v27) in dev mode: the first edit after a resume is an edit, not a switch (0.3; read in `applyMode`, not run). Whole resumes on record took 99.7, 106 and 127.2 s, one sample each, on the code of their day (0.8); how that splits between the platform's boot and our start is unknown | plus the warm open |
| only exported refs exist | a new sandbox seeded from them and rebuilt ((v27) each image built once, then dev mode, as at a first start; 0.2); uncommitted changes restored | the same; earlier door-A threads are not restored |

### S8 No Railway file, local: "run this here"

The workspace is the user's directory and the core runs on the user's machine. The agent's home is
there, which is door A's situation exactly: it edits natively, and the daemon's watcher, generation
and barrier are the same code. There is no second door, because there is no second machine. For
7d, the two films of S8 are the same story with the agent editing through its own tools and
through the six workspace tools on the local target; both reach the same daemon.

| Beat | The user sees | Waits for |
|---|---|---|
| "run this here" | the link resolved; the plan from the live environment | a read of the environment |
| up | services pulling, building, up | pulls and local builds: real |
| edit, verify | either tool set; (v22) the edit reaches a dev server or a restart exactly as in a sandbox, by the same daemon; `railway_check` behind the barrier, on the production image ((v27) in a production set beside the dev servers, 0.3; not run on local Docker) | the reload. Not measured on local Docker (0.8) |

### S9 Try it twelve ways: "try these approaches, keep the best"

Identical through both doors after bring-up: the agent, wherever its home is, is outside all
twelve forks and works in each through the tools.

| Beat | The user sees | Waits for |
|---|---|---|
| "fork it twelve ways" | the fork tree: (v22) twelve copies of the one sealed base, each preparing → ready; the preview says "sealed for a fork" until the last of the twelve is answered | one seal; twelve platform forks of the base, asked together, the base sealed for all twelve (5.1, fork-copies-together); ready procedures side by side |
| the agent writes each approach | `edit` in fork k, naming it; calls to different forks are pipelined | about R for all twelve from B; about 2R from A (unmeasured) |
| each is verified | `railway_sweep`: twelve rows, each with its generation | (v22) each fork's edit goes to its dev server; builds only where a change forces one; checks side by side, each (v27) in its fork's production set beside its dev servers (0.3) |
| compare | diffs between the forks' branches, already in the user's repository | none |
| "keep the fourth, and carry on" | "kept `<name>`; home is now `<name>`"; eleven destroyed with `discard` after export is verified; no captures taken | eleven verifications |
| carrying on | as S2's last two beats | |
| untouched forks | idle out by themselves: a fork no client has visited waits in `preparing` at ready step 8, which holds it for one linger and no longer (4.6; built, `26f5844`) [x1] | |

**What can be lost.**

| Event | Lost |
|---|---|
| Destroy through rlocal with export verified and no file changed since the final snapshot | No code. Destroyed with `discard`. |
| Destroy through rlocal when a file changed after the final snapshot (a native write), or export could not be verified | No code from the disk: no `discard`, so Backboard captures first. The files are listed. |
| No client attached; idle reap, or destroy from the dashboard, CLI, API or SDK | No code from the disk when the capture succeeds (7 days). In the user's repository: up to the last finished export. |
| **Any idle-out or destroy: the data** | **The sandbox's volumes are discarded with it.** A capture is of the disk only. A kept winner's migrated data, or the state S5 reproduced, is gone at the first idle-out; resume gives a fresh fork of the environment as it is now. To keep data: `railway_save data=true` (offered in the result of every `keep`), which checkpoints the volumes too; or `hold`. |
| Work that began inside the VM with no session and no client, and the sandbox was reaped at its idle timeout | The running process. Its files are in the capture. |
| The teardown prepare did not finish | The capture is still taken, flagged with the skipped steps; uncommitted files are on it as files. |
| No capture: the machine was not running; the capture failed or passed its limit; the checkpoint lock was not free in 60 s; it was evicted or expired; `discard` without verification | Changes after the last finished export. |
| Environment deleted | The capture too `[code]`. What was exported remains. |
| Any case | Ignored files; untracked secret-named files (named in every export result); a door-A thread history when the disk is not what is resumed. |

## 9. What changes, by layer

### 9.1 Backboard (generic, with one exception: item 8)

Items 1 to 7 know nothing of rlocal. **Item 8 is the exception, and it is a crossing of a
boundary** [s8] (directive 7): the hosted workspace tools know the daemon's routes, where its
socket's record lives in the sandbox, and the command of its counted session. Section 14 says
what `docs/ARCHITECTURE.md` must gain for it; that document has it since `4a43eae`.

1. **Disk-only checkpoint** (`includeVolumes: false`): written, uncommitted `[code]`; to land.
2. **`Sandbox.name` exposed**: optional on `SandboxCreateInput`, written to the existing column,
   returned on the type; a partial unique index on `(environmentId, name)` for live, named rows.
3. **Capture on teardown.** `sandboxCreate` takes `captureOnTeardown: true`, a boolean on the row;
   no command text is stored. In `teardownSandbox`, when set, the machine is running and the caller
   did not pass `discard`: (a) if `/etc/sandbox/pre-teardown` exists in the sandbox, run it with a
   30 s limit; its outcome (`ok`, `failed`, `timed out`, `absent`) is recorded and decides nothing;
   (b) take the per-source checkpoint lock (up to its 60 s) and a disk-only checkpoint with a 120 s
   limit under the key `teardown.<sandbox id>`, recording the sandbox's id and name; (c) tear down
   as today. No lock in time, or a failed or late capture: no capture, said in the wide event;
   teardown proceeds. Added time is at most 210 s, inside the activity's unchanged 10 minutes
   `[code]`. A fork does not inherit the setting; it is passed again.
4. **`discard: true` on `sandboxDestroy`** skips the capture.
5. **Retention, cap, eviction.** A capture expires after 7 days (`expiresAt`, swept on a
   schedule), does not count toward `maxCheckpointsPerEnvironment`, and has its own cap of 50 per
   environment, oldest replaced. Why that is safe enough: a capture is taken only for a teardown no
   client declared safe, so routine destroys take and evict none; losing a needed capture takes
   more than 50 unattended teardowns in one environment within 7 days; an eviction is named in the
   wide event, and `status` shows the count from 40 upward. Renaming a capture makes it an ordinary
   checkpoint under the plan's limit.
6. Environment deletion takes no capture: it would be deleted with the environment.
7. **`controllers/sandboxes/CLAUDE.md` updated in the same change**: the boolean (an instruction,
   not VM state), the pre-teardown file convention, the 210 s bound, the lock interaction.

8. **The six workspace tools on the hosted MCP** (production-home-3; 16.0): `sandbox-read`,
   `sandbox-search`, `sandbox-list`, `sandbox-edit`, `sandbox-write`, `sandbox-run` on the `http`
   surface behind a flag, each call one request to the daemon over a stream the process holds
   per sandbox. A prototype of it is on the monorepo's branch (`road-to-glory` (the owner's working branch), at `97c39b5619` `[code-16]`; first read at `96122e539c` `[code-11]`); 16.0
   says what it does, what is measured and what is not proven. This is the one place where this
   layer knows of the daemon's routes; items 1 to 7 stay generic. **Work this item still
   holds** [s3]: the default transport made the held one, and the per-call exec removed ((v27) the second is not done: 16.0 says the exec per request is still in the code behind it); `hash`
   required on an edit of an existing file, and the give-up words (7.2, 16.0), all three of
   which are built and on the branch since it moved to `97c39b5619` (`c3553e93c6`,
   `04c57fe1c2`) `[code-15]`; and **the
   session**: the hosted connector saying `session: false` beside a reply and the transport
   starting the counted session on it, which is built (monorepo `f33b97b5bb`, unit-tested, on
   the branch since `97c39b5619`; no live run recorded) `[code-15]`, and the
   hosted create starting the session in the first place, which is not built anywhere.

Not added: any session, batch or file API. A stream held by a Backboard process is not a session
(16.0): nothing a call depends on is kept in it. Removed: the uncommitted `sandboxExecBatch`.

### 9.2 rlocal client (`src/`, user's machine)

Everything in this layer is a **stand-in for** something else: Railway's hosted MCP server, the
Railway CLI, or a capability the sandbox does not have yet. Section 16 has the table. It is built
as listed here regardless, because this is what can be run on raildev.

Added: the SDK-based connection and held stream; the attached-client loop (export under the
target's lock, the relay, starting `rlocal-alive`, `ship`); seed by bundle ((v27) v21 wrote "seed and import by bundle with submodules and LFS": submodules are not carried and are warned about, LFS is unknown, 0.1; and no import after the create is built, 7.3); refs without a
remote; verified destroy with `discard`; resume; names through Backboard; `open` (door A: prepare,
launch, forward, pair; (v27) the forward is not built, 16.2).

**(v22) What was deleted, and what was not.** Build step 12 has happened (decision
workspace-is-the-only-path). Deleted: the follower's process and every start of one; the
watcher of `rlocal up --watch`; the whole-tree upload of the project; the project's sync
manifest; the switches back (`RLOCAL_WORKSPACE`, `RAILWAY_MCP_WORKSPACE`); the local-edit
tools and words. Not deleted, though v21 listed them: `treeDifference` and `shipChanges`
(dead for a sandbox; owed), the spawn of `railway sandbox exec` for the bring-up, and the
checkout's records (kept as pointers). 0.1 and 0.7 give each with its file.

### 9.3 In-sandbox runtime: the core (`src/`, in the VM and on the local machine)

Added to the apply server: watcher, generation, barrier, lock with `failed`, work-in-progress
commits, bundles, once-claims, manifest, `edit`; the connector with upstream requests; seal and
unseal; the ready procedure; `rlocal wait`; `rlocal alive` and the work-in-hand table (step 6; 4.6 says what of it is
built); the router's
wait for requests from inside the VM and, from v8, for requests to the public address from a
client that is not a browser (4.2); workload containers with restart policy `no`, restarted by
the daemon; the hand-over note; `/etc/sandbox/pre-teardown`; the `/root/.profile` guard at create. `rlocal up` builds from the workspace instead of receiving a tree. The local
follower is replaced by the daemon's watcher. **(v22)** Added since: the dev loop of 0.2 and 0.3 (`src/dev-mode.ts`, `src/dev-command.ts`, `src/launch.ts`), one daemon per workspace and the plan that follows `up` (0.4). (v27) And since: the production set beside the dev servers (`src/beside.ts`, 0.3) and the named look (`LOOKS`, `src/docker.ts`, 0.13). The changes document is computed from the sandbox's
git.

### 9.4 MCP server (`mcp/`)

**This server is a stand-in** [s10], like the client of 9.2: for Railway's hosted MCP server
(16.0, 16.2), whose workspace tools are `sandbox-*`, name an environment and a sandbox on every
call, and have no `fork` and no `home`. It is built as listed here because it is what runs on
raildev.

Runs in either home. Added: the six workspace tools, each taking a sandbox by name or id, a fork,
or the local target; when the server runs in a sandbox, "home" resolves to the local daemon and
everything else to the relay. `railway_open`; `railway_ship`. `railway_run` gains `where`, `edit`, `check`,
`once`, `rerun`. `railway_fork` reports each fork's branch and state. `railway_sweep` takes a
command per fork; **since `90eadb8`** (`[code-21]`; unit; not seen live) it tries its measure once in the base
before any fork is made, and if the measure does not run no fork is made and the answer is its error (where the
base cannot be asked it is tried in one fork first); a fork in which no candidate ran and no edit was made is
left unused and the next sweep takes it and says "reused", unless its code is no longer at the base's
generation, in which case it is named and not reused. Why, by the commit's own account of door B's try-it-n-ways story, run 1
(`20b4ae9`; its report, `test/reports/s9-door-b.json`, reads 46 of 50, not green): a measure with wrong SQL
made four forks and ran nothing, and the corrected sweep made four more.
**Seen live once** (door B, the same story, run 2, `e16e27e`, 51 of 51, green, tools at `90eadb8`; the probe
owner's report and `docs/speed/probe.md`, read): the sweep said "sweep-03 reused, sweep-05 reused, sweep-01
reused, sweep-02 reused ... No fork was made by this call". The measure ran the first time, so "no fork is made
when the measure does not run" was not exercised. **Two findings of that run, open with the tools' owner**:
(a) the first `railway_sweep` was refused, "There are 4 candidates and only 0 forks that are ready and unused.
Make 4 more with railway_fork", where in run 1 a sweep made the forks it lacked; whether a sweep makes its
forks or asks for them is not stated as a rule anywhere; (b) the cleanup destroyed four sandbox ids that had
been in the checkout's record during the turn and are named in no tool result the report keeps; whether they
were alive at the cleanup is not known. A separate report of that hour, `test/reports/strays.json`, lists
two live sandboxes left in a fixture environment; whose they are was not read. `railway_down` reports what is exported; `keep=` moves home to the kept fork and offers
`save data=true`; `discard=`. `railway_status`
carries the local-change note, a hold's end, captures near the cap, verified-versus-merged; `run`
and `check` carry the local-change note. Instructions and skill say one thing per home: "your
workspace is `<where>`; reach any other sandbox through the tools". Deleted: `editInFlight`
wording; the second record of the slice; "edit in your own checkout".

### 9.5 Panel

(v27) As merged, the panel reads the public summaries and holds no token: it shows counts (0.6). Reading branch, commit, base and diff from the full documents with the stack's token has been seen live once, by the panel's builder, and is uncommitted in the monorepo (decision dashboard-bridge-sends-an-origin). v21 said it here in the present: Reads branch, commit, base and diff from the full documents with the stack's token (`75706c2`).
The MCP server reads the token over its stream. For the panel the proposal is one exec with the
shell token it already mints; that it can is `[unverified]`; rule: otherwise a Backboard query
performs that exec under the environment's access. Forks tab reads `sourceSandboxId` and `name`.
The panel stays read-only.

## 10. Failure handling

**(v23)** Re-read against the build. The first eleven rows are new: they are the failures
of the dev loop and of the one path, each built where 0.1 to 0.4 say. Rows below them that
the build changed carry a "(v23)" note.

| Failure | What happens |
|---|---|
| (v23) A save breaks a service's dev server | Known at once: the edit's own reply is the failure, with the server's last lines. `/state` keeps it (`modes[service].failed`). The next edit clears it (0.2). |
| (v23) A dev server watches and prints nothing after a save | "not confirmed": nothing is restarted while the service is healthy. If it is not healthy, or has exited, it is restarted. (v25) If it was not healthy at the bound and then is, its reload line is watched for until 5 s after the write before "not confirmed" is said (0.2). A runtime's own watch form (`node --watch` and the like) is restarted after a shorter wait, because it follows only what it imports (0.2; `syncEdit`, `src/dev-mode.ts`). |
| (v23) A found dev command does not come up | Given up when it exits, prints an error and does not answer, or has not answered in 30 s. The service runs as "restarts on edit". The reason and the command's last lines are kept for whoever chooses another (0.2). |
| (v23) The `launch` program is missing or fails | No second rule set. rlocal's watch form of the declared start command if there is one, else "restarts on edit". The reason is said once (0.2). |
| (v23) An edit arrives while the production image is building in the background | The build is stopped. It is asked for again when edits go quiet (0.3). |
| (v23) The production image cannot be built or started when a check asks for it | The check does not run. Its answer is that failure, and nothing is verified (`promote`, `src/workspace-server.ts`). |
| (v23) A generation failed and a command is asked | The command runs against what ran before the failed edit, and says so first. Refused: a check, and a command in a service that is itself down (0.2). |
| (v23) A second daemon starts on the same workspace | It finds the lock held by a live daemon from the same code and exits. From newer code, it tells the old one to go, waits, and takes the lock (0.4). |
| (v23) An `up` applies a different plan while the daemon runs | The daemon loads that plan and sorts later edits against it. It is not restarted (0.4). |
| (v23) A start from a directory a sandbox cannot be seeded from; a sandbox command aimed at the production platform; `rlocal up --watch` | Refused in words, before anything is created. Nothing falls back (0.1). |
| (v27) The size asked for cannot be had | Asked once more after a failed boot. If there is no room: asked once at small (2 vCPU / 2 GB), and said. If small has no room either, or small was what was asked: the start is refused in words, with what to do, and nothing smaller is asked (`smallerAfterNoRoom`, `noRoomError`, `src/sandbox.ts`). The platform's default size only with `RLOCAL_SANDBOX_SIZE=default` (0.5). v23's row said "then the platform's default size"; that was wrong at v26. |
| (v27) An edit arrives while a check is building or starting its production set | The build or the start is stopped and the check answers "superseded by an edit": ask again. No set is left up. A set that is up is taken down after the edit's own sync; the edit does not wait for it (0.3). |
| Client crashes mid-export | The target is unchanged: the SHA-256 or the fetch rejects an incomplete bundle, and `--atomic` updates all refs or none `[ran]`. The next export starts from the target's tips. |
| The host sits open, idle | No work in hand: `rlocal alive` exits after one linger. The sandbox idles out; Backboard prepares, captures, destroys. The next call says so and offers resume. This is the person reading the answer, too (4.6, "the person who is slow to answer"): nothing detects a person attached, and after the resume the host shows a new environment and a dead old entry (5.2). |
| The user's laptop sleeps while a door-A agent is mid-turn | **Where an outside client started the counted session and it is still running** [v1]: the turn, the host's server and `rlocal alive` are in the VM and carry on, the turn counting as work for at most two hours from its request (4.6; two hours, built since `dea8f64`; run once with the door gone, gate 6c's rerun). The sandbox stays. Export and relayed tools wait. On waking, the door reconnects and export catches up. **Where the session had ended before the turn began, nothing holds it: the row "the door-A process on the user's machine exits", below.** |
| The teardown prepare hangs or fails; the daemon is hung | Cut at 30 s. The capture is taken anyway and flagged. A prepare cut anywhere, or whose container step or sync failed, leaves no manifest, so its resume reads a crash image (4.4, 5.3 point 6; `689b5fe`; unit). |
| A resume from a teardown capture whose manifest is not its own, or with a file newer than its mark | A crash image, whole or for that tree (capture-one-take; 5.3 point 6): rlocal's tree sent again, the workspace kept only if `git fsck` finds it whole and else taken from the export, and said. Unit only; the vouched case seen live twice. |
| The platform ends a sandbox as FAILED, or every process in the guest dies | **Seen live** (4.4; `seal-freeze-live.json`): a FAILED sandbox keeps no capture, so there is nothing to resume; a guest whose processes are all dead stays listed RUNNING with exec answering and 502 outside, and nothing restarts. Both are the platform's (16.7). What holds the work then is the exported branch and its snapshot ref. |
| Backboard restarts | It holds no session. Token mint and heartbeat are retried. In the production home (16.0) the streams that process held go with it and nothing else does: the next call, on whichever process takes it, opens a stream. A call that was in flight in the process that died is not answered; 16.0 says what its caller can and cannot assume. |
| The connection drops, or tcp-proxy restarts | A new connector to the same daemon; unanswered requests are resent by id; stored replies are returned. Through door A the host's own tunnel reconnects by its own means `[unverified]`; the workspace is unaffected. |
| The door-A process on the user's machine exits | No export and no relay until it is back (6.3). The agent in the sandbox keeps its home and the sandbox lives while it has work in hand **and a counted session an outside client started is running**; with none for one linger it idles out and is captured. **Run once with a turn in flight, and it FAILED** [v1] (gate 6c; 6.7, item 11): the session had ended nine seconds before the turn began, and the sandbox was reaped mid-turn 6 min 41 s later. Failed as built until 4.6's decision is built and W17 (b) passes. |
| Two clients on one machine attach to one sandbox | One holds the target's export lock and exports and answers the relay; the other does neither. |
| The daemon crashes or is replaced by new code | The next caller starts it; generation, lock and claims are on disk; an interrupted build runs again; an `edit` either renamed its files or did not. (v23) A daemon whose own source changed starts its replacement itself (`docs/ARCHITECTURE.md` 3.3). Only one holds the workspace at a time (0.4). The dev-mode choices are on disk too (`dev.json`). |
| Two callers edit one file; a native write races an `edit` | The later `edit` carries a stale hash and is refused, told to read the file, and given no hash: **true of an edit that carries the hash its caller read, which every edit of an existing file must (7.2)**. The rule is built in the daemon (`9950aa0`) and the stand-in (`2850922`) and not run live; the daemon's stale refusal gives no hash since `65252e5` [t3] [u1]. |
| Two callers, one runs | The barrier waits for the generation current at its flush; the reply names it. |
| A branch in the sandbox is named `wip`, `old`, `foo.1` or `wip/main` | Exported like any branch; snapshots and old tips are outside the branch namespace `[ran]`. |
| A branch is deleted or renamed in the sandbox, to a name that is a prefix of the old one or the reverse | Its exported ref is moved under `old/` before the fetch; export carries on `[ran]`. |
| The base moved between verification and "merge it" | The merge is refused before it happens, with the differing paths and the way to verify again. |
| A service dies while the daemon is being replaced | The daemon reconciles on start and applies that service's restart policy. |
| A fork is requested mid-write, mid-commit, mid-build | The seal waits, then (v25) takes the production set down, promotes nothing (0.3), and freezes the workload, or stops it as the fall-back (4.4); if it cannot, no fork is made. A native write or commit during the capture is reported by the fork. |
| A copy is made while a door-A turn is in flight (always so for a fork asked for from inside; also a save or capture taken mid-turn), and a host's server then starts on the copy | Decided (copy-settle, copy-settle-2; 5.2): one settle step, at the daemon's start, first in ready and from the login profile, removes the carried identity and sets the carried turn aside, so a host in the host list continues nothing **once that step has run**. **Every copy gets a new identity, a resume included** (copy-identity). **Not claimed** (5.2, eight cases): among them a host started through no login shell before any daemon started there; a host found already running when the settle first runs (left unsettled, and said so); a sandbox rlocal did not make; a host or version with no entry. **As built (`a0b30df`, `5527531`): the step runs at the daemon's start, first in ready and as the first line of the login files, and is restored with no `/host`. With the daemon doing the settle it was seen once, inside gate 6c's rerun (`/state` `carried` listed the identity and the turns as cleared); W24's legs are not run.** With nothing settled, T3's server on a fork cancelled the carried run and started a continuation by itself, and the turn ran again with nobody asking (6.7, item 4); with the settle done by a stand-in from outside, it did not (5.2). A stated hazard until W24's legs pass. Reaching a copy through the tools, with no host's server started there, runs nothing. |
| A ready step cannot be completed | `failed`: listed, serving nothing and running nothing **of the daemon's own routes and services**, destroyable only. The source is unaffected. That does not bind a host's launcher: the settle is step 0 so that a copy that fails later is already settled; one on which the settle itself could not run is not claimed (5.2). |
| The client dies between the platform fork and ready | The fork stays `preparing`; the next caller completes it; untouched, it idles out. A host's server started on it meanwhile meets a disk the daemon settled at its own start (5.2; built, `a0b30df`; not run live) [x1]. An `rlocal up` run there completes the procedure itself (5.2). |
| (v23) Ready ended and the caller's own `up` has not | The daemon is `down`, "waiting for the caller's up": `/wait`, `/run` and the router hold. If the caller died, the daemon clears it itself (5.5, not-ready-until-the-callers-up-ends). |
| A copy that nobody makes ready | It stays `preparing`: every route but `/state` and `/ready` answers 503 with the step. `rlocal up` there asks for the procedure before it applies (`98764be`). With no client and no `up`, it idles out, captured, still `preparing`. |
| A disk comes up open that is a copy (a save made by a tree older than `a528066`, or a disk no daemon ever started on) | Closed from both sides (copy-always-preparing, ready-data-unknown, guard-at-start; 5.2). Every save writes the manifest, so a copy of it comes up `preparing` (read live, run 29), and a daemon names its own sandbox in the manifest at its first start, so a capture of a never-saved sandbox does too (`30c42d6`; unit, not seen live). And the daemon installs the guard at its own start and starts no carried container before it is verified; what it left is `/state.notStarted` (the gate seen live as built before guard-at-start; guard-at-start itself unit only). An automatic template with no manifest is deleted at its start and the bring-up goes on from nothing (seen, run 24). |
| The guard cannot be installed | Nothing found on the disk is started. The daemon asks again by itself, 10 s apart for a minute and then once a minute; the first asking that holds releases what was held; a successor daemon takes what was held as due. `/state.guard` and `/state.notStarted` say it (5.2; `dc8f273`, `47e3f94`, `e7f683e`). Held and said: seen live. The retry and the release by the daemon itself: unit only. |
| Nobody can tell whether a copy's data is the same | `unknown`: once-claims stand, the step, `/state.data` and the tools say so, and a `once` command runs again only when named (5.2, 4.5; ready-data-unknown; unit only). |
| A checked save cannot be given its name | The earlier save of that name is put back, or kept under its aside name and said; the new one stays unchecked-named and cannot be started from (5.3 point 5; named-save-never-neither; unit only). Whether an earlier save stands under the name is asked of the platform's list first (`362b526`); if the list cannot be read nothing is renamed. The rule rests on one platform string in one race only (`Sandbox checkpoint not found`, a save listed and then gone). **No named save has gone through this path live.** |
| A check fails after an earlier check of the same tree passed | The pass is withdrawn: the record is the last check's answer. Ship refuses and says the last check failed and when (6.5; verified-is-the-last-check; unit only). |
| A check is asked again after a command ran or a container died, started or restarted | It is a real run, never an answer from the record (6.5; unit only). (v23) Also once an agent host has exited since the record, and when a container that existed at the record is gone (record-limits-named). A container whose own probe passed since a thaw is not counted as changed (5.5). Since `d6f573c` (unit only) also when any workload container is not healthy now by Docker's word, and always in a sandbox with an agent host registered. A stated limit: a command run beside the daemon where no host is registered is not seen; ship still merges only the verified tree. |
| A ship is asked of a copy in which no check has run | Refused: the record is its source's, said as "verified in <source> at <time>, not here"; a copy checks for itself first (6.5; unit only). |
| A fork request the platform never answers | Counted as taken, so the base's after-check and unseal are not held up; the copy, if the platform makes one, is never handed over and is a sandbox left behind (5.1). The sweep counts them. |
| A check is asked of a sandbox that cannot be reached, then a ship | The ship reads this machine's copy of the daemon's record and says that is what it read (6.5; unit only). (v23) Such a ship pushes and names the pull request and never merges (file-copy-never-merges; `mcp/server.ts`). Nothing but the daemon's own run of a check ever makes a record. |
| The workload does not start after an unseal | The daemon tries again after 10 s and 60 s and says it in `/state.startFailed`; it is never refused as "not running here any more" (4.4; found live as a base down after every fork, fixed in `b5fc2e3`, seen live after). After the last try it stays down with the reason until something changes. |
| A seal waits on a build or a command | `/state.sealing` says what it waits for; at ten minutes, or the caller's bound, the seal is given up and the workspace reopens with the reason (4.4; unit; the words seen live in run 29). |
| An automatic save is asked for while the daemon builds | The daemon answers that it holds nothing and why; the save is put off and asked again (5.3; seen live, run 29: refused three times, given on the fourth). |
| A save or a fork is taken while something is writing | The copy can hold a file's name without its contents (5.3; seen, 3,637 empty files). Decided (save-vouched) and built (5.3): the save is checked after the platform's acknowledgement and deleted if a vouched tree moved, and has its name only after that check; a fork owes the same pair; a start checks first; an automatic template that fails is deleted, a named save that fails is refused and kept. Seen live for a named save, an automatic save and a fork (runs 24 to 29). A home's live-written state is not vouched: the settle checks it on the copy. A teardown capture gets detection only, and its manifest must be its own (capture-one-take). Since `396f892` n forks are n copies of the one sealed base with one after-check, and the check removes the manifest from the source (5.1, 5.3). |
| (v23) A take's seal runs out before the take ends | The take is never vouched. Its copies are destroyed; a named save is removed (5.5, holds-and-seals-apart). |
| (v23) A copy's filesystem is called damaged by the kernel | Refused in those words. Never recovered (5.5). |
| A daemon is replaced while the workspace is sealed | The successor reads the lock from disk before it listens and comes back sealed; frozen containers stay frozen (4.3). A seal caught half-way is not a seal: the workspace opens and says the seal was interrupted. |
| A store cannot be made durable for a freezing seal, or a service with a volume is not a store | The whole workload is stopped cleanly instead; the reply and `/state` say so (4.4). The freeze is the default since `dc8f273`; the tests read the plan last applied. |
| The daemon is killed while the workload is frozen | The containers stay paused; the successor reads the lock as sealed and frozen and the unseal thaws them (4.4; seen live once, data equal). |
| A disk carries a daemon record, a session file or a dead container from another machine | Not believed: the record must answer as this daemon, the file must name this sandbox, the container is removed and created again (5.2). |
| The machine is too small for the build | A warning, never a refusal; `/state` says the machine's state while a build is in hand (4.1). A home under 4 GB with a host registered is said to be under the floor. |
| The machine's processes are restarted | **Nothing of a home comes back by itself** (16.7). When a client starts the session, the daemon starts the exited services, same containers and data, no apply. A host's server is started by nobody; its open turn is listed in `/state` `orphanedTurns` and is not work. |
| A sandbox is dead and the tools are asked why | **The platform gives no reason** (16.7). The tools say that it is gone and what holds its work: the capture, the branch, and the snapshot ref for uncommitted work (5.3). |
| Destroy races an edit | `closing` first: an earlier request is in the final export, a later one is refused; a native write after the final snapshot means no `discard`, so the disk is captured. |
| The connection drops during a migration | The durable session keeps running; a retry reattaches or returns the result; after a machine death the claim reads "started, outcome unknown" and nothing reruns unasked. |
| The seed or an import is interrupted | The SHA-256 or the fetch fails; nothing was fetched; create fails cleanly, an import is retried. |

(v29) **Four failures the third code round changed**, each given in 0.3 with its code:
a plan handed to the daemon takes down the set of the plan before, and that plan's
check record no longer answers; a set with a service that is not healthy is kept and
checked, and the check fails and verifies nothing; a set that cannot start still asks
isolation of what is running; a service whose reference is off in the slice fails its
start after 30 s of failing answers, and the line names the reference. One more is in
0.13: a page that fails after a check is a failed check, and a page that was only slow
is listed and not failed.

(v30) **Failures the fourth code round changed**, each given in section 0 with its code.
A commit that cannot build, started from a template, fails at its build; it no longer
comes up ready on an image built from other code (0.17). A check fails a code service
whose image is not built from the workspace as it is, or of which that cannot be told
(0.3). An automatic save from such a sandbox saves nothing and says why (0.17). A
router that has not taken up its new file within 15 s is said, and the apply goes on;
the feed asks no front page of it for up to 20 s (0.6). An edit made under a save's
hold is said to be written and not building (0.17).

## 11. Invariants, each with the test that proves it

Through v10 this section opened "None of these tests exists yet". That stopped being true as the
build went on. **Which exist, by a search of this repository's `test/` for tests whose names
carry the invariant's number** (`grep` of the test titles at commit `d78c1e2`, plus the tree as
it stood; `[unit-11]`: found by name, not run for this revision, and a name is not proof that
every leg in the table's last column is covered):

| | Invariants | Where |
|---|---|---|
| A unit test named for it exists | W1, W2 (legs a to f), W3, W5, W6, W8, W12, W13, W15, W17 (the daemon's rule, the session, the other rows, the host's processes, the returning user, and h), W21 (both halves), W22, W23 | `test/workspace.test.ts` (W2, W3's daemon half, W6, W8, W12, W17, W21, W22, among its 34 so named), `test/export.test.ts` (W3, W5), `test/seed.test.ts` (W1, W5), `test/sandbox.test.ts` and `test/connection.test.ts` (one each; W17 h is the connection's), `test/mcp/inside.test.ts` (one title, which names W15 for the relay's one message up per call), `test/mcp/ship.test.ts` (W23) |
| No unit test named for it was found | W4, W7, W9, W14, W16, W18, W19, W20, W24 | W4 is Backboard's and its tests would be in the monorepo, which was not searched for it. W14's test is "the test of `75706c2`", which may exist under another name. **W9's subject is tested here without the number** [s10]: `test/workspace.test.ts`, "once: a command already started is never started again" `[reviewer]`; and the hosted-tool file in the monorepo has its own (16.0). W25 is new in v12 and has no test. |
| Named in a live harness, which is not a unit test and whose runs are not recorded here | W7, W13, W17 (`test/harness/workspace.ts`); W21 (`test/mcp/inside-live.ts`) | **The W17 leg in `test/harness/workspace.ts` is in the working tree only, uncommitted** [s4]; the file at `d78c1e2`, `8737eb7` and `7c0d4d8` has no mention of W17 `[reviewer]`. |

The "Live" legs of every row are a separate matter: (v27: a few are since, and each row says which: W23, W17 and W7 for example) none was recorded as passed in anything this
writer read, and 4.6 and 16.0 say which have been run once by their builders. "Live" needs
raildev; the rest run under `npm test` against the
daemon on the local machine, which is the same code. **Every core test is run through both doors'
kinds of change**: through `edit`, by writing the file directly as a door-A agent does, and both
at once; the results must be the same.

| # | Invariant | Owner | Test that fails when it is broken |
|---|---|---|---|
| W1 | After creation nothing outside overwrites the working tree. | daemon | Import a bundle whose branch conflicts with uncommitted work: tree and index byte-identical before and after. |
| W2 | No core result reflects code older than the generation current when asked; every result states its generation. **(v22)** "Applied" is live by a reload, a restart or a build (4.2); the rule is the same for all three. **And live is never called verified**: `verified` is written only by a check that ran on the production image, (v25) in a set beside the dev servers, and names the images and the set (0.3). | daemon | (v22) For the dev loop: `test/dev-mode.test.ts` ("an edit is live when the dev server's own reload is seen in its output after the write and it is healthy; never before"; "a broken save is known as fast as a good one"; found by name, not run for this revision). (a) run immediately after a change, builds slowed, 1,000 times: reply's generation ≥ the change's (also tests the sentinel's ordering). (b) Ten changes in a row: the last build is of the tenth; fewer than ten complete. (c) A run that writes a file reports a new generation. (d) Two callers. (e) A failed build returns the failure. (f) A flush raises no generation and is in no snapshot. |
| W3 | Work up to the last finished export is in the target; rlocal passes `discard` only after verifying. | client, daemon | Kill the client at each step of an export, 100 times: the target is always a complete earlier or later state. An `edit` just before and just after `closing`. A native write after the final snapshot: destroy is sent without `discard`. Branches named `wip`, `wip/main`, `old`, `foo.1` and `rlocal/x` in the sandbox: all exported, snapshots intact. After an export: `wip/main` deleted and `wip` created; `fix` renamed to `fix/login`; `feat/login` renamed to `feat`; a branch deleted: each next export succeeds and the old tip is under `old/`. Two clients on one target: one exporter. |
| W4 | A destroy without `discard` captures the disk first, whatever the prepare does. | Backboard | Unit: idle path; explicit destroy; `discard`; prepare ok, failing, hanging, absent (a capture in all four, outcome recorded); capture failure; lock held; expiry; cap and eviction; added time ≤ 210 s. Live: kill the client, let a short idle timer fire, boot the capture, find the uncommitted file. |
| W5 | An untracked secret-named file is in no snapshot and no exported object, and is named. | daemon, client | An untracked `.env` in the checkout at seed and one created in the sandbox: no exported ref reaches either blob; both are named in the result. |
| W6 | A copied disk serves nothing and runs nothing **of the daemon's own routes and services** until it is on its own branch behind a verified guard (it does not bind a host's launcher: 5.2); an impossible step ends in `failed`. **And it holds nothing carried once the settle has run** (5.2), which is before the daemon listens: no hold, no host registration, no carried run's pid, no dead session pid, no listed host's identity or in-flight turn from its source. | daemon | Client withheld: no container, all requests refused. A copy of a source with a 240-minute hold, a registered host pid and a live session pid: after ready, `/state` shows none of the three and the copy idles out as an untouched fork does (built in ready at `9950aa0`, unit-tested, not run live). **The same with no `/ready` sent: the daemon started on the copy and nothing else. The same on a copy made to fail at step 1 and at step 2: already settled.** (Both built since `a0b30df`, the settle being first; neither run as a leg.) **And no carried container starts in a boot whose guard is not verified** (copy-always-preparing; built, `0b382d0`, `a528066`): a start from an automatic template whose source had an app with policy `on-failure`, the daemon started first: the copy reads `preparing`, no container is started before the guard is verified, and the supervisor's own start is asserted to have started none. The copy reading `preparing` was seen live (run 29); the rest of the leg is unit only and has not been run. **The round-18 reviewer's required leg, and where it stands**: (i) a service killed in a real sandbox is restarted by its policy, the gate passing there: seen live, on the gate as built before guard-at-start (`seal-freeze-live.json`, second slot); held with the reason while the guard could not be installed, and started by a successor after the fix: seen live in the same run. (ii) guard-at-start itself (`dc8f273`): `/state.guard` reads verified at a daemon's start in a real sandbox before any container is started; with the guard made to fail, the daemon's own retry installs it and releases what was held (`47e3f94`); **unit only, not run**. (iii) on a disk that comes up open nothing starts before the guard: not run. **And every copy of a disk a daemon ran on is `preparing`** (`30c42d6`): a sandbox started from nothing, never saved or forked, destroyed with its capture, resumed: the lock reads `preparing` before `/ready`; unit only, not run. **Weaker meanwhile** (d4): "every copy" does not hold for a copy taken while the daemon's write of its id has failed; `/state.manifestUnnamed` says so and the write is tried again at every settle (`41e0b34`; unit). The leg: the manifest made unwritable at a daemon's first start: `/state` says it; made writable, the next apply names it. Not run. And the guard is asked for the plan last applied (`41e0b34`; unit): a host attached by an edit, the daemon restarted: the host is let through with no apply. Not run. A run in flight on the source reads "unknown" on the copy, not "running", with a live process of that pid present. Kill after each step: the next caller completes. Stale `index.lock`: succeeds. Corrupt repository; guard cannot be installed: `failed`. HEAD moved after seal: succeeds, reported. |
| W7 | A fork's data matches the code applied at the seal. **Under the stopping seal the database starts from a clean shutdown; under the freezing seal it starts by recovery with nothing to replay** (seal-freeze-2). | daemon | Live: write database and workspace in a loop, fork, compare the fork's last row with its last file. **By the stop**: the database starts without recovery. **By the freeze**: every row committed before the seal's reply is in the fork, the store's log says it recovered and that the redo was empty, and rows and checksums equal the base's at the seal; the same for five forks of one frozen base; a service with a volume that is not a known store: the seal's reply says it fell back to the stop (built, `7eabb17`, unit). **The three runs that made the freeze the default are in** (seal-freeze-3; `test/reports/seal-freeze-live.json`; 4.4): a named save under the freeze and a start from it, the daemon killed while frozen, five forks of one frozen base, rows and checksums equal in each and Postgres started by recovery. They were driven by hand, not by the harness's legs, with the freeze behind its old switch. Not run: the loop-writing leg as written here; the stop-fallback for a service with a volume, live; the freeze as the default with no switch. **So the freeze as the default is decided, not shown** (d1 of round 19): it is called shown when the first default-freeze sweep has the ten conditions of 4.4 in its report, six by the sweep harness and four in the daemon owner's live slot; until the first six are in, this leg is "seen by hand behind the old switch". (v27) Six are in: conditions 1, 2, 3, 5, 6 and 7, by run 30-A with no switch set; 4, 8, 9 and 10 are owed (4.4). |
| W8 | A stale `edit` is refused, never merged; no reader sees half a file. | daemon | Two clients, same base hash: one succeeds. A native write between read and `edit`: refused. 1,000 edits under a looping reader. Named cases: CRLF and `.gitattributes`, modes, symlinks, a file over the cap, paths outside the workspace, a deleted file, a case-only rename. **Every caller, by decision (7.2), and the hash is the caller's:** a replace, a rename, a delete and an overwrite of an existing file with no hash: each refused, **with no hash in the refusal** and told to read the file [u1] (built in the daemon and both homes, 7.2); a create of a file that exists: refused. **A stale edit is refused with no hash too:** refused, the offered text carries none, and the third call cannot be made without a read. **The repeat:** one replace whose new text contains its old, sent twice with the hash the caller read: the second is refused as stale and the file is changed once. **In both homes alike:** the same two legs through the hosted `sandbox-edit` and through the prototype's `railway_edit`, each on a file its thread never read (refused, and no read is made inside the call) and each sent twice (changed once). **A sweep** [u7]: each candidate's edit carries the base's hash as the agent read it; against a new fork it applies, against a fork edited since it is stale. **Where it stands** (7.2): the rule is built in the daemon (`9950aa0`), in the prototype's server (`2850922`) and in the hosted tools (on the branch at `97c39b5619`); the refusal with no hash is built in all three (`65252e5`, `f1ab050`, `97c39b5619`); **the one sentence, the daemon's [v4], is built in the daemon (`refused.message`, `dea8f64`) and printed as given by the prototype's server (`5527531`) `[code-17]`; whether the hosted tools print it was not read: the test asserts the daemon's reply carries the sentence and each home's result contains it unchanged**. Run live through the prototype's server from inside a sandbox `[measured-T]` and through the hosted tools once (16.0). |
| W9 | A `once` command runs at most once per data, never again after an unknown outcome unless named. | daemon | Live: kill the client mid-migration, retry: one run, one result, not reaped meanwhile. Unit: concurrent claims; no session and no result reports "outcome unknown"; `rerun`; another command under the same name refused; fresh data clears claims. **Whoever makes a copy ready says what its data is, else the daemon reads the disk; fresh data clears the claims whoever called (ready-says-data; 5.2; built, `4b05450`, unit). The leg: a resume from a capture without data, the client killed before `/ready`, completed by `rlocal up`: the claims are cleared. Not run. A second leg: an automatic template started on its own data with only mounted stores, completed by the last resort alone: v19 expected this to fail (the disk read fresh). Decided since (ready-data-unknown) and built (`30c42d6`, `1fd53f5`; unit): the disk reads `unknown`, the claims stand, the `once` command does not run again, and step 7, `/state.data` and the tools say unknown. Not run.** |
| W12 | No workload container starts before the guard is verified. | daemon | Unit, local Docker: a `restart: no` container that was running is not started by a Docker restart; a service configured never, on-failure with a limit, and always is restarted (or not) by the daemon accordingly; a service killed while the daemon is down is reconciled when it starts. Live: boot a fork, a save, and a teardown capture whose prepare was killed before it removed containers, with the client withheld 60 s: no workload container runs; connect; the guard precedes the first container start in the event log. **A capture as a crash image, the round-18 reviewer's second required leg** (capture-one-take; 5.3 point 6): (i) a resume from a prepared teardown capture reads as vouched: seen live twice (`seal-freeze-live.json`). (ii) a sandbox once saved, then captured with the prepare not begun: the resume finds no manifest of its own and reads a crash image; (iii) a file written into rlocal's tree and into the workspace after the prepare's mark: each tree reads a crash image, the tree is sent again, the workspace goes through `git fsck`; (iv) a prepare whose container step failed: no manifest, a crash image. (ii) to (iv) are unit only and not run. |
| W13 | **(v22)** A checkout holds pointers to its sandboxes and never the truth about one: the platform is asked before a pointer is reused, and a destroyed sandbox's entry is closed only when the platform no longer lists it (0.7). The user's git configuration is untouched. (v21 said "no sandbox fact is owned by a checkout"; the records were kept.) | client | (v22) `test/sandbox.test.ts`, "rlocal's record of a destroyed sandbox is closed only once the platform says it is gone" (named in `docs/ARCHITECTURE.md` I5; not run for this revision). And, as before: Create from one directory; attach, edit, export, destroy from an empty one by name. The target's `.git/config` byte-identical across an export. |
| W14 | The public feed serves no source or logs. | runtime | The test of `75706c2`, re-run after the changes document is computed in the sandbox. |
| W15 | Every workspace tool call is one round trip from the user's machine, and two messages by the relay from inside a sandbox. | MCP, client | Count frames per tool call in the story harness. **An edit of a file the thread has not read is one round trip too: refused, with no read inside the call** (7.2). The prototype's server made a second request there (`attachHashes`, from `7d0a000`); it is gone since `2850922`, so W15 holds in both homes again as far as the code reads. The refusal path's second read (`settleEdit`, section 10 M4 of `docs/ARCHITECTURE.md`) is the one exception already listed. |
| W16 | A story run is green only with a local-touch count of zero. | harness | Recorded per run, per door; first measured by the probe. |
| W17 | Work in hand keeps a sandbox alive without the user's machine, **where an outside client has started the counted session**; nothing else does, **and no single turn or command for more than two hours** [v1]. | daemon | Live, short idle timeout: (a) a detached `rlocal-alive` session alone holds the reaper off for three idle timeouts; (b) door A, client killed, agent mid-turn (and, separately, a ten-minute own-shell command) for longer than the idle timeout: not reaped. **Run once for a long think, and it FAILED** (gate 6c; 6.7, item 11; traced: the session had ended nine seconds before the turn was requested, and a hold renewed from inside held nothing). **FAILED as built until run again on the new code** (decisions long-think and long-think-2, 4.6), and then with these legs, which do not contradict each other: (b1) the opener started the counted session on the fork before it said open; (b2) the agent stopped mid-turn with the door gone and **no keeper and no `/keep`**: not reaped for three idle timeouts, the daemon naming the turn as its work in hand; (b3) **the bound**: the same stopped agent is work for two hours from the turn's request and not after (unit, simulated time, from the host's entry; two hours since `dea8f64`), and live on a host entry with a short bound: held up to it, then reaped after the linger; (b4) the turn ended: reaped after the linger; (b5) **an attached outside client, the session ended, and a turn then started by a route that makes no request of that client**: the daemon tells the client over its connection, the client starts the session, the sandbox is not reaped (this is gate 6c's sequence; **run once on the new code and passed, 10 of 10, with a limit: defunct children of the stopped agent were counted as work beside the turn** (4.6, item 3; `e78f922`); **it is the door's leg only** [w3]: a client with no open stream is not told, and the leg asserts for a door-B server and a hosted call that the reply to the next request is what says it); (b6) **an open host with nothing in flight, the app connected and retrying by itself: nothing is said, the session is not restarted, reaped** (leg (d), and the withdrawn forward rule asserted as absent); (b7) a request from outside by each route after the session ended: its reply carries the no-session fact; (b8) `/keep` and `/host` posted with no session running: answered that nothing holds; (b9) [v5] **a copy with a carried in-flight run and no host's server: idles out as an untouched fork does**; (b10) [v5] **a host of a version with no entry started on a copy, its carried row never closed: held no longer than the bound**; (b11) asserted as not claimed: a turn started with the session ended and no outside client: gone at the idle timeout; (c) then no work: `rlocal alive` exits after the linger, the sandbox is reaped and captured, and the next call returns the idled-out message; (d) an open host with an idle thread: reaped; (e) a `sleep` left in the agent's shell stops counting after 2 hours (unit, simulated time); (f) the time from the last work to the reap is recorded on the shortest idle timeout the plan allows and on one longer, from the session's end and from the last exec separately; it is asserted against 2.5 times the idle timeout plus the margin the first runs measured (1.95 and 2.3 for the reaper's part on a one-minute timeout), and the margin is reported; (g) work begun inside with no session and no client is reported by the next `status`. (h-hosted) the same through the hosted tools [s3]: after an idle exit a `sandbox-*` call's reply carries `session: false`, the Backboard process starts the counted session as a durable exec beside handing the reply over, and the sandbox is not reaped under a hosted call that waits 110 s nor under a command `sandbox-run` left running by name, on the shortest idle timeout (unit-tested, on the branch at `97c39b5619`, 16.0; never run live); (h) after an idle exit and before the reap, a call from outside (door B with the host left attached) is answered with `session: false` on its reply line, the connection starts the alive session on that answer with no round trip of its own, and the sandbox is not reaped while that user works (built and unit-tested, 4.6; the live leg has not been run); (i) a fork that no client visits, waiting in `preparing` at ready step 8, idles out one linger after the wait began and is captured; the same for `sealed` after its client is killed, and for `failed`; (j) a daemon killed mid-work is started again within 30 s and the sandbox is not reaped; a daemon that cannot start ends the session after one linger. At every observation the guest's session list is recorded, and the idle timeout the linger was derived from (after a resume it must be the resumed sandbox's own). |
| W18 | Submodules and LFS files arrive as they are in the checkout. **(v27) Not built, and so not held**: submodules are not carried and are named in a warning; what a project with LFS files gets is unknown (0.1). Owed; no test names W18. | client, daemon | A fixture with a nested submodule and an LFS file, network to their servers blocked: every file equals the checkout's. |
| W19 | **The core cannot tell the doors apart.** | harness | Each of the nine stories is run through both doors against the same fixture. Compared: the sequence of generations per logical edit and how each was made live (v22: a reload, a restart or a build; the mode of a service does not depend on the door), the check results, the fork states, the branch and tree exported to the user's repository. They must match; what may differ is listed per story (timings, thread location). |
| W20 | A sandbox can be handed between doors. | harness | Live: start through B, edit, open through A, read the edit, edit natively, close A, read that edit through B, check: one branch, consecutive generations, both edits in the exported tree. Both attached: a stale `edit` is refused, **which is asserted with the hash the caller read, and with none (refused, "read the file first"); the second failed through v14 and (v27) is built since `9950aa0` and `2850922`, unit only (7.2)** [t3]. |
| W22 | A request from the VM's own shell, or to the public address from a client that is not a browser, never gets the previous build's answer without being told. **(v22)** Written for builds. For an edit made live by a dev server the same hold is released when the service is healthy after its reload (`onReady` in `syncEdit`, `src/dev-mode.ts`, read; that the router's side behaves the same in dev mode was not traced for this revision: unknown). | daemon, router | Edit natively, `curl` the service at once with builds slowed: the response has the new behaviour and `X-Rlocal-Generation` of the edit; with the build made to exceed 60 s: 503 naming the generation and stage; with a failing build: 503 with the failure. The same legs with `curl` at the public address from outside the VM, and with node's `fetch` and with a client that sends no `User-Agent`: each is held. A build longer than the bound answers the words every time it is asked, never the old version and never a 502 (run live once, 288 s). A request to the public address with a browser's `User-Agent` is not held and carries `X-Rlocal-Generation` and, during a build, `X-Rlocal-Pending`; while a build stays failed it gets the running version and a client that is not a browser gets the 503. The feed's own probe is not held. A workload's request to a sibling by its internal name during a build is not held; by the sibling's public address it is held. A generation that rebuilds two services, one of which calls the other's public address while starting: the apply completes, because the hold on a service is released when that service's replicas are ready. A request to a service the pending generation does not rebuild is not held. Its label is the pending generation's at once: after an edit that rebuilds only the api, an answer from web carries the edit's generation. During the build of two services the first to be ready answers under the new label while `railway_status` still says the generation is pending. `X-Rlocal-Wait: 0` gets the 503 at once. With the daemon stopped: a request on either site is passed on with `X-Rlocal-Daemon: gone` and no generation label. `/state` reports `stale` 0 by the per-service definition of 4.2 (a correctly released request to the first of two rebuilt services is not stale), and the other counts; a pass with the daemon gone appears as `daemonGone` once the daemon is back. The stale-read count of every story run is recorded and zero. |
| W23 | Ship means one thing from either home. | client, MCP | From B and from A (relayed): the remote's branch tip equals the verified commit; the user's branch, index and uncommitted changes are byte-identical before and after; the statement after a squash merge and after a moved base is the right one of the three. A base that moved between verification and `merge=true` (in another file, and on the same line): refused, nothing merged, the paths named. **The confirmation is one rule** (ship-confirmation-one-rule; `a79506d`, unit): a `merge=true` asked from B and the same asked from A and relayed both merge on the approval of the tool call, neither is asked a second question, and the relayed one's result says it was asked from inside and pushed and merged on the person's machine. Live, seen once: door A's third ship run (`a6113d1`, 44 of 44), the merge made from inside on the tool call's approval, the merged tree equal to the verified tree, deployed into the ship copy and read live. **And what ships is the last check's answer** (verified-is-the-last-check; `a57422b`, `442f324`; unit): a pass, then a failed check of the same tree with `fresh=true`: ship refuses and says the last check failed and when; a pass, then a command through `/run`, then a check: every probe runs; a pass, then a workload container killed, then a check: every probe runs and the crash is in the answer; a fork, a start from a named save and a resume, each of a source with a pass on record: status says "verified in <source>", a check there is a real run, and ship refuses until it passes. None run live. With no client attached, from A: "needs your machine". |
| W25 | **Backboard holds no session; it may hold a stream.** No answer depends on which Backboard process or which stream carried a call or the one before it, and nothing is done twice by a resend. | Backboard, daemon | New in v12 [s8]; no test exists. Unit, against a stand-in socket: with two transports standing for two processes, a read by one and an edit with its hash by the other is applied; the same sequence with every stream closed between calls gives the same answers. Live: between two calls, kill the Backboard process (or close the stream from the gateway's side): the next call answers as it would have. Under a call: close the stream after the daemon has the request: the call is answered from the kept reply, and the daemon's log shows the request carried out once. Kill the Backboard process after the daemon applied an edit and before the reply, and repeat the call: the file is changed once (7.2's rule is built since; (v27) this leg is not run). **Known not to hold, and asserted as such until closed** (16.0): a repeat of a command that is not `once` runs it again. **Closed in code since v13** (`5c7c395`, unit-tested by its commit, not run live): a daemon restarted between carrying a request out and keeping its reply answers a resent id "interrupted, not known" and does not carry it out again. |
| W24 | After keep-one, "carry on" works from either home. **No turn runs in a copy unasked, claimed per host** (5.2; copy-settle, copy-settle-2): for a host in the daemon's host list at a version its entry covers (T3 0.1.x, once these legs pass) and for a host that keeps no turn that restarts by itself. **Every copy gets a new host identity, a resume included** (copy-identity). **Not claimed**: a host started through no login shell before any daemon started there; a host found already running when the settle first runs; a sandbox rlocal did not make; a host or version with no entry. | daemon, harness | **Seen once, from outside, by a stand-in** (5.2): the T3 mechanism held. **The legs, all live, none run as a leg.** The daemon doing the settle has been sighted once, inside gate 6c's rerun (5.2); a sighting is not a leg**:** (1) from inside the base, a turn forks the base; the host's server is started on the fork each way it can be (the door, `railway_open`, T3's own launcher with no tool of ours): an identity of its own, no run running or started, no step added to any thread until a person or the agent in the base asks. (2) **The server started while the copy is still `preparing`** (the client withheld): the same. (3) **On a copy made to fail at each ready step**: the same, the settle being first. (3a) [x2] [z1] **The settle made to fail at the daemon's start, and no `/ready` ever sent**: the copy reads `failed` at step 0 with the reason, in the lock and in the manifest; the daemon serves nothing; `/state` `carried` says `failed` and `claimed: false`. (4) **On a copy the platform made with no rlocal client**: with a daemon started there, the same; with none, asserted as not claimed and said so by `railway_status`. (5) **T3's own launcher, no `/host` from any tool**: the daemon finds the server among the processes, and the setting is back as it was, server-wide and in each per-project override, after the recovery; and the host's work is counted (4.6). (6) A project override set true before the fork. (7) A second plain restart of the server on the copy: nothing starts. (8) A start from a template, a resume from a save and a resume from a teardown capture, each taken mid-turn: nothing runs, and **each has an identity of its own, different from its source's**; after the resume the host application shows a new environment and the old entry dead, and whether the carried threads show in it is recorded. (8a) **A save resumed while its source still runs**: two live sandboxes, two identities. (8b) **One capture resumed twice**: two identities, neither the source's. (8c) **A fork of a resumed sandbox**: a new identity, whatever `continues` its carried record says. (8d) **The host started on a resumed disk before the client has written its record** (the daemon's start alone): a new identity. (8e) `continues` is in the record after a resume and absent after a fork, and nothing reads it to decide anything. (9) **One owner**: after the daemon settled a copy and T3's launcher opened it, `railway_open` with the server stopped leaves the copy's identity in place. (10) **Home**: in a server the host's launcher started on a fork, before and after ready, the tools say the fork is home, with the base's registration carried and with `RAILWAY_SANDBOX_ID` absent. (11) A version of the host with no entry: settled, and marked not claimed. (12) The login-profile point: whether T3's launcher reaches it before its server starts (`[unknown]`); the login files begin with the settle line since `5527531`; which login files the image has, and that the launcher's shell reads them, is not yet read. (13) **A host already running on a copy when the settle first runs**: nothing of it is changed, `/state` and the opener's result say it is not settled, and the claim is asserted as not made. Older legs [t9]: B: after `keep`, a tool call with no name acts in the kept fork. A, live: after `keep`, `railway_open` on the kept fork yields a distinct environment in the host, the hand-over note is shown, an edit there is in the fork's branch; the base's thread is still readable. Until that run exists, the test asserts the stated interim result and that tools from the base reach the kept fork. |
| W21 | The tools work from inside a sandbox. | client, MCP | Live: from an agent whose home is the base sandbox, fork, `edit` and `run` in each fork, sweep (each candidate's edit sent with the base's hash as read [u7]), keep one; with the door's process stopped, the fork tools return "no client attached" and home tools still work. |

W10 and W11 of v2 (no git credential in a sandbox; no production variable on a captured disk) are
withdrawn under directive 7e; their numbers are not reused.

Existing invariants I1 to I11 and E1 to E4 stand; E1 is replaced by W2, E2 by W3 and W4, the gap in
I4 is closed by W12. **I8 (v22) is restated in the decision's words**
(agent-outside-is-door-b-only), which are the ones on record in `docs/ARCHITECTURE.md`:
through door B the agent's loop stays on the person's machine, and nothing sent to a sandbox
carries a secret file, a private key or the agent's configuration; through door A the host's
agent runs in the sandbox by design (directive 7c). v21's sentence ("the agent has one home;
the core does not depend on which") is withdrawn as the invariant; it remains true as a
description. Not enforced, and said in the architecture: a secret the person committed
travels in the seed like any commit.

## 12. Reviewer's objections about secrets, answered briefly (directive 7e)

- Git credentials: none is needed in a sandbox, because code travels as bundles; that is a
  convenience of the transport, not a rule the design polices.
- The agent's model login: lives where the agent runs. Not a design concern.
- Production's decrypted variables on the sandbox disk (`docs/ARCHITECTURE.md` R7): unchanged by
  this design and left with the owner where that document already puts it.
- Committed secret-named files: exported like any commit. Only untracked ones are kept out of
  automatic snapshots (section 2).

## 13. Build order

**(v22) This section is history: the build order as it was planned.** Most steps were built ((v27) not all: step 8, the heartbeat of step 6 and the port forward of step 10 are not, and each is said where it stands; 16.2).
Step 12, the deletion, has happened: the workspace path is the only path, and there is no
choice per sandbox (0.1). Three things in the plan below did not happen as written, and each
is said where it stands: submodules and LFS (step 8) are not built; step 12 deleted less
than it lists (0.1); and after step 12 the edit loop was changed (0.2, 0.3), which no step
here describes. What follows is the plan in its own words.

Every step left the system working and had its own tests. The new path was built beside the old
one and chosen per sandbox at create by the harnesses until step 12. Per the re-review,
nothing after step 1 started until its open count was zero.

1. **Measure. No product code.** The remaining legs of the held-stream measurement (7.4) and a
   request sent up the stream; a detached durable session against the reaper (4.6); Files API
   bundle times; seed time for a small and a large repository; seal, unseal and capture times; n
   forks under one seal against one fork and n−1 from it (5.1); whether an exec gets
   `RAILWAY_SANDBOX_ID`; whether the watcher orders events across two directories; whether the
   router can hold a request. For door A, what the spike left unrun (section 15, items 10 to 15).
2. **The probe (7.3).** A thin prototype of the six tools and of the router's wait, in `test/`;
   real threads: S1 from the user's machine, S8 then S1 in one thread, S1 with the agent inside;
   the local-touch and stale-read counts recorded here. No product path changes.
3. **The connection.** The SDK-based client and the connector; today's exec-based operations move
   onto the held stream; every existing harness passes. Not started until the legs of 7.4 pass.
4. **Backboard.** Disk-only checkpoint; `Sandbox.name`; capture on teardown with the pre-teardown
   file, `discard`, expiry, cap, sweep; the controller's `CLAUDE.md`; `sandboxExecBatch` reverted.
   W4's unit tests.
5. **The daemon on the local target, and sealed captures on today's model.** Watcher, generation,
   barrier, lock, `edit`; the six tools for `target=local`; the local follower replaced by the
   daemon's watcher (its replacement, S8, passes in this step); seal, unseal, the ready procedure
   with `failed`; restart policy `no` with daemon restarts. W2, W6, W7, W8, W12.
6. **Lifetime from inside** (W17): the daemon started detached and uncounted; `rlocal alive` as
   the one counted session; the work-in-hand table, every row of it (4.6 says which are built); the bounded lock states; the
   client starting the session on the answer to any call from outside that finds it ended; `hold`; the idled-out message. The run that gated this step
   came back yes (4.6). This step ends the interim state in which a sandbox with services up
   never idles out. On today's model first, so no later step ships "alive while the host is
   open" or "dead when the laptop sleeps".
7. **The workspace path for sandboxes, beside the old one.** Seed and import by bundle; snapshot
   and export under the target's lock; refs in the two namespaces; the six tools for sandboxes;
   `closing`; verified destroy with `discard`; capture requested at create; the fork's own branch;
   the local-change note; names through Backboard. S1, S3, S5 and S6 pass on it through door B.
   W1, W3, W5, W13, W15, W16.
8. **Submodules and LFS in the seed** (W18), now that the seed exists. Rule, leaving one model: if
   LFS cannot be made to work in the sandbox image, a project with LFS is refused at create with
   the reason, and that is reported to the owner as a regression awaiting a decision; the old
   upload is not kept for it.
9. **The remaining jobs on the workspace path.** `once` with the unknown-outcome state (W9); fork
   as n copies of the one sealed base under one seal (v22: 5.1, fork-copies-together; this step
   first said "one sealed fork and n−1 from it", which is now only behind `RLOCAL_FORKS_CHAIN=1`); sweep with per-fork edits; keep-one with home moving;
   `save data=true`; the three resume cases; `railway_ship` (W23). S2, S4, S7 and S9 pass through
   door B.
10. **Door A.** The `.profile` guard at create; `railway_open` with its progress, pairing and
    hand-over note; the MCP server and skill in the sandbox; the relay and the tools from inside
    (W21); the router's wait (W22); hand-over between doors (W20); the kept fork as home (W24).
11. **Both doors, every story.** The storyboard harnesses run each of the nine stories through
    door A and through door B against the same fixtures on the workspace path, and compare them
    (W19). A story is green only when both runs are, with local-touch and stale-read counts of
    zero.
12. **The deletion (v22: done).** The workspace path became the only path. Deleted: the
    sandbox follower, the whole-tree upload, the project's sync manifest, the switches back
    and the "edit locally" wording; the skill and instructions say the one thing of rule 9.
    Listed here in v21 and still in the tree: `treeDifference`, `shipChanges`, the checkout's
    records and the bring-up's `railway sandbox exec` spawn (0.1 says which are owed and which
    stay).
13. **Films and proof (directive 7d).** Each story filmed twice, once per door, as a real thread on
    the real app reaching the same outcome; story numbers measured three times per door and put on
    the scoreboard with floors; both published pages redone; ledger rows opened for an independent
    verifier. A story is not done until both films exist and both runs are green.

Each step updates `docs/ARCHITECTURE.md` in the same commit.

## 14. What `docs/ARCHITECTURE.md` gains

**(v23) This section is history.** It was the list of what the architecture document was to
gain as the design was built. That document is now the as-built record and is kept by its
own test (`test/architecture.test.ts`); it has the workspace model, the dev loop (its 3.3,
"How an edit goes live"), W8, W24 and W25, and I8 in the decision's words. (v24) v23
listed here what that document lacked or misstated. It was corrected on main since
(`f1701a4`), and read again at `8419664` none of v23's list is still so: `launch` is said
as built; the follower and the switch are said as gone; the daemon's lock
(`takeDaemonLock`), the plan that follows `up` (`handOver`), the edit's own confirmation
and the build that an edit stops (`supersedeProduction`) are all named. Two things of
section 0 here were searched for there by name and not found: the bound on a view's look
(`viewLook`, 0.6) and how the mode is chosen at a start (`applyMode`, 4.4). That was a
search by name, not a reading of the whole document. The fix, if one is wanted, is that
document's. The text below is as v21 had it.

Section 2 (the held stream; the follower gone; the door-A session and its attached client),
section 3 (layers 3.4 to 3.7; the MCP server in either home), section 4 (the table of 3.3 here),
section 5 (flows), section 6 (the stories of section 8 here, per door), section 7 (the code model
becomes section 2 here), section 8 (W1 to W24), section 10 (W1, R1, F1 and the I4 gap leave the
list as their code moves). The pinned mutation list gains `sandboxHeartbeat` at step 6.

**For the hosted workspace tools** [s8] (production-home-3). **In `docs/ARCHITECTURE.md` since
`4a43eae`** (its sections 2, 3.2, 3.4, 3.6, 8, 11 to 13), and brought to v13 in the commit
that follows this revision:

- Section 2 and section 3: the hosted MCP server as the production home of the six workspace
  tools, and the local MCP server and client as its stand-ins.
- The boundary crossed, named as one: Backboard's hosted tools know the daemon's routes, the
  path of its socket's record in the sandbox, and the command of its counted session (9.1 item
  8). Which side owns each of those three facts, so that a change to one is made in one place.
- The rule, in the place the document keeps rules: Backboard holds no session; it may hold a
  stream; with the test of 16.0 as a sentence.
- Section 8 there: W25, and W8's new legs.
- The pinned lists: the hosted tools open `/ws/exec` and, for the session, start a durable exec.
- **For v13:** W8 said per home with the hash as the caller's; W24 said per host; and a second
  crossing, the other way: **the daemon knows a host's files** (5.2: for each known host, what
  the settle clears and what it restores), named in section 3.3 there as a list with one
  owner.
- **For v14:** the settle bound to the daemon's start, first in ready and the login profile;
  the not-claimed list; the restore with no `/host`; one owner of the carried identity; W6
  scoped to the daemon's routes and services; and what of it is built (`src/hosts.ts`).

## 15. Open: each needs a measurement or a run

**(v23) Open now, after the build.** This list is the current one. The lists under it are
kept as each version wrote them; a line there that has changed carries a "(v23)" note.

- (v25) **Checks beside the dev servers**: built and run live twice (0.3). Open there:
  the set on one vCPU; a service that only consumes; a job on a schedule; the whole app. (v29) The
  whole app has been run, once each on small, on large and on small from nothing (0.16).
  Open still: the other three; and the third code round's four cases in 0.3, which the
  writer read and did not run.
- (v30) **The fourth code round**: read and unit-tested; the writer ran none of it.
  Reported run by their builders: the broken commit from a template, and the feed
  against the router (0.17). Unit-tested only: the hold sentence, a fork's addresses,
  the fork frame's guard, the "could not be read" line.
- (v25) **The first edit after a bring-up**: 32.5 s once, unexplained; 8.6 s once,
  attributed by reading to the late reload watch, changed since. Neither run again (0.3).
- **The router's hold while a dev server reloads** (W22): unknown. Not traced.
- **The S7 split**: how much of a resume is the platform's boot and how much is ours.
  Unknown; no figure was read.
- **Git LFS**: unknown what a project with LFS files gets. **Submodules**: not carried,
  warned about; owed (0.1).
- **Twenty forks at 2 vCPU on one host**: not tried. What 2 vCPU costs: unknown (0.5).
- **The dev loop on local Docker (S8)**: built, unit tests only, not measured (0.8).
- **An edit in a fork**: built as in the base. (v27) Measured once: the first edit in a fork 4.66 s, the next 0.98 s (0.3, second sitting). Open: why the first is slower; a migration in a fork.
- **The panel's Changes tab listing files**: seen live once by its builder, not merged (0.6).
- (v27) **When the size asked cannot be had**: built as 0.5 says (small once, then a refusal in words). Unit-tested (`test/sandbox.test.ts` names `smallerAfterNoRoom`); not seen live.
- (v27) **Open by section 0 and not listed here before**: the ten verified edits, not timed since the check moved beside (0.8); a check's and a status's figures with the set beside (0.13); the pages rule, stricter than it needs to be (0.13); the isolation rows that set a check's length (0.13); a resume since dev mode, and its split (0.8); what Docker does with a production set carried on an automatic template before the daemon removes it (5.3); what becomes of a background production build at a seal (4.4).
- **Dead code owed by workspace-is-the-only-path**: `treeDifference`, `shipChanges`,
  `editInFlight` (0.1).
- **The freeze's conditions 4, 8, 9 and 10**: owed in the daemon owner's slot (4.4).
- **The dev loop through the hosted tools** (16.0): not read and not run (section 16).
- Every "unit only" and "not run live" in sections 4 to 6 that no later note corrects
  stands as written.

**How runs are compared and kept apart** (decided, 2026-12-06; each is a rule of the
harness and the reports, not of the product).

- **steal-compare.** Two timed runs are compared only if the host's steal over the measured
  step is within five points; otherwise the pair is recorded as not comparable and no ratio
  is printed. Steal on raildev runs 18 to 24 % even when quiet and moved the four-fork sweep
  by tens of seconds; none of the sweep times before run 18 was taken with it recorded
  `[measured-C]`. So no two numbers of 5.1 are like for like in this sense, and 5.1 says so.
- **host-pace, host-pace-2.** Steal alone does not make two runs like for like. Beside it
  goes a pace mark, the time of a fixed small computation in the sandbox (`paceMs`,
  `src/build.ts:559`; marked `up:pace` at an up's start and end, `src/cli.ts:1219`
  `[code-19]`; `3e41720`), and this machine's swapping. Two runs are compared only if
  steal is within five points, the pace is within 1.5 times, and neither side swapped
  heavily (500 pages a second). The pace that judges is the mark at the START of an up and
  the least a sampler saw; the healthy value is per size, about 22 ms on a small. A
  headline number is taken only in a quiet window. Why: run 27's first two passes were
  about twenty times slower with steal at 3 to 4 % (5.1), which no process of ours
  explains `[measured-C]` `[measured-L]`. Run 29 read 23 to 27 ms at each start and 37 to
  72 ms at each end, so none of its times is set against an earlier run.
- **door-locks.** Threads through the inside door and through the outside door take
  different locks, and a story holds its lock only around a thread. With one lock the inside
  door once waited 38 minutes behind a stuck run of the other `[reported]`.
- **check-at-generation.** A story's "the agent verified the wiring" passes when the
  agent's answer rests on a check taken at the generation that is live when it answers; a
  second call is not required. "The agent was told the api crashed" passes only on a real
  crash result; otherwise it is recorded as prevented before it ran, not as a pass.
- **s4-ship-copy-2.** The ship story runs the full loop: it merges, the merge deploys into
  the ship-copy project on local raildev and nowhere else, the live service is verified to
  run the new code, and the harness resets the copy and verifies the reset. The narrow ship
  (s4-ship-copy) is withdrawn: a ship that deploys nothing does not prove shipping.

**Decided on round 19: what is built, and what is still open** (v21). Built and read
(`[code-21]`), unit by each commit's account: verified is the last check's answer, names
its sandbox, and answers a repeat only while nothing a probe could see has happened (6.5;
`a57422b`, `442f324`); the guard for the plan last applied, and an unnamed manifest said
and retried (5.2; `41e0b34`); `nameChecked` asks the platform's list (5.3; `362b526`); a
sweep tries its measure before any fork and reuses unused forks (9.4; `90eadb8`).
**Decided, not built**: a hosted ship's merge follows Backboard's rule for a destructive
tool (16.2). **Decided, not shown**: the freeze as the default, until the ten conditions
of 4.4 are in a report. (v23: six of the ten are shown since, by run 30-A; 4.4.) Seen live since v20: nothing at `442f324`; two things since, in the list below. **Open, each a run that is owed**, beside round 18's list which
stands as written:

- **the first default-freeze sweep**, conditions 1, 2, 3, 5, 6, 7 by the sweep harness,
  and 4, 8, 9, 10 in the daemon owner's live slot (4.4); (v23: the sweep's six are run
  and shown, run 30-A, by decision seal-freeze-shown-so-far; the other four are owed)
- **the verified record's three rules**, live (6.5, W23);
- **`nameChecked`'s first live success** (5.3 point 5);
- **the two fixes of `41e0b34`** in a real sandbox (5.2);
- *no longer owed, seen once since*: a merge by a relayed ship and a check run by the
  sandbox's own daemon (door A's third ship run, `a6113d1`; 6.5); a sweep's "reused" line
  (door B's second try-it-n-ways run, `e16e27e`; 9.4);
- **two sweep findings from that run, open with the tools' owner** (9.4): the first
  sweep was refused for want of forks, where run 1's sweep made them; and four sandbox
  ids were in the checkout's record and in no tool result;
- **the record's last-check rule with health and no host** (`a57422b`, `d6f573c`): live,
  any part (6.5);
- **sandboxes left behind by an unanswered fork request**: counted by the sweep, never
  yet counted in a run (5.1);
- *built since* (`d6f573c`; unit): a container up and unhealthy now forces a real run,
  and so does an agent host registered in the sandbox (6.5);
- **a stated limit, which stays**: a command run beside the daemon may have changed the
  sandbox's data after the check. Ship merges the verified tree, and the tree's equality
  is enforced (6.5).

**Decided on round 18: what is built, and what is still open** (v20; each named in its
section). Built and read (`[code-20]`), unit by each commit's account: a manifest vouches
for one take (5.3 point 6); n forks are n copies of the one sealed base (5.1); a daemon
names its sandbox at its first start, and the data can be unknown (5.2); a named save
never leaves neither (5.3 point 5); the freeze is the default and its tests read the plan
last applied (4.4); the guard is installed at the daemon's start and asked again until it
holds (5.2); every check of a sandbox is run and recorded by its daemon (6.5); home is
where you run (6.6). **Seen live since v19**: the freeze's three runs, and the gate as it
was built before guard-at-start (`seal-freeze-live.json`); a resume from a teardown
capture read as vouched, twice; forks taken together, five times, none refused; whose
save (the tools' run 6); a check from inside recorded and shipped as far as the push
(door A, the ship story, run 2). **Open, each a run that is owed:**

- **the headline sweep**: together against the chain, and the freeze against the stop, in
  a quiet window, every pass at a healthy pace (5.1; the harness's passes `sweep`,
  `chain`, `again`, `stop`). (v23: run since as run 30-A, three passes under the freeze
  and one under the stop, 50 of 50 checks, by the decisions seal-freeze-shown-so-far and
  headline-is-ours; whether it settled together against the chain was not read.) Until it
  was run, what together costs the base is two single
  samples, 60.7 s for three forks on a slow host and 37.4 s for four on a healthy one;
- **the freeze as the default**, with no switch, under the client's checks in a sweep (4.4); (v23: shown by run 30-A, three passes with no switch set)
- **guard-at-start and its retry** in a real sandbox (5.2, W6);
- **a capture read as a crash image**, any case (5.3 point 6, W12);
- **the data read as unknown**, and a never-saved sandbox's capture reading `preparing`
  (5.2, W9, W6);
- **the unchecked save's failure and leftover paths, and `nameChecked`** on any path (5.3);
- **a check answered from the record; a check from the laptop run by the daemon; the copy
  read with the sandbox gone** (6.5);
- **a merge by a ship relayed from inside** (6.5; ship-confirmation-one-rule, `a79506d`),
  and **the data line that says when** (5.1; `a79506d`): built, unit only, not run;
- **why one teardown prepare's container step timed out on a frozen workload** (4.4): not
  established, not reproduced;
- **that the platform's blocks are claimed while the guest writes** (5.1): read by nobody
  on this side at first hand.

**Decided on round 17: what was built, and what was still open at v19** (kept as v19 had
it, with what has changed since marked; each named in its section). Built, and seen live where said: every save writes the manifest (seen, run 29)
and the daemon starts no carried container before a verified guard (unit; 5.2, W6); the
save rule's shortfalls and the same pair for a fork (seen, runs 24 to 29; 5.3, 5.1); a
non-store service with a volume falls back to the stop (unit; 4.4); what the data is at
ready (unit; 5.2, W9). **Open:**

- **the freeze's three live runs** (4.4, W7): *done since; the freeze is the default*
  (seal-freeze-3);
- **the order of copies for a sweep**, and **what used a fork's CPU in run 27's slow
  passes** (5.1): *the order is decided for together since (fork-copies-together); which
  is faster is still not measured*, and what used the CPU is still not established;
  89.9 s on a healthy host against the old model's 69.8 s;
- **a save from inside carries its own turn as an orphan**, and **the agent's tool server
  counts as a command** (5.3, 4.6): *both built in `5243c5d`, unit only; v19 was wrong to
  call them in no commit*;
- **which save is this checkout's own** (5.3; the tools' owner): *seen live since* (the
  tools' run 6);
- **the Backboard field for a named save's source** (5.3): prepared, not applied;
- **teardown captures get detection only** (5.3, point 6): as decided;
- **the legs not run**: W6's guard leg (*part seen live since*, above), W9's two legs,
  the refusals listed under "Not seen live" in 5.3;
- **S8 with the agent inside** (decision s8-inside-door): not run and not to be; a home is
  a sandbox brought up from a plan, so "no Railway file" has no meaning there as posed.
  The filmed story runs are 17, not 18. What it leaves is a product question: a home whose
  checkout has no Railway file, planned from the linked environment.

**Open since v16, each named in its section:** the speed of the two orders of copies for a
sweep (5.1: one clean run, both ways; the order itself is decided since); the freezing
seal's unshown cases (4.4); the same-slice ((v28) words are missing here in the original list)
a long think with the
agent stopped before any shell (4.6); a daemon record on a copy, live, after `f96292f`
(5.2); a fork's api-health time after the health change (4.1; it was 49 to 193 s before).

For the tools and the core:

1. The remaining legs of the held-stream measurement: two clients on one sandbox; a drop and
   reattach; 330 s with no traffic; a request sent up the stream (7.4). The round trip itself is
   measured.
2. Whether the SDK's public surface holds the stream against raildev (7.1).
3. The local-touch and stale-read counts of real threads (the probe).
4. Whether a detached durable exec session holds the reaper off past the idle timeout (4.6):
   **measured, once** (alive through a 150 s command on a one-minute idle timeout; destroyed 117 s
   after it exited) `[measured-B]`. W17 (a) repeats it for three idle timeouts.
   4a. Whether a process in the VM can outlive the exec that started it without being a session
   the reaper counts (4.6): **run, once: yes** (`docs/speed/loop.md`, "Lifetime") `[reported]`. Left
   from it: the reap came about 2.3 idle timeouts after the last exec, which is not a measurement
   from the session's end; the session's shell was still present 40 s after its command exited;
   the guest's session list was not recorded. A third reading since (4.6): about 1.2 idle
   timeouts from the end of the linger to the capture, on a two-minute timeout, one run
   `[reported]`. W17 (f) measures the time properly.
5. Whether the router can hold a request on the daemon's answer (4.2): built with Caddy's
   `forward_auth` and run on local Docker (`docs/speed/loop.md`, "The router's hold") `[reported]`.
   5a. The edge's timeout for a request to a sandbox's public address (4.2): measured on raildev
   (no cut within 310 s) `[reported]`; production's is unmeasured.
   5b. Whether anything of the platform requests a sandbox's public address by itself (4.2): none
   seen in one sandbox's router log of 269 lines `[reported]`.
   5c. The per-service release of the hold and the per-service label, the router failing open,
   and `/state`'s counts (4.2): decided, committed (`26f5844`), not run live in the committed
   record `[reviewer]`.
6. Whether a fork of a fork that has not started its services works, and both fork timings (5.1).
7. Whether the watcher orders events across two directories (4.2); whether an exec has
   `RAILWAY_SANDBOX_ID` (5.2). The second is now load-bearing: the build chooses `rlocal alive`
   on that variable being set (4.6).
8. Whether Docker on the image leaves a `restart: no` container stopped after a boot from a
   checkpoint (W12 runs it).
9. Git LFS end to end and whether the image has git-lfs; nested submodules (3.1). (v23: still open, and wider: no submodule is carried at all, and LFS is not handled; 0.1.) Seal, unseal,
   capture, ready, seed and export times. How editors and hosting sites show remote-tracking-style
   refs with no remote; whether the panel can run an exec with its shell token.

   (Items 6 to 9 were dropped from v9 by accident and are restored unchanged but for the sentence
   added to 7. None was answered in between by anything this writer read.)

For the hosted tools (16.0), each a live run on raildev that has not been made:

9a. `sandbox-search` through the hosted route; a command longer than 90 s, read back by its
    name; each refusal path (a stale hash, no match, several matches, the flag off, no daemon);
    a stream that really drops under a request, reopened and the request resent under the same
    id; the stream closing itself after 5 minutes idle and the next call opening one; and more
    than one Backboard process serving one sandbox's calls. **For 7.2's rule, once it is built ((v28) it is built since)**:
    kill the Backboard process after the daemon has applied an edit and before the reply, repeat
    the call, and find the file changed once; and the give-up path (the stream ended and the one
    reopening failed) answering "not known whether carried out". **For the session** [s3]: W17
    (h-hosted), now that `f33b97b5bb` is on the branch (`97c39b5619`). And the next run
    of the bench itself, its samples written to a file and kept in `docs/speed/` with its commit
    [s11]. Production's milliseconds, and what a
    Backboard answers an authenticated request in anywhere but a laptop, cannot be had from
    raildev at all.

For door A, before step 10 starts:

10. A real agent session in the sandbox: sign-in, a turn, on the default size and a larger one;
    and **which observable tells a turn in flight** from an idle provider process, for each
    provider (4.6). **Run once, on a medium sandbox, with Claude** (6.7) `[measured-D]`. Left:
    other sizes, other providers; and the observable, for which the gates used a stand-in that
    reads the host's own database (6.7, item 7). **With that stand-in, a long think with the
    door gone was reaped** (gate 6c; 6.7, item 11): why is not traced, and is the next thing
    to establish here.
11. The desktop app adding the sandbox end to end: by the pairing link, and by the SSH dialog with
    a user name containing colons. **The link: run once, it completes with one click** (gate 1;
    6.1 item 4) `[measured-D]` [t6]; a link opened by the system on a clean machine, and the
    SSH dialog, are not run.
12. The relay: a request sent up the held stream by the daemon and answered by the client; the MCP
    server starting in the sandbox image; the host's agent in the sandbox seeing its tools.
    **Run once: all three** (6.7, item 2) `[measured-D]`.
13. T3's server as root with `T3CODE_SERVER_BROWSER_SANDBOX=0`; its diff and terminal views.
    **Run once: it serves and a turn completes, and a turn as root also needs `IS_SANDBOX=1`**
    (6.7, item 6) `[measured-D]`. Its diff and terminal views were not looked at.
14. **The kept fork as home (6.6):** a fork's copied `~/.t3` state; giving it its own environment
    identity; `railway_open` on it; what threads the host shows there. **Run once** (6.7, items
    3 and 4) `[measured-D]`: what a copy carries and what the host does with it are known; a
    carried in-flight turn is a hazard with a decided remedy that is built in part (5.2).
    14b. **The proof of 5.2's settle** (W24, legs 1 to 12). **Run once so far, from outside
    and by a stand-in: the T3 mechanism held** (5.2) `[measured-D]`, the pairing included.
    Not run: the daemon doing the settle at its own start; a fork made from inside; a server
    started while the copy is `preparing`; a copy failed at each step; a copy the platform
    made with no rlocal client; T3's own launcher with no `/host` and the setting back; the
    per-project override; a second plain restart; a template start and a resume, and the
    identity each gets (legs 8 to 8e); a host already running at the first settle; one owner
    of the identity; home in a launcher-started server; an unlisted version; and **whether T3's
    launcher passes through the login profile before its server starts** (`[unknown]`, being
    established by door A's owner). Until those pass, "no turn runs in a copy unasked" is
    claimed for no host that keeps turns.
    14a. Whether a sandbox's own public addresses connect from inside it anywhere but raildev
    (6.7, item 5): `[unknown]`.
15. What the host shows when its environment vanishes, when the laptop wakes after a sleep, and
    when a sandbox resumed from a capture comes back: **a new environment, by decision**
    (copy-identity; 5.2), so what is left unknown is whether the carried threads show in it
    and how the dead entry reads; what T3 does on the transient SSH key failure the spike saw.
    15a. **Proposed, not decided: keeping a host's identity across a resume.** It needs two
    things the platform does not say today: that a source sandbox is gone for good, and that
    a capture or save has been used once.

## 16. Prototype and production home

**(v23) What the build changed in this section, and what it did not.** This section is about
where each duty would live in production. The build since v21 did not move any duty. What
it changed:

- **The dev loop is the daemon's**, so it is the same in either home: the modes, the
  confirmation in an edit's reply, the production set beside the dev servers at a check (0.2, 0.3; v25). The
  prototype's `railway_edit` asks the daemon to wait (`wait: true`, `mcp/workspace.ts`).
  Whether the hosted `sandbox-edit` asks the same was not read: **unknown**.
- **The figures of 16.0 are older than the dev loop.** They were measured when the daemon's
  share of an edit was about 1.5 s and every edit led to a build. They have not been
  measured again through the hosted route: **unknown** what they are now.
- **The checkout's records stay** (0.7). 16.3 lists them correctly as what the prototype
  reads on the user's machine.
- **A ship from this machine's copy never merges** (file-copy-never-merges); 16.3's
  `railway_ship` row is corrected.
- **Submodules and LFS**: 16's rule "a stand-in gets no new capability" is why neither is
  built for the bundle seed. Since the old upload is deleted, that now means a project
  with submodules runs without them, and LFS is unknown (0.1).
- **16.7's last line** said sections 13 and 15 stand. Section 13 is history now; section 15
  opens with the current list.
- (v24) **What of this section was checked, and what was not.** 16.2 and 16.3 name
  functions of this repository. Each name was searched for at `8419664` and is still in
  the file the row gives; the rows that had gone stale carry a "(v24)" note. 16.1 and the
  hosted halves of 16.0 and 16.2 describe the platform's monorepo and the Railway CLI.
  They were not read again: they stand as read at the commits their tags name.
- (v24) **Three pieces of the prototype keep something in the MCP server's process or the
  daemon that a hosted handler would have to get another way**: the kept look a view is
  answered from (0.6; 16.3's status row), the plan handed to the daemon by `up` (0.4:
  with no `up` from a client, whoever applies hands it over), and a copy's wait for its
  caller's `up` (5.2; 16.2's row on starting a copy's services).

What is built and run in this repository is a prototype. Two of its pieces would not exist in a
product: the local MCP server (`mcp/server.ts`, a stdio process the host starts) and the rlocal
client (`src/`), both on the user's machine. This section says what each piece of the prototype is,
where it would live in production, what it stands in for, and what would have to exist that does
not. It changes nothing that is built in this repository and no mechanism of sections 1 to 15. Marks are those listed
under "How to read this file" and "The marks in this section" in section 0 ((v28)); a statement here with no mark is a proposal.

**Three things this section holds to** (`docs/decisions.md`, production-home-2 for the second and
third, production-home-3 for the first):

- **The six workspace tools' production home is Railway's hosted MCP in Backboard, over a stream
  held per sandbox and per Backboard process** (16.0). The rule of 7.1, 9.1 and section 10 is
  now: **Backboard holds no session; it may hold a stream.** The stream is a cache, and no answer
  rests on it.
- **A stand-in gets no new capability and loses no invariant.** No submodules, no LFS, no relay
  pipelining are built for the local MCP server, the client, the bundle seed and export, the local
  ship or the relay. Every invariant of section 11 still holds for them and keeps its test: nothing
  a stand-in does may lose work silently or report done over missing work (directive 6a). No test
  of section 11 is given up.
- **Two user-facing rules hold in every home**: only the verified commit goes to a branch, when
  the user says ship (16.4; for what the tools do, and for an agent with a shell in a sandbox
  that has a remote only if 16.4 (c) holds); and a merge is confirmed by the person's
  approval of the ship call in their agent host (6.5; the "Ship" row).

**How the prototype gets onto a machine.** It does not, in any way a user could repeat: it is a
checkout of this repository, the host is pointed at `node mcp/server.ts` by path (`package.json`,
script `mcp`), `bin/rlocal` is run from the checkout, and the token is a developer's from
`raildev token` (the header of `src/raildev.ts`) `[code-6]`. There is no installer and v5 named
none. In production no program named rlocal is installed. What is on a user's machine is what
Railway already puts there: nothing at all (a hosted MCP server added by URL), or the Railway CLI.
The names a user meets in the prototype that contain "rlocal" (the refs `refs/rlocal/…`, the
branches `rlocal-<id8>/…`, the command `rlocal forget <sandbox>` of 3.2, (v27) which is designed and not built) are the prototype's names;
the row "Names the user sees" in 16.2 says what becomes of each.

**The Railway CLI is outside what this project may change** (directive 5 names Backboard, the MCP
server and rlocal). Where a production home below is the CLI, this project can describe it and
cannot build it; each such row says so.

### 16.0 The decision: the six tools live in the hosted MCP, over a held stream

**Decided** (`docs/decisions.md`, production-home-3, 2026-12-06; the coordinator's, and by that
file's own head not the owner's agreement). It closes the question production-home-2 left open
and v6 to v10 carried as open.

- The production home of the six workspace tools (read, write, edit, search, list, run) is
  **Railway's hosted MCP server in Backboard**: v10's candidate H.
- They reach the daemon in the sandbox over **a stream held per sandbox and per Backboard
  process**. **An exec per call is not a mode of the design**: opening an exec is only how a
  stream is first opened.
- **Candidate L**, a process on the user's machine that holds the stream, **remains only as the
  prototype's stand-in**: it is what `mcp/workspace.ts` and `src/connection.ts` are, it is what
  runs on raildev for the nine stories, and it is not a production home.
- The reasons the entry gives: this is how Railway's MCP ships (16.1: the CLI bridges to the
  hosted server); the held stream halves a read and "removes the tail" (the table below, which
  supports the first for a read and the second for a read only, on one sample: [s1]); and
  correctness does not rest on the stream (the next paragraph, and its limits).

**The rule: Backboard holds no session; it may hold a stream.** A session is anything kept on
the server's side that a later call depends on: a file's hash remembered for a caller, a cursor,
a lock, the handle of a command, a record of which sandbox a caller means. Backboard keeps none
of these, as before. A stream is different in kind: an open socket to the sandbox that the
process which served one call keeps so the next call need not open one. **It is a cache, and
correctness never rests on it**, for three reasons, each read in the code of the prototype on
the monorepo's branch (reasons 2 and 3 as read at `96122e539c` `[code-11]`, not read again;
reason 1 as it is at `97c39b5619` `[code-16]`):

1. **The edit hash travels in the call.** `sandbox-read` returns each file's hash; the caller
   passes it back with its edit; the daemon compares it and refuses a stale edit. The server
   "keeps nothing between calls" (the header of `sandboxWorkspace.ts`). So an edit **that
   carries its hash** is right or refused whichever process serves it and whether or not that
   process has ever seen the caller. **And every edit of an existing file must carry it**
   (edit-hash-required; 7.2): on the branch at `97c39b5619` the tool refuses a replace, a
   rename or a delete with no hash before it asks the sandbox, a refused edit prints no hash
   ("Only sandbox-read gives the file's hash"), and the daemon refuses one too since
   `9950aa0` `[code-16]`. So reason 1 is now true of the build as it is of the design, by
   reading and by unit test, with no live run. (Through v14 it was true of the build only
   for an edit whose caller sent the hash: at `96122e539c` `hash` was optional `[reviewer]`.)
   Unit-tested: "passes the caller's hash through and keeps none of its own" `[unit-H]`.
2. **A process with no stream opens one.** A request looks the stream up by environment, sandbox
   and user in a map in the process; on a miss it opens one and uses it (`heldStream` in
   `sandboxWorkspaceTransport.ts`). So a call that lands on another replica, or on a process
   started a second ago, is served the same; it pays one open. Unit-tested: "opens one socket per
   sandbox and reuses it", "opens a new stream for the next request after the connector exits"
   `[unit-H]`.
3. **A dropped stream is reopened and the request is resent under the same id, and the daemon
   answers it from the reply it kept.** A request whose stream ends under it is sent once more
   on a new stream, with the id it had (`heldTransport.request`: one reopening, then it gives
   up). The connector passes the id to the daemon as `x-request-id`
   (`sandboxWorkspaceConnector.ts`). The daemon keeps each reply on its disk under its request
   id and answers a second asking from the kept reply; a second asking that arrives while the
   first is still being answered gets that same answer when it comes, and never a second run
   beside the first (`handle` in this repository's `src/workspace-server.ts`) `[code-11]`. So a
   request the daemon already carried out is not carried out again. Unit-tested on Backboard's
   side against a stand-in socket: "reopens when the stream drops and asks again under the SAME
   id", "gives up after one reopening rather than looping" `[unit-H]`. **Not proven against a
   real drop** (below).

The test of the rule, as a sentence: any Backboard process may be killed, and any stream closed
by anyone, at any moment between two calls, and no later call's answer changes.

**What the code is, so that the rule can be checked against it** `[code-11]`:

- Six tools, `sandbox-read`, `sandbox-search`, `sandbox-list`, `sandbox-edit`, `sandbox-write`,
  `sandbox-run`, on the `http` surface behind the gate `sandboxWorkspace` (`mcp/tools/index.ts`).
  The gate is the agent dashboard's flag (`requireSandboxWorkspace`: "a flag of its own is a
  schema change this prototype does not make"). The files' own first line says their home is
  `controllers/sandboxes`, beside `exec.ts`, and that they are a prototype kept inside
  `mcp/tools`.
- **Every call names its sandbox**: `environmentId`, and `sandbox` as an id or a name, resolved
  by one query of live `Sandbox` rows (`resolveSandbox`). Nothing is read from a checkout. This
  is the answer the prototype on the branch gives to 16.2 (a).
- **A call is one request to the daemon** (a route and a JSON body under an id; one reply), with
  one exception read: a replace that is refused because its old text is absent, or present
  several times, reads the file once more to say what it really has (`settleEdit`). All requests
  of one call share one deadline, 110 s, inside the load balancer's 120 s (`CALL_BUDGET_MS`).
  `sandbox-run` waits at most 90 s (`MAX_RUN_WAIT_SEC`); a command that takes longer keeps
  running under a name the result gives and is read back by that name, which is 7.2's rule.
- **The stream.** One `/ws/exec` socket running the connector as an **ephemeral** exec with its
  stdin held open. The connector is a `node -e` one-liner Backboard sends: a JSON line in, a
  POST to the daemon's Unix socket, a JSON line out; it holds nothing and exits when its stdin
  ends. Requests in flight share the stream and are matched to replies by id. The stream closes
  itself after 5 minutes with no request (`HELD_IDLE_MS`). **The key is environment, sandbox and
  user**, so "per sandbox" in the decision is, in the code, per sandbox and signed-in user, in
  each process: two users of one sandbox are two streams. An ephemeral stream is not a session
  of the platform and holds no sandbox alive (16.1; `[measured-B]`).
- **Each call also resets the sandbox's idle timer** (`extendSandboxLifetimeSoon`, not waited
  for; its comment: "the daemon's own session is what holds the sandbox, and this only resets
  the idle timer"). This is the heartbeat row of 16.2, done.
- **The default is the decision; the bench's argument is still there.** On the branch at
  `97c39b5619`, `DEFAULT_TRANSPORT` is `"held"` (`sandboxWorkspace.ts:46`, since
  `c3553e93c6`) `[code-16]`, so a call that names no transport is served on the held stream,
  as the design describes. The tools still take a `transport` argument, `"exec"` or `"held"`
  ("Prototype measurement only; leave unset"), and the exec per request is still in the
  code behind it. In the design both are a bench's instrument and go when the measurement
  is finished
  (directive 6a: no flag left to rot).

**What the id does not cover, said plainly** `[code-11]`. The request id is made inside one tool
call (`randomUUID()` per request in `openWorkspace`); the resend is by that call, in that
process. It follows that:

- **A call whose Backboard process dies under it, or whose caller retries the whole call, is a
  new call with a new id.** The daemon cannot know it is a repeat.
  - **An edit.** With its hash: an edit that was applied changed the file's hash, so the repeat,
    carrying the hash the caller read, is refused as stale, and nothing is written twice.
    **It has to be the hash the caller holds**: one a server attaches from its own memory has
    moved on with the first edit, and the repeat passes (7.2; run by the reviewer on the
    prototype's server, round 12).
    **Without a hash that is false, and v11 said it was true** (the major of round 11): the
    reviewer called `applyEdit` twice with one replace whose new text contained its old; both
    answered `ok`, and the line was in the file twice `[reviewer]`. Any replacement of that
    shape, and any `replaceAll` of it, is applied twice by a repeat today. The decision closes
    it by making the hash required (7.2). (v27: it is built since, in the daemon at `9950aa0` and on the branch at `97c39b5619`, as this section says above; unit, no live run. v10's sentence follows.) **Until that is built, a repeated hosted call can
    change the user's file twice and answer `ok` both times.**
  - **A command. Known, and not closed** [s7] (edit-hash-required, its last sentence). One given
    `once` is not run twice (4.5). **Any other command asked for again runs again, and this is
    worse than calling any tool twice**: the name of a run is made inside Backboard
    (`run-<8 hex>` in `registerSandboxRun`) and reaches the caller only in the result
    `[reviewer]`. If the call dies, the first copy goes on running under a name nobody was told,
    and the repeat runs beside it. The daemon knows the runs in hand (it reports them as work,
    4.6); no hosted tool reads that list. The remedy the decision gives is `once`, which the
    tools' words must push for anything with side effects. Letting a caller name a command that
    is not `once`, or a tool that lists runs in hand, would let the first copy be found; neither
    is decided. **Partly answered in code** [t8] (`04c57fe1c2`, on the branch since `97c39b5619`) `[code-13]`: when a
    `sandbox-run` call gives up, its result now names the run to ask about ("It is NOT KNOWN
    whether the command was started: it may be running now ... sandbox-run with name
    `<name>` and no command says whether it was started, is running, or finished"), and says
    that `once` makes a repeat safe. That covers a call that gives up and still answers. A
    call whose Backboard process dies answers nothing, and that case is as stated above.
- **A daemon that restarts between carrying a request out and keeping its reply ran a resent
  id again. Closed in code since v13** (`5c7c395`: an edit or an unnamed run begun and not
  answered is answered "interrupted ... whether it was carried out is not known" when its id is
  sent again, from a record on disk; unit-tested by its commit; not run live) `[code-14]`.
  What follows is how it stood through v13, kept for the reason [s6]. The reply is written after the request has been
  carried out, and the record of a request still being answered is in the daemon's memory
  (`answering`) `[reviewer]`. A daemon that goes in between (it is replaced when rlocal's source
  changes; 4.6 starts one again that does not answer) has neither when the same id comes back,
  and carries it out again. An edit is then refused by its hash, once 7.2 is built; a `once`
  command by its claim; any other command runs twice. So reason 3 above holds for a daemon that
  stays up through the request, and not across a restart inside it.
- **When the stream ends under a request and the one reopening fails too, it is not known
  whether the request was carried out.** The first asking was written to an open stream, and
  the daemon may have done it. **By decision the caller is told "it is NOT KNOWN whether
  this call was carried out; read the file before repeating", never "nothing was changed"**
  (edit-hash-required). **Built, and on the branch at `97c39b5619`** `[code-16]`: "It is NOT
  KNOWN whether this call was carried out. Read the file (or the run by its name) before
  repeating." (`sandboxWorkspace.ts:803`, from `04c57fe1c2`; the tools that only read still
  say "nothing was read ... safe to call again", which is true of them `[code-13]`). No live
  run of a stream ending under a request is recorded. (At `96122e539c` the caller was told
  the opposite, "Nothing was read or changed by this call" `[reviewer]`.)
- **A request that times out is not resent.** The result says so in words: "Whether the request
  was carried out is not known: read before you edit again"; for a command, "Still running as
  `<name>`, or still waiting for the build before it ... nothing was stopped".
- **Not every reply is kept, and not for ever.** The daemon keeps at most 400 replies in all,
  by request id, oldest removed first, and does not keep an answer that says nothing was done
  for a reason that can change (statuses 404, 423, 503) (`KEPT_REPLIES`, `NOT_KEPT`, `prune`)
  `[code-11]`. 7.1 says the same and what follows for a resend. With requests resent within one
  call, seconds apart, 400 is far more than the rule needs.

**Measured** `[measured-H]`: on raildev, by the hosted-tools agent, N=20 per cell, through the
hosted route (the editor's path: an HTTP call to the MCP endpoint, the tool, the daemon). Not
re-run. **The source**: the bench script
`packages/backboard/scripts/sandbox/bench-workspace-tools.ts` in the monorepo at `96122e539c`,
rows `mcp/exec` and `mcp/held`. The script sends the same three requests N times each (a read of
a small file, an edit of it, a command that does nothing), computes quantiles, and has a row
from a process in the VM to the daemon's socket, with no network (its header and `quantile`)
`[code-11]`. **Each cell is a median, with the slowest of the 20 samples beside it** [s1]. The
script calls the second figure p95, and at N=20 it is not one: its `quantile` takes
`sorted[min(n-1, floor(q*n))]`, which for q = 0.95 and n = 20 is index 19, the slowest sample
`[reviewer]`. So "15,582 ms" is one call. The medians and the read's slowest are in the decision
entry (as "p95"); the slowest of run and edit, and that the cells are medians, are the
coordinator's word to the writer `[reported]`. **The table's only records are the sentence in
the decision entry and the bench script** [s11]: the raw samples were left in a scratch
directory and are in no repository, there is no row for it on the scoreboard in `docs/speed/`
(directive 5a asks for one), and the table cannot be recomputed from anything committed, only
re-measured. The script can write every sample to a file (`WORKSPACE_BENCH_JSON`) `[reviewer]`;
the next run of it belongs in `docs/speed/` with its commit, and this section then cites that
(15 item 9a).

**What the second column of figures does and does not say** [s1]. For a read the held stream's
slowest call was 1,002 ms against a median of 945, where the exec's slowest was 15,582: one
sample each, and consistent with "removes the tail" for a read without proving it. For an edit
the held stream's slowest was 3,421 ms on a median of 2,188: **for an edit the tail is not
removed**, and nothing in the transport would remove it, since most of an edit's time was then, (v27) before the dev loop, in the
daemon. The decision's reason is good for a read and a run and is not claimed for an edit.

| Through the hosted route, on raildev; median / slowest of 20 | An exec per call | The held stream |
|---|---|---|
| `sandbox-read` | 1,797 / 15,582 ms | 945 / 1,002 ms |
| `sandbox-run` | 1,834 / 2,501 ms | 1,019 / 1,126 ms |
| `sandbox-edit` | 2,688 / 4,081 ms | 2,188 / 3,421 ms |
| Sockets opened | one per call | one for 60 calls |

Where a held read's 945 ms goes, by the same entry `[measured-H]`: about 540 ms is raildev's
Backboard answering any authenticated request at all (a bare `me` query costs 354 to 633 ms
there); about 330 ms is the round trip to the gateway, which is geography (7.4). **An edit costs
about 1.5 s inside the daemon with no network at all** `[measured-H]`. (v24) That was the daemon of the day, where every edit led to a build. With the dev loop the daemon answers `/edit` in tens of milliseconds and the edit is live 0.4 to 0.5 s after the write at the median (**measured**, `docs/speed/loop.md`, the small-sandbox table; 0.2). The sums in this paragraph and the next that use 1.5 s are history. The hosted figures were not measured again: **unknown**. (v27) The sentences that follow are v21's and are about the 1.5 s: it was the daemon's to cut, and the dev loop cut it. That is the daemon's to
cut, and by the entry "the larger prize than any transport"; it is also fifty times 7.4's target
of 30 ms for the daemon's work. 7.4 now carries both, the target and this number, and says what
the daemon's owner is cutting it to. **These figures are from different rows of the bench and do
not add** [s2]: 540 + 330 + 1,500 is 2,370 ms, more than the held edit's median of 2,188. The
1.5 s is the row measured in the VM, the 2,188 the hosted row, and the 540 and 330 are the
decomposition of a read; each is a median of its own 20 samples. Taken at face value the hosted
edit leaves about 1.3 s for the daemon after the read's two shares; "about 1.3 to 1.5 s of a
hosted edit is the daemon" is as much as the numbers support.

**What this changes in 7.1 and 7.4, which were measured on a stream held from the user's
machine.** Those sections describe the prototype's channel and stay true of it. In the
production home:

- **Backboard is on every call's path.** 7.1's "no part of Backboard is on the per-message path"
  (39 of 39 round trips through a Backboard reload) is a property of the prototype's channel
  only. Through the hosted route a call needs a Backboard process to answer it, and section 10's
  row says what a restart then costs.
- **R is not the cost of a call.** 7.4's R, 316 ms on raildev, is one message on a stream held
  from the user's machine. A hosted held read was 945 ms on the same raildev. Section 8's
  per-turn sums ("2R", "20R") are the prototype's and are labelled so; section 8's opening puts
  the hosted sums beside them. Like for like, whole calls against whole calls [s2]: 3.2 s for
  one edit and one verified run through the hosted route, against about 2.1 s on the prototype's
  channel with the daemon's edit counted (2R = 0.6 s is transport only and is not the
  comparison). What they are in production is unknown. (v24) The prototype's side of that comparison has moved: a later verified turn through door B was measured at 1.3 to 3.6 s (0.8, S1). The hosted side has not been measured since.
- **The pipelined beat** (k independent calls in about R in all) needs the calls to share a
  stream. Requests in flight do share a held stream and are matched by id (unit-tested: "matches
  replies to requests by id, in whatever order they come" `[unit-H]`), but each is its own HTTP
  call to Backboard and pays Backboard's own share each time. What k calls at once cost through
  the hosted route was not measured.
- **Socket opens.** New socket upgrades are limited to a burst of 50 and 120 a minute per
  principal `[reviewer]`. A held stream opens one socket per sandbox, user and process for as
  long as calls keep coming within 5 minutes of each other.

**Unknown.**

- **Production's milliseconds.** Nothing here was measured anywhere but raildev, and raildev
  cannot say them: its gateway VM is in another region behind a relay `[measured-A]`. The table
  proves counts (sockets, round trips) and shares; it is not a forecast.
- **The 540 ms.** raildev's Backboard is a development process on a laptop. What an
  authenticated request costs a production Backboard was not measured by anyone this writer
  knows of: `[unknown]`. It is more than half of a held read on raildev, so the held read's
  production figure cannot be estimated from the table.
- Whether raildev runs more than one Backboard process: `[unknown]` (as in v10).

**Unit-tested, and not proven live.** Each of these had unit tests in the monorepo at
`96122e539c` `[unit-H]`; the test file is still on the branch at `97c39b5619`, and the writer
did not read it again there. None has a recorded live run (the hosted tools' live proofs
were in flight when v15 was written and no result has reached this repository):

- **`sandbox-search`.** The bench sends a read, an edit and a command that does nothing
  (`scripts/sandbox/bench-workspace-tools.ts`, header) `[code-11]`; search and list are not in
  it.
- **A command over 90 s, read back by its name.**
- **The refusal paths**: a stale hash, old text that is absent or there several times, a write
  with no hash over a file that exists, a run whose edit was refused, the flag off, no daemon
  answering.
- **Reopen after a real drop**: the gateway or the VM's side closing a stream under a request.
- **The 5-minute idle close**, and the next call opening a stream.
- **Several Backboard replicas** serving one sandbox's calls: two processes each holding a
  stream to the same sandbox, and a caller's consecutive calls landing on different ones. By
  reading it is safe, because no process keeps anything; it has not been run, and raildev may
  not be able to run it.

Section 15 item 9a lists these as runs. Until they are made, the decision stands on the three
reasons above, on unit tests, and on N=20 of three operations.

**Keeping a returning user's sandbox alive: built on the branch, never run live** [s3]. On
the branch at `97c39b5619` (from `f33b97b5bb`, "sandbox workspace tools keep a returning
user's sandbox alive") `[code-12]` `[code-16]`: the hosted connector reads the counted
session's pid beside the daemon's record and, while it is not running, writes
`session: false` and the project's directory beside the reply
(`sandboxWorkspaceConnector.ts`); the transport, on such a reply, starts the counted session
as a durable exec under a name of its own, beside handing the reply to the caller, one start
at a time per sandbox, none for 30 s after one, and only for a directory that is a
workspace's (`startSessionIfEnded` in `sandboxWorkspaceTransport.ts`). Its unit tests, by
title: "is started again by a reply that says it has ended, beside handing the reply over",
"starts one at a time", "starts nothing while the session runs", "starts nothing in a
directory that is not a workspace's", "a start that fails does not fail the call" (read at
`f33b97b5bb`, not run). Each call also still resets the idle timer when it starts
(`extendSandboxLifetimeSoon`).

**What that leaves.** (1) No live run: that raildev was reloaded on this commit is
`[reported]`, and W17 (h-hosted) has not been run. (2) **The hosted create starts no
session in the first place**; not built anywhere. A sandbox made and worked on only through
hosted calls gets its session from the first reply that says there is none. (3) The hosted
transport is a client that is told only by a reply: nothing says it answers the daemon's
upward notice (4.6, item 3), so a command it left running by name, in a sandbox whose
session then ends, is held by nothing until the next hosted call. (4) Before `f33b97b5bb`
the handler started no session and only reset the timer when a call started, so a sandbox
could be reaped under a hosted call still waiting `[reviewer]`; that is the branch through
v14 and is no longer what the branch holds. The work is listed in 9.1 item 8, the leg in
W17 (h-hosted), the run in 15 item 9a.

### 16.1 How Railway's MCP ships today

Paths are in the platform's monorepo unless they start `cli:`, which is the Railway CLI's public source
at tag v5.77.2 (commit `1a71951`). `[code-6]` unless marked.

(v24) Nothing in 16.1 was read again for v22, v23 or v24. Each statement is as read at the commit its tag names. The branch's head (`97c39b5619`) and the CLI's tag may have moved: **unknown**.

- **The MCP server is hosted, and it is Backboard.** Its code is
  `packages/backboard/src/handlers/http/routes/mcp/` (the endpoint in `index.ts`, the server
  factory in `server.ts`, the tools in `tools/`). It answers at the root of `mcp.*` host names and
  at `/mcp` (`routes/index.ts` lines 61 to 62; `mcp/tokenAudience.ts` `isMcpEndpointRequest`); the
  production load balancer routes `mcp.railway.app` and `mcp.railway.com` to it
  (`packages/backboard-proxy/deploy/terraform/production/load_balancer.tf` lines 368 to 371).
- **Sign-in is OAuth, with Backboard as the authorization server.** A request with no credential
  gets a 401 that points at the protected-resource metadata, which names Backboard as the
  authorization server; authorization code with S256, refresh, and the device grant are offered
  (`mcp/index.ts` lines 107 to 180 and 750 to 800; `mcp/authorizationMetadata.ts`). Project tokens
  are refused. `tools/list` is answered without a credential.
- **Three callers reach the same tool registry**, each a "surface" (`mcp/tools/index.ts`,
  `REGISTRY`): `http` (an editor or agent host, over OAuth), `ssh` (dev.new), and `agent` (a cloud
  agent's machine, which presents its own machine token; `mcp/agentTokenAuth.ts`,
  `mcp/index.ts` line 1003).
- **How an agent is wired to it: by URL, or through the CLI.** By URL:
  `claude mcp add railway --transport http https://mcp.railway.com`
  (`packages/frontend/src/components/agents/agentData.tsx` line 270). Through the CLI:
  `railway setup agent` installs Railway's skills, writes an MCP entry into each editor it finds,
  and logs in (`cli:src/commands/setup.rs`) `[code-7]`. What it writes
  (`cli:src/commands/mcp/install.rs`, `McpTransport`) `[code-7]`: by default
  `mcpServers.railway = { command: "railway", args: ["mcp"] }`, the CLI's bridge to the hosted
  server; with `--local`, `args: ["mcp", "local"]`; with `--oauth`, the plain URL
  `https://mcp.railway.com`, so the editor signs in itself. `--remote` is kept as a no-op alias of
  the default. For Claude Code the file is `~/.claude.json`. Backboard's briefing for agents says
  the local MCP "is preferred" when configured
  (`packages/frontend/src/lib/agents-briefing.ts` line 125) `[doc-6]`; the CLI's own default is
  the bridge.
- **`railway mcp` exists and is a bridge. It serves no tool of its own.** A bare `railway mcp`, and
  `railway mcp proxy`, run `serve_proxy` (`cli:src/commands/mcp/mod.rs`) `[code-7]`: a stdio
  process on the user's machine that forwards every message to `mcp.railway.com` over streamable
  HTTP, with a fresh bearer from the CLI's stored login on each request
  (`cli:src/commands/mcp/proxy.rs`, header) `[code-7]`. The one thing it adds is the linked
  project's id on a `tools/call` that names no scope (`inject_link_context`) `[code-7]`. It
  registers no tools and adds nothing to a result. Its header says: "Server-initiated messages (the
  optional GET SSE stream) are not proxied" `[code-7]`. That caveat does not cover the hosted
  server's question: the server returns its question as the result of the call
  (`inputRequired`, the monorepo's `mcp/tools/localAgent.ts` lines 88 and 192) and reads the
  answer from the next call's arguments (line 93), and the bridge writes every event of a call's
  reply to the editor (`stream_sse`, `emit_sse_event`) `[reviewer]`. So the bridge carries it.
  Whether a given editor shows it to a person is `[unknown]` and needs a run.
- **The CLI can serve tools that read the user's directory, in a different mode.**
  `railway mcp local` is an in-process server with about 45 tools backed by GraphQL
  (`cli:src/commands/mcp/handler.rs`, `#[tool_router]`) `[code-7]`. One of them, `deploy`, reads
  the user's current directory and uploads it (`create_deploy_tarball` on
  `std::env::current_dir()`) `[code-7]`. So a tool in the CLI's process can reach the user's files,
  git and Docker. **But `local` and the bridge are alternatives: no mode serves the hosted tools
  and local tools from one process** `[code-7]`. An editor can be given both entries; then the
  agent sees two servers.
- **Two CLI commands already do what two of the prototype's local pieces do.**
  `railway sandbox forward` forwards local ports into a sandbox (`cli:src/commands/sandbox.rs`,
  `Commands::Forward`) `[code-7]`. `railway dev` runs a project's services on the user's machine
  with Docker Compose (`cli:src/commands/dev.rs`) `[code-7]`. Neither was run.
- **The hosted server already offers the sandbox-as-tool pattern, for a cloud agent's machine.**
  `start-local-agent-run`, `agent-bash`, `agent-read`, `agent-write`, `agent-edit` and
  `finish-agent-run` are on the `http` surface behind a flag: "the client's own model does a cloud
  agent's work", in the machine, through tools (`mcp/tools/localAgent.ts` lines 40 to 46;
  `mcp/tools/index.ts` lines 551 to 561). Each call is one exec into the machine
  (`controllers/cloudAgent/localAgent.ts` lines 410 to 437).
- **A hosted tool, other than the six of 16.0, does not hold a stream to a machine between calls.** The handler builds a new
  server for every request and "carries no caller state" (`mcp/index.ts` lines 432 to 438; the
  same sentence says the handler does own an event bus and keep-alive timers that outlive a
  request). A tool that reaches a machine opens its own `/ws/exec`, runs one command to completion
  in an ephemeral session, and closes (`gateways/tcpProxy/exec.ts` lines 66 to 78). An ephemeral
  session is never in the VM's durable-session list (the same file, lines 72 to 74 `[reviewer]`), and a held
  ephemeral stream does not hold the idle reaper off: a sandbox with a one-minute idle timeout was
  destroyed at 67 s under a live one `[measured-B]` (`docs/speed/backboard.md`, "What keeps a
  sandbox alive").
- **The limits on a hosted call.** The load balancer ends a response at 120 s
  (`MCP_EDGE_TIMEOUT_MS` in `mcp/limits.ts`; `load_balancer.tf` line 71). `agent-bash` waits at
  most 90 s, not 120, because the step's own bookkeeping needs room inside the edge's limit
  (`MAX_BASH_WAIT_SEC`, `mcp/tools/localAgent.ts` lines 66 to 69). `mcp/limits.ts` also defines
  `MCP_CALL_HOLD_MS = 240_000`, the time a call is held before it "returns early with a way to
  pick back up" `[code-7]`; how a 240 s hold sits inside a 120 s edge was not read to the end, and
  a builder of hosted tools has to settle it: `[unknown]`.
- **There is a precedent in Backboard for connections held per process and served across pods.**
  `clients/mcpTunnels.ts` (line 64) holds the connector tunnels' WebSockets in the process that
  accepted them and serves them to Backboard's other processes over NATS. The six tools' held
  stream (16.0) is simpler than that and deliberately so: each process holds its own stream to a
  sandbox and nothing is served across processes, because nothing needs to be.
- **Sandbox tools exist but not for editors.** `create-sandbox` and `list-sandboxes` are
  registered for `ssh` and `agent` only (`mcp/tools/index.ts` lines 592 to 593). `create-sandbox`
  clones nothing.
- **Work already enters by clone and leaves by push, for an environment fork's sandbox.**
  `fork-create` gives a fork a sandbox with "every GitHub repo the fork's services use cloned"
  (`mcp/tools/forkSandbox.ts` lines 194 to 204); `fork-exec` runs one command there; `fork-push`
  commits and runs `git push origin HEAD:refs/heads/<the fork's branch>` in the sandbox
  (`mcp/tools/forkPush.ts` lines 31 to 43), and that push "redeploys the fork's services from it"
  (line 77). All three are on the `http` surface. A cloud agent's machine pushes with plain
  `git push` through a credential helper that asks Backboard per operation
  (`routes/gitCredential.ts` lines 22 to 49): the credential is Railway's GitHub app's installation
  token where the owner can push, else the owner's own OAuth token (lines 39 to 41) `[code-7]`.
  Pull requests are opened with `manage-pr`, which is on the `agent` surface only (line 599).
  Which identity authors the pull request in each case was not read: `[unknown]`.
- **A machine in Railway reaches the hosted server directly.** A cloud agent's machine runs a
  stdio proxy that dials `mcp.railway.com` as the member it acts for, "the same server an editor
  connects to" (`packages/express-agent/src/mcp/mod.rs` lines 55 to 62;
  `src/agents/reconcile/desired.rs` lines 208 to 215). No process on a user's machine is involved.
- **The `mcpTunnel` files are the connector tunnel, and it points the other way from what this
  design needs.** `packages/connector-tunnel` is a program a customer runs inside a private
  network; it opens one outbound WebSocket to Railway and lets Railway send requests to named MCP
  servers on the customer's side (`README.md` lines 1 to 5). `clients/mcpTunnel*.ts` is
  Backboard's half (`clients/mcpTunnels.ts` line 64; `clients/mcpTunnelFetch.ts` lines 14 to 17).
  It carries HTTP requests to an MCP endpoint whose URL the customer configured. It is not a route
  to a user's files, git or Docker, and nothing in it reaches a sandbox. `agentMcpBridge.ts` is a
  different thing again: the endpoint a machine in Railway dials for the context integrations its
  workspace attached; it serves no platform tools (lines 57 to 62).
- **The six tools are on the hosted server, behind a flag, as a prototype.** On
  `road-to-glory` (the owner's working branch), whose head is `97c39b5619` `[code-16]`: five commits on those files,
  `96122e539c` (the prototype, the head on the day v11 was written `[code-11]`),
  `c3553e93c6` (the held stream as default), `f33b97b5bb` (the session's start),
  `04c57fe1c2` (the hash required; the give-up words) and `97c39b5619` (no hash in a
  refusal). v7 to v10 read an earlier copy at `7121419547`, in a worktree and on no branch. The checkout raildev's Backboard
  runs from had no uncommitted change under `packages/backboard` when v11 read it, so what v10
  said of that checkout (an uncommitted earlier copy of the files) is no longer so
  `[code-11]`; whether the running Backboard had loaded that commit was not checked. 16.0 says
  what the tools do. **They are part of this design since production-home-3**: 9.1 item 8 names
  them, and 16.0 names what of them is measured, unit-tested and not proven. No invariant of
  section 11 named them through v11; **W25 does now** (new in v12; no test). W8 (a stale edit is
  refused, never merged) and W9 (a `once` command runs at most once) are the daemon's. v11 said
  they "hold for any caller": W9 does; **W8 holds for any caller only once the daemon refuses an
  edit of an existing file that carries no hash** (7.2). It does since `9950aa0`, by the code and
  its unit test, not by a live run; the hosted tools require it since the branch moved to
  `97c39b5619`, and the prototype's server passes the caller's since `2850922`. W15 (one round
  trip per call)
  is stated for the prototype's channel and needs a hosted leg before it can be claimed there.

### 16.2 The table

"Lacks today" is what would have to exist in production and does not. Section 9.1's Backboard
items (disk-only checkpoint, `Sandbox.name`, capture on teardown, `discard`) are needed by every
row and are not repeated. "Hosted server" is Railway's hosted MCP server in Backboard. "CLI
(outside directive 5)" means the home is a program this project may not change.

| Piece | In the prototype | Production home | Stands in for | Lacks today |
|---|---|---|---|---|
| The in-sandbox daemon (the core) | rlocal's own source, uploaded from the user's machine to `/opt/rlocal` at create and run with `node` as a durable session (`src/sandbox.ts`: `stageSync` of `"tool"` in the bring-up, and `daemonCommand`, started by `startDurable`) `[code-6]`. **The tree is compared by its digest first** (commit `56a1c76`; `stageSync`) `[code-11]`: the sandbox keeps the digest of the tree it holds in a marker file (a hash of every file's mode and content, never a time), and the script that rides in the bring-up's exec reads it before it touches anything. If the sandbox already holds exactly this tree (another checkout of the same code sent it, or a copy inherited it from its source), it is left as it is, whatever this checkout's own record says. If it holds the tree this checkout last sent, only the difference is applied. If it holds anything else, nothing is touched, the script says which tree is there, and the bring-up says why the whole tree then travels. What is staged still rides in that one exec: nothing when the checkout's record already matches, the difference when it does not, the whole tree when the checkout has no record; "left as it is" means not unpacked, not that no byte was sent. (v24) v21 said here that the same code syncs the project tree on the old path. That path is deleted (0.1): `stageSync` is called for the tool's tree only (`src/sandbox.ts`). Unit-tested (`test/sandbox.test.ts`, "a sync sends the whole tree once, then only what changed, and refuses ... when the sandbox holds something else", extended in that commit) `[unit-11]`; no time is claimed for it here. | The sandbox. The same process with the same role, with full hardening: every invariant of section 11 that names the daemon. | Nothing: it is the real piece. Only its delivery is a stand-in: the upload from the user's machine stands in for an install that needs no user machine. | A published build of the daemon, and a step at create that puts it on the disk. Whether that is the sandbox image (out of this work's reach, directive 5) or a fetch at create is `[unknown]`. |
| The six workspace tools (read, write, edit, search, list, run) | `mcp/workspace.ts`, inside a stdio MCP server on the user's machine; each call is one request on a stream held from that machine (`src/connection.ts`). The file imports only `node:crypto` and reaches everything through the `Channel` it is handed `[code-6]`. **The file needs nothing on the user's machine. The call does**: which sandbox it means, and which fork is home, are read from the checkout (16.3). | **The hosted server, over a held stream (16.0; production-home-3).** The `http` surface, beside `agent-read`, `agent-write`, `agent-edit` and `agent-bash` `[code-6]`; a prototype is on the monorepo's branch `[code-11]`. A process on the user's machine that holds the stream (v10's candidate L) is the prototype's stand-in and nothing more. | The local MCP server and the stream it holds stand in for the hosted tools and the stream a Backboard process holds. | (a) **which sandbox a call means, with no checkout and no local record**: the call names the sandbox (by `Sandbox.name` or id) and its environment, which is what the prototype on the branch does `[code-11]`; or a project's linked environment has exactly one; (b) **where "home" lives after a keep** (6.6): today a file in the checkout; in production Backboard's listing carries it (a field on the base's and the kept fork's records, which outlives the base), or every call names its sandbox; the base's daemon cannot be the only owner, because the base idles out as 6.6 says it will, and a handler that keeps nothing between requests cannot be the owner either; which of the two is open (16.7); (c) **the plan for every view computed in the sandbox**, not only for create (16.3); (d) **the verified record kept by the daemon alone** (it already records one when it runs the check itself; the copy in the checkout goes). Also: the `exec` transport removed ((v27) the default is already `held`, 16.0; the exec is still in the code behind it); the live runs of 15 item 9a; **`hash` required on every edit of an existing file, in the hosted tool's schema and refused by the daemon without it** (7.2; decided: on the branch the caller sends a hash only if it chooses; the daemon refuses an edit without one since `9950aa0`. v12 concluded "the production home is at present weaker than the stand-in on W8" because the prototype's server attached its own; that was wrong: the server's hash did not stop a repeat, and the stand-in stopped attaching one at `2850922`, 7.2. All three are built and on the branch at `97c39b5619`, with no live run); the give-up words "not known whether carried out" (16.0); nothing needs a definition of "caller" for the hashes; the daemon's kept replies are kept by request id, not per client (16.0); and the limits: a hosted call ends at 120 s `[code-6]`, where `railway_run` allows 600 s (`runTool`), `railway_check` waits at the barrier for up to 15 minutes (`workspaceCheck`) and `railway_status` takes `wait_seconds` `[code-7]`, so each comes down to the edge's limit and 7.2's "still running, read it by name" carries the rest. |
| Status, check, logs, env, show, plan | The MCP server evaluates the plan file in the user's directory on every call, computes the canvas there, and finds the sandbox from records under `.railway/local` (16.3) `[code-7]`. **Needs the user's directory on every call.** | With the tools: the hosted server, calling Backboard's controllers in process and the daemon for the rest. The plan and the canvas come from the daemon, which has the workspace (9.3 already moves the build there). | The rlocal client stands in for hosted tools; the `raildev token` stands in for the OAuth sign-in. | (a), (c) and (d) of the row above. A route on the daemon that returns the plan and the view. `railway_check`'s fetch of the preview pages, which runs on the user's machine today (`requestPages`): from a hosted server it is a request from Railway to the sandbox's public address, which works only for a public preview. |
| Create, fork, sweep, save, resume | The MCP server starts `bin/rlocal` from the checkout as a job (`startUp`, `startFork`, `runCli` in `mcp/remote.ts`), which sends GraphQL to raildev's Backboard (`src/raildev.ts`) and spawns `railway sandbox exec`. It reads the plan from the checkout and keeps job logs, the fork list and the sweep's rows under `.railway/local` `[code-7]`. **Needs Backboard; and the user's directory for the plan and for records that only it holds.** | The hosted server, calling Backboard's controllers in process, as `create-sandbox` and `fork-create` do `[code-6]`. The fork list is Backboard's own listing; the sweep's rows are kept by the base's daemon. | As above. | `create-sandbox` for editors (it is `ssh` and `agent` only `[code-6]`); the plan computed in the sandbox with no checkout; a job's progress read from Backboard or the daemon instead of a local log; a sweep or a bring-up longer than 120 s reported as running and read back, or served through the tasks extension the hosted server registers for two kinds of task today (the monorepo's `mcp/server.ts` lines 175 to 176 `[code-6]`). |
| Down, and `keep=` | As the row above, plus: before a destroy with `discard` the client verifies its export complete (5.4; `exportForDestroy`, `sandboxDestroy`) `[code-6]`. **Needs the user's repository**, for that export. | Follows "Export" (16.4): the hosted server destroys with `discard` only when the daemon reports that every commit and the last snapshot are in the place the export goes, with no file changed since; otherwise it destroys without `discard` and Backboard captures (5.4 as written). | The client's check of its own fetch stands in for a check the daemon and the remote can answer. | The row "Verification before `discard`" below. |
| Seed | `src/seed.ts`, on the user's machine with the user's git: a bundle of the checkout's history plus one labelled commit of uncommitted changes, through the Files API `[code-6]`. **Needs the user's repository.** | **By `git clone` in the sandbox at create, so nothing local is needed**, when the start commit is on a remote the platform can read. Where it is not (uncommitted changes, unpushed commits, a repository with no remote, a directory that is not a repository): the **CLI (outside directive 5)** makes and sends the bundle, as `src/seed.ts` does; the CLI's `deploy` tool already uploads the user's directory from the same process `[code-7]`. The mixed case is 16.6. | The bundle from the checkout stands in for a clone at create. | A clone at create for a plain sandbox: `create-sandbox` clones nothing; `fork-create` clones, but only for an environment fork, and only GitHub repositories the fork's services deploy from `[code-6]`. Other git hosts: nothing found `[unknown]`. Whether a raildev sandbox can reach a git host at all is `[unknown]`; it cannot reach raildev's own gateway `[measured-S]`. A bundle seed in the CLI: not there, and not this project's to add. Seed time by either route is unmeasured. |
| Export | `src/export.ts`, in the attached client: the daemon writes a thin bundle, the client reads it through the Files API and fetches it into the user's local repository as refs `[code-6]`. **Needs the user's repository.** Nothing reaches a shared remote. | **A proposal with unknowns, written out in 16.4. Fixed whatever its answer: no work in progress and no unverified commit is ever pushed to a branch; only the verified commit goes to a branch, at ship.** Proposed: the daemon pushes snapshots to the user's remote under a ref namespace that is not a branch; where that is not possible, snapshots stay on the sandbox's disk and in its capture, and the CLI (outside directive 5) fetches them to the user's repository as the prototype does. | The fetch into the local repository stands in for a place off the sandbox that the work is always in. | Everything in 16.4: whether a host accepts the namespace; what fires on such a push; a push credential for a plain sandbox (`fork-push` refuses anything that is not an environment fork's sandbox and pushes only to the fork's own branch `[code-6]`); the cost of a push per generation, unmeasured. |
| Ship | `mcp/ship.ts`, on the user's machine: the user's `git` pushes the verified commit, the user's `gh` opens the pull request, `git merge-tree` predicts the merge `[code-6]`. The confirmation before a merge is the person's approval of the tool call in their agent host, through either door (6.5; ship-confirmation-one-rule, `a79506d`, unit only). **Needs the user's repository.** | With the tools, on the hosted server: the push of the verified commit runs in the sandbox, the pull request is opened through the hosting site's API (as `manage-pr` does for a cloud agent `[code-6]`), and the merge prediction runs in the sandbox's repository after a fetch of the target. **A hosted ship's merge is gated exactly as Backboard already gates a destructive tool, with no rule of its own** (decided, not built: `docs/decisions.md`, hosted-ship-follows-destructive-rule, which replaces the open question of hosted-ship-needs-a-person; d3 of round 19). Three cases, each a gate that exists: a client that takes a question is asked, and a decline cancels; a person's client that cannot be asked runs on its own host's permission prompt, and the result says "merged on your host's approval of this call"; a cloud agent's VM or an unattended turn has the merge held on a card a signed-in person answers in Railway, and until then gets the pull request's address. For a remote the platform cannot push to, and for a commit that changes a workflow file (16.4, unknown d): the CLI (outside directive 5), with the user's own git. | The user's own `git` and `gh` stand in for a push from the sandbox and a pull request through the site's API. | **Nothing new to ask with: ship registered as a destructive tool, and the result's sentence.** v20's cell asked for "a way to ask that fails closed"; under ship-confirmation-one-rule nothing of ship's own asks, so that is not what is lacking. What the round-19 reviewer asked instead was a way for the hosted server to know that a ship call came from a person's agent host at all. **Read in Backboard, it cannot know that from the token, and it does not need to** (`packages/backboard/src/handlers/http/routes/mcp/` at `6f6c85bcf0`; read by the tools' owner for the decision and then by the writer, `[code-21]`): the call's `authMethod` is one of anonymous, `agent_vm`, `oauth` or `api_token` (`index.ts:920-926`), and none of them says a person approved this call. But the two gates that do place a person already exist for a destructive tool (`tools/createMcpTool.ts:1047-1061`): a client that can take a question is asked, and an agent principal is asked and fails closed; "an editor that cannot be asked ... is left untouched ... it runs on its own permission prompt (destructiveHint)", in the code's own comment; a decline answers "Cancelled — the user did not approve this action" (`:1043-1045`); a cloud agent's destructive call waits for a person to answer its card in Railway (`awaitBrowserAnswer`, `:617-622`; the two kinds of asking and the unattended turn, `tools/oauthAccess.ts:449-467`). So what is lacking is small and all of it is unbuilt: `sandbox-ship` with `merge=true` registered as a destructive tool so these gates apply to it; the sentence "merged on your host's approval of this call" in the result of the middle case; the pull request's address returned while a card is unanswered. **Not built; a change in Backboard, which needs a quiet window. Not read by the writer**: `mcp/tools/localAgent.ts:85` and the monorepo's `mcp/server.ts:166-168`, which v20's cell cited at `[code-7]`; whether a token used by a script with no host at all meets a prompt anywhere is `[unknown]`, and by the code read it is the middle case, running on a host's prompt that does not exist. That gap is Backboard's for every destructive tool, not ship's alone, and the decision accepts it by taking no rule of its own. Also lacking: `manage-pr` for editors and for a sandbox (it is `agent` only `[code-6]`); the merge prediction run in a sandbox. What differs for the user is listed in 6.5. |
| Client duty: starting the session that keeps a sandbox alive (4.6) | The design's one session is `rlocal-alive` (4.6), started by the first client to attach. Since commit `5eeee3f` the command a client starts becomes `rlocal alive` in a sandbox and starts the daemon detached (4.6) `[code-10]`; (v27) the client starts it again on the answer to a later call that says `session: false` (`startSession`, `src/connection.ts`; unit, no live run); v10 said no client yet did. **Needs a process outside the sandbox, nothing of the user's machine.** | **None today.** Needed: the hosted create starts `rlocal-alive` as one durable named session, and **every hosted call that finds it ended starts it again** [r8] (lifetime-and-labels, item 3: every call, not only one made while there is work in hand; the call is itself the work). As in 4.6, it is started on the call's own answer, with no round trip added. The decision "is there work in hand", and so when the session ends, stays with the daemon. | The client stands in for the platform starting it. In the prototype the client now does the second half (4.6, `src/connection.ts`) `[code-11]`. | A hosted tool that starts a durable session, and the sign that the session has ended reaching the handler. Through v14 the hosted tools started only ephemeral sessions, which are never in the session list and hold nothing alive `[code-6]` `[measured-B]`, and Backboard's own connector passed `id`, `status` and `reply` only `[code-11]`, so a sandbox worked on only through hosted calls lived by the idle timer each call resets [s3]. **The second half is built and on the branch** (at `97c39b5619`): the connector saying `session: false` and the transport starting the session (monorepo `f33b97b5bb`, unit-tested, never run live) `[code-12]` `[code-16]`. The first half, the hosted create starting the session, is built nowhere. That a durable session with a running process holds the reaper off is measured (4.6) `[measured-B]`. |
| Client duty: the heartbeat (4.6) | Designed (4.6: it covers a request that has been sent and has not arrived), not built: `heartbeat()` is one line of an interface in `src/connection.ts`, and nothing in `src/` or `mcp/` calls it or `sandboxHeartbeat` `[reviewer]`. | The hosted server: the handler of each call that names a sandbox resets the sandbox's idle timer in process. The mutation exists (`graphql/v2/schema/sandbox.ts` line 851) `[code-7]`. **The six hosted tools do this**: `openWorkspace` calls `extendSandboxLifetimeSoon` on every call, not waited for `[code-11]`. | The client's heartbeat stands in for the server's own. | For the six tools, nothing. For the other hosted tools that name a sandbox, the same call. |
| Client duty: the environment's variables at ready step 8 (5.2) | A client reads the environment from Backboard and hands the scoped facts to the sandbox (`readEnvironmentFor`, `scopeSnapshot`, `src/sandbox.ts`) `[code-7]`; a fork "waits in `preparing` for a client". **Needs Backboard, nothing of the user's machine.** | The hosted server, at the call that created the fork or the restore: Backboard holds the variables, so the handler that creates the sandbox delivers them in the same call, and a fork made by a sweep gets them from the sweep's handler. A sandbox that is `preparing` when a later call arrives gets them then. | The client stands in for Backboard delivering what it already holds. | The delivery in the create and fork handlers. "Waits in `preparing` for a client" becomes "waits for the next hosted call"; `status` says so. A fork that the platform makes with no call at all (none is designed) would wait for ever; rule: none is added without this. |
| Client duty: starting a copy's services after ready (5.2) [s9] | Since `/ready { start: false }`, the ready procedure of a fork or a restore ends `open` with nothing running, and the client's own `rlocal up` in the copy starts the services, with the copy's own public addresses (`makeReady`, then the bring-up's `rlocal up`, in `src/sandbox.ts`) `[code-11]`. **Needs a process outside the sandbox and Backboard (which knows the copy's addresses); nothing of the user's machine.** | The hosted handler that created the fork or the restore: it is the one caller that has the copy's own addresses, from the create it has just made. It asks `/ready` with `start: false` and then has the daemon start the services with those addresses, in the same call or as a job read back (a start can outlast 120 s). A sweep's handler does it for each fork. | The client's `rlocal up` stands in for the platform starting a copy's services with the copy's addresses. | A route on the daemon that starts services given the addresses (today the start is `rlocal up`'s own arguments, run by an exec from the client); the call in the fork and restore handlers. Without it, a fork made through hosted tools is `open` with no service running and idles out after one linger (5.2). (v24) As built now it does not idle out without services: the copy waits, not ready, for its caller's `up`, and after one linger the daemon starts the services itself (5.2; `awaitUp`). With whose addresses it starts them then was not traced: **unknown**. The row's need stands: a hosted handler has to start them with the copy's own addresses, or tell the daemon they are started (`/started`). "Who starts a fork's services, and with whose addresses" has, in a home with no client, no answer that is built. |
| Client duty: verification before `discard` (5.4) | The client that exported checks its own fetch (`exportForDestroy`) `[code-6]`. | The daemon and the place the export goes: the daemon names every commit and the last snapshot it holds, and the hosted handler confirms each is at the remote (16.4) before it passes `discard`. Where there is no such place (16.4, fallback), `discard` is never passed and every destroy captures. | The client's check stands in for it. | The check. And S9's promise that keep-one of twelve "takes no captures" then depends on 16.4's unknown (a): if snapshots cannot go to the remote, keep-one takes eleven captures. 5.4's sentence stays true of the prototype. |
| Door A's process: the relay | Built: `mcp/inside.ts`, the daemon's `/up`, `Connection.serve`. A tool call made in the sandbox goes up the held stream and is run by the MCP server on the user's machine `[code-6]`. **Needs a process on the user's machine and nothing else of it.** | None. The MCP server in the sandbox dials the hosted server itself, as a cloud agent's machine does today `[code-6]`. Home tools stay with the local daemon. | The relay stands in for a sandbox that reaches Backboard and its own forks by itself. | A sign-in for an MCP client in a plain sandbox: the `agent` surface accepts a cloud agent's machine token only `[code-6]`; the other way is that the user signs in there, as on any machine, by the device grant the authorization server offers `[code-6]`. It cannot be run on raildev, where a VM cannot reach the gateway `[measured-S]`: **so the relay stays the one route built.** |
| Door A's process: the port forward | Designed, not built: no code holds one `[code-6]`. The spike held it by hand with `ssh -N -L` `[measured-S]`. **Needs a process on the user's machine.** | **Production's route is 6.1's first route, the pairing link, with the forward held by the CLI (outside directive 5)**: `railway sandbox forward` exists for exactly this `[code-7]`. Not T3 Code's own SSH launcher: that forwards the port itself only when the environment is added by hand through T3's dialog `[measured-S]`, which is 6.1 item 4's fallback ("the hand work"), and whose user name with colons is `[unverified]`. | The door's process stands in for the CLI's forward. | A run of `railway sandbox forward` against a sandbox with the host's server in it (not run). Whether T3 Code can pair with a server at a sandbox's public domain, which would need no forward at all, is `[unknown]` (a sandbox can be created with a public domain for a port: `forkSandbox.ts` line 224 `[code-6]`). 6.1 item 4's open questions stand. |
| Door A's process: export | As "Export" above; the same code in another process. | As "Export". | As "Export". | As "Export". |
| The local-change note (7.3) | `checkoutBaseline` and `localNote` in `mcp/server.ts`: `git status` and file hashes in the user's directory, attached to the results of `railway_run` and `railway_check` on a sandbox `[code-7]` (not to every call; `namedStatus` does not attach it). **Needs the user's repository.** | **None.** A hosted server cannot see the checkout, and the CLI's bridge adds nothing to a result `[code-7]`: in the production home there is no note. It stays a property of the prototype's stand-in. The local-touch count is still measured by the harness. | Nothing; it is a door-B aid. | Nothing can supply it from a hosted server, and 7.3 loses it there: 7.3's items 3 and the note on `run`, `check` and `status` describe the prototype. What is left against local touches in production is the instruction of rule 9 and the count. The note in the CLI would be outside directive 5. |
| The local target (S8) | The same daemon on the user's machine, driving the user's Docker with Compose (`src/docker.ts`, `src/compose.ts`; `dockerAvailable`, checked in `mcp/server.ts`) `[code-6]`. **Needs local Docker and the user's directory.** | **The CLI (outside directive 5)**, on the user's machine. No hosted server can reach either. `railway dev` already runs a project's services there with Docker Compose `[code-7]`. The agent's tools for it would be served by a CLI process that serves local tools, and today that is `railway mcp local`, which is a separate entry from the bridge `[code-7]`. | rlocal stands in for the Railway CLI. | The daemon and the local plan inside the CLI; local tools in the same process as the bridged ones (no mode does both `[code-7]`). **S8, one of the nine jobs, has no production home this project can build**: it stays proven on the prototype. |
| Names the user sees | `refs/rlocal/<id8>/wip/…`, `refs/rlocal/<id8>/old/…`, branches `rlocal-<id8>/<branch>`, and the command `rlocal forget <sandbox>` (3.2), which is designed and not built: there is a function `forgetRefs` in `src/export.ts` and no command that calls it `[reviewer]`. | The same shapes under Railway's name: `refs/railway/<id8>/…` and `railway-<id8>/<branch>`; `forget` becomes a subcommand of `railway sandbox` in the CLI (outside directive 5), or, where the refs are on a remote (16.4), a hosted tool that deletes them there. A proposal; nothing depends on the spelling. | The prototype's names stand in for these. | The rename, at the time something is shipped. Not done in the prototype: 3.2 keeps its names. |
| Skills and the canvas | Read from the checkout's disk by the local MCP server: skill folders (`registerSkills` in `mcp/skills.ts`), `canvas.html` and its script (`mcp/app/document.ts`) `[code-7]`. **Needs the checkout, as files only.** | Skills: installed by `railway setup agent`, which already installs Railway's skills `[code-7]`. The canvas: a resource the hosted server serves from its own build. | The checkout's files stand in for both. | The skill published where `railway setup agent` takes skills from (outside directive 5); the canvas resource in Backboard's build. |
| Getting it onto a machine, and signing in | A checkout of this repository and a developer's raildev token `[code-6]`. | Hosted: one line that adds a URL, then OAuth in the browser `[code-6]`. Or the CLI as it is installed today, then `railway setup agent`, which writes the bridge entry and logs in `[code-7]`. | The checkout stands in for both. | Nothing for the hosted pieces. For the local ones, the rows above. |

**What the hosted home costs** is in 16.0: the measured table, what of 7.1 and 7.4 no longer
holds through the hosted route (Backboard on every call's path; R is no longer the cost of a
call; the pipelined beat unmeasured there), and what is unknown. v10's list here ("none has a
number yet") is replaced by it. One line of that list is still without a number: R gains a hop,
caller to load balancer to Backboard to gateway to VM, and the load balancer's share is nothing
raildev has.

### 16.3 What each tool and duty reads on the user's machine

Read from this repository's `mcp/server.ts`, `mcp/remote.ts`, `mcp/workspace.ts`, `mcp/ship.ts`
and `src/` `[code-7]`, following each tool from its entry to what it opens, in the workspace model
(a sandbox as the target). Functions are named, not lines, because those files are being edited.

**Everything on a sandbox starts at `siteFor`.** `remote.siteFor(options)` (`mcp/remote.ts`) runs
`evaluate(findConfigFile(options.cwd, options.file))`: it finds and evaluates the plan file in the
user's directory, and opens the state directory `.railway/local` beside it. Three records there
then say what a call means:

- `record(site)`: the sandbox's id, its environment's id, the forks and their domains, written at
  create. `boxOf(site, fork)` picks one of them.
- `<state>/mcp/target-<instance>.json` (`readTarget`, `writeTarget`): the target, the slice, the
  volumes, the template, and `home`.
- `<state>/mcp/verified-<id8>.json` (`readVerified`, `writeVerified`): the commit, tree and base
  the last green check recorded. **Since `884e9f9` this file is a copy of the daemon's
  record, read only when the sandbox cannot be asked** (6.5).

The file's own header says: "The plan the views draw is computed on this side." So **no tool is
"nothing local" as built**, and the column below says what each reads and what replaces it in a
home with no checkout. "Daemon" in the last column means a route on the in-sandbox daemon;
"Backboard" means its own listing or controllers.

| Tool or duty | Reads on the user's machine, as built | What replaces it in a home with no checkout |
|---|---|---|
| `railway_read`, `railway_search`, `railway_list`, `railway_edit`, `railway_write`, `railway_run` on a sandbox | The tool bodies (`fileTool`, `runTool` in `mcp/workspace.ts`): nothing; requests on a `Channel` only. The call: `channelFor` resolves the channel through `siteFor`, `boxOf` and `record(site).environment`; with no fork named, `homeFork` reads `home` from the target file; `railway_run` attaches `localNote` (`git status` and hashes of the checkout). | The call names its sandbox, or Backboard resolves the one a project has (16.2 a). `home`: the base's daemon and Backboard's listing (16.2 b). The note: nothing (16.2, the note's row). |
| The same six, with a sandbox named (`sandbox=`) | `reach`: `siteFor` again, then `remote.environmentOf(site)`, which fails with "this directory has no record of one" unless the checkout has a record or the server was started with `RLOCAL_RAILWAY_ENVIRONMENT`; then one Backboard listing (`liveIn`), and labels and `home` from the checkout's record and target file. | The environment comes from the signed-in caller's project or from the call. The listing is already Backboard's. |
| `railway_status`, `railway_show` | `siteFor`; `record`; `remote.snapshot`, which computes the canvas on the user's machine from the plan (`planInSandbox`, which also reads the checkout's overrides); local job files (`readJob`) for progress; `forksInFlight` from local job files. (v26) The agent's own status call now asks the daemon's `/state` once for the look and the git facts (0.13); the plan it draws is still computed here. (v24) A view's own look is given 6 s and is then answered from what this server last read (`viewLook`; 0.6). That kept answer lives in this process. | The plan, the canvas and progress from the daemon (16.2 c); forks in flight from Backboard. |
| `railway_check` | **Since `884e9f9`, against a sandbox: one `/run` with `check: true` to that sandbox's daemon, which records what passed; this row's first clause is as v19 read it** (6.5). (v26) That one `/run` now also carries the look and the git facts, so a check makes no exec and no `/git` request (0.13). `channelFor` as above; `localNote`; writes the verified record into the checkout (`writeVerified`); fetches the preview pages from the user's machine (`requestPages`). The older path (`sandboxCheck`) also reads the slice from the target file and the plan from the checkout. | The verified record is the daemon's alone (16.2 d; it already records one when it runs the check through `/run` with `check`, and `/git` returns it). Pages are fetched from where the server runs. |
| `railway_logs`, `railway_env` | `siteFor`; the plan from the checkout to name services (`sandboxPlanOf`); the slice from the target file; local job files; then one exec in the sandbox. | Service names from the daemon's plan. |
| `railway_plan` | The user's directory, for `.railway/railway.ts` or the link; the record, to say whether a sandbox exists. (v27) And one `/git` request to the daemon, with the checkout's own diff of the Railway file, for the "files differ" line (0.13). | The plan computed in the sandbox from the workspace (9.3), or read from the environment. |
| `railway_up` to a sandbox (create) | The user's repository (the seed); the user's directory (the plan, the upload of rlocal itself); starts `bin/rlocal` from the checkout as a job and reads its log. | 16.2, "Seed" and "Create". |
| `railway_fork` | `siteFor`; `record`; local job files; starts `bin/rlocal` from the checkout as a job (`startFork`); progress from the job's log (`forkProgress`). | Backboard's fork controller in process; progress from Backboard. |
| `railway_sweep` | `siteFor`; `record`; the plan from the checkout; the sweep's rows in a local file (`readSweep`, `writeSweep`). | The plan and the rows from the base's daemon. |
| `railway_save` | `siteFor`; `record`; local job files; runs `bin/rlocal sandbox save` from the checkout (`runCli`). | Backboard's checkpoint controller in process, after the daemon seals. |
| `railway_down`, and `keep=` | `siteFor`; `record`; the sweep's rows; runs `bin/rlocal sandbox destroy --keep` from the checkout, which exports into the user's repository and verifies it before `discard` (`exportForDestroy`, `sandboxDestroy`); then writes `home: <fork>` into the checkout's target file. **Needs the user's repository.** (v6's 16.2 said "only the plan and its own records"; that was wrong and this row is the one the code supports.) | 16.2, "Down" and "Verification before `discard`"; `home` as 16.2 b. |
| `railway_ship` | `reach` or `channelFor`; the daemon's verified record, and the checkout's copy (`readVerified`) only when the sandbox cannot be asked (since `884e9f9`; v19: "the newer of it and the daemon's"); `siteFor`; an export into the user's repository (`sandboxExport`); then the user's `git` and `gh` (`mcp/ship.ts`). Since `442f324` the record is one of three things the daemon says (`verified`, `lastCheckFailed`, `verifiedInSource`) and only the first lets a ship go; (v23) a ship that had to read the checkout's copy pushes and never merges (file-copy-never-merges); the checkout's copy is removed when the daemon has none. The merge's confirmation is the approval of the tool call in the person's host (6.5); nothing here asks. | 16.2, "Ship": the gate is Backboard's own for a destructive tool (decided, not built). |
| `railway_open` | `reach` or `siteFor`; the verified record from the checkout; one exec in the sandbox; then `attachRelay`, which needs this process to keep running. A port forward for what is designed. | 16.2, the relay's and the forward's rows. |
| `rlocal forget <sandbox>` (3.2) | Designed, not built as a command (`forgetRefs` in `src/export.ts` has no caller in `src/cli.ts`) `[reviewer]`. It would need the user's repository: it deletes refs there. | 16.2, "Names the user sees". |
| Skills and canvas resources | Files of the checkout (`mcp/skills.ts`, `mcp/app/document.ts`). | 16.2, "Skills and the canvas". |
| Any tool on the local target | Local Docker and the user's directory (`src/docker.ts`, `src/compose.ts`, `src/build.ts`). | None hosted. The CLI (outside directive 5). |
| Duty: the held connection | Nothing local: an exec stream through the public SDK (`src/connection.ts`). A process that stays up. | The Backboard process that served a call holds it, as a cache (16.0). No process has to stay up: one that goes takes its streams with it and the next call opens one. |
| Duty: seed and import | The user's repository (`src/seed.ts`). | 16.2, "Seed". |
| Duty: export | The user's repository (`src/export.ts`). | 16.4. |
| Duty: the relay | A running process, and nothing else (`mcp/inside.ts` `answerUp`; `Connection.serve`). | None needed (16.2). |
| Duty: the port forward | A running process and a local port. Not built. | The CLI's `railway sandbox forward`. |
| Duty: the local-change note | The user's repository (`checkoutBaseline`). | None hosted. |
| Duty: starting the durable session, heartbeat | Nothing local. The session: `startDurable` in `src/connection.ts`, a process outside the sandbox. The heartbeat: not built. | 16.2, the two duty rows. |
| Duty: starting a copy's services after ready [s9] | Nothing local: an exec of `rlocal up` in the copy, with the copy's addresses read from Backboard (`src/sandbox.ts`). A process outside the sandbox. | 16.2, the duty row: the hosted handler that made the copy. |
| Duty: environment variables at ready step 8 | Nothing local: read from Backboard (`readEnvironmentFor`). | 16.2, the duty row. |

**What the guard test proves, and what it does not.** `test/workspace-home.test.ts` reads
`mcp/workspace.ts`, follows its relative imports, and fails if any module it loads is not
`node:crypto`; it also checks that the file still sends its five routes on the channel it is
handed. So it proves one thing: **the bodies of the six tools use nothing of the machine they run
on.** It does not prove that a call to one of them can be served with no checkout: the call's
path (`channelFor`, `reach`, `homeFork`, `localNote` in `mcp/server.ts`, and `siteFor` in
`mcp/remote.ts`) is not covered, and by the table above that path reads the user's directory
every time. The decision record's sentence "a test now fails if the six tools import anything
local" is true of the file and of nothing more.

### 16.4 Export in production: a proposal, and what it changes in 3.2 and 6.5

**Fixed, in every home** (`docs/decisions.md`, production-home-2, item 3): no work in progress and
no unverified commit is ever pushed to a branch. Only the verified commit goes to a branch, and
only when the user says ship. S4's statement "pushed `<sha>` to `<branch>`: this is the verified
commit" keeps its meaning: ship is the one act that puts something on a branch of the shared
remote. v6's row ("by `git push` from the sandbox to the user's remote, on each snapshot") did not
say this and is withdrawn.

**What the prototype does, and why production differs at all.** In the prototype an export
reaches only the user's own disk: refs in the local repository (3.2), seen by nobody else. That
needs the user's machine. In a home with no process on the user's machine there are three places
the work can be between ships: the sandbox's disk; the capture Backboard takes on teardown (5.4);
and a remote. "The work is always in the user's repository" (section 2) is true of the prototype
and, in such a home, becomes one of the two statements below.

**Proposed.** The daemon pushes each snapshot and each commit to the user's remote under a ref
namespace that is not a branch and that no branch can enter: `refs/railway/<id8>/wip/<branch>`,
`refs/railway/<id8>/heads/<branch>`, `refs/railway/<id8>/old/<n>/<branch>`, the layout of 3.2 with
the remote-tracking branches moved inside the namespace. A local clone gets them with an explicit
`git fetch origin 'refs/railway/*:refs/railway/*'`; a plain `git fetch`, `git clone` and
`git branch -r` do not show them. 3.2's sentences "shown by `git branch -r`, never force-updated,
a plain `git push origin` did not send them" describe the local repository and have no meaning on
a remote; on a remote the equivalent promise is "not a branch, not shown as one, never the head of
a pull request".

**Fallback, if the proposal fails on any unknown below.** Nothing is pushed between ships. The
work is on the sandbox's disk and in its capture; `status` says "your work is in the sandbox and
its capture, not in your repository, until you ship or fetch it"; and the CLI (outside directive
5) fetches it to the user's repository on request, as the prototype's export does. Every destroy
then captures.

**Unknowns. Each is `[unknown]`: none was run, and none can be run on raildev if a VM there cannot
reach a git host.**

- **(a) The namespace.** Whether a hosting site accepts a push to `refs/railway/…`, keeps such
  refs, and hides them from its pages. Git itself accepts any ref under `refs/`. Rule: if the
  host this user's remote is on refuses them, the fallback applies for that remote; snapshots are
  never turned into branches to get round it.
- **(b) What fires on the push.** A push to a branch fires whatever the repository runs on push,
  CI and deploys included; Railway's own `fork-push` says its push "redeploys the fork's services"
  `[code-6]`. Whether a push to a ref outside `refs/heads/` and `refs/tags/` fires anything on a
  given host was not established. Rule: if it does, the fallback applies.
- **(c) `origin` in the sandbox.** With a clone at create the sandbox's repository has `origin`.
  6.5's last paragraph ("a door-A agent's repository has no remote of its own ... `git push` there
  has nowhere to go") is true of the prototype, where code came in as a bundle, and **false in
  this home**: a door-A agent could push unverified commits to a branch itself. What keeps the
  fixed rule then is not the absence of a remote. Proposed: the credential the sandbox pushes with
  is issued per operation (as `gitCredential.ts` does for a cloud agent `[code-6]`) and is issued
  only for `refs/railway/…`, and for a branch only inside a ship of the verified commit; a plain
  `git push origin <branch>` by the agent gets no credential. Whether the credential route can
  scope by ref is `[unknown]`; if it cannot, the daemon removes `origin`'s push address after the
  clone and pushes by address itself, which an agent with a shell in the VM can get round, and
  the design would have to say so.
- **(d) Workflow files.** Railway's GitHub app may never push a change under `.github/workflows`
  (the tool's own text, `mcp/tools/managePr.ts` lines 281 to 284 `[code-7]`). So for a tree that touches a workflow, "the
  remote has its work up to generation n" fails with that credential. Rule: the push that is
  refused is reported in `status` by path; the work stays in the sandbox and its capture; ship of
  such a commit goes through the CLI with the user's own git (outside directive 5), or the owner's
  own OAuth token where that is the credential issued `[code-7]`.
- **(e) S9 and 5.4.** "Keep-one of twelve takes no captures" depends on each loser's export being
  verified complete. In this home that is true only if (a) holds and each loser's snapshot was
  pushed. Under the fallback keep-one takes eleven captures, and the eviction that 5.4 says does
  not happen has to be looked at again.

**Reconciled with 3.2 and 6.5.** 3.2 stands as the prototype's mechanism, unchanged. 6.5 item 2
stands in every home, and is the fixed rule above. 6.5's last paragraph stands for the prototype
and is corrected for this home by (c). The cost of a push per generation is unmeasured.

### 16.5 A home with no attached client

Three places in the design are defined by whether a client is attached. With hosted tools and no
process on the user's machine there is never one. Each is restated here for that home; nothing is
changed for the prototype.

| Where | As designed, with a client | In a home that never has one |
|---|---|---|
| 6.3's table "with no client attached" | Home tools, snapshots and the sandbox's life while there is work in hand still work. Tools on a fork, `railway_fork`, `sweep`, `save`, `down`, `ship` and the export wait for a client and say "no client is attached on your machine". | There is no relay to be missing: the MCP server in the sandbox calls the hosted server itself (16.2). The state "no client attached" becomes "the hosted server cannot be reached or the sign-in in the sandbox has lapsed", with the same result text and the same behaviour: home tools work, the others say why not. |
| 4.6, "work that starts inside with no session and no client" | The daemon cannot start a session; it records that the work is not holding the sandbox alive; a client that attaches starts the session. | "A client that attaches" would become "the next hosted call" (16.2, the session's row). **That is how it would be, not how it is** [s3]. (v27) Half of it is on the branch since `97c39b5619`, by 16.0: a hosted call whose reply says `session: false` starts the session (unit-tested, never run live; the monorepo was not re-read). The hosted create starting it in the first place is built nowhere. v12 wrote here: on the branch no hosted call starts the session; the part that does is in a worktree, unmerged. Between calls the rule is as written: the work is snapshotted, `status` shows the record, the sandbox can idle out. |
| 3.2, export "attached client ... latest wins", and the one-exporter rule | One client exports at a time; a second waits. | The exporter is the daemon, and there is one daemon per workspace, so the lock has one holder by construction. (v24) One daemon per workspace is now enforced, not assumed: `takeDaemonLock`, `src/apply-client.ts` (0.4). A second machine has nothing to export to: it fetches from the remote (16.4), or uses the CLI under the fallback, where 3.2's rule applies as written. |

4.6's sentence "the attached client's own heartbeat covers only what the daemon cannot see" keeps
its meaning with the hosted handler as the caller (16.2, the heartbeat's row).

### 16.6 The mixed case: a hosted create from a checkout with uncommitted work

An agent on hosted tools is asked to start a sandbox from a checkout that has uncommitted or
unpushed work. **No flow for this exists today**, in the prototype's terms or in Railway's: the
hosted `create-sandbox` clones nothing `[code-6]`, and the CLI's bridge serves no tool of its own
`[code-7]`, so nothing on the user's machine can make and send a bundle on the agent's request.
What the design says for it:

1. The hosted create takes a repository and a commit. It cannot see the checkout. It clones that
   commit.
2. The result says what it could not know: "started from `<sha>` on `<remote>`. If your checkout
   has changes that are not in that commit, they are not in the sandbox." A hosted tool has no way
   to tell whether that is so; the agent, which runs beside the checkout, does (`git status`), and
   the skill tells it to look before it calls create.
3. To bring the rest: a CLI command the agent runs in the user's shell, which makes the bundle of
   3.1 (unpushed commits and one labelled commit of uncommitted changes) and imports it into the
   named sandbox through the daemon's import (3.3). This is the prototype's seed as a command. It
   is in the CLI (outside directive 5); `railway sandbox` has create, fork, exec and forward today
   and no such subcommand `[code-7]`.
4. Until that command exists, the honest production answer is: commit and push first, or the
   sandbox starts without the local changes and says so.

The prototype does this in one step because its MCP server is on the user's machine. That one
step is what the stand-in buys, and it does not carry over.

### 16.7 What this does not decide

- **Where the six workspace tools live in production is decided, and is no longer in this list**
  (16.0; `docs/decisions.md`, production-home-3). What the decision gave up and on what numbers:
  it gave up nothing of "Backboard holds no session", which stands, and it added "it may hold a
  stream" on N=20 of three operations on raildev and on the three reasons of 16.0. **What it
  does not decide**: production's milliseconds; what a production Backboard's own share of a
  call is; and the six runs 16.0 lists as unit-tested and not proven live. Section 13 is the
  prototype's build order and gains no step from it; 9.1 gains item 8.
- **What a measurement on raildev can and cannot say.** It can say, for each shape, how
  many sockets and round trips a call costs, which processes are on its path, and where the time
  goes between them (signing, the upgrade, the gateway, the VM). It cannot say production's
  milliseconds: raildev's gateway VM is in another region behind a relay `[measured-A]`
  (`docs/speed/backboard.md`), and whether raildev runs more than one Backboard process was not
  read `[unknown]`, so nothing measured there speaks for production's pods, NATS between them or
  its load balancer. A choice made on raildev's numbers is a choice on counts and shares, and the design
  says so wherever it quotes one.
- The five unknowns of 16.4, and with them whether production has a place off the sandbox for
  work between ships.
- Whether T3 Code, or any given editor, shows a server's question to a person. Ship no longer
  waits on it: the approval of the tool call in the person's host is the confirmation (6.5).
- Where "home" lives after a keep in a home with no checkout: a field in Backboard's listing, or
  every call names its sandbox (16.2 b).
- How the daemon is delivered: in the sandbox image or by a fetch at create.
- How a call held for 240 s sits inside an edge that ends a response at 120 s (16.1).
- Which identity authors a pull request under each credential (16.1).
- Whether T3 Code can pair with a server at a sandbox's public domain, with no forward.
- **Gaps in the product, said as gaps.** These are not parts of this design. Each is something
  the product does not do today, with what stands in its place.
  - **No port forward of the product's own.** Door A needs an address at which the host's
    window reaches the host's server in a sandbox. Nothing in `src/` or `mcp/` holds one
    (6.1); the spike held it by hand and door A's harness holds it in `test/`.
  - **No failure reason for a dead sandbox.** When a sandbox is gone the platform's listing
    does not say why (reaped at idle, destroyed, failed to boot, out of memory). The tools
    can say that it is gone and where its work is (5.3), not what happened to it. What the
    daemon knew last (`/state` `machine`, the out-of-memory kills) dies with the machine
    unless it is in the capture.
  - **Nothing of a home comes back by itself after a machine's processes restart** (4.6).
    The counted session is started only from outside; the services come back when it is;
    a host's server and its open turn do not.
  - **Three more, seen live in the freeze's runs** (4.4; `seal-freeze-live.json`): a
    sandbox that ends FAILED keeps no capture; a guest whose processes are all dead stays
    listed RUNNING, with exec answering and 502 outside; a teardown capture does not carry
    the mounted volume, so a resume's database is a fresh fork of the environment.
  - **A sandbox's public address does not answer from inside it** (below, and 6.7 item 5).
- **Product capabilities door A's gates showed missing** (6.7). None is ours to build alone;
  each has a stand-in or a rule here.
  - **The host's server saying "a turn is in flight".** Needed by 4.6 for a turn that only
    thinks. Stand-in: a keeper that reads T3's private state database (6.7, item 7), in `test/`.
  - **A host identity that does not travel with a copied disk**, or a supported way to reset
    it. Today: delete `~/.t3/userdata/environment-id` before the server starts; decided to be
    the daemon's settle (5.2).
  - **A supported way to settle a host's in-flight runs on a copied disk**, so that a host
    started on a fork continues nothing by itself. Today: none; T3's server starts a
    continuation run unasked (6.7, item 4). Decided that the daemon's settle sets them aside
    (5.2). How, for T3 0.1.x, is understood from its bundle and was seen to hold once [t2]:
    one setting, in the server's settings and per project, turned off before the server
    starts and put back after its recovery. It is a private setting of one version of one
    host; a supported way would be the host's own.
  - **An environment's name in the host that a user can recognise.** T3 names an environment by
    the VM's hostname (`fvm-<id>-1-0`); the sandbox's name is what every tool result uses.
    Whether the host takes a name at pairing is `[unknown]`.
  - **A sandbox reaching its own, and its forks', public addresses from inside.** Not so on
    raildev; `[unknown]` elsewhere. The design does not need it (4.2) and the tools' words must
    not suggest it.
  - **An agent turn as root without a variable set on the user's behalf.** A turn in
    full-access mode as root needs `IS_SANDBOX=1`; the sandbox image runs as root.
- Everything whose home is the CLI: the bundle seed, the fallback export, the forward, the local
  target, the local-change note, the rename of `forget`. This project describes them and cannot
  build them (directive 5).
- Anything about the build order of the prototype: (v23) section 13 is the order as it was planned and is history; section 15's first list is what is open now.

## Design review

(An independent reviewer that did not write this records here: date, what it checked against the
research and the code, objections, and whether each was resolved. (v27: this was the gate before the build. The system is built; the status line says on which commit.) Building starts when this section
shows no open objection.)

(Writer's pointer, not a verdict: rounds 6 to 10 are recorded in
`docs/design/workspace-review.md`. The last, on v10 at commit `ad60a01`, reads "passes; 0 open
blocker, 0 open major, 9 open minor". Round 11, on v11 at commit `8737eb7`, reads "does not pass;
0 open blocker, 1 open major, 11 open minor". v12 answers that major and those eleven and adds
door A's measurements. Round 12, on v12 at commit `5b73e65`, reads "does not pass; 0 open
blocker, 2 open major, 9 open minor". Round 13, on v13 at commit `f6979a7`, reads "does not
pass; 0 open blocker, 1 open major, 8 open minor". Round 14, on v14 at commit `c702404`, reads
"does not pass; 0 open blocker, 1 open major, 6 open minor". v15 answers that one and those
six. Rounds 15 to 18 are recorded in the same file. The last, round 18, on v19 at commit
`ae2c7b5`, reads "does not pass; 0 open blocker, 2 open major, 7 open minor". v20 answers
those nine. Round 19, on v20 at commit `93c6c0a`, reads "does not pass; 0 open blocker, 1 open
major, 4 open minor". v21 answers those five. (v27) Since then: round 20 passed v21 at `c3f5617` (0 blocker, 0 major, 4 minor); round 21 found v21 stale against the build (2 major, 6 minor); v22 to v25 were never reviewed; round 22 did not pass v26 (0 blocker, 1 major, 10 minor); v27 answers round 22 and has not been reviewed. The status line at the top of this file is the standing.)

Superseded, kept for the record ((v27) this verdict and the paragraphs under it are of v5, on 2026-12-05, before anything was built; the standing is the status line's and the last verdict in `docs/design/workspace-review.md`):

**2026-12-05 verdict on v5 (re-review, commit `0f69c66`): the design passes review; 0 open blocker, 0 open major, 1 open minor.**
Full text: `docs/design/workspace-review.md`, "Re-review of v5".

Passing review means this is the design to build, step by step, on the evidence of the runs
listed there. Nothing in it is built and nothing was run on raildev by the reviewer.

Ran by the reviewer: Q1's four cases against the procedure of 3.2 (each fails without the move and
exits 0 with it; the snapshot order in the sandbox matters as stated); Q2's prediction with
`git merge-tree --write-tree` (unmoved base equal; base moved in another file differs in that
file; a conflict exits 1; a squash gives the predicted tree; the user's tree untouched). n1 to n7
are adopted; the linger bound of 2.5 times the idle timeout is correct against the reaper's code.

Open minor: r1. "Merge if head is `<sha>`" pins the pull request's head, not the base; a push to
the target between the prediction and the merge is not stopped. Correct the sentence in 6.5; a
plain non-forced push of the verified commit is an exact alternative where the target is
unprotected.

Each later build step starts when its runs are recorded with their outcome: step 3 on runs 1 and
2; step 5 on 4, 5, 6; step 6 on 3; step 7 on 7, 8, 11; step 8 on 9; step 9 on 18; step 10 on 10
and 12 to 17; step 12 on step 11 green.

Superseded, kept for the record:

**2026-12-05 verdict on v4 (re-review, commit `a42e7e8`): two design changes short; 0 open blocker, 2 open major, 7 open minor.**
Full text: `docs/design/workspace-review.md`, "Re-review of v4".

P1 to P6 and m1 to m8 are answered. Build steps 1 (measure) and 2 (probe) depend on neither open
major and can start now. Everything else still open can only be settled by a run; the seventeen
runs, and the step each gates, are listed at the end of the re-review.

Open major, both fixable on paper:
- Q1. A branch deleted or renamed in the sandbox (`wip/main` deleted and `wip` created; `fix`
  renamed to `fix/login`) collides with the ref the target still holds and, under `--atomic`,
  stops all export (ran). Move a vanished branch's ref to the `old` namespace before the fetch.
- Q2. `railway_ship merge=true` reports "not what was verified" after the merge, when production
  has already changed. Compare the predicted merged tree with the verified tree before merging,
  refuse on a difference, and confirm a merge on the user's machine.

Open minor: n1 what the router holds (own namespace only, per service, short-timeout callers); n2
stale reads through door B; n3 linger against the plan's idle limit; n4 the daemon applies the
configured restart policy and reconciles on start; n5 addresses change after keep; n6 work starting
inside with no session and no client; n7 the base after keep.

Checked first-hand: the v4 ref layout against the collision case (holds for names; Q1 found);
`sessionRunningNow` and the lifecycle workflow (a detached running exec defers the reaper, by
reading; unrun); the build order (nothing is deleted before step 11 is green). Accepted
departures: restart policy `no`; a client starting `rlocal-alive`; the base left running after
keep; ship may merge once Q2 is fixed.

Superseded, kept for the record:

**2026-12-05 verdict on v3 (re-review, commit `c664325`): not yet; 0 open blocker, 6 open major, 8 open minor.**
Full text: `docs/design/workspace-review.md`, "Re-review of v3".

All fourteen objections left open on v2 are resolved. Checked first-hand: four of the author's git
runs (all hold, including that `git bundle verify` passes a truncated bundle), the cited commits,
and the spike's notes. Not checked: anything on raildev.

Open major (all new):
- P1. Work-in-progress refs under `…/wip/<branch>` collide with branches named `wip` or `wip/…`
  (ran: "cannot lock ref"), and under `--atomic` one collision stops all export.
- P2. Through door A the sandbox's life depends on a process on the user's machine; a working
  agent is reaped when the laptop sleeps. The daemon should own lifetime from inside.
- P3. Through door A the agent's own-shell verification is outside the barrier and nothing counts
  it; measure it, and decide on a barrier in rlocal's router.
- P4. S4 has no agent beat, and through door A the repository has no remote: "ship it" differs by
  door. One ship operation on the attached client, from either home.
- P5. After keep-one a door-A agent's home is not the winner; "carry on" is undefined.
- P6. Step 8 deletes the old path on harnesses that need step 10; step 6 precedes the seed; the
  LFS fallback keeps two models.

Open minor: m1 the fork-route rule cannot be run fairly on raildev; m2 two exporters, one target;
m3 the instruction on the local target; m4 data missing from the loss table; m5 base downtime
across n forks; m6 arriving through door A; m7 containers on a cut-short capture; m8 two marks.

Superseded, kept for the record:

**2026-12-05 verdict on v2 (re-review, commit `ccb2857`): do not start building past step 1 (measure); 0 open blocker, 5 open major, 9 open minor.**
Full text: `docs/design/workspace-review.md`, "Re-review of v2".

Of the 23 objections to v1: 20 resolved, 3 partly (B1, B2, M8, each now an open major). Two new
majors. Checked first-hand: the `[code]` marks named in the re-review, the two tcp-proxy commits
and the rate limit the Backboard agent reported, and git's handling of the export remote. Not
checked: anything on raildev; that raildev's proxy is a stale build is reported only.

Open major:
- B1. The local-touch risk is first measured at step 7, after the switch; the baseline in step 1
  measures a system where local edits are the instructed behaviour. Probe it before step 4; put
  the local-change note on `run` and `check`; state what a non-zero count leads to.
- B2. Capture on teardown is skipped when its prepare command (`rlocal seal`) fails or passes 60 s,
  which is when the machine is in trouble; and it is taken on every healthy rlocal destroy, where
  with a cap of 20 it evicts captures that resume needs.
- M8. Submodules and LFS are refused with no build step that restores them and no recorded
  acceptance by the owner.
- N1. The client heartbeats for as long as it is attached, so an open host keeps a sandbox and its
  forks alive past the plan's idle limit.
- N2. The export remote's URL `rlocal:<id>` makes `git fetch --all` run ssh to a host named
  `rlocal` from the user's repository (ran today); configure no remote, write refs only.

Open minor: N3 door A needs a client for export, id and variables, re-review before step 10; N4
three marks to correct; N5 a refused export has no way forward; N6 `once` claim states; N7 ready
failure state and the barrier's sentinel; N8 labels by listing versus the existing `name` column;
N9 Backboard details.

Accepted departures: no capture on environment deletion; the ephemeral connector; export by
generation; the 5 s window; direct writes detected, not prevented; clearing `once` claims on fresh
data.

Superseded, kept for the record (review of v1):

**2026-12-05, independent review. Verdict: build after the listed changes; do not build as
written. Open objections: 23 (5 blockers, 12 major, 6 minor). None resolved yet.** Full text,
evidence and the required change for each: `docs/design/workspace-review.md`.

Checked: the public sources the research cites; the sandbox product's page, schema, controllers,
exec and file channels in the monorepo, and the public SDK; each of the nine jobs walked; each
invariant against a concrete failure; owners and duplicates; where a session can live. Nothing was
run live by the reviewer; B5 quotes this document's own raildev measurements.

The root decision stands: the sandbox holds the code, the agent works there through tools, a fork
carries code and data, work leaves by git, and the agent's loop stays outside.

Blockers:
- B1. Nothing enforces "local files are not the workspace"; the host's native file tools stay
  pointed at an identical checkout, and the design keeps a second pattern as a fallback.
- B2. "Nothing is stranded" is enforced only in rlocal's destroy. The idle timer (5 minutes on
  Free, 30 on Pro), dashboard or CLI destroy and environment deletion bypass it.
- B3. Where exported work goes is undefined when there is no checkout, which rule 7 allows; the
  transport is unstated.
- B4. Seed and work-in-progress commits drop the secret filter the old upload had; an untracked
  `.env` becomes a git object that is exported and can be pushed.
- B5 (was M1, raised on the measurements above). No existing path reaches interactive speed on
  raildev: reuse is refused by the image, a new socket is ~1.08 s, a file operation 0.3 to 1 s.
  One held-open exec stream to an in-sandbox helper is the only path left in scope. If its
  message round trip is tens of milliseconds, it becomes the single channel; if it is ~310 ms,
  every tool must do its whole job in one round trip and the target is restated per turn. Running
  the agent in the sandbox is the owner's decision, not a fallback. raildev proves round-trip
  counts, not production's absolute figure. A session never belongs in Backboard.

Major: M2 no mechanism for "never older than the last
edit"; M3 a fork is disk plus data taken at different instants, restarted, with no ready state;
M4 two callers and destroy racing an edit; M5 sandbox names and labels do not exist in Backboard's
API; M6 hidden refs, and S4's "verified is what merges" is false for squash or a moved base; M7 no
stated source for a git credential; M8 seed-once conflates import with overwrite and is slow for
large repositories; M9 S8 is a second model; M10 S6 has no defined outcome; M11 S7 depends on a
disk-only checkpoint that does not exist; M12 long or retried commands can run twice; M13 the
research section misstates four sources.
