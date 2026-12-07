# rlocal

Prototype: run a Railway IaC file (`.railway/railway.ts`) on your own machine.

```sh
cd demo
../bin/rlocal up
```

`rlocal` evaluates the file the way the Railway CLI does, turns the resulting
graph into a Docker Compose project, builds the code services with Railpack,
and starts everything. It needs Docker and Node 22.6+. It does not need a
Railway login, a linked project or, for planning, a network connection.

```sh
../bin/rlocal sandbox up
```

runs the same thing inside a Railway sandbox instead, and prints a public
HTTPS URL for each public service. That one does use your `railway` login.

This is a prototype to show the idea works. If it were shipped it would be a
mode of `railway dev` inside the CLI, not a separate tool.

## What it does with each thing in the file

| In `railway.ts` | Locally |
|---|---|
| `postgres()`, `redis()`, `mysql()`, `mongo()` | The same image Railway runs, a named volume at the same mount path, generated credentials kept between runs, and the same variable names (`DATABASE_URL`, `PGHOST`, `REDIS_URL`, ...) |
| `service()` with code | Built into an image with Railpack, or with the service's Dockerfile when it has one. `root` / `rootDirectory` picks the directory. `build` and `start` are passed to the build as on Railway |
| `github("owner/repo")` | The working tree, when the file lives in a checkout of that repo. Otherwise a clone made on first `up` |
| `image()` | That image |
| `fn()` | The function image with the base64 start command, exactly the shape Railway stores |
| `bucket()` | One S3-compatible server (VersityGW) with a bucket per resource and the variable names Railway's buckets use |
| `volume()` | A named Docker volume |
| `preDeploy` | A one-shot container that must exit 0 before the service starts. Runs when the service is deployed (new, changed or stopped), not on every `up` |
| `healthcheck` | A Compose healthcheck doing the same HTTP GET; `up` waits for it |
| `cronSchedule` | The container is created but not started; a scheduler container starts it on the schedule. `rlocal run <service>` starts it now |
| `replicas` | Up to 2 containers behind one load-balanced route (`--max-replicas` changes the cap) |
| `${{service.VAR}}`, `.env` refs, `ref()` | Resolved locally, including references to references |
| `RAILWAY_PRIVATE_DOMAIN` | `<service>.railway.internal`, the name it has on Railway, as a network alias |
| `RAILWAY_PUBLIC_DOMAIN` | `<service>.<project>.localhost`, routed by a Caddy container |
| TCP proxies | A port on `localhost` (5432 for Postgres when it is free) |
| `{ generator: "secret(32)" }` | Generated once, stored in `.railway/local/state.json` |
| `preserve()`, shared variables | Read from `.railway/local.env`; a warning when missing |
| Regions, CDN, tracing, image auto-updates, serverless sleep | Not reproduced. `up` lists each one it skipped under "Different from Railway" |

## Commands

```
rlocal up              build and start, then keep following the project (below)
rlocal plan           what would run, and what changed since the last up
rlocal status         what is running
rlocal check          connect along every reference in the graph, from inside the consumer
rlocal env <service>  resolved variables and where each value comes from
rlocal logs [service] [-f]
rlocal run <service>  run a cron service now
rlocal down [--volumes]

rlocal sandbox up          run the project in a Railway sandbox, reachable over the internet
rlocal sandbox exec ...    run an rlocal command inside it (check, status, logs, run)
rlocal sandbox sh <cmd>    run a shell command inside it
rlocal sandbox status
rlocal sandbox destroy
```

`-e production` evaluates the file as another environment. The file sees
`ctx.environment === "local"` and `ctx.command === "dev"` by default, so it can
branch on a local run the same way it branches on `ctx.isEnvironment("production")`.

### It follows the project

After `rlocal up`, the running environment keeps up with the working tree by
itself. A small background process (one per project, the daemon `rlocal up`
starts) watches the IaC file and the directories the services are built from;
when their content changes it applies the change, and does only the work the
change needs:

| You change | What happens |
|---|---|
| a variable, a start command, a healthcheck, a replica count | that service is restarted on the image it has: nothing is built |
| a service's source | it reaches that service without an image build where it can (its dev server reloads, or the service is restarted on its source), and otherwise that service is rebuilt and replaced; no other service is. The daemon's state says which, per service (`railway_status` reports it) |
| a service added to or removed from the file | it is started, or stopped and removed |
| a file no service is made from, or a save that changes nothing | nothing |

A pre-deploy command runs again whenever its own service is redeployed, as on
Railway, and never because a neighbour changed. A burst of saves is one apply.
A change that fails (the file does not evaluate, a build breaks) is reported
and what was running keeps running; the next save is tried again.
`rlocal status` shows each service's state; `rlocal down` stops it. The
daemon always watches: `--no-watch` does not
change that, and `rlocal up --watch` (a second watcher in the terminal) is
refused.
A sandbox (`rlocal sandbox up --target raildev`) is different in one way: the
sandbox is the workspace. The project's code is put there once, when the
sandbox is created, as a git repository made from this checkout (its commit,
and what is uncommitted as one labelled commit; never an untracked
`.env`-style file). After that nothing is sent from this machine: the code is
edited in the sandbox, the daemon there applies each edit, and the work comes
back as git refs in this repository.

A code service is built only when something its build reads has changed: the
files in its build directory, the build settings, or a variable the build
declares (a Dockerfile `ARG`; for Railpack, builder and package-manager
settings, names the build command or install scripts mention, and, when the
service has a build step, names its source mentions). `RLOCAL_ALWAYS_BUILD=1`
builds on every `up`.

`--instance <name>` (or `RLOCAL_INSTANCE`) runs a second copy of the same
project beside the first: its own containers, volumes, images and
`*.<project>-<name>.localhost` domains. Without it, a second checkout of a
running project is refused rather than allowed to replace the first one's
containers.

## In a Railway sandbox

A sandbox is a root Linux VM with a Docker engine, so `rlocal up` runs in it
unchanged. `rlocal sandbox up`:

1. creates a sandbox with one published domain per public service
   (`railway sandbox create --private-network --domain <service>:<port> ...`),
2. uploads rlocal and the project over `railway sandbox exec`,
3. runs `rlocal up --public-domain <service>=<domain>@<port> ...` inside it.

With `--public-domain`, a service's `RAILWAY_PUBLIC_DOMAIN` is the real domain
and `https://` URLs in the file are left alone, because TLS ends at Railway's
edge. The sandbox has Docker but not the Compose or buildx plugins; rlocal
installs both itself, pinned and checksum-verified.

It uses the linked project of the directory you run it in (or
`--railway-project` / `--railway-environment`), through the `railway` CLI you
are logged in with. It never reads a token. Sandboxes are destroyed after at
most 120 idle minutes.

### On raildev

`rlocal sandbox up --target raildev` (or `RLOCAL_SANDBOX_TARGET=raildev`, on
every `sandbox` command) puts the sandbox on Railway's local development
environment instead of production. It is the same `railway` CLI, run with
`RAILWAY_ENV=dev` and a short-lived token for your seeded dev user:

```sh
export RLOCAL_RAILDEV_ROOT=~/Code/monorepo   # rlocal runs `raildev token` there (about 20s a command)
# or: export RLOCAL_RAILDEV_TOKEN=$(cd ~/Code/monorepo && raildev token)
../bin/rlocal sandbox up --target raildev --only api
../bin/rlocal sandbox exec --target raildev check
../bin/rlocal sandbox destroy --target raildev
```

There is no linked project on raildev, so rlocal creates one of its own
(`rlocal-<project>-<id>` in `dev-seed-pro-workspace`; `RLOCAL_RAILDEV_WORKSPACE`
changes it) and `destroy` deletes it after the sandbox is gone. Ownership is
written to `~/.raildev/validation/<id>.json` before the project is created, in
the format of the monorepo's validation ledgers, so an interrupted cleanup can
be retried. The sandbox is recorded in `.railway/local/sandbox.raildev.json`,
beside any production one. rlocal refuses to run if
`backboard.railway-develop.com` does not resolve to this machine.

On raildev the sandbox is created through the API, not the CLI, which lets
rlocal ask for 4 vCPU / 8 GB (the dev-only ceiling; when no stacker has room
it asks once for the small size, 2 vCPU / 2 GB, and fails with what the
platform said if that has no room either: it never falls back to the
platform's default 1 vCPU / 1 GB. `RLOCAL_SANDBOX_SIZE=default` asks for that
default by your own choice, and the start says the size it got), mount forks of the environment's volumes, and fork:

```sh
rlocal sandbox up --target raildev --railway-project <id> --railway-environment <id> --volume db=fork --only api
rlocal sandbox fork --target raildev --count 2 --label try     # disk and volumes, slice brought up in each
rlocal sandbox exec --target raildev --box try-1 check         # --box addresses a fork
rlocal sandbox destroy --target raildev [--box try-1]
```

`--volume db=fork` finds the environment's service named `db`, mounts a
copy-on-write fork of its volume at `/data/db` and runs the slice with
`--mount db=/data/db`. Forked data keeps the credentials it was created with,
so the rlocal inside is told about the environment the way rlocal is anywhere:
the environment is read out here, where the token is, handed over as a
snapshot file (stdin, mode 0600, under `.railway/local`), and `up` runs with
`--from-environment <snapshot> --truth file --tree <code services>`. The file
stays the plan and code is built from the working tree; the databases run the
images the environment deployed, with the data's own credentials. Without a
project and environment (`--railway-project`, `--railway-environment`) rlocal
makes a throwaway project of its own, which has no volumes to fork.
Its domains (`*.up.railway-develop.app`) resolve to this machine only, with a
certificate from raildev's local CA.

## How it works

```
.railway/railway.ts
   | evaluate   src/evaluate.ts   child `node` imports the file, as the CLI does
   v
project definition (the SDK's graph)
   | plan       src/plan.ts       pure: names, ports, variables, start order
   v
local plan
   | build      src/build.ts      Railpack / Dockerfile, images tagged by content
   | render     src/compose.ts    compose.json + Caddyfile + crontab
   v
docker compose up, in three waves: data, pre-deploy commands, everything else
```

Everything written lands in `.railway/local/`, which ignores itself in git.
`compose.json` there is a plain Compose file; `docker compose -p <project> -f
.railway/local/compose.json ps` works on it directly.

Two details make re-running cheap. Built images are tagged by a hash of their
layers and config, so unchanged source resolves to the image that is already
running and Compose leaves the container alone. And files the router and
scheduler watch are only rewritten when their content changes.

## Proof

```sh
npm test                # offline unit tests of the planner
npm run e2e             # demo + scenario suites on this machine's Docker
npm run conformance     # compare every fixture's graph with the Railway CLI's
npm run prove           # all of it, on every target; reports in test/reports/
node test/mutate.ts     # break rlocal on purpose; the harness must notice
```

The harness (`test/harness/`) drives the real `rlocal` binary against real
containers. Each project under test is a fresh copy of a fixture run as its
own instance, so a test never touches a project you have running.

- **demo** brings the demo up from deleted state and asserts on the running
  system: each resource reached through the variables the file wires, a
  request crossing API, Postgres, bucket, Redis and the Python worker, cron,
  replicas, secrets kept out of output, idempotent re-runs, a one-service
  change replacing one service, data surviving `down` / `up`, clean teardown.
- **scenarios** is one small fixture per behaviour the demo cannot show,
  mostly failure modes: failed build, failed pre-deploy, crash loop, failing
  healthcheck, a config file that throws, lost state, a busy port, a service
  leaving the file, a run-once service, cron firing on its real schedule,
  healthchecks in images without curl, two checkouts of one project, watch
  mode.
- **conformance** runs `railway config plan --json` (read-only) on every
  fixture and compares each resource with what rlocal evaluated. Needs a
  login and a linked project.
- **internet** tests the demo in a sandbox from this machine: public DNS, a
  trusted certificate, CORS between real origins, a note posted here and
  processed there, and headless Chromium reading the page.
- **raildev** (`RLOCAL_RAILDEV_ROOT=<monorepo> node test/run.ts --name raildev
  --suite raildev`) creates a sandbox on the local Railway development
  environment, brings a slice of the demo up in it, runs `check`, requests the
  api's health route inside the sandbox and through raildev's edge, then
  deletes the sandbox and its project. Not part of `npm run prove`.

`npm run prove` runs them on five targets: offline, this machine, a clean
Docker-in-Docker container, inside a Railway sandbox, and over the internet.
`docs/build.py` turns the reports into `docs/index.html` and refuses to build
if any check failed or any mutation survived.

## Compared with `railway dev`

Read from the CLI source at `e158019` (2026-12-01), `src/commands/dev.rs` and
`src/controllers/develop/`.

| | `railway dev` | `rlocal` |
|---|---|---|
| Source of truth | The deployed environment, fetched from the API | `.railway/railway.ts` |
| Needs login and a linked project | Yes | No |
| Code services | Run on the host with a command and directory you enter per service; unconfigured ones are skipped | Built into containers with Railpack or the Dockerfile |
| Variable references | Resolved by Railway's API, then rewritten by string replacement | Resolved locally from the graph |
| Private network names | `.railway.internal` is stripped to the service slug | `<service>.railway.internal` kept as is |
| Pre-deploy, healthchecks, start order | Not handled | Handled |
| Cron, buckets, replicas | Not handled | Handled |
| Runs off the laptop | No | Yes, in a Railway sandbox with public HTTPS URLs |
| HTTPS on the laptop | Yes, with mkcert | No. Local routes are plain HTTP; `https://` in a value is rewritten for local domains |
| Real variable values from the environment | Yes | No. `preserve()` values come from `.railway/local.env` |
| Terminal UI with per-service logs | Yes | No. `rlocal logs -f` |

`railway dev` wins the last three rows. I read its source; I did not run it. Its host-process model is also faster
to iterate on when you already have the toolchain installed, since nothing is
built.

## Known limits

- **`*.localhost` inside containers.** Browsers, Node and Python resolve a
  local public domain correctly from anywhere. Bun's `fetch` and `curl`
  resolve any `*.localhost` name to the container itself, so server code that
  calls another service's *public* URL fails in those two. Private domains
  work everywhere. Bucket credentials therefore point at
  `storage.railway.internal`.
- **No HTTPS on the laptop**, so anything that requires a secure origin other
  than `localhost` does not work there. In a sandbox the URLs are real HTTPS.
- **Data starts empty.** Nothing is copied from a Railway environment.
- **Builds need the registry.** Planning is offline; building pulls the
  Railpack images and your dependencies.
- **Not run in a container test:** MongoDB (Mongo 8 refuses to start on this
  machine's kernel, a MongoDB issue; its planning is unit-tested), and cloning
  a `github()` repo that is not the current checkout.
- **No comparison with a real deployment.** Nothing applies the file to
  Railway and runs the same checks against it.
- The Redis image Railway uses (`railwayapp/redis:8.2`) is amd64-only and runs
  under emulation on Apple silicon.
- The scheduler container mounts the Docker socket to start cron containers.

## For agents: the MCP server

`mcp/server.ts` exposes rlocal to an agent that works outside the environment
(its loop runs on this machine; it runs a slice of the project on this machine,
where this directory is the workspace, or in a Railway sandbox, where the
sandbox is the workspace and the code is edited there through the tools). It speaks MCP over stdio:

```json
{ "mcpServers": { "railway-dev": {
  "command": "node",
  "args": ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "/path/to/railway-local/mcp/server.ts"]
} } }
```

(The key is not `railway`: that is what `railway mcp`, the production server,
is usually registered as.)

| Tool | What it does |
|---|---|
| `railway_plan` | What would run for a slice, and what changed since the last start. Starts nothing |
| `railway_up` | Starts the slice in the background and returns a job id at once. `target: "local"` or `"sandbox"`; in a sandbox, `volumes: {"db": "fork"}` starts a database on a copy-on-write fork of the environment's volume |
| `railway_status` | State of every resource, in text; waits up to 15 s while a start is in flight. Poll until `READY` or `FAILED`. In a sandbox it also gives the preview URLs, the dashboard panel link and every fork |
| `railway_check` | The wiring proof (`rlocal check`) as structured results; in a sandbox it is run there |
| `railway_show` | Puts the architecture canvas in front of the user, when they ask to see it |
| `railway_fork` | Forks the running sandbox (`count`, `label`): disk and data, each fork on its own URLs |
| `railway_run` | One shell command inside a service's container (a pending migration, a script, a query), where the slice runs or in one fork; output capped, secrets masked |
| `railway_logs`, `railway_env` | Logs and variables of one service, secrets masked |
| `railway_down` | Stops the copy; `volumes: true` also deletes its data. In a sandbox: `destroy: true` deletes the sandbox and its forks, `fork: "<label>"` one fork |

A slice is `only`, `without`, `images` and `mounts`, the same four as the CLI
flags. Set `RLOCAL_INSTANCE` in the server's environment to give every call a
default `--instance`.

**Where it runs.** `railway_up` takes `target`; every other tool follows the
target of the last `railway_up` for that project copy (recorded in
`.railway/local/mcp/target-<instance>.json`), or takes `target` itself to ask
about the other place. The sandbox target is `rlocal sandbox …` underneath:
the sandbox is the workspace: the project's code is seeded into it once, at
create, as a git repository (`src/seed.ts`: never an untracked secret-named
file; `.railway/local.env`, rlocal's own input, is handed over beside it), and
no working tree is synced in after that. The agent reads, searches and edits
the code in the sandbox with `railway_read`, `railway_search`, `railway_list`,
`railway_edit` and `railway_write`; the daemon there applies each edit, and
`railway_run` and `railway_check` wait for it. Progress is read from the output the
rlocal inside streams back, and state, checks, logs and variables are asked of
the sandbox, with secrets masked there before they leave it. Server
environment: `RLOCAL_SANDBOX_TARGET=raildev` puts sandboxes on Railway's local
development environment (with `RLOCAL_RAILDEV_ROOT` or `RLOCAL_RAILDEV_TOKEN`,
as for the CLI); `RLOCAL_RAILWAY_PROJECT` and `RLOCAL_RAILWAY_ENVIRONMENT` name
the environment the sandbox lives in, which is where forked volumes come from;
`RAILWAY_MCP_TARGET=sandbox` makes the sandbox the default. Forked volumes,
the larger sandbox size and `railway_fork` go through the sandbox API and so
work on raildev only; on production the CLI path creates a default-size
sandbox without them.

**The skill.** The server carries its own agent skill (`mcp/skill/railway`):
a pointer at the head of the server's instructions tells the agent to read
`skill://railway/SKILL.md` before its first tool call, and the files are
served as MCP resources (and through the MCP skills extension for hosts that
ask). `RAILWAY_MCP_SKILL=0` leaves it out. In T3 Code the pointer reaches the
first turn only when `t3 serve` runs with
`CLAUDE_CODE_MCP_STARTUP_WAIT_MS=8000`.

Plan, up, check, show and fork carry an MCP App (`mcp/app/`, one document with
a view per job): a host that renders MCP Apps (T3 Code does, for the Claude
provider) draws the plan against the whole project, one bring-up that follows
itself to ready or to the failing log (in a sandbox: from the sandbox being
created, with its id, size, region, preview URL and a link to the dashboard
panel), the wiring evidence with its verdict, the architecture canvas, and the
fork tree, in Railway's own tokens, card anatomy, status words and icons.
Status, logs, env and down answer in text, so polling adds no frames to the
conversation. `mcp/app/DESIGN.md` says where the look comes from and when each
view is shown.

```sh
npm test                                              # unit tests, the server's pure parts included
node --experimental-strip-types test/t3/preview.ts    # every view and state, no agent: docs/shots/app-*.png
node --experimental-strip-types test/t3/uber.ts       # a real T3 Code thread end to end, local Docker: test/reports/t3-uber.json
node --experimental-strip-types test/t3/skill.ts --behaviour   # the same job with and without the skill
RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/t3/sandbox.ts   # a real thread, a raildev sandbox, forked data, forks: test/reports/t3-sandbox.json
```
