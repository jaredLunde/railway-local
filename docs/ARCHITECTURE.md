# UberSandbox architecture

This document defines the system. It is derived from the code, and every claim cites a file.
Where the code and this document disagree, one of them has a bug: fix it in the same commit
(section 13). Paths starting `src/`, `mcp/`, `test/`, `docs/`, `bin/` are in this repository
(`~/Code/railway-local`). Paths starting `packages/` are in the monorepo (`~/Code/monorepo`).
The owner's standing instructions are in `docs/DIRECTIVES.md`; history is in
`docs/ubersandbox-scope.md` and is not architecture.

## 1. What the system is

UberSandbox lets a coding agent run the part of a Railway project a job needs: on a person's
machine in Docker, or in a Railway sandbox VM on copy-on-write forks of the environment's real
volumes. In a sandbox, the sandbox is the workspace: the project's code is a git repository
there, put in once from the person's checkout (`src/seed.ts`); the agent reads, edits and runs it
there through tools; the sandbox's daemon makes each edit live, proves the wiring when asked, and
reports what is true; the work comes back as git refs in the person's repository
(`src/export.ts`). The agent's loop runs on the person's machine (door B) or in the sandbox
(door A); both reach the same workspace (`docs/DIRECTIVES.md`, 7c). On the local target the
directory on the person's machine is the workspace (section 7).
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
    TREE[("checkout: a git repository + .railway/local records")]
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
    RT["rlocal in-sandbox runtime: daemon, up, guard, router, feed"]
    WS[("workspace: the project as a git repository under /work")]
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
  RL -- "railway sandbox exec: rlocal's own code and commands in, output back. SDK: one held stream to the daemon, the seed bundle in, exported work out" --> EDGE
  BB -- "gRPC: factory VM create/get/delete/checkpoint, forkVolumeInstance" --> PLAT
  BB -- "reads (GraphQL resolvers)" --> PROD
  PLAT -- "boots VM, mounts forks" --> VM
  PLAT -- "copy-on-write fork, source frozen briefly, never mounted" --> PROD
  EDGE -- "exec/shell WebSocket; HTTPS to router ports 8101+" --> RT
  RT -- "docker compose; nftables guard" --> CT
  CT --- FORK
  RT --- WS
  PANEL -- "GraphQL: sandbox, lineage, heartbeat, shell token" --> BB
  PANEL -- "HTTPS GET /_rlocal/state.json, changes.json; iframe preview" --> EDGE
  PANEL -- "terminal WebSocket" --> EDGE
```

ASCII fallback:

```
agent host --MCP/stdio--> MCP server --imports + bin/rlocal--> rlocal client --GraphQL + railway CLI--> Backboard
                                                               |    \--exec (tcp-proxy WS)--------------.   |gRPC
                                                               v                                        |   v
                                                 checkout (git), .railway/local                         | platform --CoW fork--> env volumes
                                                                                                        v   v
agent host --MCP/HTTP--> hosted MCP server (in Backboard): six sandbox-* tools --/ws/exec, connector--> edge / tcp-proxy --> the daemon's socket in the VM

dashboard panel --GraphQL--> Backboard                                              sandbox VM: rlocal runtime (guard, router, feed)
       \--HTTPS feed + iframe + terminal WS--> edge / tcp-proxy --> sandbox VM            -> containers -> forked volumes
```

What crosses each arrow:

| From → to | Protocol | Direction of data | Where |
|---|---|---|---|
| Agent host → MCP server | MCP (JSON-RPC over stdio) | tool calls in; text, structured content and the app view out | `mcp/server.ts:3573` |
| MCP server → rlocal | TypeScript imports (pinned list) and `bin/rlocal` child processes whose logs land in `.railway/local/mcp/` | arguments in; return values, log files, exit codes out | `mcp/server.ts:29`, `mcp/remote.ts:285`, `mcp/remote.ts:1584` |
| Agent host → hosted MCP server | MCP over HTTP: Railway's hosted server, the six `sandbox-*` tools behind the gate `sandboxWorkspace` (section 3.2). The production home of the workspace tools; the two rows above are its stand-ins for them | tool calls in; text out | `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspace.ts` |
| Hosted MCP server → daemon in the sandbox | An exec on tcp-proxy's `/ws/exec` whose command is the connector: one line `{ id, route, body }` in, one reply line out, to the daemon's Unix socket. One exec per call as built; one held per environment, sandbox and user when asked for | requests in; replies out | `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceTransport.ts`, `packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceConnector.ts` |
| rlocal → Backboard (raildev) | GraphQL over HTTP with a bearer token from `raildev token`, internal subgraph | sandbox/checkpoint mutations; environment and sandbox queries | `src/raildev.ts:135` |
| rlocal → Backboard (railway) | GraphQL queries with `RAILWAY_API_TOKEN` for `--from-environment`. No sandbox is made or reached on the production platform: every `rlocal sandbox` command aimed there is refused before the project is read (decision no-workspace-means-refused). The MCP server makes the same refusal itself whenever it is not on raildev (`backendRefusal` in `mcp/remote.ts`); it has no switch that turns the refusal off (`738ec49`) | environment read | `src/environment.ts:163`, `src/sandbox.ts:682` |
| rlocal → sandbox VM | `railway sandbox exec --id` (stdin carries a tar of what the sandbox lacks: rlocal's own changed files, `.railway/local.env`, the environment's snapshot, and the seed record `seed.json`, which holds this machine's hostname and the checkout's path; stdout streams back). The project's tree is not in it (`src/sandbox.ts:1376`) | rlocal's code and commands in; output out | `src/sandbox.ts:381`, `src/sandbox.ts:550`, `src/sandbox.ts:575` |
| rlocal → daemon in the sandbox | The public SDK (`railway`): one held exec stream per sandbox whose command is the daemon's relay, a request line in and a reply line out; a durable session, which is what keeps the sandbox alive; the Files API for the seed bundle in and the export bundles out | requests and the seed in; replies and the sandbox's work out | `src/connection.ts`, `src/seed.ts`, `src/export.ts` |
| Backboard → platform | gRPC to the orchestrator | VM create/delete/checkpoint, volume fork/remove | `packages/backboard/src/gateways/orchestrator/factoryVms.ts`, `packages/backboard/src/gateways/orchestrator/router_legacy.ts` |
| Platform → environment volume | RBS copy-on-write clone on the source's stacker | read of the source; a short filesystem freeze | `packages/backboard/src/controllers/volumeInstance/fork.ts`, `packages/stacker/controller/volume_rbs.go` |
| MCP server → sandbox | HTTPS GET of the state feed on the sandbox's `canvas` domain (the first domain the sandbox has, when it has no `canvas` one) | read only | `mcp/remote.ts:701` |
| MCP server → sandbox | the full state document read from its file in the sandbox (`FULL_FEED_FILE`), in one exec through rlocal, only when a start is seen failing; no token is read | read only | `mcp/remote.ts` `fullFeedOf` |
| MCP server → sandbox | HTTPS GET of pages on the public addresses of the sandbox's services, while a check is in flight or after it (each service's root and the paths the check names; no redirect followed) | read only | `mcp/pages.ts:45` (`requestPages`) |
| MCP server → sandbox | HTTPS GET of the root of each public address of the sandbox but `canvas`, once each, when an exec to it gave no answer | read only | `mcp/server.ts:2464` (`answers`, for `sandboxSilence`) |
| MCP server → production's public addresses | one GET per address for `railway_ship`'s look (its health path when that is known and the address has no path of its own, `askedAt`, `mcp/ship.ts:67`; a redirect is followed, so the request can end at another address), four addresses at most, beginning only at an address the Railway file declares or the remote's own lines named (`mayLook`) | read only | `mcp/ship.ts:83` (`lookAt`) |
| Internet → sandbox | HTTPS at Railway's edge to the router's ports (8101 and up), one domain per public service plus `canvas` | requests in, responses out | `src/sandbox.ts:65`, `src/compose.ts:636` |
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
    else. **Built, as a prototype:** on the monorepo branch this work is on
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
  mutations `sandboxCreate` (input: `environmentId`, `name`, `captureOnTeardown`, `resources`, `idleTimeoutMinutes`, `template`, `sourceSandboxId`, `volumes`, `networkIsolation`, `variables`, `region`,
  `publicDomains`), `sandboxDestroy`, `sandboxRename`, `sandboxHeartbeat`,
  `sandboxExec` (deprecated in favour of the CLI/SDK exec), `sandboxCheckpointCreate`,
  `sandboxCheckpointRename`, `sandboxCheckpointDelete`, `sandboxTemplateBuild`; subscription
  `sandboxInvalidation` (`packages/backboard/src/graphql/v2/schema/invalidation.ts`); `generateShellToken` (kind `sandbox`) for exec and terminal sessions.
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
  - **The plan the daemon goes by** (`src/applied-plan.ts`; `6a97ebd`, `671d37d`). The daemon classifies an edit
    (made live in place, restarted, rebuilt, not this project's) against the plan last applied to the
    project, not the one it loaded at its own start. An `up` that has applied, when it is neither the daemon's own apply nor a re-apply, writes the arguments it
    planned with to `applied-up.json` in rlocal's state directory, mode 0600 (`src/applied-plan.ts:33`), starts the daemon if none runs,
    and posts `/plan` to it once it answers (it waits 20 s for that, 90 s when `RLOCAL_DAEMON` is `external`; `src/cli.ts:2232`). An `up` that could not create its cron containers ends before either (`src/cli.ts:2181`). An `up` whose services did not come up does the same when it is neither the daemon's own apply nor a re-apply, posting `/plan` only if a daemon answers within 2 s (`src/cli.ts:2178`): the daemon then goes by the plan of what was started. The daemon loads the plan again from that
    record and, when it is a plan of the same project (`src/cli.ts:1493`), replaces its own at once, without waiting behind its queue (the `up` that asks still holds
    the apply lock an apply of the daemon's own may be waiting for), and, when that first taking did not fail, once more after whatever the
    queue holds, since an apply of its own that was under way puts its plan back when it ends
    (`src/cli.ts:1488`, `handOver` and `src/applied-plan.ts:84`; `671d37d`), and says so in `/state` (`plan`: when it was applied, when the daemon took it
    up, whether at its start or from an `up`, and the arguments). Each time it takes a plan from an `up` it takes down a production set that is up, and the record of the last check stops answering a check until a check has run on the plan in force (`planChanged`, `src/workspace-server.ts:874`; decision set-follows-the-slice). A daemon started later reads the same
    record at its start. A plan that does not load from the record leaves the plan in use as it is; a record that cannot be read counts as none. The daemon is not
    restarted for it: a restart loses the watch. Of the twelve arguments the record holds (`src/applied-plan.ts:24`) the daemon takes five, each only where the record has it (its own stands otherwise): the slice, the trees,
    the public domains, the start timeout and the frame origins. The other seven stay the daemon's own arguments: the file, the environment's name,
    the replica bound, the environment and the file it is planned from, which of them is the truth, and the target (`withAppliedPlan`, `src/applied-plan.ts:58`). An `up --reapply` records
    nothing. Unit-tested (`test/dev-mode.test.ts`, "the daemon's plan follows up"); no live run of it is
    recorded in this document's sources.
  - Builds (`src/build.ts`, Railpack or a Dockerfile) and the choice to run a deployed image
    instead (`src/images.ts`).
  - The Compose rendering, the router's Caddyfile and the three start waves (data, pre-deploy,
    services) (`src/compose.ts`, `src/cli.ts:2036`).
  - Generated secrets and host ports for a checkout (`src/state.ts`).
  - Reading a live environment and comparing it with the file (`src/environment.ts`,
    `src/link.ts`, `src/drift.ts`).
  - `rlocal check`: proof of references, routes, health and isolation (`src/check.ts`).
  - The production set: what a check verifies when services run their dev servers. A second
    Compose project `<slug>-v`, rendered from the same plan (`renderBeside`, `src/compose.ts`):
    every service on its image as built, on a network and a router of its own, with the dev
    project's stores joined to that network under their private names. Started, joined, stopped
    and described by `src/beside.ts`; the daemon decides when (`promote`, `endBeside`,
    `src/workspace-server.ts`): started for a check, kept while its generation is live so a
    repeated check answers from the record, taken down once a newer generation has settled (after that edit's own sync or build, whether it went live or failed; `src/workspace-server.ts:1433`) and before
    a seal; also when the daemon takes a plan from an `up` (`planChanged`), when it could not be built or started or a newer edit superseded its start (`src/workspace-server.ts:960`), after a check on it that does not stand, or, for a set that came up not healthy, after a check that could not be run (`src/workspace-server.ts:3418`, `src/workspace-server.ts:3433`); a healthy set whose check could not be run is left up; before a new set is started (`src/beside.ts:203`), at a daemon's own start (a set a daemon before it left, `src/cli.ts:1473`), in the ready procedure when it removes the containers a copied disk came with (`src/cli.ts:1399`), and by `rlocal down` (`src/cli.ts:2895`). The set waits to be healthy for the longest start budget of its services, and no less than 60 s; where a service of the plan references a service that is off in the slice and not attached, it waits 30 s (`DEAD_REFERENCE_START_MS` in `src/cli.ts`; `deadReferences`, `src/plan.ts:159`). A set in which a service did not come up healthy in that time is, unless a newer edit superseded it, left up for the check that asked (`notHealthy`, `src/beside.ts:291`): the whole check is run on it, the check fails whatever its rows say, its first failure names that service, and the set is then taken down. A set that could not be built or started for any other reason has nothing of its own to probe: unless a newer edit superseded it, the daemon asks the Isolation group alone, of what is running (`src/workspace-server.ts:3485`); the check fails, and the isolation rows, when there are any, follow the rows for the failed start (one for the sentence that says it and one for each of its last lines, six at most). In either case the last check's record is tried first when the check is not asked `again` and runs no command (`checkFromRecord`), and it does not answer: a record answers only where what it probed is the production image of this generation, which is when no service is in dev mode or the production set of this generation is up (`onProduction`, `src/workspace-server.ts:848`); here services are in dev mode, and a start that failed or came up not healthy records none as up (`besideOf` is set only by a start that passed, `src/workspace-server.ts:959`). The dev servers are never stopped or changed for it. A whole `rlocal check` asks the daemon first; when the daemon answers with a check, that is what is shown, so the CLI and the tools verify the same thing. The daemon's whole check adds one Health row, `image`, for each code or function service that `imageOfTree` gives a row for (`src/build.ts:417`; added at `src/cli.ts:1460`; a check asked for some groups only adds none). A service that builds passes only when its build record says its image was built from the tree as it is and that image is the one probed; with no record, or no word on which image was probed, the row fails. A service that does not build but whose code is in the workspace of a sandbox (it runs the image its environment deployed, or one the slice names) fails: nothing of the workspace was checked for it. With a production set the images are the set's, against the build records read when the set was started; without one, the image that is applied (the plan's, where none is recorded as applied for the service) against the records as they are. Run: `test/workspace.test.ts` ("a check's image row"); its wiring into the daemon's check is read, not run. When no daemon answers, when the daemon ran no check (its build failed, or it answered an error), and for part of a check
    (`rlocal check --groups`, which does not ask it), the containers that are running are probed from
    the CLI; where a service is in dev mode that is its dev server, and the output, unless it is `--json`, says that
    nothing is verified by it (`src/cli.ts:2790`).
  - The apply server: one detached `rlocal up --serve` process per running project, asked over
    a Unix socket to re-apply, so an edit does not start a new rlocal (`src/cli.ts:781`,
    `src/apply-client.ts:34`; `bin/rlocal` sends `up --reapply` to it first). **One daemon per
    workspace** (`takeDaemonLock`, `src/apply-client.ts:500`; `79eda73`): a lock file (`daemon.lock`) is
    taken in `serve` before the workspace is watched and is held for the daemon's life. Of two started
    together one lives and the other exits naming it; a holder from other code is told to go first (and killed if it has not gone in ten seconds); a
    file whose holder is gone or is not a daemon, that came with a copy of the disk or from before this boot, or that still cannot be read after five looks, is nobody's; a daemon that has not taken the lock in 200 tries exits (`src/apply-client.ts:550`). Unit-tested
    (`test/workspace.test.ts`, "one daemon per workspace" and "the daemon starts").
  - The workspace core (`src/workspace.ts`; design `docs/design/workspace.md` 4.2 and 7.2):
    the per-directory watcher and the generation, the flush
    barrier, `edit` as compare-and-replace on content hash, read; and its request side (`src/workspace-server.ts`): builds
    coalesced on the latest generation, `applied`, the barrier, and the workspace's own routes `/read`, `/edit`, `/list`, `/search`,
    `/run`, `/wait`, `/git` (the repository's own facts, outside the barrier) and `/snapshot` (the tree's snapshot, for the exporter) served on the apply server's socket (the daemon serves others there too, among them `/state`, `/ready`, `/started`, `/saved`, `/hold`, `/release`, `/seal`, `/unseal`, `/take-check`, `/images`, `/dev`, `/close`, `/keep`, `/host`, `/alive`, `/up` and `/attach`),
    with replies kept by request id when a request carries one (`handle`, `src/workspace-server.ts:2551`; `answerHttp` reads the id), all but those that say nothing was done as things stand (404, 423, 503: `src/workspace-server.ts:755`); the newest 400 are kept (`src/workspace-server.ts:752`). `src/apply-client.ts --relay` is the one-line-in, one-line-out
    relay a held stream runs; while it runs it holds `/attach` open on the daemon, which is what "a client is
    attached" means, and a request the daemon sends UP to that client (`POST /up`, design 6.3) leaves on the relay's
    output as `{ up, route, body }` and is answered on its input as `{ up, status, reply }` (the other end is
    `Connection.serve`, `src/connection.ts`). In a sandbox the daemon installs the platform's teardown prepare
    (`/etc/sandbox/pre-teardown`, `src/teardown.ts`: snapshot, force-remove the workload containers, sync, each
    under its own limit (10 s, 10 s, 5 s: defaults; `RLOCAL_TEARDOWN_LIMITS_MS`, given as three positive numbers, replaces them, `src/teardown.ts:364`); then, with what is left of 26 s and 15 s at most, and not begun with under 2 s left, the manifest of this capture by the client's shell, so a prepared
    capture is not read as a crash image: this sandbox's own capture manifest from an earlier prepare, and the one shared file older code wrote, are removed first (a save's or a fork's own manifest is another take's and is left; decision one-manifest-per-take), and a prepare cut before its manifest step has ended
    leaves none, and so does one whose containers or sync step failed, one with under 2 s left for the step, and one whose manifest shell did not end well (what it wrote is removed, `src/teardown.ts:281`): nothing is vouched for, and paused containers
    are killed before removal; `c00cb7c`, `689b5fe`, unit, and once live under the freeze). Two more steps are behind switches and off by default: before the sync, rlocal's own writers of the disk (the status refresher, the daemon) are stopped (`.rlocal/seal-quiet` beside the workspace, or `RLOCAL_SEAL_QUIET=1`; `src/teardown.ts:235`); after the manifest, Docker's engine is stopped and the disk synced once more (`.rlocal/teardown-stop-engine`, or `RLOCAL_TEARDOWN_STOP_ENGINE=1`; 8 s at most; `src/teardown.ts:294`). The daemon starts no container it found on the disk unless the lock is
    open, no apply is in hand, and an asking of the guard made in this process has held: installed and read back, or nothing to guard (not on a private network, or `RLOCAL_NETWORK_GUARD=off`) (the gate of `guardAtStart`, `src/isolation.ts`; `/state.notStarted`
    says what was left and why; `0b382d0`. The guard's install and read-back is begun at the daemon's own start, before
    the core is made; the gate waits for that first asking to end and then only reads the latest answer recorded in this process (the first asking's, a retry's, ready's step 2's or an apply's), which `/state.guard` says; a guard that could not be installed is asked again by the daemon (10 s apart for a
    minute, then each minute) and the first that holds releases what was held (`guardAtStart`; decision
    guard-at-start; the retry and the release measured live in the third slot; `/state.guard` is the kernel's table as read when asked (read again at most once a second), the daemon's last own install beside it, and when the table cannot be read the last own install alone with `readFailed` (`guardNow`, `src/workspace-server.ts:2718`), decision guard-state-reads-the-table, `23a8fa5`, unit only). What the gate held because the guard had not held (not what it held because the lock was not open or an apply was in hand: `src/docker.ts:843`) is kept in `not-started.json`, asked again every 30 s (`src/docker.ts:781`) and taken as due by a successor of the same sandbox (the file names its owner, `src/docker.ts:707`); `e7f683e`;
    measured live, `test/reports/seal-freeze-live.json`). A procedure that leaves the services to its caller's own `up` (`start: false`) ends open and not ready: `/wait` and `/run` are refused with the reason until that `up` tells the daemon it ended well (`POST /started`; one that says it failed leaves the workspace not ready, and `/state` says why), every service of the plan is found running with its own probe passed, or one linger has passed, when the daemon starts the services itself (decision not-ready-until-the-callers-up-ends; found live, `23a8fa5`, unit only). Ready after a thaw is each container's own health command, run by the daemon; `/state.health` says while Docker's word is behind it (decision ready-after-thaw-is-own-probe; measured live, the wording `23a8fa5`, unit only). The ready procedure takes what the copy's data is from its
    caller or reads it from the disk (the daemon is always given the reader), and clears once-claims whenever it is fresh (`dataFromDisk`;
    decision ready-says-data; `4b05450`, unit only; when the disk cannot say, the data is `unknown` and once-claims
    stand, and a daemon names its sandbox in a manifest that names none at its first start, unless the settle mark
    names another: then it comes up preparing; decision ready-data-unknown, `30c42d6`, unit only); `POST /saved` has the daemon name its sandbox in its own
    manifest and record the turns in flight as the save's (`src/workspace-server.ts:1595`) before an unsealed save; a daemon that is not a sandbox's answers `ok: false`. `POST /hold` and `/release` keep the daemon's own builds and applies from starting over an
    automatic save's capture (an apply asked through `POST /apply` is not held by it; edits are answered at once, a `/run` is not refused, it lifts by itself in 60 s at
    most; asked again by its holder it is renewed whatever has queued; `9cb5b40`, `5243c5d`, unit only). A seal says what it waits for (`/state.sealing`) and its wait is bounded
    (`dd07fd2`, unit only). `/state.services` gives the generation each routed service's live replicas run; the
    router's hold judges a change by the build contexts of the plan last applied, and a change to the project's
    definition, or to anything in its directory (any path at all when the definition is at the root), holds every service (`rebuiltBy`, `src/watch.ts:349`; unit only). The settle also checks a home's
    live-written state on a copy it settles with the sandbox's id in its environment, or with a home it is told of (two SQLite databases by SQLite's own integrity check with the -wal beside
    them, not while a host's server already runs there, `.claude.json` parses or its newest backup that does, a `.jsonl`'s cut last line; `e6dcd73`, unit only).
    **The settle** (decisions copy-settle and copy-settle-2; design 5.2): one idempotent step that clears what a
    copied disk carried that can act or hold by itself (the hold, the host's registration, every run of the source marked as carried and the pid of each that was in
    flight there, the session pid file and its ended record when they are the source's, the record of the turns in flight at the save, kept as ended on the source) and, for each host in the host list, the source's server record, that host's carried identity
    and its leave to continue turns in flight (a host whose server already runs on the copy is left as it is and said `unsettled`), then marks the disk with this sandbox's id. The host list is `src/hosts.ts`: the owner of a copy's carried host identity and its mark, and the
    place in `src/` that holds what a host is and how its state is settled. A host's files are named by their own names in three other places: `HOME_LIVE` (`src/sandbox.ts:2102`) names the home's live-written paths (`.t3`, `.claude`, `.claude.json`, `.cache`), for the save's manifest, which lists them as checked at start; the project's own `.claude` and `.mcp.json` are left out of what is sent by name (`neverPart`, `src/sync.ts:39`); and `PROJECT_EXCLUDES` (`src/sandbox.ts:1052`) still lists the same two, though nothing reads it. Outside `src/`, `mcp/open.ts` names T3's own files for `railway_open` (`HOST_RUNTIME`, `mcp/open.ts:66`; `SETTLED_HOSTS`, `mcp/open.ts:85`). **Every copy gets a
    new host identity, a resume included, unless the host's server was already running on the copy when it was first settled** (decision copy-identity): the step never needs to know which kind of
    copy the disk is, and `continues` in a resumed copy's record is a fact that decides nothing. **Built**
    (`a0b30df` and `dea8f64`, read in the code and unit-tested in `test/workspace.test.ts`; no live run is
    recorded in this document's sources): the step (`settleCopy` in `src/hosts.ts`) at the daemon's own
    start before it listens and first in ready (`src/workspace-server.ts`), and as a command with no daemon
    (`src/settle.ts`, which reads the sandbox's id from the seed record when the shell has none); the mark
    (`.railway/local/workspace/settled-for`, one line, the sandbox's id); the restore with no `/host` (a tender
    finds a listed host's server among the processes); the host's version read at the settle; every
    host-specific time in the host's entry. **A settle that fails in the daemon (at its start or in ready) fails the copy** (`dea8f64`): the copy is
    `failed`, and `/state` says so under `carried` (`failed`, and `claimed: false`). The command with no daemon fails nothing: it prints why it could not settle and exits 0 (`src/settle.ts:45`), and the daemon's own settle does the step again. `carried` also names each
    host left unsettled and why (`unsettled[].why`) and, for each restore, whether the host's recovery or the
    entry's bound ended its wait (`restored[].by`). The login files written by `railway_open` begin with one marked block
    whose first line after the marker runs the settle command (`settleShellLine`, 3.6; `5527531`). **Not claimed** (design 5.2):
    a host started through no login shell before any daemon started there; a host found already running on a
    copy when the step first runs (left unsettled, and said so in `/state`); a sandbox rlocal did not make; a
    host or version with no entry. "A copy that is preparing or failed runs nothing" is true of the daemon's own
    routes and services and does not bind a host's launcher. **Decided** (decisions long-think and long-think-2; design 4.6), **and built in part at `a0b30df`**: a turn in
    flight in a listed host whose server is found running is work in hand, read by the daemon from that host's own
    state through the same list, for two hours from the turn's request (or, where the host's state does not say when that was, from when this daemon process first saw it) and no longer (the bound is the host's
    entry's: `turnMaxMs` in `src/hosts.ts`, two hours since `dea8f64`; it was six at `a0b30df`); an open host with nothing in flight is not work, and a carried run on a copy is not. Only a durable
    exec started from outside is counted by the platform's reaper: the client that opens a sandbox for a host
    starts the counted session there (built for `railway_open`, 3.6); the daemon tells a client whose stream is open when there is work and no session (today that client is door
    A's door). **Built at both ends, unit-tested against each other, not run live**: the daemon sends one line
    up each open stream, `{ up, route: "/session", body: { session: false, work } }`, at most every 30 s while
    it stays true (`tellSession` in `src/workspace-server.ts`, `dea8f64`), and the connection answers it: 200, and a start of the session, when it was given a way to start one (one start at a time and none within 30 s of the last, `src/connection.ts:115`), and 501 when it was not (`src/connection.ts`, `04823ae`). `/state` says how many streams are open (`clients`)
    and what was asked and answered (`sessionAsks`). Every
    reply that carries `where` says when no session runs (`where.session: false`; `/keep` and `/host` add a warning): that is the reply of every route the workspace core answers but `/alive`, the upward relay (`/up`, `/up/reply`) and an unknown route (built, `a0b30df`); the three the daemon's front answers itself (`/identity`, `/plan`, `/apply`; `src/cli.ts:1478`) carry no `where`, and a request repeated under its id is answered with the reply kept the first time, and for a client with no
    open stream that reply is all there is. **An edit's refusal is the daemon's own sentence**: every refusal of an edit's own operations
    carries its whole wording in `refused.message` (`src/workspace.ts`, `dea8f64`); an edit refused for the workspace's state carries it in `error`: sealed or closing, 423 (`src/workspace-server.ts:2957`); preparing or failed, 503 (`src/workspace-server.ts:2854`), and `railway-dev` prints
    it as given (`5527531`); whether the hosted tools print it was not read. A turn started where the session has ended and no outside client is attached is not claimed. Started in a sandbox as `up --serve --durable`, the process a client starts is the
    sandbox's one counted session (`src/alive.ts`): it starts the daemon detached (and again, at most every 30 s, while the daemon does not answer) and exits when the daemon has
    reported no work in hand for one linger, when the daemon has not answered for a whole linger (`src/alive.ts:124`), when another session has taken its place, or when it is told to go (design 4.6). **A daemon whose own source has changed starts its
    replacement itself and serves until that one tells it to go** (at its own next look, not during an apply or while `sealing`, and at most once a minute, `src/cli.ts:1719`; an `/apply` asked of it meanwhile is answered 409 and it leaves at once, `src/cli.ts:1523`) (`9950aa0`; before it, on the local target,
    nothing started another until the next `rlocal up`). Proven live once on the local target, by the daemon's
    owner (reported in `docs/speed/loop.md` at `2a1d98e`; the log, read, is in that session's scratchpad under
    `loop2/s8-proof2.log` and is in no commit): the recorded daemon's pid changed 13 s after a source save, and
    a check 121 s after it was answered in 786 ms. It follows the router's access log (`followLogs`, `src/docker.ts`; `routerLogName`,
    `src/compose.ts`) to say on `/wait`, and on a `/run` that ran to its end, which 5xx answers the router gave since the live generation
    (`seen`: the twenty most frequent, the hold's own refusals left out; `src/workspace-server.ts:2376`), to count the requests it held and did not hold, and to count stale reads from the router's side. The daemon builds
    by itself (one build at a time, always of the latest generation) and `up` starts no follower. The follower is removed (`5c67da4`): nothing in `src/` starts or is one, `rlocal up --watch` is refused always (`src/cli.ts:523`); there is no switch back (`RLOCAL_WORKSPACE` is read nowhere, `738ec49`). What is left in `src/watch.ts` is the apply lock, the marks an apply prints, the exit code of a reapply that finds the project not running (`NotRunning`), which services a path rebuilds, the project's root (`projectRoot`), and the reading and stopping of a follower that older code left behind. For a sandbox there is no follower at all (3.4). On the default path, where the hold's port is on record, the router holds on the daemon's answer every request to a local route, and every request to a public route whose User-Agent is neither a browser's nor rlocal's feed (`src/compose.ts:453`, `src/compose.ts:603`)
    (`src/compose.ts` `caddyfile`, `forward_auth` to the port in `.railway/local/hold-port`, where the daemon serves
    `GET /hold` only); when the daemon cannot be reached the router lets the request through unheld (`failOpen`, `src/compose.ts:519`). **The daemon at HEAD, in its own words** (numbers and runs: `docs/speed/loop.md`
    section 13). *A carried container that is down is never trusted:* before an apply's first wave, a workload
    service whose every container exited non-zero or is dead has those containers removed and its wave creates them
    (`untrusted`, `src/compose.ts`); a replica down beside one that runs is left to Compose. *A container's own check
    comes before Docker's word:* Docker's health state is as old as its last check (ten seconds once healthy), so
    the health hold after a thaw (`healthBack`, `src/docker.ts`), the apply's own wait (`follow` in `src/cli.ts`), `rlocal check`, the start of the production set (`src/beside.ts:280`), the daemon's own look at whether the services are up (`servicesUp`, `src/cli.ts:1370`) and its look at whether a dev server with a health check is ready (`src/cli.ts:953`) run the
    container's own check (`ownCheckPasses`) before they believe `unhealthy`. *The health probe*, for a check with a health path of plain characters (any other test runs as it was planned, `src/compose.ts:356`): one process per
    check, its tool found once per container (`probeTest`, `src/compose.ts`: bash's `/dev/tcp`, then curl, wget,
    bun, node, python3), still an HTTP 2xx on the health path, and a container with none of those tools is taken as healthy with no request made (`src/compose.ts:372`); Docker asks every 10 s once healthy and every
    500 ms, 1 s or 5 s while starting, by the machine's CPUs (four or more, two or three, one) (`healthStartIntervalMs`); the apply's wait asks every 100 ms for its first ten askings, then less often up to once a second, and never sooner than four times what the last asking took, 5 s at most (`nextProbeDelay`, `src/compose.ts:400`). *A dead reference cuts a start short* (decision set-follows-the-slice): for a service that references a service off in the slice and not attached, the apply's wait calls the start failed once the apply's own HTTP request to the health path has been answered with a status that is not a success for 30 s without a break (`failingSince`, `src/probe.ts:147`; `src/cli.ts:2532`), and the failure names the reference as the likely cause. Only that request can tell "answered and failed" from "nothing answers": it is made on Linux, for a service that is not a store and has a health path of plain characters and a `PORT`, whose container address is reached, and without `RLOCAL_PROBE=exec`. A service that has not answered, and any check run in the container, keeps the ordinary budget. (The production set's start is another rule: the whole set is given 30 s at most when any service of the plan has such a reference, `src/cli.ts:1223`.) *A finished seal survives the daemon's replacement:* the lock is on
    disk (`lock.json`) and a daemon reads it when it starts and takes it when the file names its own sandbox and the manifest has not already made the workspace `preparing` or `failed` (`src/workspace-server.ts:1533`; a file it does not take while open is removed), so `sealed` and `closing` are kept. A daemon whose own source has changed does not start its replacement while it
    is `sealing`; a seal whose daemon went while `sealing` is not completed: the next daemon comes up open, starts the services again and says so in `/state` (`interrupted`). *The freezing seal* is the default (`docs/decisions.md` "seal-freeze-3"; `RLOCAL_SEAL=stop` is the
    switch back, and one `/seal` may say its own `kind`): apps paused, each store's durable command, stores paused
    (`freezeWorkload`); if a store's command fails, or a service that is not a store of a known kind keeps files in a volume (`src/docker.ts:218`), the whole workload is stopped cleanly instead and `/state` says so
    (`sealFellBack`). *A copy is made ready before anything is applied to it:* a seal writes the manifest with the
    sandbox's id, so a disk started elsewhere (a fork, a restore, a start from a named save) comes up `preparing`
    and answers 503 to every workspace route but `/state`, `/ready`, `/alive`, `/keep`, `/host` and the upward relay until `/ready` has run (`/identity`, `/plan` and `/apply` are the daemon's own front, answered before the workspace's routes, and do not get that 503: of the workspace's states the front refuses an apply only under a seal or a close, not on a `preparing` workspace; it also answers 409 when rlocal's own code has changed under it or it is no longer the recorded daemon, and 412 to an apply with other arguments than its own); the client asks for it on each of those starts, and an `rlocal up` in a sandbox, when it is not a re-apply (`src/cli.ts:527`),
    that finds `preparing` at step 0 asks for it itself (`upOnLock`, `src/apply-client.ts`; `readyBeforeUp`,
    `src/cli.ts`), waits up to 120 s on a procedure in hand and then refuses (`src/cli.ts:582`), refuses when the procedure it asked for stopped at a later step, and refuses a `failed`, `sealing`, `sealed` or `closing` workspace in one
    line. An automatic template is not sealed, but its manifest names the sandbox it was saved from (the saver asks `/saved` before its last sync, and a daemon writes its own sandbox's id into a manifest it finds naming none), so it too comes up `preparing` and the client asks for the ready procedure. *A record on a copied disk names
    another machine's process:* a daemon that starts believes a daemon record only when something answers on its socket as that
    daemon (`/identity`); `rlocal up` and `rlocal down` go by the record's sandbox and boot (`recordStale`), a live pid and that pid being a daemon's (`ensureServer`, `stopServer`; `src/cli.ts:704`), and `alive.pid` names its sandbox. *In `ps`* the counted session is `rlocal-session …` and
    the daemon `rlocal-daemon …` (`serveTitle`, `src/alive.ts`). *`/state` also says:* `orphanedTurns` (a host's
    turn in flight with no server of that host running: nothing carries it out; never a turn that was in flight
    when the save this copy came from was taken: a seal and `/saved` record those in `turns-at-save.json`, and the
    copy's settle says once that they ended on the source), `homeFit` (in a sandbox, a machine under 3,000 MB with a host
    registered, its size named from `/work/.rlocal/size.json` when that is there; `5243c5d`, unit only), `machine` while a build is in hand, and `loop.blocks` (the eight longest synchronous child processes of the last five minutes
    that held the daemon 100 ms or more). *At rest nothing of the daemon's starts a process on a short period:* the
    process table is read from `/proc`, a durable daemon (a sandbox's) asks Docker for the project once a minute once it has seen the project running (a daemon on the local target asks every 15 s), and the state feed asks
    Docker and the kernel every 30 s and turns every 10 s.
  - **How an edit goes live** (decisions edits-reach-a-dev-server and dev-command-is-found-not-asked;
    `src/dev-mode.ts`, `src/dev-command.ts`, `src/plan.ts:1087`). An edit does not build an image where it
    need not. Each service has a mode, which `/state` says per service (`modes`): `dev server` (its dev
    command runs in its own container, from the image built once, with its source mounted read-only and its
    dependency and output directories kept from the image, `src/compose.ts:202`; it reloads by itself),
    `restarts on edit` (its production start command, or a dev command that does not reload by itself, on the mounted source, restarted on an edit; `src/plan.ts:1157`), or
    `production image` (the image as built: an edit is a build). On the workspace path an apply is in dev mode unless
    `RLOCAL_MODE` says otherwise, and a copy's first is too: a fork comes up on its dev servers (`src/beside.ts:23`). The one exception is the daemon's own start after a seal (`RLOCAL_SAME_DATA`), which is production only when what was last applied recorded modes and none of them was dev, and dev otherwise; `applyMode` answers production for an apply off the workspace path, a branch its one caller never takes (`src/cli.ts:1863`). The dev command
    is found from the source, not asked for (`src/dev-command.ts:146`): the platform's dev rules are the public program `launch`'s
    (decision detection-is-launch; `src/launch.ts`, run on each service's root by `src/dev-mode.ts:101`; its `dev` is taken as it
    is; built at `79eda73`, where the rules ported by hand were removed), and rlocal's own watch form of the
    declared start command where launch gives none or gives one that does not reload by itself (launch's is then the second candidate); a command that does not come up falls back to
    `restarts on edit` and the reason is kept (`recordRejected`), except for a service whose health check failed and that references a service off in the slice and not attached: its dev command is kept, the start fails without a second wait, and the dead reference is said as the likely cause (`src/cli.ts:2131`); a person or an agent sets one by the
    daemon's `/dev` request (`railway_run` with `dev`), kept in `.railway/local/dev.json`. When launch
    is absent or fails there is no second rule set, and what was chosen says so. `/state` also gives, per
    service, launch's whole answer and every candidate with its rule (`modes[svc].found`) and, while an
    edit is being made live with no build, what is being done now and since when (`modes[svc].doing`, in
    the words of `SYNC_STEP`, `src/dev-mode.ts:162`; `67c2ee1`). A change to the Dockerfile or what Railpack reads, or to `.dockerignore`, forces a real build
    (`forcesBuild`), and so does a change to a manifest or lockfile, except a dependency manifest or lockfile of a
    kind an install can follow (`dependencyManifest`) in a service whose dev server has launch's install command:
    that is installed in the dev container at once, unless the lockfile is another package manager's, which is a build; the pre-deploy command runs on an edit only for a path under a migrations-like
    directory or a file the command names (`preDeployDue`). The production image of the current generation
    is built by the daemon itself once edits have been quiet (10 s by default, `RLOCAL_PRODUCTION_QUIET_MS`) on a machine with two CPUs or more, and
    on one CPU only when a check asks for it (`productionQuiet`; `RLOCAL_PRODUCTION_BUILD=background` or `check` says otherwise). A newer edit starts the quiet period again
    and stops a production build in flight, which is of a tree that is no longer the tree
    (`supersedeProduction`, `src/workspace-server.ts:897`; `6d28fea`). Before a check, when a service is in dev mode and the set that is up is not of this generation, the daemon starts the production image of the services BESIDE the dev servers, as the
    production set; the stores are not in it (the dev project's own store containers are joined to its network) and a cron job is created there and never run (`promote` in `src/workspace-server.ts`; 2, the production set): what is verified
    is the production image, never a dev server, and no dev server is stopped for it. The dev servers are untouched but not unaffected: while the production set is up, a shared store is on both networks and resolves a service's private name to the production container, and the set's pre-deploy commands and consumers run on the shared data (`besideSaid`, `src/beside.ts`; a check's result says so). A seal (a fork,
    a named save) builds and starts nothing: it takes the production set down, so that what is copied
    or saved holds the dev project alone. Unit-tested
    (`test/dev-mode.test.ts`, `test/dev-command.test.ts`); the live figures are in `docs/speed/loop.md`.
  - **The language** (decision no-rust-rewrite-now): rlocal stays TypeScript for now. What the platform
    already has as a program is to be called, not ported, and the daemon's requests and `/state` are the
    contract a later daemon would serve unchanged.
- **Never:** sends a mutation to an environment's API (`src/environment.ts` holds queries only);
  writes the Railway CLI's config (`src/link.ts` reads it); prints a value it takes for a secret without
  `--show-values` (`rlocal plan`, `rlocal env`): one marked secret or generated, one whose name matches the secret-name pattern, one read from an environment that `looksSecret` takes for a credential by its name or its shape (`src/environment.ts:411`), and such a value inside another (`src/plan.ts:737`; the marked and named rule is the line after it). A secret that none of those rules recognises is printed in full by `rlocal env` and `plan --json`, and `rlocal logs` passes the containers' own output through as it is; starts a container on a Railway private network without the guard, unless `RLOCAL_NETWORK_GUARD=off` says to, which it reports as `open`.
- **Interface:** the CLI, `bin/rlocal` → `src/cli.ts` (`up --reapply` asks the project's daemon through `src/apply-client.ts` first): `up`, `plan`, `status`, `check`, `env`,
  `logs`, `run`, `down`, `link`, `unlink`, `drift`. Machine-readable forms: `--json` on plan,
  env, check, status, drift; `--events` (one JSON line per stage, `src/progress.ts`).
- **Depends on:** Docker with Compose; the `railway` SDK package to evaluate the IaC file
  (`src/evaluate.ts`); a Railway API only where an environment is read: `--from-environment` or a linked directory with no IaC file, `rlocal link`, and `rlocal drift`.
- **Runs:** wherever `rlocal up` is invoked: the user's machine (target local) **and inside the
  sandbox VM** (target sandbox). It is the same code; the sandbox gets a synced copy at
  `/opt/rlocal` (`src/sandbox.ts:60`).

### 3.4 rlocal sandbox client

- **Purpose:** make a sandbox, put the project's code into it once, hold the connection to its
  daemon, and bring its work back into the person's repository. It is a stand-in (decision
  client-on-users-machine): through door B for the Railway CLI and Railway's MCP server.
- **Owns:**
  - The checkout's pointer to its sandbox and forks: `.railway/local/sandbox.raildev.json`
    (`src/sandbox.ts:277`; `sandbox.json` is the name for target `railway`, which is refused,
    below). It is changed under a directory lock where forks are written (`updateSaved`, `src/sandbox.ts:329`: a fork's making and its record, a fork's new snapshot at a bring-up, keep-one); the bring-up's own whole writes, the credential names it records (`recordCredentialNames`, `src/sandbox.ts:311`) and the destroy of one fork (`writeSaved`, `src/sandbox.ts:296`) take no lock, and a destroy of everything removes the file (`src/sandbox.ts:4722`, `src/sandbox.ts:4722`). Beside it, the sandboxes that `rlocal sandbox destroy` destroyed one by one and that the platform has not yet said are gone (`sandbox.raildev.destroying.json`,
    `src/sandbox.ts:4578`; added by `noteDestroying`, `src/sandbox.ts:4606`; closed at `src/sandbox.ts:4617`; I5). A destroy that deletes rlocal's own project, and the destroys rlocal sends itself in the course of a start or a fork, add nothing to it.
  - What of **rlocal's own code** was last sent to each sandbox, and what each template's disk held of it when it was saved (`sandbox.raildev.sync.json`,
    `src/sandbox.ts:952`, keyed by sandbox id and by `template:<name>@<savedAt>`, `src/sandbox.ts:2612`; a marker `.rlocal-sync` in `/opt/rlocal`). A later start sends only
    what changed when the sandbox's marker is the digest last sent, nothing when it is already this tree's, and the whole tree otherwise (`stageSync`, `src/sandbox.ts:1012`). The project's tree is never synced: it goes in once, as the seed
    (`src/sandbox.ts:1376`).
  - The request it sends to the platform (`sandboxCreateInput`, `src/raildev.ts:342`): the environment, the network mode (always `PRIVATE`), size, region when nothing else decides it (no volumes, no fork source, no template), domains, which environment volumes to fork, fork source, template name, the sandbox's name, the idle timeout, and that its disk is captured at teardown. All but the environment and the network mode are in the request only when the caller gives them. The function refuses, before anything is sent: a fork that names volumes of its own; a template that does, when the request carries no environment data; a template together with a fork source; a template with an empty name; a mount path that is not absolute and normalized; more than 8 volumes; mount paths that repeat or contain one another.
  - The template's description (slice, volumes): one copy on the template's
    disk, which also carries the sync manifest (`src/sandbox.ts:3963`), and one without the manifest in `.railway/local/templates.raildev.json` (`src/sandbox.ts:199`); this checkout keeps the manifest in the sync file, under the template's key (`src/sandbox.ts:4184`).
  - On raildev only: the throwaway project it creates and its ledger (`src/raildev.ts:173`).
  - **The workspace path is the only path a sandbox has** (decisions workspace-is-the-only-path
    and no-workspace-means-refused; `workspacePath` in `src/sandbox.ts`). Target `railway` is refused in words before any command runs (`src/sandbox.ts:682`); nothing
    falls back to sending a local tree.
  - **Sizes** (decision smallest-sandbox-is-two-vcpu; `src/sandbox.ts:74`; `2bf3f13`): small is
    2 vCPU / 2 GB, medium 2 vCPU / 4 GB, large 4 vCPU / 8 GB. No size is 1 vCPU. A size is named by its
    memory (under 3 GB is a small), and a sandbox that was made at 1 vCPU is still named a small.
    A start (`rlocal sandbox up`) whose create the platform refuses at any size rlocal asks for that is larger than
    the small one (the 4 vCPU / 8 GB it asks for when no size is named included) asks once for the small size and no further (`smallerAfterNoRoom`,
    `src/sandbox.ts:100`, which has that one caller). The trigger is not a detected lack of room:
    it is any failure of the create but "please try again" or "No template named", after one
    more try at the same size, 10 s later, when the machine failed to boot. If the small size
    fails too (with anything but those same two answers, which are passed on as they are, `src/sandbox.ts:2888`), or the small size was what was asked, the start fails and says what the platform
    said to each size, with `rlocal sandbox status` and `rlocal sandbox destroy` as the way to free room (`noRoomError`, `src/sandbox.ts:105`). The platform's own default (1 vCPU) is never the fall-back: a start makes it
    only when asked for by name (`RLOCAL_SANDBOX_SIZE=default`), and a fork only when no size is named and its source's record holds none (`forkResources`, `src/sandbox.ts:89`). A fork has no fall-back: its
    create is sent again only while the platform answers that it is busy or says "try again" (`FORK_BUSY`, `src/raildev.ts:389`), for 8 minutes at most (`src/sandbox.ts:3252`); a request that got no answer at all is not sent again, and a live sandbox copied from the same source that no record names is taken as that fork (`src/sandbox.ts:3391`); otherwise it
    fails at the size asked.
  - **No follower.** `rlocal sandbox up` starts none and, when it ends well, stops one an earlier version left for
    the sandbox (`src/cli.ts:321`); `sandbox fork`, `sandbox exec down` and `sandbox destroy` stop one too (`src/cli.ts`); the sandbox's daemon watches the workspace (3.3). What of the
    old path is still in `src/cli.ts`, `src/watch.ts` and `src/state-feed.ts`, none of it
    reached for a sandbox, is listed in section 10.
  - The held connection to a sandbox's daemon (`src/connection.ts`): one exec stream per
    sandbox through the public SDK (`railway`), whose command is the daemon's relay; requests
    carry ids, are pipelined, and are resent under the same ids on a new stream. The same
    file holds the four other things the SDK is asked for: starting the daemon as a durable
    session (`startDurable`: the session, not a stream, is what keeps the sandbox alive), one
    ephemeral exec (`execOnce`), bulk through the Files API (`uploadFile`,
    `downloadFile`), and the list of a sandbox's sessions (`sessionsOf`, `src/connection.ts:543`, which nothing in `src/` or `mcp/` calls). The SDK is aimed at raildev by `streamOptions` in `src/raildev.ts`,
    which also makes the process trust the system's certificate store
    (`trustSystemCertificates`; on a Node that cannot do that in process it does nothing, `src/raildev.ts:612`). The SDK mints its own shell-session tokens at that
    endpoint; no GraphQL document for that is in `src/`. For the six workspace tools this
    connection is a stand-in: their production home holds the stream in Backboard (3.2).
  - Code in (`src/seed.ts`): the seed of a sandbox's workspace, made on the user's machine
    as a git bundle (the history of their commit, then their uncommitted work as one commit
    labelled `rlocal: uncommitted at seed`, untracked secret-named files left out and
    named, a `.pem` or `.key` only when it holds a private key, and untracked paths that are never part of a project left out unnamed, `neverPart`; or, for a sandbox that carries on from an export, the exported branch's commit and its work-in-progress snapshot, with nothing read from the user's tree, `seedFromRefs`), and the shell the sandbox runs to check, fetch and check it out on a branch
    named for the sandbox. Once, at create; there is no re-seed. The project is not synced.
  - Work out (`src/export.ts`): the sandbox's branches and work-in-progress snapshots
    fetched into the repository it was seeded from, as refs with no remote
    (`refs/remotes/rlocal-<id8>/<branch>`, `refs/rlocal/<id8>/wip|old|seed`), one exporter
    per repository (`rlocal-export.lock` in its git directory). Those refs are the only
    record of what was exported.
  - The name asked of the platform at create (`Sandbox.name`, also the workspace's branch)
    and `captureOnTeardown`; `discard` on a destroy only after `exportForDestroy` verified
    the work complete in the user's repository (`destroyBox` in `src/sandbox.ts`). The one
    exception is a copy on which nothing was started: a start from a template or capture whose
    disk is not whole, and a fork whose disk is not vouched, are destroyed with `discard` and
    no export (`sandboxUp` and `sandboxFork` in `src/sandbox.ts`).
  - A fork's order of events (`sandboxFork`): the base's daemon seals (`/seal`); every fork
    asked for is a copy of that one sealed base, asked for together under one hold, with one
    after-check on the base (decision fork-copies-together; `src/sandbox.ts:2501`: the chain, in which
    forks two to n are copies of the first, only with `RLOCAL_FORKS_CHAIN=1`); the base is
    unsealed; each fork's daemon runs the ready procedure (`/ready`), which puts the fork on a
    branch of its own, before `rlocal up` starts there (`untilOpen`). The restart-policy hold
    (`HOLD_SHELL`, `src/isolation.ts`) is used only by a save taken without a seal, which is
    the automatic template's (`src/sandbox.ts:3967`). Keep-one records the kept fork as home
    (`Saved.home`, a pointer).
  - The names of the credentials a forked service's data was created with are written to the
    checkout's record when the bring-up's exec says `staged`, not when the bring-up returns:
    the sandbox can be reported ready before that (`src/sandbox.ts:1546`).
  - Resume by name or id (`chooseResume`): a live sandbox of that name or id whose status is not destroyed, failed, errored or stopped, else the newest of the platform's
    captures or saves of one (`listCaptures` in `src/raildev.ts`), else the refs it exported
    into this repository, else nothing, which is said. A name that fits captures of more than one sandbox, or exports that the name does not settle, is answered as that and not guessed (flow 5.5, step 4).
- **Never:** decides whether a sandbox exists (it asks: `src/sandbox.ts:1110` refuses to forget
  a sandbox the platform could not be asked about); forks, mounts or removes a volume itself;
  talks to the orchestrator or a stacker; sends a mutation to anything but raildev
  (`src/raildev.ts:50`); hands a secret value to a caller (credentials are reported by name:
  `adoptedCredentials`, `src/sandbox.ts:1233`).
- **Interface:** `rlocal sandbox up | fork | save | templates | exec | sh | run | status | destroy`
  (`src/cli.ts:237`); the functions the MCP server imports (section 3.6).
- **Depends on:** Backboard (GraphQL on raildev); the `railway` CLI for every `sandbox exec` that is not on the held connection (`execStreaming` and `execIn` in `src/sandbox.ts`: the bring-up, `rlocal sandbox exec` and `sh`, the reading and writing of a template's record, an automatic template's hold and release, the disk checks of a fork or a save, and the MCP server's looks, among them) and for
  listing (`listSandboxes`: `rlocal sandbox status` and the bring-up); the public SDK for streams, sessions and files; layer 3.3 for
  the plan.
- **Runs:** the user's machine.

### 3.5 rlocal in-sandbox runtime

- **Purpose:** inside the VM, keep the slice isolated from the environment, reachable from
  outside, and describable.
- **Owns:**
  - **The isolation guard:** nftables table `inet rlocal_guard`, on a machine that sits on a Railway private network, rejecting new connections from
    the machine and every container to the private network's ranges, but for DNS to the machine's own resolvers there, the addresses `--attach-private-network` named, neighbour discovery and the loopback (`guardRules`, `src/isolation.ts:143`). It is
    installed by `rlocal up` before anything else starts (`src/cli.ts:1906`), and also by the daemon at its start, by the ready procedure and before a cron service is run by hand (`src/cli.ts:1154`, `src/cli.ts:1418`, `src/cli.ts:2874`), and exists only in
    the guest's kernel. `RLOCAL_NETWORK_GUARD=off` removes it and starts all the same, which is said as isolation off (`src/isolation.ts:237`). The install and the read-back from the kernel are awaited processes (`ensureGuard`
    is async): the apply waits for both before it builds or starts anything, and the daemon answers meanwhile. With it, on a private network, the resolvers given to every container so private names do not
    resolve, but those of attached services (`src/compose.ts:136`); `RLOCAL_CONTAINER_DNS` gives other resolvers, or `host` for the machine's own.
  - **The router:** a Caddy container that maps each published domain's port to a service,
    serves the canvas site, and, on a sandbox's published addresses, changes what an app's own headers say about who may frame it (`caddyFramedProxy`, `src/preview-headers.ts:68`; `src/compose.ts:572`): each `frame-ancestors` directive of a `Content-Security-Policy` is replaced with the dashboard's origin, so that the dashboard may frame the app and nothing else may, and `X-Frame-Options` is dropped, so an app that restricted framing with that header alone can then be framed by any page. An app that sends neither header is left as it is; a request that carries `X-Rlocal-Headers: app` is answered with the app's own headers; a route that is not published is never rewritten; `--preview-headers app` turns the rewrite off (`src/sandbox.ts:1312`).
  - **The state feed:** `/_rlocal/state.json` and `/_rlocal/changes.json`, files under
    `.railway/local/router/site/_rlocal/` served by the router; written only by
    `src/state-feed.ts`. The state document is kept fresh by a detached refresher process (`src/state-feed.ts:1793`); the changes document is written when an apply ends (`publishChanges`) and made again by a child process of the daemon, not detached, when a generation has gone live (`refreshChangesSoon`, `src/state-feed.ts:1620`). The full form of each document is outside the site's root and is served only to a `GET` that carries the stack's token (`Authorization: Bearer`); any other request for it but a preflight is answered 401. The token is a file in rlocal's state directory, mode 0600, read, or made when no well-formed one is there (32 random bytes), by `feedToken` (`src/compose.ts:36`), which the render of the router's file calls (`src/compose.ts:329`): the router's file of a first `up` is rendered with it, unless the state directory is missing or cannot be written. On the canvas site the router answers a preflight (`OPTIONS` under `/_rlocal/`) with 204 and `Access-Control-Max-Age: 600`. The router's file carries the id of its own render (`routerFileId`, `src/compose.ts`), which the router answers at `/_rlocal/router-file` on its own port (`ROUTER_FILE_PATH`, `src/compose.ts:553`; `routerFileId`, `src/compose.ts:557`; decision router-file-id): the router takes a new file up by itself a moment after it is written (`caddy run --watch`, `src/compose.ts:285`), so an apply whose services came up, and whose render carries an id, asks the router, 150 ms after each answer (an asking is given 1.5 s), until it serves that id, and asks no more once 15 s have passed (an asking in flight then may take the wait to about 16.6 s), before it goes on to say ready or live; past the bound it says the router has not taken the file up and goes on (`routerTookUp`, `src/state-feed.ts:1961`; called at `src/cli.ts:2188`). The feed records the id with the routes, taken from the caller's own render when it has one and from the file on disk otherwise, and drops the front-page answers on record when the id is another than the one recorded before (`src/state-feed.ts:1387`). The refresher asks a public service's front page only once one of these holds: the router serves the file the routes were published with, it has waited 20 s or more for that, as counted at the refresher's own turns (`ROUTER_FILE_WAIT_MS`), or the routes were recorded with no id; until then it asks nothing and looks again, and after it asks when a probe is due (`probeTurn`, `src/state-feed.ts:1982`). The bring-up's own `Preview:` line for an app (its words are `previewLine`, `src/sandbox.ts:3175`) is asked with the feed's User-Agent (`headersOf`, `src/sandbox.ts:3197`), each asking given 4 s, and asked once more when the lines are collected at the end if the first asking gave the line that says the policy could not be read (an address the output had not named when its first asking ended gave no line and is not asked again) (`previewProbes`, `src/sandbox.ts:3126`, `src/sandbox.ts:3137`, `src/sandbox.ts:3140`, `src/sandbox.ts:3160`); an app that still has not answered as itself gets a line that says its policy could not be read, unless this bring-up's output never named its address, and an app that answers and forbids nothing has no line. Run: `test/preview-headers.test.ts` ("the router's file carries the id of its own render", "the feed records the id of the render its routes belong to", "the bring-up's Preview line is never dropped silently"); the apply's wait inside `apply` is read, not run.
  - The workspace's files: the project's git repository at `/work/<slug>`, which the daemon (3.3)
    watches and builds from.
  - The sandbox's own generated secrets, under `/work/<slug>/.railway/local/`, which nothing sent
    from outside replaces. The environment snapshot it is handed (of the environment's secret values only what the forked data was initialised with; its structure, images, domains, volumes and the as-written variables that do not look like credentials are in it as read: `scopeSnapshot`, `src/environment.ts:368`) is put in memory (a tmpfs: `snapshotDirScript`, `src/sandbox.ts:1182`), and that file is never
    on the machine's disk. Read, not run: the `rlocal up` it is given to (`--from-environment`, `src/sandbox.ts:1332`) writes what it read from it to `/work/<slug>/.railway/local/environment.json`, mode 0600 (`src/load.ts:343`), which is on the disk, and the daemon's ready procedure counts on finding it there (`src/cli.ts:1414`): a fork and a named save carry that file, and a start from an automatic template removes it (`TEMPLATE_RECORDS`, `src/sandbox.ts:2556`).
- **Never:** puts in the feed a value it knows for a secret, of four characters or more, where it stands in free text (`serialize`, `src/state-feed.ts:670`; I9 says what that leaves); lets the feed fail a
  command; starts a workload container before the guard, or reaches the environment's services
  unless `--attach-private-network` names them, except under `RLOCAL_NETWORK_GUARD=off`.
- **Interface:** the two feed documents (`kind: "rlocal.state"` and `"rlocal.changes"`,
  `version: 1`); the router's HTTPS ports; the request header `X-Rlocal-Headers: app` that asks
  for an app's own headers; every 3.3 command, run through exec.
- **Depends on:** layer 3.3 (it is the same `rlocal up`), Docker and nftables in the VM image.
- **Runs:** the sandbox VM.

### 3.6 MCP server `railway-dev`

- **Purpose:** the agent's interface: turn tool calls into rlocal calls and say back, in words
  an agent can repeat to a person, what is true.
- **Owns:** the tool schemas and wording; the app view (`mcp/app/canvas.html`, design in
  `mcp/app/DESIGN.md`); the skill (`mcp/skill/railway/SKILL.md`); its records
  under `.railway/local/mcp/` (the bring-up job and the fork job, fork progress, sweep results, last target, the last check of the base and of each fork, `mcp/remote.ts:663`, the copy of what a sandbox's daemon verified, `mcp/server.ts:3013`, and the production addresses a ship looked at, `mcp/server.ts:3096`); the sweep
  (dealing candidates to forks and reading verdicts, `mcp/fanout.ts`); scrubbing of the secret values it knows, those of six characters or more, from what it returns (`scrub`, `mcp/model.ts:1178`, `mcp/model.ts:1180`); a sandbox's secrets never reach this server, so what a sandbox prints is masked by shape only, the password inside a URL (`maskUrlPasswords`, `mcp/model.ts:1146`).
- **Never:** plans, builds or decides a slice itself; talks to Backboard or the platform with a
  client of its own; creates or destroys a sandbox other than through rlocal; returns a secret;
  calls a start that did not finish "ready"; writes to stdout anything but the protocol.
- **Interface:** twelve tools, `railway_plan`, `railway_up`, `railway_status`, `railway_check`,
  `railway_show`, `railway_fork`, `railway_sweep`, `railway_save`, `railway_logs`,
  `railway_env`, `railway_run`, `railway_down` (`mcp/server.ts:128`); resources
  `ui://railway-dev/canvas.html` and `skill://railway/…`.
- **Beside them** (the workspace path of `docs/design/workspace.md`; `mcp/server.ts:304`; always offered:
  the server has no mode switch and reads no `RAILWAY_MCP_WORKSPACE`, `738ec49`, decision
  workspace-is-the-only-path): the
  workspace tools `railway_read`, `railway_search`, `railway_list`, `railway_edit`,
  `railway_write`, plus `railway_open` and `railway_ship`, and `railway_run` with `where`, `edits`, `dev`,
  `check`, `once`, `rerun`, `name`. Each of the five file tools and `railway_run` is one request to the workspace's daemon and one reply
  when nothing is refused (`mcp/workspace.ts`: the requests, the words, no transport); a replacement refused for old text not found, or found more than once, reads the file again for the refusal's words; only one refused as not found, and not a replace-all, is sent again (the edit or the run) when the text is there once whitespace is set aside, up to eight rounds (`settleEdit`, `mcp/workspace.ts:1495`; M11), and a run whose request did not get there is made a second time (below). `railway_open` and `railway_ship` are not one request: each has its own entry below. Finding where a call to this checkout's own sandbox or fork goes does not
  evaluate the Railway file each time: the last evaluation is kept in the server's memory and used again
  while the file found is the same file with the same size and modification time, and a changed file is
  evaluated again (`siteForChannel`, `mcp/remote.ts:96`, called at `mcp/server.ts:2364`; `9c7d34d`); every other caller evaluates as
  before, a call that names a sandbox with `sandbox=` among them (`reach`, `mcp/server.ts:2424`). A `railway_run` request to a service's own loopback that did not get there from its container
  is made again from the sandbox, at the service's in-VM address, and the result says so with the
  command (only for a service the router routes to: one with no such address gets nothing added; and when the second request itself fails the command is given and no result is claimed, `mcp/workspace.ts:1550`); one that cannot be repeated as it stands is given and not run (`requestFromWorkspace`,
  `mcp/workspace.ts:761`; `56897f4`, unit only). The channel to the daemon is
  handed in by a test (`setWorkspaceChannels` in `mcp/server.ts`). `mcp/workspace.ts` imports nothing from `src/`. For the local target the channel is
  the daemon on this machine, reached on its Unix socket through `requestServer`
  (`src/apply-client.ts`, a pinned entry point), one request with an id per call, sent again under the same id while no daemon answers yet, for 15 s at most (`mcp/server.ts:2382`); `railway_up`
  in workspace mode starts that daemon building by itself. For a sandbox
  the channel is the held connection to its daemon, `connectionTo` (`src/connection.ts`, a
  pinned entry point; `mcp/sandboxes.ts` `channelOf`): one stream per sandbox per process, one
  round trip per request. `mcp/` writes into the `where` of a sandbox's reply only what it holds and the daemon does not:
  the sandbox's id as the server holds it, the platform's name for the sandbox and the fork's label, and nothing else: the hash on
  an edit is the agent's argument, as in the hosted tools (W8; `2850922`). **The six here are stand-ins:**
  by decision production-home-3 the production home of read, search, list, edit, write and run
  is the hosted MCP server (3.2), which asks the same daemon the same routes.
  - **Any sandbox of the environment, by name or id** (`mcp/sandboxes.ts`): `sandbox=` on the
    six tools, `railway_status`, `railway_check`, `railway_open` and `railway_ship` is looked up
    among the environment's live sandboxes (`liveSandboxes`: the platform's `Sandbox.name`,
    lineage by `sourceSandboxId`), not in this checkout's record. Where a sandbox this checkout did
    not start keeps its workspace is read from that sandbox's own seed record (`attachById`: the id is already held, so the platform's list is not asked again);
    this checkout's own `/work/<project>` is used only when that record cannot be read or does not arrive within 8 s (`LOCATE_MS`), or within 3 s when sandboxes are listed inside another answer (`LISTING_LOCATE_MS`, `mcp/server.ts`). `sandbox=` on `railway_logs`, `railway_env` and
    `railway_show` reaches any of them (`railway_env` by one exec; `railway_logs` by one `/wait` to its
    daemon and then one exec; `railway_show` by its daemon's `/state` and `/git`); on `railway_save`
    and `railway_down` it names this checkout's base or one of its forks, and on `railway_sweep`
    this checkout's base only (a fork named there is refused: a sweep works from the base); a sandbox this checkout did not start is refused with the way to point the
    checkout at it (they act through rlocal's record, as 3.6 "Never" requires); `railway_fork`
    with `sandbox=` forks only when the name is this checkout's own base; any other sandbox named is refused in words
    (`namedArguments`; `forkNamedRefusal` when the name is still on the call at the handler), since it forks the home and nothing else.
    `railway_check` by name runs in that sandbox's daemon (`/run` with `check`) and says the same
    verdict line as at home (`checkVerdict`); its pages are built from the domains the platform
    lists, less those of services its own state document marks as left out of the slice
    (`pagesInSlice`): one left out by design is listed as not in this sandbox, never as a failure; when that
    document cannot be read, every listed page is requested, and one that does not answer is said and not counted as a failure. Pages asked after a check, here and at home, are asked four at a time at most (`PAGES_AT_ONCE`), each request given 20 s; a page that gives no answer, or a gateway's 502, 503 or 504, is asked again (after 2 s, then 4 s, then every 8 s) while less than 60 s have passed since the asking began (`SETTLE_MS`, `requestSettled`, `mcp/pages.ts:72`), and what it says last is its result; a 500 is the service's own answer and is not asked again. At home, pages asked while the check was in flight are the check's own when `standingPages` says so, and are not asked again. A page that is judged and ends with no answer or a status of 500 or more is a failed check in three places: the words (the result is an error and begins with the page), the structured result (`pages`; a failed `Page` row for each added to the tally the result carries, `recordPages`), and, where `RAILWAY_MCP_TRACE` is set, the trace (`traceOf` in `mcp/server.ts`: `isError` is the result's own, `checks` is the result's tally, `pages` is how many were requested and failed, and when they were asked; `forks` is how many rows the result's fork tree held, when the result has one; `mcp/server.ts:3356`, read). A fork that was asked for has a row in the fork tree before the fork job has said anything of it: `railway_fork` writes the labels it asked for onto the job's record when it starts the job (`startFork`, `mcp/remote.ts:351`), and the tree adds a `forking` row for each label the record holds as being forked or the job was started with, while that job runs, that nothing else shows yet (`askedNotSeen`, `mcp/remote.ts:367`, used at `mcp/remote.ts:1419`). The frame `railway_fork` opened asks again while its tree has no fork row and less than two minutes have passed since it opened, under the frame's other conditions for asking (`forksAsked`, `mcp/app/canvas.html:439`). Run: `test/mcp/tools.test.ts` ("the fork tree has a row for every fork that was asked for, from the moment the fork job is started"); the frame's script is read, not run. `railway_status` with nothing
    running here lists them, each one the platform calls RUNNING asked what it is doing (`/state` on its daemon; any other is given by the platform's word and not asked, `mcp/sandboxes.ts:329`); when the listing takes more than 8 s the platform's list alone is given, or that nothing was listed (`lateListing`, `mcp/server.ts:2537`); a daemon that
    answers and does not serve is said to answer, with its lock's own word (`lockedWords` in
    `mcp/workspace.ts`), never to be "not answering".
  - **What a waiting `railway_status` returns on** (`mcp/remote.ts` `settle`): nothing pending,
    the deadline, a fork newly failed, a failure the feed shows in two differing writes
    (`failingStep`; not again for one already told), or a start gone quiet (`quietOf`: nothing
    heard for 120 s after the builds, 600 s during one, counted from the last write of the start's own log, less the client's own trailing run of "nothing from rlocal up" lines, or from when this caller was last told of it, whichever is later; `mcp/remote.ts:915`, `mcp/remote.ts:881`). A sandbox that answers neither an
    exec nor its addresses is one fact, with what is saved and what the person can do
    (`Unreachable`, `sandboxSilence` in `mcp/server.ts`); an exec that is safe to run twice is run again when the transport gave up, up to two more times, 1.5 s apart, and a command's own failure is never tried again (`execAgain`, `src/sandbox.ts:538`; `SAFE_TWICE`: the prepare, logs, looks, the feed read, the read of a save's record, the check; never a run or an
    edit). A status's look and a check are one exchange each with the sandbox's daemon (a status asks more in three cases: `/state` again every 3 s while a service is still starting, `mcp/server.ts:1364`; `/wait` and then `/state` for a build in flight, `sayBuilding`; `/git` of each ready fork; and a check asks `/git` after when the daemon's reply carried none, `mcp/server.ts:2978`), with a look
    asked for by name: `/state { look: "containers", git: true }` (`stateWithLook`,
    `mcp/server.ts:1492`) and `/run { in: { workspace: true }, check: true, timeoutSec: 600 }`, with `again: true` when a fresh run was asked for and `look: "containers"` only for this checkout's own sandbox (`daemonCheck`, `mcp/server.ts:2865`).
    The daemon runs its own command for the name and refuses any other name with nothing run
    (`LOOKS`, `src/docker.ts:144`; `lookNamed`, `src/workspace-server.ts:368`): a caller never
    sends a command for a look. Where no daemon answers, the server runs the same text by an exec. A fault in a tool's own code (a TypeError, RangeError, ReferenceError or SyntaxError) is never the answer as thrown: `callTool` turns it into words
    (`failureWords`; any other error's message is returned as it was worded, `mcp/workspace.ts:180`); a sandbox that did not answer is said by `sandboxSilence`, and another copy's refusal by `otherCopyWords`. Read, not run: one throw is raised before `callTool`'s `try` and so is not caught there, `railway_run`'s question of which target is meant when a checkout has both a local slice and a sandbox and nothing chooses (`mcp/server.ts:2356`). Two figures are said only as what the code holds: the idle timeout as what this server asks for when it creates a sandbox (`idleAsked`, `mcp/workspace.ts:446`: `RAILWAY_MCP_SANDBOX_IDLE_MINUTES`, else 120), not as the sandbox's own; and how long the platform keeps a capture as rlocal's reading, since no constant and no platform read here backs it (`CAPTURE_KEPT`, `mcp/workspace.ts:448`; both in `idledOut`, `mcp/workspace.ts:450`). A disk the platform captured when it removed a sandbox (a name that begins `teardown.`) is listed apart from the saves, as what it is, and of this checkout's the latest three are named, while those of other checkouts' sandboxes are given as a count only (`mcp/remote.ts:1257`) (`isTeardownCapture`, `mcp/remote.ts:1049`; the listing and its cut to three are `describeSaves`, `mcp/remote.ts:1242`, `mcp/remote.ts:1256`). Run: `test/mcp/tools.test.ts` ("a disk captured at a teardown never stands among the saves"); the idle sentences are read, not run.
  - **The same server inside a sandbox** (`mcp/inside.ts`; design 6.3): home is the sandbox it
    runs in (the local daemon); a call that names a fork or another sandbox, and the client's
    own work (`railway_fork`, `_sweep`, `_save`, `_down`, `_up`, `_ship`, `_open`), is relayed, and so is a `railway_status` that is not a view whenever a client is attached (`mcp/server.ts:3498`):
    one `POST /up { route: "/tool", body: { tool, arguments }, timeoutSec: 3600 }` (the arguments without `cwd`) to the local daemon, which
    sends it up the stream the attached client already holds; that client's handler
    (`connectionTo(…).serve`, set by `mcp/inside.ts` `holdRelay` from `mcp/server.ts`
    `attachRelay`; `answerUp`, `mcp/inside.ts:139`) answers route `/tool` with a tool's name and nothing else (any other request is answered 404): it runs the same `callTool` with the caller's sandbox id and returns its result, or, when the call throws, the error's words as a failed result.
    The connection keeps its own stream open while it serves; detaching closes it
    (`disconnect`). `mcp/` holds no carrier of its own. The skill it serves there is the same
    skill with two passages replaced for that home (where the code is, and the table of where a slice runs) and five rows of its tool table reworded (search, read, list, edit, write); the skill's reference files are served as they are
    (`insideSkill`, `mcp/skill-inside.ts:47`: a rewrite of `mcp/skill/railway/SKILL.md`, not a second copy).
  - **`railway_ship`** (`mcp/ship.ts`): the person's own git on the person's repository, after
    one export by rlocal's exporter (`sandboxExport`, `loadForSandbox`: pinned). It ships the
    commit the sandbox's last check recorded, if that check passed (a failed check after it withdraws the pass), and only when what was verified is a commit with nothing uncommitted, the workspace has not moved since, and the commit it was started from is known (`notShippable`, `mcp/server.ts:3039`). The record is the sandbox's daemon's alone:
    every check that leaves a record is run by that daemon (`/run` with `check: true`) and `/git`
    returns what it recorded; where the server has no channel to a sandbox's daemon the check is
    run by an exec (`remote.checkIn`) and records nothing. This server tells the daemon nothing about what passed. Its file
    (`.railway/local/mcp/verified-<id8>.json`) is a copy of the daemon's record, used only when
    the sandbox's `/git` gave no usable answer (no channel to it, the request failed, or the daemon answered with an error or with a repository that has no commit: `changesOf` then throws, `mcp/changes.ts:92`): by `railway_ship`, whose answer says that is what it is and which then never merges
    (`fileCopyShip`), and by `railway_open` for the hand-over note, whose last-check section says it is a copy of the last verified record as read at the time the note was written, and that the note is not updated afterwards (`handoverNote`, `mcp/open.ts:528`); it does not say whether the record came from the daemon or from this file. After a merge, and when it finds the work already in the target, its result says
    what the merge set off, as known and how (`readAfterMerge`, `describeAfterMerge`): the
    remote's own lines from the push, or the hosting site's (gh's output) when the site made the merge (`mcp/ship.ts:777`), bounded; for a remote that is a repository on this machine, whether it has an executable receive
    hook (`pre-receive`, `update`, `post-receive`, `post-update`), which runs inside a push; for a GitHub remote, the deployments GitHub lists for the merged
    commit, read with the person's gh and waited for within a bound (read once, with no wait, when the work was already in, `mcp/ship.ts:503`); otherwise UNKNOWN, never
    "nothing was deployed". It starts no deployment, and to learn what the merge set off it asks the platform nothing (I11);
    the platform is reached only to find a sandbox named with `sandbox=` and for the export. When
    the merge is a push, the call waits for it until the push has printed nothing for 120 s
    (`PUSH_SILENCE_MS`) and then returns; the push is never stopped (`pushWatched`).
    When the target holds the verified tree (merged or squashed), the result ends with the three
    things to tell the person (`closingLines`) and then production's public addresses as far as
    they are known without an API client, or, when this machine looked at production for a
    caller inside a sandbox, how to ask again (`railway_ship look=true`) (`productionAddresses`: the
    Railway file's domains, the environment's record on disk; `addressesIn`: the remote's lines).
  - **`railway_open`** (`mcp/open.ts`): one script (`prepareScript`, `mcp/open.ts:162`), sent as one exec and sent again only when the transport gave up (`SAFE_TWICE`, `mcp/remote.ts:623`), that prepares the sandbox for the host (the
    `.profile` guard, this server's dependency installed, the server started and asked, and registered for the agent inside, the hand-over
    note) and looks at six things it changes nothing of: which agent CLIs a login shell finds, whether a login shell runs, whether the host's server is on the disk, whether it is running, which hosts' state is on the disk, and whether the workspace is a git repository. After it the tool attaches the relay and, when the host's server is running, tells the sandbox's daemon its pid (`registerHost`, `mcp/open.ts:486`: `POST /host`); adding the environment in the host is the person's step. The server is judged by being
    started there once and answering `initialize` with a result and `tools/list` with at least one tool (`probeSource`, bounded by
    20 s of silence and 60 s in all), not by its dependency's directory existing: one that does
    not answer is reinstalled once from clean and asked again (`serverStepScript`), and is
    registered only when it answers (`registerStepScript`); a server that still fails is said in
    one line with its own error, never "done", and a registration already there is called stale.
    What the daemon says of the sandbox as an agent's home leads the result, here and in
    `railway_status` (there after the line that says a named sandbox is not this checkout's, when it is not)
    (`describeHome`: `/state`'s `orphanedTurns`, `homeFit`, a lock that is not
    serving, `loop.blocks` of a second or more, and a copy's data that is `unknown`; of a named sandbox that is not this checkout's, the same without `loop.blocks`, each said as that sandbox's, `mcp/open.ts:316`). A sandbox is never offered a local port another
    identity was opened on, and a port asked for that another identity had is refused (`chooseDoorPort`, `mcp/open.ts:393`; the record in the file `RLOCAL_DOORS_FILE` names, else `~/.cache/railway-local/doors.json`, `mcp/open.ts:356`;
    enforced where the door is opened, `test/door-a/door.ts`). It does not start the host's server (the host's own
    launcher does) and removes nothing of a host's state (`f1ab050`). It writes the login-file lines a host's
    launcher meets (one marked block kept first in `/root/.profile`, and in the first of `.bash_profile` and `.bash_login` that exists: after the marker line, first the settle's own line, `settleShellLine` of `src/settle.ts`, a pinned entry point, since `5527531`; then two variables; then, in `.profile` only, the guard), says of every copy it can tell is one (a fork; this checkout's own sandbox started from a template or resumed), that the host takes it for a new environment (`d657d4f`), and starts the sandbox's counted session from
    outside when its daemon says none runs or no daemon answers, and not when the daemon answers without saying; it then waits up to 30 s for the daemon to say it runs (`ensureSession`, through `startSession`, a pinned entry point).
  - **What changed** (`mcp/changes.ts`): branch, commit and its tree, base, the commits since it, uncommitted changes, the stat and (when asked for) the diff, with where the workspace is and the daemon's standing of the last check (one of `verified`, `lastCheckFailed`, `verifiedInSource`, or none), read from
    the workspace's own git by one `/git` request to its daemon (`changesOf`, `mcp/changes.ts:81`; the reply's keys, `changesFrom`, `mcp/changes.ts:90`), outside the build barrier; no
    checkout on this machine is read.
- **One wording.** The server's instructions, tool descriptions, status lines and skill
  (`mcp/skill/`) say the workspace model: the sandbox is the workspace and the code is edited
  there. The old path's words file and its skill, which held every sentence about editing a
  checkout, are deleted; nothing in `mcp/` reads the follower's record.
- **Reaches rlocal only through:** `bin/rlocal` as a child process, and these imports, pinned by
  `test/architecture.test.ts`:

  | Module | Values |
  |---|---|
  | `src/load.ts`, `src/check.ts`, `src/diff.ts` | `load`, `check`, `diffApplied` |
  | `src/evaluate.ts`, `src/graph.ts`, `src/link.ts` | `evaluate`, `findConfigFile`, `projectSlug`, `mapTrees`, `projectRoot`, `warmToken` |
  | `src/plan.ts`, `src/state.ts`, `src/ui.ts` | `CRON_KEY`, `ROUTER_KEY`, `STORAGE_KEY`, `StateDir`, `mask` |
  | `src/docker.ts` | `LOOKS`, `LOOK_MOUNTED`, `LOOK_PS`, `containerLogs`, `dockerAvailable`, `sleep` |
  | `src/sandbox.ts` | `MAX_FORKS`, `SANDBOX_SIZES`, `attachById`, `autoTemplateName`, `chooseStart`, `describeTemplate`, `execIn`, `forkLabels`, `loadForSandbox`, `nearestWanted`, `pickBox`, `planInSandbox`, `readRecord`, `readTemplateRecords`, `remoteRlocal`, `sandboxExport`, `sizeNameOf`, `toSandboxSize`, `useTarget` |
  | `src/connection.ts`, `src/apply-client.ts` | `connectionTo`, `disconnect`, `lendConnection`, `lentPathFor`, `startSession`, `requestServer` |
  | `src/raildev.ts` | `heldToken`, `listCaptures`, `listTemplates`, `liveSandboxes`, `mintToken`, `panelUrl`, `sandboxRoom`, `templateName` |
  | `src/settle.ts` | `settleShellLine` |
  | `src/state-feed.ts` | `FEED_PATH`, `FULL_FEED_FILE` |

  `lendConnection` and `lentPathFor` crossed by decision fork-job-borrows-the-servers-stream (`6d0b13c`): the server
  lends the stream its relay holds, on a unix socket, and the fork job borrows it for the base (`lendRelay`,
  `mcp/remote.ts` `forkJobEnv`).
  Three of these crossed since `f1ab050`, each for one use: `startSession` (`railway_open` starts the
  counted session from outside), `mapTrees` (which directory a service's code is in, for a project read
  from a linked environment: the core's answer, never the server's own guess), `settleShellLine` (the
  login files' first line is the daemon owner's, not a copy of it).
  Three more crossed with the daemon's named look: `LOOKS`, `LOOK_MOUNTED` and `LOOK_PS`
  (`src/docker.ts:144`, `src/docker.ts:143`, `src/docker.ts:142`). The text of a look (what runs, what is mounted, the
  guard) is the daemon's; the server takes it from there for the execs of its own that read what runs or what is mounted: the look where no daemon
  answers and the exec check, which ends with it (`LOOK_COMMAND`, `mcp/remote.ts:491`, `mcp/remote.ts:639`), and each command it runs by exec (`runScript`, `mcp/fanout.ts:445`: `PS_COMMAND` and `MOUNTED_COMMAND` in
  `mcp/fanout.ts`), so the daemon's look and the server's exec are one text and cannot differ.
  Three more crossed for `railway_up`'s note on how a start will begin (flow 5.2a, step 4): `autoTemplateName`,
  `chooseStart` and `nearestWanted` (`src/sandbox.ts:1891`, `src/sandbox.ts:1732`, `src/sandbox.ts:2031`). The rule is the
  one `sandbox up` applies, called and not copied.

- **Runs:** the user's machine, as a child of the agent host; and, once `railway_open` has registered it there, inside the sandbox as a child of the agent CLI (`insideServerConfig`, `mcp/open.ts:88`), where `selfOf` (`mcp/inside.ts:46`) tells it that it is at home.

### 3.7 Agent and host; dashboard panel; harnesses

- **Agent and host (T3 Code, Claude Code):** through door B the agent's loop, keys and
  configuration stay on the person's machine. What goes into a sandbox is the seed, which leaves
  out untracked files that by their name hold secrets and the agent's untracked configuration
  (`.claude`, `.mcp.json`; `neverPart` in `src/sync.ts`, used by `src/seed.ts`); a file the person
  committed travels as a commit like any other. Through door A the host's agent runs in the
  sandbox by design (`docs/DIRECTIVES.md`, 7c; decision agent-outside-is-door-b-only;
  `railway_open`, 3.6). The agent edits a sandbox's code in the sandbox (section 7); on the local
  target it edits the directory on the person's machine with the host's file tools (`mcp/skill/railway/SKILL.md:21`).
  Not our code.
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
| What a template contains (slice, data, sync manifest) | rlocal client | `/work/.rlocal-template.json` on the template's disk (authoritative); `.railway/local/templates.raildev.json` in the checkout that saved it (a copy without the file list) | `src/sandbox.ts:3900` | a sandbox started from it is asked (`src/sandbox.ts:3736`) |
| Idle timeout and teardown schedule | Backboard | Temporal workflow `sandbox/lifecycle/<id>` | signals from create, heartbeat, exec, destroy | GraphQL `Sandbox.idleTimeoutMinutes` |
| Which sandbox and forks belong to this checkout; their domains, labels, size, mounted forks, last `up` arguments; which of them it destroyed and the platform has not yet said are gone | rlocal client | `.railway/local/sandbox.raildev.json`; `sandbox.raildev.destroying.json` | `src/sandbox.ts` only | MCP reads it through `readRecord`; existence is re-checked with the platform before reuse; a destroying entry is closed only when the platform no longer has the sandbox (`src/sandbox.ts:4617`) |
| What of rlocal's own code was last sent to each sandbox | rlocal client | `.railway/local/sandbox.raildev.sync.json`; marker `.rlocal-sync` in `/opt/rlocal` | `src/sandbox.ts` (`stageSync`) | a start that finds a different marker sends the whole of rlocal again. The project's tree is not sent and has no such record |
| The code: the workspace, its branch, its generation, which generation is live | The daemon (3.3), in the sandbox or on the local machine | the git repository at `/work/<slug>` (on the local target, the project's directory); the generation and `applied` in the daemon | the daemon's watcher (`src/workspace.ts`), whoever wrote the file: `/edit`, a command, a host's own tools | `where` on the replies that carry it (sandbox, branch, generation; 3.3 says which do not); `/state`; `/git` |
| How each service takes an edit: its mode, its dev command, what was tried | The daemon (3.3) | `.railway/local/dev.json` in the workspace's state directory, so a fork, a save and a resume carry it | `src/dev-mode.ts` | `/state` (`modes`, with `found` and `doing`); the `/dev` request |
| The plan the daemon classifies edits against: the arguments of the last applied `up` | rlocal planner (the `up` that applied) | `.railway/local/applied-up.json`, mode 0600 (one per machine: a sandbox has its own) | `src/applied-plan.ts` (`writeAppliedPlan`), called by `up` in `src/cli.ts` only | the daemon reads it at its start and on `POST /plan` (3.3); `/state` (`plan`) |
| That one daemon serves this workspace | The daemon (3.3) | `daemon.lock` in rlocal's state directory | `src/apply-client.ts` (`takeDaemonLock`, `dropDaemonLock`) | a second daemon reads it and exits naming the holder |
| What the last check verified: generation, commit, tree | The daemon (3.3) | the daemon's record in the sandbox | `src/workspace-server.ts` (`recordCheck`, `src/workspace-server.ts:3211`; `writeVerified`): the last check's answer, whichever it was, only when the daemon itself ran the check (a pass is what was verified; a failure is written too and withdraws the pass before it, `src/workspace-server.ts:3216`; with no commit in the workspace the record is removed instead); and again after an apply or a seal, to drop the check's own answer and keep what was verified (`forgetCheck`) | `/git`; the MCP server keeps a copy in `.railway/local/mcp/verified-<id8>.json`, used only when the sandbox cannot be asked |
| The sandbox's work, outside the sandbox | rlocal client (the exporter) | refs in the repository the sandbox was seeded from: `refs/remotes/rlocal-<id8>/<branch>`, `refs/rlocal/<id8>/…` | `src/export.ts` (the refs of a seed being made, also under `refs/rlocal/`, are `src/seed.ts`'s) | git; those refs are the only record of what was exported |
| The plan inputs remembered between runs: slice, public domains, environment ids, frame origins, applied services | rlocal planner | `.railway/local/state.json` (one per machine: the checkout has one, the sandbox has its own) | `src/state.ts` | `rlocal plan --json`, the feed |
| Generated secrets | rlocal planner, per machine | `.railway/local/state.json`, mode 0600; the sandbox's never leave it | `src/state.ts` | masked forms only |
| What a live environment was when read (variables included) | rlocal planner | `.railway/local/environment.json`, mode 0600; in a sandbox, `environment.snapshot.json` in a memory-backed directory, handed over in the bring-up's exec, that file never written to the disk (`src/sandbox.ts:1182`), and, read not run, what `rlocal up` reads from it written to `.railway/local/environment.json` on the sandbox's disk as anywhere else (`src/load.ts:343`; 3.5); what was handed is kept on this machine, mode 0600 (`src/sandbox.ts:1200`) | `src/load.ts:343`, `src/sandbox.ts:1220` | `rlocal drift` compares it with the environment now |
| Which environment a directory means | rlocal planner | `.railway/local/link.json`; else the Railway CLI's config, read only | `src/link.ts` | `rlocal link` |
| What runs in a stack now: services, states, builds, checks, volumes, timings | In-sandbox runtime (or the local runner) | `/_rlocal/state.json`; private half in `.railway/local/feed.json` | `src/state-feed.ts` only | HTTPS GET; `updatedAt` says when |
| What the workspace changes against its git HEAD | In-sandbox runtime (or the local runner) | `/_rlocal/changes.json` | `src/state-feed.ts:1575`, called by the apply in `src/cli.ts`, from the workspace's own repository. Nothing is computed outside and shipped in: for a sandbox `shipChanges` returns before it sends (`src/state-feed.ts:1662`) | HTTPS GET, keyed by `changes.updatedAt` in the state document; the MCP server asks the daemon instead (`/git`, `mcp/changes.ts`) |
| Where a machine came from (template name, what each volume began as) | rlocal client | `/work/.rlocal-origin.json` (the origin file) | `src/sandbox.ts:2967` | the feed's `template` field (`src/state-feed.ts:1478`) |
| Isolation guard state | In-sandbox runtime | the guest kernel (nftables); not on disk | `src/isolation.ts` | `rlocal check` (Isolation rows) |
| An apply server is running for this project | rlocal planner | `.railway/local/apply-server.json` and a Unix socket | `src/cli.ts` (`serve`) | `bin/rlocal` asks it; exit 76 means none |
| Follower status (one left behind by older code only; 3.3) | rlocal follower | `.railway/local/follow*.json` and its log | `src/watch.ts` | `rlocal status`, `following()` |
| An MCP job in flight, fork progress, sweep results | MCP server | `.railway/local/mcp/` | `mcp/server.ts`, `mcp/remote.ts`; fork progress files are written by `rlocal sandbox fork --log-dir` | `railway_status` |
| Where a project copy was last started (local or sandbox) | MCP server | `.railway/local/mcp/target-<instance>.json` | `mcp/remote.ts:154` | read to pick the target |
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
   (`mcp/remote.ts:302`) and returns; `railway_status` polls the job log and the sandbox.
3. `[client]` reads its record; if a sandbox is recorded, asks Backboard whether it still runs
   (`sandbox` query). Otherwise resolves `--volume <service>=fork` to environment volume
   instances (`environment` query) and sends `sandboxCreate` (`src/sandbox.ts:2653`).
4. `[BB]` authorises, writes the `Sandbox` row, writes each `SandboxVolume` row, asks the
   platform to fork each volume, creates the factory VM with the forks mounted, links the row,
   starts the lifecycle workflow (`packages/backboard/src/controllers/sandboxes/create.ts`).
5. `[platform]` clones each volume copy-on-write on its source's stacker and boots the VM.
6. `[client]` polls `sandbox` until RUNNING with its domains and records the sandbox.
7. `[client]` one exec carries what the sandbox lacks (`src/sandbox.ts:575`): the changed
   files of rlocal (to `/opt/rlocal`), `.railway/local.env` as it is in the checkout
   (`src/sandbox.ts:1400`), and, if forks are mounted, the environment's snapshot read with queries, so
   the forked database's own credentials are used. With a seed it also carries the seed record
   (`seed.json`, written to `/work/.rlocal/seed.json`): the sandbox, its branch, the seed's
   commit, and where the work goes back to, which is this machine's hostname and the checkout's
   path. The project's tree is not in it: the seed, a
   git bundle of the checkout's commit with what is uncommitted as one labelled commit
   (`src/seed.ts:24`), goes beside it through the Files API, and the exec's script checks it,
   fetches it and checks it out on a branch named for the sandbox (`seedScript`, `src/seed.ts`).
   A checkout a sandbox cannot be seeded from is refused before anything is created. The client
   starts the daemon as the sandbox's durable session, and the same exec then runs step 8
   (`src/sandbox.ts:1304`).
8. `[runtime]` `rlocal up` inside: plan → **guard** → router and feed → pull or build images →
   waves: data, pre-deploy, services → feed says `up` (`src/cli.ts:1844`). A first up is in dev
   mode (`src/beside.ts:23`; 3.3).
9. `[client]` starts no follower and ships nothing more: the daemon inside watches the
   workspace. After a bring-up verified ready, flow 5.2a's save is started beside it.
10. `[MCP]` `railway_check` asks the sandbox's daemon (`/run` with `check`): it starts the production
    image of the generation beside the dev servers, runs `rlocal check`'s rows there, records the
    check's answer, pass or failure, and the tool reports each row.

### 5.2 Bring-up from a template (S7)

1. `[MCP]` `railway_up template="<name>"` → `[client]` `sandbox up --from-template <name>`.
2. `[client]` `sandboxCreate` with `template: { name }` and no volumes.
3. `[BB]` resolves the checkpoint, forks each volume the checkpoint holds, boots from its disk.
4. `[client]` reads `/work/.rlocal-template.json` in the new VM, refuses a template of another
   project, adopts its sync manifest, writes the origin file, waits for Docker.
5. `[client]` sends only what of rlocal's own code differs. The workspace on the saved disk is
   inherited as it lay, uncommitted changes included (a named save, a capture, a resume); the
   checkout's code goes in only when that disk holds no workspace (`src/sandbox.ts:1778`). The
   daemon runs the ready procedure before anything is applied to the copy (3.3). A named save or a capture keeps the records of the work that was saved; the same step as in 5.2a writes only this sandbox's public domains and frame origins, into `state.json` and into the options of the plan the daemon was last handed (`applied-up.json`), before the daemon's session is started (`templateRecordsShell` with `named`; chosen at `src/sandbox.ts:2997`; a template named by hand whose name is an automatic template's, `automaticNamed`, is settled as an automatic one). A record that cannot be read or written back is named in the step's line and warned of (`templateRecordsUnread`). Run: `test/sandbox.test.ts` ("a start from a named save keeps the saved work's records, and takes this sandbox's addresses and frame origins into them"). `[runtime]`
   `rlocal up` with the template's slice finds the images already built.

### 5.2a Bring-up from an automatic template

1. `[client]` after a bring-up is verified ready, a process of its own saves the sandbox's disk
   as a template **without data** (`includeVolumes: false`), under a name derived from what its
   built images depend on. The bring-up does not wait for it. That process first asks the sandbox's daemon `POST /images` (30 s at most; `src/sandbox.ts:3933`, `src/workspace-server.ts:2939`): of each code or function service that is applied, whether the image it runs is built from the workspace (`imageOfTree`, here counting a service whose source is mounted over its image as built while nothing that forces a build has changed; `src/cli.ts:1256`). It saves nothing, and says why in one line, unless the daemon answers, says it knows, and every row passes (`automaticSaveRefused`, `src/sandbox.ts:2620`). Run: `test/sandbox.test.ts` ("no automatic template is saved from a sandbox where a code service's image is not built from its workspace, or where that cannot be told"); the request itself is read, not run.
2. `[client]` the next first bring-up whose inputs give the same name starts from that
   template (`src/sandbox.ts:1732`, `chooseStart`), with fresh forks of the environment's volumes as they
   are now. An automatic template is taken for its images only: its repository is another sandbox's
   and the checkout's seed replaces it (`src/sandbox.ts:1778`). What the bring-up it was saved from recorded in rlocal's state directory on that disk is settled by one step of the first exec, after the disk is checked as saved and before the daemon's session is started or `rlocal up` reads anything (`templateRecordsShell`, `src/sandbox.ts:2567`; placed at `src/sandbox.ts:1388`). The lists are `TEMPLATE_RECORDS` (`src/sandbox.ts:2556`): nine entries are removed where they exist (`applied-up.json`, `environment.json`, `dev.json`, `feed.json`, `probes.json`, `changes-inputs.json`, `compose.early.json`, `workspace/verified.json`, `beside`), four keys are taken out of `state.json` (`environment`, `images`, `slice`, `startTimeout`), and its public domains and frame origins are set to this sandbox's (removed when it has none). Kept: the build records and their images, the generated secrets and ports, the hold port and the feed's token. The step never fails the start; when it says nothing, the bring-up warns that what is planned may follow the other bring-up's records. Run: `test/sandbox.test.ts` ("a start from an automatic template drops what the bring-up it was saved from recorded, and keeps the build records", "a template's records are settled after its disk is checked and before the daemon's session is started"). `--no-auto-template` turns both off.
   The checkout's record says so with `environmentData` (`src/sandbox.ts:150`): set when a
   sandbox started from a template is on forks of the environment's volumes as they were when
   it was created, absent when its data is the template's. The tools' data lines read it, so
   they say "the environment's volume" and not "the data saved in the template" (`dataOrigin`
   and `truthOf` in `mcp/remote.ts`).
3. A template that carries data is not started from automatically.
4. `[MCP]` `railway_up` for a raildev sandbox that this checkout does not have yet, with no template, fork or resume named, says how the start will begin by the start's own rule: `startChoice` (`mcp/remote.ts:1216`) computes the automatic template's name with `autoTemplateName` and applies `chooseStart` to the platform's list of templates, read within 1.5 s or taken from a reading less than 10 s old. From an automatic template the note names it; a start from nothing, or one whose list was not read in time (which claims neither), is noted only when there are saves the start passes by (`passedBySaves`, `mcp/server.ts`). The start reads the list itself afterwards, so a template saved or deleted in between can make the two differ.

### 5.3 Edit → live → verified (S1, S3, S5)

1. The agent edits a file in the sandbox: `[MCP]` `railway_edit` or `railway_write`, an `/edit`
   request to the daemon (an edit of a file that exists carries the hash the agent read, W8); or
   a command it runs there (`railway_run`); or, through door A, the host's own tools on the disk.
2. `[runtime]` the daemon's watcher counts a generation for the change (`src/workspace.ts`) and
   the daemon sorts it (`src/dev-mode.ts:289`): to a dev server, which reloads by itself; to a restart
   of the service on its mounted source; or to a build of the services whose inputs changed, with
   a pre-deploy only when it is due (3.3). The edit's reply names the generation and, per service
   touched, the mode. An `/edit` asked with `confirm` (or `wait`, the same) answers with its own
   confirmation when the edit is made live with no build: per service how it was made live (`reload
   seen`, `restarted`, `served on request`, `installed`, `pre-deploy run`, `not confirmed`, or `not
   loaded` for prose that no source file of the service names, where nothing is waited for or
   restarted; `Synced`, `src/dev-mode.ts:380`), `buildFailed` when a dev server broke on it, and at once
   `building` when a build is what makes it live (`editLive` in `src/workspace-server.ts`; `79eda73`,
   `6d28fea`; unit only). In the reply's per-service modes, a touched service whose chosen mode says its image is not built from this workspace has, in place of a mode, the sentence that the edit does not reach it (`NOT_REACHED`, `src/workspace-server.ts:44`, `src/workspace-server.ts:3275`). An edit written while a hold is in force carries `hold` (who holds, and until when; `src/workspace-server.ts:3294`), and `railway_edit` then says the generation is written and not building, and for how many more seconds the hold runs unless renewed (`mcp/workspace.ts:1056`). The hold starts nothing, so no sync confirms a reload until it lifts; a dev server takes the file from the mounted tree all the same. For a service whose pending changes its dev server takes by itself (`takenByItself`, `src/dev-mode.ts`: no install, no pre-deploy command, no restart by rule, no build) the daemon watches for the reload read only (`reloadWatched`: the containers' output and health, nothing started, nothing recorded) and the router's hold passes a request for that service once it is seen, labelled with the pending generation (`X-Rlocal-Reload: seen`; `hold` and `watchReload` in `src/workspace-server.ts`); the sync at the hold's end is what applies the generation. The edit's `hold` names those services (`passes`) and the ones that wait for the hold's end (`waits`), and `railway_edit` says each as it is. Run: `test/workspace.test.ts` ("an edit's reply says of a service whose image is not built from this workspace", "an edit written under a hold says the hold"). For `installed`, when none of the paths the edit changed for that service is a lockfile and the daemon finds one in the service's source directory, it names it (`lockfileNotChanged`, `src/dev-mode.ts:392`), and `railway_edit`'s result says that it was not changed and that the production image's build installs from it as it is, in that service's line and again in the result's last line (`lockfileLeft`, `mcp/workspace.ts:990`).
3. `[runtime]` the feed moves through its phases; `/state` says which generation is live.
4. `[MCP]` a workspace tool's result that carries the daemon's `where` begins with the sandbox, the branch and the generation, and whether that
   generation is live (`mcp/workspace.ts:262`). `railway_run`, `railway_check` and `railway_logs` wait at
   the daemon's barrier until the generation they need is applied, or say that it failed to build
   (`src/workspace-server.ts:2103`). A failed generation does not refuse a command: `railway_run` runs
   where its service is running, against what ran before the failed edit, and the reply says so first
   (`ranBesideFailure`). After a failed generation, refused only: a check, and a command in a service that is itself not running
   (`notRunning`) (`src/workspace-server.ts:3439`; `dd6f5b7`, unit-tested in `test/workspace.test.ts`).
5. `[MCP]` `railway_check`: the daemon starts the production image of the generation beside the
   dev servers (`src/workspace-server.ts:3476`), runs the rows on that set, and records the check's answer: for a pass what was verified (generation, commit,
   tree), and a failure too, which withdraws the pass before it (section 4). An edit that is live is not verified until then.
6. Panel: Architecture and Changes update from the feed within its poll interval.

### 5.4 Fork, sweep, keep one (S2, S9)

1. `[MCP]` `railway_fork count=n` → `[client]` `sandbox fork --count n --log-dir …`.
2. `[client]` reserves labels under the record's lock and asks the base's daemon to seal
   (`/seal`): the daemon takes the production set down if one is up (`src/workspace-server.ts:1817`), freezes the
   workload (the default seal) and writes this take's manifest. Then n `sandboxCreate` with
   `sourceSandboxId` go out together, each asked again only on the platform's own word that
   nothing was made.
3. `[BB]` under a per-source lock: forks the source's disk and each of its volume forks.
4. `[client]` when the last copy is answered: the after-check on the base, then `/unseal`. Each
   fork is recorded as soon as it exists; once RUNNING its own disk is checked against the
   manifest, its daemon runs the ready procedure (its own branch, `src/workspace-server.ts:2020`), and
   `rlocal up` runs in it with the base's slice and mounts (`forkUpArgs`), on its dev servers. A fork's disk carries its base's records with the base's addresses: the fork's own public domains and frame origins are written into them by the same step as a named save's, before its daemon's session is started (`src/sandbox.ts:3455`; run: `test/sandbox.test.ts`, "a fork's disk has its own addresses and frame origins written into its base's records before its daemon starts").
   A fork whose disk is not vouched is destroyed, not handed over.
5. `[MCP]` `railway_sweep` deals one candidate to each ready fork: a command, or edits made in
   that fork's own workspace and built there and then a command (`mcp/server.ts:2256`), run in the named
   service's container, with the mount and guard reading in the same exec; verdicts go to
   `.railway/local/mcp/sweep.json`.
6. `[MCP]` `railway_down keep="<label>"` → `[client]` `sandbox destroy --keep`: each other fork's
   work is exported, then `sandboxDestroy` → `[BB]` lifecycle workflow tears each down and removes
   its forks. The kept fork becomes home (`Saved.home`); each destroyed fork is kept as destroying
   until the platform no longer has it (I5).

### 5.5 Save and resume (S7)

1. `[MCP]` `railway_save name=…` → `[client]` `sandbox save`.
2. `[client]` a named save is taken under the daemon's seal, as a fork is: the production set
   taken down, the workload frozen, the manifest written; the template record goes onto
   the sandbox's disk. The automatic template's save is taken without a seal (3.4).
3. `[BB]` `sandboxCheckpointCreate`: captures the disk, forks each mounted volume, writes the
   `SandboxCheckpoint` row last. With `includeVolumes: false` (`src/raildev.ts:458`) the disk alone
   is saved, and a sandbox started from it is given fresh forks of the environment's volumes.
4. `[client]` unseals and records the template in the checkout. Resume is flow 5.2; by name
   (`railway_up` with `resume`) `chooseResume` (`src/sandbox.ts:4303`) answers one of six things: a running sandbox of that name or id; else `ambiguous`, when the captures and saves that fit the name come from more than one sandbox (`src/sandbox.ts:4308`); else the newest capture or save that fits; else the refs exported into this repository, as one branch when the name or the id settles which; else `several`, the exports listed and none guessed; else `nothing`.

### 5.6 Ship (S4)

1. `[MCP]` `railway_ship` (3.6): `[client]` exports the sandbox's commits into the person's
   repository (`sandboxExport`), and the sandbox's daemon is asked what its last check recorded
   (`/git`).
2. `[MCP]` with the person's own git, on the person's repository (`mcp/ship.ts`): the recorded
   commit is pushed to a branch; a pull request is opened if asked, with the person's gh (the one
   already open is used; without gh the result gives where to open one); it is merged if asked,
   only when the sandbox's own daemon gave the record (never on this machine's copy of it) and
   only when the merge is predicted to produce the tree that was verified (`predictMerge`,
   `mayMerge`). The person's approval of the `railway_ship` call in their agent host is the
   confirmation, and nothing asks a second time (`shipConfirmation`). A merge made by the
   hosting site is read back afterwards and said to be unverified if the target moved meanwhile.
   Nothing is checked out and no local branch moves.
3. Railway deploys from the repository. **No layer here deploys** (I11): the result says what the
   merge set off as far as that can be known, otherwise UNKNOWN (`readAfterMerge`).
4. `[planner]` `rlocal drift` compares the kept snapshot with the environment now and says
   whether the copy is behind.
5. On raildev there is no GitHub integration; the deploy is a labelled stand-in in the harness
   (`test/harness/ship.ts`). See section 11.

### 5.7 Review in the panel (S6)

1. `[MCP]`/`[client]` give the person the panel URL (`src/raildev.ts:635`).
2. Panel asks Backboard for the sandbox and the environment's live sandboxes and volumes.
3. Panel fetches `/_rlocal/state.json` from the sandbox's `canvas` domain every few seconds and
   `changes.json` when the state document says it changed.
4. Preview frames each public service's domain (from Backboard, never from the feed); Terminal
   opens a shell session with a token from `generateShellToken`.

### 5.8 Local Docker with no Railway file (S8)

1. `[planner]` finds no `.railway/railway.ts`; resolves the directory's link
   (`resolveSource`, `src/link.ts:198`): the flag, rlocal's own link, the environment an earlier `--from-environment` left in `.railway/local` (`src/link.ts:217`), then the Railway CLI's link. With none of the four it refuses, naming the ways to link.
2. `[planner]` reads the environment (queries), keeps the snapshot at mode 0600, maps services
   to directories (`mapTrees`), plans with deployed images for everything not under edit.
3. `[planner]` `rlocal up` on this machine: no guard (not on a private network), builds, waves,
   feed served by the local router. The daemon it leaves watches the directory and applies each
   save, as in a sandbox (3.3); no follower is started.
4. `[MCP]` the same tools with `target="local"` call `load` and `check` in process; the workspace
   tools reach the daemon on its Unix socket (`requestServer`).

### 5.9 Teardown

1. `[MCP]` `railway_down` stops the slice (`rlocal down` inside) and keeps the sandbox;
   `destroy=true` → `[client]` `sandbox destroy`.
2. `[client]` first exports each sandbox's work into the person's repository, and tells the
   platform `discard` only when that export is verified complete; otherwise the platform captures
   the disk before it tears the sandbox down (`src/sandbox.ts:4541`). (A copy that was refused
   before anything was started on it is destroyed with `discard` and no export: E2.) It sends `sandboxDestroy` per
   sandbox (on a ledger project: destroys every sandbox, waits until none is live, deletes the
   project), and moves each destroyed sandbox out of its record into the destroying list, which
   is closed only when the platform no longer has the sandbox (`src/sandbox.ts:4617`; I5).
3. `[BB]` the lifecycle workflow deletes the VM, tombstones the row, waits for the machine to be
   gone, removes each fork with proof, closes each row. A failed teardown is retried forever.
4. `[BB]` the reaper finds any fork whose owner is gone and repeats step 3 for it.
5. With no call at all: the idle timer (120 minutes as rlocal asks by default; `--idle-minutes`) starts step 3.

## 6. The experience

The experience is part of the system (`docs/DIRECTIVES.md`, 7a): what the person asks, where
the agent works, what each party sees and waits for, and which layer delivers each beat. This
section describes what the code does today, which is the workspace model (directive 7b: the
sandbox is the workspace; section 7).

**Where the agent works:** in a sandbox job, in the sandbox. It reads, searches and edits the
workspace with `railway_read`, `railway_search`, `railway_list`, `railway_edit` and
`railway_write`, and runs commands there with `railway_run` (3.6). Files on the person's machine
are not what runs; a result notes when they changed and blocks nothing (`mcp/server.ts:2776`). Through
door A the host's agent runs inside the sandbox (`railway_open`). In the local job (S8) the
workspace is the directory on the person's machine, edited with the host's own file tools
(`mcp/skill/railway/SKILL.md:21`).

**What the person sees:** the agent's thread in the host, with the MCP app view inline for six
tools (`railway_plan`, `railway_up`, `railway_check`, `railway_show`, `railway_fork`,
`railway_sweep`; `mcp/model.ts:563`); and, for a sandbox, the dashboard panel in a browser.
Status, logs, env, run, save and down answer in text only, so polling does not stack frames. A status that draws no frame carries its facts as structured content too (`leanStatus`, `mcp/model.ts:1158`): where there are forks, each fork's row has what sets it apart when anything is known (`differs`), and `forksReadAt` is the time the snapshot was made.

| Job | The person asks | Beats: what is seen and waited for → the layer that delivers it |
|---|---|---|
| S1 Iterate | "Change X and show me." | (1) Plan drawn → MCP, in process. (2) Sandbox created, the code seeded into it, built, started: the agent polls `railway_status`, the view refreshes itself; the wait is VM boot, the seed and the builds → client, Backboard, platform, runtime. (3) The agent edits in the sandbox; the daemon makes the edit live without an image build where the service has a dev server or restarts on its mounted source, and says per service which; the wait is the reload, or the rebuild of the touched service → daemon. (4) `railway_check`: where a service is in dev mode the daemon first starts the production image of that generation beside the dev servers (the production set; the stores are shared, 3.3), then runs the rows; live is not verified until then → daemon, told by MCP. (5) The person opens the preview address or the panel; Changes shows the workspace's diff against its own git HEAD → panel, feed. |
| S2 Verify a migration | "Is this migration safe on real data?" | (1) `railway_up` with `volumes={"db":"fork"}`: the wait adds the volume fork → Backboard, platform. (2) The DATA and PRODUCTION lines say what is mounted and that production is unreachable → MCP, read inside the sandbox. (3) The migration runs with `railway_run` in the service's container; output and exit code → MCP through exec. (4) For a few alternatives: flow S9. |
| S3 Build | "Add this service / make it build." | (1) `railway_up`; a build or start failure is shown with the last lines of its log and what stage failed → runtime events, feed, MCP wording. (2) The agent edits in the sandbox and the daemon applies each edit; `railway_run` and `railway_check` wait for the generation they need and say when it failed to build; repeat until green. (3) `railway_check`. |
| S4 Ship | "Ship it." | (1) `railway_ship`: the sandbox's commits are exported into the person's repository; the commit the last check recorded is pushed to a branch, a pull request opened if asked, and merged if asked, only on the sandbox's own record (never on this machine's copy of it) and only when the merge is predicted to give the tree that was verified; the person's approval of the tool call is the confirmation (5.6) → MCP, client, the person's git. (2) The platform deploys (not ours); the result says what the merge set off as far as it is known. (3) `rlocal drift` says the copy is behind the environment; no MCP tool exposes it. On raildev the deploy is a stand-in. |
| S5 Debug | "Production does X; find out why." | (1) Sandbox on a fork of production's data, as S2. (2) The fault is reproduced there: `railway_logs`, `railway_run`, the preview address. (3) Edit in the sandbox, the daemon applies it, re-check against the forked rows. (4) The fix is commits on the sandbox's branch, exported into the person's repository as refs. |
| S6 Review | "Let me look at it." | (1) The person opens the panel URL. (2) Architecture: services, references, check results, from the feed every 3 s. (3) Changes: the workspace's diff against its own git HEAD, written inside the sandbox (the panel's own words still call it a working tree synced in: section 10). (4) Forks: lineage from Backboard, each fork's own feed. (5) Preview: the app in a frame. (6) Terminal: a shell in the VM → panel, Backboard, tcp-proxy. Nothing here is a control: creating, forking and destroying are done by the agent or the CLI. |
| S7 Resume | "Pick up where I left off." | (1) `railway_save`: the wait is the seal and the checkpoint → daemon, Backboard, platform. (2) Later, `railway_up template=…`: no build; the wait is VM boot from the saved disk and the ready procedure; the workspace on that disk is inherited as it lay, uncommitted changes included → client, daemon. By name (`resume`): a running sandbox, else a capture or a save, else the refs exported into the repository; a name that fits more than one is said so and not guessed. The conversation is restored by the host, not by this system. |
| S8 No-IaC local | "Run this here" (no Railway file). | (1) The link is resolved and said → planner. (2) Plan from the live environment; unedited services run their deployed images. (3) `railway_up target="local"`: Docker on this machine; the wait is image pulls and local builds. (4) The daemon on this machine applies each save. No sandbox, no panel. |
| S9 n ways | "Try these n and keep the one that works." | (1) One sandbox on forked data, as S2. (2) `railway_fork count=n`: the fork tree fills in as each fork boots and starts; the wait is the seal, n disk-and-volume forks taken one at a time by the platform, then n starts in parallel → client, daemon, Backboard, platform. (3) `railway_sweep`: one candidate per fork, a table of verdicts → MCP. A candidate is a command, or edits made in that fork's own workspace and a command: the n ways may differ in code. (4) `railway_down keep=…`: the kept fork becomes home. |

What the agent is told while it waits, and by whom:

| Situation | What is said | Where |
|---|---|---|
| A start is in flight | Progress by stage, never "ready" | `mcp/model.ts:191`, `test/mcp.test.ts` |
| A newer generation is not live yet | The result begins with the sandbox, branch and generation and whether it is live, and ends with which generation the addresses still answer | `mcp/workspace.ts:262`, `mcp/workspace.ts:274` |
| The generation a command needed failed to build | "FAILED TO BUILD" with the service and its lines; the command is not run | `mcp/workspace.ts` (`buildFailed`) |
| The sandbox did not answer | Unreachable, not a guess | `mcp/remote.ts` (`Unreachable`) |
| A fork is still being made | Named as in flight; sweep and save refuse | `mcp/server.ts` (`forksInFlight`) |

## 7. The code model

Where code lives, which copy is the truth, and what a fork and a template mean for code.

**Status.** Directive 7b: the sandbox is the workspace; the agent reads, edits and runs code
there through tools; a fork of a sandbox is a fork of code and data together; work leaves a
sandbox through git. **For a sandbox the code does this**, by the design in
`docs/design/workspace.md`; an earlier design (`docs/design/code-model.md`) is withdrawn. The
path that sent a tree from the person's machine into a sandbox is deleted from the sandbox client
(`f4d645a`) and from the tools (`a2d9a94`), by decision workspace-is-the-only-path. What of it
is still in the tree, none of it reached for a sandbox, is in section 10.

| Question | A sandbox | The local target |
|---|---|---|
| Where does the agent edit? | In the sandbox: through the workspace tools (3.6), or with the host's own tools when the host runs inside (door A). | The project's directory on the person's machine, with the host's file tools. |
| Which copy is the truth? | The git repository at `/work/<slug>` in the sandbox. The person's checkout is where it was seeded from and where its work is exported to; it is not what runs. | That directory. |
| Direction of flow | In, once: the seed, at create (`src/seed.ts`). Out, whenever asked and before a destroy: the export (`src/export.ts`). After the seed nothing outside overwrites the workspace's tree. | None. |
| How does an edit become live? | The daemon in the sandbox watches the workspace, counts a generation per change of content, and applies it: to a dev server, by a restart, or by a build (3.3). | The same daemon, on this machine. |
| Is there git in the sandbox's copy? | Yes: it is a repository, on a branch named for the sandbox (`workBranch` in `src/sandbox.ts`). The Changes document is written inside from it (`src/state-feed.ts:1575`). | The person's own. |
| Checkout ↔ sandbox binding | A checkout records one base sandbox, as a pointer (`.railway/local/sandbox.raildev.json`); a tool call can name any other sandbox of the environment (`sandbox=`, 3.6). A sandbox records what it was seeded from (`/work/.rlocal/seed.json`). | None. |
| What a fork means for code | A fork is a copy of the base's disk taken under the daemon's seal: its workspace is the base's as it lay, uncommitted changes included, moved onto a branch of its own by the ready procedure (`src/workspace-server.ts:2020`). An edit in a fork stays in that fork. A fork comes up on its dev servers, as the base runs; an edit there is applied as in the base (`src/beside.ts:23`). | None. |
| What "n ways" covers | Per fork: a command, or edits and a command (`railway_sweep`, `mcp/server.ts:2256`). | None. |
| What a template means for code | A named save's disk carries its workspace, and a start from it inherits that workspace as it lay. An automatic template is taken for its built images only: the checkout's seed replaces its repository (`src/sandbox.ts:1778`), and the records its bring-up left are dropped before anything reads them (flow 5.2a, step 2). | None. |
| How work leaves | As git refs in the repository the sandbox was seeded from, then by `railway_ship` or the person's own git. A destroy sent by rlocal exports first (E2). | By the person's own git. |

## 8. Invariants

These always hold. Each names where it is enforced and what proves it. "Convention" means no
mechanism enforces it; "live" means the proof needs raildev and does not run under `npm test`.

| # | Invariant | Enforced at | Proved by |
|---|---|---|---|
| I1 | **Production is never written through the API.** rlocal sends mutations only to raildev, only for sandboxes, checkpoints and its own throwaway project; an environment is read with queries. | `src/raildev.ts:50` (host allow-list: before every GraphQL request, `src/raildev.ts:136`, and every stream of `src/raildev.ts`, and once when the `railway` CLI is aimed at raildev, `src/raildev.ts:117`); the client that reads an environment of target `railway` (`src/environment.ts:171`) is under no allow-list and sends queries only, `src/environment.ts:249` | `test/architecture.test.ts` (static: seven pinned mutations, one file, no mutation in the environment reader). For target `railway` the same file pins that the `railway` CLI is run from `src/sandbox.ts` only, for sandbox create, list and exec only (a sandbox is destroyed through raildev's API), but for `src/raildev.ts` asking the CLI its version (`src/raildev.ts:128`), that every sandbox command aimed at target `railway` is refused before the project is read, and that the GraphQL client refuses a host that is not raildev before it sends anything. What the CLI does with those three commands is trusted, not tested. |
| I2 | **Production is never written over the network.** A sandbox cannot open a connection to the environment's services. | Guest kernel: `src/isolation.ts:143`; resolvers: `src/compose.ts:136`. Not enforced by the platform. | Unit: `test/plan.test.ts` (rules, resolvers, check rows). Live: `test/harness/isolation.ts`, report `test/reports/isolation.json`. |
| I3 | **A sandbox's data is a fork, never production's volume.** | Backboard: a fork is refused under its source's name and removes use only the name the row wrote (`packages/backboard/src/controllers/sandboxes/volumes.ts`). rlocal: a fork's mounts always come from the record (`src/sandbox.ts:3097`). | `packages/backboard/tests/controllers/sandboxes/volumeHardening.test.ts`, `packages/backboard/tests/controllers/sandboxes/volumes.test.ts`; `test/mcp.test.ts` (fork start never drops its mounts; the DATA line is what is mounted). |
| I4 | **The guard is in place before any workload container starts.** | `src/cli.ts:1906`, before the router, pulls, builds and every wave; `up` throws if the guard cannot be installed, unless `RLOCAL_NETWORK_GUARD=off` is set: then it deletes the guard, says isolation is off and starts all the same (`src/isolation.ts:237`). Off a Railway private network there is nothing to install (`src/isolation.ts:236`). | `test/architecture.test.ts` (order in `apply`), `test/plan.test.ts`. After a fork or template boots, the kernel holds no guard until an `rlocal up` there installs it (its apply, `src/cli.ts:1906`; the daemon at its start, `src/cli.ts:1154`; ready's step 2, `src/cli.ts:1418`; a cron service run by hand installs it too, `src/cli.ts:2874`), and in that window only the resolver half holds (`src/isolation.ts:22`). Nothing of the slice is meant to run in it: a fork or a named save copies the source under the daemon's seal, under which no workload container runs, and the automatic template's save holds the source's restart policies while its disk is copied (`HOLD_SHELL`), so the copy's engine restores no container, and the copy's first exec stops any workload it finds running with no guard (`COPY_BOOT_SHELL`, `src/isolation.ts`). `test/sandbox.test.ts` proves both against a stand-in for Docker and the kernel ("the guard after a fork or a template boots"); no live run is cited here. A disk copied with no hold does run its containers until that first exec. |
| I5 | **A fork or checkpoint record is closed only when the fork is provably gone.** | `packages/backboard/src/controllers/sandboxes/volumes.ts` (`removeFork`: anything uncertain throws and leaves the row open; the machine must be gone first). | `packages/backboard/tests/controllers/sandboxes/volumeHardening.test.ts`. rlocal's own record is under the same rule since `bb67f48`: a sandbox destroyed by `rlocal sandbox destroy` is moved out of the checkout's record into a destroying list (`src/sandbox.ts:4686`, `src/sandbox.ts:4700`, `src/sandbox.ts:4734`), and an entry is closed only when the platform returns no such sandbox, returns it as DESTROYED or DELETED, or answers that it is not found; a question that could not be asked, or was not answered in 8 s, closes nothing (`src/sandbox.ts:4617`). Not under the rule: a sandbox rlocal destroys itself in the course of a start or a fork, a template's copy that is not whole (`src/sandbox.ts:3045`) and a fork that was never vouched for (`src/sandbox.ts:3481`), leaves the record on the request alone. Unit: `test/sandbox.test.ts` ("rlocal's record of a destroyed sandbox is closed only once the platform says it is gone"). Live, once: `test/reports/destroying-live.json` (13 of 13). One exception, said in the command's own words: the sandboxes of rlocal's own raildev project are closed when the project's deletion is acknowledged, because the listing that would show them gone went with it (`src/raildev.ts:268` waits for none to be live first). |
| I6 | **Reported state is verified, or says when it was read.** | Feed: `updatedAt`, `checks.at`. MCP: a start that did not finish is never "ready"; the DATA and PRODUCTION lines take whether a service reads its fork, and the guard's state, from what was read in the sandbox (a reading kept for up to 15 s) or tried there by a check; what a fork is of, and as of when, comes from the checkout's record (`dataOrigin` in `mcp/remote.ts`); with no reading the lines say it is not verified (`mcp/fanout.ts`). Panel: stale after 20 s. | `test/mcp.test.ts`, `test/state-feed.test.ts`. Beyond those cases: convention. The MCP server's container cache (`mcp/remote.ts:521`) serves kept rows without saying so, and 3 s is not a bound on their age: a caller that asks for neither fresh nor decided rows (a view refreshing itself) is given the kept rows whatever their age, and once they are 3 s old a new look is only started in the background. A caller that asks for fresh rows has the sandbox asked when its rows are over 1.5 s old; if that look does not run to its end, or the server is not connected, it is given the kept rows whatever their age and is not told. Only a caller whose answer decides something (strict) has the sandbox asked (joining a look already in flight) and is told when it did not answer; while a start is in flight `snapshot` asks for strict rows of nobody (`mcp/remote.ts:1507`), and while the server is not connected every caller, that one included, is given the kept rows. The view's canvas, once what it shows is stale, says "Snapshot" with "as of" or "from" a time (`mcp/app/canvas.html:469`); the text replies do not. |
| I7 | **One owner per fact.** | Section 4. Feed and sandbox record each have one writing module; `SandboxVolume` has a one-owner CHECK constraint. | `test/architecture.test.ts` (single writer of the feed, single writer of the sandbox record). Known duplicates: section 4. |
| I8 | **Through door B the agent's loop stays on the person's machine,** and what is sent into a sandbox leaves out untracked files that by their name hold secrets and the agent's untracked configuration. Through door A the host's agent runs in the sandbox by design (decision agent-outside-is-door-b-only; `docs/DIRECTIVES.md`, 7c). | The seed's rules: `src/seed.ts` (`secretUntracked`; `neverPart` of `src/sync.ts`). Through door B the MCP server runs on the user's machine by construction; `railway_open` is what puts a host's agent inside. | `test/seed.test.ts` ("W5: an untracked secret-named file is in no seed commit and is named"), `test/sync.test.ts` (the rules). **Not enforced:** a secret, or an agent's configuration, that the person committed travels in the seed as a commit like any other. |
| I9 | **A value rlocal knows for a secret is never in the feed or the canvas.** Not claimed: a secret no rule recognises (3.3 "Never"), and what a container itself prints (`railway_logs` returns it with only the passwords inside URLs masked, by shape: `logsIn`, `mcp/server.ts`). | `src/state-feed.ts:670` (`serialize` blanks every known secret of four characters or more, `src/state-feed.ts:632`, wherever it stands as written in a string value; it leaves identifier fields, the names and ids listed in `IDENTIFIER_FIELDS`, and everything under `refs` as they are, so a secret that sat in one of those would pass), `mcp/model.ts:1178` (`scrub`), `mcp/model.ts:1146`. | `test/state-feed.test.ts` ("the document carries no secret value"), `test/mcp.test.ts` ("no canvas carries a secret"), `test/environment.test.ts`. |
| I10 | **Dependencies point one way:** harness → MCP → rlocal → Backboard → platform. Nothing imports upward. | Module imports. | `test/architecture.test.ts`. Across repositories (Backboard knows nothing of rlocal): checked by search, not by a test. |
| I11 | **The MCP server has no API client.** Everything it does to a sandbox goes through rlocal; what it requests itself is public and plain HTTP: the sandbox's state feed (`feedOf`, `mcp/remote.ts`), the pages of its services while a check is in flight or after it (`requestPages`, `mcp/pages.ts`), its addresses when an exec gives no answer (`answers`, `mcp/server.ts`), and the addresses `railway_ship` looks at (`lookAt`, `mcp/ship.ts`). | `mcp/remote.ts:705`, `mcp/pages.ts:45`, `mcp/server.ts:2464`, `mcp/ship.ts:83`. | `test/architecture.test.ts` ("the MCP server holds no API client of its own", with `requestSites` and `otherClient`). The finder is a set of text patterns run over each `.ts` file of `mcp/` with its block comments and its comment-only lines taken out (a `//` comment after code on a line stays and is searched, `test/architecture.test.ts:70`); it is not a parser. A name (ASCII letters, digits, `_` and `$`) counts as a fetch when it is `fetch` itself; when it is typed `name: typeof fetch` or `name?: typeof fetch`; when it is bound by `const`, `let` or `var` with `=` straight after the name (no type between) and `fetch` is named on the binding's own line before any `;` (`test/architecture.test.ts:357`); when it is given `= fetch` with neither `.` nor `(` after it; or when it follows `fetch:` and is not the word `typeof`. A request is one of three texts: such a name, with no letter, digit, `_` or `$` before it, then an optional `!`, an optional `?.`, and `(` with something other than `)` after it, spaces and line ends allowed between; such a name, then `.` or `?.`, then `call`, `apply` or `bind`, then `(`; or `?? fetch)(` or `\|\| fetch)(`, with the bare name last in the brackets and the call's bracket next (`test/architecture.test.ts:364`). Each match is one request. The test pins the matches to those four functions by file and name, one each, and a fifth request written in one of those exact forms fails it. It also fails on Node's HTTP or socket modules or undici named in a static import, an `import()` or a `require()`, on `new WebSocket`, on XMLHttpRequest or EventSource named at all, on `curl` or `wget` as the command of a spawned process, and on a GraphQL document. A request spelled any other way is missed. Among others, and this list is not complete: a name with a letter outside ASCII in it; a fetch reached by a name the patterns cannot trace (handed in from another module with no type, `globalThis["fetch"]`, `Reflect.apply`); `(fetch)(url)`, `(0, fetch)(url)`, a conditional or an `&&` that ends in `fetch`; a fall-back that ends in `globalThis.fetch`, or one called with `?.(`, `!(` or `.call(`; a binding whose expression is on the next line or follows a `;`; `fetch` handed on as a callback (`.then(fetch)`); a parameter typed by an alias of the type or as `typeof globalThis.fetch`; any file under `mcp/` that is not `.ts` (the frame's page and script); a module loaded by a computed specifier; `curl` inside a shell line, or spawned through a renamed import; and what any other child process asks. The server does run such processes: rlocal; `docker` (a volume listing, `mcp/server.ts:533`, and `docker exec` with the caller's command in a local container, `mcp/server.ts:1834`); `git` on the person's repository in `mcp/server.ts`; and in `mcp/ship.ts` the person's `git` and `gh`, which reach the remote and GitHub. |

Experience invariants. These are part of the system (`docs/DIRECTIVES.md`, 7a) and are weaker
today than the ones above.

| # | Invariant | Enforced at | Proved by |
|---|---|---|---|
| E1 | **No tool answers on stale code without saying so.** | The daemon's barrier: a run, a check, the logs, a sweep's candidate before its command and a status that finds a build in flight (`/run` and `/wait`) wait until what runs is at least the generation current when they were asked, or are told its build failed, or that the wait ran out (`timedOut`, after 15 minutes by default, and `/wait` takes another bound as `timeoutSec`; `src/workspace-server.ts:2103`, `src/workspace-server.ts:2116`): a run then says the build of this generation is still running and runs nothing (`src/workspace-server.ts:3456`), and a check that went on is recorded as one that does not stand (`src/workspace-server.ts:3517`). While a caller's own `up` is still bringing the services up, `/run` and `/wait` are refused with the reason instead of waiting (`src/workspace-server.ts:2932`). A workspace route's reply carries `where` (3.3 names the few that do not), and the tools begin with it and, when a result is returned while a generation is building (and that generation has not failed), end with which generation the addresses still answer (`mcp/workspace.ts:262`, `mcp/workspace.ts:274`). **Not covered:** a request a person makes themselves (a browser, curl) while a generation builds is answered by the old code; the result says so. | `test/workspace.test.ts` ("W2 (a), with builds slowed: a run right after a change runs on a generation that is at least the change's", "W22"), `test/mcp/tools.test.ts` ("door B S3 run 2: a result returned while a generation is building ENDS with which generation the addresses still answer"; "railway_logs after the barrier"). |
| E2 | **A destroy sent by rlocal strands no work.** The code lives in the sandbox (section 7), so it is made durable by git before the sandbox goes. | `src/sandbox.ts:4541` (`destroyBox`, the destroy a person asks for of a sandbox or a fork): the sandbox's work is exported into the person's repository first, and the platform is told `discard` only when that export is verified complete; otherwise the platform captures the disk before teardown (`captureOnTeardown`, asked at create, `src/raildev.ts`). The exception: two destroys send `discard` with no export, both of a copy on which nothing was started, so that it holds nothing of anyone's that its source does not: a start from a template or capture whose disk is not whole, and a fork whose disk is not vouched (both in `src/sandbox.ts`). Two more kinds do not go through `destroyBox`. A sandbox made a moment before that did not start, had no room at its size, or came from a template of another project is destroyed with neither an export nor `discard` (`src/sandbox.ts:2997` and the three above it). And when the project is rlocal's own throwaway one, each sandbox is exported once and the destroy is refused if one that is still there could not be exported (`src/sandbox.ts:4713`); then every sandbox is destroyed without `discard` and the project deleted, which takes the captures with it. For a teardown rlocal did not send (the idle timer, the dashboard) there is the daemon's teardown prepare (3.3) and that capture. **Not enforced:** between exports the work is only in the sandbox. | `test/export.test.ts` ("F13: a sandbox never holds code that exists nowhere else: unpushed work is kept. Destroy may discard only after the export is verified complete and quiet"). The capture is the platform's and is not tested here. |
| E3 | **Every wait is told:** a start, a fork, a save or an apply in flight is reported as in flight, with its stage, never as done. | `mcp/model.ts:191`, `mcp/server.ts` (`forksInFlight` refusals), the feed's `phase`. | `test/mcp.test.ts` ("never called ready", "a fork still being brought up… reads as a start in flight", and "every wait is told": a start, a fork, a save this tool stopped waiting for and an apply, each asked of the function that words it). That every tool's result carries those words: convention. |
| E4 | **What a result claims about data and production is what was read in the sandbox for that call.** Held for a run, a check and a status asked of the daemon; not for every result (next column). | A command run by exec reads the mounts and the guard in the same script (`MOUNTED_COMMAND`, `mcp/fanout.ts:44`). A check and a status asked of the sandbox's daemon take the daemon's named look in the same exchange, not an exec (`LOOKS`, `src/docker.ts:144`; `mcp/server.ts:1492`, `mcp/server.ts:2865`). A snapshot made without such an exchange takes the mounts and the guard from `mountedIn` (`mcp/remote.ts:572`), which answers from a reading up to 15 s old made by an earlier call when there is one, and otherwise reads them with an exec of its own (and gives nothing when the server is not connected or that exec fails); a view answered from what was kept uses the last reading whatever its age. Neither says how old its reading is. | `test/mcp.test.ts` (PRODUCTION and DATA lines). |

Workspace invariants that reach across layers. Numbers are the design's
(`docs/design/workspace.md`, section 11); the rest of W1 to W25 enter here as they are built.

| # | Invariant | Enforced at | Proved by |
|---|---|---|---|
| W8 | **A stale edit is refused, never merged; no reader sees half a file.** An edit of a file that exists carries the hash its caller read, the caller being the agent in both homes; the daemon refuses one that does not (decisions edit-hash-required, edit-hash-from-the-caller). A stale refusal gives no hash; through the tools only a read does (copy-settle-2): the daemon's own refusals for old text not found, or found more than once, carry `currentHash`, which `railway-dev` drops. | The daemon (`src/workspace.ts`, `/edit`; `9950aa0`), not a tool. `railway-dev` passes the caller's hash (`2850922`); the hosted tools refuse before asking (3.2). No stale refusal gives a hash: daemon `65252e5`, `railway-dev` `f1ab050`, hosted `97c39b5619`. The refusal's sentence is the daemon's (`refused.message`, `dea8f64`), printed as given by `railway-dev`, after the `where` line and, for a stale or a no-match refusal, with one line after it that names this server's own tools (`mcp/workspace.ts:1042`; `5527531`); the hosted tools' own words were what ran live. | `test/workspace.test.ts`, `test/mcp/tools.test.ts`. Run live through the hosted tools once (3.2): stale, no hash, sent twice, all or none. |
| W24 | **No turn runs in a copy unasked, claimed per host** (decisions copy-settle, copy-settle-2): for a host in the daemon's host list at a version its entry covers, and for a host that keeps no turn that restarts by itself; **not claimed** for the cases of 3.3. Every copy gets a new host identity, a resume included, unless the host's server was already running on the copy when it was first settled (copy-identity; 3.3). A fork asked for from inside is always taken mid-turn. | The settle (3.3): built at the daemon's start and first in ready (`a0b30df`), run live nowhere. Until its legs pass a stated hazard: a fork taken mid-turn ran the turn again when a host's server started on it (`test/door-a/runs/gate/gate-5.fork-rerun.txt`); with the settle done from outside by a stand-in it did not, once (`test/door-a/runs/gate/idle.json`). | `test/workspace.test.ts` for the step in ready. The claim: none; the design's W24 lists its live legs, none run with the daemon doing the settle. |
| W25 | **Backboard holds no session; it may hold a stream** (3.2). No answer depends on which Backboard process or which stream carried a call or the one before it, and a resend does nothing twice. | Daemon: replies kept by request id (`KEPT_REPLIES`, `src/workspace-server.ts`: the newest 400; a reply with status 404, 423 or 503 is not kept, `NOT_KEPT`). Backboard: a new id per call, the same id on the one reopen (`packages/backboard/src/handlers/http/routes/mcp/tools/sandboxWorkspaceTransport.ts`). **Known not to hold:** a repeated command that is not `once` runs again; and, on raildev's branch of the hosted tools, an edit sent with no hash reaches the daemon (which refuses it). Closed in code, not run live: for an edit, and for a run with no name that is not `once`, a daemon restarted between carrying the request out and keeping its reply answers a resent id "interrupted, not known" (`src/workspace-server.ts:2569`; `5c7c395`); any other request resent then is carried out again. | The daemon's half: `test/workspace.test.ts` (a request id is never carried out twice). Backboard's half: no test. |

Two deliberate, loud exceptions to I2, each a person's explicit choice and reported on every
surface: `--attach-private-network <service>` (lets named real services through;
`src/plan.ts:148`) and `RLOCAL_NETWORK_GUARD=off` (`src/isolation.ts:237`, reported as `open`).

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
| A speed-up of how an edit goes live | 3.3: the daemon (`src/workspace-server.ts`, `src/dev-mode.ts`) | The MCP server; the client |
| A speed-up of exec, create, fork or checkpoint | Backboard | Client-side retries or parallel shells that work around it |
| A speed-up of build or start | 3.3, inside the VM | The client |
| New wording, a view, or how a result is told to the agent | 3.6 | rlocal's return values |
| Orchestration across forks an agent asks for | 3.6 calls 3.4 functions; if the CLI should offer it too, the function lives in 3.4 | Only in `mcp/` |
| A test stand-in, fixture or trace hook | `test/` | `src/`, `mcp/`, the panel's product files |
| Anything about where code lives, how it reaches a sandbox or how it leaves | The daemon (3.3) for the workspace itself; `src/seed.ts` and `src/export.ts` (3.4) for in and out; as `docs/design/workspace.md` says | A tree sent from the person's machine; a tool that edits local files for a sandbox |
| Anything that needs VM boot, the VM image, orchestrator or stacker changed | Not done (`docs/DIRECTIVES.md`, item 5); raise it in section 11 | |

The test: name the fact, find its owner in section 4, put the code beside the owner.

## 10. Out of place today

Listed, not fixed, and a row leaves the working lists only when the code has moved. Each row
ends with where it stands, in one of three ways: **closed in** a commit (the thing is gone or
has moved; the row is kept as the record of it); a **listed decision** in `docs/decisions.md`
that says it stays, or when it goes; or **open** (neither). Risk is the risk of moving it.

Two decisions are leaned on below, and what each is taken to cover is said here once, so a
reader can disagree with the reading in one place:

- **workspace-is-the-only-path** names for deletion "the follower, the whole-tree upload, the
  sync manifests, `treeDifference`, `shipChanges`, the local-edit tools and words", the `0`
  escape last. A row that is one of those things and is still in the tree cites it.
- **production-home** (with production-home-2 and client-on-users-machine) says the local MCP
  server and the rlocal client are stand-ins that get no hardening beyond what the nine stories
  need, and no new capability. A row that is a tidying of one of those two, and that no story
  needs, cites it. The daemon is not a stand-in, and no row about the daemon, the planner or the
  in-sandbox runtime cites it.

### W1. Where the local-checkout assumption was built in

The first build had the agent work in a checkout on the person's machine while a follower
mirrored that tree into the base sandbox, so that forks differed only by the command run in
them. That model is withdrawn (`docs/DIRECTIVES.md`, 7b; section 7). For a sandbox its path is
deleted: the client's share in `f4d645a`, the tools' in `a2d9a94`. The follower itself is deleted
(`5c67da4`), and the switch that asked for it (`RLOCAL_WORKSPACE`, `RAILWAY_MCP_WORKSPACE`) is read
nowhere (`738ec49`; 3.3). This is the inventory as it was taken, each row with what became of it.
Counted: of its twenty rows, eight are gone, five are changed (the assumption is gone for a sandbox
and code of it remains), and seven are still there. Of those seven, six cite a listed decision that
says they stay and one (the panel's words) is open, being changed.

| Area | What assumed it | Where | Now |
|---|---|---|---|
| Mirror with no git | Every sync of the project left out `./.git`; the sandbox's copy could not commit, branch or push | was the project's sync in `src/sandbox.ts` | **Gone**, closed in `f4d645a`. The workspace is a git repository in the sandbox, seeded once from a bundle (`makeSeed`, `src/seed.ts:94`; its `git bundle create` is at `src/seed.ts:119`); the project is not synced (`src/sandbox.ts:1376`) |
| | `sandbox up` uploaded the local tree on every start; a whole-tree sync deleted the sandbox's copy first, so anything changed inside was lost | was the project's sync in `src/sandbox.ts` | **Gone**, closed in `f4d645a`. `stageSync` remains (`src/sandbox.ts:1012`) and sends rlocal's own code to `/opt/rlocal`, nothing of the project |
| | The Changes document was the local tree against the local git HEAD, computed outside and shipped in | `src/state-feed.ts:1659` | **Changed**, closed in `fb2dc6a`: for a sandbox the function returns before it computes or sends anything (`src/state-feed.ts:1662`), and the `up` inside writes the document from the workspace's own repository (`src/state-feed.ts:1575`). The function and its callers remain; they are `shipChanges` of the listed decision workspace-is-the-only-path |
| | `.railway/local.env` is taken from the checkout | `src/sandbox.ts:917`, `src/sandbox.ts:1400` | **Still there**, narrower: it is handed over on a start that is not a copy, never by a follower. It is rlocal's own input and not a file of the repository, so the seed does not carry it. Listed decision local-env-comes-from-the-checkout: it stays |
| Follower | A file watcher on the local tree was the only path an edit took | `src/watch.ts` | **Gone**, closed in `5c67da4`: the follower's process, its start and the watcher of `rlocal up --watch` are deleted from `src/watch.ts` and `src/cli.ts`, with the coalescer and the manifest diff in `src/sync.ts` that only they used; `test/architecture.test.ts` pins that nothing starts one. The `0` escape is deleted too, closed in `738ec49`: neither `RLOCAL_WORKSPACE` nor `RAILWAY_MCP_WORKSPACE` is named in `src/` or `mcp/`, pinned by the same test. What `src/watch.ts` still holds of it is the reading and stopping of a follower that older code left behind |
| | The apply lock is on the local root | `src/cli.ts:309`, `src/watch.ts:227` | **Still there**: `rlocal sandbox up` holds it around the bring-up, so two bring-ups from one checkout take turns. No follower contends for it now. Listed decision apply-lock-stays-on-the-checkout: it stays |
| Forks | Forking stopped the follower; one local tree was pushed into one fork at a time, by hand | `src/cli.ts:329` | **Changed**, closed in `f4d645a`: no follower runs for a sandbox and nothing pushes a tree into a fork; a fork's code is its own workspace on its own branch (`src/workspace-server.ts:2020`). The call at a fork stops only a follower that older code left behind, and says so |
| | A fork inherits the base's sync manifest; "what differs between forks" was what was sent, not what they hold | `src/sandbox.ts:3438`, `src/sandbox.ts:1055` | **Changed**: the manifest a fork inherits is of rlocal's own code only, and `treeDifference` has no caller in `src/` or `mcp/`. Listed decision workspace-is-the-only-path names both for deletion |
| | A sweep varied a command string, never code | `mcp/server.ts:2127` | **Gone**, closed in `1dea65d`: a candidate may carry edits, made in its own fork's workspace and built there (`mcp/server.ts:2256`) |
| Identity | The records of which sandbox, forks and templates exist, and of what was sent, live in the checkout | `src/sandbox.ts:277`, `src/sandbox.ts:952`, `src/sandbox.ts:3647`, `src/watch.ts:73`, `mcp/remote.ts:111` | **Still there**, as pointers. A tool call can now name any sandbox of the environment, answered from the platform's list and that sandbox's own seed record (3.6), so the checkout's record is no longer the only way in. Listed decision checkout-records-are-pointers: they stay, as pointers |
| | A sandbox is planned from the local IaC file | `src/sandbox.ts:1092`, `src/sandbox.ts:1072`, `mcp/remote.ts:81` | **Still there** for the plan the tools draw and the arguments a start is given. The `rlocal up` inside the sandbox plans from the file in the workspace, and the sandbox's daemon goes by the arguments of the last `up` applied there (`src/applied-plan.ts`, 3.3). Listed decision client-plans-from-the-checkouts-file: it stays, and `railway_plan` is to say in one line when the sandbox's file differs (asked of the tools' owner; not read in `mcp/` here) |
| | One checkout, one sandbox; a template is tied to the checkout that saved it | `mcp/remote.ts:138`, `mcp/server.ts:1217`, `src/sandbox.ts:2695` | **Still there.** Listed decision one-checkout-one-home: it stays |
| Tools | Every tool took a local directory; none read, wrote, searched or ran git inside a sandbox. `railway_run` ran in a service container, not in the tree | `mcp/server.ts:72`, `mcp/server.ts:86` | **Gone**, closed in `a2d9a94`: the workspace tools (`mcp/server.ts:304`) read, search, list and edit in the sandbox and `railway_run` runs in the workspace. A tool still takes `cwd`, to find the checkout's record |
| | "Stale" meant "a local save not yet applied" | `src/watch.ts:212` | **Changed**, closed in `a2d9a94`: the tools say the generation a result ran on and whether it is live (`mcp/workspace.ts:262`; E1). `editInFlight` remains in `src/watch.ts` with no caller in `src/` or `mcp/`: it goes with the follower, listed decision workspace-is-the-only-path |
| | Server instructions and result wording told the agent to edit its own tree | `mcp/server.ts:390` | **Gone**, closed in `a2d9a94`: the instructions say the sandbox is the workspace; the old words file is deleted |
| Skill | "Your edits stay in your own checkout"; "either way you edit here"; "You have one working tree"; "Save the edit" | the old path's skill, deleted; what the skill says now is at `mcp/skill/railway/SKILL.md:15` | **Gone**, closed in `a2d9a94` |
| Harnesses | Each copies a project to a local directory, points the host at it, and edits there | `test/loops/lib.ts:242`, `test/parallel/mcp.ts:124`, `test/parallel/t3.ts:295`, `test/story/t3.ts:288`, `test/t3/uber.ts:362` | **Changed**, closed in `fda5342`: the harnesses written for the first model make their changes in the sandbox through the workspace tools and no longer write locally and wait for a sync, and `a841737` brought their words to the built model; `test/loops/lib.ts` stops no follower (`84fca2e`). The local directory each still makes is the checkout a sandbox is seeded from, which the workspace model keeps; `test/t3/uber.ts` runs on the local target, where that directory is the workspace. Neither commit ran a harness live: which of them has a report since is the ledger's to say (rows A6 and A8). The newer ones were written to the tools (`test/bench/boards.ts:944`) |
| Unit tests | Pin the sync rules and the follower's behaviour | `test/sync.test.ts`, `test/mcp.test.ts` | **Still there**: `test/sync.test.ts` pins `src/sync.ts` and `src/watch.ts`, and one test in `test/mcp.test.ts` still pins `editInFlight`'s words. They go with what they pin: listed decision workspace-is-the-only-path |
| Panel | Tells the person to run `rlocal sandbox up` from a checkout, and speaks of a working tree synced in; Changes renders the document the sandbox serves | `packages/frontend/src/components/sandbox-panel/SandboxPanelChanges.tsx`, `packages/frontend/src/components/sandbox-panel/SandboxBringUp.tsx`, `packages/frontend/src/components/sandbox-panel/useRlocalChanges.ts` | **Fixed in the monorepo working tree, uncommitted** (read there 7 Dec, 07:29Z): no file of the panel says "synced" or "working tree" any more. The Changes tab says "changed in this sandbox's workspace" and "When an agent edits files in this sandbox's workspace, what it has changed since the last commit appears here" (`SandboxPanelChanges.tsx`, lines 62 and 200), and the bring-up says "What runs is the workspace in the sandbox" (`SandboxBringUp.tsx`, line 72). Open, and it stays open until the monorepo has a commit of it to cite: the monorepo's `HEAD` (`6f6c85bcf0`) still has the old code, nothing is committed there without the owner's word, and that word has been asked for and not given. What closes it is the owner's yes to a commit there, and then that commit's hash here. The working-tree state is recorded in `docs/decisions.md` under panel-fixed-in-the-working-tree |
| Docs | The README said of a sandbox that "the working tree stays here, each change is sent", that the tree "is synced in on every start" and that a follower "keeps sending saved edits by itself"; the story's measured run started its services "from the source synced in"; the scope tracker's rule R1 and its section L say the same | `README.md`, `docs/story.md`, `docs/ubersandbox-scope.md:42`, `docs/ubersandbox-scope.md:861` | **Gone**, closed in `484a058`: the README and the story say the workspace model; R1 and section L are history and are marked withdrawn where they stand |

**MCP server** (`railway-dev`, a stand-in: listed decision production-home)

| # | What | Where | Belongs | Risk | Stands |
|---|---|---|---|---|---|
| M1 | Runs Docker itself for a local project: `docker volume ls`, `docker exec` | `mcp/server.ts:533`, `mcp/server.ts:1834` | Functions in `src/docker.ts` | Low | Still there, pinned so it cannot grow. Listed decision production-home |
| M2 | Derives mount truth and the guard's state itself, from a look's output (`parseMounted`, `dataTruth`), beside `guardState`. The shell that reads them, with the table name as a literal, is no longer in `mcp/`: it is the daemon's look `LOOK_MOUNTED`, which `mcp/fanout.ts` takes as it is (`MOUNTED_COMMAND`, `mcp/fanout.ts:44`) | `src/docker.ts:143` (the shell); `mcp/fanout.ts:47` (the derivation) | The in-sandbox runtime: `guardState` (`src/isolation.ts:186`) and the feed's volume facts, exposed by one `rlocal` command | Medium: the PRODUCTION and DATA lines depend on it | Still there. The text is now one source, in the daemon; the derivation is still the server's. Pinned: the table is named in a command outside `src/isolation.ts` only in `src/docker.ts`, and nowhere in `mcp/` (`test/architecture.test.ts`). Listed decision production-home |
| M3 | Derives service state itself from `docker ps` run in the sandbox, parallel to the feed's derivation. It reads the feed only to wait for a change and to spot a failure (`feedOf`) | `mcp/remote.ts:521`, `mcp/model.ts:649` against `src/state-feed.ts:461` | One derivation, in the runtime; the MCP server reads it | Medium-high: all status wording is built on it | Still there. Listed decision production-home |
| M4 | Parses rlocal's human-readable output to learn progress, where an event stream exists | `mcp/model.ts:191`, `mcp/model.ts:286` against `src/progress.ts` | Read `--events` / the feed | Medium | Still there. Listed decision production-home |
| M5 | The job runner exists twice (job file, tail reader, liveness, spawn wrapper) | `mcp/server.ts:409` and `mcp/remote.ts:184` | One module in `mcp/` | Low | Still there. Listed decision production-home |
| M6 | Re-parses rlocal's command-line flags to recover a slice, and builds them in two more places | `mcp/remote.ts:1435`, `mcp/model.ts:52`, `mcp/model.ts:141` against `src/cli.ts:162` | One flag codec exported by rlocal | Low | Still there. Listed decision production-home |
| M7 | Reads `.railway/local/state.json` directly, around `StateDir` | `mcp/server.ts:627` | A read-only accessor in `src/state.ts` | Low | Still there. Listed decision production-home |
| M8 | Second record of the slice, volumes and template a sandbox runs | `mcp/remote.ts:111` against `src/sandbox.ts:174`; readers fall back between them at `mcp/server.ts:1228` | rlocal's sandbox record; the MCP file keeps only local-or-sandbox | Medium | Still there. Listed decision production-home |
| M9 | Harness tracing in the product path, including a patch of the SDK's private request-handler map | `mcp/server.ts:3362`, `mcp/server.ts:3592` | A wrapper in `test/` | Low | Still there. Listed decision production-home |
| M10 | The sweep exists only here: there is no `rlocal sandbox` command that runs one command across forks | `mcp/server.ts:2127` | Its exec fan-out in 3.4; dealing and verdict wording stay in 3.6 | Medium | Still there. Listed decision production-home |
| M11 | A refused replacement reads the file again to show the nearest text, and to apply a whitespace-only match (a second and third request on the refusal path) | `mcp/workspace.ts:1481` | The daemon's `/edit` does both | Low | Still there. Listed decision production-home |
| M12 | A check this server ran by exec was not seen by the daemon, so what it verified was kept by the checkout it was asked from | was `mcp/server.ts` | The daemon runs every check | Low | Gone, closed in `884e9f9`: every check of a sandbox that leaves a record is run by that sandbox's daemon (`mcp/server.ts:2950`), and this machine's file is only a copy of the daemon's record |

**rlocal**

| # | What | Where | Belongs | Risk | Stands |
|---|---|---|---|---|---|
| R1 | Several clients for one API: GraphQL on raildev, the `railway` CLI for exec and listing, and the public SDK for streams, all within one run (`sandbox status` lists through the CLI while `up` reads through GraphQL). It uses the internal subgraph and a staff-only field | `src/raildev.ts:28`, `src/raildev.ts:213`, `src/sandbox.ts:4747`, `src/connection.ts` | One client per target | Medium | Still there. Listed decision production-home (the client is a stand-in) |
| R2 | Writes its ledger into the monorepo validator's directory, in the validator's format | `src/raildev.ts:188` | Its own directory, or a Backboard-side owner tag | Low | Still there. Listed decision production-home |
| R3 | `raildevGql` is documented as raw access for a harness fixture and is the client the product reads a raildev environment with | `src/raildev.ts:632`, `src/environment.ts:165` | A named read-only client | Low | Still there, pinned. Listed decision production-home |
| R4 | Constants cite the tracker as their authority | `src/sandbox.ts:66`, `src/sandbox.ts:70` | Cite a report or this document | Low | Still there. Listed decision production-home |
| R5 | Three roles in one flat directory (planner, sandbox client, in-sandbox runtime). The whole of `src/` is sent into the VM, so the VM carries the client code it never runs | `src/sandbox.ts:1050` | Three directories with the same import rule the test applies to `mcp/` | Medium: many imports | Still there. Listed decision flat-src-until-rehoming: it stays until rlocal is re-homed |
| R6 | The feed module contains client code that execs into a sandbox | `src/state-feed.ts:1659` | 3.4 | Low | Still there, and it sends nothing for a sandbox (`src/state-feed.ts:1662`). It is `shipChanges` of the listed decision workspace-is-the-only-path |
| R7 | The environment snapshot, with the environment's decrypted variables, was written to the sandbox's disk, and a template captured that disk | was `src/sandbox.ts` | Owner decision (section 11) | High to change: forked databases need the credentials | Narrowed, closed in `fce7023` for the file that is handed over: in a sandbox that file is kept in memory, never on the disk (`src/sandbox.ts:1182`), and of the environment's secret values it holds only what the forked data was initialised with (`scopeSnapshot`, `src/environment.ts:368`). Not gone, read not run: `rlocal up` there writes what it read from it to `.railway/local/environment.json` on the disk (`src/load.ts:343`), so a fork and a named save carry those values (3.5); this machine keeps what it handed, mode 0600 (`src/sandbox.ts:1200`). What is still at rest on a sandbox's disk is in section 11 |
| R8 | rlocal knows the dashboard's origins by constant | `src/preview-headers.ts:58` | Supplied by Backboard with the sandbox | Low | Still there. Listed decision dashboard-origins-stay-a-constant: it stays |
| R9 | The client's record was dropped on acknowledgement of a destroy, so a checkout could forget a sandbox that was still being torn down | was `src/sandbox.ts` | Keep it until the platform says it is gone | Low | Gone, closed in `bb67f48`: the record is kept as destroying until the platform no longer has the sandbox (`src/sandbox.ts:4617`; I5) |

**Dashboard panel** (in the monorepo, read at `6f6c85bcf0`; F1, F4 and F5 were read again for this revision, F2 and F3 only as far as that their files are there)

| # | What | Where | Belongs | Risk | Stands |
|---|---|---|---|---|---|
| F1 | Derives the fork tree from volume chains and states that the API has no "forked from" field; the API has `Sandbox.sourceSandboxId` | `packages/frontend/src/components/sandbox-panel/lineage.ts`, `packages/frontend/src/graphql/v2/sandboxPanel/index.graphql`, against `packages/backboard/src/graphql/v2/schema/sandbox.ts` | Read the field | Low-medium | **Fixed in the monorepo working tree, uncommitted** (read there 7 Dec, 07:29Z): the panel's query asks for `sourceSandboxId` (`index.graphql`, line 13), and `lineage.ts` builds the tree from that field alone (lines 94 to 107; its header says a fork that mounts no volume has a parent all the same); the volume chains say only what the data began as. Open, and it stays open until the monorepo has a commit of it to cite: the monorepo's `HEAD` (`6f6c85bcf0`) still has the old code, nothing is committed there without the owner's word, and that word has been asked for and not given. What closes it is the owner's yes to a commit there, and then that commit's hash here. The working-tree state is recorded in `docs/decisions.md` under panel-fixed-in-the-working-tree |
| F2 | Recomputes what the feed already states: slice counts, check totals, change totals; overrides the overall label | `packages/frontend/src/components/sandbox-panel/rlocalFeed.ts`, `packages/frontend/src/components/sandbox-panel/rlocalChanges.ts` | Trust the feed, or remove the fields from it | Low | Read 7 Dec, 07:29Z, at `HEAD` and in the working tree. **The three counts are fixed in the monorepo working tree, uncommitted**: check totals, the slice's counts and the change totals are the feed's own numbers whenever it gives them, and are counted only for a document that does not (`rlocalFeed.ts`, lines 523 to 531 and 562 to 597; `rlocalChanges.ts`, lines 181 and 219 to 225); at `HEAD` each is counted always. **The label stays**, by the decision panel-says-last-up-failed: "Last up failed" in place of the feed's word when an `up` failed and no service is down (`rlocalFeed.ts`, line 729; the same at `HEAD`). For the counts: Open, and it stays open until the monorepo has a commit of it to cite: the monorepo's `HEAD` (`6f6c85bcf0`) still has the old code, nothing is committed there without the owner's word, and that word has been asked for and not given. What closes it is the owner's yes to a commit there, and then that commit's hash here. The working-tree state is recorded in `docs/decisions.md` under panel-fixed-in-the-working-tree |
| F3 | The feed's types are copied by hand across repositories; only `version: 1` holds the contract | `packages/frontend/src/components/sandbox-panel/rlocalFeed.ts` against `src/state-feed.ts:232` | A shared schema or a contract test | Medium | Changed, closed in `a7faf2f`: a contract test here (`test/feed-contract.test.ts`, in `npm test`) writes the state document for the demo project with only `api` chosen and holds the panel's own fixture to it: every field the fixture has, rlocal writes, with a value of the same kind. It reads the monorepo when that is beside this repository and is skipped, saying so, when it is not. **Not covered:** a field the panel's hand-written types name and its fixture does not have; the changes document. The types are still copied by hand |
| F4 | A test-only fixture sat among product files (the panel's feed fixture, beside its components) | `packages/frontend/src/components/sandbox-panel/__fixtures__/feedDocument.ts` | Beside the tests | Low | **Fixed in the monorepo working tree, uncommitted** (read there 7 Dec, 07:29Z): the file is at the path named here, the old one is deleted, and the five tests import it from there. The contract test of F3 finds it under either name. Open, and it stays open until the monorepo has a commit of it to cite: the monorepo's `HEAD` (`6f6c85bcf0`) still has the old code, nothing is committed there without the owner's word, and that word has been asked for and not given. What closes it is the owner's yes to a commit there, and then that commit's hash here. The working-tree state is recorded in `docs/decisions.md` under panel-fixed-in-the-working-tree |
| F5 | The panel prints rlocal command lines as hints | `packages/frontend/src/components/sandbox-panel/SandboxPanelForks.tsx`, `packages/frontend/src/components/sandbox-panel/SandboxBringUp.tsx` | Accepted coupling; keep the list here | Low | Still there, and it stays: listed decision panel-names-the-clients-commands. The list: `rlocal sandbox up` (`SandboxBringUp.tsx`, line 253 in the working tree; `rlocal sandbox up --only api` at `HEAD`) and `rlocal sandbox fork --count 3` (`SandboxPanelForks.tsx`, line 630). In the monorepo working tree, uncommitted (read 7 Dec, 07:29Z), each is now the small print under what the person asks their agent ("Ask your agent: Bring this project up in the sandbox"; "ask your agent to try it three ways"), titled "What the agent runs"; that rewording is not what closes this row |

**Backboard, harnesses, documents**

| # | What | Where | Belongs | Risk | Stands |
|---|---|---|---|---|---|
| B1 | A second agent interface to sandboxes exists in Backboard's own MCP tools, unrelated to `railway-dev` | `packages/backboard/src/handlers/http/routes/mcp/tools/forkSandbox.ts`, `packages/backboard/src/handlers/http/routes/mcp/tools/createSandbox.ts` | One agent surface or two | n/a | Still there. For the six workspace tools: listed decision production-home-3 (their home is the hosted server). For everything else `railway-dev` offers: open |
| B2 | Isolation of a sandbox from its environment is not a platform property; it depends on a rule set installed by a guest program | `src/raildev.ts:355` | The platform (section 11) | Not ours | Still there. Listed decision guard-stays-in-the-guest: accepted because the platform is not ours to change, not because it is right |
| T1 | `npm test` names its files one by one; `test/ship.test.ts`, `test/launchpad-app.test.ts` and `test/architecture.test.ts` were not in the list | `package.json` | Add them, or use a glob | Low | Gone for those three, closed in `4297846`. The list is still file by file |
| T1b | Two test files were in no list `npm test` ran: `test/probe/helper.test.ts` and `test/probe/story.test.ts` (the files under `test/mcp/` are run through `test/mcp.test.ts`) | `package.json` | In the list, or said to be run another way | Low | Gone, closed in `7acc02d`: both files are in the `test` script |
| T2 | The tracker had sections with the same name: two `N4`, two "Review 2 fixes (Go)", two `H` | `docs/ubersandbox-scope.md` | Rename | Low | Gone, closed in `70c1fe2`: the three later sections were given a suffix |
| T3 | The tracker held the platform contract ("change it here first") | `docs/ubersandbox-scope.md` | This document, section 3.2, is the interface of record | Low | Gone, closed in `7acc02d`: the heading says the contract there is history and that section 3.2 here is the interface of record |

## 11. Known gaps and open decisions

Status, not narrative. Each is the owner's to decide.

| Item | Status |
|---|---|
| Host freeze | Every sandbox and checkpoint fork freezes the source volume's filesystem for the clone; the thaw depends on stackerd staying alive (`docs/platform-review-2.md`, F4). Open. |
| Drain, failover, volume migration | No story for sandbox or checkpoint forks when a stacker drains or fails (`docs/platform-review-2.md`, F5). Open. |
| RBS forks product-wide and unmetered | Enabling forks for RBS and not counting sandbox forks toward a cap is a capacity and billing exposure (`docs/platform-review-2.md`, F7). Decision needed. |
| Guard lives inside the guest | Isolation is enforced by rlocal in the VM, not by the platform; root in the VM can remove it, and it is absent between a fork's boot and its `rlocal up` (I4; a copy taken under the hold or the seal runs no workload in that window). Decision: accept, or make `ISOLATED` sandboxes able to publish domains. |
| Real merge → deploy on raildev | Not possible today: no GitHub integration; S4 is proven with a labelled stand-in (`test/harness/ship.ts`). Open. |
| Environment secrets at rest in sandboxes and templates | The file handed to a sandbox is kept in memory there (R7), and on the person's machine at mode 0600. What is on a sandbox's disk, and so in a fork and a template: what `rlocal up` read from that file, in `.railway/local/environment.json` (the credentials the forked data was initialised with; `src/load.ts:343`; an automatic template's start removes it), `.railway/local.env` as handed over from the checkout (`src/sandbox.ts:1400`), the sandbox's own generated secrets, and the forked data itself. Decision needed on retention and who may start from a template. |
| Target `railway` (production API) | Refused: every `rlocal sandbox` command aimed there is refused in words before the project is read, and the MCP server refuses the same way on every path: its connection, each command it runs in a sandbox, each job and each command of rlocal's (`src/sandbox.ts:682`, `backendRefusal` and the one guarded `execIn` in `mcp/remote.ts`; decision no-workspace-means-refused; pinned by `test/architecture.test.ts` and, for `mcp/`, by `test/mcp/tools.test.ts`). The CLI's create for it is still in `src/sandbox.ts` and is not reached. |
| Two agent surfaces | Decided for the six workspace tools: their production home is Backboard's hosted MCP server, and `railway-dev`'s six are stand-ins (decision production-home-3; 3.2). Undecided for everything else `railway-dev` offers (B1). |
| Hosted workspace tools | A prototype behind a flag (3.2), on the branch with the held stream as default, the hash required on an edit (W8) and the counted session's start. Fifteen live checks passed once on raildev; four things not proven (a drop in the middle of an edit and of a run, a run over 90 s, the idle close; 3.2). No test of W25 on Backboard's side; the daemon's half (a reply kept by request id, a resent id not carried out twice) is unit-tested in `test/workspace.test.ts`. Not measured in production. |
| The hash on an edit | The agent's in both homes (W8), with no hash in a stale refusal: built in the daemon, `railway-dev` and the hosted tools; run live through the hosted tools once (3.2). The daemon's refusals for old text not found, or found more than once, still carry the file's hash as data (`currentHash`, `src/workspace.ts`), which `railway-dev` drops from its result (`quiet`, `mcp/workspace.ts`). The refusal's one sentence is built by the daemon (`refused.message`) and printed as given by `railway-dev`; not read in the hosted tools. |
| Lifetime under a door-A turn | The one live run of a turn in flight with the user's machine gone failed (design 6.7, gate 6c): the counted session had ended before the turn began, and a hold from inside held nothing. Decided (long-think-2; 3.3). Built, with no live run recorded here: `railway_open` starts the session; a turn as work for two hours; no-session on every reply that carries `where` (3.3); the daemon's notice to a client whose stream is open (`dea8f64`). Door A's stages for these are in the harness (`659963d`), their results not yet in a file this document reads. |
| A host's server on a copy | Decided (copy-settle-2): one settle step at the daemon's start, first in ready and from the login profile; claimed per host, with three cases not claimed (3.3). Built at the daemon's start and first in ready (`a0b30df`) and in the marked block kept first in the login files (`5527531`); a failed settle fails the copy (`dea8f64`); every copy gets a new host identity, a resume included, unless the host's server was already running on it when it was first settled (copy-identity). Run live nowhere. Whether T3's launcher passes the login profile before its server starts: unknown, being established by a run. A hazard until the design's W24 legs pass. |
| Work in progress on disk when this was first written | Landed. What this row listed as uncommitted in this repository (the one-exec bring-up, the apply server, templates saved without data, automatic templates, container events in place of polling, the MCP server reading the feed) is committed and described above. In the monorepo, read at `6f6c85bcf0` on the monorepo branch this work is on: `packages/backboard/src/controllers/sandboxes/exec.ts` and `packages/backboard/src/gateways/tcpProxy/ws.ts` show no uncommitted change, and `includeVolumes` is in `packages/backboard/src/graphql/v2/schema/sandbox.ts`. |
| Workspace model | Built, and the only path a sandbox has (decisions workspace-is-the-only-path, no-workspace-means-refused). Done: the flip, and the deletion of the sandbox client's share (`f4d645a`) and the tools' share (`a2d9a94`) of the old path. Done since: the follower is deleted (`5c67da4`) and so is the switch back, the `0` escapes (`738ec49`). Left of that decision, listed in section 10: `shipChanges` (still called by `rlocal sandbox up`; it returns before it sends anything for a sandbox), `treeDifference` (no caller), `editInFlight` and the reading and stopping of a leftover follower in `src/watch.ts`, and the unit tests that pin them. |
| How an edit goes live | Built: dev server, restart on edit, or build, with the production image for a check, started beside the dev servers and never in their place (decisions edits-reach-a-dev-server, checks-run-beside-the-dev-servers and its correction set-follows-the-slice; 3.3). The platform's half of finding the dev command is the public program `launch` (decision detection-is-launch; built at `79eda73`, 3.3); the rules ported by hand are removed. The daemon's plan follows the last applied `up` (`6a97ebd`; 3.3), and there is one daemon per workspace (`79eda73`). |
| Language | rlocal stays TypeScript for now (decision no-rust-rewrite-now). |

## 12. Glossary

| Term | Meaning |
|---|---|
| **Slice** | The subset of a project's services that runs, plus per-service choices (image, mount, tree, attach). Decided by `src/plan.ts`. |
| **Off** | A service the slice leaves out. A reference to it is a dead address by design. |
| **Sandbox** | A root Linux VM with Docker, made in a Railway environment, in which `rlocal up` runs a slice. |
| **Base** | The checkout's own sandbox, as opposed to its forks. |
| **Fork** (of a volume) | A copy-on-write clone of a volume, independent of its source, owned by one sandbox or one checkpoint. |
| **Fork** (of a sandbox) | A new sandbox with the source's disk and its own fork of each volume the source mounts. |
| **Checkpoint** | The platform's saved image of a sandbox's disk, with a fork of each of its volumes unless it is asked for without them (`includeVolumes: false`), registered in Backboard under a key. |
| **Template** | A checkpoint saved under a name, plus rlocal's record of what it holds; the name is a person's for a named save and rlocal's own for an automatic template (next entry). `railway_save` makes one; `--from-template` starts from one. |
| **Automatic template** | A template rlocal saves itself after a verified bring-up, without data, to skip the builds next time. |
| **Follower** | The detached process (`src/watch.ts`) that re-applied on every save of a tree on the user's machine. Not used for a sandbox. Deleted: nothing starts one. Of a follower, `src/watch.ts` reads the record of one that older code left behind, stops its process, writes into that record that it was stopped and why (`stopFollowing`), and words it for `rlocal status` (`followingLines`); it starts none; the file also keeps what 3.3 lists (the apply lock, the marks an apply prints, which services a path rebuilds, among them). |
| **Feed** | The state document and the changes document. The router serves a public summary of each at `/_rlocal/state.json` and `/_rlocal/changes.json`, and the full form of each at `/_rlocal/full/state.json` and `/_rlocal/full/changes.json` only to a request that carries the stack's token. |
| **Guard** | The nftables table `inet rlocal_guard` in the sandbox VM that rejects new connections to the environment's private network, except DNS (port 53) to the machine's own resolvers there and every address of a service named by `--attach-private-network` (next entry). |
| **Attach** | The explicit exception to the guard for named real services (`--attach-private-network`). |
| **Sweep** | Running one candidate per fork (a command, with edits before it when the candidate has them) and reading the n verdicts side by side. |
| **Workspace** | The tree the work happens in and that is built and run. In a sandbox: the project's git repository at `/work/<slug>` there. On the local target: the project's directory on the person's machine. |
| **Seed** | The git bundle a sandbox's workspace is made from, once, at create: from the checkout, the history of its commit, and what was uncommitted as one labelled commit, leaving out of the untracked files those that by their name hold secrets (a `.pem` or `.key` only when it holds a private key, `secretUntracked`) and those that are never part of a project (`neverPart`, `src/sync.ts:35`: rlocal's own state, the agent's configuration, the never-synced directories, editor temporary files) (`src/seed.ts`); or, for a sandbox that carries on from an export, that branch's commit and its work-in-progress snapshot, with nothing read from the checkout's tree (`seedFromRefs`, `src/seed.ts:96`). Submodules are listed and not carried, and a start says so (`src/sandbox.ts:1565`); nothing in `src/` handles Git LFS. |
| **Export** | Bringing a sandbox's branches and work-in-progress snapshots into the repository it was seeded from, as refs (`src/export.ts`). |
| **Generation** | The daemon's count of changes to the workspace's content. A result says which generation it ran on and which is live. |
| **Door A, door B** | Door A: the agent's host runs in the sandbox (a remote environment). Door B: the agent's loop runs on the person's machine and works in the sandbox through tools. |
| **Dev server, restarts on edit, production image** | What a service is running, per service: its dev command on its mounted source; its start command on its mounted source, restarted on an edit; or the image as built. A check is on the production image: where a service is in dev mode, on the production set started beside the dev servers; where none is, on the project's own containers (`src/workspace-server.ts:940`); a fork and a save copy the dev project. |
| **Daemon** | The apply server of a project with the workspace core in it (`rlocal up --serve`): it watches the tree, starts a build when a generation is raised (one at a time, always of the latest, so generations raised during a build are built together; in dev mode an edit that a sync makes live is given no build (`src/workspace-server.ts:1346`); a generation whose changes are all known and touch nothing a service is made from is settled with no build, unless the services are down or the last build failed, `src/workspace-server.ts:1333`; after an unseal or a thaw the services are started again though no generation was raised (`src/workspace-server.ts:1327`); nothing starts under a hold for a capture, `src/workspace-server.ts:1322`, while a caller's own `up` is bringing the services up, or while the lock is neither open nor sealing) and answers the workspace routes on a Unix socket. One per workspace. |
| **Connector** | The command a stream runs in a sandbox to carry request lines to the daemon's socket and reply lines back: rlocal's relay for its own client, Backboard's own script for the hosted tools. |
| **Hosted tools** | The six `sandbox-*` workspace tools on Railway's hosted MCP server, in Backboard (3.2). |
| **Wave** | One of the three ordered starts in `rlocal up`: data, pre-deploy, services. |
| **Pre-deploy** | A service's one-shot command that runs before it starts when that service is deployed (new, changed or not running; `src/cli.ts:2060`). It is not run again on a copy, or on the same data after a seal, when the step last applied there had the same image and command (`predeploysHeld`, `src/compose.ts`). On an edit it runs only when it is due (`preDeployDue`, 3.3). |
| **Record** | rlocal's file in `.railway/local` that points at the checkout's sandbox and forks. A pointer, not truth. |
| **Origin file** | `/work/.rlocal-origin.json`: how a machine began (from nothing, with the reason when there is one; from an automatic template; from a template; or from a capture) and, when it began from a template or a capture, its name, whether it is automatic, whether the data is the template's, the environment's or none (an automatic template started with no volumes asked for), when and from which sandbox it was saved (where rlocal's record of it was read), and what each volume began as (`src/sandbox.ts:2966`). |
| **Ledger** | The file that records a raildev throwaway project so an interrupted cleanup can resume. |
| **Target** | `local` or `sandbox` for where a slice runs; `railway` or `raildev` for which Railway a sandbox is made on. |
| **Rung, ladder** | One proven claim, and the ordered set of them (`test/ladder.ts`). |

## 13. How this document stays true

1. **Same-commit rule.** A change that adds, moves or crosses a boundary (a new import from
   `mcp/` into `src/`, a new piece of shared state, a new operation between layers, a new
   writer of an existing fact) updates this file in the same commit. This is directive 7 of
   `docs/DIRECTIVES.md`. Work that would put something in the wrong layer is not done that way.
2. **The check.** `test/architecture.test.ts` holds these tests, each named here by the start of its
   title, and fails when:
   - `src/` imports from `mcp/`, `test/` or `docs/` ("rlocal (src/) never imports from the MCP server, a harness or the docs"); `mcp/` imports from `test/` or `docs/` ("the MCP server (mcp/) never imports from a harness or the docs"); a file of `src/` or `mcp/` names a path under `test/` in a string ("nothing in src/ or mcp/ names a file under test/ as something to run or read").
   - `mcp/` imports a value from `src/` that is not in the pinned list of section 3.6 ("mcp/ calls into src/ only through the pinned entry points"); a file of `mcp/` other than the two pinned names `bin/rlocal`, or any names `src/cli.ts` ("mcp/ starts the rlocal CLI from the pinned files only, and always as bin/rlocal").
   - a known exception of section 10 grows: `mcp/` starts `docker` as a process more often than pinned ("known exception: mcp/ runs docker itself only at the pinned sites"); a second file besides `src/docker.ts` (the look's shell line, M2) names the guard's table with `nft`, or `mcp/` names the table at all ("known exception: the guard's table is read by name outside src/isolation.ts only in the pinned file, and never in mcp/"); `raildevGql` is used by a file not pinned ("known exception: the raw raildev GraphQL client is used by the pinned product files only").
   - a GraphQL mutation appears outside `src/raildev.ts` or beyond the pinned seven ("production is never written: every GraphQL mutation rlocal sends is in src/raildev.ts and is one of the pinned seven"); the `railway` CLI is run for anything but sandbox create, list or exec, or the GraphQL client sends to a host that is not raildev ("production is never written, target `railway` included").
   - the MCP server makes a request the finder sees outside its four pinned functions, or loads another client (section 8, I11, which says what the finder sees and misses: "the MCP server holds no API client of its own", with the finder's own self-check, "the finder of the MCP server's requests sees each form of a fetch call it names").
   - a file other than `src/isolation.ts` starts `nft` as a process of its own, or `ensureGuard` no longer precedes the feed's early start, the deployed-image report, a build and a Compose start in `apply` ("the isolation guard is installed by one module, and `up` installs it before it starts or builds anything").
   - a second module names the feed's files ("the state feed has one writer") or the sandbox record's file ("the sandbox record has one writer").
   - `RLOCAL_WORKSPACE` or `RAILWAY_MCP_WORKSPACE` is named in `src/` or `mcp/` ("there is no workspace switch"); a follower is started anywhere, or `rlocal up --watch` is not refused ("no follower is started anywhere").
   - door A leaves the MCP server: `src/` names `railway_open` or the inside mark, a second file imports `mcp/open.ts`, or the server registered inside is not this server on the sandbox's workspace ("door A (the sandbox opened as a remote environment) lives in the MCP server alone").
   - a path cited here does not exist or a cited line is past the file's end ("every file path cited in docs/ARCHITECTURE.md exists"); the text an anchor records for a cited line is no longer in its file ("every piece of code the document cites by line still exists"); a tool the server offers is not named here, or the thirteen sections are not all present in order ("docs/ARCHITECTURE.md keeps its thirteen sections, in order, and names every MCP tool the server offers").
   - a source file calls a function of a module it imports from without importing it ("no source file calls a function of a module it imports from without importing that function").
   - the test's own comment stripper loses code after a slash and a star inside a string ("the comment stripper reads a slash and a star inside a string as text").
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
