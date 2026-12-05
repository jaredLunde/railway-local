# Workspace: one sandbox, the same work through either door

Status: v3, proposed 2026-12-05. Replaces v2. v3 answers the fourteen objections left open by the
re-review of v2 (`docs/design/workspace-review.md`, "Re-review of v2"; the "Responses to the
re-review" section there says where each is resolved), follows directives 7c, 7d and 7e as they
now stand, and folds in the T3 remote-environment spike (`docs/design/t3-remote-spike.md`) and
what was built since v2 (the apply server, commit `1b7ab54`; the public feed fix, commit
`75706c2`). Not final until the review recorded at the bottom passes it. `docs/ARCHITECTURE.md`
becomes the authority as each build step lands (section 14). Paths starting `packages/` are in
`~/Code/monorepo`; `sdk/` is `~/Code/railway-ts-sdk`.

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

- `[ran]`: run by the writer of v3 on 2026-12-05 in a scratch repository on macOS, git 2.54.0. No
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
- **Client**: rlocal's code that talks to Backboard and to sandboxes, on the user's machine.

## 1. What is known

**The two patterns** (LangChain `[reviewer]`): agent in the sandbox, or sandbox as a tool with the
agent outside. They differ in where the agent's loop runs. The code is in the sandbox in both.
Railway's own quick start runs the agent inside (`packages/frontend/src/routes/sandboxes[.]md.ts`
`[code]`: `railway sandbox exec -- bash -lc 'cd /app && claude -p "fix the failing test"'`, and
"sign agents in once. Checkpoint the result"); Cloudflare's tutorial and Fly.io's write-up do too;
Deep Agents and OpenAI's sandbox agents keep it outside with one tool set whose backend is the
sandbox; Docker Sandboxes by default mounts the host tree and only its clone mode leaves the
user's tree alone `[reviewer]`. A disk fork (Vercel's, Railway's) restarts the machine; processes
are not copied (`controllers/sandboxes/CLAUDE.md` `[code]`). Editing locally and syncing in
(Okteto and others) is the pattern the first build used; directive 7b rules it out. Directive 7c:
both patterns are supported, seamlessly, on the same sandbox.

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
5. **No setup the user has to think about.** Opening a door is one request. rlocal prepares the
   sandbox for the host; the user signs the agent in where it runs, as on any machine.
6. **The work is always in the user's repository**, as branches, whichever door made it.

**The core, the same through both doors.**

1. **The workspace is a git repository** with history, on a branch named for the sandbox.
2. **The core learns of every change from its watcher**, not from a door. Each change moves a
   counter, the **generation**. Builds follow the latest generation. A core operation that reads
   the running code (run, check, logs, status) does not start until the current generation has
   been applied, and says which generation its result reflects (section 4.2).
3. **A fork is a copy of disk and data, restarted**, taken from a sealed source and usable only
   when ready on its own branch (section 5).
4. **Work leaves as git refs, continuously**: a work-in-progress snapshot on every generation
   change, exported to the user's repository by an attached client (section 3.2).
5. **Nothing is stranded**: eager export, plus Backboard's capture of the disk before a destroy
   that no client has declared safe (section 5.4, section 8 "What can be lost").
6. **An idle host keeps no sandbox alive.** Lifetime is extended only by work in hand (4.6).
7. **The platform's sandbox id is the identity and `Sandbox.name` its name.** No fact about a
   sandbox is owned by a checkout, and nothing is written to the user's git configuration.
8. **Nothing blocks or intercepts the host's own tools or the user's own files.**

**The agent and the tools.**

9. **An agent has one home.** Home is where it runs: the user's machine (door B) or the base
   sandbox (door A). In its home it uses whatever is natural there: its own file tools if home is
   the sandbox; the workspace tools if home is the user's machine.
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
This needs no setup in the sandbox: no clone URL, no sign-in for git.

1. Source: the user's checkout when the work starts from one; otherwise a bare clone the client
   makes under the rlocal home (`~/.rlocal/repos/<sandbox-id>.git`) with the user's own git.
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
| Shallow checkout | Refused at create with "run `git fetch --unshallow`". A bundle made in a depth-1 clone was created without error and then failed to fetch `[ran]`. |
| Submodules | **Supported: each submodule's repository is seeded the same way** and placed at its path at the recorded commit. Rebuilt this way with the submodule's URL unreachable, `git submodule status` showed the recorded commit, the superproject was clean and `git submodule update` exited 0 `[ran]`. Nested submodules `[unverified]`. An uninitialized submodule stays uninitialized and is named. Each submodule exports to the user's submodule repository under the same ref prefix. |
| Git LFS | **Supported: the LFS objects the seeded commit names travel with the seed**, as files from the checkout's `.git/lfs/objects` into the sandbox's; new ones travel out with export. A needed object missing from the checkout refuses create, naming it. All `[unverified]`: git-lfs is not on the writer's machine and whether the sandbox image has it is not known. Rule: build step 6 runs it; if the image lacks git-lfs the daemon installs it at seed; if that cannot be done, LFS projects stay on the old upload. |
| Not a git repository | The client makes one in the rlocal home from the directory's files, one root commit. |

**No regression is an end state.** Until build step 6 lands, a project with submodules or LFS is
refused at create with the reason and keeps working on the old upload, which is not deleted
before then.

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

- `refs/remotes/rlocal-<first 8 of sandbox id>/<branch>`: commits. Never force-updated; a
  rewritten branch keeps its old tip as `<branch>.<n>`.
- `refs/remotes/rlocal-<id8>/wip/<branch>`: the work in progress. Replaced each time.

No remote is configured and `.git/config` is not touched (v2's made-up remote URL made git dial
ssh `[reviewer]`). With no remote of that name, `git branch -r` listed both refs, and
`git fetch --all --prune`, `git remote update --prune` and `git gc --prune=now` left them in place
`[ran]`. Editors and hosting sites were not checked `[unverified]`. The refs are removed by the
user (`rlocal forget <sandbox>`) or by a destroy with `discard`.

Switching to a branch that conflicts with the user's uncommitted changes is refused by git and
changes nothing `[ran]`, so the tools never check an exported branch out in the user's tree; they
say how to look at it (`git worktree add`, `git diff main...<ref>`). Pushing is the user's act.

**Who exports.** The **attached client**: one loop of client code on the user's machine (connect,
export on notification, heartbeat while work is in hand, relay for the tools of 6.3). Through door
B it runs inside the MCP server. Through door A it is the process that holds the door open
(section 6.1). With no client attached there is no export; the snapshot on disk and the teardown
capture protect the work, and `status` says so.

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
the last generation and hashes seen, and the local-change baseline. The checkout's sandbox, sync
and template records and the MCP server's `target-<instance>.json` are deleted (build step 10).

## 4. Core: the daemon

### 4.1 What exists and what is added

As built `[code]`: HTTP on a Unix socket; `POST /apply` runs the same `upOnce` as
`rlocal up --reapply`, one at a time, under the apply lock; 409 and exit when rlocal's source
changed; 412 for other arguments than its own; starts are event driven. Added to that process: the
watcher and generation; the lock; routes for the barrier, `edit`, read, search, list, run,
snapshot, bundle, seal, ready, manifest. Because the process is replaced when rlocal changes,
everything it must keep is on disk. Callers: anything in the same machine (the `rlocal` CLI, the
MCP server when home is here), and the **connector** (7.1) for callers elsewhere.

### 4.2 Generation and the flush barrier

- `generation` only increases and is persisted on every change.
- The watcher (on the workspace; ignoring `.git`, dependencies, build output, and what
  `.gitignore` excludes, the rules of `src/sync.ts`) raises it for every change, whoever made it: a
  native write through door A, an `edit` through the tools, a terminal, a `git checkout`. A burst
  is one generation. An `edit` request is one generation, returned in its reply.
- Builds coalesce on the latest generation. A build for an older one is cancelled when safe (an
  image build, a container replace not yet started) and left to finish when not (a pre-deploy
  command, a container mid-start).
- `applied` is the newest generation whose build finished and whose containers run. A failed build
  is recorded against its generation.
- **Flush barrier.** A core operation that reads running code waits until (1) the watcher has
  flushed and (2) `applied` is at least the generation current after the flush, or at least a
  `needs` the caller passed. A failed build returns the failure, never an older result.
- **The flush sentinel is not a change.** The daemon writes a file in `/work/.rlocal/flush/` and
  waits for its own event. That directory is outside the repository, is watched by the same
  watcher, raises no generation, and is in no snapshot, bundle or build input. This rests on the
  watcher delivering events from two directories in order, which is `[unverified]`; W2 (a) is the
  test that fails if it does not.
- After a command run through the daemon exits, the daemon flushes again and reports a new
  generation if the command changed files.

**Through door A** the agent's own shell commands do not pass through the daemon: they see the
files as they are, but a service they call may still be on the previous build. `railway_run`,
`railway_check` and `railway_logs`, present in that home too, pass the barrier; `rlocal wait` is
the barrier alone. The skill says: to see your change running, ask through these.

### 4.3 The lock

| State | Meaning | Requests to the daemon |
|---|---|---|
| `preparing` | a freshly booted disk is running the ready procedure (5.2) | refused: "not ready", with the step |
| `failed` | a ready step could not be completed. Terminal. | refused, with the step and reason; the sandbox is listed as failed and can only be destroyed |
| `open` | normal | served |
| `sealing` → `sealed` | requests drained; no git process running; workload containers stopped and removed; synced | reads served; `edit` and run wait, bounded, then report "sealed for fork/save" |
| `closing` | set by destroy; never left | `edit` and run refused; reads served |

The lock orders requests to the daemon. It cannot stop a process in the VM writing a file directly
(a door-A agent, a terminal), and the design does not try. The watcher keeps counting; if the
generation moved while sealed or closing, the result lists the files that changed.

### 4.4 Seal, and the teardown prepare

**Seal** (fork and save, where data must be clean): take the lock; wait for requests in flight and
the build; confirm no git process is running; build the work-in-progress commit; stop workload
containers in reverse start order with their normal signal and remove them; record HEAD, branch and
generation in the manifest; `sync`. If a container will not stop in time the seal fails, the lock
reopens, and the fork or save is refused naming the container. Unseal starts the services again.
Times are unmeasured.

**The teardown prepare** (the machine is about to be deleted; nothing may refuse or hang): a file
rlocal installs at create, `/etc/sandbox/pre-teardown`, which Backboard runs before a teardown
capture. Three steps, each with its own limit, continuing past any that fails: build the
work-in-progress commit (10 s); force-remove workload containers without waiting (10 s), so a disk
booted later has none to start ahead of the guard; `sync` (5 s). It records which steps completed
in `/work/.rlocal/teardown.json` and never waits on the daemon or the lock.

### 4.5 Commands that must not run twice

A migration is run with `once=<name>`, in a platform durable named exec session
(`sdk/src/sandbox/exec.ts` `[code]`). The claim is a file, `/work/.rlocal/once/<name>`:

| Claim | A call with the same name |
|---|---|
| absent | passes the barrier, creates the claim with an exclusive create (command hash, session name, start time), runs |
| started, session running | reattaches by name and streams the output |
| started, result recorded | returns the recorded exit code and generation |
| started, no session, no result | **"started, outcome unknown"**, with the start time. Does not run. Runs again only when the user says `rerun=<name>`. |

The same name with a different command hash is refused. A fork inherits claims (its data has had
the command run); a restore onto fresh data clears them. That a durable exec keeps the reaper from
firing mid-run is `[unverified]` (W9).

### 4.6 Lifetime: only work in hand keeps a sandbox alive

The attached client calls `sandboxHeartbeat` (at most once a minute per sandbox) only while: a
request to that sandbox is in flight; or its daemon reports a build, a run, an export, or (door A)
generation changes or agent activity in the last minute; or the user has said
`hold minutes=<n>`, bounded by the plan's maximum and shown in `status` with its end time.
Otherwise nothing is sent, and the sandbox lives for its idle timeout after the last work, as the
platform intends. A fork nobody touches idles out by itself. A host left open keeps nothing alive.

**What the user sees after an idle-out.** The next call that names the sandbox returns: "sandbox
`<name>` idled out at `<time>`. Its disk was captured (kept until `<date>`); your repository has
its work up to generation `<n>`. To carry on: `railway_up resume=<name>`: code, uncommitted changes
and build cache come back; data will be a fresh fork of the environment as it is now." Resume is
not automatic, because the data changes. Through door A the host shows the environment as
disconnected; the same message is what `railway_status` says from the user's machine, and resume
followed by opening the door again (6.1) returns the user to the same code `[the host's behaviour
on a vanished environment is unverified]`.

## 5. Core: fork, save, resume, teardown

### 5.1 Fork

Source: `open → sealing → sealed → (platform forks) → open`. Fork: `booting → preparing → open`
or `failed`. Seal the source; `sandboxCreate(sourceSandboxId)` per fork (Backboard checkpoints the
disk and forks each volume, one after another `[code]`); unseal; each fork runs the ready
procedure.

The disk checkpoint and each volume fork are taken at different instants `[code]`. The source is
sealed across all of them: no workload container exists, so nothing writes to a volume in between.
The instants differ; the contents do not; databases were shut down cleanly. The first sandbox is
different by nature: its volumes are forks of production's, which cannot be sealed; they are
filesystem-consistent where the platform could freeze the volume, crash-consistent otherwise
`[code]`, and a database recovers on first start. `rlocal check` proves it accepted connections,
and the DATA line states the consistency.

A door-A agent writing files while its own sandbox is forked is not stopped. The fork's result
lists files that changed during the capture.

### 5.2 The ready procedure

Run by the daemon whenever the sandbox id it is given differs from the manifest's: that is what
tells a copy from an original. The id comes from `RAILWAY_SANDBOX_ID` if the starting exec has it
`[unverified]`, else from the client.

| Step | If it cannot be completed |
|---|---|
| 1. Remove any workload container without starting it. | `failed` |
| 2. Install the isolation guard and verify it (a probe to the private range is rejected). | `failed` |
| 3. Remove stale git lock files (safe: nothing has run since boot). | `failed` |
| 4. `git status` succeeds and HEAD resolves. | `failed` |
| 5. Compare HEAD with the HEAD recorded at seal. | Not a failure: report "HEAD moved after the seal: X → Y" and continue. |
| 6. Fork: create its own branch at HEAD and switch (`git switch -c` kept a modified and an untracked file `[ran]`). Restore: keep the branch. | `failed` |
| 7. Write the manifest with this id. Restore onto fresh data: clear once-claims. | `failed` |
| 8. Receive the environment's variables from a client. | waits in `preparing` for a client; not a failure |
| 9. Start services; `open`. | a service that fails is reported as today |

Whether Docker on the image starts a restored container at boot, ahead of step 1, is
`[unverified]`; sealed captures and the teardown prepare leave none on the disk, and W12 measures
it.

### 5.3 Save and resume

**Save**: seal, `sandboxCheckpointCreate` with `includeVolumes: false`, unseal; key
`<name>.<id8>`. It holds the workspace with its uncommitted work, the build cache, and whatever
else is on the disk, the agent's sign-in and a door-A thread history among them (which is what
the product's "sign agents in once, checkpoint" intends). No data, unless saved with data.

**Resume**, three cases, tried in order; the result says which applied.

| Case | What the user gets | From where |
|---|---|---|
| 1. Still running | The same workspace, data, services, and through door A the same threads. | Any machine with access to the environment. |
| 2. Gone; a save or teardown capture exists | A new sandbox from that disk: code, uncommitted work, build cache, same branch, and through door A the host's state as it was on the disk. **Data is a fresh fork of the environment now**, unless saved with data; once-claims are cleared. If the capture's prepare did not finish, the result says which steps were skipped. | Any machine with access to the environment; found by name or id without a boot. |
| 3. Only exported refs exist | A new sandbox seeded from the export target; the work-in-progress tree is restored as uncommitted changes with `git restore --source=<wip> --worktree -- .`, which reproduced modified, deleted and untracked files `[ran]`. Everything is rebuilt; data is a fresh fork. Ignored files and a door-A thread history are not restored. | A machine that holds the refs. |

### 5.4 Teardown and capture

Before any destroy that Backboard performs without `discard`, it runs the prepare (bounded, its
outcome recorded, never decisive), captures the disk, keeps the capture 7 days (9.1). A client that
has verified its export complete, with no file changed after the final snapshot, destroys with
`discard`: no capture is taken, because none is needed. So keep-one of twelve forks takes no
captures and evicts none.

## 6. The doors

### 6.1 Opening door A, without hand work

`railway_open <sandbox>` (or `rlocal sandbox open`), on a sandbox started either way, does:

1. **Prepares the sandbox for the host**, idempotently. At creation rlocal already wrote the
   `/root/.profile` guard line the stock image needs (`[ -n "${BASH_VERSION:-}" ] || return 0`
   `[measured-S]`), so a fork, save or capture carries it. `T3CODE_SERVER_BROWSER_SANDBOX=0` is set
   for the server because the sandbox runs as root (T3's documented switch; not run).
2. **Starts or reuses the host's server in the sandbox**, working directory `/work/<project>`, by
   T3's own launch script (cold 43 s, warm 9 to 14 s `[measured-S]`).
3. **Holds the door open**: one process on the user's machine holds the port forward and is the
   attached client (export, heartbeat with work in hand, relay). When it exits the door is closed;
   the sandbox and its work are untouched.
4. **Adds the environment to the host.** T3 has no command for adding an SSH environment
   `[measured-S]`. The route that needs no typing: create a pairing in the sandbox and open the
   `t3code://pair` link for the forwarded server, so the desktop app adds it with at most one
   click. That the link completes is `[unverified]`. Rule: if it does not, `railway_open` prints
   the exact host, port and user for T3's "add SSH environment" dialog (`ssh.<host>`, the port,
   `sbx:<environmentId>:<sandboxId>` `[measured-S]`), and that one dialog is the hand work; how
   the UI takes a user name with colons is `[unverified]`.
5. **Configures the agent's tools in that home**: the `railway-dev` MCP server and the skill are
   present in the sandbox and registered with the host's agent there, pointed at the local daemon.
   How T3's remote server picks up an MCP server configuration is `[unverified]`; rule: it is
   registered the way the provider CLI in the sandbox reads it (for Claude Code, its own
   configuration under the home directory), which the spike showed T3 drives.

The user signs the agent in on first use, where it runs, as on any machine; a sign-in is on the
sandbox's disk and so is there after a resume.

For a host that is a terminal program (Claude Code), door A is `railway_open --terminal`: an SSH
session in `/work/<project>` running the agent, with the same tools configured; the session it
holds is the attached client's work in hand.

### 6.2 What the agent has in each home

| | Home on the user's machine (door B) | Home in the base sandbox (door A) |
|---|---|---|
| Its home workspace | the base sandbox, through the workspace tools | the base sandbox, with its own file tools and shell |
| `railway_status`, `check`, `logs`, `run` on home | one round trip to the daemon | the daemon's socket, in the same machine |
| A fork, or any other sandbox | the workspace tools, naming it | the workspace tools, naming it |
| `railway_fork`, `sweep`, `save`, `down`, `up` | the client on the user's machine | relayed to the client on the user's machine (6.3) |

### 6.3 The tools from inside a sandbox

An agent whose home is the base sandbox is outside every fork. It reaches them with the same six
tools. Inside a sandbox the MCP server has no Railway login and needs none: every request that
concerns Backboard or another sandbox is **relayed through the attached client** on the user's
machine, over the stream that client already holds to this sandbox's daemon.

```
agent in base sandbox -> MCP server (in the VM) -> local daemon -> held stream -> attached client
                                                                   (user's machine) -> Backboard
                                                                                    -> fork's daemon
```

- The user's existing Railway login is used; there is nothing to sign into in the sandbox for
  Railway, and it works the same on raildev, where Backboard's and the proxy's addresses resolve
  to the developer's own machine `[measured-S: ssh.railway-develop.com is 127.0.0.1]` and would not
  be reachable from a VM directly.
- Cost: a tool call on a fork from inside is two messages by this route: sandbox to client, then
  client to fork, about twice the user's round trip (unmeasured). Tool calls on home are local.
- **The alternative, and the rule that chooses.** The MCP server in the sandbox could open its own
  stream to a fork: sandbox to gateway to fork, with no hop to the user's machine. Its cost is the
  sandbox's round-trip time to the gateway plus the gateway's to the fork, which should be small
  when both are in one region; it is unmeasured, and it needs the sandbox to reach the gateway and
  hold a Railway login (the agent's user logs in where it runs). Rule: build step 1 measures both
  routes from inside a raildev sandbox. If the direct route works and is faster, it is the one
  built and the relay carries only what must run on the user's machine (export, Backboard calls
  made as the user); if it does not work on raildev, the relay is the one built. One route is
  built, not both.
- With no attached client (the door's process is not running) the tools that need the relay
  answer: "no client is attached on your machine; forks and Backboard are unreachable from here".
  Home keeps working.
- To be run before this is built: the daemon sending a request to the client on the held stream
  and getting a reply (the stream is bidirectional; the pattern is unmeasured); the MCP server
  starting inside the sandbox image; the host's agent seeing it.

### 6.4 Moving between doors on one sandbox

- **Started through B, opened through A.** The user asks `railway_open`. Within the open time (43 s
  the first time on that disk, 9 to 14 s after `[measured-S]`) the sandbox appears in the host as an
  environment whose folder is the same repository at the same commit with the same uncommitted
  changes the door-B thread made. Nothing is copied or converted. The door-B thread keeps working.
- **Both at once.** Every change from either is a generation. A door-B `edit` of a file the door-A
  agent changed since the caller last read it carries a stale hash and is refused with the current
  one, so the tools never overwrite a native write unknowingly. The reverse is the host's own
  behaviour. Checks and runs from either side pass the same barrier and name the same generation.
- **Back to B.** The user closes the environment or the door's process. The sandbox, the code and
  the data stay; the door-B thread reads the door-A agent's changes on its next read.
- **What does not move: the conversation.** A thread lives with its host's server: a door-B thread
  on the user's machine, a door-A thread in the sandbox. What the next thread finds is the work
  (the repository's commits and uncommitted changes, the data, the check results), not the
  transcript. `railway_status` in either home gives the newcomer the state in one call: branch,
  commit, what changed since the base, what is running, last check.
- **Forks.** A fork's disk is a copy of its source's, so it carries the host's state too. Forks are
  reached through the tools (rule 10) and nothing in the n-way stories opens door A onto one.
  Opening door A onto a fork as an environment of its own is not offered until it has been run: a
  fork carries the same `~/.t3/userdata/environment-id` as its source `[measured-S: by reading]`.

## 7. The workspace tools (door B's home tools; every agent's fork tools)

### 7.1 Transport

One channel per sandbox from the client: one exec stream with stdin held open, running the
**connector** (`rlocal connect`), which turns each JSON line on stdin into an HTTP request on the
daemon's socket and each response into a line on stdout. Requests carry ids and are multiplexed;
the daemon can also send a request up the stream (the relay of 6.3).

- The stream needs its token only at connect: it was still answering at 6 minutes, past the 300 s
  expiry. It survived a Backboard reload (39 of 39 round trips while Backboard was down 26 s): no
  part of Backboard is on the per-message path. The gateway pings it every 10 s. Requests are
  pipelined: 200 sent without waiting for replies took 21.7 ms each. All `[measured-B]`. Still to
  run: two clients on one sandbox; a drop and reattach; 330 s with no traffic.
- Neither socket reuse nor a batch exec is needed.
- The client uses the SDK: `Sandbox.connect`, `exec` with `stdin: true` and `ephemeral: true`,
  `files`, `heartbeat`. A single exec with open stdin needs no socket reuse `[reviewer]`. That the
  SDK's public surface holds one against raildev is `[unverified]` (build step 3). Rule: if it
  cannot, the SDK is changed; rlocal grows no second client.
- The connector is ephemeral and exits when its stdin closes; it is not in the guest's session
  list `[reviewer]`, so it keeps nothing alive.
- A reconnect is a new connector to the same daemon; a resent request id returns the stored reply
  (the daemon keeps the last 1,024 per client).
- Bulk transfer goes through the Files API, not the stream: seed and export bundles and LFS
  files. On the stream 1 MB in took 7.8 s (stdin flow control, 8 credits of 16 KiB per round trip)
  and 1 MB out 1.33 s `[measured-B]`; a 1 MB write through `/ws/files` took 1.98 s `[measured-A]`.
  Backboard holds no session; the uncommitted `sandboxExecBatch` has no caller and is being
  reverted `[reported]`.

### 7.2 The tools

Each call is one request and one reply: **one round trip. A round trip costs the user's distance
to the sandbox, so one per tool call is the design, not an optimisation.** `edit` requests are
small; a write over about 64 KiB of new content is sent as a file through the Files API and
referenced by the request, because the stream is slow inbound.

| Tool | Request | Reply |
|---|---|---|
| `read` | several paths, optional line ranges | per file: content and hash, or why not (missing, binary, over 256 KiB per file per call, outside the workspace) |
| `write`, `edit` | one `edit` request: operations across files (create, overwrite, exact-string replace, delete, rename), each with the hash the caller last saw; all or none | the generation produced; new hashes; on refusal, which operation and the current hash |
| `search` | pattern, globs, context lines | matches with context, so no read follows |
| `list` | directory or glob | entries with type and size |
| `run` | command; where (`workspace` or a service's container); optional `edit` operations first; optional `check`; optional `once` | exit code, output, the generation it ran on, the new generation if it changed files, the check result |

Every result's first line names where it acted: sandbox name and id (or "local"), branch,
generation. A `run` that outlives the call's limit is reported as running, with a name, and read
later by that name. `edit` is compare-and-replace inside the daemon: compare each file's hash, then
write temporary files and rename; nothing changes if any operation fails; a stale edit is refused,
never merged. For a file the caller never read, an exact-string replace must match exactly once.

For the local target (S8) the same tools reach the daemon on the user's machine directly.

### 7.3 Local files when home is the user's machine

The host's own Read, Edit and Bash stay enabled and point at local files; nothing blocks them.

1. One instruction: work through these tools. The same six serve every target.
2. The tools are the better choice: one round trip, several files per call, results that carry
   build and check state and say where they acted.
3. **The note, where the mismatch bites.** At attach the MCP server records a baseline of the
   checkout (`git status`, HEAD, hashes of modified files); no process watches the tree. After
   every tool call it compares again, off the reply path. Every `run`, `check` and `status` result
   carries the note when a project file changed locally: which files; that this run did not see
   them because they are not in the sandbox; that they can be brought in (import, then merge).
   Nothing is refused.
4. **The probe, before anything is switched (build step 2).** A thin prototype of the six tools,
   in `test/`, over today's exec, against a sandbox whose workspace was seeded as a repository by
   hand; good enough for real threads. S1 by real threads in T3 Code and Claude Code, ten edits
   each, three runs per host. Recorded here: the **local-touch count** per run (local project
   files modified, by tree comparison; native file-tool calls on project paths, from the
   transcript).
5. **The rule.** A story run with a non-zero local-touch count is not green. The response is a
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
| read, search, list, edit | R | 316 ms `[measured-B]` plus the daemon's work (unmeasured; budget 30 ms) |
| run, check, logs | R + the barrier's wait (the real build) + the command | |
| k independent calls (reads in several forks, twelve edits in twelve forks) | pipelined: about R in all, not k × R | 21.7 ms per extra request `[measured-B]` |
| a tool call on a fork from inside the base sandbox | VM to gateway to VM, or two messages by the relay (6.3) | unmeasured |
| a file operation in the agent's home through door A | none | 0.004 to 2 ms `[measured-S]` |
| the same tools on the local target | none | budget under 20 ms; unmeasured |
| opening the stream | once per sandbox per session | 1,282 ms to first reply `[measured-B]` |
| export after a change | off the reply path, through the Files API | unmeasured; budget 5 s |

**What a turn costs.** One edit and one verified run: 2R on transport. Ten verified edits in a row
(directive 5b): 20R, which is 6.3 s on this raildev, where today each exec costs about 2.3 s
`[measured-A]`. A model call takes seconds.

**The gate is passed on what it was set to decide**: one message on a held stream costs one
round trip and nothing else; the stream holds without reuse; Backboard is not on the path. The
legs still to run before build step 3 starts are: two clients on one sandbox; a drop and the time
until requests are served again; 330 s with no traffic; a request sent up the stream by the
daemon. Rule: if a leg fails, the fix is in the client's reconnect or keep-alive, and step 3 does
not start until the leg passes. A tool call that needs more than one round trip is a defect in the
tool.

## 8. The nine stories, through each door

For each story: what the user does, sees and waits for, beat by beat. "B" is home on the user's
"A" is home in the base sandbox. R is one round trip to the sandbox (316 ms on this raildev
`[measured-B]`; the user's distance to the gateway, 7.4).
Times marked "real" are the build or command itself. Times with no mark are unmeasured.

**What is identical in every story, through both doors:** the sandbox, its repository and
branch; the generation each edit produces and the build that follows it; the barrier in front of
every check, log and run; the work-in-progress snapshot and the export to the user's repository;
the fork procedure; the isolation guard; the wording of `railway_*` results.

**Bring-up, common to S1, S2, S3, S5, S9** (the first beat of each):

| Beat | The user sees | Waits for |
|---|---|---|
| "Run this in a sandbox" | the plan drawn | in process |
| create and seed | "creating", then "seeding `<n>` commits" | VM boot (34 s on raildev with no volumes `[measured-S]`; volume forks add to it); the seed bundle |
| build and start | services building, starting, up, in the inline view | the real builds |
| ready | "ready: sandbox `<name>`, branch `<name>`, generation 1", the preview address | |
| A only: "open it" | the environment appears in the host | 43 s the first time on a disk, 9 to 14 s after `[measured-S]`; one sign-in of the agent the first time |

### S1 Iterate: "change this, show me", ten edits in a row

| Beat | Through B | Through A |
|---|---|---|
| The agent reads the code | `search`, `read`: R each | its own tools: milliseconds |
| The agent edits | `edit`: R; the reply says "generation n" | a native write; the watcher makes it generation n |
| The edit is built | the same build of the touched service: real | the same |
| The agent verifies | `railway_run` or `railway_check`: R + the build's remaining time; the result says "generation n, applied" | the same tools, local: the build's remaining time |
| The user sees it | the preview updates when the build finishes | the same |
| Per turn, on top of the model and the build | about 2R to 4R | about nothing |
| It ends | "your work is on `rlocal-<id8>/<branch>` in your repository" | the same line, from the attached client |

### S2 Verify a migration three ways: "which of these is safe on real data"

Identical through both doors after the first beat: the forks are sandboxes the agent is not in.

| Beat | The user sees | Waits for |
|---|---|---|
| Bring-up with `volumes={"db":"fork"}` | DATA line: what is mounted, its consistency; PRODUCTION line: unreachable | adds the volume fork |
| "fork it three ways" | the fork tree filling in: sealing, forking 1..3, preparing, ready | seal (one clean stop of the services); three platform forks, one at a time `[code]`; three ready procedures side by side; unseal |
| the agent prepares each candidate | per fork: `edit` in that fork, naming it | R each from B, pipelined across forks; from A by the route of 6.3 (unmeasured) |
| `railway_sweep` | a table: one row per fork, command, exit, verdict, the generation it ran on | each migration's real time, side by side; each runs `once` |
| the connection drops mid-migration | on retry: the same rows, each reattached or finished; none run twice | |
| "keep the second" | "kept `<name>`; branches of all three are in your repository" | a verification that each loser's export is complete, then destroy with `discard` |

### S3 Build: "build this feature", across services, through failures

| Beat | Through B | Through A |
|---|---|---|
| edits across services | one `edit` request can carry all the files: R | native writes |
| a build fails | `railway_check` returns the failing stage and log lines for generation n, not an older result | the same |
| a long install | `run` returns "still running as `<name>`"; read later by name | the agent's own shell, or the same tool |
| fix, repeat until green | per round: R or 2R plus the real build | the real build |
| It ends | as S1 | as S1 |

### S4 Ship: "merge it"

Identical through both doors; it happens on the user's machine.

| Beat | The user sees | Waits for |
|---|---|---|
| verification | "verified: commit X on base Y, tree Z" | the check |
| the user pushes the exported branch and merges, as they always do | their own git and hosting site | theirs |
| after the merge, `railway_status` | one of: "merged tree equals the verified tree"; "squashed: a different commit, the same tree"; "not what was verified: the base moved from Y to Y′", with the offer to import the new base, merge in the sandbox and verify again | a fetch of the target branch |
| production | changed by the platform's own deploy; `status` says when the copy is behind | the platform |

Through A the agent can commit in its home; pushing is still from the user's machine, from the
exported branch, so the user does it the same way.

### S5 Debug: "production does X; why"

| Beat | Through B | Through A |
|---|---|---|
| bring-up on forked data | as S2's first beat | the same, then open |
| reproduce | `railway_logs`, `railway_run`, the preview address: R each, behind the barrier | the same tools locally; and its own shell on the data directly |
| attempts | edit, run, read logs: about 3R per attempt plus builds | builds only |
| the fix is proven | `railway_check` on forked rows at generation n | the same |
| It ends | a fix on an exported branch | the same |

### S6 Review: "let me look"

| Beat | The user sees | Through |
|---|---|---|
| the preview | the app, live | the sandbox's public address; identical |
| what changed | branch, commit, base, diff, read with the stack's token | the dashboard panel, either door; and through A the host's own diff view reads the same repository |
| a comment | said to the agent in whichever thread the person is in | |
| approval | the person's own merge (S4). The panel has no approve control. | |
| after the sandbox is gone | the panel shows it destroyed; the exported commit, and a pull request if pushed, remain | |

A review is of a commit id.

### S7 Resume: "carry on from yesterday"

| Beat | Through B | Through A |
|---|---|---|
| the sandbox is still running | the thread continues; `railway_status`: R | the environment reconnects (9 to 14 s `[measured-S]`); its threads are there |
| it idled out overnight (the usual case) | the first call returns the idled-out message (4.6); the user says resume | the host shows the environment disconnected `[unverified]`; `railway_status` from the user's machine gives the same message |
| resume from the capture | "resuming `<name>` from its capture of `<time>`: code, uncommitted changes, build cache; data is a fresh fork" | the same, then `railway_open`; threads saved on the disk are there again |
| ready | VM boot from the disk, fresh volume forks, the ready procedure, service start with no build | plus the warm open |
| only exported refs exist | a new sandbox seeded from them and rebuilt; uncommitted changes restored | the same; earlier door-A threads are not restored |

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
| edit, verify | either tool set; `railway_check` behind the barrier | under 20 ms plus the build |

### S9 Try it twelve ways: "try these approaches, keep the best"

Identical through both doors after bring-up: the agent, wherever its home is, is outside all
twelve forks and works in each through the tools.

| Beat | The user sees | Waits for |
|---|---|---|
| "fork it twelve ways" | the fork tree: twelve forks, each sealing → forking → preparing → ready | one seal; twelve platform forks one at a time `[code]`; ready procedures side by side |
| the agent writes each approach | `edit` in fork k, naming it; calls to different forks run in parallel | R per call from B, pipelined; from A by the route of 6.3 (unmeasured) |
| each is verified | `railway_sweep`: twelve rows, each with its generation | builds and checks, side by side |
| compare | diffs between forks' branches, already in the user's repository | none |
| keep one | "kept `<name>`"; eleven destroyed with `discard` after export is verified; no captures taken | eleven verifications |
| untouched forks | idle out by themselves | |

**What can be lost.**

| Event | Lost |
|---|---|
| Destroy through rlocal with export verified and no file changed since the final snapshot | Nothing. Destroyed with `discard`. |
| Destroy through rlocal when a file changed after the final snapshot (a native write), or export could not be verified | Nothing from the disk: no `discard`, so Backboard captures first. The files are listed. |
| No client attached; idle reap, or destroy from the dashboard, CLI, API or SDK | Nothing from the disk when the capture succeeds (7 days). In the user's repository: up to the last finished export. |
| The teardown prepare did not finish | The capture is still taken, flagged with the skipped steps; uncommitted files are on it as files. |
| No capture: the machine was not running; the capture failed or passed its limit; the checkpoint lock was not free in 60 s; it was evicted or expired; `discard` without verification | Changes after the last finished export. |
| Environment deleted | The capture too `[code]`. What was exported remains. |
| Any case | Ignored files; untracked secret-named files (named in every export result); a door-A thread history when the disk is not what is resumed. |

## 9. What changes, by layer

### 9.1 Backboard (generic; no knowledge of rlocal)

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

Not added: any session, batch or file API. Removed: the uncommitted `sandboxExecBatch`.

### 9.2 rlocal client (`src/`, user's machine)

Added: the SDK-based connection and held stream; the attached-client loop (export, heartbeat with
work in hand, `hold`, the relay); seed and import by bundle with submodules and LFS; refs without a
remote; verified destroy with `discard`; resume; names through Backboard; `open` (door A: prepare,
launch, forward, pair).

Deleted at build step 8, never before step 6: the sandbox follower (`src/watch.ts`); whole-tree
upload, sync manifests, `treeDifference` (`src/sandbox.ts`); `shipChanges`; every spawn of
`railway sandbox exec`; use of the deprecated `sandboxExec`. At step 10: the checkout's records.

### 9.3 In-sandbox runtime: the core (`src/`, in the VM and on the local machine)

Added to the apply server: watcher, generation, barrier, lock with `failed`, work-in-progress
commits, bundles, once-claims, manifest, `edit`; the connector with upstream requests; seal and
unseal; the ready procedure; `rlocal wait`; `/etc/sandbox/pre-teardown`; the `/root/.profile`
guard at create. `rlocal up` builds from the workspace instead of receiving a tree. The local
follower is replaced by the daemon's watcher. The changes document is computed from the sandbox's
git.

### 9.4 MCP server (`mcp/`)

Runs in either home. Added: the six workspace tools, each taking a sandbox by name or id, a fork,
or the local target; when the server runs in a sandbox, "home" resolves to the local daemon and
everything else to the relay. `railway_open`. `railway_run` gains `where`, `edit`, `check`,
`once`, `rerun`. `railway_fork` reports each fork's branch and state. `railway_sweep` takes a
command per fork. `railway_down` reports what is exported; `keep=`; `discard=`. `railway_status`
carries the local-change note, a hold's end, captures near the cap, verified-versus-merged; `run`
and `check` carry the local-change note. Instructions and skill say one thing per home: "your
workspace is `<where>`; reach any other sandbox through the tools". Deleted: `editInFlight`
wording; the second record of the slice; "edit in your own checkout".

### 9.5 Panel

Reads branch, commit, base and diff from the full documents with the stack's token (`75706c2`).
The MCP server reads the token over its stream. For the panel the proposal is one exec with the
shell token it already mints; that it can is `[unverified]`; rule: otherwise a Backboard query
performs that exec under the environment's access. Forks tab reads `sourceSandboxId` and `name`.
The panel stays read-only.

## 10. Failure handling

| Failure | What happens |
|---|---|
| Client crashes mid-export | The target is unchanged: the SHA-256 or the fetch rejects an incomplete bundle, and `--atomic` updates all refs or none `[ran]`. The next export starts from the target's tips. |
| The host sits open, idle | No heartbeat. The sandbox idles out; Backboard prepares, captures, destroys. The next call says so and offers resume. |
| The teardown prepare hangs or fails; the daemon is hung | Cut at 30 s. The capture is taken anyway and flagged. |
| Backboard restarts | It holds no session. Token mint and heartbeat are retried. |
| The connection drops, or tcp-proxy restarts | A new connector to the same daemon; unanswered requests are resent by id; stored replies are returned. Through door A the host's own tunnel reconnects by its own means `[unverified]`; the workspace is unaffected. |
| The door-A process on the user's machine exits | The door is closed: no export, no relay, no heartbeat. The agent in the sandbox keeps its home; fork tools answer "no client attached". The sandbox idles out on the platform's timer and is captured. |
| The daemon crashes or is replaced by new code | The next caller starts it; generation, lock and claims are on disk; an interrupted build runs again; an `edit` either renamed its files or did not. |
| Two callers edit one file; a native write races an `edit` | The later `edit` carries a stale hash and is refused with the current one. |
| Two callers, one runs | The barrier waits for the generation current at its flush; the reply names it. |
| A fork is requested mid-write, mid-commit, mid-build | The seal waits, then stops the containers; if it cannot, no fork is made. A native write or commit during the capture is reported by the fork. |
| A ready step cannot be completed | `failed`: listed, serving nothing, running nothing, destroyable only. The source is unaffected. |
| The client dies between the platform fork and ready | The fork stays `preparing`; the next caller completes it; untouched, it idles out. |
| Destroy races an edit | `closing` first: an earlier request is in the final export, a later one is refused; a native write after the final snapshot means no `discard`, so the disk is captured. |
| The connection drops during a migration | The durable session keeps running; a retry reattaches or returns the result; after a machine death the claim reads "started, outcome unknown" and nothing reruns unasked. |
| The seed or an import is interrupted | The SHA-256 or the fetch fails; nothing was fetched; create fails cleanly, an import is retried. |

## 11. Invariants, each with the test that proves it

None of these tests exists yet. "Live" needs raildev; the rest run under `npm test` against the
daemon on the local machine, which is the same code. **Every core test is run through both doors'
kinds of change**: through `edit`, by writing the file directly as a door-A agent does, and both
at once; the results must be the same.

| # | Invariant | Owner | Test that fails when it is broken |
|---|---|---|---|
| W1 | After creation nothing outside overwrites the working tree. | daemon | Import a bundle whose branch conflicts with uncommitted work: tree and index byte-identical before and after. |
| W2 | No core result reflects code older than the generation current when asked; every result states its generation. | daemon | (a) run immediately after a change, builds slowed, 1,000 times: reply's generation ≥ the change's (also tests the sentinel's ordering). (b) Ten changes in a row: the last build is of the tenth; fewer than ten complete. (c) A run that writes a file reports a new generation. (d) Two callers. (e) A failed build returns the failure. (f) A flush raises no generation and is in no snapshot. |
| W3 | Work up to the last finished export is in the target; rlocal passes `discard` only after verifying. | client, daemon | Kill the client at each step of an export, 100 times: the target is always a complete earlier or later state. An `edit` just before and just after `closing`. A native write after the final snapshot: destroy is sent without `discard`. |
| W4 | A destroy without `discard` captures the disk first, whatever the prepare does. | Backboard | Unit: idle path; explicit destroy; `discard`; prepare ok, failing, hanging, absent (a capture in all four, outcome recorded); capture failure; lock held; expiry; cap and eviction; added time ≤ 210 s. Live: kill the client, let a short idle timer fire, boot the capture, find the uncommitted file. |
| W5 | An untracked secret-named file is in no snapshot and no exported object, and is named. | daemon, client | An untracked `.env` in the checkout at seed and one created in the sandbox: no exported ref reaches either blob; both are named in the result. |
| W6 | A copied disk serves nothing and runs nothing until it is on its own branch behind a verified guard; an impossible step ends in `failed`. | daemon | Client withheld: no container, all requests refused. Kill after each step: the next caller completes. Stale `index.lock`: succeeds. Corrupt repository; guard cannot be installed: `failed`. HEAD moved after seal: succeeds, reported. |
| W7 | A fork's data matches the code applied at the seal. | daemon | Live: write database and workspace in a loop, fork, compare the fork's last row with its last file; the database starts without recovery. |
| W8 | A stale `edit` is refused, never merged; no reader sees half a file. | daemon | Two clients, same base hash: one succeeds. A native write between read and `edit`: refused. 1,000 edits under a looping reader. Named cases: CRLF and `.gitattributes`, modes, symlinks, a file over the cap, paths outside the workspace, a deleted file, a case-only rename. |
| W9 | A `once` command runs at most once per data, never again after an unknown outcome unless named. | daemon | Live: kill the client mid-migration, retry: one run, one result, not reaped meanwhile. Unit: concurrent claims; no session and no result reports "outcome unknown"; `rerun`; another command under the same name refused; fresh data clears claims. |
| W12 | No workload container starts before the guard is verified. | daemon | Live: boot a fork, a save and a teardown capture with the client withheld 60 s; record whether any workload container runs; connect; the guard precedes the first container start in the event log. |
| W13 | No sandbox fact is owned by a checkout; the user's git configuration is untouched. | client | Create from one directory; attach, edit, export, destroy from an empty one by name. The target's `.git/config` byte-identical across an export. |
| W14 | The public feed serves no source or logs. | runtime | The test of `75706c2`, re-run after the changes document is computed in the sandbox. |
| W15 | Every workspace tool call is one round trip, by whichever route 6.3 selects. | MCP, client | Count frames per tool call in the story harness. |
| W16 | A story run is green only with a local-touch count of zero. | harness | Recorded per run, per door; first measured by the probe. |
| W17 | An idle host keeps no sandbox alive. | client | Unit: no work, no heartbeat for a simulated hour; a hold ends on time. Live: no tool call for longer than a short idle timeout: reaped, captured, and the next call returns the idled-out message. |
| W18 | Submodules and LFS files arrive as they are in the checkout. | client, daemon | A fixture with a nested submodule and an LFS file, network to their servers blocked: every file equals the checkout's. The old upload is not deleted until this passes. |
| W19 | **The core cannot tell the doors apart.** | harness | Each of the nine stories is run through both doors against the same fixture. Compared: the sequence of generations and builds per logical edit, the check results, the fork states, the branch and tree exported to the user's repository. They must match; what may differ is listed per story (timings, thread location). |
| W20 | A sandbox can be handed between doors. | harness | Live: start through B, edit, open through A, read the edit, edit natively, close A, read that edit through B, check: one branch, consecutive generations, both edits in the exported tree. Both attached: a stale `edit` is refused. |
| W21 | The tools work from inside a sandbox. | client, MCP | Live: from an agent whose home is the base sandbox, fork, `edit` and `run` in each fork, sweep, keep one; with the door's process stopped, the fork tools return "no client attached" and home tools still work. |

W10 and W11 of v2 (no git credential in a sandbox; no production variable on a captured disk) are
withdrawn under directive 7e; their numbers are not reused.

Existing invariants I1 to I11 and E1 to E4 stand; E1 is replaced by W2, E2 by W3 and W4, the gap in
I4 is closed by W12, and I8 ("the agent's loop stays outside the sandbox") is restated as "the
agent has one home; the core does not depend on which".

## 12. Reviewer's objections about secrets, answered briefly (directive 7e)

- Git credentials: none is needed in a sandbox, because code travels as bundles; that is a
  convenience of the transport, not a rule the design polices.
- The agent's model login: lives where the agent runs. Not a design concern.
- Production's decrypted variables on the sandbox disk (`docs/ARCHITECTURE.md` R7): unchanged by
  this design and left with the owner where that document already puts it.
- Committed secret-named files: exported like any commit. Only untracked ones are kept out of
  automatic snapshots (section 2).

## 13. Build order

Every step leaves the system working and has its own tests. Per the re-review, nothing after step 1
starts until its open count is zero.

1. **Measure. No product code.** The remaining legs of the held-stream measurement (7.4), and
   both routes from inside a sandbox to a fork (6.3); Files API bundle times; seed time for a small and a large repository; seal, unseal
   and capture times; whether an exec gets `RAILWAY_SANDBOX_ID`; whether the watcher orders events
   across two directories. For door A, run what the spike left unrun (section 15, items 9 to 14).
2. **The probe (7.3).** A thin prototype of the six tools in `test/`; real threads on S1 in both
   hosts; the local-touch count recorded here. No product path changes.
3. **The connection.** The SDK-based client and the connector; today's exec-based operations move
   onto the held stream; every existing harness passes. Not started until the remaining legs of
   7.4 pass.
4. **Backboard.** Disk-only checkpoint; `Sandbox.name`; capture on teardown with the pre-teardown
   file, `discard`, expiry, cap, sweep; the controller's `CLAUDE.md`; remove `sandboxExecBatch`.
   W4's unit tests.
5. **The daemon on the local target, and sealed captures on today's model.** Watcher, generation,
   barrier, lock, `edit`; the six tools for `target=local`; the local follower replaced by the
   daemon's watcher; seal, unseal, the ready procedure with `failed`. S8 runs on the new model,
   with native edits and with the tools. W2, W6, W7, W8, W12.
6. **Submodules and LFS in the seed** (W18), proven on fixtures before anything is deleted. If LFS
   cannot be made to work in the image, the old upload stays for LFS projects and that is reported
   as open.
7. **Lifetime with work in hand** (W17): no heartbeat without work; `hold`; the idled-out message.
8. **The switch.** Seed and import by bundle; snapshot and export; refs without a remote; the six
   tools for sandboxes; `closing`; verified destroy with `discard`; capture requested at create;
   the fork's own branch; the local-change note. The follower, upload and "edit locally" wording
   are deleted in the same series. W1, W3, W5, W13, W15, W16. The nine story harnesses pass through
   door B with a local-touch count of zero.
9. **Door A.** The `.profile` guard at create; `railway_open` (launch, forward, pair, the attached
   client); the MCP server and skill in the sandbox; the relay and the tools from inside (W21);
   hand-over (W20).
10. **Identity and the remaining jobs.** Names through Backboard, the checkout's records deleted;
    `once` with the unknown-outcome state (W9); sweep with per-fork edits and keep-one; the three
    resume cases; verified-versus-merged.
11. **Both doors, every story.** The storyboard harnesses run each of the nine stories through
    door A and through door B against the same fixtures, and compare them (W19). A story is green
    only when both runs are.
12. **Films and proof (directive 7d).** Each story filmed twice, once per door, as a real thread
    on the real app reaching the same outcome; story numbers measured three times per door and put
    on the scoreboard with floors; both published pages redone; ledger rows opened for an
    independent verifier. A story is not done until both films exist and both runs are green.

Each step updates `docs/ARCHITECTURE.md` in the same commit.

## 14. What `docs/ARCHITECTURE.md` gains

Section 2 (the held stream; the follower gone; the door-A session and its attached client),
section 3 (layers 3.4 to 3.7; the MCP server in either home), section 4 (the table of 3.3 here),
section 5 (flows), section 6 (the stories of section 8 here, per door), section 7 (the code model
becomes section 2 here), section 8 (W1 to W21), section 10 (W1, R1, F1 and the I4 gap leave the
list as their code moves). The pinned mutation list gains `sandboxHeartbeat` at step 7.

## 15. Open: each needs a measurement or a run

For the tools and the core:

1. The remaining legs of the held-stream measurement: two clients on one sandbox; a drop and
   reattach; 330 s with no traffic (7.4). The round trip itself is measured.
2. Whether the SDK's public surface holds the stream against raildev (7.1).
3. The local-touch count of real threads using the tools (the probe).
4. Whether the watcher orders events across two directories (4.2); whether an exec has
   `RAILWAY_SANDBOX_ID` (5.2); whether a durable exec defers the reaper (4.5).
5. Whether Docker on the image starts restored containers at boot (W12 measures it).
6. Git LFS end to end and whether the image has git-lfs; nested submodules (3.1).
7. Seal, unseal, capture, ready, seed and export times.
8. How editors and hosting sites show remote-tracking-style refs with no remote; whether the panel
   can run an exec with its shell token.

For door A, before step 9 starts:

9. The desktop app adding the sandbox end to end: by the pairing link, and by the SSH dialog with
   a user name containing colons.
10. A real agent session in the sandbox: sign-in, a turn, on the default size and on a larger one.
11. From inside a sandbox: a stream opened directly to a fork (VM to gateway to VM), its round
    trip, and whether it works on raildev at all; a request sent up the held stream by the daemon
    and answered by the client (the relay). The rule of 6.3 chooses one. The MCP server starting
    in the sandbox image; the host's agent in the sandbox seeing its tools.
12. T3's server as root with `T3CODE_SERVER_BROWSER_SANDBOX=0`; its diff and terminal views.
13. Idle destroy under a held tunnel, run, not read; what the host shows when its environment
    vanishes and when it comes back after a resume.
14. The host's state on a resumed disk (threads, sign-in); and, before it is ever offered, door A
    opened on a fork (the copied `environment-id`).
15. What T3 does when one of its connections hits the transient SSH key failure the spike saw.

## Design review

(An independent reviewer that did not write this records here: date, what it checked against the
research and the code, objections, and whether each was resolved. Building starts when this section
shows no open objection.)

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
