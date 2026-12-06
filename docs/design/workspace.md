# Workspace: one sandbox, the same work through either door

Status: v6, proposed 2026-12-05. Replaces v5.

**What changed in v6.** No mechanism changed and nothing that is built changed. v6 says where each
piece would live in production, which v5 did not: "rlocal" and its client on the user's machine are
a prototype's stand-ins, not product pieces, and nothing named rlocal would be installed on anyone's
machine. Section 16 is new: how Railway's MCP ships today, one table of prototype against production
home, and what each tool and duty needs on the user's machine. The words "stand-in for" now appear
where the design names the client (Words, 3.1, 3.2, 6.1, 6.3, 6.5, 9.2). The relay of 6.3 stays the
one route built, for the reason 6.3 already gave: it is the only one that can be run on raildev.
Decision recorded in `docs/decisions.md` (2026-12-05, client-on-users-machine). v6 has not been
reviewed; the verdict at the bottom is on v5.

v5 answers the two majors and seven minors of the
re-review of v4 (`docs/design/workspace-review.md`, "Re-review of v4"; "Responses to the re-review
of v4" there says where each is resolved), follows directives 7c, 7d and 7e, and folds in the T3 remote-environment spike (`docs/design/t3-remote-spike.md`) and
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

Section 16 was written for v6 by a different writer and uses three marks of its own, so that its
facts are not mistaken for the earlier writer's:

- `[code-6]`: read first-hand on 2026-12-05 by the writer of v6, at the file and lines named:
  `~/Code/monorepo` at `343d3765cc` (branch `jared/road-to-glory`), or this repository's `mcp/` and
  `src/` as they stood in the working tree that day. Nothing was run.
- `[doc-6]`: read by the writer of v6 in a comment or a document that describes code the writer did
  not read (the Railway CLI's source is not in the monorepo). A lead, not a reading of the code.
- `[unknown]`: the writer of v6 looked and could not establish it.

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
  git remote by itself (through door A). Section 16 says which duty goes where.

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
   counter, the **generation**. Builds follow the latest generation. A core operation that reads
   the running code (run, check, logs, status) does not start until the current generation has
   been applied, and says which generation its result reflects (section 4.2).
3. **A fork is a copy of disk and data, restarted**, taken from a sealed source and usable only
   when ready on its own branch (section 5).
4. **Work leaves as git refs, continuously**: a work-in-progress snapshot on every generation
   change, exported to the user's repository by an attached client (section 3.2).
5. **Nothing is stranded**: eager export, plus Backboard's capture of the disk before a destroy
   that no client has declared safe (section 5.4, section 8 "What can be lost").
6. **Lifetime is owned from inside the sandbox.** Work in hand keeps it alive; nothing else does:
   not an open host, and not a sleeping laptop taking it away (4.6).
7. **The platform's sandbox id is the identity and `Sandbox.name` its name.** No fact about a
   sandbox is owned by a checkout, and nothing is written to the user's git configuration.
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
| Git LFS | **Supported: the LFS objects the seeded commit names travel with the seed**, as files from the checkout's `.git/lfs/objects` into the sandbox's; new ones travel out with export. A needed object missing from the checkout refuses create, naming it. All `[unverified]`: git-lfs is not on the writer's machine and whether the sandbox image has it is not known. Rule: build step 8 runs it; if the image lacks git-lfs the daemon installs it at seed; if that cannot be done, a project with LFS is refused at create with the reason and the finding goes to the owner. The old upload is not kept for it. |
| Not a git repository | The client makes one in the rlocal home from the directory's files, one root commit. |

**One model, and no silent regression.** While the workspace path is being built beside the old
one (build steps 7 to 11), nothing is deleted and every project keeps working. Submodules and LFS
are proven in step 8. The old upload is deleted in step 12 for every project; it is not retained
as a fallback for any. If LFS could not be made to work by then, such projects are refused at
create with the reason, and that refusal is the owner's to accept or not before step 12 lands.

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
(`rlocal forget <sandbox>`) or by a destroy with `discard`.

Switching to a branch that conflicts with the user's uncommitted changes is refused by git and
changes nothing `[ran]`, so the tools never check an exported branch out in the user's tree; they
say how to look at it (`git worktree add`, `git diff main...<ref>`). Shipping is section 6.5.

**Who exports.** The **attached client**: one loop of client code on the user's machine (connect,
export on notification, relay for the tools of 6.3, ship). Through door B it runs inside the MCP
server. Through door A it is the process that holds the door open (6.1). As an exporter it is a
**stand-in for** a `git push` from the sandbox to the user's remote, which needs no process on the
user's machine; the fetch into the user's local repository is what is built, because it runs on
raildev with no git host and no sign-in (section 16, "Export"). **One exporter per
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
the last generation and hashes seen, and the local-change baseline. The checkout's sandbox, sync
and template records and the MCP server's `target-<instance>.json` are deleted (build step 12).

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

**Verification from the agent's own shell (door A) must not silently hit the previous build.**
After a native edit the agent's reflex is `curl` or its test command in its own shell. Two things
make that right without the agent remembering anything:

1. **The router waits.** Inside the VM every service is reached at the address `railway_status`
   gives (`http://localhost:<port>`, served by rlocal's own router). A request arriving there from
   the VM's own network namespace (the agent's shell) for a service that the pending generation
   rebuilds is held until that generation is applied, for at most 60 s. Requests from workload
   containers to a sibling are never held, so a build of one service does not stall the others;
   nor are requests to a service the pending generation does not touch. Then it is passed on, with the response header
   `X-Rlocal-Generation: <n>`. If the bound passes, or the build failed, the router answers 503
   with a body the agent can read: "rlocal: generation `<n>` is still building (`<stage>`)" or
   "generation `<n>` failed to build: `<first lines>`; this is not your service answering". So an
   own-shell `curl` or test sees its change, or an explicit "still building". A 503 carries
   `Retry-After` and the same words. **A caller with a short timeout** has two outcomes, neither a
   silent stale answer: if it sends `X-Rlocal-Wait: 0` (the skill gives test suites
   `RLOCAL_WAIT=0` and `rlocal wait` to run first) it gets the 503 at once; if it does not and its
   own timeout is shorter than the hold, it gets its own client's timeout error. Requests from
   outside the VM (the person's preview, a door-B agent's `curl` of the public address) are not
   held; they see the running version, and every response from the router, public ones included,
   carries `X-Rlocal-Generation: <applied>` and, while a newer generation is building,
   `X-Rlocal-Pending: <n>`.
   The router is rlocal's (`src/compose.ts` `[code]`), so nothing of the host's is touched. That
   the router (Caddy) can hold a request on an answer from the daemon is `[unverified]`; rule: if
   it cannot, a small rlocal proxy in front of it does the holding.
2. **`railway_run`, `railway_check`, `railway_logs`** pass the barrier, as through door B, and
   `rlocal wait` is the barrier alone.

**Not covered, said plainly:** a command that bypasses the router: `docker exec` into a container,
a container's own address, a direct database connection, a process the agent started itself. Those
see whatever is running.

**Counted.** Every story run records a **stale-read count**: requests that reached a service from
inside the VM while `applied` was behind `generation` (zero by construction through the router;
the router's log proves it); own-shell commands that bypassed the router while a build was
pending; and, through door B, the agent's own requests to the public preview while a build was
pending (both from the transcript against the daemon's build log). Every tool result names the
generation that is live, so the agent can tell. What cannot be counted: requests from a person's
browser, and anything the agent does that is not in the transcript. A run with a non-zero count is not
green. First measured by the probe (7.3).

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

### 4.6 Lifetime: owned from inside, by work in hand

**Who keeps a sandbox alive.** The daemon, from inside, by a means the platform's reaper already
counts. When a client first attaches it starts one durable named exec session, `rlocal-alive`,
running `rlocal alive`: a process that asks the daemon whether there is work in hand and exits when
there has been none for the linger time. **The linger is the smaller of 10 minutes and half the
sandbox's own idle timeout.** A durable session outlives the client that started it
(`sandboxes[.]md.ts`: "Commands outlive the client" `[code]`), and the reaper defers while the
guest reports a command session whose process is running, attached or not
(`sandbox-lifecycle/activities.ts`, `sessionRunningNow`; the workflow's comment names "a detached
long-running exec whose client disconnected" as the case `[code]`). The spike saw every exec
listed as a session `[measured-S]`. That a detached durable session holds the reaper off for
longer than the idle timeout has not been run; it is the first leg of W17. Rule: if it does not,
the same `rlocal alive` decision drives `sandboxHeartbeat` from the attached client instead, and
door A then needs the user's machine awake; that outcome goes to the owner, because it breaks the
experience below.

**So the user's laptop sleeping does not destroy a working agent's sandbox.** Through door A the
agent, the host's server and `rlocal alive` are all in the VM. The tunnel drops, the turn carries
on, the sandbox stays, and when the laptop wakes the door reconnects to the same threads.

**Work in hand**, as the daemon can observe it, the same through both doors:

| Work | How the daemon sees it | Counts until |
|---|---|---|
| A build, a start, a `run` through the daemon, an export | its own state | it ends |
| A request from a tool | it arrives at the daemon | the linger after the last one (the agent thinking between calls) |
| A file change | the watcher | the linger after the last one |
| **A door-A agent turn in flight, a long think included** | the host's server has an agent process that is running a turn. Candidate signal: a provider process under the host's server whose output or CPU time advanced. Which signal is reliable for each provider is `[unverified]` and is item 10 of section 15. | the linger after the last sign of it |
| **A long command in the agent's own shell** (a ten-minute test run that changes no file) | a process descended from the host's server, other than the server and the provider process themselves, is running | it exits; at most 2 hours, so a forgotten `sleep` does not hold a sandbox for ever |
| A person attached through door A | the host's server has a connected client | while connected, for one linger after the last input, so an open but untouched window does not hold it |
| An explicit hold | `hold minutes=<n>`, bounded by the plan's maximum, shown in `status` with its end | the hold ends |

**When it stops, and the bound.** With none of the above for one linger, `rlocal alive` exits.
The platform's reaper then applies its own rule, which also counts a session that ended within
the idle window `[code]`: the sandbox is reaped no later than two idle timeouts after the session
ends. So an idle sandbox is gone at most **2.5 times its idle timeout** after its last work
(linger ≤ half, then at most two), against the platform's own two for any sandbox that has run an
exec. On Free (5 minutes): at most 12.5 minutes. It is then prepared and captured (5.4). An abandoned sandbox, an untouched fork, a host left open on an idle thread: all
idle out. The attached client's own heartbeat covers only what the daemon cannot see: a request
that has been sent and has not arrived.

**Work that starts inside with no session and no client.** Only a client outside can create a
platform session, so the daemon cannot start `rlocal-alive` by itself. `rlocal alive` does not
exit while the host's server has a turn queued or running, which covers an agent's own follow-on
turns. The case left: the session has ended, no client is attached, and something in the VM starts
work by itself. Rule: the daemon snapshots as always, records "work since `<time>` is not holding
this sandbox alive: no client was attached to start a session", and `status` shows it to the next
caller; the sandbox can be reaped at its idle timeout with that work unfinished. The files are in
the capture; the running process is lost. The loss table has the row. A client that attaches
starts the session again at once.

**What the user sees after an idle-out.** The next call that names the sandbox returns: "sandbox
`<name>` idled out at `<time>`. Its disk was captured (kept until `<date>`); your repository has
its work up to generation `<n>`. **Its data is gone**: resume gives a fresh fork of the environment
as it is now. To carry on: `railway_up resume=<name>`: code, uncommitted changes and build cache
come back." Resume is not automatic, because the data changes. Through door A the host shows the
environment as disconnected `[unverified]`; `railway_status` from the user's machine gives the
same message, and resume followed by `railway_open` returns the user to the same code and, from
the captured disk, the same threads `[unverified]`.

## 5. Core: fork, save, resume, teardown

### 5.1 Fork

Source: `open → sealing → sealed → (one platform fork) → open`. Fork: `booting → preparing → open`
or `failed`.

**The base is down for one fork, however many are asked for.**

1. Seal the base.
2. Take **one** platform fork of it, F1: `sandboxCreate(sourceSandboxId: base)`.
3. Unseal the base. Its services are back.
4. F1 has booted and started nothing: it is in `preparing` and already quiet. Take the other n−1
   forks from F1 (`sourceSandboxId: F1`), before F1's ready procedure starts any service.
5. All n run the ready procedure, side by side.

The platform's own description allows a fork of a fork ("a sandbox fork re-forks each fork its
source holds", `controllers/sandboxes/CLAUDE.md` `[code]`); it has not been run by anyone the
writer knows of `[unverified]`. Lineage then reads base → F1 → the rest; the tools show all n as
forks of the base and say which was the intermediate. Rule: build step 1 measures both ways (n
forks under one seal; one fork under the seal and n−1 from it). If a fork of a not-yet-ready fork
does not work, n forks are taken under the seal and the downtime is n checkpoints; the story
numbers say which.

**What the preview shows while the base is sealed:** the router stays up and answers 503 with
"sealed for a fork; back in a moment", not a connection error.

The disk checkpoint and each volume fork are taken at different instants `[code]`. The source is
sealed, or has not started anything, across all of them: no workload container exists, so nothing
writes to a volume in between. The instants differ; the contents do not; databases were shut down
cleanly. The first sandbox is different by nature: its volumes are forks of production's, which
cannot be sealed; they are filesystem-consistent where the platform could freeze the volume,
crash-consistent otherwise `[code]`, and a database recovers on first start. `rlocal check` proves
it accepted connections, and the DATA line states the consistency.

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

**A container found on a booted disk never runs before the guard.** Sealed captures and a
completed teardown prepare leave no workload container on the disk. A capture whose prepare was
cut short can hold some. The rule that covers that case does not depend on the capture: workload
containers are created with Docker's restart policy `no` (today `on-failure`, or the service's own
`restart`, `src/compose.ts` `[code]`), and the daemon, which already follows container events,
applies each service's configured policy itself: never, on failure with its retry limit, or
always. When the daemon starts (after a crash, or replaced by new code) it reconciles: every
service that should be running and is not is handled by its policy before anything else is
served. Docker then starts no workload container by itself at boot, and step 1 removes what it
finds before step 2 verifies the guard. That Docker on the sandbox image leaves a `restart: no`
container stopped after a boot from a checkpoint is `[unverified]`; W12 runs exactly that case, on
a flagged capture.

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

1. **Prepares the sandbox for the host**, idempotently. Proposal: rlocal writes, at creation, the
   `/root/.profile` guard line the spike found the stock image needs
   (`[ -n "${BASH_VERSION:-}" ] || return 0` `[measured-S]`), so a fork, save or capture carries
   it. `T3CODE_SERVER_BROWSER_SANDBOX=0` is set
   for the server because the sandbox runs as root (T3's documented switch; not run).
2. **Starts or reuses the host's server in the sandbox**, working directory `/work/<project>`, by
   T3's own launch script (cold 43 s, warm 9 to 14 s `[measured-S]`).
3. **Holds the door open**: one process on the user's machine holds the port forward and is the
   attached client (export, relay, ship). When it exits the door's UI disconnects; the sandbox,
   its work, and an agent turn in flight are untouched (4.6). This process is a **stand-in for**
   three things the platform does not do today: a sandbox reaching Backboard and its own forks by
   itself (the relay), a sandbox pushing work to the user's repository by itself (export), and an
   address at which the host's window reaches the host's server in the sandbox (the forward).
   Section 16 gives each its production home. The forward is designed and not built: no code in
   `src/` or `mcp/` holds one (the header of `mcp/open.ts` says so `[code-6]`).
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

**What the user sees during the first open.** `railway_open` reports each stage as it happens, in
the thread or terminal that asked: "preparing the sandbox", "installing the host's server
(185 MB)", "starting it", "forwarding", "pairing", "open: `<name>`". The first open on a disk took
43 s in the spike `[measured-S]`; later opens 9 to 14 s, because the server is then on the disk.
A save is a copy of the disk, so a sandbox resumed from a save or a capture opens warm; rlocal's
automatic template is saved after the first open when door A has been used in the project, so new
sandboxes open warm too.

**Arriving with context.** `railway_open` writes a hand-over note the door-A agent is shown by its
first `railway_status`: what the user asked for, what has been done (commits and uncommitted
changes since the base), what is running, and the last check. It lives at
`/work/.rlocal/handover.md`, outside the repository.

**Dead environments in the host's list.** A destroyed sandbox leaves an entry in T3's list, and T3
has no command to remove one `[measured-S]`. `railway_status` on the user's machine lists the
environments rlocal added and marks the dead ones, with the one action that removes each in the
host's UI. Whether a sandbox resumed from a capture reappears to the host as the same environment
(its `environment-id` is on the captured disk) is `[unverified]`; if it does, resume reuses the
entry and leaves no dead one.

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
| The agent's home: its files, builds, the barrier, the router, `railway_status`, `check`, `logs`, `run` on home | Tools on a fork; `railway_fork`, `sweep`, `save`, `down`, `ship` |
| Snapshots on the disk | Export to the user's repository |
| The sandbox's life while there is work in hand (4.6) | |

A tool that waits says: "no client is attached on your machine; this needs it. Your work here is
safe on this sandbox's disk and is not yet in your repository."

To be run before this is built: the daemon sending a request up the held stream and getting a
reply; the MCP server starting inside the sandbox image; the host's agent seeing it.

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
- **Forks.** A fork's disk is a copy of its source's, so it carries the host's state too. During
  an n-way story forks are reached through the tools (rule 10). Making a kept fork the agent's
  home is 6.6.

### 6.5 Ship: one operation, the same from either home

`railway_ship` runs on the attached client, on the user's machine, with the user's own git and the
user's own login to their hosting site. From door B it is called directly; from door A it is
relayed (6.3). The agent calls it when the user says "ship it". Running it there is a **stand-in
for** a push from the sandbox and a pull request opened through the hosting site's API, neither of
which needs the user's machine (section 16, "Ship"); what ship means, below, is the same in both.

1. It takes the verified commit of the named sandbox (the commit, tree and base that the last
   green `railway_check` recorded) and makes sure it is exported.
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
     the base moved from Y to Y′, and what to do: `railway_ship` offers to import the new base,
     merge in the sandbox, verify again, and ship that. With the base moved in another file the
     predicted tree differed from the verified one in exactly that file; with the base moved on
     the same line `merge-tree` exited 1; the user's branch and files were untouched by the
     computation in every case `[ran]`.
   - **The merge is confirmed on the user's machine.** Through door B the host's own approval of
     the tool call is that confirmation. Through door A the call arrives by relay, and the door's
     process on the user's machine asks. Where the client cannot ask (no terminal, no host
     prompt), it does not merge: it stops at printing the pull request's address.
   - The merge is requested for the verified commit only (the hosting site's "merge if head is
     `<sha>`"), so a push that lands between the check and the merge stops it.
5. It returns one statement: "pushed `<sha>` to `<branch>`: this is the verified commit"; and,
   after a merge by this tool or by the person on the site, the record: "merged tree equals the
   verified tree", "squashed: a different commit, the same tree", or "not what was verified: the
   base moved from Y to Y′" (which this tool cannot produce, and which is reported if the person
   merged it themselves).

A door-A agent's repository has no remote of its own (code came in as a bundle), so `git push`
there has nowhere to go; the skill in that home says: to ship, call `railway_ship`.

### 6.6 After keep-one: the kept fork becomes home

"Keep that one, and carry on" is one request: `railway_down keep=<fork>`. The winner has the
winning code **and** the winning data, so home moves to it; the code alone could be merged back,
the data cannot.

**Through door B** home is only the tools' target. The result says "home is now `<fork>`", and
every later tool call without a name acts there. Nothing else changes.

**Through door A** the host's environment has to follow the work:

1. Before the base is touched, the daemon in the base writes the hand-over note for the fork: what
   was asked, the candidates, each verdict, why this one was kept.
2. The kept fork's ready procedure already rewrote its identity (manifest, branch). For door A it
   also gives the fork its own host environment identity, because its disk carries a copy of the
   base's `~/.t3/userdata/environment-id` `[measured-S: by reading]`. How T3 takes a changed or
   regenerated identity is `[unverified]`.
3. `railway_open <fork>` runs: the fork appears in the host as a new environment. The host's
   server is already on the fork's disk, so the open should be a warm one (9 to 14 s on an
   unforked disk `[measured-S]`; on a fork unmeasured).
4. **The thread.** A thread lives with its server. The fork's disk holds the base's threads as
   they were when the fork was taken; the base's thread, with the sweep and the decision in it,
   stays in the base. So the user sees: a new environment named for the fork, a first thread that
   starts from the hand-over note, and, if T3 shows them on a copied disk `[unverified]`, the
   earlier threads up to the moment of the fork. The conversation does not move; the note carries
   what matters of it.
5. The base stays until the user closes it or it idles out, so its thread can still be read.

**The base after keep, through either door.** It is not destroyed by `keep`. Untouched, it has no
work in hand and is gone within the bound of 4.6 (2.5 times its idle timeout), captured; until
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
  SDK's public surface holds one against raildev is `[unverified]`; build step 3 establishes it. Rule: if it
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
   them because they are not in the sandbox; that they can be brought in (import, then merge).
   Nothing is refused.
4. **The probe, before anything is switched (build step 2).** A thin prototype of the six tools,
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

**The gate: passed on the round trip; four legs open.** Measured: one message on a held stream
costs one round trip and nothing else; the stream holds without reuse; Backboard is not on the
path. Not yet run, and required before build step 3 starts: two clients on one sandbox; a drop and the time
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
the fork procedure; the isolation guard; what keeps the sandbox alive; what "ship" and "keep" do;
the wording of `railway_*` results.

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
| The agent verifies | `railway_run` or `railway_check`: R + the build's remaining time; the result says "generation n, applied" | the same tools, local; or its own `curl` or test, which the router holds for the build's remaining time and answers with `X-Rlocal-Generation: n`, or with "still building" after 60 s |
| The user closes the laptop mid-turn | the thread is on the laptop: the turn pauses with it; the sandbox lives one linger past the last call, then at most two idle timeouts (4.6) | the turn carries on in the sandbox; the sandbox stays while it does; on waking, the door reconnects to the same thread |
| The user sees it | the preview updates when the build finishes | the same |
| Per turn, on top of the model and the build | about 2R to 4R | about nothing |
| It ends | "your work is on `rlocal-<id8>/<branch>` in your repository" | the same line, from the attached client |

### S2 Verify a migration three ways: "which of these is safe on real data"

Identical through both doors after the first beat: the forks are sandboxes the agent is not in.

| Beat | The user sees | Waits for |
|---|---|---|
| Bring-up with `volumes={"db":"fork"}` | DATA line: what is mounted, its consistency; PRODUCTION line: unreachable | adds the volume fork |
| "fork it three ways" | the fork tree filling in: sealing, forking, preparing, ready; the preview says "sealed for a fork" for one fork's time | seal (one clean stop of the services); one platform fork; unseal; two more forks from the first (5.1); three ready procedures side by side |
| the agent prepares each candidate | per fork: `edit` in that fork, naming it | R each from B, pipelined across forks; from A by the relay, about 2R (unmeasured) |
| `railway_sweep` | a table: one row per fork, command, exit, verdict, the generation it ran on | each migration's real time, side by side; each runs `once` |
| the connection drops mid-migration | on retry: the same rows, each reattached or finished; none run twice | |
| "keep the second, and carry on" | "kept `<name>`; home is now `<name>`; its preview is `<new address>` (the one you had open is the base's); branches of all three are in your repository. Its data lasts as long as it runs: `save data=true` keeps it. The base idles out by itself; `railway_down <base>` removes it now." | a verification that each loser's export is complete, then destroy with `discard` |
| carrying on, through B | the next tool call acts in the kept fork | nothing |
| carrying on, through A | once 6.6 has been run: the kept fork opens as a new environment with the hand-over note (a warm open). Until then: the agent continues in the kept fork through the tools from the base, and the result says so. | a warm open; or 2R per file operation |

### S3 Build: "build this feature", across services, through failures

| Beat | Through B | Through A |
|---|---|---|
| edits across services | one `edit` request can carry all the files: R | native writes |
| a build fails | `railway_check` returns the failing stage and log lines for generation n, not an older result | the same |
| a long install | `run` returns "still running as `<name>`"; read later by name | the agent's own shell, or the same tool |
| fix, repeat until green | per round: R or 2R plus the real build | the real build |
| It ends | as S1 | as S1 |

### S4 Ship: "ship it"

The same through both doors, beat for beat: the agent calls one tool, and the tool runs on the
user's machine with the user's git (6.5).

| Beat | The user sees | Waits for |
|---|---|---|
| "ship it" | the agent calls `railway_ship`; the host asks approval as for any tool | |
| verification | "verified: commit X on base Y, tree Z" (the last green check; run again if the code moved since) | the check, if it has to run |
| push | "pushed X to `<branch>` on `<remote>`: this is the verified commit" | an export if one is owed; the user's `git push` |
| pull request, if asked | its URL | the user's `gh`, or a link to open one |
| merge, if asked | first the check: "the merge would produce the verified tree" and a confirmation on the user's machine, then the merge; or "refused: the base moved from Y to Y′; `<paths>` differ from what was verified", with the offer to import the new base, merge in the sandbox, verify again and ship that. Where the client cannot ask, the pull request's address and nothing more. | a fetch of the target branch; the user's confirmation |
| after a merge, by the tool or by the person on the site | the record: "merged tree equals the verified tree"; "squashed: a different commit, the same tree"; or, only when the person merged it themselves on a moved base, "not what was verified" | a fetch |
| production | changed by the platform's own deploy; `railway_status` says when the copy is behind | the platform |

Through A the call is relayed to the client on the user's machine: R more, and it needs that
client attached; without it the tool says so (6.3).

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
| it idled out overnight (the usual case) | the first call returns the idled-out message (4.6), which says the data is gone; the user says resume | the host shows the environment disconnected `[unverified]`; `railway_status` from the user's machine gives the same message |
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
| "fork it twelve ways" | the fork tree: one fork under the seal, then eleven from it, each preparing → ready; the preview says "sealed for a fork" for one fork's time | one seal; twelve platform forks, one at a time `[code]`, of which the base is down for one (5.1); ready procedures side by side |
| the agent writes each approach | `edit` in fork k, naming it; calls to different forks are pipelined | about R for all twelve from B; about 2R from A (unmeasured) |
| each is verified | `railway_sweep`: twelve rows, each with its generation | builds and checks, side by side |
| compare | diffs between the forks' branches, already in the user's repository | none |
| "keep the fourth, and carry on" | "kept `<name>`; home is now `<name>`"; eleven destroyed with `discard` after export is verified; no captures taken | eleven verifications |
| carrying on | as S2's last two beats | |
| untouched forks | idle out by themselves | |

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

Everything in this layer is a **stand-in for** something else: Railway's hosted MCP server, the
Railway CLI, or a capability the sandbox does not have yet. Section 16 has the table. It is built
as listed here regardless, because this is what can be run on raildev.

Added: the SDK-based connection and held stream; the attached-client loop (export under the
target's lock, the relay, starting `rlocal-alive`, `ship`); seed and import by bundle with submodules and LFS; refs without a
remote; verified destroy with `discard`; resume; names through Backboard; `open` (door A: prepare,
launch, forward, pair).

Deleted at build step 12 and not before: the sandbox follower (`src/watch.ts`); whole-tree
upload, sync manifests, `treeDifference` (`src/sandbox.ts`); `shipChanges`; every spawn of
`railway sandbox exec`; use of the deprecated `sandboxExec`; the checkout's records.

### 9.3 In-sandbox runtime: the core (`src/`, in the VM and on the local machine)

Added to the apply server: watcher, generation, barrier, lock with `failed`, work-in-progress
commits, bundles, once-claims, manifest, `edit`; the connector with upstream requests; seal and
unseal; the ready procedure; `rlocal wait`; `rlocal alive` and the work-in-hand table; the router's
wait for requests from inside the VM; workload containers with restart policy `no`, restarted by
the daemon; the hand-over note; `/etc/sandbox/pre-teardown`; the `/root/.profile` guard at create. `rlocal up` builds from the workspace instead of receiving a tree. The local
follower is replaced by the daemon's watcher. The changes document is computed from the sandbox's
git.

### 9.4 MCP server (`mcp/`)

Runs in either home. Added: the six workspace tools, each taking a sandbox by name or id, a fork,
or the local target; when the server runs in a sandbox, "home" resolves to the local daemon and
everything else to the relay. `railway_open`; `railway_ship`. `railway_run` gains `where`, `edit`, `check`,
`once`, `rerun`. `railway_fork` reports each fork's branch and state. `railway_sweep` takes a
command per fork. `railway_down` reports what is exported; `keep=` moves home to the kept fork and offers
`save data=true`; `discard=`. `railway_status`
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
| The host sits open, idle | No work in hand: `rlocal alive` exits after one linger. The sandbox idles out; Backboard prepares, captures, destroys. The next call says so and offers resume. |
| The user's laptop sleeps while a door-A agent is mid-turn | The turn, the host's server and `rlocal alive` are in the VM and carry on. The sandbox stays. Export and relayed tools wait. On waking, the door reconnects and export catches up. |
| The teardown prepare hangs or fails; the daemon is hung | Cut at 30 s. The capture is taken anyway and flagged. |
| Backboard restarts | It holds no session. Token mint and heartbeat are retried. |
| The connection drops, or tcp-proxy restarts | A new connector to the same daemon; unanswered requests are resent by id; stored replies are returned. Through door A the host's own tunnel reconnects by its own means `[unverified]`; the workspace is unaffected. |
| The door-A process on the user's machine exits | No export and no relay until it is back (6.3). The agent in the sandbox keeps its home and the sandbox lives while it has work in hand; with none for one linger it idles out and is captured. |
| Two clients on one machine attach to one sandbox | One holds the target's export lock and exports and answers the relay; the other does neither. |
| The daemon crashes or is replaced by new code | The next caller starts it; generation, lock and claims are on disk; an interrupted build runs again; an `edit` either renamed its files or did not. |
| Two callers edit one file; a native write races an `edit` | The later `edit` carries a stale hash and is refused with the current one. |
| Two callers, one runs | The barrier waits for the generation current at its flush; the reply names it. |
| A branch in the sandbox is named `wip`, `old`, `foo.1` or `wip/main` | Exported like any branch; snapshots and old tips are outside the branch namespace `[ran]`. |
| A branch is deleted or renamed in the sandbox, to a name that is a prefix of the old one or the reverse | Its exported ref is moved under `old/` before the fetch; export carries on `[ran]`. |
| The base moved between verification and "merge it" | The merge is refused before it happens, with the differing paths and the way to verify again. |
| A service dies while the daemon is being replaced | The daemon reconciles on start and applies that service's restart policy. |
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
| W3 | Work up to the last finished export is in the target; rlocal passes `discard` only after verifying. | client, daemon | Kill the client at each step of an export, 100 times: the target is always a complete earlier or later state. An `edit` just before and just after `closing`. A native write after the final snapshot: destroy is sent without `discard`. Branches named `wip`, `wip/main`, `old`, `foo.1` and `rlocal/x` in the sandbox: all exported, snapshots intact. After an export: `wip/main` deleted and `wip` created; `fix` renamed to `fix/login`; `feat/login` renamed to `feat`; a branch deleted: each next export succeeds and the old tip is under `old/`. Two clients on one target: one exporter. |
| W4 | A destroy without `discard` captures the disk first, whatever the prepare does. | Backboard | Unit: idle path; explicit destroy; `discard`; prepare ok, failing, hanging, absent (a capture in all four, outcome recorded); capture failure; lock held; expiry; cap and eviction; added time ≤ 210 s. Live: kill the client, let a short idle timer fire, boot the capture, find the uncommitted file. |
| W5 | An untracked secret-named file is in no snapshot and no exported object, and is named. | daemon, client | An untracked `.env` in the checkout at seed and one created in the sandbox: no exported ref reaches either blob; both are named in the result. |
| W6 | A copied disk serves nothing and runs nothing until it is on its own branch behind a verified guard; an impossible step ends in `failed`. | daemon | Client withheld: no container, all requests refused. Kill after each step: the next caller completes. Stale `index.lock`: succeeds. Corrupt repository; guard cannot be installed: `failed`. HEAD moved after seal: succeeds, reported. |
| W7 | A fork's data matches the code applied at the seal. | daemon | Live: write database and workspace in a loop, fork, compare the fork's last row with its last file; the database starts without recovery. |
| W8 | A stale `edit` is refused, never merged; no reader sees half a file. | daemon | Two clients, same base hash: one succeeds. A native write between read and `edit`: refused. 1,000 edits under a looping reader. Named cases: CRLF and `.gitattributes`, modes, symlinks, a file over the cap, paths outside the workspace, a deleted file, a case-only rename. |
| W9 | A `once` command runs at most once per data, never again after an unknown outcome unless named. | daemon | Live: kill the client mid-migration, retry: one run, one result, not reaped meanwhile. Unit: concurrent claims; no session and no result reports "outcome unknown"; `rerun`; another command under the same name refused; fresh data clears claims. |
| W12 | No workload container starts before the guard is verified. | daemon | Unit, local Docker: a `restart: no` container that was running is not started by a Docker restart; a service configured never, on-failure with a limit, and always is restarted (or not) by the daemon accordingly; a service killed while the daemon is down is reconciled when it starts. Live: boot a fork, a save, and a teardown capture whose prepare was killed before it removed containers, with the client withheld 60 s: no workload container runs; connect; the guard precedes the first container start in the event log. |
| W13 | No sandbox fact is owned by a checkout; the user's git configuration is untouched. | client | Create from one directory; attach, edit, export, destroy from an empty one by name. The target's `.git/config` byte-identical across an export. |
| W14 | The public feed serves no source or logs. | runtime | The test of `75706c2`, re-run after the changes document is computed in the sandbox. |
| W15 | Every workspace tool call is one round trip from the user's machine, and two messages by the relay from inside a sandbox. | MCP, client | Count frames per tool call in the story harness. |
| W16 | A story run is green only with a local-touch count of zero. | harness | Recorded per run, per door; first measured by the probe. |
| W17 | Work in hand keeps a sandbox alive without the user's machine; nothing else does. | daemon | Live, short idle timeout: (a) a detached `rlocal-alive` session alone holds the reaper off for three idle timeouts; (b) door A, client killed, agent mid-turn (and, separately, a ten-minute own-shell command) for longer than the idle timeout: not reaped; (c) then no work: `rlocal alive` exits after the linger, the sandbox is reaped and captured, and the next call returns the idled-out message; (d) an open host with an idle thread: reaped; (e) a `sleep` left in the agent's shell stops counting after 2 hours (unit, simulated time); (f) an idle sandbox is gone within 2.5 times its idle timeout of its last work, on the shortest idle timeout the plan allows; (g) work begun inside with no session and no client is reported by the next `status`. |
| W18 | Submodules and LFS files arrive as they are in the checkout. | client, daemon | A fixture with a nested submodule and an LFS file, network to their servers blocked: every file equals the checkout's. |
| W19 | **The core cannot tell the doors apart.** | harness | Each of the nine stories is run through both doors against the same fixture. Compared: the sequence of generations and builds per logical edit, the check results, the fork states, the branch and tree exported to the user's repository. They must match; what may differ is listed per story (timings, thread location). |
| W20 | A sandbox can be handed between doors. | harness | Live: start through B, edit, open through A, read the edit, edit natively, close A, read that edit through B, check: one branch, consecutive generations, both edits in the exported tree. Both attached: a stale `edit` is refused. |
| W22 | A request from inside the VM never gets the previous build's answer without being told. | daemon, router | Edit natively, `curl` the service at once with builds slowed: the response has the new behaviour and `X-Rlocal-Generation` of the edit; with the build made to exceed 60 s: 503 naming the generation and stage; with a failing build: 503 with the failure. A request from outside the VM is not held and carries `X-Rlocal-Generation` and, during a build, `X-Rlocal-Pending`. A request from one workload container to another during a build is not held. A request to a service the pending generation does not rebuild is not held. `X-Rlocal-Wait: 0` gets the 503 at once. The stale-read count of every story run is recorded and zero. |
| W23 | Ship means one thing from either home. | client, MCP | From B and from A (relayed): the remote's branch tip equals the verified commit; the user's branch, index and uncommitted changes are byte-identical before and after; the statement after a squash merge and after a moved base is the right one of the three. A base that moved between verification and `merge=true` (in another file, and on the same line): refused, nothing merged, the paths named. A client that cannot ask: the pull request's address is printed and nothing merges. With no client attached, from A: "needs your machine". |
| W24 | After keep-one, "carry on" works from either home. | harness | B: after `keep`, a tool call with no name acts in the kept fork. A, live: after `keep`, `railway_open` on the kept fork yields a distinct environment in the host, the hand-over note is shown, an edit there is in the fork's branch; the base's thread is still readable. Until that run exists, the test asserts the stated interim result and that tools from the base reach the kept fork. |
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

Every step leaves the system working and has its own tests. The new path is built beside the old
one and chosen per sandbox at create by the harnesses until step 12; **nothing is deleted until
every story that depended on it passes on the new path through both doors.** Per the re-review,
nothing after step 1 starts until its open count is zero.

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
6. **Lifetime from inside** (W17): `rlocal alive`, the work-in-hand table, `hold`, the idled-out
   message. On today's model first, so no later step ships "alive while the host is open" or
   "dead when the laptop sleeps".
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
   with one sealed fork and n−1 from it; sweep with per-fork edits; keep-one with home moving;
   `save data=true`; the three resume cases; `railway_ship` (W23). S2, S4, S7 and S9 pass through
   door B.
10. **Door A.** The `.profile` guard at create; `railway_open` with its progress, pairing and
    hand-over note; the MCP server and skill in the sandbox; the relay and the tools from inside
    (W21); the router's wait (W22); hand-over between doors (W20); the kept fork as home (W24).
11. **Both doors, every story.** The storyboard harnesses run each of the nine stories through
    door A and through door B against the same fixtures on the workspace path, and compare them
    (W19). A story is green only when both runs are, with local-touch and stale-read counts of
    zero.
12. **The deletion, after step 11 is green.** The workspace path becomes the only path: the
    sandbox follower, whole-tree upload, sync manifests, `treeDifference`, `shipChanges`, the
    checkout's records, the per-call `railway sandbox exec` spawns and the "edit locally" wording
    are deleted in one series, and the skill and instructions say the one thing of rule 9. Every
    harness is run again after it.
13. **Films and proof (directive 7d).** Each story filmed twice, once per door, as a real thread on
    the real app reaching the same outcome; story numbers measured three times per door and put on
    the scoreboard with floors; both published pages redone; ledger rows opened for an independent
    verifier. A story is not done until both films exist and both runs are green.

Each step updates `docs/ARCHITECTURE.md` in the same commit.

## 14. What `docs/ARCHITECTURE.md` gains

Section 2 (the held stream; the follower gone; the door-A session and its attached client),
section 3 (layers 3.4 to 3.7; the MCP server in either home), section 4 (the table of 3.3 here),
section 5 (flows), section 6 (the stories of section 8 here, per door), section 7 (the code model
becomes section 2 here), section 8 (W1 to W24), section 10 (W1, R1, F1 and the I4 gap leave the
list as their code moves). The pinned mutation list gains `sandboxHeartbeat` at step 6.

## 15. Open: each needs a measurement or a run

For the tools and the core:

1. The remaining legs of the held-stream measurement: two clients on one sandbox; a drop and
   reattach; 330 s with no traffic; a request sent up the stream (7.4). The round trip itself is
   measured.
2. Whether the SDK's public surface holds the stream against raildev (7.1).
3. The local-touch and stale-read counts of real threads (the probe).
4. **Whether a detached durable exec session holds the reaper off past the idle timeout** (4.6).
   Read in the code; not run. The design's lifetime rests on it.
5. Whether the router can hold a request on the daemon's answer (4.2).
6. Whether a fork of a fork that has not started its services works, and both fork timings (5.1).
7. Whether the watcher orders events across two directories (4.2); whether an exec has
   `RAILWAY_SANDBOX_ID` (5.2).
8. Whether Docker on the image leaves a `restart: no` container stopped after a boot from a
   checkpoint (W12 runs it).
9. Git LFS end to end and whether the image has git-lfs; nested submodules (3.1). Seal, unseal,
   capture, ready, seed and export times. How editors and hosting sites show remote-tracking-style
   refs with no remote; whether the panel can run an exec with its shell token.

For door A, before step 10 starts:

10. A real agent session in the sandbox: sign-in, a turn, on the default size and a larger one;
    and **which observable tells a turn in flight** from an idle provider process, for each
    provider (4.6).
11. The desktop app adding the sandbox end to end: by the pairing link, and by the SSH dialog with
    a user name containing colons.
12. The relay: a request sent up the held stream by the daemon and answered by the client; the MCP
    server starting in the sandbox image; the host's agent in the sandbox seeing its tools.
13. T3's server as root with `T3CODE_SERVER_BROWSER_SANDBOX=0`; its diff and terminal views.
14. **The kept fork as home (6.6):** a fork's copied `~/.t3` state; giving it its own environment
    identity; `railway_open` on it; what threads the host shows there.
15. What the host shows when its environment vanishes, when the laptop wakes after a sleep, and
    when a sandbox resumed from a capture comes back (same environment or a new one); what T3 does
    on the transient SSH key failure the spike saw.

## 16. Prototype and production home

What is built and run in this repository is a prototype. Two of its pieces would not exist in a
product: the local MCP server (`mcp/server.ts`, a stdio process the host starts) and the rlocal
client (`src/`), both on the user's machine. This section says what each piece of the prototype is,
where it would live in production, what it stands in for, and what would have to exist that does
not. It changes nothing that is built. Marks are those listed under "How to read it"; a statement
here with no mark is a proposal.

**How the prototype gets onto a machine.** It does not, in any way a user could repeat: it is a
checkout of this repository, the host is pointed at `node mcp/server.ts` by path (`package.json`,
script `mcp`), `bin/rlocal` is run from the checkout, and the token is a developer's from
`raildev token` (the header of `src/raildev.ts`) `[code-6]`. There is no installer and v5 named
none. In production nothing named rlocal is installed. What is on a user's machine is what Railway
already puts there: nothing at all (a hosted MCP server added by URL), or the Railway CLI.

### 16.1 How Railway's MCP ships today

Paths are in `~/Code/monorepo`. All `[code-6]` unless marked.

- **The MCP server is hosted, and it is Backboard.** Its code is
  `packages/backboard/src/handlers/http/routes/mcp/` (the endpoint in `index.ts`, the server
  factory in `server.ts`, the tools in `tools/`). It answers at the root of `mcp.*` host names and
  at `/mcp` (`routes/index.ts` lines 61 to 62; `mcp/tokenAudience.ts` `isMcpEndpointRequest`); the
  production load balancer routes `mcp.railway.app` and `mcp.railway.com` to it
  (`packages/backboard-proxy/deploy/terraform/production/load_balancer.tf` line 369).
- **Sign-in is OAuth, with Backboard as the authorization server.** A request with no credential
  gets a 401 that points at the protected-resource metadata, which names Backboard as the
  authorization server; authorization code with S256, refresh, and the device grant are offered
  (`mcp/index.ts` lines 107 to 180 and 750 to 800; `mcp/authorizationMetadata.ts`). Project tokens
  are refused. `tools/list` is answered without a credential.
- **Three callers reach the same tool registry**, each a "surface" (`mcp/tools/index.ts`,
  `REGISTRY`): `http` (an editor or agent host, over OAuth), `ssh` (dev.new), and `agent` (a cloud
  agent's machine, which presents its own machine token; `mcp/agentTokenAuth.ts`,
  `mcp/index.ts` line 1003).
- **How an agent is wired to it.** By URL: `claude mcp add railway --transport http
  https://mcp.railway.com` (`packages/frontend/src/components/agents/agentData.tsx` line 270). Or
  through the CLI: `railway setup agent` installs Railway's skills and configures a local MCP
  server, `railway mcp`, a stdio process of the CLI; `railway setup agent --remote` configures the
  hosted one instead (`packages/frontend/src/lib/agents-briefing.ts` lines 46, 94 and 125 to 127)
  `[doc-6]`.
- **A local stdio MCP exists, and it is the CLI's.** `railway mcp` runs on the user's machine.
  Backboard's comments say it "now bridges to this surface by default" as `railway mcp proxy`,
  sending the CLI's own login token, where it used to be an in-process server with 25 more tools
  (`mcp/unknownTools.ts` lines 10 to 14; `mcp/tokenAudience.ts` lines 42 to 44;
  `mcp/index.ts` lines 864 to 865) `[doc-6]`. The CLI's source is not in the monorepo and the
  checkout at `~/Code/cli` is v4.5.6, which has no `mcp` command, so whether that process can
  serve tools of its own beside the ones it bridges is `[unknown]`.
- **The hosted server already offers the sandbox-as-tool pattern, for a cloud agent's machine.**
  `start-local-agent-run`, `agent-bash`, `agent-read`, `agent-write`, `agent-edit` and
  `finish-agent-run` are on the `http` surface behind a flag: "the client's own model does a cloud
  agent's work", in the machine, through tools (`mcp/tools/localAgent.ts` lines 39 to 45;
  `mcp/tools/index.ts` lines 551 to 561). Each call is one exec into the machine
  (`controllers/cloudAgent/localAgent.ts` lines 410 to 437).
- **A hosted tool does not hold a stream to a machine between calls.** The handler builds a new
  server for every request and "carries no caller state" (`mcp/index.ts` lines 432 to 437). A tool
  that reaches a machine opens its own `/ws/exec`, runs one command to completion in an ephemeral
  session, and closes (`gateways/tcpProxy/exec.ts` lines 66 to 78). The load balancer ends any
  response that takes longer than 120 s, so `agent-bash` waits at most 90 s and longer work is
  started in the background and read back (`mcp/limits.ts`; `mcp/tools/localAgent.ts` line 69).
  Whether Backboard could hold one stream per sandbox across requests and pods was not
  established: nothing in the MCP routes does `[unknown]`.
- **Sandbox tools exist but not for editors.** `create-sandbox` and `list-sandboxes` are
  registered for `ssh` and `agent` only (`mcp/tools/index.ts` lines 592 to 593). `create-sandbox`
  clones nothing.
- **Work already enters by clone and leaves by push, for an environment fork's sandbox.**
  `fork-create` gives a fork a sandbox with "every GitHub repo the fork's services use cloned"
  (`mcp/tools/forkSandbox.ts` lines 194 to 204); `fork-exec` runs one command there; `fork-push`
  commits and runs `git push origin HEAD:refs/heads/<the fork's branch>` in the sandbox
  (`mcp/tools/forkPush.ts` lines 31 to 43). All three are on the `http` surface. A cloud agent's
  machine pushes with plain `git push` through a credential helper that asks Backboard per
  operation (`routes/gitCredential.ts` lines 22 to 48), and opens pull requests with `manage-pr`,
  which is on the `agent` surface only.
- **A machine in Railway reaches the hosted server directly.** A cloud agent's machine runs a
  stdio proxy that dials `mcp.railway.com` as the member it acts for, "the same server an editor
  connects to" (`packages/express-agent/src/mcp/mod.rs` lines 55 to 62;
  `src/agents/reconcile/desired.rs` lines 209 to 216). No process on a user's machine is involved.
- **The `mcpTunnel` files are the connector tunnel, and it points the other way from what this
  design needs.** `packages/connector-tunnel` is a program a customer runs inside a private
  network; it opens one outbound WebSocket to Railway and lets Railway send requests to named MCP
  servers on the customer's side (`README.md` lines 1 to 5). `clients/mcpTunnel*.ts` is
  Backboard's half: it holds the tunnels' connections and serves them to its other processes over
  NATS (`clients/mcpTunnels.ts` line 65; `clients/mcpTunnelFetch.ts` lines 13 to 16). It carries
  HTTP requests to an MCP endpoint whose URL the customer configured. It is not a route to a
  user's files, git or Docker, and nothing in it reaches a sandbox. `agentMcpBridge.ts` is a
  different thing again: the endpoint a machine in Railway dials for the context integrations its
  workspace attached; it serves no platform tools (lines 57 to 62).

### 16.2 The table

"Lacks today" is what would have to exist in production and does not. Section 9.1's Backboard
items (disk-only checkpoint, `Sandbox.name`, capture on teardown, `discard`) are needed by every
row and are not repeated.

| Piece | In the prototype | Production home | Stands in for | Lacks today |
|---|---|---|---|---|
| The in-sandbox daemon (the core) | rlocal's own source, uploaded from the user's machine to `/opt/rlocal` at create and run with `node` as a durable session (`src/sandbox.ts`: `stageSync` of `"tool"` in the bring-up, and `daemonCommand`, started by `startDurable`) `[code-6]`. | The sandbox. The same process with the same role. | Nothing: it is the real piece. Only its delivery is a stand-in: the upload from the user's machine stands in for an install that needs no user machine. | A published build of the daemon, and a step at create that puts it on the disk. Whether that is the sandbox image (out of this work's reach, directive 5) or a fetch at create is `[unknown]`. |
| The six workspace tools (read, write, edit, search, list, run) | `mcp/workspace.ts`, inside a stdio MCP server on the user's machine; each call is one request on a stream held from that machine (`src/connection.ts`). The file imports only `node:crypto` and reaches everything through the `Channel` it is handed `[code-6]`; `test/workspace-home.test.ts` fails if that stops being true. **Needs nothing on the user's machine.** | Railway's hosted MCP server, `http` surface, beside `agent-read`, `agent-write`, `agent-edit` and `agent-bash`, which are the same pattern for a cloud agent's machine `[code-6]`. | The local MCP server stands in for the hosted one. | (1) The tools on the `http` surface for a sandbox. (2) A way for a handler that keeps nothing between requests to reach the daemon in one round trip: the held stream of 7.1 has no owner in that home, and this design's own rule is that Backboard holds no session. One exec per call is what the hosted tools do now; its cost from Backboard is unmeasured (from the user's machine on raildev, a new `/ws/exec` socket cost 1,076 ms `[measured-A]`). (3) The file hashes the server remembers between calls (`Seen` in `mcp/workspace.ts`) would have to be kept by the daemon per caller, or sent by the caller. (4) A call ends at 120 s `[code-6]`; `railway_run` allows 600 s today (`runTool` in `mcp/workspace.ts`), so its limit comes down and 7.2's "still running, read it by name" carries the rest. |
| Create, fork, status, sweep, keep (and save, down, resume) | The MCP server starts `rlocal` as a job (`startJob` in `mcp/server.ts`) and calls `src/sandbox.ts`, which sends GraphQL to raildev's Backboard and spawns `railway sandbox exec`. From the checkout it reads the plan (`.railway/railway.ts`, or the directory's link) and keeps job logs and records under `.railway/local` `[code-6]`. **Needs Backboard; and the user's directory only for the plan and its own records.** | The hosted MCP server, calling Backboard's controllers in process, as `create-sandbox` and `fork-create` do `[code-6]`. The plan is read in the sandbox from the workspace (9.3 already moves the build there). | The rlocal client stands in for hosted tools; the `raildev token` stands in for the OAuth sign-in. | `create-sandbox` for editors (it is `ssh` and `agent` only `[code-6]`); the plan computed in the sandbox with no checkout; a sweep or a bring-up longer than 120 s reported as running and read back, or served through the tasks extension the hosted server registers for two kinds of task today (the monorepo's `mcp/server.ts` line 176 `[code-6]`). |
| Seed | `src/seed.ts`, on the user's machine with the user's git: a bundle of the checkout's history plus one labelled commit of uncommitted changes, through the Files API `[code-6]`. **Needs the user's repository.** | **Work enters by `git clone` in the sandbox at create, so nothing local is needed**, when the start commit is on the remote. Where it is not (uncommitted changes, unpushed commits, a repository with no remote, a directory that is not a repository), the **Railway CLI** is the home: it makes and sends the bundle, as `src/seed.ts` does. | The bundle from the checkout stands in for a clone at create. | A clone at create for a plain sandbox: `create-sandbox` clones nothing; `fork-create` clones, but only for an environment fork, and only GitHub repositories the fork's services deploy from `[code-6]`. Other git hosts: nothing found `[unknown]`. Whether a raildev sandbox can reach a git host at all is `[unknown]`; it cannot reach raildev's own gateway `[measured-S]`. Seed time by either route is unmeasured. |
| Export | `src/export.ts`, in the attached client: the daemon writes a thin bundle, the client reads it through the Files API and fetches it into the user's local repository as refs `[code-6]`. **Needs the user's repository.** | **Work leaves by `git push` from the sandbox to the user's remote, by the daemon, on each snapshot, so nothing local is needed.** "The work is always in the user's repository" (section 2) then means the remote; a local clone gets it with `git fetch`. For a repository with no remote, the **Railway CLI** is the home. | The fetch into the local repository stands in for a push to the remote. | A push from a plain sandbox: `fork-push` refuses anything that is not an environment fork's sandbox and pushes only to the fork's own branch `[code-6]`. Whether a hosting site accepts the snapshot refs (`refs/rlocal/…`) or they must become branches is `[unknown]`. The cost of a push per generation is unmeasured. |
| Ship | `mcp/ship.ts`, on the user's machine: the user's `git` pushes the verified commit, the user's `gh` opens the pull request, `git merge-tree` predicts the merge (it spawns `git` and `gh`) `[code-6]`. **Needs the user's repository; and, to merge from door A, a way to ask the person.** | The hosted MCP server: the push runs in the sandbox, the pull request is opened through the hosting site's API (as `manage-pr` does for a cloud agent `[code-6]`), and the merge prediction runs in the sandbox's repository after a fetch of the target. The confirmation is the host's approval of the tool call, or a question the hosted server puts to the client where the client can show one (`localRunAnswer` in the monorepo's `mcp/tools/localAgent.ts` `[code-6]`). No terminal is needed. For a remote the platform cannot push to, the **Railway CLI**. | The user's own `git` and `gh` stand in for a push from the sandbox and Railway's GitHub app. | `manage-pr` for editors and for a sandbox (it is `agent` only `[code-6]`). The pull request is then opened by Railway's GitHub app, not by the user's account `[doc-6]`: a difference the user would see. The merge prediction has not been run in a sandbox. Whether T3 Code shows a server's question is `[unknown]`. |
| Door A's process: the relay | Built: `mcp/inside.ts`, the daemon's `/up`, `Connection.serve`. A tool call made in the sandbox goes up the held stream and is run by the MCP server on the user's machine `[code-6]`. **Needs a process on the user's machine and nothing else of it.** | None. The MCP server in the sandbox dials the hosted server itself, as a cloud agent's machine does today `[code-6]`. Home tools stay with the local daemon. | The relay stands in for a sandbox that reaches Backboard and its own forks by itself. | A sign-in for an MCP client in a plain sandbox: the `agent` surface accepts a cloud agent's machine token only `[code-6]`; the other way is that the user signs in there, as on any machine, by the device grant the authorization server offers `[code-6]`. It cannot be run on raildev, where a VM cannot reach the gateway `[measured-S]`: **so the relay stays the one route built.** |
| Door A's process: the port forward | Designed, not built: no code holds one `[code-6]`. The spike held it by hand with `ssh -N -L` `[measured-S]`. **Needs a process on the user's machine.** | The host's own. T3 Code's SSH launcher forwards the port itself when the environment is added through its dialog `[measured-S]`, so nothing of Railway's holds it. Where a host cannot, the **Railway CLI** holds it. | The door's process stands in for an address at which the host's window reaches the host's server. | Whether T3 Code can pair with a server at a sandbox's public domain instead of a forward is `[unknown]` (a sandbox can be created with a public domain for a port: `forkSandbox.ts` line 224 `[code-6]`). 6.1 item 4's open questions stand. |
| Door A's process: export | As "Export" above; the same code in another process. | As "Export". | As "Export". | As "Export". |
| The local-change note (7.3) | `checkoutBaseline` in `mcp/server.ts`: `git status` and file hashes in the user's directory after every tool call `[code-6]`. **Needs the user's repository.** | Only where a process of Railway's runs on the user's machine: the CLI's `railway mcp`. A hosted server cannot see the checkout and gives no note. The local-touch count is still measured by the harness. | Nothing; it is a door-B aid. | Whether `railway mcp` can add anything to a bridged result is `[unknown]`. |
| The local target (S8) | The same daemon on the user's machine, driving the user's Docker with Compose (`src/docker.ts`, `src/compose.ts`; `dockerAvailable`, checked in `mcp/server.ts`) `[code-6]`. **Needs local Docker and the user's directory.** | **The Railway CLI**, on the user's machine. No hosted server can reach either. The agent's tools for it are served by the CLI's local MCP process. | rlocal stands in for the Railway CLI. | The daemon and the local plan inside the CLI. Whether `railway mcp` can serve local tools beside the hosted ones it bridges is `[unknown]`. |
| Getting it onto a machine, and signing in | A checkout of this repository and a developer's raildev token `[code-6]`. | Hosted: one line that adds a URL, then OAuth in the browser `[code-6]`. Local pieces: the Railway CLI, installed as it is today, and `railway setup agent` `[doc-6]`. | The checkout stands in for both. | Nothing for the hosted pieces. For the local ones, the rows above. |

### 16.3 What each tool and duty needs on the user's machine

Read from this repository's `mcp/` and `src/` `[code-6]`, by function name because those files are being edited, in the workspace model (a sandbox as the target), not from
the prose above. "Nothing" means the code reaches only Backboard and the sandbox, so a hosted
server could run it as it is, given the rows of 16.2.

| Tool or duty | Needs on the user's machine | Where in the code |
|---|---|---|
| `railway_read`, `railway_search`, `railway_list`, `railway_edit`, `railway_write`, `railway_run` on a sandbox | Nothing | `mcp/workspace.ts` `fileTool`, `runTool`: requests on a `Channel` only |
| `railway_status`, `railway_check`, `railway_logs`, `railway_env`, `railway_show` on a sandbox | Nothing for the answer. The checkout for the local-change note and for records under `.railway/local`. | `mcp/server.ts` `toolStatus`, `toolCheck`, `toolLogs`; `mcp/sandboxes.ts`; `checkoutBaseline` |
| `railway_plan` | The user's directory, for `.railway/railway.ts` or the link; nothing when the plan is read from the environment or in the sandbox | `mcp/server.ts` `toolPlan`; `src/evaluate.ts`, `src/link.ts` |
| `railway_up` to a sandbox (create) | The user's repository (the seed); the user's directory (the plan, the upload of rlocal itself) | `mcp/server.ts` `startJob`; `src/sandbox.ts` `sandboxUp`; `src/seed.ts` |
| `railway_fork`, `railway_sweep`, `railway_save` | Nothing but rlocal's own records under `.railway/local` | `mcp/server.ts` `toolFork`, `toolSweep`, `toolSave`; `src/sandbox.ts` |
| `railway_down`, `keep=` | The user's repository, for the export that is verified before a destroy with `discard` | `src/export.ts` `exportForDestroy`; `src/sandbox.ts` `sandboxDestroy` |
| `railway_ship` | The user's repository, `git` and `gh`. A way to ask the person before a merge. | `mcp/ship.ts`; `mcp/server.ts` `toolShip` |
| `railway_open` | Nothing for what is built (one exec in the sandbox). A port forward for what is designed. | `mcp/open.ts`; `mcp/server.ts` `toolOpen` |
| Any tool on the local target | Local Docker and the user's directory | `src/docker.ts`, `src/compose.ts`, `src/build.ts` |
| Duty: the held connection | Nothing local: an exec stream through the public SDK | `src/connection.ts` |
| Duty: seed and import | The user's repository | `src/seed.ts` |
| Duty: export | The user's repository | `src/export.ts` |
| Duty: the relay | A running process, and nothing else | `mcp/inside.ts` `answerUp`; `Connection.serve` |
| Duty: the port forward | A running process and a local port. Not built. | none |
| Duty: the local-change note | The user's repository | `mcp/server.ts` `checkoutBaseline` |
| Duty: starting `rlocal-alive`, heartbeat | Nothing | `src/connection.ts` `startDurable` |

### 16.4 What this does not decide

- Whether the production home of door B's tools is the hosted server, with one exec per call, or
  a process on the user's machine that holds a stream (the CLI's `railway mcp`). 7.4's budget of
  one round trip per call was measured on a held stream; it has not been measured for an exec per
  call made from Backboard, and it cannot be measured on raildev in a way that says anything about
  production. This is the owner's to decide and needs a measurement first.
- Whether the snapshot refs can live on a hosting site as they are.
- Anything about the build order: sections 13 and 15 stand.

## Design review

(An independent reviewer that did not write this records here: date, what it checked against the
research and the code, objections, and whether each was resolved. Building starts when this section
shows no open objection.)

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
