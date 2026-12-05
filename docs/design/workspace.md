# Workspace: the sandbox is where the work happens

Status: v2, proposed 2026-12-05. Replaces v1 of this file and the withdrawn `code-model.md`. v2
answers the 23 objections of the independent review (`docs/design/workspace-review.md`; its
"Responses" section says where each is resolved) and the owner's directions of the same day
(directives 6b and 7c; no blocking of the host's tools). Not final until the review recorded at the
bottom passes it. `docs/ARCHITECTURE.md` becomes the authority as each build step lands (section
15). Paths starting `packages/` are in `~/Code/monorepo`; `sdk/` is `~/Code/railway-ts-sdk`.

**How to read this document (directive 6b).** Sections 2 to 12 are a design. None of it is built
and none of it has been run. Where the design rests on something that exists today, the statement
carries one of these marks:

- `[code]`: read first-hand in the code by the writer of v2, 2026-12-05, at the file named.
- `[measured-A]`: measured on raildev 2026-12-05 by the authors of v1 and reported to the writer of
  v2. Not re-run by the writer or by the reviewer.
- `[reviewer]`: stated in the review from its own reading. Not re-read by the writer of v2.
- `[unverified]`: nobody has run or read it. A decision that depends on it is written as a rule,
  not an outcome.

Words used throughout:

- **Workspace**: the git repository the work happens in. In a sandbox it is `/work/<project>` on
  the sandbox's disk. For the local target it is the user's directory.
- **Core**: everything that must be true of a workspace whoever edits it. It lives with the
  workspace.
- **Daemon**: the one rlocal process per workspace that runs the core. It is today's apply server
  (`rlocal up --serve`, `src/cli.ts` `[code]`), extended.
- **Door**: a way an agent reaches the workspace. A door owns nothing.
- **Client**: rlocal's code on the user's machine, used by the MCP server and the CLI.

## 1. Research

The public sources were read by the reviewer (list, and which were read in full: end of the
review). The writer of v2 did not re-read them; statements about them are `[reviewer]`. This section
corrects what v1 misstated.

**What a sandbox is.** An isolated machine holding code, dependencies and processes, so that work
can happen in it, be discarded, be copied, or be resumed.

**Two patterns** (LangChain, "The two patterns by which agents connect sandboxes" `[reviewer]`).
They differ in where the agent's loop runs, not in where the code is.

| | Agent in sandbox | Sandbox as tool (agent outside) |
|---|---|---|
| Agent loop and model keys | inside the VM | outside |
| Where code is read, edited, run | in the sandbox, by the agent's own tools | in the sandbox, through tool calls |
| Main cost named by the source | keys inside the sandbox | latency on every call; stateful sessions are the remedy |

**The workspace is in the sandbox in either pattern.**

**Who uses which** `[reviewer]`.

- Agent inside: Railway's own quick start (below), Cloudflare's coding-agent tutorial, Fly.io's
  background-agents write-up. v1 cited the last two as support for sandbox as tool; they support
  only "the code lives in the sandbox".
- Agent outside: LangChain Deep Agents and OpenAI's sandbox agents. In both, the developer owns the
  harness and the agent has exactly one set of file tools whose backend is the sandbox.
- Docker Sandboxes: by default it mounts the host working tree and the agent edits that tree
  directly. Only its clone mode leaves the user's tree untouched, and then the sandbox is exposed as
  a git remote. v1 said the user's tree "is not touched"; that holds for clone mode only.

**Forking** `[reviewer]`. Vercel's `Sandbox.fork()` forks the latest saved state, not live memory.
E2B, Daytona and Modal offer memory snapshots. Railway's fork clones the filesystem and boots
fresh; processes and memory are not copied (`controllers/sandboxes/CLAUDE.md`, Forking `[code]`).
v1's "a copy of the whole machine" was wrong.

**Local edit synced to a remote environment** (Okteto, DevSpace, Tilt, Skaffold) is a pattern for a
person who wants their editor while the app runs elsewhere. The first build of this project built
it. Directive 7b rules it out.

**Railway's sandbox product** (`packages/frontend/src/routes/sandboxes[.]md.ts` `[code]`).
"Isolated Linux VMs for coding agents and untrusted code." The base image is described as shipping
git and the coding-agent CLIs. The page says: "Clone, install, and sign agents in once. Checkpoint
the result, then boot or fork copies per attempt." It lists "SSH and port forwarding from the CLI".
Its CLI quick start:

    railway sandbox create --private-network
    railway sandbox exec -- git clone https://github.com/you/app /app
    railway sandbox exec -- bash -lc 'cd /app && npm ci'
    railway sandbox checkpoint create app-ready
    railway sandbox create --checkpoint app-ready
    railway sandbox exec -- bash -lc 'cd /app && claude -p "fix the failing test"'

**The product's own quick start runs the coding agent inside the sandbox**, and its page expects
agent sign-ins to be on a checkpointed disk. v1 quoted this and wrote "this design is that" without
noting the difference.

**What each pattern costs here.** These are arguments, not measurements.

| | Agent inside (remote environment) | Agent outside (tools) |
|---|---|---|
| The agent's file tools | are the sandbox's; no second copy of the code to confuse | are new tools; the host's own tools still point at local files |
| Per-call latency | none over the network | one round trip per tool call (section 8.5) |
| Model credentials | in a VM that holds a fork of production's data and runs the app's code; a fork or checkpoint copies the disk | stay on the user's machine |
| Thread, approvals, inline views | depends on the host supporting a remote environment `[unverified]` | in the host, as today |
| Trying n ways | each fork needs its own agent session; coordination across forks needs something outside `[unverified]` | one agent outside names the fork per call |
| Sandbox idles out | the session inside dies with it | the thread outlives it |

Directive 7c: quite possibly both must be supported; the workspace is the same underneath both and
neither owns it; what is built for each is decided from evidence. This design is written that way
(section 2). Other Railway products are out of scope.

**What the surveyed systems have, and what this design does about each.**

| Capability | Elsewhere `[reviewer]` | Here |
|---|---|---|
| File API beside exec | most | Used for binary transfer of git bundles only (section 4). |
| Sessions that outlive the client | Railway durable exec sessions (`sdk/src/sandbox/exec.ts` `[code]`); others | Used for commands that must not run twice (section 6.5). |
| Port previews | most | Exist (public domains); unchanged. |
| Memory snapshots | E2B, Daytona, Modal | Not available. A fork restarts everything (section 7). |
| Snapshot on idle or exit | Modal, Fly Sprites, E2B pause | Missing in Railway. Added to Backboard as capture on teardown (section 11.1). |
| Credential brokering | Vercel (scoped token) | Not needed for git: no git credential enters a sandbox (rule 8). |

**The platform today.** Measured from an outside client on raildev, medians, n=20, one warm
sandbox `[measured-A]`:

| Path | Works on raildev | Latency |
|---|---|---|
| Token mint (`POST /api/v1/shell-sessions`), valid 300 s | yes | 558 ms |
| `/ws/exec`, new socket per command | yes | 1,076 ms (socket open alone ~490 ms) |
| `/ws/exec`, several commands on one socket | no: refused by the guest | n/a |
| `/http/exec` | failed, cause not captured | n/a |
| `/ws/files` on one open socket | yes | stat 314 ms; read 1 KB 640; write 1 KB 946; list 785; read 1 MB 904; write 1 MB 1,975 |
| `sandboxExec` mutation via Backboard (deprecated) | yes | 1,891 ms |
| `railway sandbox exec` CLI (what rlocal uses today) | yes | ~2,300 ms |
| A gateway-to-VM request of any size | | ~310 ms |
| One message round trip on a held-open exec stream | **unmeasured** | decides section 8.5 |
| Anything through SSH or port forwarding | **unmeasured** | section 9 |

Read in the code `[code]`:

- Socket reuse is refused when the guest does not release streams (`exec_reuse.go`,
  `errExecNoStreamRelease`).
- Stdin on an exec stream is flow controlled at 8 credits of 16 KiB; the proxy pings every 10 s
  (`exec_streams.go`).
- A token's expiry is checked when a reused socket takes its next exec (`exec_reuse.go`,
  `nextInit`). Whether a running exec is cut at expiry is `[unverified]`.
- New WebSocket connections are limited per principal with a burst of 50
  (`packages/tcp-proxy/config/defaults.go`); 120 a minute is `[reviewer]`.
- The idle timer is reset by `sandboxHeartbeat` (`controllers/sandboxes/heartbeat.ts`). When it
  fires, the reaper defers if the guest reports a session running now or one that ended within the
  idle window (`temporal/workflows/sandbox-lifecycle/activities.ts`).
- Idle reap and every destroy signalled to the lifecycle workflow, and environment deletion, all
  call one function, `teardownSandbox` (`controllers/sandboxes/destroy.ts`,
  `sandbox-lifecycle/activities.ts`).
- A checkpoint is a row scoped to an environment and is deleted with it (`prisma/schema.prisma`,
  `SandboxCheckpoint`, cascade). A disk-only checkpoint (`includeVolumes: false`) and a
  `sandboxExecBatch` mutation exist as uncommitted changes in the monorepo.
- The `Sandbox` row has `name` but the GraphQL type does not expose it; lineage is
  `sourceSandboxId` (`graphql/v2/schema/sandbox.ts`).
- The public SDK (`railway` on npm) is already a dependency of this repository (`package.json`,
  `^3.20.3`). It offers `Sandbox.connect`, `exec` with open stdin, `ephemeral` execs, durable
  sessions by `sessionName`, `files`, and `heartbeat` (`sdk/src/sandbox/`).

## 2. The shape: one core, two doors

```
            door A: remote environment            door B: workspace tools over the wire
            (agent's loop inside the VM;          (agent's loop outside; six tools;
             its own file tools write files)       one request per tool call)
                         \                                   /
                          v                                 v
        +---------------------------------------------------------------+
        | CORE, in the sandbox, run by the daemon                        |
        | the repository - watcher, generation, rebuild - isolation guard|
        | work-in-progress snapshot and export - seal, fork, ready       |
        | identity (manifest) - the secret filter - the state feed       |
        +---------------------------------------------------------------+
```

The local target (S8) is the same core running on the user's machine, where the user's directory is
the workspace.

**Rules of the core.** They hold for edits from either door, from both at once, and from a terminal.

1. **The workspace is a git repository** with history, on a branch named for the sandbox's label.
   Nothing else is a workspace.
2. **The core learns of every change the same way: its watcher sees the file change.** A door does
   not have to tell it. Each change moves a counter, the **generation**, owned by the daemon.
   Builds follow the latest generation. Any core operation that reads the running code (run through
   the daemon, check, logs, status) does not start until the generation current at that moment has
   been applied, and says which generation its result reflects (section 6.2).
3. **A fork is a copy of disk and data, restarted.** It is made from a sealed source (workload
   containers stopped and removed), and it is not usable until it reports ready on its own branch
   behind its own guard (section 7).
4. **Work leaves a sandbox as git refs, continuously.** On every generation change the daemon
   snapshots uncommitted work to a work-in-progress commit, and an attached client exports new
   objects to the export target chosen at create (section 4). Destroy checks that export is
   complete; it is never the first export.
5. **Nothing is stranded**, by two mechanisms with different owners: the client's eager export, and
   Backboard's capture of the disk before any destroy it performs, kept 7 days. The exact bound is
   section 10, "What can be lost".
6. **One secret filter governs every way code moves**: seed, import, work-in-progress snapshot,
   export. It is `secretFile` and the ignore rules of `src/sync.ts` `[code]`, the filter the old
   upload applied (`src/sandbox.ts`, `manifestOf` `[code]`). An untracked secret file never becomes
   a git object.
7. **After creation, nothing outside overwrites the working tree.** Bringing commits in (import)
   only adds refs. Changing the tree is an edit through a door, or a git command run in the sandbox.
8. **No git credential enters a sandbox.** Code enters as a git bundle made on the user's machine
   and leaves as a bundle. Pushing to a hosting remote is done on the user's machine.
9. **The platform's sandbox id is the identity.** Lineage is Backboard's `sourceSandboxId`. A label
   lives in a manifest on the sandbox's disk. No fact about a sandbox is owned by a checkout
   (section 5).
10. **No production secret is on a disk that is captured** (section 7.4).
11. **The isolation guard is verified before any workload container starts**, on every boot.

**Rules of the doors.**

12. **A door owns nothing.** Closing a door, or never opening one, leaves the workspace complete.
13. **Nothing blocks, intercepts or restricts the host's own tools or the user's own files.** Owner's
    decision, 2026-12-05. Where an agent could work in the wrong place, the design makes the right
    place the natural one and reports honestly what happened (section 8.4).
14. **Which doors are built is decided by evidence** (directive 7c): door B by the gate of section
    8.5; door A by the spike's answers to the questions of section 9. The core is built first and
    is needed by both.

## 3. Core: where code comes from

**Seed (once, at create).** The client makes a git bundle on the user's machine and sends it in:

1. Source repository: the user's checkout when the work starts from one. Otherwise the client
   clones the project's repository into a bare repository under the rlocal home
   (`~/.rlocal/repos/<sandbox-id>.git`) using the user's own git credentials, on the user's machine.
2. `git bundle create` of the history reachable from the commit to start from (one branch, not all
   refs), written to the sandbox through the Files API as a binary file. In the sandbox:
   `git bundle verify`, fetch into `refs/remotes/host/*`, then the one checkout that creates the
   work branch.
3. Uncommitted changes in a checkout are sent as one separate commit, built with a temporary index
   so the user's index, HEAD and working tree are not touched, passed through the secret filter,
   and labelled `rlocal: uncommitted at seed`. The work branch starts from it. Export and ship
   report it apart from real commits, by that label.
4. The result names every file the filter left out.

**Import (any time after).** A thin bundle of what the sandbox lacks (the daemon reports its tips;
the bundle is made against them), sent the same way, fetched into `refs/remotes/host/*`. Import
never touches the working tree. To use what was imported, an ordinary `git merge` or `git rebase`
is run in the workspace. There is no re-seed.

**History, submodules, LFS.** Stated, not silent:

| Case | Rule |
|---|---|
| History depth | Full history of the seeded branch. The cold-start cost is unmeasured; it is measured for a small and a large repository in build step 1. Decision rule: if the large repository's seed exceeds the budget set from that measurement, the remedy is a template (which already holds the history, so the seed is thin), not a shallow seed. |
| Shallow checkout | Refused at create: "this checkout is shallow; run `git fetch --unshallow`". |
| Submodules | Refused at create, naming each submodule path. Support (one bundle per submodule) is a tracked build item. |
| Git LFS | Refused at create, naming the patterns in `.gitattributes`. A bundle carries pointers only; fetching objects in the sandbox would need a credential. Tracked build item. |
| Not a git repository | The client makes a repository in the rlocal home from the directory's files (filtered), one root commit; it is the source and the export target. |

A refusal happens at create, with the reason, never later as a build failure. This is a regression
for projects with submodules or LFS, which the old upload served by sending files; it is stated
here so it is chosen, not discovered.

## 4. Core: where work goes

**The export target is chosen at create and recorded in the sandbox's manifest**: the user's
repository when the work started from a checkout; otherwise the bare repository under the rlocal
home keyed by sandbox id. A second machine that attaches exports to its own target, chosen by the
same rule on that machine. The first machine has what it last exported; it does not see the second
machine's exports unless they are pushed to a hosting remote.

**Snapshot (daemon, on every generation change, coalesced).** Build the work-in-progress commit:
temporary index, `git add -A` under `.gitignore`, paths matching the secret filter removed,
`git commit-tree` with parent HEAD, stored at `refs/rlocal/wip/<branch>`. HEAD, the index and the
working tree are not moved; no hook runs. Ignored files are not captured. This happens whether or
not a client is attached, so the disk always holds a recent snapshot.

**Export (attached client, when the daemon reports a new snapshot or commit; coalesced: latest
wins).**

1. Daemon: refuse to export any branch whose new commits add a path the secret filter matches; the
   result names the path and the commit. (`git add -f .env` followed by a commit is caught here.)
   Everything else is still exported.
2. Daemon: `git bundle create` to a file, thin against the tips the client says its target has.
3. Client: read the file through the Files API, `git bundle verify` in the target, then
   `git fetch --atomic` into the target.
4. The refs in the target are the record of what has been exported. There is no separate mark.

**Who is the attached client.** The export loop (connect, heartbeat, export on notification) is one
piece of client code. Through door B it runs inside the MCP server's process. Through door A there
is no MCP server on the user's machine, so the same loop runs as `rlocal attach <sandbox>` on the
user's machine for as long as the remote session lasts. With no client attached there is no export;
the snapshot on disk and the capture on teardown are then the only protection, and `status` says so.

**Refs in the target.** A git remote named `rlocal-<first 8 of sandbox id>` is added (its URL is a
note, `rlocal:<sandbox id>`; plain `git fetch` of it fails with that note). Work appears as ordinary
remote-tracking branches, shown by `git branch -r`:

- `refs/remotes/rlocal-<id8>/<branch>`: commits. Never force-updated. If the sandbox's branch was
  rewritten, the old tip is kept as `<branch>.<n>` and the result says so.
- `refs/remotes/rlocal-<id8>/wip/<branch>`: the work-in-progress commit. Replaced each time.

Keying by id means a label reused later cannot collide. The remote and its refs are removed only by
the user (`git remote remove`) or by a destroy with `discard` naming the sandbox.

**Pushing** to a hosting remote is the user's act on the user's machine. A push never includes a
seed-snapshot or work-in-progress commit unless the user names it.

## 5. Core: identity, and what is on the user's machine

| Fact | Owner | Where |
|---|---|---|
| A sandbox exists; its state, domains | Platform, read through Backboard | unchanged |
| A sandbox's id, environment, lineage (`sourceSandboxId`) | Backboard | `Sandbox` row |
| Label, project, slice, export-target kind, seeded-from commit, HEAD at last seal | The sandbox | `/work/.rlocal/manifest.json`, written by the daemon only |
| Branch, commit, uncommitted changes | The workspace's git | in the sandbox |
| Generation, applied generation, lock state, once-claims | The daemon | `/work/.rlocal/state.json`, `/work/.rlocal/once/` |
| What has been exported | The export target's refs | the user's repository or the rlocal home |

A label is fixed at create and unique among the environment's live sandboxes: the client lists them
(`sandboxes` query), asks each daemon for its manifest, and refuses a duplicate. A label that
matches more than one sandbox is an error listing the ids. Every operation takes a sandbox by id or
label. Listing costs one request per live sandbox; that cost is unmeasured.

What remains on the user's machine, and why:

1. **The export target's remote and refs** (in the user's repository, or
   `~/.rlocal/repos/<sandbox-id>.git`). The user's copy of the work.
2. **`.railway/local/link.json`**: which environment this directory means. A fact about the
   directory, not about a sandbox.
3. **In the attached client's memory only**: the open connection, the token, the last generation
   and content hashes seen, the baseline for the local-change note (section 8.4). Rebuilt after a
   restart.
4. **MCP job logs** under `.railway/local/mcp/`, as today.

Deleted: `.railway/local/sandbox*.json`, `sandbox.raildev.sync.json`, `templates.raildev.json`, the
follower's status files, the MCP server's `target-<instance>.json`. The raildev ledger
(`~/.raildev/validation/`) stays; it records a throwaway project, not a workspace.

## 6. Core: the daemon

### 6.1 How anything talks to it

The daemon listens on a Unix socket in the machine the workspace is on. Requests and replies are one
JSON object per line, each with an id. Three callers use the same socket and the same requests:

- inside a sandbox: the `rlocal` CLI and anything else running there (door A, a terminal);
- from outside a sandbox: the **connector** (section 8.1), which relays a client's stream to the
  socket (door B, and the export loop of either door);
- on the local target: the MCP server and the CLI, directly.

The daemon holds all state. Nothing that connects to it holds any.

### 6.2 Generation and the flush barrier

- The daemon owns `generation`, a counter that only increases, persisted on every change so a
  restart cannot move it backwards.
- The watcher (on the workspace; ignoring `.git`, dependencies, build output and what `.gitignore`
  excludes, the rules of `src/sync.ts`) raises the generation for every change, whoever made it. A
  burst of events is one generation. A change made by the daemon's own `apply` (section 8.3) is one
  generation, returned in its reply.
- Builds coalesce: the builder always builds the latest generation. A build in flight for an older
  generation is cancelled when that is safe (an image build, a container replace not yet started)
  and left to finish when it is not (a pre-deploy command, a container mid-start); the newer build
  runs after it.
- `applied` is the newest generation whose build finished and whose containers are running. A
  failed build records the failure against its generation.
- **Flush barrier.** A core operation that reads running code does not start until: (1) the watcher
  has flushed: the daemon writes a sentinel file in the workspace and waits to see its own event,
  so every earlier event has been counted; (2) `applied` is at least the generation current after
  the flush. A caller may also pass `needs`, a generation it produced; the barrier waits for at
  least that. If the generation failed to build, the operation returns the build failure, not a
  result from older code.
- After a command run through the daemon exits, the daemon flushes again; if the command changed
  files, the reply gives the new generation.
- `rlocal wait` is the barrier alone, for a caller that then does something the daemon cannot see.

What the barrier does not cover: a command an agent inside the sandbox runs with its own shell does
not pass through the daemon. It sees the files as they are, which is current; a service it then
calls may still be running the previous build. Such a caller uses `rlocal wait` or runs through
`rlocal run`. Section 9 states how door A is told this `[unverified]`.

### 6.3 The workspace lock

One lock per workspace, held by the daemon, persisted. It orders the daemon's own operations and
every request made to it.

| State | Meaning | Requests to the daemon |
|---|---|---|
| `preparing` | a freshly booted disk is running the ready procedure (7.2) | all refused: "not ready", with the step |
| `open` | normal | all served |
| `sealing` → `sealed` | requests in flight have drained; no git process is running; workload containers are stopped and removed; filesystem synced | reads served; `apply` and run wait, bounded, then report "sealed for fork/save" |
| `closing` | set by destroy; never left | `apply` and run refused: "this sandbox is being destroyed"; reads served |

**What the lock cannot do.** It cannot stop a process in the VM from writing a file directly. That
is how door A and a terminal write. The core does not try to prevent it (rule 13); it detects it:
the watcher keeps counting during `sealed` and `closing`, and if the generation moved in that
window the operation's result lists the files that changed while it was being taken. Section 9 and
section 10 state what that means for a fork and for a destroy.

### 6.4 Seal

One quiesce, used by every capture. Sealing a workspace:

1. take the lock (`sealing`); wait for requests in flight and the current build, or cancel the
   build where safe;
2. confirm no git process is running in the workspace;
3. build the work-in-progress commit (section 4);
4. stop the workload containers in reverse start order with their normal stop signal, and remove
   them, so databases shut down cleanly;
5. record HEAD, the branch and the generation in the manifest; `sync`;
6. state `sealed`.

If a container does not stop within its timeout the seal fails, the lock returns to `open`, and the
fork or save is refused with the container's name. There is no forced capture. Unsealing starts the
services again and returns to `open`. The time a seal and unseal take is unmeasured.

### 6.5 Commands that must not run twice

A command whose second run would do harm (a migration) is run with `once=<name>`. It runs in one of
the platform's durable, named exec sessions (`sdk/src/sandbox/exec.ts`, `sessionName` `[code]`).

- The command is wrapped: the wrapper passes the flush barrier, then creates
  `/work/.rlocal/once/<name>` with an exclusive create. That file is the claim. If it already
  exists the wrapper does not run the command.
- A retry with the same name, from any client, first reads the claim. Claimed and still running:
  reattach to the session by name and stream its output. Claimed and finished: return the recorded
  exit code and the generation it ran on. Not claimed: run.
- The claim is on the workspace's disk, so a fork inherits it (true: that disk's data has had the
  command run). A sandbox restored onto fresh data has its claims cleared by the ready procedure,
  because the fresh data has not.
- The reaper defers on a running session `[code]`, so a migration is not reaped mid-run when the
  client is gone. That a durable exec is reported to the reaper as running is `[unverified]`; the
  test for W9 covers it.

### 6.6 Keeping the sandbox alive

While a client is attached (the export loop of section 4) it calls `sandboxHeartbeat` once a minute
and continues until every export it owes is complete. When the client goes away the heartbeats
stop and the idle timer runs as the platform intends.

## 7. Core: fork, save, resume

### 7.1 Fork procedure

Source: `open → sealing → sealed → (platform forks) → open`. Fork: `booting → preparing → open`.

1. Seal the source (6.4).
2. Platform fork, once per requested fork: `sandboxCreate(sourceSandboxId)`. Backboard checkpoints
   the disk and forks each volume, one after another `[code]`.
3. Unseal the source.
4. In each fork the daemon runs the ready procedure (7.2) before anything else.

**What the different instants mean for data.** The disk checkpoint and each volume fork are taken
at different moments and are not one atomic point in time (`controllers/sandboxes/CLAUDE.md`
`[code]`). The source is sealed across all of them: its workload containers do not exist, so nothing
writes to any volume between the first capture and the last. The instants differ; the volumes'
contents do not. Databases were shut down cleanly, so a fork's database starts without recovery.
The consistency the platform records for each volume fork (`SandboxVolume.consistency` `[code]`) is
shown in the fork's result. For the disk, the daemon's own writes are quiet under the seal; direct
writes by other processes are detected, not prevented (6.3).

One case differs by nature: the first sandbox's volumes are forks of production's volumes, and
production cannot be sealed. Those forks are filesystem-consistent where the platform could freeze
the volume and crash-consistent otherwise `[code]`. A database on such a fork recovers on first
start as after a power loss. `rlocal check` gets a row that proves the database accepted
connections after recovery, and the DATA line states which consistency the fork got.

### 7.2 The ready procedure

The daemon runs it whenever the sandbox id it is told differs from the id in the manifest on its
disk. That difference is what tells a copy from an original, so no client state is needed, and a
procedure interrupted part-way is finished by the next caller. How the daemon is told its id: by
the client on connect; whether the VM can also learn its own id without a client is
`[unverified]`, and until it can, a copy with no client attached stays `preparing` and runs nothing.

1. Confirm no workload container exists; remove any that does without starting it.
2. Install the isolation guard and verify it (rules listed; a probe to the private range is
   rejected).
3. Remove stale git lock files. Safe here and only here: the machine has just booted and no git
   process exists.
4. Verify the repository: `git status` succeeds and HEAD equals the HEAD recorded at seal.
5. For a fork: create the fork's own branch at HEAD and switch to it (uncommitted changes are
   kept). For a restore (7.3): keep the branch.
6. Write the manifest: this sandbox's id and label.
7. For a restore onto fresh data: clear the once-claims.
8. Receive the environment's variables into memory-backed storage (7.4).
9. Start services; state `open`.

A sandbox that has not reached `open` is listed as "preparing" and the daemon serves nothing on it.

### 7.3 Save and resume

**Save**: seal, `sandboxCheckpointCreate` with `includeVolumes: false`, unseal. The checkpoint's
key is `<label>.<id8>`. It holds the workspace (commits, uncommitted work, the work-in-progress
commit), the build cache and the manifest. It holds no data and no production secret. Saving with
data (`includeVolumes: true`) remains, as today.

**Resume** is defined for three cases. They are tried in this order and the result says which
applied.

| Case | What the user gets | Across machines |
|---|---|---|
| 1. The sandbox is still running | The same workspace, data and running services. Attach by id or label. | Any machine with access to the environment. Each exports to its own target. |
| 2. The sandbox is gone; a saved checkpoint or a teardown capture exists | A new sandbox from that disk: the commits, uncommitted work and build cache of that moment, on the same branch. **Data is a fresh fork of the environment's volumes as they are now**, unless the checkpoint was saved with data. Once-claims are cleared with fresh data, so a migration is run again. The ready procedure runs first. | Any machine with access to the environment: the checkpoint is in the environment. Found without a boot: a save's key and a teardown capture's key (11.1) both carry the label. |
| 3. Neither exists; exported refs do | A new sandbox seeded from the export target: the branch is imported and checked out, the work-in-progress commit's tree is restored as uncommitted changes, everything is rebuilt. Data is a fresh fork. Ignored files and files the secret filter left out are not restored. | Only a machine that holds the refs: the one that exported them, or any machine after the user pushed the branch and fetched it there. |

If none exists, resume says so and names what it looked for.

### 7.4 Production secrets and the guard

Two findings from `docs/ARCHITECTURE.md` are owned here.

**No workload container before the guard (the gap in I4).** Today services are created with
`restart: on-failure` (`src/compose.ts` `[code]`), and the architecture document records that after
a fork or template boots, containers restored from the disk can run before `rlocal up` reinstalls
the guard. Under this design every capture is of a sealed machine: no workload container exists on
the captured disk. The ready procedure checks that, verifies the guard, and only then starts
anything. Whether Docker on this image restarts a restored container at boot was not run by the
writer; W12's test measures it either way.

**Decrypted variables on disk (R7).** Today the environment snapshot, with production's decrypted
variables, is written to the sandbox's disk (`src/sandbox.ts` `[code]`) and a template captures
that disk. Under this design:

- The snapshot, the rendered Compose environment and rlocal's generated secrets are written only to
  a memory-backed filesystem the daemon mounts at `/run/rlocal`.
- Docker keeps each container's environment in that container's configuration on disk (general
  Docker behaviour; not checked on this image). Sealing removes the containers before any capture.
- After a boot from a captured disk the variables are absent. The client reads the environment
  again with queries, as it does today at create, and hands the snapshot to the daemon (ready
  procedure, step 8).

Two things here are `[unverified]`: that the daemon can mount a memory-backed filesystem in the
sandbox image, and that a platform disk checkpoint excludes it. Decision rule: W11's test searches a
booted capture for a marker variable. If it finds the marker, build step 4 stops and the finding
goes to the owner; no template or capture feature ships on an unproven claim.

## 8. Door B: workspace tools over the wire (agent outside)

### 8.1 Transport

One channel per sandbox. The client opens one exec stream to the sandbox, with stdin held open,
running the **connector** (`rlocal connect`): a process that copies lines between its stdin/stdout
and the daemon's socket, starting the daemon if needed. The stream stays open for the client's
session. Requests are multiplexed by id, so several are in flight at once. Binary content is base64
inside the JSON.

- The client uses the public SDK's sandbox client: `Sandbox.connect`, `exec` with `stdin: true`
  and `ephemeral: true`, `files`, `heartbeat`. It replaces every spawn of `railway sandbox exec`.
  That the SDK's public surface can hold one stdin-open exec against raildev with a `raildev token`
  is `[unverified]`; build step 2 establishes it. Decision rule: if it cannot, the SDK is changed;
  rlocal does not grow a second client.
- The connector is an ephemeral exec. It exits when its stdin closes, so a client that goes away
  leaves no running session behind.
- A reconnect is a new connector to the same daemon. A request may be sent again with the same id;
  the daemon keeps the last 1,024 replies by `(client, id)` and returns the stored reply instead of
  acting twice.
- The Files API is used for bundle files only.
- Backboard holds no session state and gets no session API. The uncommitted `sandboxExecBatch` has
  no caller under this design and is to be removed.

### 8.2 The tools

Six tools, the same for every target. For the local target they reach the daemon's socket directly.
Each tool call is one request and one reply: one round trip. The shapes are chosen so that a turn
needs the fewest round trips whatever a round trip costs.

| Tool | Request | Reply |
|---|---|---|
| `read` | several paths, each with optional line ranges | per file: content and content hash, or why not (missing, binary, over 256 KiB per file per call, outside the workspace) |
| `write`, `edit` | one `apply`: a list of operations across files (create, overwrite, exact-string replace, delete, rename), each with the content hash the caller last saw; all or none | the generation produced; per file the new hash; on refusal, which operation failed and the file's current hash |
| `search` | pattern, globs, context lines | matches with context, so no read has to follow |
| `list` | directory or glob | entries with type and size |
| `run` | command; where (`workspace` or a service's container); optional `apply` to perform first; optional `check`; optional `once` name | exit code, output, the generation it ran on, the new generation if it changed files, the check result if asked |

`status`, `check` and `logs` are core operations (section 6.2) reached the same way. Every reply
carries `generation` and `applied`, and every tool result's first line names where it acted:
sandbox id and label (or "local"), branch, generation.

A `run` without `once` that outlives the tool call's time limit is reported as still running, with
a name, and read later by that name.

### 8.3 Edits are compare-and-replace

The daemon performs an `apply` itself, in one step: for each operation, read the file, compare its
content hash with the hash the caller last saw, stop if they differ; then write every result to a
temporary file, flush it, rename it into place. A reader never sees half a file. If any operation
fails nothing is changed. A stale edit is refused with the current hash; it is never merged. The MCP
server supplies the hash from its last read or edit of that path. For a file this client has never
read, an exact-string replace must match exactly once, and that match is the comparison.

Two door-B agents on one sandbox are supported: reads and runs freely; an edit succeeds unless the
content moved, in which case the caller reads again.

### 8.4 Local files: natural design and honest detection, no blocking

The host's own Read, Edit and Bash remain enabled and point at the user's local files. Rule 13
forbids blocking them. What the design does instead:

1. **One instruction.** The same six tools serve every target, so the server's instructions and the
   skill say one thing: work through these tools. There is no "except when local".
2. **The tools are the better choice for the job**: one round trip, several files per call, and
   results that carry build and check state.
3. **Every result names where it acted** (sandbox, branch, generation), so the agent is told on
   every call where the code is.
4. **Detection.** When a session attaches to a sandbox from a checkout, the MCP server records a
   baseline of the checkout (`git status` output, HEAD, hashes of files already modified). No
   process watches the tree. On each `status` it compares. If a project file changed locally since
   the baseline, the result says, as information: which files; that they are not in the sandbox's
   workspace; and that they can be brought in (an import of a snapshot commit, section 3, then a
   merge in the sandbox). Nothing is refused and nothing is changed.
5. **Measurement.** Every storyboard run records a **local-touch count**: project files modified
   locally during a sandbox session (the harness compares the tree before and after) and the host's
   native file-tool calls on project paths (from the transcript). The target is zero; it is a row
   per story on the scoreboard. Today's count is unmeasured. If real threads drift to local files,
   the fix is in tool design and wording, and the count shows whether it worked.

On the local target the tools and the host's own tools act on the same files, so there is nothing
to detect.

### 8.5 The speed gate

**Cost model.** Transport time of a tool call = round trips × T, where T is the platform's time for
one message round trip on a held-open exec stream. The design controls the first factor: one. T is
the platform's.

**What is proven where.** The first factor is proven on raildev by counting frames per tool call.
T is measured on raildev and reported as raildev's floor with its evidence. Production is never
touched, so nothing is claimed about production's T. Whether raildev can select an existing newer
sandbox image whose vm-init releases streams is being looked into as a choice of image; this design
does not depend on it, because one held stream needs no stream release.

**The measurement** (build step 1; nothing of door B is built before it). One warm raildev sandbox,
n ≥ 200 per row: a connector held open; round trip of a 100-byte request and reply; of a 64 KiB
reply; of a 256 KiB reply; of a 256 KiB request; 20 requests in flight at once; the stream held
past 300 s (token expiry) and past 30 minutes; a dropped connection and the time until requests are
served again; two connectors on one sandbox. Also the Files API time for a 100 KiB and a 10 MiB
bundle.

**Budget per tool** (transport only; `run` and `check` add the real command and the real build).
The added milliseconds are budgets, not measurements.

| Tool | Round trips | Budget, client-side p50 |
|---|---|---|
| read, search, list | 1 | T + 20 ms |
| write, edit (`apply`) | 1 | T + 30 ms |
| run, check, logs | 1 | T + barrier wait + the command |
| export | 0 on the reply path | completes within 5 s of the change for a typical change |
| local target | 0 | under 20 ms |

**Decision rule.**

- **T ≤ 50 ms p50 and ≤ 150 ms p95: go.** The stream is the single channel.
- **T about 310 ms (what any gateway-to-VM request costs today): go, unchanged.** The tools already
  do their whole job in one round trip, so only the constant differs. The target is stated as "one
  round trip per tool call, T each, measured". Against a turn: a model call takes seconds; a turn
  of one edit and one verified run spends 2T on transport, about 0.6 s. Ten verified edits in a row
  (directive 5b) would spend about 6 s on transport in total; today's path spends about 2.3 s per
  exec `[measured-A]`. The 310 ms is then reported as the platform's floor on raildev.
- **The stream cannot be held** (refused, or cut before 30 minutes with requests lost): **door B is
  not built past the local target.** The transport left would be a new socket per tool call
  (1.08 s `[measured-A]`, under a per-principal rate limit), which does not carry ten verified
  edits in a row. The numbers go to the owner. The design carries no second transport.
- In every case a tool call that needs more than one round trip is a defect in the tool's shape.

Story numbers (time per turn and whole story, S1 to S9, three runs each) are measured after build
steps 6 and 8 and put on the scoreboard with their floors.

## 9. Door A: remote environment (agent inside)

**Everything in this section about how a host behaves is `[unverified]`.** A spike is in progress
(`docs/design/t3-remote-spike.md`; the file did not exist when v2 was written). Nothing here was
run. This section states what the core provides whoever comes through this door, what is not known,
and the rule for each decision that waits on the spike.

**What the door is.** The host starts its own server inside the sandbox (for T3 Code, its SSH
remote environment) and the provider's agent session runs there. The agent's native file tools
write files in the workspace directly.

**What the core does for it without knowing it exists.**

| Core function | Through door A |
|---|---|
| Watcher, generation, rebuild | Native writes are ordinary file changes. The watcher counts them and builds follow. Nothing in the door has to cooperate. |
| Barrier | `rlocal run`, `rlocal check`, `rlocal logs`, `rlocal wait` in the sandbox reach the daemon's socket. The same MCP server can run in the sandbox against that socket, exactly as it does for the local target, if the host runs MCP servers in a remote environment `[unverified]`. A command the agent runs with its own shell is outside the barrier (6.2). |
| Snapshot | Taken by the daemon on every generation change, as for any change. |
| Export | Needs a client on the user's machine: `rlocal attach` (section 4). |
| Secret filter, identity, feed, guard | Unchanged. |
| Compare-and-replace | Not used: native tools write directly. Their own staleness checks are the host's. |

**What the core must add for this door, and what is not known.**

| Topic | Known | Not known; decision rule |
|---|---|---|
| Reachability | The product lists SSH and port forwarding from the CLI (`sandboxes[.]md.ts` `[code]`). | Whether the host's remote environment can connect through them, and at what latency: unmeasured. Rule: door A is built only on a transport the spike has run end to end. |
| Provider credentials | They would be in a VM that holds a fork of production's data and runs the app's code. A fork and every checkpoint copy the disk. The product page expects sign-ins on a checkpointed disk `[code]`. | Where each host and provider writes its credentials, and whether that location can be moved. Rule: if they can be placed on the memory-backed filesystem of 7.4, they are, and no fork, template or capture holds them (each fork is signed in again). If they cannot, offering door A on a sandbox that mounts forked production volumes is a trade of isolation against capability and is the owner's decision (directive 9); it is not taken by this design. W11's test is extended to search for a provider credential marker. |
| Fork while a host server runs | A fork copies the disk and boots fresh `[code]`: the host's server and the agent session are not running in the fork. The seal cannot stop the agent's direct writes (6.3); a file being written at the instant of the disk checkpoint can be torn in the fork. The source's watcher lists files that changed during the capture, and the fork's result carries that list. | Whether a host can start a session in each fork, and how n sessions are coordinated for S2 and S9. Rule: until the spike shows it, n-way work is offered through door B only, and a fork taken from a door-A sandbox is reported as "code as of the seal; files changed during capture: …". |
| Idle destroy while a session is attached | The reaper defers on a session the guest reports as running `[code]`. `rlocal attach` heartbeats while it runs. | Whether an SSH or forwarded session counts as a running session for the reaper. Rule: the design does not depend on it; `rlocal attach` is required for a door-A session, and it is what keeps the sandbox alive and exports the work. If the host can run without it, `status` in the sandbox says no client is attached and that capture on teardown is the only protection. |
| Thread and approvals | | Whether the host's thread, approvals and inline views work against a remote environment. Rule: decided by the spike; this design claims nothing. |
| Destroy while the agent writes | `closing` refuses requests to the daemon, not direct writes. | Nothing further. Stated in "What can be lost" (section 10). |

**Both doors at once.** One sandbox may have a door-A session and door-B callers together. Every
change from either is a generation. A door-B edit of a file that door A changed since the caller
read it carries a stale hash and is refused, so door B never overwrites door A unknowingly. The
reverse is the host's native behaviour and is not controlled here. The barrier, snapshot, export,
seal and ready procedure do not distinguish the doors.

## 10. The jobs

The table describes each job on the core. Where the agent works is stated for door B (designed
here) and for the local target. For door A the agent works in the same workspace with its own
tools; how each job reads through door A is `[unverified]` and is not described.

| Job | What the user asks | Where the agent works | What each party waits for | How it ends |
|---|---|---|---|---|
| S1 iterate | change this, show me | the sandbox's workspace | Agent: one round trip per read or edit; `run` or `check` waits at the barrier for the real rebuild of what the edit touched. User: the preview updates when the build finishes. | commits and the work-in-progress commit already in the user's repository under `rlocal-<id8>/` |
| S2 verify a migration n ways | which of these is safe on real data | one fork per candidate; each fork's workspace may be edited; each runs its command with a `once` name | Seal and unseal of the base (one service restart); n platform forks, taken one at a time by the platform `[code]`; n ready procedures side by side; then each command's real run time | a verdict per fork; `keep=<label>`: the others are destroyed after a check that their exports are complete (already true with eager export, so the check is the cost); every fork's branch stays readable in the user's repository |
| S3 build | build this feature | the workspace, across services, through failures | as S1; a build failure is returned by the barrier with the failing stage and log lines; a long install is a named run read later | as S1 |
| S4 ship | merge it | nowhere new: the user pushes the exported branch from their machine and merges as usual | Verification records the verified commit, its tree, and its base commit. After the merge, `status` fetches the target branch and states one of: "merged tree equals the verified tree"; "squashed: a different commit with the same tree"; "not what was verified: the base moved from X to Y", with the offer to import the new base, merge in the sandbox and verify again. | production changed by the platform's own deploy; a plain statement of what was verified against what merged |
| S5 debug | why is this broken | the workspace and the service's logs, on forked data | as S1; `logs` and `run` pass the barrier | a fix on an exported branch |
| S6 review | let me look | the person: the live preview, and the panel's Changes, read from the sandbox's git through an authenticated path (11.5) | the panel's read | **Outcome:** a review is of a commit id. The panel is read-only and has no approve control. A comment is said to the agent in the host's thread and lands nowhere else. Approval is the person's own merge (S4). After the sandbox is gone the panel shows it as destroyed; what was reviewed remains as the exported commit, and as a pull request if the user pushed it. A reviewer who is not the author needs access to the environment (panel) or the pushed branch. |
| S7 resume | carry on from yesterday | the same workspace, by one of the three cases of 7.3 | case 1: a connect. Case 2: VM boot from the disk, fresh volume forks, the ready procedure. Case 3: VM boot, seed, full build. | continues S1 or S3 |
| S8 no Railway file, local | run this here | the local directory; the same six tools reach the daemon on the user's machine | file tools: no network; `run` and `check` wait at the same barrier for the local build | the files are already the user's; no export |
| S9 try it n ways | try these approaches | one fork per approach; the agent edits each fork's workspace with the same tools, naming the fork | as S2 | compare; keep one; each approach's branch is in the user's repository |

**S8 is the same model with a different backend.** The agent is told nothing different.

**What can be lost.** Stated exactly:

| Event | Lost |
|---|---|
| Client attached; destroy through rlocal | Nothing sent to the daemon: `closing` refuses new requests, the final export completes, then destroy. A direct write (door A, terminal) made after the final snapshot is not in the export; the result lists files that changed after it, and Backboard's capture, which runs on this destroy too, holds the disk. |
| No client attached; idle reap, or destroy from the dashboard, CLI, API or SDK | Nothing from the disk: Backboard captures it first and keeps it 7 days (case 2 of 7.3). In the user's repository: everything up to the last export that finished. |
| The capture fails, or the caller passed `discard` | Changes made after the last finished export. |
| Environment deleted | The capture too: checkpoints belong to the environment and are deleted with it `[code]`. What remains is what was exported. |
| Any case | Ignored files, and files the secret filter left out (named in every export result). |

Through door B with a live client, "the last export that finished" is the last completed tool call,
except for the seconds an export takes after it; that time is unmeasured and has a budget of 5 s.

## 11. What changes, by layer

### 11.1 Backboard (generic; no knowledge of rlocal)

Added:

1. **Disk-only checkpoint**: `includeVolumes: false` on `sandboxCheckpointCreate`. Written and
   uncommitted in the monorepo (`controllers/sandboxes/checkpoint.ts` `[code]`); to land with tests.
2. **Capture on teardown.** `sandboxCreate` takes `captureOnTeardown: { key, prepareCommand? }`,
   stored on the `Sandbox` row (it is the owner's instruction about the sandbox, not VM state). In
   `teardownSandbox`, when the row has it and the machine is running, before the machine is deleted:
   run `prepareCommand` in the sandbox, if given, with a 60 s limit; take a disk-only checkpoint
   under `key`, replacing an earlier one with that key; then tear down as today.
   If the prepare command fails or times out, no capture is taken; if the capture fails, none
   exists; in both cases teardown proceeds and the wide event says what happened. Teardown is never
   blocked by a capture. `sandboxDestroy` takes `discard: true` to skip it. A fork does not inherit
   the setting (like `idleTimeoutMinutes` `[code]`); it is passed again.
3. **Retention.** A teardown capture expires 7 days after capture (a new nullable `expiresAt` on
   `SandboxCheckpoint`). It does not count toward `maxCheckpointsPerEnvironment`; it has its own
   cap of 20 per environment, oldest replaced. A scheduled sweep deletes expired captures. Booting
   from one works like any checkpoint (`template.name` = the key). Renaming one clears the expiry
   and makes it an ordinary checkpoint, counted against the plan's limit.
4. Environment deletion takes no capture: it would be deleted with the environment.

rlocal passes `key: <label>.<random 8>` and `prepareCommand: rlocal seal`. Backboard knows the
meaning of neither. The time a capture adds to a destroy is unmeasured.

Not added: any session, batch or file API; names or labels in the sandbox API. Removed: the
uncommitted `sandboxExecBatch`.

### 11.2 rlocal client (`src/`, user's machine)

Added: the SDK-based connection (one held stream per sandbox; token refreshed off the reply path);
the export loop and `rlocal attach`; seed and import by bundle; the export-target rule; heartbeat
while attached; the three resume cases; labels resolved by listing.

Deleted: the follower for sandboxes (`src/watch.ts`); whole-tree upload, sync manifests and
`treeDifference` (`src/sandbox.ts`); `shipChanges` (`src/state-feed.ts`); the checkout's sandbox,
sync and template records; every spawn of `railway sandbox exec`; use of the deprecated
`sandboxExec` mutation. One client for both Railway targets (closes `docs/ARCHITECTURE.md` R1).

### 11.3 In-sandbox runtime: the core (`src/`, in the VM and on the local machine)

Added: the daemon (the apply server extended with the watcher, generation, flush barrier, lock,
work-in-progress commits, bundles, once-claims, manifest, and the `apply` service); the connector;
seal and unseal; the ready procedure; memory-backed storage for secrets; `rlocal wait`.

Changed: `rlocal up` no longer receives a tree; it builds from the workspace. The local follower
(`src/watch.ts`, local mode) is replaced by the daemon's watcher: one watcher.

Deleted: `changes.json` from the public feed (11.5); the environment snapshot and generated secrets
on disk.

### 11.4 MCP server (`mcp/`): door B

Added: the six workspace tools, each taking a sandbox (id or label, or a fork) or the local target.
`railway_run` gains `where`, `apply`, `check`, `once`. `railway_fork` reports each fork's branch
and ready state. `railway_sweep` takes a command per fork, or one command for forks already edited.
`railway_down` reports what is exported and where; `keep=` names the winner's branch;
`discard=<label>` is the only destroy without a complete export. `railway_status` carries the
local-change note and, after a merge, the verified-versus-merged statement.

Changed: instructions and skill say one thing: the workspace is where the tools act (named in every
result); work through the tools.

Deleted: `editInFlight` wording (the barrier replaces it); the second record of the slice; "edit in
your own checkout" in every instruction, result and skill file.

### 11.5 Panel, and the public feed

**Correctness fix, independent of everything else.** Today `/_rlocal/changes.json` is served from
the sandbox's public `canvas` domain without credentials (`docs/ARCHITECTURE.md`, section 2) and
carries a unified diff per changed file (`src/state-feed.ts`, `patch` `[code]`). Source diffs are
readable by anyone with the address. Under this design:

- `changes.json` is removed from the public feed. The public `state.json` keeps service names,
  states, check results and timings; no source, no diff, no variable value.
- Build and start failure text in the state document can quote source lines (the writer read that
  the fields exist, not what they contain in practice). It moves out of the public document with
  the diffs; the public document says only that a failure exists and at which stage.
- The panel reads branch, commit, base, diff and failure text through an authenticated path. It
  already mints a shell token for its terminal (`generateShellToken`, per
  `docs/ARCHITECTURE.md`); the proposal is one exec with that token that asks the daemon. That the
  panel can run an exec this way is `[unverified]`. Rule: if it cannot, the path is a Backboard
  query that proxies one exec under the environment's access; in neither case is a diff public.
- The MCP server reads the same facts over its stream.

The panel's Forks tab reads `sourceSandboxId` (closes `docs/ARCHITECTURE.md` F1). The panel stays
read-only.

### 11.6 Door A

Nothing is built for door A beyond the core and `rlocal attach` until the spike reports. What would
be added then is whatever section 9's rules select.

## 12. Failure handling

| Failure | What happens |
|---|---|
| Client crashes mid-export | The target is unchanged: `git fetch --atomic` updates all refs or none, and a bundle that fails `verify` is discarded. The next export is computed from the target's tips. The sandbox still holds everything. |
| Client is gone and the idle timer fires | Backboard runs `rlocal seal`, captures the disk, keeps it 7 days, destroys. Resume is case 2. The user's repository holds work up to the last finished export. |
| Backboard restarts | No session state is in Backboard. The open stream runs through tcp-proxy, not Backboard `[reviewer]`. Token mint and heartbeat are retried; a missed heartbeat matters only after the idle timeout. |
| tcp-proxy restarts, or the connection drops | The client reconnects with a new connector to the same daemon and resends unanswered requests with their ids; the daemon returns stored replies for any it already performed. Generation and lock are on disk. |
| The daemon crashes | The next caller starts it. Generation and lock state are read from disk. A build that was in flight is run again (`applied` is behind `generation`). An `apply` either renamed its files or did not; temporary files are removed at start. |
| Two callers edit one file through door B | The second `apply` carries a stale hash and is refused with the current hash. |
| Door A writes a file door B is about to edit | The door-B `apply` is refused as stale. |
| Two callers, one runs | The barrier waits for the generation current at its flush, which includes every caller's edits; the reply names it. |
| A fork is requested mid-write, mid-commit or mid-build | The seal waits for requests in flight, for git to finish and for the build, then stops the containers. If it cannot complete, it fails and no fork is made. Direct writes during the capture are listed in the result (6.3). |
| The client dies between the platform fork and ready | The fork stays `preparing`. The next client presents the fork's id; the daemon sees it differs from the manifest and runs the ready procedure. Until then the daemon serves nothing and no container runs. |
| Destroy races an edit | Destroy sets `closing` first. A request that arrived earlier is included in the final export; a later one is refused. Then destroy. |
| A destroy that does not pass through rlocal races an edit | The capture's prepare command seals the workspace; a request is on the captured disk or was refused. |
| The connection drops during a migration | The migration is a durable session with a `once` claim. It keeps running. A retry reattaches by name or returns the recorded result. It is never started twice. |
| The seed or an import is interrupted | The bundle file is incomplete and fails `verify`; nothing was fetched. A failed create destroys the sandbox with `discard`; an import is retried. |
| A secret file is in the workspace | It is left out of the work-in-progress commit and named. If it was committed, that branch's export is refused and the commit named. |

## 13. Invariants, each with the test that proves it

None of these tests exists yet. Tests marked "live" need raildev. The others run under `npm test`
against the daemon on the local machine, which is the same code. Each core invariant's test makes
its changes three ways: through `apply`, by writing the file directly (as door A and a terminal
do), and both at once.

| # | Invariant | Mechanism | Owner | Test that fails when it is broken |
|---|---|---|---|---|
| W1 | After creation, nothing outside overwrites the working tree. | Import adds refs only; no upload exists. | daemon | Import a bundle whose branch conflicts with uncommitted work: working tree and index are byte-identical before and after. Static: nothing writes workspace files from outside except `apply`. |
| W2 | No core operation's result reflects code older than the generation current when it was asked; every result states its generation. | Watcher, generation, flush barrier. | daemon | (a) run sent immediately after a change, with builds slowed: the reply's generation ≥ the change's. (b) Ten changes in a row: the last build is of the tenth and fewer than ten complete. (c) A run that writes a file: the reply reports a new generation and the next check reflects it. (d) Two callers: each run reply names a generation ≥ that caller's last change. (e) A failed build: run returns the failure, not old output. |
| W3 | Work up to the last finished export is in the export target; a destroy through rlocal completes export first. | Snapshot, export loop, `closing`. | client, daemon | Kill the client at each step of an export, 100 times: the target's refs are always a complete earlier or later state. Destroy with an `apply` sent just before and just after `closing`: the first is in the target, the second was refused. A direct write after the final snapshot: named in the result. |
| W4 | A destroy Backboard performs captures the disk first, unless discarded. | Capture on teardown. | Backboard | Unit: idle path, explicit destroy, `discard`, prepare failure, capture failure, expiry sweep, cap. Live: kill the client mid-session, let a short idle timer fire, boot from the capture, find the uncommitted file. |
| W5 | An untracked secret file is in no exported object. | The secret filter at seed, import, snapshot and export. | client, daemon | An untracked `.env` in the checkout at seed and another created in the sandbox: for every ref in the target, `git rev-list --objects` names neither and no blob has either file's hash. A force-added `.env` commit: that branch's export is refused and names it. |
| W6 | The daemon serves nothing on a copied disk, and nothing runs on it, before it is on its own branch behind a verified guard. | Ready procedure; `preparing`. | daemon | Boot a copied disk with the client withheld: no workload container runs; every request is refused. Kill the client after each step: the next connect completes the procedure. A copied stale `index.lock`: ready succeeds. Two forks: different branches. |
| W7 | A fork's data is consistent with the code its daemon had applied at the seal. | Seal across the disk checkpoint and every volume fork. | daemon | Live: write to the database and the workspace in a loop, fork, compare the fork's last database row with its last file written through `apply`; the fork's database starts without recovery. |
| W8 | A stale `apply` is refused, never merged; no reader sees half a file from `apply`. | Compare-and-replace; temporary file and rename. | daemon | Two clients, same file, same base hash: exactly one succeeds. A direct write between read and `apply`: refused. A reader looping during 1,000 applies never reads a partial file. Named cases: CRLF and `.gitattributes`, file modes, symlinks, a file over the cap, a path outside the workspace (`..`, absolute, through a symlink), a deleted file, a rename that changes only case. |
| W9 | A `once` command runs at most once per data. | Exclusive claim; durable named session. | daemon | Live: kill the client mid-migration, reconnect, retry: one run, one result; the sandbox was not reaped while it ran. Unit: two concurrent claims, one wins. Restore onto fresh data: the claim is gone. |
| W10 | No git credential is in a sandbox. | None is sent. | client | Static: the client passes no token or credential helper into any exec or file. Live: after seed and export, none in git config, in any process's environment, or in any file under `/work` and `/root`. |
| W11 | No production variable is on a captured disk. | Memory-backed storage; seal removes containers. | daemon | Live: save a template and take a teardown capture of a sandbox whose environment has a marker variable; boot each with no client; search the whole disk for the marker's value: absent. |
| W12 | No workload container starts before the guard is verified (closes the gap in I4). | Sealed captures hold no containers; ready procedure order. | daemon | Live: boot a fork and a template with the client withheld for 60 s: no workload container is running; then connect and confirm in the event log that the guard precedes the first container start. |
| W13 | No sandbox fact is owned by a checkout. | Section 5. | client | Static (`test/architecture.test.ts`): no module writes a sandbox id under `.railway/local`. Functional: create from one directory, then attach, edit, export and destroy from an empty directory by label. |
| W14 | Source and diffs are never served without authentication. | `changes.json` removed from the public feed. | runtime | Fetch every path under `/_rlocal/` on the public domain without credentials: no document contains a diff, file content or failure text. |
| W15 | Every door-B tool call is one round trip. | Tool shapes (8.2). | MCP, client | Count frames on the stream per tool call in the story harness: one request, one reply. |
| W16 | Local project files are untouched during a door-B sandbox session. | Tool design and wording; measured, not enforced. | harness | The local-touch count of every storyboard run is recorded; the scoreboard row is red when it is not zero. |

Existing invariants I1 to I11 and E1 to E4 stand, with these changes: E1 is replaced by W2; E2 by W3
and W4; the gap noted in I4 is closed by W12; I8 ("the agent's loop stays outside the sandbox")
holds for door B and is restated if door A is built.

## 14. Build order

Every step leaves the system working and has its own tests. Steps 1 to 5 are the core and are
needed whichever doors are built.

1. **Measure. No product code.** The held-stream measurements of 8.5; Files API bundle times; seed
   time for a small and a large repository; seal and unseal time; capture time; whether a
   memory-backed filesystem can be mounted and is excluded from a checkpoint; a baseline
   local-touch count for S1 on today's system; and the spike's answers for section 9. Results are
   written into this document, replacing each "unmeasured" and `[unverified]` they settle, and onto
   the scoreboard.
2. **The connection.** The SDK-based client and the connector. Today's exec-based operations
   (check, logs, run, status, the follower's sync) move onto the held stream. The model is
   unchanged; every existing harness passes. Not started unless 8.5 says go.
3. **Backboard.** Land the disk-only checkpoint; add capture on teardown, `discard`, expiry and
   sweep; remove `sandboxExecBatch`. W4's unit tests. rlocal does not use it yet.
4. **The daemon on the local target.** Watcher, generation, barrier, lock, `apply`; the six tools
   for `target=local`; the local follower replaced by the daemon's watcher. S8 runs on the new
   model. W2 and W8 under `npm test`.
5. **Sealed captures, on today's model.** Seal and unseal; the ready procedure's container check
   and guard verification; secrets in memory-backed storage; forks and saves taken sealed. Closes
   the I4 gap and R7 before the workspace moves. W7, W11, W12.
6. **The public feed fix.** `changes.json` and failure text leave the public feed; the panel and
   the MCP server read them through the authenticated path. W14.
7. **The switch (door B).** In one series: seed and import by bundle; snapshot and the export loop;
   the six tools for sandboxes; heartbeat; `closing`; capture on teardown requested at create; the
   fork's own branch in the ready procedure; the local-change note. In the same series the
   follower, upload, sync manifests and "edit locally" wording are deleted and the skill and
   instructions rewritten. W1, W3, W5, W6, W10, W15, W16. All nine story harnesses are redone on the
   new model in this step; it is not done until they pass.
8. **Identity.** The manifest as owner; labels resolved by listing; the checkout's records deleted.
   W13.
9. **The remaining jobs.** `once` runs (W9); sweep with per-fork edits and keep-one; the three
   resume cases; verified-versus-merged in status.
10. **Door A**, if section 9's rules select it: `rlocal attach` for a remote session and whatever
    the spike showed is needed. Its tests are the core's, run with direct writes.
11. **Proof.** Storyboards, films and both published pages redone; story numbers measured three
    times each and put on the scoreboard with floors; ledger rows opened for an independent
    verifier.

Each step updates `docs/ARCHITECTURE.md` in the same commit (section 15).

## 15. What `docs/ARCHITECTURE.md` gains

Section 2 (the held stream replaces `railway sandbox exec`; the follower disappears; the panel's
diff read is authenticated), section 3 (layers 3.4, 3.5, 3.6; the doors), section 4 (the table of
section 5 here), section 5 (flows), section 7 (the code model becomes rules 1 to 14), section 8 (W1
to W16), section 10 (W1, R1, R7, F1 and the I4 gap leave the list as their code moves). The pinned
mutation list in `test/architecture.test.ts` gains `sandboxHeartbeat` when step 7 lands.

## 16. Open: each needs a measurement or a run

1. T on a held-open exec stream; whether the stream survives token expiry and 30 minutes (8.5).
2. Whether the SDK's public surface can hold the stream against raildev (8.1).
3. Everything in section 9: reachability, credentials' location, sessions in forks, the reaper's
   view of an SSH session, thread and approvals. Awaiting the spike.
4. Whether a memory-backed filesystem can be mounted in the image and is outside a checkpoint (7.4).
5. Whether Docker on the image starts restored containers at boot (7.4); W12 measures it.
6. Whether a durable exec, and an ephemeral one, are reported to the reaper as running (6.5).
7. Whether the VM can learn its own sandbox id without a client (7.2).
8. Seal and unseal time; capture time added to a destroy; ready-procedure time (S2, S7, S9).
9. Seed time for a large repository; export time after a typical change (budget 5 s).
10. Listing cost when resolving a label across many sandboxes.
11. Whether the panel can run an exec with its shell token (11.5).
12. Today's local-touch count, and the count after the switch.
13. Submodules and LFS: refused; support is tracked.

## Design review

(An independent reviewer that did not write this records here: date, what it checked against the
research and the code, objections, and whether each was resolved. Building starts when this section
shows no open objection.)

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
