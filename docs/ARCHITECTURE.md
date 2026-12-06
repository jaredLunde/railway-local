# UberSandbox architecture

This document defines the system. It is derived from the code, and every claim cites a file.
Where the code and this document disagree, one of them has a bug: fix it in the same commit
(section 13). Paths starting `src/`, `mcp/`, `test/`, `docs/`, `bin/` are in this repository
(`~/Code/railway-local`). Paths starting `packages/` are in the monorepo (`~/Code/monorepo`).
The owner's standing instructions are in `docs/DIRECTIVES.md`; history is in
`docs/ubersandbox-scope.md` and is not architecture.

## 1. What the system is

UberSandbox lets a coding agent, working in a checkout on a person's machine, run the part of
a Railway project a job needs: on that machine in Docker, or in a Railway sandbox VM on
copy-on-write forks of the environment's real volumes. The agent edits files outside; the
system syncs them in, rebuilds what changed, proves the wiring, and reports what is true.
(That the agent edits a local checkout is how it is built, not how it is meant to be: section 7
and section 10, W1.)
Production's services, variables and volumes are read and forked, never written.

The nine jobs (storyboards S1 to S9, `docs/storyboards/build.ts`):

| | Job | One line |
|---|---|---|
| S1 | Iterate | Edit, see the edit live in the sandbox, verified. |
| S2 | Verify a migration | Run a risky change against a fork of real data, a few ways. |
| S3 | Build | Bring a new piece up, read build and start failures, fix, repeat. |
| S4 | Ship | Merge; the platform deploys; the copy learns production moved. |
| S5 | Debug | Reproduce a production fault on forked data, fix it, prove the fix. |
| S6 | Review | A person reads the sandbox in the dashboard panel: architecture, changes, forks, preview, terminal. |
| S7 | Resume | Save a sandbox as a template; start again from it later with nothing to build. |
| S8 | No-IaC local | No Railway file in the checkout: plan from the linked live environment, run locally. |
| S9 | n ways | Fork a sandbox n times, run one candidate per fork, keep the one that works. |

## 2. The whole

```mermaid
flowchart TB
  subgraph UM["User's machine"]
    HOST["Agent host (T3 Code / Claude Code) + agent"]
    MCP["MCP server railway-dev (mcp/)"]
    RL["rlocal client (src/, bin/rlocal)"]
    FOL["follower process (src/watch.ts)"]
    TREE[("working tree + .railway/local records")]
    DOCK["local Docker (target local)"]
  end
  subgraph RW["Railway"]
    BB["Backboard: GraphQL, sandboxes controllers, lifecycle workflow, volume reaper"]
    HMCP["Hosted MCP server (in Backboard): the six sandbox-* workspace tools (prototype, behind a flag)"]
    PLAT["Platform: orchestrator, stacker, RBS"]
    PROD[("Environment: services, variables, volumes")]
    EDGE["Edge + tcp-proxy"]
  end
  subgraph VM["Sandbox VM (factory VM)"]
    RT["rlocal in-sandbox runtime: up, guard, router, feed"]
    CT["slice containers (Docker Compose)"]
    FORK[("forked volumes at /data/*")]
  end
  PANEL["Dashboard sandbox panel (browser)"]

  HOST -- "MCP over stdio: tools, ui:// and skill:// resources" --> MCP
  MCP -- "function imports (pinned) and bin/rlocal child processes" --> RL
  HOST -- "MCP over HTTP: sandbox-read, -search, -list, -edit, -write, -run" --> HMCP
  HMCP -- "/ws/exec running the connector: one JSON line per request to the daemon's socket" --> EDGE
  RL -- "reads/writes" --> TREE
  RL -- "docker compose" --> DOCK
  RL -- "GraphQL over HTTP (queries; sandbox mutations on raildev) and the railway CLI" --> BB
  RL -- "railway sandbox exec: tar of changed files in, rlocal commands, output back" --> EDGE
  FOL -- "same exec path, on file change" --> EDGE
  BB -- "gRPC: factory VM create/get/delete/checkpoint, forkVolumeInstance" --> PLAT
  BB -- "reads (GraphQL resolvers)" --> PROD
  PLAT -- "boots VM, mounts forks" --> VM
  PLAT -- "copy-on-write fork, source frozen briefly, never mounted" --> PROD
  EDGE -- "exec/shell WebSocket; HTTPS to router ports 8101+" --> RT
  RT -- "docker compose; nftables guard" --> CT
  CT --- FORK
  PANEL -- "GraphQL: sandbox, lineage, heartbeat, shell token" --> BB
  PANEL -- "HTTPS GET /_rlocal/state.json, changes.json; iframe preview" --> EDGE
  PANEL -- "terminal WebSocket" --> EDGE
```

ASCII fallback:

```
agent host --MCP/stdio--> MCP server --imports + bin/rlocal--> rlocal client --GraphQL + railway CLI--> Backboard
                                                               |    \--exec (tcp-proxy WS)--------------.   |gRPC
                                                               v                                        |   v
                                                 working tree, .railway/local                           | platform --CoW fork--> env volumes
                                                                                                        v   v
agent host --MCP/HTTP--> hosted MCP server (in Backboard): six sandbox-* tools --/ws/exec, connector--> edge / tcp-proxy --> the daemon's socket in the VM

dashboard panel --GraphQL--> Backboard                                              sandbox VM: rlocal runtime (guard, router, feed)
       \--HTTPS feed + iframe + terminal WS--> edge / tcp-proxy --> sandbox VM            -> containers -> forked volumes
```

What crosses each arrow:

| From → to | Protocol | Direction of data | Where |
|---|---|---|---|
| Agent host → MCP server | MCP (JSON-RPC over stdio) | tool calls in; text, structured content and the app view out | `mcp/server.ts:3249` |
| MCP server → rlocal | TypeScript imports (pinned list) and `bin/rlocal` child processes whose logs land in `.railway/local/mcp/` | arguments in; return values, log files, exit codes out | `mcp/server.ts:28`, `mcp/remote.ts:264`, `mcp/remote.ts:1494` |
| Agent host → hosted MCP server | MCP over HTTP: Railway's hosted server, the six `sandbox-*` tools behind the gate `sandboxWorkspace` (section 3.2). The production home of the workspace tools; the two rows above are its stand-ins for them | tool calls in; text out | `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspace.ts` |
| Hosted MCP server → daemon in the sandbox | An exec on tcp-proxy's `/ws/exec` whose command is the connector: one line `{ id, route, body }` in, one reply line out, to the daemon's Unix socket. One exec per call as built; one held per environment, sandbox and user when asked for | requests in; replies out | `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceTransport.ts`, `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceConnector.ts` |
| rlocal → Backboard (raildev) | GraphQL over HTTP with a bearer token from `raildev token`, internal subgraph | sandbox/checkpoint mutations; environment and sandbox queries | `src/raildev.ts:135` |
| rlocal → Backboard (railway) | `railway` CLI for sandboxes; GraphQL queries with `RAILWAY_API_TOKEN` for `--from-environment` | sandbox create/list/exec/destroy; environment read | `src/sandbox.ts:216`, `src/environment.ts:163` |
| rlocal → sandbox VM | `railway sandbox exec --id` (stdin carries a tar; stdout streams back) | files and commands in; output out | `src/sandbox.ts:311`, `src/sandbox.ts:480` |
| Backboard → platform | gRPC to the orchestrator | VM create/delete/checkpoint, volume fork/remove | `packages/backboard/src/gateways/orchestrator/factoryVms.ts`, `packages/backboard/src/gateways/orchestrator/router_legacy.ts` |
| Platform → environment volume | RBS copy-on-write clone on the source's stacker | read of the source; a short filesystem freeze | `packages/backboard/src/controllers/volumeInstance/fork.ts`, `packages/stacker/controller/volume_rbs.go` |
| MCP server → sandbox | HTTPS GET of the state feed on the sandbox's `canvas` domain | read only | `mcp/remote.ts:697` |
| MCP server → sandbox | the full state document read from its file in the sandbox (`FULL_FEED_FILE`), in one exec through rlocal, only when a start is seen failing; no token is read | read only | `mcp/remote.ts` `fullFeedOf` |
| Internet → sandbox | HTTPS at Railway's edge to the router's ports (8101 and up), one domain per public service plus `canvas` | requests in, responses out | `src/sandbox.ts:65`, `src/compose.ts:560` |
| Panel → Backboard | GraphQL (`projectSandbox`, `sandboxPanelLineage`, `sandboxHeartbeat`, `generateShellToken`, invalidation subscription) | reads; heartbeat | `packages/frontend/src/components/sandbox-panel/useSandboxPanelData.ts` |
| Panel → sandbox | HTTPS GET of the feed, no credentials, cross-origin; an iframe of each app; terminal WebSocket to tcp-proxy | read only, plus the person's own keystrokes | `packages/frontend/src/components/sandbox-panel/useRlocalFeed.ts` |

## 3. The layers

Seven layers. Each has one purpose, owns specific state and decisions, and has things it must
never do. "Runs" says where its processes execute.

### 3.1 Platform (orchestrator, stacker, runtime)

- **Purpose:** run machines and volumes.
- **Owns:** a sandbox VM's existence, state, placement, networking and deletion; volume
  assignments; the RBS volumes and their copy-on-write forks; VM checkpoints (disk images).
  `packages/backboard/src/controllers/sandboxes/CLAUDE.md` states it: "The orchestrator is the
  source of truth for sandbox records, lifecycle state, placement, networking, and deletion".
- **Never:** knows about slices, rlocal, the feed, or the agent.
- **Interface:** gRPC consumed only by Backboard (`packages/orchestrator/handlers/grpc/factory_vm.go`,
  `packages/orchestrator/handlers/grpc/router_legacy/volume_instance.go`).
- **Runs:** Railway's hosts. **Out of our hands** for this work (`docs/DIRECTIVES.md`, item 5).

### 3.2 Backboard

- **Purpose:** the API and the record of who owns what: authorise, create, fork, checkpoint,
  exec and destroy sandboxes, and make sure every volume fork is eventually removed.
- **Owns:**
  - `Sandbox` rows: identity, environment, owner, origin (including `sourceSandboxId`), tombstone.
    No VM state (`packages/backboard/prisma/schema.prisma`, model `Sandbox`).
  - `SandboxVolume` rows: one per fork, written before the fork is made, closed only when the
    fork is proven gone (`packages/backboard/src/controllers/sandboxes/volumes.ts`).
  - `SandboxCheckpoint` rows: the registry of named checkpoints and built templates
    (`packages/backboard/src/controllers/sandboxes/checkpoint.ts`). A row existing means bootable.
  - The idle timer and teardown of each sandbox (Temporal workflow
    `packages/backboard/src/temporal/workflows/sandbox-lifecycle/index.ts`).
  - The reaper of unowned forks, every fifteen minutes
    (`packages/backboard/src/temporal/workflows/sandbox-volume-reaper/index.ts`).
  - Authorisation (environment-scoped), plan limits, the decision that a fork source is valid
    (same environment, RBS backend, READY).
  - **The hosted workspace tools**, the production home of the six workspace tools (decision
    production-home-3, `docs/decisions.md`; design `docs/design/workspace.md` 16.0):
    `sandbox-read`, `sandbox-search`, `sandbox-list`, `sandbox-edit`, `sandbox-write`,
    `sandbox-run` on the hosted MCP server (`packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspace.ts`). A call is authorised, extends the sandbox's
    lifetime (`extendSandboxLifetimeSoon`), and is one request with a new id to the daemon in
    the sandbox (3.3), which does the work; the tool owns the words of the answer and nothing
    else. **Built, as a prototype:** on the monorepo's branch `jared/road-to-glory`
    (`97c39b5619`), behind a flag (`isLocalAgentExpressEnabled`), unit-tested
    (`packages/backboard/tests/handlers/http/routes/mcp/tools/sandboxWorkspace.test.ts`).
    **Run live once, on raildev, by the hosted tools' owner** (the monorepo's `bb993a9aaa`,
    `packages/backboard/scripts/sandbox/workspace-tools-live.md`, read; not re-run): fifteen
    checks passed against Backboard at `97c39b5619` (the held stream as default, search, each
    refusal with no hash printed, all or none, the edit with no hash refused before any
    request, one edit sent twice applied once, the hash chain, the counted session started
    again by one read). **Not proven there, four:** a drop of the held stream in the middle
    of an edit and in the middle of a run, a command over 90 s read back by its name, and
    the idle close. Its times were taken on an overloaded host and show only that a call
    returned. At that commit: the held stream is the default; an edit of a file
    that exists is refused without the hash its caller read, and a refusal prints no hash
    (W8); a call with no answer says it is not known whether it was carried out; a reply that
    says the sandbox's counted session has ended starts it.
- **Never:** stores VM state on a row; deletes a `SandboxVolume` row (it closes it); closes a
  fork row on a remove that "merely did not fail"; removes a fork under a machine that may be
  running; knows anything about slices, the feed or the guard, or anything of rlocal but the
  three facts of "The crossing" below. (A search of `packages/backboard/src` for the feed path
  and the guard's table finds nothing; rlocal's state directory is named in one file, the
  connector.)
- **Holds no session; it may hold a stream.** Nothing an answer depends on lives in a Backboard
  process: the generation, the hashes, the replies kept by request id and the work in hand are
  the daemon's (3.3). A held stream is a saving, never a fact. The test: kill any Backboard
  process, or close any stream, between two calls or under one; the next call, through any
  process, answers as it would have, and nothing is done twice. Where that does not hold yet:
  W25, section 8.
- **Interface (GraphQL, `packages/backboard/src/graphql/v2/schema/sandbox.ts`):** queries
  `sandbox`, `sandboxes`, `sandboxSessions`, `sandboxCheckpoints`, `sandboxTemplateBuild`;
  mutations `sandboxCreate` (input carries `volumes`, `sourceSandboxId`, `template`,
  `publicDomains`, `networkIsolation`, `resources`), `sandboxDestroy`, `sandboxHeartbeat`,
  `sandboxExec` (deprecated in favour of the CLI/SDK exec), `sandboxCheckpointCreate`,
  `sandboxCheckpointRename`, `sandboxCheckpointDelete`, `sandboxTemplateBuild`; subscription
  `sandboxInvalidation`; `generateShellToken` (kind `sandbox`) for exec and terminal sessions.
- **The crossing.** The hosted tools are the one place Backboard knows rlocal. They depend on
  three facts, each owned elsewhere; a change is made at the owner and here in step.

  | Fact | Owner | Backboard's copy |
  |---|---|---|
  | The daemon's routes and their bodies (`/read`, `/search`, `/list`, `/edit`, `/run`), and the reply line (`id`, `status`, `reply`; `session`) | 3.3: `src/workspace-server.ts`; the line, `relay` in `src/apply-client.ts` | `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspace.ts` (the requests), `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceConnector.ts` (the line) |
  | Where a sandbox records its daemon's socket: `.railway/local/apply-server.json` in the project's directory under `/work` | 3.3 for the file (`SERVER_FILE`, `src/apply-client.ts:34`); 3.4 for `/work` (`WORK_DIR`, `src/sandbox.ts`) | `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceConnector.ts` |
  | The command of the sandbox's counted session (`rlocal up --serve --durable` in the project's directory) and the mark that it runs (`ALIVE_FILE`) | 3.4: `sessionCommand` in `src/connection.ts`; 3.3: `src/alive.ts` | a second `sessionCommand`, in the connector |

  The copies are duplicates; nothing compares them (section 13, item 7). The connector is
  Backboard's own script, run in the sandbox by `node -e`; it is not rlocal's relay.
- **Asks of the sandbox, pinned.** The hosted tools open `/ws/exec`, ephemeral, with the
  connector as its command (`packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceTransport.ts`; held: closed after five idle minutes, reopened once under
  the same request id), and nothing else: no file transfer, no shell, no second command. One
  more: a durable exec that starts the counted session.
- **Depends on:** the platform (gRPC), Postgres, Temporal, tcp-proxy for exec
  (`packages/backboard/src/gateways/tcpProxy/exec.ts`).
- **Runs:** Backboard's API pods and Temporal workers. On raildev: the developer's machine.

### 3.3 rlocal planner and local runner

- **Purpose:** turn a Railway project (an IaC file, a live environment, or both) into a plan,
  images and a Compose project, and run it with Docker on the machine it is invoked on.
- **Owns:**
  - The plan: which services exist, how they reference each other, and **the slice** (which
    services run, which are off, which images, mounts and attachments). Decided in
    `src/plan.ts` (`planLocal`), from flags parsed in `src/cli.ts`; remembered in
    `.railway/local/state.json` (`src/state.ts`).
  - Builds (`src/build.ts`, Railpack or a Dockerfile) and the choice to run a deployed image
    instead (`src/images.ts`).
  - The Compose rendering, the router's Caddyfile and the three start waves (data, pre-deploy,
    services) (`src/compose.ts`, `src/cli.ts:1607`).
  - Generated secrets and host ports for a checkout (`src/state.ts`).
  - Reading a live environment and comparing it with the file (`src/environment.ts`,
    `src/link.ts`, `src/drift.ts`).
  - `rlocal check`: proof of references, routes, health and isolation (`src/check.ts`).
  - The apply server: one detached `rlocal up --serve` process per running project, asked over
    a Unix socket to re-apply, so an edit does not start a new rlocal (`src/cli.ts:790`,
    `src/apply-client.ts:34`; `bin/rlocal` sends `up --reapply` to it first).
  - The workspace core's first pieces (`src/workspace.ts`; design `docs/design/workspace.md` 4.2 and 7.2), built
    beside the old path and called by nothing of it yet: the per-directory watcher and the generation, the flush
    barrier, `edit` as compare-and-replace on content hash, read; and its request side (`src/workspace-server.ts`): builds
    coalesced on the latest generation, `applied`, the barrier, and the routes `/read`, `/edit`, `/list`, `/search`,
    `/run`, `/wait`, `/git` (the repository's own facts, outside the barrier) served on the apply server's socket,
    with replies kept by request id (`answerHttp`). `src/apply-client.ts --relay` is the one-line-in, one-line-out
    relay a held stream runs; while it runs it holds `/attach` open on the daemon, which is what "a client is
    attached" means, and a request the daemon sends UP to that client (`POST /up`, design 6.3) leaves on the relay's
    output as `{ up, route, body }` and is answered on its input as `{ up, status, reply }` (the other end is
    `Connection.serve`, `src/connection.ts`). In a sandbox the daemon installs the platform's teardown prepare
    (`/etc/sandbox/pre-teardown`, `src/teardown.ts`: snapshot, force-remove the workload containers, sync, each
    under its own limit; then, with what is left of 26 s, the save's manifest by the client's shell, so a prepared
    capture is not read as a crash image: an earlier save's manifest is removed first, and a prepare cut anywhere
    leaves none, and so does one whose containers or sync step failed: nothing is vouched for, and paused containers
    are killed before removal; `c00cb7c`, `689b5fe`, unit, and once live under the freeze). The daemon starts no container it found on the disk unless the lock is
    open and this process has installed the guard and read it back (`guardGate`, `src/isolation.ts`; `/state.notStarted`
    says what was left and why; `0b382d0`. The guard is installed and read back once at the daemon's own start, before
    the core starts, and the gate only reads that answer, which `/state.guard` says; a guard that could not be installed is asked again by the daemon (10 s apart for a
    minute, then each minute) and the first that holds releases what was held (`guardAtStart`; decision
    guard-at-start; the retry and the release measured live in the third slot; `/state.guard` is the kernel's table as read when asked, the daemon's last own install beside it, decision guard-state-reads-the-table, `23a8fa5`, unit only). What the gate held is kept in `not-started.json`, asked again every 30 s and taken as due by a successor; `e7f683e`;
    measured live, `test/reports/seal-freeze-live.json`). A procedure that leaves the services to its caller's own `up` (`start: false`) ends open and not ready: `/wait` and `/run` are refused with the reason until that `up` tells the daemon it ended (`POST /started`), the services are found up, or one linger has passed (decision not-ready-until-the-callers-up-ends; found live, `23a8fa5`, unit only). Ready after a thaw is each container's own health command, run by the daemon; `/state.health` says while Docker's word is behind it (decision ready-after-thaw-is-own-probe; measured live, the wording `23a8fa5`, unit only). The ready procedure takes what the copy's data is from its
    caller or reads it from the disk, never a constant, and clears once-claims whenever it is fresh (`dataFromDisk`;
    decision ready-says-data; `4b05450`, unit only; when the disk cannot say, the data is `unknown` and once-claims
    stand, and a daemon names its sandbox in a manifest that names none at its first start, unless the settle mark
    names another: then it comes up preparing; decision ready-data-unknown, `30c42d6`, unit only); `POST /saved` has the daemon name its sandbox in its own
    manifest before an unsealed save. `POST /hold` and `/release` keep builds and applies from starting over an
    automatic save's capture (edits are answered at once, a `/run` is not refused, it lifts by itself in 60 s at
    most; asked again by its holder it is renewed whatever has queued; `9cb5b40`, `5243c5d`, unit only). A seal says what it waits for (`/state.sealing`) and its wait is bounded
    (`dd07fd2`, unit only). `/state.services` gives the generation each routed service's live replicas run; the
    router's hold judges a change by the build contexts of the plan last applied, and a change to the project's
    definition holds every service (`rebuiltBy`, `src/watch.ts`; unit only). The settle also checks a home's
    live-written state on every copy (two SQLite databases by SQLite's own integrity check with the -wal beside
    them, `.claude.json` parses or its newest backup that does, a `.jsonl`'s cut last line; `e6dcd73`, unit only).
    **The settle** (decisions copy-settle and copy-settle-2; design 5.2): one idempotent step that clears what a
    copied disk carried that can act or hold by itself (the hold, the host's registration, the pids of runs in
    flight on the source, a dead session pid) and, for each host in the host list, that host's carried identity
    and in-flight turns, then marks the disk with this sandbox's id. The host list is `src/hosts.ts`: the one
    place in `src/` that names a host, and the owner of a copy's carried host identity and its mark. **Every copy gets a
    new host identity, a resume included** (decision copy-identity): the step never needs to know which kind of
    copy the disk is, and `continues` in a resumed copy's record is a fact that decides nothing. **Built**
    (`a0b30df` and `dea8f64`, read in the code and unit-tested in `test/workspace.test.ts`; no live run is
    recorded in this document's sources): the step (`settleCopy` in `src/hosts.ts`) at the daemon's own
    start before it listens and first in ready (`src/workspace-server.ts`), and as a command with no daemon
    (`src/settle.ts`, which reads the sandbox's id from the seed record when the shell has none); the mark
    (`.railway/local/workspace/settled-for`, one line, the sandbox's id); the restore with no `/host` (a tender
    finds a listed host's server among the processes); the host's version read at the settle; every
    host-specific time in the host's entry. **A settle that fails fails the copy** (`dea8f64`): the copy is
    `failed`, and `/state` says so under `carried` (`failed`, and `claimed: false`). `carried` also names each
    host left unsettled and why (`unsettled[].why`) and, for each restore, whether the host's recovery or the
    entry's bound ended its wait (`restored[].by`). The login files written by `railway_open` begin with the
    line that runs the settle command (`settleShellLine`, 3.6; `5527531`). **Not claimed** (design 5.2):
    a host started through no login shell before any daemon started there; a host found already running on a
    copy when the step first runs (left unsettled, and said so in `/state`); a sandbox rlocal did not make; a
    host or version with no entry. "A copy that is preparing or failed runs nothing" is true of the daemon's own
    routes and services and does not bind a host's launcher. **Decided** (decisions long-think and long-think-2; design 4.6), **and built in part at `a0b30df`**: a turn in
    flight in a listed host whose server is found running is work in hand, read by the daemon from that host's own
    state through the same list, for two hours from the turn's request and no longer (the bound is the host's
    entry's: `turnMaxMs` in `src/hosts.ts`, two hours since `dea8f64`; it was six at `a0b30df`); an open host with nothing in flight is not work, and a carried run on a copy is not. Only a durable
    exec started from outside is counted by the platform's reaper: the client that opens a sandbox for a host
    starts the counted session there (built for `railway_open`, 3.6); the daemon tells a client whose stream is open when there is work and no session (today that client is door
    A's door). **Built at both ends, unit-tested against each other, not run live**: the daemon sends one line
    up each open stream, `{ up, route: "/session", body: { session: false, work } }`, at most every 30 s while
    it stays true (`tellSession` in `src/workspace-server.ts`, `dea8f64`), and the connection answers it by
    starting the session (`src/connection.ts`, `04823ae`). `/state` says how many streams are open (`clients`)
    and what was asked and answered (`sessionAsks`). Every
    reply to a request from outside says when no session runs (built, `a0b30df`), and for a client with no
    open stream that reply is all there is. **An edit's refusal is the daemon's own sentence**: every refusal
    carries its whole wording in `refused.message` (`src/workspace.ts`, `dea8f64`), and `railway-dev` prints
    it as given (`5527531`); whether the hosted tools print it was not read. A turn started where the session has ended and no outside client is attached is not claimed. Started in a sandbox as `up --serve --durable`, the process a client starts is the
    sandbox's one counted session (`src/alive.ts`): it starts the daemon detached and exits when the daemon has
    reported no work in hand for one linger (design 4.6). **A daemon whose own source has changed starts its
    replacement itself and serves until that one tells it to go** (`9950aa0`; before it, on the local target,
    nothing started another until the next `rlocal up`). Proven live once on the local target, by the daemon's
    owner (reported in `docs/speed/loop.md` at `2a1d98e`; the log, read, is in that session's scratchpad under
    `loop2/s8-proof2.log` and is in no commit): the recorded daemon's pid changed 13 s after a source save, and
    a check 121 s after it was answered in 786 ms. It follows the router's access log (`followLogs`, `src/docker.ts`; `routerLogName`,
    `src/compose.ts`) to say on `/wait` and `/run` which 5xx answers the router gave since the live generation
    (`seen`) and to count stale reads from the router's side. The daemon builds
    each generation itself and `up` starts no follower (the default; `RLOCAL_WORKSPACE=0` is the old path, until it is deleted). On that path the router holds a request to a local route on the daemon's answer
    (`src/compose.ts` `caddyfile`, `forward_auth` to the port in `.railway/local/hold-port`, where the daemon serves
    `GET /hold` only). **The daemon at HEAD, in its own words** (numbers and runs: `docs/speed/loop.md`
    section 13). *A carried container that is down is never trusted:* before an apply's first wave, a workload
    service whose every container exited non-zero or is dead has those containers removed and its wave creates them
    (`untrusted`, `src/compose.ts`); a replica down beside one that runs is left to Compose. *A container's own check
    comes before Docker's word:* Docker's health state is as old as its last check (ten seconds once healthy), so
    the health hold after a thaw (`healthBack`, `src/docker.ts`), the apply's follower and `rlocal check` run the
    container's own check (`ownCheckPasses`) before they believe `unhealthy`. *The health probe:* one process per
    check, its tool found once per container (`probeTest`, `src/compose.ts`: bash's `/dev/tcp`, then curl, wget,
    bun, node, python3), still an HTTP 2xx on the health path; Docker asks every 10 s once healthy and every
    500 ms, 1 s or 2 s while starting, by the machine's CPUs (`healthStartIntervalMs`); the follower paces its own
    asking by what an asking cost (`nextProbeDelay`). *A seal survives the daemon's replacement:* the lock is on
    disk (`lock.json`), a daemon from newer code reads it before it listens, and a daemon is never replaced while it
    is `sealing`. *The freezing seal* is the default (`docs/decisions.md` "seal-freeze-3"; `RLOCAL_SEAL=stop` is the
    switch back, and one `/seal` may say its own `kind`): apps paused, each store's durable command, stores paused
    (`freezeWorkload`); if a store's command fails the whole workload is stopped cleanly instead and `/state` says so
    (`sealFellBack`). *A copy is made ready before anything is applied to it:* a seal writes the manifest with the
    sandbox's id, so a disk started elsewhere (a fork, a restore, a start from a named save) comes up `preparing`
    and serves nothing until `/ready` has run; the client asks for it on each of those starts, and an `rlocal up`
    that finds `preparing` at step 0 asks for it itself (`upOnLock`, `src/apply-client.ts`; `readyBeforeUp`,
    `src/cli.ts`), waits on a procedure in hand, and refuses a `failed`, `sealed` or `closing` workspace in one
    line. An automatic template is not sealed, has no manifest, and comes up open. *A record on a copied disk names
    another machine's process:* a daemon record is believed only when something answers on its socket as this
    daemon (`/identity`), and `alive.pid` names its sandbox. *In `ps`* the counted session is `rlocal-session …` and
    the daemon `rlocal-daemon …` (`serveTitle`, `src/alive.ts`). *`/state` also says:* `orphanedTurns` (a host's
    turn in flight with no server of that host running: nothing carries it out; never a turn that was in flight
    when the save this copy came from was taken: a seal and `/saved` record those in `turns-at-save.json`, and the
    copy's settle says once that they ended on the source), `homeFit` (a machine under 3,000 MB with a host
    registered, its size named from `/work/.rlocal/size.json` when that is there; `5243c5d`, unit only), `machine` while a build is in hand, and `loop.blocks` (each synchronous child process
    that held the daemon 100 ms or more). *At rest nothing of the daemon's starts a process on a short period:* the
    process table is read from `/proc`, Docker is asked for the project once a minute, and the state feed asks
    Docker and the kernel every 30 s and turns every 10 s.
- **Never:** sends a mutation to an environment's API (`src/environment.ts` holds queries only);
  writes the Railway CLI's config (`src/link.ts` reads it); prints a secret value without
  `--show-values`; starts a container on a Railway private network without the guard.
- **Interface:** the CLI, `bin/rlocal` → `src/cli.ts`: `up`, `plan`, `status`, `check`, `env`,
  `logs`, `run`, `down`, `link`, `unlink`, `drift`. Machine-readable forms: `--json` on plan,
  env, check, status, drift; `--events` (one JSON line per stage, `src/progress.ts`).
- **Depends on:** Docker with Compose; the `railway` SDK package to evaluate the IaC file
  (`src/evaluate.ts`); a Railway API for `--from-environment` only.
- **Runs:** wherever `rlocal up` is invoked: the user's machine (target local) **and inside the
  sandbox VM** (target sandbox). It is the same code; the sandbox gets a synced copy at
  `/opt/rlocal` (`src/sandbox.ts:60`).

### 3.4 rlocal sandbox client and follower

- **Purpose:** put a project into a sandbox VM and keep it following the working tree.
- **Owns:**
  - The checkout's pointer to its sandbox and forks: `.railway/local/sandbox.json` (target
    railway) or `.railway/local/sandbox.raildev.json` (`src/sandbox.ts:232`), written under a
    directory lock (`src/sandbox.ts:259`).
  - What was last synced to each sandbox (`sandbox.raildev.sync.json`, `src/sandbox.ts:888`)
    and the rules for what may be synced (`src/sync.ts`): never rlocal's state, dependencies,
    ignored files, secret-named files or the agent's configuration.
  - The request it sends to the platform: size, domains, which environment volumes to fork,
    fork source, template name (`src/raildev.ts:342`, `sandboxCreateInput`).
  - The template's description (slice, volumes, sync manifest): one copy on the template's
    disk, one in `.railway/local/templates.raildev.json` (`src/sandbox.ts:154`).
  - The follower: one detached process per project and place that syncs changed files and
    re-applies (`src/watch.ts`); the apply lock that serialises it with `sandbox up`
    (`src/watch.ts:295`).
  - On raildev only: the throwaway project it creates and its ledger (`src/raildev.ts:173`).
  - **On the workspace path** (the default; `RLOCAL_WORKSPACE=0` runs the old path beside it until that is
    deleted; `workspacePath` in `src/sandbox.ts`; target `railway` has no such path and is refused, `noWorkspaceRefusal`):
    - No follower: `rlocal sandbox up` starts none on this path and stops one an earlier start
      left for the sandbox (`src/cli.ts`); the sandbox's daemon watches the workspace.
    - The held connection to a sandbox's daemon (`src/connection.ts`): one exec stream per
      sandbox through the public SDK (`railway`), whose command is the daemon's relay; requests
      carry ids, are pipelined, and are resent under the same ids on a new stream. The same
      file holds the three other things the SDK is asked for: starting the daemon as a durable
      session (`startDurable`: the session, not a stream, is what keeps the sandbox alive), one
      ephemeral exec (`execOnce`), and bulk through the Files API (`uploadFile`,
      `downloadFile`). The SDK is aimed at raildev by `streamOptions` in `src/raildev.ts`,
      which also makes the process trust the system's certificate store
      (`trustSystemCertificates`). The SDK mints its own shell-session tokens at that
      endpoint; no GraphQL document for that is in `src/`. For the six workspace tools this
      connection is a stand-in: their production home holds the stream in Backboard (3.2).
    - Code in (`src/seed.ts`): the seed of a sandbox's workspace, made on the user's machine
      as a git bundle (the history of their commit, then their uncommitted work as one commit
      labelled `rlocal: uncommitted at seed`, untracked secret-named files left out and
      named), and the shell the sandbox runs to check, fetch and check it out on a branch
      named for the sandbox. Once, at create; there is no re-seed. The project is not synced.
    - Work out (`src/export.ts`): the sandbox's branches and work-in-progress snapshots
      fetched into the repository it was seeded from, as refs with no remote
      (`refs/remotes/rlocal-<id8>/<branch>`, `refs/rlocal/<id8>/wip|old|seed`), one exporter
      per repository (`rlocal-export.lock` in its git directory). Those refs are the only
      record of what was exported.
    - The name asked of the platform at create (`Sandbox.name`, also the workspace's branch)
      and `captureOnTeardown`; `discard` on a destroy only after `exportForDestroy` verified
      the work complete in the user's repository (`destroyBox` in `src/sandbox.ts`).
    - A fork's order of events (`sandboxFork`): the base's daemon seals (`/seal`), ONE fork is
      taken of the base, the base is unsealed, the other forks asked for are taken from that
      first fork before anything starts in it, and each fork's daemon runs the ready
      procedure (`/ready`) before `rlocal up` starts there (`untilOpen`). The old path's hold
      and release (`src/isolation.ts`) are not used on this path. Keep-one records the kept
      fork as home (`Saved.home`, a pointer).
    - Resume by name (`chooseResume`): a running sandbox of that name, else the platform's
      capture or save of one (`listCaptures` in `src/raildev.ts`), else the refs it exported
      into this repository.
- **Never:** decides whether a sandbox exists (it asks: `src/sandbox.ts:1046` refuses to forget
  a sandbox the platform could not be asked about); forks, mounts or removes a volume itself;
  talks to the orchestrator or a stacker; sends a mutation to anything but raildev
  (`src/raildev.ts:50`); hands a secret value to a caller (credentials are reported by name,
  `src/sandbox.ts:1156`).
- **Interface:** `rlocal sandbox up | fork | save | templates | exec | sh | status | destroy`
  (`src/cli.ts:232`); the functions the MCP server imports (section 3.6).
- **Depends on:** Backboard (GraphQL on raildev; the `railway` CLI on both targets for exec and,
  on target railway, for create/list/destroy); layer 3.3 for the plan.
- **Runs:** the user's machine.

### 3.5 rlocal in-sandbox runtime

- **Purpose:** inside the VM, keep the slice isolated from the environment, reachable from
  outside, and describable.
- **Owns:**
  - **The isolation guard:** nftables table `inet rlocal_guard`, rejecting new connections from
    the machine and every container to the private network's ranges (`src/isolation.ts`). It is
    installed by `rlocal up` before anything else starts (`src/cli.ts:1487`) and exists only in
    the guest's kernel. The install and the read-back from the kernel are awaited processes (`ensureGuard`
    is async): the apply waits for both before it builds or starts anything, and the daemon answers meanwhile. With it, the resolvers given to every container so private names do not
    resolve (`src/compose.ts:119`).
  - **The router:** a Caddy container that maps each published domain's port to a service,
    serves the canvas site, and rewrites frame headers so only the dashboard may frame the
    sandbox's addresses (`src/compose.ts`, `src/preview-headers.ts`).
  - **The state feed:** `/_rlocal/state.json` and `/_rlocal/changes.json`, files under
    `.railway/local/router/site/_rlocal/` served by the router; written only by
    `src/state-feed.ts`, kept fresh by a detached refresher process.
  - The sandbox's own generated secrets and its copy of the environment snapshot, under
    `/work/<slug>/.railway/local/`, which a sync never replaces (`src/sandbox.ts:936`).
- **Never:** puts a variable's value in the feed (`src/state-feed.ts:668`); lets the feed fail a
  command; starts a workload container before the guard; reaches the environment's services
  unless `--attach-private-network` names them.
- **Interface:** the two feed documents (`kind: "rlocal.state"` and `"rlocal.changes"`,
  `version: 1`); the router's HTTPS ports; the request header `X-Rlocal-Headers: app` that asks
  for an app's own headers; every 3.3 command, run through exec.
- **Depends on:** layer 3.3 (it is the same `rlocal up`), Docker and nftables in the VM image.
- **Runs:** the sandbox VM.

### 3.6 MCP server `railway-dev`

- **Purpose:** the agent's interface: turn tool calls into rlocal calls and say back, in words
  an agent can repeat to a person, what is true.
- **Owns:** the tool schemas and wording; the app view (`mcp/app/canvas.html`, design in
  `mcp/app/DESIGN.md`); the skill (`mcp/skill/railway/SKILL.md`); long-running job records
  under `.railway/local/mcp/` (job, fork progress, sweep results, last target); the sweep
  (dealing candidates to forks and reading verdicts, `mcp/fanout.ts`); scrubbing of secrets
  from everything it returns (`mcp/model.ts:1159`).
- **Never:** plans, builds or decides a slice itself; talks to Backboard or the platform with a
  client of its own; creates or destroys a sandbox other than through rlocal; returns a secret;
  calls a start that did not finish "ready"; writes to stdout anything but the protocol.
- **Interface:** twelve tools, `railway_plan`, `railway_up`, `railway_status`, `railway_check`,
  `railway_show`, `railway_fork`, `railway_sweep`, `railway_save`, `railway_logs`,
  `railway_env`, `railway_run`, `railway_down` (`mcp/server.ts:128`); resources
  `ui://railway-dev/canvas.html` and `skill://railway/…`.
- **Beside them, unless the server is started with `RAILWAY_MCP_WORKSPACE=0`** (the workspace
  path of `docs/design/workspace.md`, the default; the old one stays behind that `0` until it is deleted): the
  workspace tools `railway_read`, `railway_search`, `railway_list`, `railway_edit`,
  `railway_write`, plus `railway_open` and `railway_ship`, and `railway_run` with `where`, `edits`,
  `check`, `once`, `rerun`. Each is one request to the workspace's daemon and one reply
  (`mcp/workspace.ts`: the requests, the words, no transport). The channel to the daemon is
  handed in by a test (`setWorkspaceChannels` in `mcp/server.ts`). `mcp/workspace.ts` imports nothing from `src/`. For the local target the channel is
  the daemon on this machine, reached on its Unix socket through `requestServer`
  (`src/apply-client.ts`, a pinned entry point), one request with an id per call; `railway_up`
  in workspace mode starts that daemon building by itself (it passes its own mode on as `RLOCAL_WORKSPACE`, `1` or `0`). For a sandbox
  the channel is the held connection to its daemon, `connectionTo` (`src/connection.ts`, a
  pinned entry point; `mcp/sandboxes.ts` `channelOf`): one stream per sandbox per process, one
  round trip per call. `mcp/` adds to each reply only what it knows and the daemon does not:
  the platform's name for the sandbox and the fork's label, and nothing else: the hash on
  an edit is the agent's argument, as in the hosted tools (W8; `2850922`). **The six here are stand-ins:**
  by decision production-home-3 the production home of read, search, list, edit, write and run
  is the hosted MCP server (3.2), which asks the same daemon the same routes.
  - **Any sandbox of the environment, by name or id** (`mcp/sandboxes.ts`): `sandbox=` on the
    six tools, `railway_status`, `railway_check`, `railway_open` and `railway_ship` is looked up
    among the environment's live sandboxes (`liveSandboxes`: the platform's `Sandbox.name`,
    lineage by `sourceSandboxId`), not in this checkout's record. Where a sandbox this checkout did
    not start keeps its workspace is read from that sandbox's own seed record (`attachById`: the id is already held, so the platform's list is not asked again),
    not taken from this checkout's project name. `sandbox=` on `railway_logs`, `railway_env` and
    `railway_show` reaches any of them (one exec, or its daemon's answer); on `railway_save`,
    `railway_sweep` and `railway_down` it names this checkout's base or one of
    its forks, and a sandbox this checkout did not start is refused with the way to point the
    checkout at it (they act through rlocal's record, as 3.6 "Never" requires); `railway_fork`
    refuses `sandbox=` in words (`forkNamedRefusal`), since it forks the home and nothing else.
    `railway_check` by name runs in that sandbox's daemon (`/run` with `check`) and says the same
    verdict line as at home (`checkVerdict`); its pages are built from the domains the platform
    lists, and only for services in the sandbox's slice, read from its own state document
    (`pagesInSlice`): one left out by design is listed as not in this sandbox, never as a failure. `railway_status` with nothing
    running here lists them, each asked what it is doing (`/state` on its daemon); a daemon that
    answers and does not serve is said to answer, with its lock's own word (`lockedWords` in
    `mcp/workspace.ts`), never to be "not answering".
  - **What a waiting `railway_status` returns on** (`mcp/remote.ts` `settle`): nothing pending,
    the deadline, a fork newly failed, a failure the feed shows in two differing writes
    (`failingStep`; not again for one already told), or a start gone quiet (`quietOf`: nothing
    heard for 120 s after the builds, 600 s during one, counted from the feed's last write and
    the client's own run of "nothing from rlocal up" lines). A sandbox that answers neither an
    exec nor its addresses is one fact, with what is saved and what the person can do
    (`Unreachable`, `sandboxSilence` in `mcp/server.ts`); an exec that is safe twice is tried
    twice (`SAFE_TWICE`: the prepare, logs, looks, the feed read, the check; never a run or an
    edit). No tool answers with a raw exception: `callTool` turns one into words
    (`failureWords`, `otherCopyWords`).
  - **The same server inside a sandbox** (`mcp/inside.ts`; design 6.3): home is the sandbox it
    runs in (the local daemon); a call that names a fork or another sandbox, and the client's
    own work (`railway_fork`, `_sweep`, `_save`, `_down`, `_up`, `_ship`, `_open`), is relayed:
    one `POST /up { route: "/tool", body: { tool, arguments } }` to the local daemon, which
    sends it up the stream the attached client already holds; that client's handler
    (`connectionTo(…).serve`, set by `mcp/inside.ts` `holdRelay` from `mcp/server.ts`
    `attachRelay`) runs the same `callTool` with the caller's sandbox id and returns its result.
    The connection keeps its own stream open while it serves; detaching closes it
    (`disconnect`). `mcp/` holds no carrier of its own. The skill it serves there is the same
    skill with the passages about where the code is rewritten for that home
    (`mcp/skill-inside.ts`: a rewrite of `mcp/skill/railway/SKILL.md`, not a second copy).
  - **`railway_ship`** (`mcp/ship.ts`): the person's own git on the person's repository, after
    one export by rlocal's exporter (`sandboxExport`, `loadForSandbox`: pinned). It ships the
    commit the last passing check recorded, and the record is the sandbox's daemon's alone:
    every check of a sandbox is run by that daemon (`/run` with `check: true`) and `/git`
    returns what it recorded. This server tells the daemon nothing about what passed. Its file
    (`.railway/local/mcp/verified-<id8>.json`) is a copy of the daemon's record, read only when
    the sandbox cannot be asked, and the answer says that is what it is. After a merge its result says
    what the merge set off, as known and how (`readAfterMerge`, `describeAfterMerge`): the
    remote's own lines from the push, bounded; for a remote on this machine, whether a receive
    hook ran inside the push; for a GitHub remote, the deployments GitHub lists for the merged
    commit, read with the person's gh and waited for within a bound; otherwise UNKNOWN, never
    "nothing was deployed". It starts no deployment and asks the platform nothing (I11). The
    merge's push is bounded by the remote's silence (120 s) and never stopped (`pushWatched`).
    The result ends with the three things to tell the person (`closingLines`) and production's
    public addresses as far as they are known without an API client (`productionAddresses`: the
    Railway file's domains, the environment's record on disk; `addressesIn`: the remote's lines).
  - **`railway_open`** (`mcp/open.ts`): one exec that prepares the sandbox for the host (the
    `.profile` guard, this server installed and registered for the agent inside, the hand-over
    note); adding the environment in the host is the person's step. The server is judged by being
    started there once and answering `initialize` and `tools/list` (`probeSource`, bounded by
    20 s of silence and 60 s in all), not by its dependency's directory existing: one that does
    not answer is reinstalled once from clean and asked again (`serverStepScript`), and is
    registered only when it answers (`registerStepScript`); a server that still fails is said in
    one line with its own error, never "done", and a registration already there is called stale.
    What the daemon says of the sandbox as an agent's home leads the result, here and in
    `railway_status` (`describeHome`: `/state`'s `orphanedTurns`, `homeFit`, a lock that is not
    serving, `loop.blocks` of a second or more). A copy is never offered a local port an earlier
    identity was opened on (`chooseDoorPort`, the record in `~/.cache/railway-local/doors.json`;
    enforced where the door is opened, `test/door-a/door.ts`). It does not start the host's server (the host's own
    launcher does) and removes nothing of a host's state (`f1ab050`). It writes the login-file lines a host's
    launcher meets (first the settle's own line, `settleShellLine` of `src/settle.ts`, a pinned entry point, since `5527531`; then two variables and the guard), says of every copy, a resume included, that the host takes it for a new environment (`d657d4f`), and starts the sandbox's counted session from
    outside where none runs (`ensureSession`, through `startSession`, a pinned entry point).
  - **What changed** (`mcp/changes.ts`): branch, commit, base and uncommitted changes read from
    the workspace's own git by one `/git` request to its daemon, outside the build barrier; no
    checkout on this machine is read.
- **Two wordings, one per path, until the old path is deleted.** In workspace mode the server's
  instructions, tool descriptions, status lines and skill (`mcp/skill/`) say the workspace
  model: the sandbox is the workspace and the code is edited there. With workspace mode off they
  say what the old path does, from `mcp/words-local-edit.ts` and `mcp/skill-local-edit/`, which
  hold every sentence about editing a checkout and are deleted with that path.
- **Reaches rlocal only through:** `bin/rlocal` as a child process, and these imports, pinned by
  `test/architecture.test.ts`:

  | Module | Values |
  |---|---|
  | `src/load.ts`, `src/check.ts`, `src/diff.ts` | `load`, `check`, `diffApplied` |
  | `src/evaluate.ts`, `src/graph.ts`, `src/link.ts` | `evaluate`, `findConfigFile`, `projectSlug`, `mapTrees`, `projectRoot`, `warmToken` |
  | `src/plan.ts`, `src/state.ts`, `src/ui.ts` | `CRON_KEY`, `ROUTER_KEY`, `STORAGE_KEY`, `StateDir`, `mask` |
  | `src/docker.ts` | `containerLogs`, `dockerAvailable`, `sleep` |
  | `src/sandbox.ts` | `MAX_FORKS`, `SANDBOX_SIZES`, `attachById`, `describeTemplate`, `execIn`, `forkLabels`, `loadForSandbox`, `pickBox`, `planInSandbox`, `readRecord`, `readTemplateRecords`, `remoteRlocal`, `sandboxExport`, `toSandboxSize`, `treeDifference`, `useTarget` |
  | `src/connection.ts`, `src/apply-client.ts` | `connectionTo`, `disconnect`, `lendConnection`, `lentPathFor`, `startSession`, `requestServer` |
  | `src/raildev.ts` | `heldToken`, `listCaptures`, `listTemplates`, `liveSandboxes`, `mintToken`, `panelUrl`, `sandboxRoom`, `templateName` |
  | `src/watch.ts` | `describeApplied`, `editInFlight`, `following`, `followingLines`, `stopFollowing` |
  | `src/settle.ts` | `settleShellLine` |
  | `src/state-feed.ts` | `FEED_PATH`, `FULL_FEED_FILE` |

  `lendConnection` and `lentPathFor` crossed by decision fork-job-borrows-the-servers-stream (`6d0b13c`): the server
  lends the stream its relay holds, on a unix socket, and the fork job borrows it for the base (`lendRelay`,
  `mcp/remote.ts` `forkJobEnv`).
  Three of these crossed since `f1ab050`, each for one use: `startSession` (`railway_open` starts the
  counted session from outside), `mapTrees` (which directory a service's code is in, for a project read
  from a linked environment: the core's answer, never the server's own guess), `settleShellLine` (the
  login files' first line is the daemon owner's, not a copy of it).

- **Runs:** the user's machine, as a child of the agent host.

### 3.7 Agent and host; dashboard panel; harnesses

- **Agent and host (T3 Code, Claude Code):** the agent's loop, keys and configuration stay
  outside the sandbox: none is synced in (`src/sandbox.ts:986` excludes `./.mcp.json` and
  `./.claude`). Today the agent also edits outside, in a local checkout, with the host's file
  tools; that part is a mismatch with the intended pattern (section 7). Not our code.
- **Dashboard sandbox panel** (`packages/frontend/src/components/sandbox-panel/SandboxPanel.tsx`):
  a read-only view for a person. Tabs: Preview, Architecture, Changes, Forks, Terminal
  (`packages/frontend/src/components/sandbox-panel/useSandboxPanelData.ts`). It reads Backboard
  for which sandboxes and forks exist and the feed for what runs in one. It owns no state and
  performs no create, fork or destroy; its only writes are the heartbeat and a shell token. It
  is behind the `RAILWAY_AGENT_DASHBOARD` flag. **Never:** loads a URL taken from the feed.
- **Harnesses and proof** (`test/harness/lib.ts`, `test/loops/lib.ts`, `test/parallel/lib.ts`,
  `test/ladder.ts`, `test/bench/speed.ts`, `docs/proof/build.ts`, `docs/storyboards/build.ts`):
  drive the layers above from outside and record evidence in `test/reports/ladder.json` and
  beside it. Product code never imports from them. Stand-ins (for example
  `test/harness/merge-trigger.ts`) live here and nowhere else.

### Boundary answers

| Question | Answer |
|---|---|
| Which layer decides a slice? | 3.3, `src/plan.ts`. The MCP server passes the agent's words through as flags. |
| Which layer builds? | 3.3, on the machine `rlocal up` runs on: the VM for a sandbox, never the client. |
| Who owns the truth that a sandbox exists and is running? | The platform, read through Backboard. Backboard's row is identity; rlocal's record is a pointer. |
| Who may talk to production, and how? | 3.3 reads an environment with GraphQL **queries** (`src/environment.ts:249`), including its variables, to plan. The platform forks its volumes when Backboard asks. Nothing else. |
| Who enforces isolation, and where does it really live? | 3.5, in the guest kernel and in each container's resolver list. The platform does **not** enforce it: the sandbox is created `PRIVATE` and sits on the environment's network (`src/raildev.ts:355`). |
| Who removes a volume fork? | Backboard only: owner teardown, environment deletion, then the reaper. |

## 4. The state model

One owner per fact. "Learns" is how every other layer finds out.

| Fact | Owner | Location | Writers | How others learn |
|---|---|---|---|---|
| A sandbox VM exists; its state, region, domains | Platform | orchestrator | orchestrator | Backboard reads a projection, falls back to the orchestrator (`packages/backboard/src/controllers/sandboxes/read.ts`); everyone else asks Backboard (`sandbox`, `sandboxes`) |
| A sandbox's identity, environment, origin, tombstone | Backboard | table `Sandbox` | `create.ts`, `destroy.ts`, reaper | GraphQL |
| A volume fork exists and who owns it | Backboard (record), platform (the bytes) | table `SandboxVolume`; orchestrator assignment; stacker | `packages/backboard/src/controllers/sandboxes/volumes.ts` only | GraphQL `Sandbox.volumes` |
| A named checkpoint / template exists | Backboard | table `SandboxCheckpoint`; the artifact on the platform | `checkpoint.ts` | GraphQL `sandboxCheckpoints` |
| What a template contains (slice, data, sync manifest) | rlocal client | `/work/.rlocal-template.json` on the template's disk (authoritative); `.railway/local/templates.raildev.json` in the checkout that saved it (a copy without the file list) | `src/sandbox.ts:3563` | a sandbox started from it is asked (`src/sandbox.ts:3399`) |
| Idle timeout and teardown schedule | Backboard | Temporal workflow `sandbox/lifecycle/<id>` | signals from create, heartbeat, exec, destroy | GraphQL `Sandbox.idleTimeoutMinutes` |
| Which sandbox and forks belong to this checkout; their domains, labels, size, mounted forks, last `up` arguments | rlocal client | `.railway/local/sandbox.json` / `sandbox.raildev.json` | `src/sandbox.ts` only | MCP reads it through `readRecord`; existence is re-checked with the platform before reuse |
| What was last synced to each sandbox | rlocal client | `.railway/local/sandbox.raildev.sync.json`; marker `.rlocal-sync` in the sandbox | `src/sandbox.ts`, `src/watch.ts` | a sync that finds a different marker falls back to a whole-tree sync |
| The plan inputs remembered between runs: slice, public domains, environment ids, frame origins, applied services | rlocal planner | `.railway/local/state.json` (one per machine: the checkout has one, the sandbox has its own) | `src/state.ts` | `rlocal plan --json`, the feed |
| Generated secrets | rlocal planner, per machine | `.railway/local/state.json`, mode 0600; the sandbox's never leave it | `src/state.ts` | masked forms only |
| What a live environment was when read (variables included) | rlocal planner | `.railway/local/environment.json`, mode 0600; in a sandbox, `environment.snapshot.json` handed over on stdin | `src/load.ts:343`, `src/sandbox.ts:1156` | `rlocal drift` compares it with the environment now |
| Which environment a directory means | rlocal planner | `.railway/local/link.json`; else the Railway CLI's config, read only | `src/link.ts` | `rlocal link` |
| What runs in a stack now: services, states, builds, checks, volumes, timings | In-sandbox runtime (or the local runner) | `/_rlocal/state.json`; private half in `.railway/local/feed.json` | `src/state-feed.ts` only | HTTPS GET; `updatedAt` says when |
| What the working tree changes against git HEAD | rlocal client (computed outside, where `.git` is) | `/_rlocal/changes.json` in the sandbox | `src/state-feed.ts:1570` (`shipChanges`), called by `sandbox up` and the follower | HTTPS GET, keyed by `changes.updatedAt` in the state document |
| Where a machine came from (template name, what each volume began as) | rlocal client | `/work/.rlocal-origin.json` (the origin file) | `src/sandbox.ts:2675` | the feed's `template` field (`src/state-feed.ts:1464`) |
| Isolation guard state | In-sandbox runtime | the guest kernel (nftables); not on disk | `src/isolation.ts` | `rlocal check` (Isolation rows) |
| An apply server is running for this project | rlocal planner | `.railway/local/apply-server.json` and a Unix socket | `src/cli.ts` (`serve`) | `bin/rlocal` asks it; exit 76 means none |
| Follower status | rlocal follower | `.railway/local/follow*.json` and its log | `src/watch.ts` | `rlocal status`, `following()` |
| An MCP job in flight, fork progress, sweep results | MCP server | `.railway/local/mcp/` | `mcp/server.ts`, `mcp/remote.ts`; fork progress files are written by `rlocal sandbox fork --log-dir` | `railway_status` |
| Where a project copy was last started (local or sandbox) | MCP server | `.railway/local/mcp/target-<instance>.json` | `mcp/remote.ts:134` | read by every tool to pick the target |
| A raildev throwaway project and its VMs | rlocal client | `~/.raildev/validation/<id>.json` (ledger) | `src/raildev.ts:153` | `rlocal sandbox destroy`; the monorepo's validator cleanup |
| Evidence that a rung holds | Harnesses | `test/reports/ladder.json` and reports beside it | `test/ladder.ts`, each harness | `docs/proof/index.html` |

Where two copies exist today:

- **Sandbox existence:** platform is authoritative; Backboard's row and rlocal's record follow.
- **Fork lineage:** Backboard's `Sandbox.sourceSandboxId` is authoritative; rlocal's
  `forks[].parent` is its own copy; the panel derives a third from volume chains (section 10, F1).
- **The slice a sandbox runs:** `upArgs` in rlocal's sandbox record is authoritative; the MCP
  server's `target-<instance>.json` holds a second copy (section 10, M8).
- **Service state:** the feed is authoritative; the MCP server derives its own from
  `docker ps` (section 10, M3).
- **Template contents:** the file on the template's disk is authoritative; the checkout's
  `templates.raildev.json` is a convenience.

## 5. The flows

Layer numbers refer to section 3. `[MCP]` 3.6, `[client]` 3.4, `[planner]` 3.3, `[runtime]` 3.5,
`[BB]` 3.2, `[platform]` 3.1.

### 5.1 Bring-up, cold (S1, S2, S3, S5)

1. `[MCP]` `railway_plan` computes the plan without Docker (`planInSandbox`) and draws it.
2. `[MCP]` `railway_up target="sandbox"` starts `bin/rlocal sandbox up --target …` as a job
   (`mcp/remote.ts:281`) and returns; `railway_status` polls the job log and the sandbox.
3. `[client]` reads its record; if a sandbox is recorded, asks Backboard whether it still runs
   (`sandbox` query). Otherwise resolves `--volume <service>=fork` to environment volume
   instances (`environment` query) and sends `sandboxCreate` (`src/sandbox.ts:2381`).
4. `[BB]` authorises, writes the `Sandbox` row, writes each `SandboxVolume` row, asks the
   platform to fork each volume, creates the factory VM with the forks mounted, links the row,
   starts the lifecycle workflow (`packages/backboard/src/controllers/sandboxes/create.ts`).
5. `[platform]` clones each volume copy-on-write on its source's stacker and boots the VM.
6. `[client]` polls `sandbox` until RUNNING with its domains and records the sandbox.
7. `[client]` one exec carries everything the sandbox lacks (`src/sandbox.ts:505`): the changed
   files of rlocal (to `/opt/rlocal`) and of the project (to `/work/<slug>`), and, if forks are
   mounted, the environment's snapshot read with queries, so the forked database's own
   credentials are used. The same exec then runs step 8 (`src/sandbox.ts:1238`).
8. `[runtime]` `rlocal up` inside: plan → **guard** → router and feed → pull or build images →
   waves: data, pre-deploy, services → feed says `up` (`src/cli.ts:1436`).
9. `[client]` ships `changes.json`, starts the follower (raildev, no forks).
10. `[MCP]` `railway_check` runs `rlocal check --json` inside and reports each row.

### 5.2 Bring-up from a template (S7)

1. `[MCP]` `railway_up template="<name>"` → `[client]` `sandbox up --from-template <name>`.
2. `[client]` `sandboxCreate` with `template: { name }` and no volumes.
3. `[BB]` resolves the checkpoint, forks each volume the checkpoint holds, boots from its disk.
4. `[client]` reads `/work/.rlocal-template.json` in the new VM, refuses a template of another
   project, adopts its sync manifest, writes the origin file, waits for Docker.
5. `[client]` syncs only what differs; `[runtime]` `rlocal up` with the template's slice finds
   the images already built.

### 5.2a Bring-up from an automatic template

1. `[client]` after a bring-up is verified ready, a process of its own saves the sandbox's disk
   as a template **without data** (`includeVolumes: false`), under a name derived from what its
   built images depend on. The bring-up does not wait for it.
2. `[client]` the next first bring-up whose inputs give the same name starts from that
   template (`src/sandbox.ts:1646`, `chooseStart`), with fresh forks of the environment's volumes as they
   are now, and syncs the working tree over it. `--no-auto-template` turns both off.
3. A template that carries data is not started from automatically.

### 5.3 Edit → rebuild → live → verified (S1, S3, S5)

1. Agent edits a file in the working tree.
2. `[client]` the follower sees it, takes the apply lock, sends a tar of changed files and the
   deletions, and runs `rlocal up --reapply` inside, in one exec (`src/watch.ts`).
3. `[runtime]` rebuilds only services whose inputs changed, replaces only their containers,
   runs a pre-deploy only for a service being redeployed; the feed moves through
   building → starting → up.
4. `[client]` ships the new `changes.json`.
5. `[MCP]` `railway_status` says whether an edit is still in flight (`editInFlight`) before it
   reports state; `railway_check` verifies.
6. Panel: Architecture and Changes update from the feed within its poll interval.

### 5.4 Fork, sweep, keep one (S2, S9)

1. `[MCP]` `railway_fork count=n` → `[client]` `sandbox fork --count n --log-dir …`; the
   follower is stopped (forks diverge on purpose).
2. `[client]` reserves labels under the record's lock, sends n `sandboxCreate` with
   `sourceSandboxId`, retrying only on the platform's own "in progress" answer.
3. `[BB]` under a per-source lock: forks the source's disk and each of its volume forks.
4. `[client]` records each fork as soon as it exists, waits RUNNING, copies the source's sync
   manifest, runs `rlocal up` in it with the base's slice and mounts (`forkUpArgs`).
5. `[MCP]` `railway_sweep` deals one candidate to each ready fork and runs each command in the
   named service's container, with the mount and guard reading in the same exec; verdicts go to
   `.railway/local/mcp/sweep.json`.
6. `[MCP]` `railway_down keep="<label>"` → `[client]` `sandbox destroy --keep` → `sandboxDestroy`
   for every other fork → `[BB]` lifecycle workflow tears each down and removes its forks.

### 5.5 Save and resume (S7)

1. `[MCP]` `railway_save name=…` → `[client]` `sandbox save`.
2. `[client]` writes the template record onto the sandbox's disk and flushes it.
3. `[BB]` `sandboxCheckpointCreate`: captures the disk, forks each mounted volume, writes the
   `SandboxCheckpoint` row last. With `includeVolumes: false` (`src/raildev.ts:455`) the disk alone
   is saved, and a sandbox started from it is given fresh forks of the environment's volumes.
4. `[client]` records the template in the checkout. Resume is flow 5.2.

### 5.6 Ship (S4)

1. The person merges. Railway deploys from the repository. **No layer here deploys**: the skill
   forbids the agent to push or merge to make something run.
2. `[planner]` `rlocal drift` compares the kept snapshot with the environment now and says
   whether the copy is behind.
3. On raildev there is no GitHub integration; the deploy is a labelled stand-in in the harness
   (`test/harness/ship.ts`). See section 11.

### 5.7 Review in the panel (S6)

1. `[MCP]`/`[client]` give the person the panel URL (`src/raildev.ts:632`).
2. Panel asks Backboard for the sandbox and the environment's live sandboxes and volumes.
3. Panel fetches `/_rlocal/state.json` from the sandbox's `canvas` domain every few seconds and
   `changes.json` when the state document says it changed.
4. Preview frames each public service's domain (from Backboard, never from the feed); Terminal
   opens a shell session with a token from `generateShellToken`.

### 5.8 Local Docker with no Railway file (S8)

1. `[planner]` finds no `.railway/railway.ts`; resolves the directory's link
   (`src/link.ts:198`): the flag, rlocal's own link, then the Railway CLI's link.
2. `[planner]` reads the environment (queries), keeps the snapshot at mode 0600, maps services
   to directories (`mapTrees`), plans with deployed images for everything not under edit.
3. `[planner]` `rlocal up` on this machine: no guard (not on a private network), builds, waves,
   feed served by the local router.
4. `[MCP]` the same tools with `target="local"` call `load` and `check` in process.

### 5.9 Teardown

1. `[MCP]` `railway_down` stops the slice (`rlocal down` inside) and keeps the sandbox;
   `destroy=true` → `[client]` `sandbox destroy`.
2. `[client]` stops the followers, sends `sandboxDestroy` per sandbox (on a ledger project:
   destroys every sandbox, waits until none is live, deletes the project), then removes its
   own record.
3. `[BB]` the lifecycle workflow deletes the VM, tombstones the row, waits for the machine to be
   gone, removes each fork with proof, closes each row. A failed teardown is retried forever.
4. `[BB]` the reaper finds any fork whose owner is gone and repeats step 3 for it.
5. With no call at all: the idle timer (120 minutes as rlocal asks) starts step 3.

## 6. The experience

The experience is part of the system (`docs/DIRECTIVES.md`, 7a): what the person asks, where
the agent works, what each party sees and waits for, and which layer delivers each beat. This
section describes what the code does today. Where today differs from the intended pattern
(directive 7b: the sandbox is the workspace), section 7 and section 10 (W1) say so.

**Where the agent works today, in every job:** in a checkout on the user's machine, with the
host's own file tools. No tool reads or edits a file inside a sandbox.

**What the person sees:** the agent's thread in the host, with the MCP app view inline for six
tools (`railway_plan`, `railway_up`, `railway_check`, `railway_show`, `railway_fork`,
`railway_sweep`; `mcp/model.ts:563`); and, for a sandbox, the dashboard panel in a browser.
Status, logs, env, run, save and down answer in text only, so polling does not stack frames.

| Job | The person asks | Beats: what is seen and waited for → the layer that delivers it |
|---|---|---|
| S1 Iterate | "Change X and show me." | (1) Plan drawn → MCP, in process. (2) Sandbox created, tree synced, built, started: the agent polls `railway_status`, the view refreshes itself; the wait is VM boot, sync and builds → client, Backboard, platform, runtime. (3) Agent saves an edit locally; the follower applies it without a tool call; the wait is sync plus rebuild of the touched service → follower, runtime. (4) `railway_check` rows → runtime, told by MCP. (5) The person opens the preview address or the panel; Changes shows the local diff → panel, feed. |
| S2 Verify a migration | "Is this migration safe on real data?" | (1) `railway_up` with `volumes={"db":"fork"}`: the wait adds the volume fork → Backboard, platform. (2) The DATA and PRODUCTION lines say what is mounted and that production is unreachable → MCP, read inside the sandbox. (3) The migration runs with `railway_run` in the service's container; output and exit code → MCP through exec. (4) For a few alternatives: flow S9. |
| S3 Build | "Add this service / make it build." | (1) `railway_up`; a build or start failure is shown with the last lines of its log and what stage failed → runtime events, feed, MCP wording. (2) Agent edits locally, the follower re-applies; repeat until green. The wait each round is the real build. (3) `railway_check`. |
| S4 Ship | "Ship it." | (1) The agent does not deploy; the person merges. (2) The platform deploys (not ours). (3) `rlocal drift` says the copy is behind the environment; no MCP tool exposes it. On raildev the deploy is a stand-in. |
| S5 Debug | "Production does X; find out why." | (1) Sandbox on a fork of production's data, as S2. (2) The fault is reproduced there: `railway_logs`, `railway_run`, the preview address. (3) Edit locally, follower applies, re-check against the forked rows. (4) The fix is a diff in the local checkout. |
| S6 Review | "Let me look at it." | (1) The person opens the panel URL. (2) Architecture: services, references, check results, from the feed every 3 s. (3) Changes: the local checkout's diff against its git HEAD, as last shipped. (4) Forks: lineage from Backboard, each fork's own feed. (5) Preview: the app in a frame. (6) Terminal: a shell in the VM → panel, Backboard, tcp-proxy. Nothing here is a control: creating, forking and destroying are done by the agent or the CLI. |
| S7 Resume | "Pick up where I left off." | (1) `railway_save`: the wait is the checkpoint → Backboard, platform. (2) Later, `railway_up template=…` from a checkout of the same project: no build; the wait is VM boot from the saved disk and a sync of what differs locally → client, runtime. The template restores the sandbox; the conversation and the checkout are restored by the host and by git, not by this system. |
| S8 No-IaC local | "Run this here" (no Railway file). | (1) The link is resolved and said → planner. (2) Plan from the live environment; unedited services run their deployed images. (3) `railway_up target="local"`: Docker on this machine; the wait is image pulls and local builds. (4) The local follower re-applies on save. No sandbox, no panel. |
| S9 n ways | "Try these n and keep the one that works." | (1) One sandbox on forked data, as S2. (2) `railway_fork count=n`: the fork tree fills in as each fork boots and starts; the wait is n disk-and-volume forks taken one at a time by the platform, then n starts in parallel → client, Backboard, platform. (3) `railway_sweep`: one command per fork, a table of verdicts → MCP. (4) `railway_down keep=…`. **Today the n ways are n commands on the same code.** Different code per fork is done by hand: edit locally, start one fork again by label, repeat. |

What the agent is told while it waits, and by whom:

| Situation | What is said | Where |
|---|---|---|
| A start is in flight | Progress by stage, never "ready" | `mcp/model.ts:191`, `test/mcp.test.ts` |
| A local save is not yet what runs | "NOT YET THE CODE YOU SAVED" ahead of the result | `src/watch.ts:280`, used by check, logs and run in `mcp/server.ts` |
| The last apply failed | "NOT THE CODE YOU SAVED", with the failure | same |
| The sandbox did not answer | Unreachable, not a guess | `mcp/remote.ts` (`Unreachable`) |
| A fork is still being made | Named as in flight; sweep and save refuse | `mcp/server.ts` (`forksInFlight`) |

## 7. The code model

Where code lives, which copy is the truth, and what a fork and a template mean for code.

**Status.** Directive 7b states the intended pattern: the sandbox is the workspace; the agent
reads, edits and runs code there through tools; a fork of a sandbox is a fork of code and data
together; work leaves a sandbox through git. **The code does not do this.** An earlier design
(`docs/design/code-model.md`) is withdrawn and its rules are not in force. The design that
replaces it is `docs/design/workspace.md`; its path is built beside this one and runs only
behind a switch (3.4, `workspacePath` in `src/sandbox.ts`). What follows is the path that runs
without the switch, stated as fact, not as a rule to keep.

| Question | Today |
|---|---|
| Where does the agent edit? | A checkout on the user's machine. |
| Which copy is the truth? | That checkout. The sandbox's copy at `/work/<slug>` is a mirror of it. |
| Direction of flow | One way, checkout → sandbox. A whole-tree sync deletes and replaces the sandbox's copy (`src/sandbox.ts`, `upload`). Nothing flows back. |
| How does an edit reach the sandbox? | The follower on the user's machine watches the checkout and sends changed files (`src/watch.ts`), for the base sandbox only, on raildev only. Otherwise by `rlocal sandbox up` / `railway_up`. |
| Is there git in the sandbox's copy? | No. `./.git` is excluded from every sync (`PROJECT_EXCLUDES` in `src/sandbox.ts`). The Changes document is computed outside and shipped in (`shipChanges` in `src/state-feed.ts`). |
| Checkout ↔ sandbox binding | One checkout has one base sandbox per target, recorded in the checkout (`.railway/local/sandbox.raildev.json`). A second start from the same checkout under another instance name is refused (`sandboxStartedAs` in `mcp/remote.ts`). A sandbox has no record of which checkout feeds it. |
| What a fork means for code | A fork starts with the base's disk, so the code last synced to the base. It has no working tree of its own. Forking stops the follower (`src/cli.ts`, `src/watch.ts`); after that the one checkout is pushed into one fork at a time with `sandbox up --box <label>`. `treeDifference` compares what was sent, not what each holds. |
| What "n ways" covers | Commands only (`railway_sweep`). Not code alternatives. |
| What a template means for code | The disk as saved: the tree last synced, built images, and the sync manifest. A start from it syncs the current checkout over it, so the code that runs is the checkout's, not the template's. |
| How work leaves | It never entered: the work is the local checkout, and it leaves by the person's own git. |

The full list of where this model is built into the code is section 10, item W1.

## 8. Invariants

These always hold. Each names where it is enforced and what proves it. "Convention" means no
mechanism enforces it; "live" means the proof needs raildev and does not run under `npm test`.

| # | Invariant | Enforced at | Proved by |
|---|---|---|---|
| I1 | **Production is never written through the API.** rlocal sends mutations only to raildev, only for sandboxes, checkpoints and its own throwaway project; an environment is read with queries. | `src/raildev.ts:50` (host allow-list, on every request), `src/environment.ts:249` | `test/architecture.test.ts` (static: seven pinned mutations, one file, no mutation in the environment reader). For target `railway` the same file pins that the `railway` CLI is run from `src/sandbox.ts` only, for sandbox create, list, exec and destroy only, and that the GraphQL client refuses a host that is not raildev before it sends anything. What the CLI does with those four commands is trusted, not tested. |
| I2 | **Production is never written over the network.** A sandbox cannot open a connection to the environment's services. | Guest kernel: `src/isolation.ts:143`; resolvers: `src/compose.ts:119`. Not enforced by the platform. | Unit: `test/plan.test.ts` (rules, resolvers, check rows). Live: `test/harness/isolation.ts`, report `test/reports/isolation.json`. |
| I3 | **A sandbox's data is a fork, never production's volume.** | Backboard: a fork is refused under its source's name and removes use only the name the row wrote (`packages/backboard/src/controllers/sandboxes/volumes.ts`). rlocal: a fork's mounts always come from the record (`src/sandbox.ts:2786`). | `packages/backboard/tests/controllers/sandboxes/volumeHardening.test.ts`, `packages/backboard/tests/controllers/sandboxes/volumes.test.ts`; `test/mcp.test.ts` (fork start never drops its mounts; the DATA line is what is mounted). |
| I4 | **The guard is in place before any workload container starts.** | `src/cli.ts:1487`, before the router, pulls, builds and every wave; `up` throws if the guard cannot be installed. | `test/architecture.test.ts` (order in `apply`), `test/plan.test.ts`. After a fork or template boots, the kernel holds no guard until `rlocal up` installs it there, and in that window only the resolver half holds (`src/isolation.ts:22`). Nothing of the slice is meant to run in it: the source's restart policies are held while its disk is copied (`HOLD_SHELL`; on the workspace path the daemon's seal), so the copy's engine restores no container, and the copy's first exec stops any workload it finds running with no guard (`COPY_BOOT_SHELL`, `src/isolation.ts`). `test/sandbox.test.ts` proves both against a stand-in for Docker and the kernel ("the guard after a fork or a template boots"); no live run is cited here. A disk copied with no hold does run its containers until that first exec. |
| I5 | **A fork or checkpoint record is closed only when the fork is provably gone.** | `packages/backboard/src/controllers/sandboxes/volumes.ts` (`removeFork`: anything uncertain throws and leaves the row open; the machine must be gone first). | `packages/backboard/tests/controllers/sandboxes/volumeHardening.test.ts`. rlocal's own record is **not** under this rule: it is removed when the destroy is acknowledged (`src/sandbox.ts:4253`); only the ledger path waits (`src/raildev.ts:268`). |
| I6 | **Reported state is verified, or says when it was read.** | Feed: `updatedAt`, `checks.at`. MCP: a start that did not finish is never "ready"; the DATA and PRODUCTION lines claim only what was read in the sandbox (`mcp/fanout.ts`). Panel: stale after 20 s. | `test/mcp.test.ts`, `test/state-feed.test.ts`. Beyond those cases: convention. The MCP server's container cache (`mcp/remote.ts:478`) serves rows up to 3 s old without saying so. |
| I7 | **One owner per fact.** | Section 4. Feed and sandbox record each have one writing module; `SandboxVolume` has a one-owner CHECK constraint. | `test/architecture.test.ts` (single writer of the feed, single writer of the sandbox record). Known duplicates: section 8. |
| I8 | **The agent's loop stays outside the sandbox.** Its process, configuration and credentials never enter it. (Where its code lives is section 7, not this invariant.) | Sync rules: `src/sync.ts`, `src/sandbox.ts:986`. The MCP server runs on the user's machine by construction. | `test/mcp.test.ts`, `test/sync.test.ts` (what is sent). That no agent runs inside: convention. |
| I9 | **Secrets are never in the feed or a tool result.** | `src/state-feed.ts:668` (`serialize` blanks every known secret), `mcp/model.ts:1159` (`scrub`), `mcp/model.ts:1137`. | `test/state-feed.test.ts` ("the document carries no secret value"), `test/mcp.test.ts` ("no canvas carries a secret"), `test/environment.test.ts`. |
| I10 | **Dependencies point one way:** harness → MCP → rlocal → Backboard → platform. Nothing imports upward. | Module imports. | `test/architecture.test.ts`. Across repositories (Backboard knows nothing of rlocal): checked by search, not by a test. |
| I11 | **The MCP server has no API client.** Everything it does to a sandbox goes through rlocal; the one thing it fetches itself is the sandbox's public state feed. | `mcp/remote.ts`, `mcp/server.ts`. | `test/architecture.test.ts`. |

Experience invariants. These are part of the system (`docs/DIRECTIVES.md`, 7a) and are weaker
today than the ones above.

| # | Invariant | Enforced at | Proved by |
|---|---|---|---|
| E1 | **No tool answers on stale code without saying so.** | `src/watch.ts:280` (`editInFlight`), put ahead of the result by check, logs and run in `mcp/server.ts`. **Partial:** only where a follower is alive, which is the base sandbox on raildev. For a fork, for target `railway`, and for `railway_status`, nothing compares the code that runs with the code in the checkout. | `test/sync.test.ts` (the wording, per follower state). No test that every tool carries it. |
| E2 | **A sandbox never holds code that exists nowhere else.** | Not enforced. True only because no tool edits inside a sandbox. The panel's Terminal, `rlocal sandbox sh` and `railway_run` can change files there, and the next whole-tree sync deletes them without a word (`src/sandbox.ts:948`). Under directive 7b this invariant has to be restated (code would live in the sandbox and be made durable by git); that is not designed. | None. |
| E3 | **Every wait is told:** a start, a fork, a save or an apply in flight is reported as in flight, with its stage, never as done. | `mcp/model.ts:191`, `mcp/server.ts` (`forksInFlight` refusals), the feed's `phase`. | `test/mcp.test.ts` ("never called ready", "a fork still being brought up… reads as a start in flight", and "every wait is told": a start, a fork, a save this tool stopped waiting for and an apply, each asked of the function that words it). That every tool's result carries those words: convention. |
| E4 | **What a result claims about data and production is what was read in the sandbox for that call.** | `mcp/fanout.ts:41` in the same exec as the command. | `test/mcp.test.ts` (PRODUCTION and DATA lines). |

Workspace invariants that reach across layers. Numbers are the design's
(`docs/design/workspace.md`, section 11); the rest of W1 to W25 enter here as they are built.

| # | Invariant | Enforced at | Proved by |
|---|---|---|---|
| W8 | **A stale edit is refused, never merged; no reader sees half a file.** An edit of a file that exists carries the hash its caller read, the caller being the agent in both homes; the daemon refuses one that does not (decisions edit-hash-required, edit-hash-from-the-caller). A stale refusal gives no hash; only a read does (copy-settle-2). | The daemon (`src/workspace.ts`, `/edit`; `9950aa0`), not a tool. `railway-dev` passes the caller's hash (`2850922`); the hosted tools refuse before asking (3.2). No stale refusal gives a hash: daemon `65252e5`, `railway-dev` `f1ab050`, hosted `97c39b5619`. The refusal's sentence is the daemon's (`refused.message`, `dea8f64`), printed as given by `railway-dev` (`5527531`); the hosted tools' own words were what ran live. | `test/workspace.test.ts`, `test/mcp/tools.test.ts`. Run live through the hosted tools once (3.2): stale, no hash, sent twice, all or none. |
| W24 | **No turn runs in a copy unasked, claimed per host** (decisions copy-settle, copy-settle-2): for a host in the daemon's host list at a version its entry covers, and for a host that keeps no turn that restarts by itself; **not claimed** for the cases of 3.3. Every copy gets a new host identity, a resume included (copy-identity). A fork asked for from inside is always taken mid-turn. | The settle (3.3): built at the daemon's start and first in ready (`a0b30df`), run live nowhere. Until its legs pass a stated hazard: a fork taken mid-turn ran the turn again when a host's server started on it (`test/door-a/runs/gate/gate-5.fork-rerun.txt`); with the settle done from outside by a stand-in it did not, once (`test/door-a/runs/gate/idle.json`). | `test/workspace.test.ts` for the step in ready. The claim: none; the design's W24 lists its live legs, none run with the daemon doing the settle. |
| W25 | **Backboard holds no session; it may hold a stream** (3.2). No answer depends on which Backboard process or which stream carried a call or the one before it, and a resend does nothing twice. | Daemon: replies kept by request id (`KEPT_REPLIES`, `src/workspace-server.ts`). Backboard: a new id per call, the same id on the one reopen (`packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceTransport.ts`). **Known not to hold:** a repeated command that is not `once` runs again; and, on raildev's branch of the hosted tools, an edit sent with no hash reaches the daemon (which refuses it). Closed in code, not run live: a daemon restarted between carrying a request out and keeping its reply answers a resent id "interrupted, not known" (`5c7c395`). | No test. |

Two deliberate, loud exceptions to I2, each a person's explicit choice and reported on every
surface: `--attach-private-network <service>` (lets named real services through;
`src/plan.ts:117`) and `RLOCAL_NETWORK_GUARD=off` (`src/isolation.ts:237`, reported as `open`).

## 9. Placement rules

| New work | Goes in | Not in |
|---|---|---|
| A wait or poll on **platform** state (VM running, fork made, checkpoint saved) | 3.4, next to the request that needs it; better, a Backboard operation that answers when done | The MCP server; the panel |
| A wait on **stack** state (service healthy, build done) | 3.3, `follow` in `src/cli.ts`; readers use the feed or `--events` | Shell loops in the MCP server |
| A cache of something the platform owns | The layer that asks, in memory, with the time it was read reported | A file another layer reads as truth |
| A cache of build output or images | 3.3 (`src/build.ts`), on the machine that builds | The client |
| A new check ("is X wired / isolated / healthy") | `src/check.ts`, so it runs identically local and in a sandbox and lands in the feed | A probe command in `mcp/` |
| A new fact about a running stack | The feed (`src/state-feed.ts`), versioned; the panel and MCP read it | Derived again in the reader |
| A new fact about a sandbox's existence, lineage or volumes | Backboard's schema | rlocal's record, the feed |
| A new piece of durable state | The layer that owns the fact (section 4); add a row to that table in this document | A second copy "for convenience" without naming which is authoritative |
| A speed-up of sync or apply | 3.4 (`src/sync.ts`, `src/watch.ts`) | The MCP server |
| A speed-up of exec, create, fork or checkpoint | Backboard | Client-side retries or parallel shells that work around it |
| A speed-up of build or start | 3.3, inside the VM | The client |
| New wording, a view, or how a result is told to the agent | 3.6 | rlocal's return values |
| Orchestration across forks an agent asks for | 3.6 calls 3.4 functions; if the CLI should offer it too, the function lives in 3.4 | Only in `mcp/` |
| A test stand-in, fixture or trace hook | `test/` | `src/`, `mcp/`, the panel's product files |
| Anything about where code lives, how it reaches a sandbox or how it leaves | Wait for the workspace design (section 11); until then add nothing that deepens W1 beyond what a job needs today, and list what you add in W1 | A new assumption of a local checkout made silently |
| Anything that needs VM boot, the VM image, orchestrator or stacker changed | Not done (`docs/DIRECTIVES.md`, item 5); raise it in section 11 | |

The test: name the fact, find its owner in section 4, put the code beside the owner.

## 10. Out of place today

Listed, not fixed. Risk is the risk of moving it.

### W1. The workspace is in the wrong place (the largest item)

**Intended** (`docs/DIRECTIVES.md`, 7b): the agent's loop runs outside; the code lives in the
sandbox; the agent reads, edits and runs it there through tools; a fork of a sandbox forks code
and data together; work leaves through git. **Built:** the agent edits a local checkout; a
follower mirrors it into the base sandbox; forks differ only by the command run in them. The
replacement design is `docs/design/workspace.md` (its section 9 says what changes in each
layer, and its build order deletes the old path only once every story is green through both
doors). Its path is built beside the old one;
the rows below are the old path, which is still in the code. Risk of
moving: **high**; it touches every layer we own and every harness.

Where the local-checkout assumption is built in:

| Area | What assumes it | Where |
|---|---|---|
| Mirror with no git | Every sync leaves out `./.git`; the sandbox's copy cannot commit, branch or push | `src/sandbox.ts:986`, `src/sync.ts:27` |
| | `sandbox up` uploads the local tree every time; a whole-tree sync deletes the sandbox's copy first, so anything changed inside is lost | `src/sandbox.ts:948`, `src/sandbox.ts:850`, `src/sandbox.ts:1238` |
| | The Changes document is the local tree against the local git HEAD, computed outside and shipped in | `src/state-feed.ts:1550`, `src/state-feed.ts:1570`, `src/state-feed.ts:1061` |
| | `.railway/local.env` is taken from the checkout on every start | `src/sandbox.ts:853` |
| Follower | A file watcher on the local tree is the only path an edit takes | `src/watch.ts:187`, `src/watch.ts:772`, `src/cli.ts:322` |
| | The apply lock is on the local root; `src/apply-client.ts` (new, uncommitted at the time of writing) speeds the same path | `src/cli.ts:304` |
| Forks | Forking stops the follower; one local tree is pushed into one fork at a time, by hand | `src/cli.ts:334`, `src/watch.ts:616` |
| | A fork inherits the base's sync manifest; "what differs between forks" is what was sent, not what they hold | `src/sandbox.ts:3100`, `src/sandbox.ts:991` |
| | A sweep varies a command string, never code | `mcp/server.ts:1987` |
| Identity | The records of which sandbox, forks, syncs and templates exist live in the checkout | `src/sandbox.ts:232`, `src/sandbox.ts:888`, `src/sandbox.ts:3310`, `src/watch.ts:87`, `mcp/remote.ts:91` |
| | A sandbox is planned from the local IaC file | `src/sandbox.ts:1028`, `src/sandbox.ts:1008`, `mcp/remote.ts:81` |
| | One checkout, one sandbox; a template is tied to the checkout that saved it | `mcp/remote.ts:118`, `mcp/server.ts:1171`, `src/sandbox.ts:2421` |
| Tools | Every tool takes a local directory; none reads, writes, searches or runs git inside a sandbox. `railway_run` runs in a service container, not in the tree | `mcp/server.ts:72`, `mcp/server.ts:86` |
| | "Stale" means "a local save not yet applied" | `src/watch.ts:280`, `mcp/remote.ts:573` |
| | Server instructions and result wording tell the agent to edit its own tree | `mcp/server.ts:390`, `mcp/words-local-edit.ts:27`, `mcp/remote.ts:1235` |
| Skill | "Your edits stay in your own checkout"; "either way you edit here"; "You have one working tree"; "Save the edit" | `mcp/skill-local-edit/railway/SKILL.md:8`, `mcp/skill-local-edit/railway/SKILL.md:12`, `mcp/skill-local-edit/railway/SKILL.md:91`, `mcp/skill-local-edit/railway/SKILL.md:130`, `mcp/skill-local-edit/railway/references/templates.md:35` |
| Harnesses | Each copies a project to a local directory, points the host at it, and edits there | `test/loops/lib.ts:234`, `test/parallel/mcp.ts:94`, `test/parallel/t3.ts:271`, `test/story/t3.ts:248`, `test/t3/uber.ts:296`, `test/bench/speed.ts:501`, `test/harness/sync.ts` |
| Unit tests | Pin the sync rules and the follower's behaviour | `test/sync.test.ts`, `test/mcp.test.ts` |
| Panel | Tells the person to run `rlocal sandbox up` from a checkout; Changes renders the shipped local diff | `packages/frontend/src/components/sandbox-panel/SandboxPanelChanges.tsx`, `packages/frontend/src/components/sandbox-panel/SandboxBringUp.tsx`, `packages/frontend/src/components/sandbox-panel/useRlocalChanges.ts` |
| Docs | The README says of a sandbox that "the working tree stays here, each change is sent", that the tree "is synced in on every start" and that a follower "keeps sending saved edits by itself". The scope document's rule R1 ("Edits happen in its own working tree and sync in") and its section L (live sync) say the same, under an opening note that withdraws that model. The story's measured run starts its services "from the source synced in". Each was read; none is corrected yet | `README.md:92`, `README.md:327`, `README.md:333`, `docs/ubersandbox-scope.md:42`, `docs/ubersandbox-scope.md:861`, `docs/story.md:52` |

What already fits the intended pattern: builds, the guard, the router, the feed and `rlocal
check` run inside the sandbox; the MCP server runs outside and reaches in by exec; a sandbox
fork and a checkpoint already copy the disk, so they would carry code that lived there.

**MCP server**

| # | What | Where | Belongs | Risk |
|---|---|---|---|---|
| M1 | Runs Docker itself for a local project: `docker volume ls`, `docker exec` | `mcp/server.ts:536`, `mcp/server.ts:1724` | Functions in `src/docker.ts` | Low |
| M2 | Re-implements the guard reading in shell, with the table name as a literal, and re-derives mount truth | `mcp/fanout.ts:41` | The in-sandbox runtime: `guardState` (`src/isolation.ts:186`) and the feed's volume facts, exposed by one `rlocal` command | Medium: the PRODUCTION and DATA lines depend on it |
| M3 | Derives service state itself from `docker ps` run in the sandbox, parallel to the feed's derivation. It reads the feed only to wait for a change and to spot a failure (`feedOf`) | `mcp/remote.ts:478`, `mcp/model.ts:649` against `src/state-feed.ts:459` | One derivation, in the runtime; the MCP server reads it | Medium-high: all status wording is built on it |
| M4 | Parses rlocal's human-readable output to learn progress, where an event stream exists | `mcp/model.ts:191`, `mcp/model.ts:287` against `src/progress.ts` | Read `--events` / the feed | Medium |
| M5 | The job runner exists twice (job file, tail reader, liveness, spawn wrapper) | `mcp/server.ts:412` and `mcp/remote.ts:166` | One module in `mcp/` | Low |
| M6 | Re-parses rlocal's command-line flags to recover a slice, and builds them in two more places | `mcp/remote.ts:1365`, `mcp/model.ts:52`, `mcp/model.ts:141` against `src/cli.ts:156` | One flag codec exported by rlocal | Low |
| M7 | Reads `.railway/local/state.json` directly, around `StateDir` | `mcp/server.ts:630` | A read-only accessor in `src/state.ts` | Low |
| M8 | Second record of the slice, volumes and template a sandbox runs | `mcp/remote.ts:91` against `src/sandbox.ts:129`; readers fall back between them at `mcp/server.ts:1182` | rlocal's sandbox record; the MCP file keeps only local-or-sandbox | Medium |
| M9 | Harness tracing in the product path, including a patch of the SDK's private request-handler map | `mcp/server.ts:3070`, `mcp/server.ts:3267` | A wrapper in `test/` | Low |
| M10 | The sweep exists only here: there is no `rlocal sandbox` command that runs one command across forks | `mcp/server.ts:1987` | Its exec fan-out in 3.4; dealing and verdict wording stay in 3.6 | Medium |

**rlocal**

| # | What | Where | Belongs | Risk |
|---|---|---|---|---|
| R1 | Two clients for one API: GraphQL on raildev, the `railway` CLI elsewhere, and both within one run (`sandbox status` lists through the CLI while `up` reads through GraphQL). It uses the internal subgraph and a staff-only field | `src/raildev.ts:28`, `src/raildev.ts:213`, `src/sandbox.ts:4297` | One client per target | Medium |
| R2 | Writes its ledger into the monorepo validator's directory, in the validator's format | `src/raildev.ts:188` | Its own directory, or a Backboard-side owner tag | Low |
| R3 | `raildevGql` is documented as raw access for a harness fixture and is the client the product reads a raildev environment with | `src/raildev.ts:629`, `src/environment.ts:165` | A named read-only client | Low |
| R4 | Constants cite the tracker as their authority | `src/sandbox.ts:66`, `src/sandbox.ts:70` | Cite a report or this document | Low |
| R5 | Three roles in one flat directory (planner, sandbox client, in-sandbox runtime). The whole of `src/` is synced into the VM, so the VM carries the client code it never runs | `src/sandbox.ts:986` | Three directories with the same import rule the test applies to `mcp/` | Medium: many imports |
| R6 | The feed module contains client code that execs into a sandbox | `src/state-feed.ts:1570` | 3.4 | Low |
| R7 | The environment snapshot, with the environment's decrypted variables, is written to the sandbox's disk; a template captures that disk | `src/sandbox.ts:1364`, `src/sandbox.ts:3624` | Owner decision (section 11) | High to change: forked databases need the credentials |
| R8 | rlocal knows the dashboard's origins by constant | `src/preview-headers.ts:58` | Supplied by Backboard with the sandbox | Low |
| R9 | The client's record is dropped on acknowledgement of a destroy, so a checkout can forget a sandbox that is still being torn down | `src/sandbox.ts:4253`, `src/sandbox.ts:4253` | Acceptable while Backboard owns teardown; say "being deleted", not "destroyed" | Low |

**Dashboard panel**

| # | What | Where | Belongs | Risk |
|---|---|---|---|---|
| F1 | Derives the fork tree from volume chains and states that the API has no "forked from" field; the API has `Sandbox.sourceSandboxId` | `packages/frontend/src/components/sandbox-panel/lineage.ts`, `packages/frontend/src/graphql/v2/sandboxPanel/index.graphql`, against `packages/backboard/src/graphql/v2/schema/sandbox.ts` | Read the field | Low-medium |
| F2 | Recomputes what the feed already states: slice counts, check totals, change totals; overrides the overall label | `packages/frontend/src/components/sandbox-panel/rlocalFeed.ts`, `packages/frontend/src/components/sandbox-panel/rlocalChanges.ts` | Trust the feed, or remove the fields from it | Low |
| F3 | The feed's types are copied by hand across repositories; only `version: 1` holds the contract | `packages/frontend/src/components/sandbox-panel/rlocalFeed.ts` against `src/state-feed.ts:231` | A shared schema or a contract test | Medium |
| F4 | A test-only fixture sits among product files | `packages/frontend/src/components/sandbox-panel/feedFixture.ts` | Beside the tests | Low |
| F5 | The panel prints rlocal command lines as hints | `packages/frontend/src/components/sandbox-panel/SandboxPanelForks.tsx`, `packages/frontend/src/components/sandbox-panel/SandboxBringUp.tsx` | Accepted coupling; keep the list here | Low |

**Backboard, harnesses, documents**

| # | What | Where | Belongs | Risk |
|---|---|---|---|---|
| B1 | A second agent interface to sandboxes exists in Backboard's own MCP tools, unrelated to `railway-dev` | `packages/backboard/src/handlers/http/routes/mcp/tools/forkSandbox.ts`, `packages/backboard/src/handlers/http/routes/mcp/tools/createSandbox.ts` | Owner decision: one agent surface or two | n/a |
| B2 | Isolation of a sandbox from its environment is not a platform property; it depends on a rule set installed by a guest program | `src/raildev.ts:355` | The platform (section 11) | Not ours |
| T1 | `npm test` names its files one by one; `test/ship.test.ts`, `test/launchpad-app.test.ts` and `test/architecture.test.ts` are not in the list | `package.json` | Add them, or use a glob | Low |
| T2 | The tracker has sections with the same name: two `N4` (lines 1174 and 1257), two "Review 2 fixes (Go)" (367 and 574), two `H` (650 and 743) | `docs/ubersandbox-scope.md` | Rename | Low |
| T3 | The tracker holds the platform contract ("change it here first") | `docs/ubersandbox-scope.md` | This document, section 3.2, is the interface of record | Low |

**MCP server, workspace path (stand-ins for another layer's work; each is one function to replace)**

| # | What | Where | Belongs | Risk |
|---|---|---|---|---|
| M2 | A check this server runs by exec (`rlocal check`, for the per-probe view) is not seen by the daemon, so what it verified is kept by the checkout it was asked from | `mcp/server.ts` `writeVerified` | The daemon runs every check and returns the probes (`/run` with `check` records it already) | Low |
| M4 | A refused replacement reads the file again to show the nearest text, and to apply a whitespace-only match (a second and third request on the refusal path) | `mcp/workspace.ts` `settleEdit` | The daemon's `/edit` does both | Low |

## 11. Known gaps and open decisions

Status, not narrative. Each is the owner's to decide.

| Item | Status |
|---|---|
| Host freeze | Every sandbox and checkpoint fork freezes the source volume's filesystem for the clone; the thaw depends on stackerd staying alive (`docs/platform-review-2.md`, F4). Open. |
| Drain, failover, volume migration | No story for sandbox or checkpoint forks when a stacker drains or fails (`docs/platform-review-2.md`, F5). Open. |
| RBS forks product-wide and unmetered | Enabling forks for RBS and not counting sandbox forks toward a cap is a capacity and billing exposure (`docs/platform-review-2.md`, F7). Decision needed. |
| Guard lives inside the guest | Isolation is enforced by rlocal in the VM, not by the platform; root in the VM can remove it, and it is absent between a fork's boot and its `rlocal up` (I4; a copy taken under the hold or the seal runs no workload in that window). Decision: accept, or make `ISOLATED` sandboxes able to publish domains. |
| Real merge → deploy on raildev | Not possible today: no GitHub integration; S4 is proven with a labelled stand-in (`test/harness/ship.ts`). Open. |
| Environment secrets at rest in sandboxes and templates | By design today (R7). Decision needed on retention and who may start from a template. |
| Target `railway` (production API) | Sandbox create, exec and destroy go through the CLI; forks, templates and sizes are refused (`src/sandbox.ts:1098`). Not covered by any harness. |
| Two agent surfaces | Decided for the six workspace tools: their production home is Backboard's hosted MCP server, and `railway-dev`'s six are stand-ins (decision production-home-3; 3.2). Undecided for everything else `railway-dev` offers (B1). |
| Hosted workspace tools | A prototype behind a flag (3.2), on the branch with the held stream as default, the hash required on an edit (W8) and the counted session's start. Fifteen live checks passed once on raildev; four things not proven (a drop in the middle of an edit and of a run, a run over 90 s, the idle close; 3.2). No test of W25. Not measured in production. |
| The hash on an edit | The agent's in both homes (W8), with no hash in a refusal: built in the daemon, `railway-dev` and the hosted tools; run live through the hosted tools once (3.2). The daemon's one sentence is built and printed by `railway-dev`; not read in the hosted tools. |
| Lifetime under a door-A turn | The one live run of a turn in flight with the user's machine gone failed (design 6.7, gate 6c): the counted session had ended before the turn began, and a hold from inside held nothing. Decided (long-think-2; 3.3). Built, with no live run recorded here: `railway_open` starts the session; a turn as work for two hours; no-session on every reply; the daemon's notice to a client whose stream is open (`dea8f64`). Door A's stages for these are in the harness (`659963d`), their results not yet in a file this document reads. |
| A host's server on a copy | Decided (copy-settle-2): one settle step at the daemon's start, first in ready and from the login profile; claimed per host, with three cases not claimed (3.3). Built at the daemon's start and first in ready (`a0b30df`) and as the first line of the login files (`5527531`); a failed settle fails the copy (`dea8f64`); every copy gets a new host identity, a resume included (copy-identity). Run live nowhere. Whether T3's launcher passes the login profile before its server starts: unknown, being established by a run. A hazard until the design's W24 legs pass. |
| Work in progress on disk when this was written | Uncommitted in both repositories and described above as found: the one-exec bring-up, the apply server, templates saved without data, automatic templates, container events in place of polling, the MCP server reading the feed; in Backboard, changes to exec (`packages/backboard/src/controllers/sandboxes/exec.ts`, `packages/backboard/src/gateways/tcpProxy/ws.ts`) and `includeVolumes` on `sandboxCheckpointCreate`. Re-check this document when they land. |
| Workspace model | Directive 7b is set; the design is `docs/design/workspace.md`, whose review is recorded in `docs/design/workspace-review.md`. Its path is the default since the flip (decision workspace-is-the-only-path, stage 2); the old one stays beside it (3.3, 3.4, 3.6) and runs only with `RLOCAL_WORKSPACE=0` (and `RAILWAY_MCP_WORKSPACE=0` for the MCP server). Until the old path is deleted (step 12 of the design's build order, which takes the sandbox follower with it), section 7 describes the code and W1 lists what would move. |

## 12. Glossary

| Term | Meaning |
|---|---|
| **Slice** | The subset of a project's services that runs, plus per-service choices (image, mount, tree, attach). Decided by `src/plan.ts`. |
| **Off** | A service the slice leaves out. A reference to it is a dead address by design. |
| **Sandbox** | A root Linux VM with Docker, made in a Railway environment, in which `rlocal up` runs a slice. |
| **Base** | The checkout's own sandbox, as opposed to its forks. |
| **Fork** (of a volume) | A copy-on-write clone of a volume, independent of its source, owned by one sandbox or one checkpoint. |
| **Fork** (of a sandbox) | A new sandbox with the source's disk and its own fork of each volume the source mounts. |
| **Checkpoint** | The platform's saved image of a sandbox's disk plus a fork of each of its volumes, registered in Backboard under a key. |
| **Template** | A checkpoint saved under a name a person chose, plus rlocal's record of what it holds. `railway_save` makes one; `--from-template` starts from one. |
| **Automatic template** | A template rlocal saves itself after a verified bring-up, without data, to skip the builds next time. |
| **Follower** | The detached process on the user's machine that syncs changed files into a sandbox (or re-applies locally) on every save. |
| **Feed** | The two JSON documents the router serves at `/_rlocal/state.json` and `/_rlocal/changes.json`. |
| **Guard** | The nftables table `inet rlocal_guard` in the sandbox VM that rejects new connections to the environment's private network. |
| **Attach** | The explicit exception to the guard for named real services (`--attach-private-network`). |
| **Sweep** | Running one candidate command per fork and reading the n verdicts side by side. |
| **Workspace** | The tree the agent's work happens in. Today a checkout on the user's machine; intended (directive 7b) to be the sandbox. |
| **Daemon** | The apply server of a project with the workspace core in it (`rlocal up --serve`): it watches the tree, builds each generation and answers the workspace routes on a Unix socket. |
| **Connector** | The command a stream runs in a sandbox to carry request lines to the daemon's socket and reply lines back: rlocal's relay for its own client, Backboard's own script for the hosted tools. |
| **Hosted tools** | The six `sandbox-*` workspace tools on Railway's hosted MCP server, in Backboard (3.2). |
| **Mirror** | The sandbox's copy of the checkout at `/work/<slug>`: replaced by a sync, without git, never read back. |
| **Wave** | One of the three ordered starts in `rlocal up`: data, pre-deploy, services. |
| **Pre-deploy** | A service's one-shot command that runs before it starts, only when that service is being deployed. |
| **Record** | rlocal's file in `.railway/local` that points at the checkout's sandbox and forks. A pointer, not truth. |
| **Origin file** | `/work/.rlocal-origin.json`: which template a machine came from. |
| **Ledger** | The file that records a raildev throwaway project so an interrupted cleanup can resume. |
| **Target** | `local` or `sandbox` for where a slice runs; `railway` or `raildev` for which Railway a sandbox is made on. |
| **Rung, ladder** | One proven claim, and the ordered set of them (`test/ladder.ts`). |

## 13. How this document stays true

1. **Same-commit rule.** A change that adds, moves or crosses a boundary (a new import from
   `mcp/` into `src/`, a new piece of shared state, a new operation between layers, a new
   writer of an existing fact) updates this file in the same commit. This is directive 7 of
   `docs/DIRECTIVES.md`. Work that would put something in the wrong layer is not done that way.
2. **The check.** `test/architecture.test.ts` fails when: `src/` imports from `mcp/`, `test/`
   or `docs/`; `mcp/` imports from `test/`; `mcp/` imports a value from `src/` that is not in
   the pinned list (section 3.6); a GraphQL mutation appears outside `src/raildev.ts` or beyond
   the pinned seven; the `railway` CLI is run for anything but sandbox create, list, exec or
   destroy; anything but `src/isolation.ts` runs `nft`; `ensureGuard` no longer precedes
   every start in `apply`; a second module names the feed's files or the sandbox record; a
   known exception of section 10 grows; a path cited here does not exist; a tool the server
   offers is not named here; the thirteen sections are not all present in order.
3. **Pinned lists are edited deliberately.** When the check fails, either undo the change or
   change the pinned list and this document together, and say why in the commit.
4. **Section 10 only shrinks by moving code.** An item leaves the list when the code has moved,
   not when it has been explained.
5. **Speed work** records each boundary it adds, moves or crosses in its area report under
   docs/speed, and this document is updated from those reports before the work is called done.
6. **Line numbers** are as of the commit that last touched this file; the code named beside
   each citation is what is meant. `docs/architecture/anchors.json` records, for every cited
   line, the text that stands on it, and `docs/architecture/repin.py` finds each again and
   rewrites the numbers. Run it before committing a change to this file or to a file it cites.
   The check fails when a cited piece of code no longer exists.
7. **Cross-repository claims** (Backboard, the panel) are checked by the path test when the
   monorepo is present beside this repository, and by review otherwise. The three facts of
   3.2's crossing exist twice, here and in Backboard; no test compares the copies, and what
   Backboard asks of a sandbox (3.2, pinned) is pinned by review only.
