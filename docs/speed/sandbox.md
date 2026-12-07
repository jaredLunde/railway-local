# Speed: the sandbox client (`src/sandbox.ts`, `src/raildev.ts`, `src/environment.ts`, `src/isolation.ts`)

Owner: the sandbox agent. Everything below was measured on raildev against the real-app fixture (slice web + api,
`db=fork` unless said). "Before" is `test/reports/bench-speed.json` (run bench-1205192226) and
`bench-speed-n12.json`. "After" is commit fce7023 and later, timed at the CLI with the product's own
`RLOCAL_TIMING_FILE` marks (one run each unless a range is given), from a private snapshot of the tree at 762cba8 or
later (the feed refresher loop of 75706c2..762cba8 inflated timings taken inside a sandbox; nothing below is from
that window except where it says so). The scoreboard owner should re-run
`npm run bench` to put the after column in the report; see "For the scoreboard" for the marks that changed.

Two things in this area outrank speed and were done first: section 1.

## 1. Correctness: what a copy of a sandbox may run, and what it may hold

### 1.1 Nothing runs in a copy before the guard (invariant I4)

The isolation guard is an nftables table in the guest's kernel. A fork or a template is a copy of the DISK, booted
fresh. The Docker engine in the copy starts again every container that has a restart policy, and it does so before
anyone can reach the machine: there is no boot hook in our layers (PID 1 is `rlwy-init`; dockerd is a platform
extension it starts with fixed flags; there is no systemd). Before this change a fork booted with db, cache, web and
api running and no guard in the kernel until `rlocal up` got there.

Now a machine is never copied while its disk says "restart these" (`src/isolation.ts`):

| Step | Where | What |
|---|---|---|
| hold | source, one exec before the copy is asked for | each container's restart policy is recorded in `/work/.rlocal-held`, every policy is set to `no`, `sync` |
| copy | platform | `sandboxCreate(sourceSandboxId)` or `sandboxCheckpointCreate` |
| release | source, one exec after the last copy is taken | policies put back; a container that was running when held and died meanwhile is started |
| boot check | the copy, first lines of its first exec | prints `guard=<on\|off> running=<n> stopped=<n>`; if containers run with no guard (a copy rlocal did not take), they are stopped at once; then the policies are put back, which starts nothing |
| `rlocal up` | the copy, same exec | installs the guard, then starts the first container (`src/cli.ts`, `apply`) |

Two copies in flight are counted (`.rlocal-held.n`); the source stays held until the last one is taken. If the hold
fails, no fork is asked for.

Proof. `test/sandbox.test.ts`: five tests against a stand-in machine (a stand-in `docker` and `nft`); the first
reproduces the window (a copy taken as it is starts three containers unguarded), the others fail if a container runs
in a copy before the guard, if release starts something in a copy, or if a second copy in flight is not covered.
Live: the fork's first exec reported `boot:state {guard: "off", running: 0, stopped: 0}`; after `up`,
`nft list tables` in the fork lists `inet rlocal_guard`; base and fork answer 200.

Not covered: a copy made outside rlocal (a fork from the dashboard or the API) boots with its containers running;
they are stopped only when rlocal first execs into it. Closing that needs the platform (a boot hook) or containers
that never carry a restart policy.

Cost: one exec on the source before a fork or a save (see the fork waterfall).

### 1.2 What of the environment's secrets is written where (item R7)

| What | Where | Before | Now |
|---|---|---|---|
| The environment's facts as read (every service's decrypted variables) | this machine's memory | read, then sent whole | read; never sent whole |
| The snapshot handed to the sandbox | sandbox | `/work/<slug>/.railway/local/environment.snapshot.json` on the disk, all variables | `/run/rlocal/<slug>/environment.snapshot.json` on a tmpfs (0700 dir, 0600 file); scoped |
| What the snapshot contains | | every variable of every service, shared variables | only what each mounted volume's data was initialised with (Postgres: `POSTGRES_PASSWORD`, `POSTGRES_USER`, `POSTGRES_DB`, `PGDATA`); every other value withheld, by `scopeSnapshot` in `src/environment.ts`. The fixture: 115 values withheld |
| What was handed, kept to hand to a copy | this machine | nothing | `.railway/local/sandbox.raildev.handed.json`, 0600, the scoped snapshot per sandbox and per template with data |
| rlocal's kept copy inside | sandbox disk, `.railway/local/environment.json`, 0600 (`src/load.ts`) | all variables | the scoped content. Still on the disk |
| The compose file | sandbox disk, `.railway/local/compose.json`, 0600 | the slice's resolved environment | unchanged: holds the mounted data's credentials |
| Docker's records of the containers | sandbox disk, `/var/lib/docker/containers/*/config.v2.json` | same | unchanged |

So a fork or a template no longer carries the handed snapshot at all (a copy is of the disk; verified live with
`find / -xdev -name 'environment*.json'` in base and fork), and nothing but the mounted data's own credentials ever
leaves this machine. What a copy still carries is those credentials, three times (rlocal's kept copy, the compose
file, Docker's records). Whether that matters for a template without data was decided by the coordinator under
directive 7e: it is not a reason to withhold automatic templates, and they are on for sandboxes on forked data.

Tests: `test/environment.test.ts` ("a sandbox is handed the mounted data's own credentials and no other secret of
the environment") fails if a third-party key, another service's password, a generated secret, a URL with
credentials, a shared secret or production's public database URL would be handed over.

## 2. The floor every path stands on

One exec into a sandbox costs 2.3–3.4 s before its command runs (the CLI's session through Backboard to the VM;
3.2–3.4 s is the first exec into a machine that has just reached RUNNING). `sandboxCreate` to RUNNING is 9.4–11.6 s
from nothing, 13 s for a fork (copy + boot), 17 s from a template. These are the platform's. So the work in this
area was: one exec per bring-up, nothing serial that can run beside the boot, nothing sent or asked that the
machine already holds.

## 3. Per job

### S1 iterate, S3 build, S5 debug: the first bring-up

Time from the command to `rlocal up` starting inside the sandbox (everything before the builds):

| Phase | Before | After | Whose |
|---|---|---|---|
| process start, evaluate, aim the CLI | 0.4 s | 0.34 s | ours |
| resolve the volumes to fork | 0.63 s | 0.84 s, with the templates list beside it | ours (one GraphQL read) |
| create, fork volumes, boot to RUNNING | 11.6 s incl. a first exec (`nproc`) | 9.4 s | platform |
| sync rlocal (tar over a blocking exec) | 4.6 s | in the one exec | |
| sync the project | 4.4 s | in the one exec | |
| read the environment (10 requests) and hand it over (an exec) | 6.8 s | read in 2 requests while the VM boots; in the one exec | |
| the one exec opens, unpacks 630 KB, stages | 2.6 s | 3.6 s (3.4 s until its first line) | transport |
| **`rlocal up` starts inside** | **~31 s** | **14.2 s** | |

After the slice is ready inside:

| Phase | Before | After | Whose |
|---|---|---|---|
| frame-header probe per public address | 3.8 s, one blocking curl after another, after the exec closed | 0.9–1.1 s after the exec closes: all at once, each started when `up` says its service is healthy | one HTTPS round trip to raildev's edge per address (0.8–1.1 s each, measured with curl) |
| changes document | 2.4–4.2 s | unchanged | `src/state-feed.ts`, not this area |

Floor for the part that is ours: the create request cannot be sent before the volume instances are known (one read,
0.6–0.8 s); then platform until RUNNING; then one exec. Nothing else remains before `rlocal up`.

The builds (web 83–100 s, api ~10 s after it, pulls 16 s) are the loop owner's. What this area was asked for is that
nobody waits for a build already done: section 4.

### Re-up of a running sandbox (`sandbox up` again)

Before: 3 execs (two marker checks, the hand-over) and 10 GraphQL reads before `rlocal up`. After: one exec, staged
2.8 s after it opens; the snapshot is checked in place by its hash (`snapshot: "held"`), nothing is read from the
environment. Floor: one exec.

### S2 (3 forks), S9 (12 forks): a fork is the copy it is

What a fork's disk holds, and how each is proven instead of re-sent:

| Thing | Before | Now |
|---|---|---|
| rlocal and the project tree | two blocking execs that compared a marker, per fork, queued behind every other fork's (5 s → 54 s at n=12) | the fork's first exec checks both markers in place before it does anything (`stale tool` / `stale project` and exit 42 otherwise); a file edited since the base's last sync rides the same exec |
| the environment snapshot | 10 GraphQL reads and a 238 KB blocking exec per fork | handed again from this machine's record of what the base was handed (no read; it is the snapshot the copied data came with), in the same exec |
| the machine's size | one exec (`nproc`) | first line of the same exec |
| containers | all running at boot, unguarded | none running at boot (1.1); started by `rlocal up` under the guard |

n = 1, request to ready, two runs after (35.9 s and 34.0 s) against 54.0 s before (median of 3):

| Phase | Before | After (run 1, run 2) | Whose |
|---|---|---|---|
| hold the source | none | 4.0 s, 3.3 s (one exec: 2.3 s of it is the exec itself) | ours: the price of 1.1 |
| `sandboxCreate(sourceSandboxId)` answered | 8.2 s | 7.7 s, 5.7 s | platform |
| boot to RUNNING | 5.1 s | 3.6 s, 3.5 s | platform |
| first exec answers | 3.1 s | 2.9 s, 3.1 s | transport |
| Docker answers in the booted copy; boot check | not waited for | 3.0 s, 3.5 s | platform (dockerd start) |
| two syncs, hand-over | 9.9 s | 0.05 s | |
| `rlocal up` inside | ~20 s | 14.2 s, 14.5 s, with the loop owner's copy-start (`RLOCAL_COPY_OF`) | loop owner |
| release the source | none | 2.9 s, beside the fork's boot; delays nothing | ours |

The hold did not cause the 60 s create seen once (that run was inside the refresher-loop window): with the hold the
create answered in 7.7 s and 5.7 s.

What is left that is ours in a fork: the hold, 3.3–4.0 s. It cannot overlap the fork request (the platform takes the
checkpoint inside the request; a hold that lands after it protects nothing). It goes away when workload containers
carry no restart policy at all and the in-sandbox daemon restarts them (`docs/design/workspace.md` 5.2): then there
is nothing to hold. Measured here for that design: a container whose policy was set to `no` before the fork was NOT
started by Docker when the fork booted (`boot:state running=0`, five boots: three forks, two template starts).

n = 4 (small, 1 vCPU / 2 GB each), one run after: **69.8 s, 4 of 4 ready** (before: 206.5 s median, 179–210 s).
Hold 2.8 s; all four creates answered 7.3–8.5 s after the request (they no longer queue one behind the other); all
four RUNNING by 13.4 s; all four staged by 21.5 s (one exec each, side by side, each reporting
`guard=off running=0`); `rlocal up` inside the 1 vCPU forks 41–45 s (loop owner). Keep one, destroy the other three:
1.0 s, one concurrent operation.

n = 12: not run. The stacker had 16.3 GB available with seven VMs of other runs on it; twelve small forks need about
28 GB plus room for the others. The one-of-twelve failure in the baseline (web and api never healthy in a fork whose
db took 65–217 s to start and whose pre-deploy took 215 s on a stacker out of memory) is therefore not re-tested;
what changed for it is that a fork no longer runs its containers twice (at boot, then replaced), no longer re-runs
the pre-deploy, and waits on nothing that queues behind another fork.

Across forks: every request is still sent at once; nothing in the fork job blocks any more (no `spawnSync` is left
on the raildev path). The platform takes one checkpoint per fork, one at a time (answered after 9 s … 41 s for
n=12): that queue is Backboard's (section 6).

### S7 resume: start from a named template

Before 70.5 s to READY through the MCP tool (60.9 s to the CLI's exit). After, CLI to exit 34.3 s, addresses
answering at 31.7 s:

| Phase | Before | After | Whose |
|---|---|---|---|
| create from the template, boot to RUNNING | 16.8 s incl. four execs (read record, origin, Docker, `nproc`) | 7.8 s | platform |
| the one exec opens | 2.5 s | 2.9 s | transport |
| Docker answers in the booted disk; boot check | in the 16.8 s | 2.9 s | platform |
| two syncs, environment read and hand-over | 9.8 s | 0.06 s (nothing changed; snapshot from this checkout's record) | |
| `rlocal up` inside | 26 s (pre-deploy 7.3 s) | 16.7 s (pre-deploy 7.4 s) | loop owner |
| frame probes | 3.7 s | 1.1 s | one HTTPS round trip |
| changes document | 2.5 s | 2.6 s | `src/cli.ts` / feed |

One exec instead of seven: this checkout's own record of the template says what its disk holds, the first exec
verifies it (`"savedAt"` in `/work/.rlocal-template.json`) before anything is sent on that belief. A template saved
by another checkout is asked once (one more exec, 3.1 s; see residuals).

### Save, teardown

Save: 13.6 s (was 7.6 s): record write + hold in one exec 3.3 s, the platform's checkpoint 7.0 s (was 4.9 s in the
baseline run), release 3.0 s. The hold and release are the price of 1.1; the release is awaited so that a save never
returns with the source's restart policies still off. Destroy: every sandbox at once (base + two forks acknowledged
in 1.1 s; one sandbox 0.9 s, of which 0.56 s is the platform's answer). The ledger path (a project rlocal created)
destroys at once and polls every 0.5 s instead of 2 s.

### S4 ship, S8 local Docker

`fetchEnvironment`: 10 requests → 2 (the environment; then one document with the project's name, every service's
variables and the proxied services' TCP proxies), with the old one-per-service path kept for an API that refuses
the combined document. Measured on raildev: 1.5 s + 0.64 s.

## 4. Automatic templates

After a bring-up is verified ready, `sandbox up` leaves a detached `rlocal sandbox save <name>` behind (it never
delays READY; its outcome is in `.railway/local/auto-template.log`). The name is
`auto-<project>-<16 hex of sha256(buildInputs)>`; `buildInputs` (`src/sandbox.ts`) is the slice, the volumes, each
service's image or build recipe from the Railway file, and per build context its Dockerfiles and dependency files
(lockfiles, manifests, tool-version files). Not ordinary source.

`sandbox up` with no sandbox yet lists the environment's templates beside resolving the volumes and starts from the
one with this name (`chooseStart`), syncs the working tree as it is and applies the difference. Another name is
ignored; the save that follows replaces the project's older automatic templates (`supersededTemplates`). Opt out:
`--no-auto-template` or `RLOCAL_AUTO_TEMPLATE=off`. The output says which path was taken, and
`/work/.rlocal-origin.json` carries it for the feed (`start: cold | automatic-template | template`).

The hard rule: a sandbox started from an automatic template mounts fresh forks of the environment's volumes, by the
same request a start from nothing sends (`templateStartRequest`; the test compares the two requests field by
field). A template that carries data is never started from unless `--template-data` says so (`chooseStart`, tested).
A template the person named (`--from-template`) brings the data it was saved with, as before.

On for every raildev sandbox, with or without forked data (Backboard 21a42da777: `includeVolumes: false`).

Measured, the same checkout's first bring-up of web + api on a fork of production's db, twice:

| | From nothing (before: bench; after: this area's run) | From the automatic template |
|---|---|---|
| command to addresses answering | 181.8 s before; 168.8 s after | **37.0 s, 37.6 s** |
| create + boot | 9.4 s | 7.8 s, 8.3 s |
| template's record read (saved by another checkout) | | 3.1 s (one exec) |
| the one exec opens; Docker answers | 3.6 s | 6.0–6.6 s |
| `rlocal up` inside | 152 s (pulls 17 s, builds 107 s, start 21 s) | 17.3 s, 18.4 s (nothing pulled or built; db started on the fresh fork; pre-deploy 7.7 s on the environment's current data) |

Both template starts were from a template another checkout's run had saved an hour earlier (`auto-launchpad-
c3aa12a3e89338f7`, from sandbox 8b771f0a): same build inputs, same name, from any checkout. The output said
"volume db forked from the environment as it is now … nothing of the data is the template's", the create request
was marked `from: automatic-template` with one volume, and `/work/.rlocal-origin.json` read
`start: automatic-template, data: environment`.

Not measured: the save job itself on a sandbox with volumes from this checkout (both runs found the template
already there), and the replacement of an older automatic template live (unit tested only).

## 5. What a fork needs from `up` (for the loop owner)

A fork's `rlocal up` runs with `RLOCAL_COPY_OF=<source sandbox id>` in its environment. In a copy:

- the images, the plugins and the build state are the source's (the disk is a copy);
- the data is a copy of data the source's pre-deploy already ran on, with the same image: the pre-deploy has nothing
  to do unless the tree changed;
- every container exists and is stopped (1.1); the ones whose configuration is unchanged only need starting;
- web and api are replaced because their environment names the fork's own public addresses. That is correct, not waste.

## 6. Needed from other owners

Landed: Backboard's data-less capture (21a42da777); the CLI's `--no-auto-template` / `--template-data`, copy-start
via `RLOCAL_COPY_OF`, the origin in the feed (fdb59a7).

Open:

1. Backboard: forks of one source that are asked for together should share one checkpoint (answered after 9 s … 41 s
   for n=12 today). Not done client-side (checkpoint, then n creates from it) because that loses `sourceSandboxId`.
2. Loop: a start from a template on the template's own data could skip the pre-deploy as copy-start does in a fork
   (7.4 s of S7); the changes document still costs 2.5 s after `sandbox up` has printed its last line.
3. Loader, compose: section 1.2's residual, if it is wanted at all (directive 7e).

## 7. For the scoreboard

Marks gone: `sync:tool`, `sync:project`, `environment:handed-over`, `template:origin-written`, `docker:ready`.
New: `environment:read {bytes, withheld}`, `remote:staged {ms, bytes, toolSent, toolFull, projectSent, projectFull,
snapshot: sent|held|none}`, `boot:state {guard, running, stopped}`, `copy:held`, `copy:released`,
`preview:answered`, `auto-template:scheduled`, `save:refused`, `save:end`. `vm:reachable` now fires when the first
line of the bring-up's exec arrives; `remote:exec-start` carries `attempt` and `bytes`.

## 8. Residuals in this area, by seconds

| What | Seconds | Why it is still there |
|---|---|---|
| Hold before a fork or a save | 3.3–4.0 | One exec; needed while containers carry restart policies (1.1). Gone with the daemon of `docs/design/workspace.md` |
| Release after a save | 3.0 | Awaited on purpose. Could be left to a detached process if returning before the source is back to normal is acceptable |
| Reading a template's record when another checkout saved it | 3.1 | One exec. Needs the first exec to answer before the tar is sent (a stream held open, which is the workspace design's connection) |
| Frame probes after `up` | 1.0 | One HTTPS round trip per address to raildev's edge; started as each service turns healthy |
| The volumes read before the create request | 0.6–0.8 | The request needs the volume instance ids as they are now |
| First exec into a machine that has just reached RUNNING | 2.6–3.4 | Transport. 0.3 s once a stream is held (Backboard's measurement) |

Everything else between the command and `rlocal up`, and between `rlocal up` and the last line, is the platform's
or another owner's, as the tables say.

## 9. For the workspace design (`docs/design/workspace.md`): what this area has measured

- 5.2, "Docker leaves a `restart: no` container stopped after a boot from a checkpoint": true on the sandbox image,
  five boots out of five (three forks, two template starts), each reported by the copy's first exec as
  `guard=off running=0 stopped=0`. The containers had been created with `on-failure` and set to `no` by
  `docker update` before the capture.
- Seal-like times today (hold = policies off + flush, no container stopped): 3.3–4.0 s through one exec, of which
  2.3 s is the exec. Capture: fork create 5.7–7.7 s; checkpoint with one volume 7.0 s. Ready in a fork (first exec
  answering to services healthy): 20–21 s, of which 3 s is dockerd starting.
- Steps 3, 5, 6, 7 of the build order are not started in this area.

## 10. The held connection (workspace design, build step 3): through to a sandbox

Everything in this section marked "measured" was run by this area's agent on raildev on 2026-12-05 with
`test/harness/workspace.ts` (one small sandbox, 1 vCPU / 2 GB, in the fixture environment, a functional slot; one
run, so each number is one run's median or a single value, not a scoreboard row). "Read" means read in the code named.

### Why the stream did not open, and what opens it

Measured: `ssh.railway-develop.com:2226` presents a certificate signed by raildev's local CA. Node verifies against
its bundled roots and answers `UNABLE_TO_VERIFY_LEAF_SIGNATURE`; the SDK reports that as "tcp-proxy exec WebSocket
connection failed; no command was sent". With raildev's CA trusted the same handshake is `authorized: true`. The
Backboard owner's bench passed because it runs under `raildev run_cmd`, and the probe because it starts Node with
`--use-system-ca`. The token kind was not the cause.

Fix: `trustSystemCertificates()` in `src/raildev.ts`, called by `streamOptions()`: the system trust store's roots
are added to Node's defaults in process (`tls.setDefaultCACertificates`, Node 22.19 or later; 93 ms measured, once
per process). Verification stays on. An older Node needs `--use-system-ca` or `NODE_EXTRA_CA_CERTS`.

`ws` is not needed and was not installed. Read in `node_modules/railway/dist/index.js` (`src/core/node-websocket.ts`,
`ExecSocketPool`): when no `webSocketImpl` is passed, the SDK uses a socket of its own built on `node:https`, which
honours Node's default roots. Passing Node's global `WebSocket` is what recursed; nothing is passed now.

### What is built (`src/connection.ts`)

| Function | What it is |
|---|---|
| `Connection` | one stream, requests with ids, pipelined; a dropped stream is replaced when there is something to send and the unanswered requests go again under the same ids (five unit tests, `test/connection.test.ts`) |
| `sandboxStream(target)` | the stream for a raildev sandbox: `Sandbox.connect`, then an EPHEMERAL exec with stdin open running the relay (`relayCommand`) |
| `connectionTo(target)` | the one `Connection` per sandbox per process; `disconnect(target)` closes and forgets it |
| `channelTo(target)` | the same, in the shape the workspace tools take (`request(route, body, { timeoutMs }) -> reply`, throws when the daemon is not there or refuses; a 423 from the lock is returned as its reply) |
| `startDurable(target, command)` | starts a command as a durable session and detaches: how the daemon is started (`daemonCommand` in `src/sandbox.ts`) |
| `execOnce(target, command)` | one ephemeral exec, output returned |
| `uploadFile`, `downloadFile` | the Files API; an upload appears under its name only when whole |

`target` is `{ sandboxId, environmentId, projectDir }`; `targetOf(box, slug)` in `src/sandbox.ts` makes one.

**For the MCP owner (`setWorkspaceChannels`)**: `channelTo(targetOf(box, slug))` is a `Channel`. The tools owner has
already wired `connectionTo` (reported by the coordinator; pinned in `test/architecture.test.ts`); `channelTo` is the
same connection with the refusals turned into errors.

In the bring-up (`bringUp` in `src/sandbox.ts`, workspace path only): the inner `rlocal up` runs with
`RLOCAL_WORKSPACE=1 RLOCAL_DAEMON=external`; when the one exec says the project's dependencies are in place (a
marked line, `deps`), this side starts `cd /work/<slug> && RLOCAL_WORKSPACE=1 exec /opt/rlocal/bin/rlocal up --serve
--durable` as a durable session, and `up` inside waits for it before it says ready.

### Measured (run 1, sandbox 2dbff96d, 17 of 18 checks; the one failure was the harness reading a path that does not exist in the fixture app, fixed)

| What | Result |
|---|---|
| The daemon as a durable session | the platform's session list showed `sdk-4ea4f0e0…` running after the bring-up's own exec had ended; `rlocal up` inside said Ready having waited for it. First run of `up --serve --durable` in a sandbox |
| `/edit` then `/read` over one stream | generation 2 from the edit; the read returned the edit's content at generation 2 |
| Stream open to first reply | 4130 ms: `Sandbox.connect` (a GraphQL read), a token, the socket, the relay's start (a Node process) and one round trip. Paid once per sandbox per process |
| One request, one at a time (`/read`, n=30) | median 328 ms, p90 376, min 320 (the Backboard owner's 316 ms for a bare echo; the difference is the daemon and the relay) |
| 50 requests sent together | 1287 ms in all: 25.7 ms each |
| The socket destroyed under the stream (no close frame) | next request opened a second stream; the SAME request id sent again got the kept reply (same generation); a new id for the same write was refused as stale, so the first really ran once; daemon pid the same before and after; 1545 ms from the resend to its reply |
| Five requests in flight when the socket is destroyed | five of five answered on the next stream |
| Idle timeout 1 minute, nothing attached, no heartbeat | RUNNING after 202 s (three idle timeouts and more), held by the daemon's session alone |
| `rlocal down` inside (the daemon leaves), then nothing | DESTROYED 116 s later (bound: 2.5 idle timeouts = 150 s) |
| First bring-up, cold, small, no template, another sandbox building beside it | 277 s (not a timing run) |

Floor: one request is one round trip, 320 ms on this raildev (the gateway's distance, `docs/speed/backboard.md`).
What is ours in the 4.1 s open: `Sandbox.connect`'s read (about 0.5 s, could be skipped if the SDK took a known id
without reading) and the relay being a Node process (its start; the Backboard owner's shell relay answered in the
same 316 ms). Not cut yet.

### Requests coming UP the stream: `Connection.serve(handler)` (for the daemon's `/up` and the tools from inside)

Built in `src/connection.ts`, unit tested (`test/connection.test.ts`, "a request the daemon sends up the
stream…"); not run against a daemon, because the daemon's end does not exist yet. The line format this side speaks,
for the daemon's owner to build `POST /up` to (and to correct here if it must differ):

| Direction | Line (one JSON object, newline-terminated, on the relay's stdout or stdin) |
|---|---|
| daemon -> client (relay stdout) | `{ "up": "<id>", "route": "<what is asked>", "body": { … } }` |
| client -> daemon (relay stdin) | `{ "up": "<id>", "status": <http-like number>, "reply": … }` |

- A line with `up` is a request from the sandbox; a line with `id` (and no `up`) is a reply to a request this side
  sent. The two never share a field, so the relay can tell them apart on both pipes: on its stdin, a line with `up`
  is an ANSWER to hand back to whoever is waiting in the daemon, anything else is a request for the daemon.
- The id is the daemon's choice. The client keeps its answers by id (the last 1,024). If the stream drops before
  the answer arrives, the daemon sends the same line again on the next relay and gets the kept answer; the handler
  does not run twice.
- With no handler set (no attached client that serves): `status: 501`, `reply.error` "no client on your machine is
  serving requests from this sandbox", at once, and not kept. A handler that throws: `status: 500` with its message.
- `route` and `body` are the tools owner's to define; the connection passes them through. The handler is
  `(route, body) => Promise<reply | { status, reply }>`, set with `connectionTo(target).serve(handler)`.
- What the relay needs that it does not have (the daemon owner's `src/apply-client.ts`): to write the daemon's
  upward requests to its stdout, and to route stdin lines carrying `up` back to the daemon instead of treating
  them as requests. With no relay attached the daemon knows no client is there (design 6.3's "no client attached").

### Limits found

- Read in the SDK: a fresh durable exec is always named `sdk-<uuid>`; the public surface has no way to choose the
  name. So the daemon's session is not called `rlocal-alive`. Nothing depends on the name: whether a daemon is
  there is asked of the relay.
- "No work in hand, after the linger" is the daemon's to decide and is not built there (its life today is "the
  project's containers exist"), so the lifetime rows above show the platform's half: a running durable session
  holds, an ended one does not.

## 11. The workspace is a repository in the sandbox: seed, export, identity, forks, resume (the client's half of build steps 6, 7, 9)

Built behind `RLOCAL_WORKSPACE=1` (the daemon's switch); nothing of the old path is removed. "Measured" is this
area's agent's own run on raildev on 2026-12-05 (`test/harness/workspace.ts`, a small sandbox, a functional slot, one
run unless said); "unit" is `npm test`.

### Seed (`src/seed.ts`; design 3.1)

At create, beside the platform making the machine: `makeSeed` builds a git bundle of the checkout (the history of
HEAD; then, if the tree is dirty, the uncommitted work as ONE commit made with an index of its own and
`git commit-tree`, labelled `rlocal: uncommitted at seed`). Untracked files that by name hold secrets are left out
and named (`secretFile` of `src/sync.ts`; a `.pem`/`.key` only when it holds a private key). The bundle goes up
through the Files API (`uploadFile`: written beside its name, then renamed) while the bring-up's one exec starts;
the exec's seed stage waits for it, compares its SHA-256, runs `git bundle verify`, fetches the user's commit into
`refs/remotes/host/<their branch>` and the work commit into the sandbox's seed mark, checks out a branch named for
the sandbox, and only then writes the mark (`refs/rlocal/seeded/<sandbox id>`). The project is not synced any more
on this path; rlocal itself still is (it is not the workspace).

- Refused before anything is created, with what to do: not a repository; no commit; a shallow clone; a project that
  is a subdirectory of its repository (not supported yet on this path: see "not built").
- There is no re-seed: a sandbox with its mark answers `seed held`; a copy (a fork, a disk booted from a capture)
  inherits the mark under its own id (`inheritSeedScript`) and is never seeded; a disk that carries only another
  sandbox's mark and was not brought up as a copy is refused, nothing overwritten.
- On a template's disk the same fetch and a forced checkout make the tree the seed's (that is at create);
  `.railway/local` and installed dependencies survive and are kept out of every snapshot by the repository's own
  `info/exclude`.
- The user's repository gets one ref, `refs/rlocal/<id8>/seed` (what the sandbox started from; the base of an
  export's thin bundle). HEAD, index, status, hooks and configuration are untouched (unit).
- `.railway/local.env` (rlocal's own input; gitignored and secret-named, so not in the bundle) is handed over beside
  the seed on each `sandbox up`, as the old path did.
- The sandbox's own record, `/work/.rlocal/seed.json`: its id, name, branch, workspace directory, idle timeout, the
  seeded commits, what was left out, and the export target (this host and path).

Measured (run 2, sandbox 2ee5360f, the fixture app's copy made dirty: one modified file, one untracked file, one
untracked `.env.harness`): 2 commits, 71 KB bundle; in the sandbox `host/main` and `HEAD^` are the checkout's HEAD,
HEAD is the labelled commit, branch `launchpad-b107` = the sandbox's platform name, no remote, tree clean, the
untracked file present, `.env.harness` absent and named in the output; the daemon's `where.branch` is
`launchpad-b107`. The time the seed adds was not isolated in this run (it rides the bring-up's exec; the bring-up
was 265 s cold on a small machine, almost all of it builds).

Unit (`test/seed.test.ts`, 8): the clone at a known commit; the dirty tree as one labelled commit with the user's
HEAD, index, status and a failing pre-commit hook untouched; W5; W1 (no re-seed; a copy; an unfinished copy); a
wrong checksum and a truncated bundle that passes `bundle verify`; a template's disk; the four refusals; resume from
refs.

### Export (`src/export.ts`; design 3.2)

`exportOnce(far, repo)`: `/snapshot` on the held stream; one exec in the workspace that lists every branch and
snapshot, says which branches were rewritten, and writes a thin bundle of the changed refs whose commits the target
lacks (against what the target holds) with its SHA-256; the bundle read through the Files API and checked; then in
the target: one `update-ref --stdin` transaction (vanished and rewritten branches moved under `old/<n>/`, dead
snapshots dropped), one `git fetch --atomic` with explicit refspecs (branches never forced, snapshots replaced),
and refs whose commit is already there pointed at it. Refs as in the design: `refs/remotes/rlocal-<id8>/<branch>`,
`refs/rlocal/<id8>/wip|old/<n>|seed`. No remote, no `.git/config` change, no hook, no FETCH_HEAD, no gc started.
One exporter per target: `rlocal-export.lock` in its git directory names the process; a dead holder is replaced.
`exportForDestroy`: `/close`, export, export again; verified only if the second moved nothing at the same
generation. `destroyBox` (`src/sandbox.ts`) sends `discard: true` only then; otherwise the destroy goes without it
and the platform captures the disk (`captureOnTeardown` is set at create and on every fork).
`attachExporter` is the loop for an attached client (export, then again on each new generation, the latest
winning); it is not started by anything yet (see "for other owners").

Measured (run 2): the first export (a snapshot and the seed-relative branch, 883 bytes) 5265 ms; after a commit
made in the sandbox, 854 bytes in 4200 ms, `refs/remotes/rlocal-2ee5360f/launchpad-b107` = the sandbox's commit,
listed by `git branch -r`, `git diff HEAD...<ref>` shows the change, no remote; the checkout's HEAD, status and
`.git/config` byte-identical; with nothing new 0 bytes in 2010 ms. The design's budget is 5 s off the reply path.
Where the time goes (not broken down by marks yet; from the pieces' own measured costs): one round trip for
`/snapshot` (0.3 to 0.4 s), a new socket and token for the exec (about 1 s), a new socket and token for the file
read (about 1.4 s for a first operation, `docs/speed/backboard.md`), and git here. Ours to cut: the bundle written
by the daemon on the held stream (one round trip instead of an exec; needs a `/bundle` route, the daemon owner's)
and one Files socket kept for the client's life.

Unit (`test/export.test.ts`, 10): W3 in six tests (the branch a user can fetch and merge, with the user's tree and
configuration untouched and the refs surviving `gc --prune=now` and `fetch --all --prune`; branches named `wip`,
`wip/main`, `old`, `foo.1`, `rlocal/x`; the four delete/rename cases; a rewritten branch, twice at one generation;
a client killed after each step, the target sound and the next export complete, 40 rounds by default and 100 with
`RLOCAL_W3_ROUNDS=100`, which passed three times today at 135 to 195 s; a bundle that arrives short; two clients
on one target), W5 for a file created in the sandbox, F13 (discard only after a verified, quiet export; a native
write after the final snapshot, an unreachable sandbox and a failed export are all "not verified"), and the loop.

### Identity and lifetime (design 3.3, 4.6)

- The platform's id is the identity and `Sandbox.name` the name: given at create (`sandboxName`: the project's slug
  and four hex characters; a fork is `<base name>-<label>`), and it is also the workspace's branch (`workBranch`).
  `captureOnTeardown` is sent with every create and fork.
- The checkout's record (`sandbox.raildev.json`) is still written, as a pointer with the old path's fields. It is
  not removed (that is the last build step). What no longer depends on it: `attachByName(environment, name)` finds
  the sandbox by one platform query and reads where its workspace is from the sandbox's own `seed.json`; export
  takes its state from the target's refs; resume takes it from the platform and the refs.
- Lifetime: the daemon is the command of a durable session started by the client (`startDurable`); measured twice
  (runs 1 and 2): RUNNING after 202 s with a 1 minute idle timeout and nothing attached; DESTROYED 116 s after the
  daemon left, both times; after the reap the checkpoint `teardown.<id>` existed (run 2). This is design W17 (a)
  and the platform's half of (c) and (f). The linger and "work in hand" are decided in the daemon and are not built
  there; the idle timeout is in `seed.json` for it. The client's own heartbeat for "a request sent that has not
  arrived" is not built.

### Forks and keep-one (design 5.1, 5.2, 6.6): live in run 7

`sandboxFork` on this path: `/seal` on the base (in place of the old hold), ONE fork of the base, `/unseal` as soon
as that create is answered, the other forks asked for together from the first fork once it is RUNNING and before
anything starts in it, then in each fork one exec (the old path's checks, the inherited seed mark, the snapshot
handed again), the daemon started as a durable session, `/ready { kind: "fork", branch: <the fork's name> }`, and
`rlocal up` only after the daemon says open. Each fork is named `<base name>-<label>` and is on a branch of that
name. `sandbox destroy --keep <fork>` destroys the others through `destroyBox` (export verified, then `discard`)
and records the kept fork as home.

Measured (run 7, base 7c31df71 `launchpad-ec9a`, forks 953bb03c and b20868b6, small, 29 of 30 checks, two other
agents' runs on raildev beside it; tree: HEAD eb8262c with the daemon's 33f297b and the daemon owner's uncommitted
`src/cli.ts`, `compose.ts`, `docker.ts`, `workspace-server.ts`). `sandbox fork --labels one,two`, seconds from the
command's start, read from its timing marks:

| step | at |
|---|---|
| `/seal` answered (ok) | 79.4 |
| fork one asked of the base / answered / RUNNING | 79.6 / 87.4 / 91.6 |
| fork two asked of fork one / answered / RUNNING | 91.6 / 96.5 / 100.9 |
| daemons started as durable sessions (one, two) | 111.0, 114.7 |
| `/unseal` answered (the request took 50.3 s; the base was sealed 137.5 s in all) | 137.7 |
| `/ready` answered (one 129.8 s, two 148.0 s after it was asked) | 240.7, 262.7 |
| each fork's `rlocal up` ended | 280.6, 290.5 |
| the command exited by itself | 291.2 |

Read back from the platform and the forks: lineage one <- base, two <- one; the base open again; each fork on
branch `launchpad-ec9a-one` / `-two` (its sandbox name) at the base's commit 0eb4c42b, holding the file written
before the seal, lock open, the guard table present, 6 containers running; an edit made in one fork is in neither
the base nor the other fork; each fork's export complete, on its own branch's refs. Keep-one
(`sandbox destroy --keep one`): 8.8 s; fork two destroyed with `discard` after its export was verified, no
`teardown.<id>` capture taken, its branch still in the checkout, the record's home the kept fork. The three
largest shares are the daemon's: `/seal` 79 s, `/unseal` 50 s, `/ready` 130 to 148 s per fork; not traced here.

The one failed check was this side's: the first exec in each fork saw `guard=off running=1` and stopped that
container. The seal stops every container but rlocal's own router (`src/cli.ts`, `stopServices`), so a copy taken
under a seal boots with the router; the count did not say which container it was. Since f299fc6 the copy's first
exec counts workload apart from the router and leaves the router running (unit tested).

Run 9 (base 87d18f47, forks 26d2653a and bf778c70, 30 of 30, `test/reports/workspace-forks.json`; tree: HEAD
45601f6 with the daemon owner's uncommitted `src/` files; one other agent's run beside it) saw it: the first exec
in each fork read `guard=off running=0 stopped=0 router=1`. Its `sandbox fork`, same steps: `/seal` 72.5 s; fork
one asked 72.7, RUNNING 85.1; fork two asked 85.1, RUNNING 94.3; `/unseal` answered 105.3 (base sealed 105.1 s);
`/ready` answered 145.6 and 149.3 (40.2 s and 48.0 s after it was asked, against 130 and 148 s in run 7, where the
router had been stopped in each fork and two more runs shared the machine; which of the two made the difference
was not separated); exit at 166.7 s. Keep-one 7.2 s. Bring-up before it 286.7 s.

Before the daemon's fix (runs 3 and 4): `/seal` answered `ok: false`, "launchpad-api-2 would not stop", after 44.4 s
and 54.0 s; no fork was asked for and the base stayed open, which is what this side does on a refused seal.

Measured in run 3 (the leg before it): attach by name from an empty bare repository: the platform query, the
sandbox's own `seed.json`, an `/edit`, and an export of 73,924 bytes (a whole bundle) in 4618 ms; that repository's
configuration byte-identical.

Found by run 4, in the daemon's uncommitted snapshot change, not in this area: with `.railway/local` ignored, the
added pathspec `:(exclude,literal).railway/local` makes `git add` exit 1 and no snapshot ref is written, so an
export is "complete" without the work in progress. Reported to the coordinator with a three-line reproduction. Fixed by the
daemon owner in 33f297b; run 7's exports held the work in progress.

### The stories' fork shape: four forks, a command in each, keep one (run 10)

Run 10 (base 0c3bc571 `launchpad-a07d`, small, two other agents' sandboxes live; 13 of 13 checks that ran; the
harness crashed on its own bad git call before keep-one's verification). `sandbox fork --labels a,b,c,d`: 95.9 s,
four of four ready (the old model, section 3: 69.8 s). Seconds from the command's start:

| step | at |
|---|---|
| `/seal` answered (8.7 s; 72 s in run 9, before the daemon's cut) | 9.0 |
| fork a asked of the base / answered / RUNNING | 9.0 / 15.4 / 19.9 |
| forks b, c, d asked of a, together / answered / RUNNING | 19.9 / 25.6 to 25.7 / 29.9 to 30.8 |
| `/unseal` answered (the request took 22.9 s; base sealed 38.1 s) | 38.3 |
| daemons started (durable sessions) | 40.4 to 45.9 |
| `/ready` answered (34.6 to 35.9 s each) | 75.1 to 81.8 |
| each fork's `rlocal up` ended | 88.0 to 94.5 |
| exit | 95.7 |

A different command in each fork through `rlocal sandbox run --box <l> --once sweep-<l>`, side by side: 13.0 s
for commands of 2, 4, 6 and 8 s (5 to 6 s of each call is the command line's own start, token and stream open);
three exits 0 and one 3 (on purpose), each result with its fork's own commit. `destroy --keep b`: 11.3 s, the
other three exported side by side (6.6 to 6.8 s each) before being destroyed.

Where the 26 s over 69.8 s is, on the last fork's path: seal 9.0 s against the hold's 2.8 s (+6.2); one copy of
the base before the other three are asked for (+11.2); RUNNING to daemon started 15.1 s against 8.1 s to staged
(+7.0, of which 2.2 s the durable start and about 4 s a second exec per fork: the whole of rlocal's tree was sent
again because the harness's second checkout had synced the base in between, so the first checkout's record was
old); `/ready` 35.9 s against `rlocal up`'s 41 to 45 s (-7); and `rlocal up` AGAIN after `/ready` (+12.7): the
ready procedure started the services from what the copied disk remembered (its source's public addresses) and
the bring-up then started them with the fork's own. Since 56a1c76 the client asks `/ready { start: false }` and
since af69dd6 the daemon honours it: the bring-up's `rlocal up` is the one start. Since 56a1c76 a sync compares
the digest of the tree the sandbox holds (every file's mode and content) with the one being sent before anything
else, so a sandbox that already holds the tree is never sent it again; a third tree is still replaced whole, and
the bring-up says why.

`once` (design 4.5), same run: a 12 s command asked with `once`, the gateway's sockets cut while it ran: a second
stream, the same request id, the command's own result, one line in its count file; asked again: `recorded`, not
started. Through the command line: `rlocal sandbox run --once <name>` killed by PID mid-command; the same line
again 3.7 s, "was already started", exit 124 while it runs; by name with no command: its output and exit 0; one
line in the count file. Resume's first case, same run: a second checkout with no record, `RLOCAL_RESUME=<name>`,
the sandbox running: 55.4 s, the record points at the same sandbox, none was created, the workspace untouched.

### The sweep again with `/ready { start: false }` and the sync by digest (run 11)

Tree: 8b9ac2e with the daemon's af69dd6. Four forks ready in 98.8 s (run 10: 95.9 s; the old model: 69.8 s, section
3). Not faster: what `/ready` no longer starts, the fork's own `rlocal up` starts.

| step (seconds after the request) | run 10 | run 11 |
|---|---|---|
| `/seal` replied | 8.7 | 13.3 |
| fork a RUNNING | 19.9 | 24.0 |
| forks b, c, d RUNNING | 29.9 to 30.8 | 34.0 to 34.9 |
| rlocal's tree staged in a fork | whole tree resent | 10.8 to 12.3 s, 11 files (the tree moved by one commit after the base was brought up) |
| daemon session started, per fork | 2.2 s | 2.1 to 2.2 s |
| `/ready` answered 200, per fork | 34.6 to 35.9 s | 3.3 to 4.6 s (`start: false`) |
| `/unseal` replied; base sealed in all | 22.9 s; 38.1 s | 51.2 s; 70.7 s |
| each fork's `rlocal up` ended | 88.0 to 94.5 | 87.3 to 98.0 |

From `/ready`'s reply to the end of `rlocal up` is 36 to 46 s in each fork: the one start of the services (the cold
base's start step was 47.2 s on the same size). It was not broken down further. Four commands side by side through
`sandbox run --box`: 14.6 s wall, each with its own exit code. Keep-one: 15.9 s, the other three destroyed with
discard after each one's commit was found in the checkout on its own branch, no capture taken, home the kept fork.
The run's check of each fork's public address asked the wrong port (a recorded domain is `host@port`; the router
listens for the service on that port) and failed for that reason; its report is not committed.

Also seen in this run: one start of the daemon per fork and no second one from the two "session ended" replies that
arrived 2 s after it (the gate below).

### One fork, from inside (run 12): where a fork's 80 s goes

One fork of a small base, 79.6 s, tree 3199a23. Client marks, seconds after the request: `/seal` replied 13.5
(rlocal's tree brought to the base beside it: 3 files, 72 KB, 2.9 s); fork answered 20.0, RUNNING 24.3; exec
reached the machine 27.4; its Docker answered 33.1; staged 35.7 (0 files of rlocal sent; the 64 KB environment
snapshot is, it lives in memory in the base); session started 37.7; `/ready { start: false }` 200 at 41.3; the
fork's `rlocal up` ended 78.8.

The fork's `rlocal up` by its own marks (36.7 s):

| part | seconds | what it waited on |
|---|---|---|
| load, guard, images checked, nothing to build, router | 1.0 | |
| wave "data": db, cache, media | 14.1 | `compose up` returned after 9.6 s; the last probe 4.5 s later |
| wave "services": api, 2 replicas | 19.2 | `compose up` returned after 10.4 s; both replicas healthy 8.8 s later |
| state, daemon answers, feed, prune | 2.4 | |

Nothing is pulled or built and the pre-deploy is held, not run again. The time is Docker creating and starting
containers on one vCPU just after boot, and health, in two waves one after the other; a cold start does the same
container work, which is why a fork's start is no cheaper than a cold one's. Not sending rlocal's files to a fork
saved nothing measurable: the staging step was 11.4 s here with none sent and 10.8 to 12.3 s in run 11 with eleven.

Also in run 12: a named save under the seal took 81 s (13.6 s on the hold, section 3): the seal 47.6 s, sealed
75.4 s in all, the platform's checkpoint 6.2 s (before the daemon's unseal answered at once, 9950aa0). Resume by
the sandbox's name passed over that save and rebuilt from the exported refs (case 3, its first live run: exit 0 in
395.3 s), because raildev lists a save with no source sandbox; fixed on this side in afa19eb. A fork's own api
name answered 200 over HTTPS from outside.

### Four forks asked of the sealed base at once, and the session started early (run 13)

Tree 04823ae. Four forks ready in 106.1 s (run 11: 98.8 s), with 2 other sandboxes running and Stacker busier than
usual (the base's cold bring-up took 509 s). Asked together at 13.1 s, the four copies of the sealed base were
answered at 48.6 to 50.5 s: 35 to 37 s, where run 11's chain had one copy of the base after 6.1 s and three copies
of that fork 5 s after they were asked. The base was sealed 51.0 s. So the design's rule (5.1: one copy of the
base, the others from it) is also the fast one; `RLOCAL_FORKS_TOGETHER=1` stays a switch for measuring.
(Since review round 18 the default is the other way, for correctness: see "Three rules of review round 18".)

The session started while the copy's Docker came up: from the exec reaching a fork to `/ready`'s 200, 10.5 to
11.4 s (13.9 s in run 12); the daemon started before Docker answered four times without a retry. `/ready` itself
1.5 to 1.9 s. Each fork's `rlocal up` ended 29.6 to 35.3 s after `/ready`. Each fork's own api name answered 200
over HTTPS from outside, each different from the base's. Commands side by side 13.4 s; keep-one 11.6 s, verified.

Sending rlocal's tree to the base beside the seal (3199a23) was removed (6d6d27f): it saved nothing, and a daemon
whose source changes replaces itself, the replacement coming up open, so the copies were taken of a base that
was no longer sealed (`/unseal` answered "the workspace is open, not sealed"; each fork still booted with no
workload container running).

Run 13's "asked together is slower" is confounded: the base whose four copies took 35 s was at that moment
restarting its daemon (the tool sync above). The old model asked four copies of one base at once and had them
answered 4.5 to 5.7 s after its hold (section 3), and Backboard shares one checkpoint among concurrent forks of one
source (`packages/backboard/src/controllers/sandboxes/checkpoint.ts`, read, not measured). Open until a quiet
sealed base is forked both ways (decision `sweep-chain-2`).

### The old model's 69.8 s and this one, like for like (four forks, small; last fork's path, seconds)

| step | old model (section 3) | workspace path (runs 11 to 13) | difference |
|---|---|---|---|
| prepare the base | hold 2.8: restart policies held, containers left running | seal 13.1 to 13.3: requests drained, snapshot, containers stopped and removed, sync | +10.4 |
| copies, to four RUNNING | 10.6 after the hold, all four of the base at once | 21.3 after the seal, one of the base then three of it | +10.7 |
| exec reaches the copy, Docker answers, staged | 8.1 | about 13 (3 to reach, 6 to 10 for Docker with four booting) | +5 |
| daemon session | none | 2.2, beside the Docker wait since e698ea5 | 0 |
| `/ready`: the copy settles what it carried | none | 1.5 to 1.9 | +1.7 |
| `rlocal up` in the fork | 41 to 45 | 30 to 35 | about -10 |
| release the base | 2.9 beside the boot | unseal 1.2 beside the boot since 9950aa0 | 0 |

Work the old model did not do: the seal and the settle (+12). The chain is a choice (+10.7). The Docker wait is
not new work.

### Proposal for Backboard, not built: start dockerd at boot in a sandbox made from a checkpoint

Read in the monorepo: the docker extension is socket-activated, "Lazy: an idle dockerd costs tens of MB and most VMs
never use it" (`packages/orchestrator/domain/build/extension/docker.go:101-102`), and its command says "dockerd
starts on the first client" (`docker.go:41-44`). So in a copy nothing starts dockerd until rlocal's first exec asks,
about 3 s after the VM is RUNNING, and the copy then waits 3.0 to 3.5 s (one fork, section 3), 5.7 s (run 12) or 9
to 10 s (four booting at once, run 13) for it. Change: when a sandbox is created from a checkpoint (fork, template,
capture) whose source had the docker extension in use, mark the extension eager so vm-init launches dockerd at boot.
Expected: dockerd's start overlaps the 3 s it takes an exec to reach the machine, so up to about 3 s per copy; not
measured. What could go wrong: a copy that never uses Docker pays the memory the comment names; dockerd starting
before the copied disk's async fork has caught up could be slower, not faster; and containers with a restart policy
on a copied disk would start at boot before rlocal's guard (the old path held policies for this; the workspace path
copies a sealed disk with none, so only the old path is exposed). On this side b1059c6 asks for dockerd the moment
the exec lands, which takes what can be had without Backboard.

### Template bring-up from another sandbox's automatic template (run 14)

A fresh checkout's `sandbox up` started from `auto-launchpad-b9b9c48436c97882`, saved from the run's base while it
had snapshots: exit 0 in 216.6 s against 426.5 s for that base from nothing. The seed went over a repository of 3
refs on the template's disk and was not replaced by a new one; the new sandbox has its own branch, the checkout's
commit as HEAD^, only its own three refs, and `git fsck` exit 0. (The run then lost its base to the idle timeout
while that bring-up ran; the harness now keeps the base in work.)

### A save under the seal, a resume from it by name, and the returning user (run 16, 14/14)

Run 15 crashed before its first check: "fetch failed" on opening the stream, 04:11:05Z to 04:11:08Z. The connection
now rides out about 15 s of refused opens and says so after 2 s (below). Run 16, on that tree:

| step | seconds |
|---|---|
| `sandbox save <name>` under the seal, whole command | 104.4 |
| of which the daemon's `/seal` (a build of `api` was in flight, caused by the harness's own edit) | 84.7 |
| of which the platform's checkpoint | 15.3 |
| of which `/unseal` (answers at once, `started.pending`) | 0.9 |
| `sandbox up --resume <the sandbox's name>` from that save, whole command | 99.7 |

The resumed sandbox: `git fsck --full` exit 0, the uncommitted file there, `seed.json` naming the new sandbox with
its own idle timeout, the lock open. The platform's list does not say what a named save was taken from, so the
resume finds it through this checkout's record (`TemplateRecord.fromName`).

The returning user (design 4.6), one sandbox with a 2 minute idle timeout and a 60 s linger: no session running
75 s after this side let go; one `/run` from outside answered in 5415 ms and the connection asked for one session
start; a session was running 8 s later; the sandbox was still RUNNING 257 s after its session had ended.

### Three fork passes on one base (run 18): FAIL, 12/17, with its causes; no usable times

Tree b1967e4, small sandboxes, three passes on one base (chain a-d, together e-h, chain i-l), 2 to 3 other
sandboxes live, this machine's load 4.7 to 5.9. Report: `test/reports/workspace-sweep-run18.json`. The passes ended
in 644.5 s, 662.7 s and 657.1 s, each at the 600 s bound of one or two forks' wait. Two causes, neither in the copy:

1. **A copied daemon record was believed.** In forks a, f, i and l (1, 1 and 2 of 4) `apply-server.json` still
   named the base's daemon (pid 201, the base's socket) and every daemon started there left; `/ready` never
   answered 200. In the other eight the fresh daemon's pid was 268 to 282. Fixed by the daemon's owner in f96292f
   (a record is believed only if something answers on its socket as the daemon it names); not yet run live.
2. **The services' probes waited minutes on machines short of CPU.** Fork e: staged at 19 s, `db` healthy only at
   268 s, the two api replicas without a line of output 170 s after starting. A base at rest, 1 vCPU, one minute:

   | window (UTC) | used | steal | processes created | notes |
   |---|---|---|---|---|
   | 05:42:13 | 48% | 2.4% | 3330 (55/s) | 966 Docker events; 116 health execs |
   | 05:44:04 | 78% | 5% | 3825 (64/s) | the third pass's forks booting |
   | 05:45:35 | 57% | 24% | 1752 (29/s) | 59% of the CPU used went to processes born and gone in the minute |

   Every container's check runs each 2 s (each 500 ms while starting); a check is about 29 processes (runc, a
   shell, six `command -v`, then `bun -e fetch` in this image) and takes 0.44 to 1.3 s. With dockerd, containerd
   and the shims that serve them, about half of a small sandbox's CPU at rest. With the daemon's owner.

Up to `/ready` the copies were as before (seal 9.6 to 17.1 s, `/ready` 200 at 50 to 62 s after the request, 1.8 to
3.0 s each); every fork answered 200 over HTTPS under its own api name, the four without a daemon too. The base
was sealed, by one daemon, at each copy.

**Steal is recorded from now on.** The load average did not show the change from 2% to 24% (4.06 and 5.49). The
base marks of a fork (`copy:base`: `stealPct`, `cpuWaitPct`), the stall facts and the harness's evidence carry the
percent of a second the host took and the percent of ten seconds tasks waited for a CPU (`STEAL_SHELL`).

**The comparison rule.** Two times are like for like only if the steal over the measured step is within five
points; otherwise the report says "not comparable" and prints no ratio (the harness's `compared`). Every bring-up
marks the host's share of its staging and of its `rlocal up` (`remote:cpu`, from the machine's own counters at no
cost), and the harness reads the base's counters every 10 s through a fork pass. The old model's 69.8 s, run 11's
98.8 s and run 13's 106.1 s were all taken without steal recorded: none of them can be called a time on a quiet
stacker, and the table that sets them side by side above is not like for like in this sense.

Evidence of run 18, not committed (container logs): `scratchpad/evidence/run-18/` of the session that ran it:
`<label>.txt` and `<label>-late.txt` per fork (the record, the pid it names and what that pid is, rlocal's
processes, the lock, `docker ps -a`, the api containers' health logs and last 200 lines, the fork's timing file),
`base-minute*.txt` and `base-state.txt` (the table above), the three passes' timing files and logs. The harness now
keeps the same for every fork under `test/.tmp/workspace/evidence-<pass>-<label>.txt` before anything destroys it.

### A start from an automatic template, and from the nearest one of the slice (runs 19 to 22)

Small sandboxes (1 vCPU, 2 GB), other agents' sandboxes live beside each run, this machine's load 7 to 10. None of
these times is a time on a quiet stacker: the host took about a fifth of the CPU throughout. Two times are set
side by side only where the steal over the step is within five points (the comparison rule above).

| run | tree | slice | from nothing | exact template | same-slice fallback | result |
|---|---|---|---|---|---|---|
| 19 | 571ab4f | api | 418.5 s | 216.2 s (steal 24.2% / 18.5%) | 160.5 s (24.4% / 20%); api built in 28.0 s | 14/14 in 966 s |
| 20 | 36f3302 | api,web | 851.4 s | FAILED in 60.9 s: `db exited 255` (steal 19.1% / 22.8%) | not run | FAIL |
| 21 | fed1d3f | api,web | (the base itself started from run 20's template: 99.2 s, Ready in 1m0s) | not run | not run | FAIL 8/9: the leg's first check, no new template was saved |
| 22 | 01f05ab | api,web | 723.4 s | 112.6 s (22.1% / 21.5%) | 168.3 s (19.8% / 21.4%); web not rebuilt, api built in 36.3 s | 14/14 in 1193 s |

Steal is given as staging / `rlocal up` (`remote:cpu`). What the runs establish:

- **The data.** A start from an automatic template removes every Docker volume the disk carried and makes them
  again (2 stores, made 42 to 45 s after the bring-up was asked for); the database is a fork of the environment as
  it is then. Checked in runs 19 and 22.
- **The fallback** (decision `fallback-default`). A checkout whose api has another dependency manifest finds no
  template of its inputs, starts from the latest of its slice, and the api is built again there from the checkout's
  files (the changed manifest is in the running container); a service whose inputs are the template's is not
  rebuilt. Passed on api (run 19) and on api,web (run 22): on by default, `RLOCAL_NEAREST_TEMPLATE=off` turns it
  off. In run 19 the fallback (160.5 s) was faster than the exact template (216.2 s) at equal steal: the two
  bring-ups differ by more than their builds, and one pair is not a rate.
- **Run 20's failure.** The template's disk carried the database's container as it was when the disk was taken
  (running; `exited 255` on the copy) and it was never started. The daemon's owner made the apply remove such a
  container (f0e27a4, mark `up:untrusted-removed`). In runs 21 and 22 the same start passed and that mark did not
  fire: the failure did not recur and its cause is not established. Run 20's template was also saved without a
  sync of the disk (below); nothing read shows that an empty file caused it.
- **The stall watch** (run 22's base, 11m34s to Ready on 1 vCPU): at 60 s of silence the side exec got no answer
  in 10 s and said "the sandbox itself is not answering"; at 120 s it answered (1377 of 2259 MB available). A
  10 s side exec can miss on a machine this short of CPU; the line is said once and the wait went on, as designed.

Evidence, not committed: `scratchpad/evidence/run-19/` to `run-22/` of the session that ran them (logs, timing
files, run 22's report). Run 20's report was lost with its worktree.

### A save is taken only of a disk whose writes are on it (runs 23 to 26)

The defect: an automatic template was saved with no sync, and a copy started from it held 3637 EMPTY files under
`/opt/rlocal/node_modules`. The platform's capture, as read in the monorepo (not run): one checkpoint, the machine
not paused, the guest's root frozen and thawed at once, the dirty blocks claimed afterwards while the guest
writes. So nothing the platform does makes a save whole; this side does (decisions `save-vouched`,
`copy-always-preparing`, `ready-says-data`).

- **Before the take**: a mark is touched, the named trees are waited on until nothing in them is newer than the
  mark (one `find -newer/-cnewer -print -quit` pass), the disk is synced, and a manifest is written LAST
  (`/work/.rlocal/template-whole`: `save <id> <kind>`, the trees with their file counts, Docker's image ids, the
  stores, up to 200 file hashes, a closing hash of the body).
- **After the take**: the same test against the mark, and Docker's images against the manifest. A save whose disk
  moved is deleted; an automatic one is taken again (4 rounds), a named one is refused and says so.
- **Its name** (8c7712a, unit tested only): every save is taken as `unchecked.<sandbox id8>.<time>` and is
  renamed to the name asked for only after the after-check has passed (`sandboxCheckpointRename`). An unchecked
  save is never listed and never started from; one left by a save that died is deleted at the next save of its
  sandbox, or after an hour.
- **At the start**: the first exec in a copy checks the manifest (`disk:checked`). A copy has booted by then
  (Docker has rewritten its volume directory, a volume is mounted over a store), so nothing there is judged by
  what is newer than the save (be1ea3a, after a start from a named save was refused on exactly that): the stores
  are not read; a file the copy wrote since is its own; the manifest must be closed, and every hashed file the
  copy has not written since must be what was saved. An automatic template that fails is deleted, its sandbox
  destroyed, and the bring-up goes on from nothing; a named save that fails is refused, its sandbox destroyed,
  the save kept. Runs 23 to 26 ran the earlier, stricter start check.
- **What is vouched**: `/opt/rlocal`, the profile files, the handover file, the workspace for a named save, a
  capture and a fork, the image ids; the data stores only under the seal (a save with data and no seal is
  refused). The home's live writers (`/root/.t3`, `/root/.claude`, `/root/.claude.json`, `/root/.cache`) are in
  no stillness test: they are named `checked-at-start`, and the daemon's settle (step 0) checks them (e6dcd73).
- **A fork** gets the same pair inside the seal: the base's manifest before the copies, the after-check before
  the unseal, the check in each fork's first exec; a fork not vouched is destroyed (`fork:not-vouched`).
- **Every copy comes up `preparing`** and is opened by this side's `/ready`, which says what the data is (`same`,
  `copy`, `fresh`).

| run | tree | what | result |
|---|---|---|---|
| 23 | 97e137e | named save beside a writer of 3000 files, start by name | 1 FAIL, the harness's (it read rows while db was stopped); the save waited 48 s for the writer, sync and manifest 2475 ms, save 96.8 s; start by name 76.8 s, Ready in 41.0 s; daemon open and /list 200 at 4327 ms; `copy:ready` restore 1869 ms |
| 24 | 62ec82b | the reviewed rule: a template with no manifest; named save | the manifest-less template was deleted and the bring-up went cold (910.4 s); named save PASS in 162.7 s (seal 132.3 s, of it the daemon's wait for requests and the build 107.0 s and stopping containers 18.2 s; this side's exec before 10.8 s; checkpoint 8.3 s; after-check 7.1 s); start by name 127.2 s |
| 25 | ae15f8e | api; resume from the repository; fork pair; automatic save | resume PASS (301.4 s); fork with the pair 152.3 s; automatic save FAIL: the harness's edits started a build, the image ids moved, the template was deleted and not taken again |
| 26 | 9b62a0e | api; automatic save with writers and a build | PASS 14/14 in 629 s. Base 303.2 s. First copy deleted (images moved), second kept; listed 139 s after the ask. Start from it 85.8 s, Ready in 47.9 s (steal 17.8% / 20.3%); the written tree whole in the copy (1501 files, 0 empty, listing hash equal on both sides); `disk:checked` 1752 ms; `copy:ready` restore 5552 ms |

What a save costs the workload: under the stop seal (a named save with data) every service is down for the seal,
42.9 s in run 23 and 158.8 s in run 24; the automatic save stops nothing.

Not established by these runs: that the copy's lock was `preparing` before `/ready` (inferred in run 26; read
from 9c12af0 on, mark `copy:lock-before`); that the pre-deploy ran again in run 26 (the line matched was the
plan's; from 9c12af0 the leg reads Docker's record). Run 26's pass rests on the retry, which is chance: the
daemon's `/hold` (9cb5b40; this side's half aa1d445) holds builds and applies for the take, and had not run live
when this was written. Unit tested only: the home rule, the capture's crash-image path, `rlocal sandbox save`
ending with its answer when it fails and refusing before the seal (23087ae, f194ed8).

Evidence, not committed: `scratchpad/evidence/run-23/` to `run-26/` of the session that ran them.

### Three fork passes on one base, with the fork pair in (run 27, 17/17)

Tree 828c17c, small forks of one small base (api twice, db, cache, storage, router: run 12's fixture), 3 to 5
other sandboxes live. Seconds from `sandbox fork`'s start to four of four ready; steal is the base's over the pass.

| pass | how | four ready | steal | seal | forks RUNNING by | `/ready` 200 by | `rlocal up` inside each fork | CPU a fork used in its up |
|---|---|---|---|---|---|---|---|---|
| 1 `sweep` | chain | 468.7 s | 3.3% | 26.8 s (18.0 stopping containers) | 76.9 | 210.2 | 195.7 to 264.8 s | 278 to 323 s |
| 2 `together` | all of the sealed base | 335.1 s | 3.6% | 6.5 s | 31.3 | 62.8 | 218.1 to 266.7 s | 220 to 266 s |
| 3 `again` | chain | 89.9 s | 4% | 5.7 s | 41.8 | 60.5 | 23.2 to 31.5 s | 27 to 35 s |

The three are within the steal rule and still NOT comparable (decision `host-pace`, applied backwards): passes 1
and 2 are HOST SLOW. The pace of a kind these forks recorded, the time from their `rlocal up`'s process start to its
first line, was 9,983 to 20,054 ms in pass 1, 2,039 to 3,038 ms in pass 2 and 532 to 776 ms in pass 3: 18 to 37
times and 4 to 6 times the healthy figure. This machine's swap was not recorded in run 27. They say nothing about
chain against together: the same chain took 468.7 s and 89.9 s. In passes 1 and 2 each fork spent four to five minutes of CPU inside its `rlocal up` (the data wave
45 to 227 s, the services wave 33 to 141 s; in pass 3: 11 to 14 s and 11 to 16 s) on one saturated vCPU (CPU
pressure avg10 85 to 95). What used it is not established; it is not the fork's creation, which was done by 77 s
in every pass. None of the three beats the old model's 69.8 s, which was taken with no steal recorded.

The fork pair (the base's manifest under the seal, its after-check, each fork's disk check), by mark: the first
exec 10.0 / 10.4 / 10.2 s (stillness wait 1 s, sync and manifest 5.5 to 6.7 s); the after-check 8.1 / 6.0 / 5.2 s;
each fork's disk check 2.3 to 3.1 s. On the last fork's path that is about 18 s of pass 3's 89.9 s. The base was
sealed 63.6 / 33.3 / 30.0 s (run 10: 38.1 s, without the pair).

A fork's first exec waited for Docker with `docker info` four times a second (31 to 45 s in pass 1); it now asks
the engine's version once a second (af49463, not run live).

Evidence, not committed: `scratchpad/evidence/run-27/` of the session that ran it.

### The hold, the rename and the copy's own check, live (runs 28 and 29)

Run 28 (b541b8a, api): FAIL 8/10. Its base started from run 26's leftover template, so no save was taken; its named
save was refused in 19.3 s before the seal ("nothing was stopped"), the command ending with its answer: the 10 s
wait before the seal was shorter than the harness's writer. That wait is now the save's own two minutes (e00499d).

Run 29 (ccd1dce, api, small): PASS 18/18 in 1350 s. This machine swapped next to nothing over every step (0 to 40
pages in, 0 out). Every bring-up's pace was healthy at its start (23.1 to 26.5 ms) and higher at its end (36.6 to
72.3 ms). By decision `host-pace-2` the start mark judges the host and the end mark is recorded only: the host was
healthy and the run's times stand.

- **The automatic save under the daemon's hold**: the hold was refused three times while the daemon built
  (`generation 8 is being built and applied`), the save put off each time (about 39 s apart), and given on the
  fourth ask. The first copy taken under it was kept: after-check ok, nothing deleted, nothing taken again. Held
  20.6 s: stillness 2 s and sync and manifest 4.2 s, the platform's save 5.1 s, the after-check 5.8 s, the rename
  0.95 s. Ten edits with nothing held: median 379 ms, max 482 ms; ten under the hold: median 337 ms, max 393 ms.
  Listed under its name 151 s after the ask. In those two minutes a person sees nothing: the save is a background
  job of the bring-up, which had already ended, and its lines go to `.railway/local/auto-template.log`. A bring-up
  asked for meanwhile starts from the previous template of these inputs if there is one, else from the nearest of
  the slice (the fallback), else from nothing; the template being saved is not listed until it has its name. The renewal of the hold at the moment the platform was asked was
  answered `held: false` (the ten edits had queued a generation); the hold itself stood until its release.
- **The rename**: both saves were taken as `unchecked.30420c19.<time>` and renamed after their check, in 953 and
  962 ms.
- **The start from the template**: 119.2 s, Ready in 1m23s (steal 11.1% / 16.7%; run 26: 85.8 s at 17.8% / 20.3%).
  The copy's lock was read as `preparing` before `/ready`; `copy:ready` 6009 ms; `disk:checked` 2217 ms; the
  pre-deploy ran again by Docker's record in the copy; the written tree whole (1501 files, 0 empty).
- **The named save, with data**: 121.8 s, exit 0. Before the seal it waited for a writer of 3000 files; the seal
  took 40.5 s (28.0 s for `generation 10 is being built and applied`, which it printed; 7.5 s stopping containers);
  sealed 61.8 s in all. **The start from it**: 69.4 s, Ready in 33.3 s (steal 31.6% / 21.5%; run 24, with web as
  well: 127.2 s); lock read as `preparing`; `copy:ready` 2253 ms; daemon open and /list 200 at 4803 ms; the same
  commit, branch, `git status`, bytes and rows.

### The sweep under the default freeze, with the round 19 checks (run 30: A, A2, B, C2, D; 2026-12-06)

Five runs in one window with no other sandbox live in the environment, each from a clean worktree at the pin named.
"Pace" is each fork's `up:pace` START mark (decision `host-pace-2`: healthy about 22 ms for small, slow over 33).
The seal in every pass is the daemon's default, the freeze, by its own answer, with `RLOCAL_SEAL` set nowhere,
except the one pass that asks for the stop by name. Every pass is one sample.

| run | slice, size | pin | what | result |
|---|---|---|---|---|
| 30-A | api, small | cbb25ae | one fresh base; passes together, chain, together, stop | PASS 50/50, 1384 s |
| 30-A2 | api, small | cbb25ae | a second fresh base; passes chain, together | PASS 28/28, 887 s |
| 30-B | whole fixture, small | cbb25ae | one default pass, then a named save and a start from it | FAIL 22/25, 1133 s |
| 30-C2 | api, small | 0c8a1ef | automatic template ON; the background save waited for; one default pass | PASS 19/19, 693 s |
| 30-D | api, small | 0c8a1ef | automatic template ON; four forks asked at once after ready | FAIL 10/11, 445 s |

**The sample table** (api slice, small; seconds from `sandbox fork`'s start to four of four ready):

| base | order, seal | run, pass | four ready | copies answered after asked | base sealed | pace at each fork's start (ms) |
|---|---|---|---|---|---|---|
| fresh (its first copy) | together, freeze | A, 1 | 130.7 s | 56.1 s | 81.1 s | 23.2, 22.3, 22.3, 21.8 |
| fresh (its first copy) | chain, freeze | A2, 1 | 131.5 s | 29.2 s the one copy of the base; siblings 13.6 to 13.9 s | 60.4 s | 21.6, 26.8, 21.3, 21.6 |
| copied before | chain, freeze | A, 2 | 106.4 s | 11.5 s the one copy of the base; siblings about 12 s | 36.8 s | 24.7, 23.0, 21.4, 21.5 |
| copied before | together, freeze | A, 3 | **91.2 s** | 12.9 to 15.0 s | 41.0 s | 22.6, 22.0, 21.9, 21.6 |
| copied before | together, stop (asked by name) | A, 4 | 94.9 s | not read apart | 44.6 s | 21.3, 21.6, 22.1, 22.2 |
| copied before | together, freeze | A2, 2 | (94.9 s, HOST SLOW: not quoted) | 15.3 to 15.7 s | 41.3 s | 22.0, 21.6, 84.1, 21.6 |
| copied by its own background save | together, freeze | C2 | 95.9 s | 14.1 to 15.0 s | 42.7 s | 21.8, 21.3, 21.9, 21.6 |

The first model's four forks were ready in 69.8 s (section 3). The best clean pass here is 91.2 s: **not beaten**.
Cold bring-ups of the api slice: 241.1 s (A), 268.8 s (A2), 273.6 s (D); C2's (287.6 s) was host slow at its start
mark (34.8 ms) and is not quoted. In A, pass 4, the stop's own step took 7,674 ms against the freeze's 1,092 to
1,309 ms, all six containers were new processes after it, and Postgres said it "was shut down".

**The first copy of a base costs more than later ones.** The first copies asked of a fresh base were answered
after 56.1 s (four at once, A) and 29.2 s (one, A2); every later copy of the same base, in either order, after 11.5
to 15.7 s. In B (whole fixture) the four first copies were answered after 37.2 to 37.8 s. What is known is the
client's side only: when the copy was asked and when the platform answered. What is not known: where the platform
spends it. `~/.raildev/logs/backboard.log` holds no sandbox or checkpoint events and there is no stacker log on
this machine. Two bases per order, so "chain pays less for the first copy than together" (29.2 s against 56.1 s) is
one sample against one.

**The number a person meets, with the automatic template on (C2).** After `sandbox up` returns on a cold base, the
background save begins within a second, asks the platform for the disk 26 s later, and is answered 50.5 s after
that (one request); it is checked and renamed 89 s after the up returned and its command ends at 110 s. That save
is the base's first copy. Four forks asked after it were answered in 14.1 to 15.0 s and were ready in 95.9 s,
where the harness, which runs with the automatic template off, met 56.1 s copies and 130.7 s on a fresh base. A
save on a base that had itself started from an automatic template took 32.1 s by its own line (the stopped first
try of this leg, one sample).

**A fork asked while that background save is in flight is refused (D): a product failure, open.** The four
copies, asked 53 s after the save had asked for its disk and 4.3 s before the platform answered it, were answered
in 14.3 to 15.0 s, so they did not pay the first copy again. Then all four were destroyed as not vouched: "the
base was written to while its disk was copied (it holds no manifest of a save)", `sandbox fork` exit 1, 0 of 4
ready. By the marks: the fork wrote its manifest into the one file a save and a fork share
(`/work/.rlocal/template-whole`) at 15:08:43Z; the save's after-check answered ok at 15:08:55Z and removed it, as
an after-check does; the fork's after-check at 15:09:04Z found none. Two faults: the later asker's manifest is
taken away by the earlier one's check, and the save's check passed against a manifest written 53 s after the save
asked for its disk, which cannot vouch for that disk (the template was deleted). The daemon sealed the base for
the fork while it held it for the save. Not reproduced a second time. Since then (decision
`one-manifest-per-take`): each take writes its own manifest, a save's named by the name it is saved under
(`template-whole.save.<hash of the name>`), a fork's by a token of its command (`template-whole.fork.<token>`), a
teardown capture's by the sandbox it is of (`template-whole.capture.<id>`, daemon 912979b; a capture made before
is read from the one old file); an after-check reads and removes its own only; a copy removes every other take's
and keeps its own under its own name; a fork refused for a missing manifest says that and not "was written
to". Unit tested with the shells run on two files in run 30-D's order. An automatic template saved before this
holds no manifest of its own: the first start that picks it is told so ("cannot be vouched for: its disk holds no
manifest of its own save (it was saved by an rlocal from before each save had its own manifest, or the manifest is
gone)"), deletes it, starts cold and saves a new one. The save's hold is not a seal (decision
`holds-and-seals-apart`): its guarantee is its own after-check against its own manifest. A take that seals (a
fork, a named save) holds the seal by its own token; a fork's copies are vouched only after its `/unseal` has
answered, and a named save takes its name only then: a holder told `lapsed` is never vouched (the copies are
destroyed, the save is deleted under its unchecked name and an earlier save of the name stands). No `forSec` is
sent and nothing renews: the daemon's 15 minutes against seals of 42 to 81 s for forks and 45.7 s for the
whole-fixture named save today.

**The round 19 checks, per pass** (A, A2, C2: all pass in every pass). Which seal by the daemon's answer; the
base's after-check and no fork refused; in every fork the marker row, key and object written just before the seal,
the dump's checksum and insert count and the cache's and bucket's sums equal to the base's, Postgres recovered and
accepting connections, `rlocal check` n of n; `git fsck --full` and `git status` in the base and each fork; the
base's containers the same processes after the unseal (start times and pids); 200 at the base's address 1 s after
the command; no sandbox left behind that nobody received. From 0c8a1ef the check is asked first in each fork with
its time since the fork's up returned (C2: 12 of 12 in all four, asked 17.5 to 25.9 s after), a failed one is
asked once more after 30 s with both kept, and a job container is counted apart from "the same processes".

**Run B, the whole fixture (its times are of the whole fixture and are not set beside the table above).** Cold
bring-up 530.7 s. One default pass: four forks ready in 150.7 s, pace 21.8, 21.9, 22.4, 21.8 ms; base sealed 77.5
s; after-check ok in 16,911 ms. Three checks failed, recorded as fails and not re-scored:
- `rlocal check` in fork a said 4 of 23 failed, each a timeout at one of the fork's own routes; forks b, c, d 23 of
  23; fork a's data was equal to the base's like the others (dump 3b8b2fd027b3c892, 955,004 inserts). The check was
  asked 19 s after fork a's up returned, beside a dump and a `git fsck` my script ran in all four forks at once.
  Not shown to be the product, not shown not to be. The fork was destroyed by keep-one before it could be asked again.
- The base's cron job container (`launchpad-trending-1`), never started before the seal, had started at
  14:30:41.167Z, 180 ms before the unseal answered by this machine's clock; the ten long-running containers kept
  their start times and pids. The check counted the job as a changed process. Whether the schedule fires at the
  thaw, and whether it can fire while sealed, is the daemon owner's to say.
- The named leg compared the start with the wrong sandbox: a harness fault. After keep-one the checkout's home
  was fork b, `sandbox save` saved the home as it says, and the leg had written its uncommitted work into the base.
  So B does not show a named save carrying uncommitted work. It does show `nameChecked` live for the first time
  (saved as `unchecked.a7064aa7.…`, after-check ok, renamed in 4,385 ms, replaced false), the save in 58 s (sealed
  45.7 s, the seal itself 8.7 s), and a start from it in 104.1 s, "Ready in 51.6s", pace 26.4 ms. Fixed in f480fa1.

**D again, twice, after the fix (api, small).** D2 (pin c3c3a51): PASS 18/18. The four forks asked 45 s after the
background save had asked for its disk were all handed over, in 167.6 s, the copies answered after 90.2 to 90.6 s;
pace 21.7, 21.8, 25.6, 22.1 ms. The save itself failed on the platform: `sandboxCheckpointCreate` came back not ok
after 94.3 s and the save exited 1, leaving nothing. The platform's reason is raildev's, not rlocal's: the one
`checkpoint_failed` line in `~/.raildev/logs/backboard.log` says the packstore's PUT to the golden bucket was
refused 403 (access denied to a reader account). That line carries no time; that it is this checkpoint is inferred
from its being the only one and near the log's end. D3 (pin 0402612, which is d60c96d's product): PASS 18/18. The
save was answered in 57.6 s, passed its own check and was named; the fork wrote its manifest 10.5 s before that
answer and passed its own check 30 s after; four forks ready in 117.3 s, copies answered after 19.2 to 20.8 s. A
save kept and four forks handed over in one run, on Linux: the case the fix is for, one sample. Its time is not
clean: this machine swapped in 4,731 pages over the step (pace 22.7, 22.3, 22.4, 23.2 ms). Three tries, three
outcomes for the copies' time (14 to 15 s, 90 s, 19 to 21 s): what a fork asked beside the save pays is not settled.

**`named` alone, after its fix (api, small, pin c3c3a51): PASS 13/13.** The start from the named save carried the
same commit, branch, `git status`, bytes in the changed and the new file, and rows. Backboard's row for the save
names the sandbox it was taken of: `sourceSandboxId` the saved sandbox's id, `sourceSandboxName` its name (the
uncommitted patch to `packages/backboard/src/controllers/sandboxes/checkpoint.ts`, shown live). The save: 130.4 s
by the command (66 s of it the precheck waiting out the harness's own writer); seal 20.4 s; the platform answered
in 11.6 s; sealed 54.3 s; the rename 3,986 ms, after the seal was lifted. The start: 76.6 s, "Ready in 26.0s",
pace 26.8 ms.

Evidence, not committed: `scratchpad/evidence/run-30-{A,A2,B,C2,D,D2,D3,N,C-stopped}/` of the session that ran it.

### Whose seconds: four forks ready, split into ours, the platform's and the workload's (run 30's marks)

Asked by the owner: why four forks are slower than the first model, measuring our parts apart from the hardware and
the platform. No new run: this is read from the marks runs 30 kept (`scratchpad/evidence/run-30-*/<pass>-timing.jsonl`
for the fork command, this machine's clock; `evidence-<pass>-<label>.txt` for each fork's own `rlocal up`, its own
clock, only differences used). The four forks run side by side, so the run's time is the path of the fork whose
bring-up ended last; every second from the command's start to its exit is in exactly one step of that path
(`forkSplit`, test/harness/sweep-facts.ts, unit-tested). **ours**: the client's and the daemon's steps. **platform**:
a copy asked to answered, CREATING to RUNNING, the first exec reaching the guest, the wait for Docker's engine in
the booted copy. **workload**: the waves of `rlocal up` in the fork (containers made and started, Postgres
recovering, health probes). Every figure below is measured in the run named, except where "inferred" is written.

| run, pass | what | total | ours | platform | workload | the fork that ended last |
|---|---|---|---|---|---|---|
| A, pass 1 | together, freeze, fresh base | 130.6 s | 27.2 s | 81.5 s | 21.8 s | b |
| A, pass 2 | chain, freeze | 106.3 s | 26.1 s | 57 s | 23.2 s | h |
| A, pass 3 | together, freeze (the headline's 91.2 s) | 91.1 s | 31.3 s | 38.6 s | 21.2 s | k |
| A, pass 4 | together, stop | 94.7 s | 35.5 s | 35 s | 24.2 s | o |
| A2, pass 1 | chain, freeze, fresh base | 131.3 s | 31.9 s | 79.2 s | 20.3 s | g |
| A2, pass 2 | together, freeze (host slow by one start mark) | 94.7 s | 26.1 s | 43.8 s | 24.7 s | l |
| C2 | together, freeze, after the background save | 95.7 s | 29.4 s | 38.4 s | 27.9 s | l |
| D3 | together, freeze, beside the background save (this machine swapping) | 117.2 s | 43.4 s | 43.6 s | 30.1 s | i |

Ours is 26 to 32 s in every pass of A, A2 and C2 (35.5 s under the stop; 43.4 s in D3, on a machine that was
swapping); the platform's part is what moves: 38 to 44 s on a base copied before, 79 to 82 s on a fresh one. In
every pass the last step before the exit is the last fork's `rlocal up` ending; the step that ends the run is that
fork's containers coming up.

**A, pass 1: together, freeze, fresh base.**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 1.3 | 1.3 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 1.3 | 6.9 | 5.7 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 6.9 | 15.5 | 8.5 |
| the platform copies the disk: copy asked to answered | platform | 15.5 | 71.6 | 56.1 |
| the platform starts the copy: CREATING to RUNNING | platform | 71.6 | 78.9 | 7.3 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 78.9 | 80.0 | 1.1 |
| the first exec reaches the copy's guest | platform | 80.0 | 86.4 | 6.4 |
| the fork's own disk check against its take's manifest | ours | 86.4 | 89.5 | 3.1 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 89.5 | 101.2 | 11.7 |
| /state and /ready: the copy's daemon settles what it carried | ours | 101.2 | 104.8 | 3.6 |
| `rlocal up` in the fork, before its containers | ours | 104.8 | 107.3 | 2.5 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 107.3 | 129.1 | 21.8 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 129.1 | 130.0 | 0.9 |
| the command gathers the forks' results and exits | ours | 130.0 | 130.6 | 0.6 |

**A, pass 2: chain, freeze.**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 1.5 | 1.5 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 1.5 | 6.5 | 5.0 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 6.5 | 15.7 | 9.2 |
| in the chain only: the first fork is copied and runs before this one is asked for | platform | 15.7 | 36.1 | 20.3 |
| the platform copies the disk: copy asked to answered | platform | 36.1 | 48.2 | 12.1 |
| the platform starts the copy: CREATING to RUNNING | platform | 48.2 | 54.2 | 6.0 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 54.2 | 54.8 | 0.6 |
| the first exec reaches the copy's guest | platform | 54.8 | 61.6 | 6.7 |
| the fork's own disk check against its take's manifest | ours | 61.6 | 65.3 | 3.7 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 65.3 | 77.1 | 11.7 |
| /state and /ready: the copy's daemon settles what it carried | ours | 77.1 | 79.7 | 2.6 |
| `rlocal up` in the fork, before its containers | ours | 79.7 | 81.7 | 2.0 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 81.7 | 104.8 | 23.2 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 104.8 | 105.6 | 0.8 |
| the command gathers the forks' results and exits | ours | 105.6 | 106.3 | 0.7 |

**A, pass 3: together, freeze (the headline's 91.2 s).**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 1.9 | 1.9 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 1.9 | 7.5 | 5.6 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 7.5 | 17.7 | 10.2 |
| the platform copies the disk: copy asked to answered | platform | 17.7 | 30.6 | 13.0 |
| the platform starts the copy: CREATING to RUNNING | platform | 30.6 | 37.8 | 7.2 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 37.8 | 40.3 | 2.5 |
| the first exec reaches the copy's guest | platform | 40.3 | 46.7 | 6.3 |
| the fork's own disk check against its take's manifest | ours | 46.7 | 50.3 | 3.6 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 50.3 | 62.4 | 12.1 |
| /state and /ready: the copy's daemon settles what it carried | ours | 62.4 | 65.8 | 3.4 |
| `rlocal up` in the fork, before its containers | ours | 65.8 | 69.0 | 3.2 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 69.0 | 90.2 | 21.2 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 90.2 | 90.5 | 0.3 |
| the command gathers the forks' results and exits | ours | 90.5 | 91.1 | 0.6 |

**A, pass 4: together, stop.**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 1.7 | 1.7 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 1.7 | 12.8 | 11.2 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 12.8 | 22.2 | 9.4 |
| the platform copies the disk: copy asked to answered | platform | 22.2 | 36.5 | 14.4 |
| the platform starts the copy: CREATING to RUNNING | platform | 36.5 | 42.9 | 6.3 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 42.9 | 44.4 | 1.5 |
| the first exec reaches the copy's guest | platform | 44.4 | 49.7 | 5.4 |
| the fork's own disk check against its take's manifest | ours | 49.7 | 53.9 | 4.2 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 53.9 | 62.8 | 8.9 |
| /state and /ready: the copy's daemon settles what it carried | ours | 62.8 | 67.3 | 4.5 |
| `rlocal up` in the fork, before its containers | ours | 67.3 | 69.5 | 2.2 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 69.5 | 93.7 | 24.2 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 93.7 | 94.0 | 0.3 |
| the command gathers the forks' results and exits | ours | 94.0 | 94.7 | 0.7 |

**A2, pass 1: chain, freeze, fresh base.**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 1.7 | 1.7 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 1.7 | 9.4 | 7.7 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 9.4 | 20.5 | 11.1 |
| in the chain only: the first fork is copied and runs before this one is asked for | platform | 20.5 | 59.6 | 39.1 |
| the platform copies the disk: copy asked to answered | platform | 59.6 | 73.4 | 13.8 |
| the platform starts the copy: CREATING to RUNNING | platform | 73.4 | 82.2 | 8.9 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 82.2 | 82.2 | 0.0 |
| the first exec reaches the copy's guest | platform | 82.2 | 88.0 | 5.8 |
| the fork's own disk check against its take's manifest | ours | 88.0 | 92.2 | 4.2 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 92.2 | 103.9 | 11.7 |
| /state and /ready: the copy's daemon settles what it carried | ours | 103.9 | 107.4 | 3.5 |
| `rlocal up` in the fork, before its containers | ours | 107.4 | 110.2 | 2.8 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 110.2 | 130.5 | 20.3 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 130.5 | 130.7 | 0.2 |
| the command gathers the forks' results and exits | ours | 130.7 | 131.3 | 0.6 |

**A2, pass 2: together, freeze (host slow by one start mark).**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 2.2 | 2.2 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 2.2 | 6.9 | 4.7 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 6.9 | 16.2 | 9.3 |
| the platform copies the disk: copy asked to answered | platform | 16.2 | 31.7 | 15.4 |
| the platform starts the copy: CREATING to RUNNING | platform | 31.7 | 41.5 | 9.8 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 41.5 | 41.5 | 0.0 |
| the first exec reaches the copy's guest | platform | 41.5 | 47.1 | 5.6 |
| the fork's own disk check against its take's manifest | ours | 47.1 | 49.8 | 2.7 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 49.8 | 62.8 | 13.0 |
| /state and /ready: the copy's daemon settles what it carried | ours | 62.8 | 65.8 | 3.0 |
| `rlocal up` in the fork, before its containers | ours | 65.8 | 68.9 | 3.0 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 68.9 | 93.6 | 24.7 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 93.6 | 94.1 | 0.5 |
| the command gathers the forks' results and exits | ours | 94.1 | 94.7 | 0.6 |

**C2: together, freeze, after the background save.**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 2.6 | 2.6 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 2.6 | 7.7 | 5.2 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 7.7 | 19.1 | 11.3 |
| the platform copies the disk: copy asked to answered | platform | 19.1 | 33.6 | 14.6 |
| the platform starts the copy: CREATING to RUNNING | platform | 33.6 | 40.7 | 7.1 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 40.7 | 42.1 | 1.4 |
| the first exec reaches the copy's guest | platform | 42.1 | 49.6 | 7.5 |
| the fork's own disk check against its take's manifest | ours | 49.6 | 52.4 | 2.8 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 52.4 | 61.7 | 9.3 |
| /state and /ready: the copy's daemon settles what it carried | ours | 61.7 | 66.7 | 5.0 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 66.7 | 94.6 | 27.9 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 94.6 | 95.1 | 0.5 |
| the command gathers the forks' results and exits | ours | 95.1 | 95.7 | 0.6 |

**D3: together, freeze, beside the background save (this machine swapping).**

| step | owner | start | end | seconds |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 0.0 | 2.3 | 2.3 |
| the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped) | ours | 2.3 | 9.9 | 7.6 |
| the base's manifest: the wait for a still disk, two syncs, the manifest (one exec) | ours | 9.9 | 19.5 | 9.7 |
| the platform copies the disk: copy asked to answered | platform | 19.5 | 40.2 | 20.6 |
| the platform starts the copy: CREATING to RUNNING | platform | 40.2 | 48.4 | 8.2 |
| waits for the base's after-check, which vouches for the copies (one exec on the base, after the last copy is answered) | ours | 48.4 | 62.0 | 13.5 |
| the first exec reaches the copy's guest | platform | 62.0 | 69.1 | 7.2 |
| the fork's own disk check against its take's manifest | ours | 69.1 | 72.1 | 3.0 |
| Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait) | platform | 72.1 | 79.7 | 7.6 |
| /state and /ready: the copy's daemon settles what it carried | ours | 79.7 | 86.0 | 6.3 |
| the fork's containers come up: made, started, Postgres recovers, health probes pass | workload | 86.0 | 116.1 | 30.1 |
| `rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed) | ours | 116.1 | 116.6 | 0.5 |
| the command gathers the forks' results and exits | ours | 116.6 | 117.2 | 0.6 |
**Against the first model's 69.8 s (section 3).** Its marks were not kept: what there is are the figures written
then (hold 2.8 s; the four creates answered 7.3 to 8.5 s after the request; four RUNNING by 13.4 s; staged by
21.5 s; `rlocal up` in the forks 41 to 45 s; 69.8 s in all). So its split by owner is inferred from those, its `up`
cannot be split into ours and workload at all, and it was one run with no steal or pace recorded. Step by step
against A, pass 3 (91.1 s by the marks; the command's own figure is 91.2 s):

| stretch | first model (written then) | A, pass 3 (measured) | difference | whose |
|---|---|---|---|---|
| the base made ready for copying | hold 2.8 | connect 1.9, seal 5.6, manifest 10.2 = 17.7 | +14.9 | ours |
| copy asked to answered | 7.3 to 8.5 | 13.0 | +4.5 | platform |
| answered to RUNNING | about 2.1 (RUNNING by 13.4) | 7.2 | +5.1 | platform |
| the wait for the base's after-check | none | 2.5 | +2.5 | ours |
| exec reaches the copy, the disk check, Docker answers | 8.1 (staged by 21.5), no disk check | 6.3 + 3.6 + 12.1 = 22.0 | +13.9 | ours 3.6 (the disk check); platform 10.3 |
| `/state` and `/ready` | none | 3.4 | +3.4 | ours |
| `rlocal up` in the fork to the command's exit | 48.3 (41 to 45 in the up) | 25.3 (the up 24.7: ours 3.5, workload 21.2) | -23.0 | not attributable: the first model's up was not split |
| total | 69.8 | 91.1 | +21.3 | |

So of the 21 s: **ours added 24.4 s** that the first model did not do, all of it the work that makes a fork a
vouched copy (the connect and the seal in place of a hold +4.7 s, the manifest 10.2 s, the after-check wait 2.5 s,
the fork's disk check 3.6 s, the settle 3.4 s); **the platform's stretches were 19.9 s longer** in this sample than
in that one (inferred on the first model's side; different days, loads and platform builds: not a like-for-like
platform measurement); and **the fork's own `up` is 23 s shorter** than it was. What cannot be attributed: how much
of the first model's 41 to 45 s `up` was containers, and whether its platform figures would hold today.

**Waits of ours on the critical path that are a fixed sleep or a poll** (A, pass 3; intervals read from the code):
- the manifest's wait for a still disk: a mark is touched, **1 s is slept**, then the trees are looked at; one look
  at least, so 1 s is always paid (measured: waited 1 s; the syncs and the manifest 4.4 s; the exec took 10.2 s).
- every exec on the base and on a fork is a new `sandbox exec` process of the platform's CLI: the manifest's exec
  took 10.2 s for 5.4 s of work and the after-check's 5.2 s (its own work not marked apart). About 4.7 s of the
  manifest step is that transport (inferred: exec time less the work the shell reported). Not a sleep of ours, but
  a choice of ours: both could go over the connection already held to the base's daemon.
- CREATING to RUNNING is watched by reading the sandbox, each read taking 0.7 to 1.2 s, with **250 ms slept**
  between reads (7 reads in 7.2 s). At most one read plus 250 ms is ours.
- Docker's engine in the booted copy: the socket is looked for **every 250 ms**, then `docker version` is asked
  **once a second**. At most 1 s of the 12.1 s is the interval; the rest is the engine starting.
- the wait for the base's after-check is not a poll: it starts when the last copy is answered and is one exec.
- `/state` then `/ready`: no sleep on the path measured (first attempt answered).
- in `rlocal up`, the health probes' interval is the loop owner's and was not read for this.

From 0402612's successor on, the harness prints this split after every fork pass ("ours / platform / workload"),
keeps the table as `split-<pass>.md` beside the logs and the four figures in the report's timings.

### Three rules of review round 18 (unit tested, and the shells run in a Debian container; none run live yet)

- **A manifest vouches for one take** (decision `capture-one-take`). The source's after-check removes the manifest
  and its mark from the live disk once it has its answer, passed or not. A resume from a teardown capture passes
  only when the manifest is closed and its first line is `save <sandbox> capture` for the sandbox the platform says
  the capture is of (the line the teardown step already writes; a save's or fork's manifest left on the disk,
  another sandbox's, or a capture the platform names no sandbox for, is a crash image). With a good manifest, each
  vouched tree is then asked for any file newer than the manifest's mark: one found is a crash image for that tree
  (`disk crash-tree <tree> <file>`): rlocal's own tree is sent and installed again, the workspace goes through
  `git fsck` and is rebuilt from the export if it fails, a home file is only said. The pass line says what was
  checked (the manifest is this capture's, nothing newer in the trees, the hashed files) and what was not (a write
  that left no newer file, the data stores). Not known until a live leg: whether a copy's own boot writes into a
  vouched tree before the check, which would cost a reinstall on every resume.
- **Forks are copies of the base, together** (decision `fork-copies-together`). The default is now every fork a
  copy of the one sealed base, with one after-check on the base after the last answer. This is the order run 13
  measured as the slower one (four copies of the base answered after 35 to 37 s and the base sealed 51.0 s, where
  the chain had its one copy of the base after 6.1 s); run 27's pass in this order ran on a slow host and carries
  no comparison. The default was changed for correctness, not speed; the headline sweep measures both again. The chain is behind `RLOCAL_FORKS_CHAIN=1`
  (`RLOCAL_FORKS_TOGETHER` is no longer read); there the first fork is asked for its vouched trees against the
  mark it inherited, after the last sibling is answered and before its own bring-up (`fork:first-after`), and a
  sibling is handed over only on that answer. The first fork's stores are not asked: it has booted. The harness's
  passes are now `sweep` (default), `chain` (the switch) and `again` (default), each with a check of the lineage
  by the checkout's record.
- **A named save never leaves neither** (decision `named-save-never-neither`). The earlier save under the name is
  renamed to `replaced.<time>.<name>`, the new one is renamed to the name, and only then is the earlier one
  deleted. If the new one cannot be renamed the earlier one is renamed back; if that fails too it stays under the
  aside name, which can be started from, and the error says so. Costs one more platform call than before when
  there was an earlier save (a rename measured 953 and 962 ms in run 29).

### Rules added on this side since run 10 (unit tested; live where said)

- **A start from an automatic template empties the data stores its disk carries** (`templateDataShell`; unit
  tested for shape, live check in the harness's template leg, not yet run): a cache or the bucket store whose
  platform volume was not forked would otherwise serve what the template was saved with.
- **One automatic template per slice** (`auto-<project>-<slice>-<inputs>`, `supersededTemplates`): a new one
  replaces the others of its slice; three slices and fourteen days at most. With no exact name, the latest of
  the same slice (`chooseStart`): on by default since run 22, `RLOCAL_NEAREST_TEMPLATE=off` is the way out.
- **A silent `rlocal up` is asked about beside the stream** (`STALL_SHELL`, `stallFacts`): memory, swap, load,
  steal, the kernel's out-of-memory kills, container states, each minute of silence; a sandbox that answers
  neither the stream nor that ask for five minutes ends the wait, naming the likely cause. Unit tested.
- **The machine's size is kept in the sandbox** (`/work/.rlocal/size.json`, `SIZE_FILE`) for a warning before a
  build it may not carry.
- **No second session beside a daemon that is starting** (`untilOpen` reads `daemon.starting.json`). Unit tested.

- **A bound is on no progress, never on total time** (`stepWatch`, unit tested, not yet forced live): reaching the
  sandbox, 45 s plus 1 s per 50 KB sent; staging, 180 s with no new line; `rlocal up`, never ended, its silence
  said each minute. A step that ends this way is tried three times, then fails naming the step, the seconds and the
  sandbox, which is left as it is.
- **A seal left behind is lifted** (`sealLeft`, unit tested): a bring-up of an existing sandbox that finds the lock
  sealed with no fork of its own in flight asks `/unseal`; `rlocal up` itself refuses a sealed lock (d0c9cb2).
- **Refused opens are ridden out** (`src/connection.ts`, unit tested with a Backboard that refuses for 10 s): seven
  tries on a backoff up to 4 s, told once after 2 s; a request resent after the reconnect keeps its id.
- **An exec that never reached a shell is asked again** when the caller says the command is safe to repeat
  (`execIn(…, { again })`, unit tested).
- **The daemon's upward `/session` line starts the session** through the same gate (`SESSION_ROUTE`, unit tested
  with an injected start; the daemon owner's gate 6c passed with it, e78f922).
- **`continues`**: a resume writes the sandbox it continues into `seed.json`; a fork and a template start do not. A
  fact for people and tools; it decides nothing (unit tested).
- **Seal step times** from the daemon's reply go into the timing marks (`seal:steps`), and with timing on the base's
  lock, daemon pid and load are read around each copy (`copy:base`).

- **Design 4.6, a call that finds the session ended starts it** (`src/connection.ts`): a reply line that carries
  `session: false`, or a `/state` whose `alive.session.running` is false, starts `rlocal up --serve --durable` in
  the sandbox while the reply goes on to the caller (W15's one round trip holds). Live once, by hand, on run 11's
  base: no running session, one `/run`, a running session 6 s later.
- **One start per sandbox in a process** (`startSession`): the bring-up's start and the one above share a gate; a
  start in flight is joined and none follows within 45 s unless the caller saw the daemon unreachable itself. Two
  processes are not kept apart here; that rests on the daemon replacing a dead record (6704855).
- **The wait for a copy's daemon is bounded** (`untilOpen`): 600 s by the clock; silent for 20 s, the session is
  started again (three times at most); the failure says what the record names, the process and whether it runs, the
  socket and whether it exists.
- **Seed over a template's disk** (`src/seed.ts`): refs that the disk carries are removed before the fetch (a ref
  to a missing object makes git refuse any fetch), and a repository that still cannot take the seed is made anew
  (`seed anew`). The cause of the missing object on the one broken template was inferred, not observed.
- **A named save is taken under `/seal`** on this path (`underSeal`); automatic templates stay on the hold.
- **rlocal's tree is synced by digest** (`stageSync`): a sandbox that already holds this tree gets nothing, one
  that holds the last tree sent gets the difference, anything else the whole tree with a line saying so.
- **The linger follows the sandbox it is in**: `seed.json`'s idle timeout is rewritten at resume and at fork.
- `attachById`, `runIn` / `rlocal sandbox run [--once] -- <command>`, `sandboxExport` as a library call that leaves
  the held connections open.

### Where a first attach's time goes, and the stream as a carrier by size (measured during run 9)

One process, against the unsealed base 87d18f47 while its forks were being readied, from this machine
(`carrier.ts`, a throwaway script; one pass, 5 samples per size):

| step of a first attach (`attachById` then the first request) | ms |
|---|---|
| SDK import and `Sandbox.connect` (which reads the sandbox) | 636 |
| first Files API read (`seed.json`) | 2359 |
| the same read again | 634 |
| stream open, relay start, first `/read` reply | 2441 |
| `/read` on the held stream after that (median of 8, 131-byte reply) | 328 |

So about 5.4 s of a first attach is three things: the first Files API read (1.7 s more than any later one: its
connection setup), the stream's open with the relay's start (about 2.1 s over a held request), and the SDK's
connect. A token mint in a process that holds none was 10.8 s more. `attachByName` adds the platform query
(1.5 s as the tools owner measured it); `attachById` does not make it.

The exec stream as a carrier, one line each way through a `node` at the far end (not the relay, not the daemon):

| line | INTO the sandbox (stdin), then a 10-byte ack | OUT of it, after a 10-byte ask |
|---|---|---|
| 100 B | 315 ms | 315 ms |
| 1 KB | 317 | 317 |
| 4 KB | 319 | 315 |
| 8 KB | 326 | 317 |
| 16 KB | 496 | 502 |
| 25.6 KB | 578 | 513 |
| 51 KB | 686 | 618 |
| 102 KB | 1300 (576 to 1882) | 532 |

Read from it: every hop costs about 315 ms whatever its size (the held `/read` is that floor plus 13 ms); a
25 KB line costs about 200 to 260 ms more than a small one in either direction; only from about 100 KB is the
inbound direction clearly the slower. So a 25 KB reply going down the stream's stdin accounts for about 0.26 s,
not 1 to 2.6 s. A request relayed up from inside is at least three hops on this carrier when its handler reads
from the sandbox (the ask up, the handler's own request and reply, the reply down): about 0.95 s of floor plus
about 0.45 s for two 25 KB lines, against one hop at the door. The 315 ms is geography, traced by the Backboard owner
(`docs/speed/backboard.md`, fact 1: 159 ms client to gateway and back, about 157 ms gateway to VM; raildev's
gateway VM is in Amsterdam behind a Tailscale relay), not a timer. `write()` on the SDK's stdin resolves at 0 ms: it does not wait for the bytes
to leave. What would cut it, none built: (a) the handler answering from what this side already holds, or the
tool reading the sandbox's own daemon directly when the bytes are in the sandbox (no hop at all for a read of the
workspace); (b) nothing on this side for the floor: it is the distance to raildev's gateway. A read of home asked from inside
already makes no hop (the tools owner's); a read of a fork asked from inside still needs them.

### Resume by name (design 5.3): from a capture, live in run 8

`sandbox up` with no sandbox recorded and a name to resume (`SandboxFlags.resume`; until `src/cli.ts` passes a flag,
`RLOCAL_RESUME=<name or id>`): `chooseResume` (unit tested) picks, in order: (1) a live sandbox of that name: this
checkout's record becomes a pointer to it and the bring-up finds its seed held; (2) gone, with a teardown capture
or a save of a sandbox of that name (`listCaptures`: `sourceSandboxName`, `sourceSandboxId`, `teardownPrepare`): a
new sandbox of the same name from that disk, on fresh forks of the environment's volumes unless it was saved with
data, brought up as a copy with `/ready { kind: "restore", freshData }`; two destroyed sandboxes that shared the
name are listed with their ids and nothing is guessed; (3) only refs in this repository: a new sandbox seeded from
the exported branch's commit, the snapshot put back as uncommitted changes with
`git restore --source=<wip> --worktree -- .` (unit tested: modified, deleted and new files). The output says which
case applied and, in cases 2 and 3, that the data is a fresh fork.

Measured (run 8, small, 29 of 29 checks, `test/reports/workspace-resume.json`; tree: HEAD f299fc6 with the daemon
owner's uncommitted `src/` files), case 2. The sandbox `launchpad-c1b0` (3f54f495) held a commit made in it and a
file written after its last export; its daemon left, the platform's idle timer destroyed it 116 s later and took
`teardown.3f54f495`. `sandbox up` with `RLOCAL_RESUME=launchpad-c1b0` from the same checkout: exit 0 in 245.5 s; a
new sandbox (ede8b98d) of the same name RUNNING 12.6 s after the request, on a fresh fork of the environment's
volume; the output names the capture, its time, and that the data is a fresh fork. Read in the new sandbox: the
same branch, the sandbox's own commit, the never-exported file with its content, 2 uncommitted paths, lock open,
the manifest under the new sandbox's id. Case 1 (still running) ran in run 10 (above). Case 3 (only exported refs) ran once, unasked, in run 12 (exit 0 in 395.3 s, everything rebuilt); what it restored was not
checked there; its restore of the snapshot is unit tested.

### Not built, or not as the design has it (this area)

- A project that is a subdirectory of its repository is refused on this path. Submodules are named and not
  carried; LFS is not looked at (design build step 8).
- "Not a git repository" is refused with the two commands that make one; the design's repository under the rlocal
  home is not built, nor a second machine's own export target.
- Import after create (a thin bundle into `refs/remotes/host/*`) is not built.
- The attached client's loop is not started by anything; `rlocal forget` does not exist (`forgetRefs` does).
- Two checkouts with different rlocal trees that take turns on one sandbox each resend the whole tree.
- The `/root/.profile` guard is not installed at create (the teardown prepare file is installed by the daemon
  since 33f297b; not checked by this area).
- The checkout's sync and handed-snapshot records are still written (rlocal's own tree is still synced by them).
- A raildev project rlocal created itself is not deleted while a running sandbox's work could not be exported;
  there is no flag yet to say "delete it anyway".

### For other owners

- **Daemon:** (1) a `/bundle` route (list, rewritten, thin bundle and SHA-256 in one reply) would take an export
  from about 4 s to about 1 s plus the transfer; `exportScript` in `src/export.ts` is the shell it would replace.
  (2) A way to wait for "a ref or snapshot changed" (a commit raises no generation, so a commit made in the
  sandbox is exported only with the next generation or at destroy). (3) `/ready` starts the services with the
  arguments stored on the copied disk, which carry the SOURCE's public addresses; the fork's bring-up then runs
  `rlocal up` with its own, so web and api start twice. `/ready { start: false }`, or taking the arguments, would
  remove the first start. (4) The snapshot's secret rule (`SECRET_NAME` in `src/workspace.ts`) and the seed's
  (`secretFile` in `src/sync.ts`, with the private-key test for `.pem`/`.key`) are two lists; they should be one.
  (5) `seed.json` (`/work/.rlocal/seed.json`) holds the export target, the seeded commits and the idle timeout, for
  the manifest and the linger.
- **CLI (`src/cli.ts`):** `sandbox up --resume <name>` -> `SandboxFlags.resume`; `sandbox export [--fork x]` ->
  `sandboxExportCommand` (closes the held connections; `sandboxExport` itself is the library call and does not); `forget <sandbox>` -> `forgetRefs`.
- **MCP:** `channelTo(targetOf(box, slug))`; `attachExporter(farOf(box, slug), repo, waitForNext)` is the loop the
  server should hold per sandbox (for `waitForNext`, `/wait { needs: generation + 1, timeoutSec: 25 }` on the
  channel is the long poll that exists today); `pickBox(saved)` with no name now returns the kept fork after
  keep-one (`saved.home`).
- **SDK:** a fresh durable exec cannot be given a name (`sdk-<uuid>` always); `Sandbox.connect` always reads the
  sandbox first (about 0.5 s of the 3.7 to 4.1 s stream open).

## The take's steps asked of the daemon: the client's side (decisions `headline-is-ours`, `take-steps-in-the-daemon`; unit only, nothing live run)

Built against the daemon's `6fc7bfb`; not measured. What changed on the client:

- A fork and a named save send `take { kind, token, stores }` with `/seal` (`token` is what `manifestFile` is
  given; `stores` are the take's vouched stores). The daemon writes the manifest as part of sealing; the client runs
  no exec for it. `takeSaid` reads the answer: `written`; `shell` only when the daemon says
  `this daemon cannot write a take's manifest: run the shell as before`, or is older and says nothing of the take;
  `failed` otherwise, and then the take lifts its own hold and fails with the shell's reason, never a copy.
- The source's after-check is `POST /take-check` (`takeAfter`): the shell's verdict and words. The exec runs only
  when the daemon answers `error`, another status, or not at all. A check whose answer was lost has removed the
  take's file, so the exec that follows refuses: a lost answer is never a vouch.
- `wholeWriteShell(sandboxId, kind, vouched, waitS, file, stillS)`: `stillS` is the length of one look for a still
  disk, one second when not given. A sealing take's own exec, when it must run, passes `TAKE_STILL_S` (0.2 s),
  under a freeze and under a stop alike. The mark is touched before the look and is what the after-check compares
  against, so the look's length never decides a vouch.
- The instrument's read of the base after the last copy (an exec, with marks on only) ran BEFORE the after-check
  and was waited for; it now runs beside it. It held a one-second sleep of its own (the steal sample).
- A sealed save's record goes through the Files API and its precheck through the connection's own exec; the
  `sandbox exec` process only when either fails.
- The harness's split reads the mark `seal:parts`: seal (request, what was in hand, snapshot), freeze, durable, the
  look, the manifest are separate rows of ours, each with the daemon's own length.

`sandbox exec` processes left, and why:

| where | exec | on the path of four forks together? | why it stays |
|---|---|---|---|
| each copy | the bring-up's one streaming exec: the fork's disk check, the wait for Docker, the boot state, then `rlocal up` | yes | it is the exec that runs `rlocal up` in the copy; the disk check is its first script, not a process of its own. The copy's daemon answers only after Docker does (`copy:ready` follows `boot:state`), so asking it for the disk check would run the check later, not sooner, and after other things have run in the copy |
| the first fork, in the chain only | `wholeTreesShell`, the chain's second after-check | no | the chain is not the headline; it could go to that fork's daemon as `/take-check` does, not built |
| the base | the manifest's shell, the after-check's shell | only as a fallback | a daemon that cannot write or check a take, or cannot be asked |
| the base, off the workspace path | the hold and the release of restart policies | no | the old path, with no daemon |
| a named save | the record and the precheck | only as a fallback | when the Files API or the connection's exec fails |
| an automatic save | the record with the hold, the manifest, the after-check, the release | not a fork's path | it takes no seal (`holds-and-seals-apart`), so the daemon's take is not asked for it; it runs behind the up |

## The take's steps asked of the daemon, measured (run 31: H and N; 2026-12-06 17:32 to 18:02 UTC)

Run from a clean worktree at `387ce58` (the client's `ec0a000` plus the harness's quiet file and a second repeat of
the default pass; the daemon in it is `6fc7bfb`, which still passes a one-second look under a stop seal and patches
the shell's text under a freeze). api slice, small. `/tmp/raildev-quiet` was held over each fork command. Evidence:
the scratchpad's `evidence/run-31-H` and `evidence/run-31-N`.

**31-H: PASS 41/41.** A first pass on the fresh base (128.3 s, the first copy's cost, not quoted), then two timed
passes of four forks together on the base copied before: **86.2 s and 82.4 s** (run 30-A pass 3: 91.2 s). The
host's pace at each up's start: 21.8, 22.7, 22.7, 22.8 ms and 21.9, 23.6, 27.0, 24.1 ms (healthy about 22, slow
over 33): neither pass host slow; swap-ins 16 and 40 over the pass, no swap-outs.

| | 30-A pass 3 | 31-H again | 31-H again2 |
|---|---|---|---|
| total | 91.1 | 86.0 | 82.2 |
| ours | 31.3 | 24.1 | 21.3 |
| platform | 38.6 | 38.6 | 37.3 |
| workload | 21.2 | 23.3 | 23.7 |

Row by row, seconds on the path of the fork that ended last (k, then t). All measured in the run named.

| step | owner | 30-A pass 3 | again | again2 |
|---|---|---|---|---|
| the client starts and reaches the base's daemon | ours | 1.9 | 2.2 | 1.7 |
| seal: the request, what was in hand, the snapshot | ours | 5.6 (the whole seal; not split then) | 5.4 | 3.5 |
| freeze: the containers listed and paused | ours | in the 5.6 | 0.4 | 0.6 |
| durable: the stores made durable | ours | in the 5.6 | 0.7 | 0.9 |
| manifest: the look for a still disk | ours | 10.2 (one exec: look 1 s, syncs and manifest 4.4, the rest transport) | 0.3 | 0.3 |
| manifest: two syncs and the manifest, by the daemon | ours | in the 10.2 | 3.6 | 3.7 |
| copy asked to answered | platform | 13.0 | 13.5 | 12.8 |
| CREATING to RUNNING | platform | 7.2 | 6.9 | 7.4 |
| wait for the base's after-check | ours | 2.5 | 0.0 | 0.0 |
| the first exec reaches the copy | platform | 6.3 | 5.8 | 5.1 |
| the fork's own disk check | ours | 3.6 | 2.7 | 3.4 |
| Docker's engine answers in the copy | platform | 12.1 | 12.3 | 12.1 |
| /state and /ready | ours | 3.4 | 5.3 | 3.2 |
| `rlocal up` in the fork, before its containers | ours | 3.2 | 2.4 | 3.0 |
| the fork's containers come up | workload | 21.2 | 23.3 | 23.7 |
| `rlocal up`, after its containers | ours | 0.3 | 0.4 | 0.3 |
| results gathered, exit | ours | 0.6 | 0.6 | 0.6 |

- **The manifest: 10.2 s to 3.9 and 4.0 s.** Written by the daemon inside `/seal`'s answer (`fork:whole` says
  `by: daemon` in all three passes). The look for a still disk was asked as 0.2 s and took 0.35 and 0.33 s; the
  syncs and the manifest 3.6 and 3.7 s. No exec.
- **The wait for the after-check: 2.5 s to 0.0 s.** `/take-check` answered `whole=ok` in 2.9 and 2.7 s
  (`fork:after` says `by: daemon`), 29.2 and 26.3 s into the command, before the last copy was RUNNING (33.1 and
  30.9 s): no fork waited for it.
- **The seal: not shorter.** The same work (request, freeze, durable) took 6.5 and 5.0 s against 5.6 s. The
  daemon's own steps before the manifest sum to 1.25 and 1.66 s; the client waited 5.3 and 3.4 s more than the
  daemon's steps account for, between its stream opening and `/seal`'s answer. A `/state` on the same connection
  just after answered in 0.32 and 0.39 s, so it is not the round trip. Inferred, not measured: it is the relay
  starting in the guest, a `node --experimental-strip-types … apply-client.ts --relay` process that the first
  request on a new stream waits for (`relayCommand`, src/connection.ts), on a small guest with tasks waiting for a
  CPU. No mark separates it yet. It is the largest piece of ours left on the base's side.
- The manifest's form is as before: the file is `template-whole.fork.<token>`, and all twelve forks' own disk
  checks (the same check as before, run in the copy) passed against it.
- Not shown: a stop seal; any fallback path.

**31-N (`named` alone): PASS 14/14.** The save took 111.5 s (30-N: 130.4 s), with a writer filling a tree beside it
as that leg always has (the precheck waited 51.7 s for it).

- The record went through the Files API (`save:record-written`: `by: files`). On the saved disk:
  `/work/.rlocal-template.json`, mode 644, root:root, 9287 bytes, sha256 `759ebb7f…` : the size and hash the client
  sent, nothing left beside it. The exec had not been read for its owner before, so root:root is recorded, not
  compared.
- `/seal` carried the take of kind `named`; the daemon wrote `template-whole.save.d847e6fa4b95` (`save:whole`:
  `by: daemon`, look 0.70 s, syncs and manifest 4.67 s). The after-check was `/take-check`: `whole=ok` in 2.55 s.
- The save started no `sandbox exec` process: its timing file holds no `exec` mark.
- The rename came after the unseal: `save:sealed` (unsealed: true) at 17:58:59.7, `save:named` 2.5 s later, from
  `unchecked.c02e5633.mxc5ajzp`. Backboard's row names the saved sandbox. A new sandbox started from the save in
  78 s (pace 28.5 ms at its up's start, not host slow) with the same commit, branch, `git status`, bytes and rows.
- Under this seal the stores' durable step took 5.98 s (0.7 to 0.9 s in the fork passes): the database had just
  been written to by the leg.

## One process for the hashing, one walk, one Docker call, the relay's start; a resume from the platform's teardown capture (run 32: H, T, T2; 2026-12-06 18:26 to 19:19 UTC)

Run from a clean worktree at `379e990` (the daemon in it is `244592f`'s). api slice, small. `/tmp/raildev-quiet`
held over each fork command by the harness. Evidence: the scratchpad's `evidence/run-32-H`.

What changed on this side since run 31 (`6075452`, `379e990`): the manifest's hashing is one process over one walk
of each tree (`whash`, `wdiff`; the manifest's bytes are the same as before, shown by `cmp` in a Debian container
against the old shell), the images are one `docker images` call, each step prints `<name>_ms=`, the relay runs with
a compile cache (`NODE_COMPILE_CACHE=/tmp/rlocal-relay-compile-cache`), and a copy's stream is opened when its
guest is first reachable (`Connection.warm()`), not by the first request.

**32-H: PASS 41/41.** A warming pass on the fresh base, not quoted, then two timed passes of four forks together:
**73.3 s and 75.6 s** (run 31: 86.2 and 82.4 s). The host's pace at each up's start: 22.5, 21.7, 21.7, 22.1 ms and
23.9, 31.4, 23.0, 24.2 ms (slow over 33): neither pass host slow. Swap-ins 28 over the first pass and 174 (2 a
second) over the second, no swap-outs.

**The label of one row changed after this run** (decision `exec-start-is-the-platforms`, `a166f30`): the time from
our stream being open to the relay's process beginning in the guest is the platform starting a process we asked
for, and is its row. As measured under the old label ours was 12.6 and 13.7 s; under the new it is **9.2 and
10.2 s**. Every figure below, and from here on, is under the new label.

| | 31-H again2 (old label) | 32-H again | 32-H again2 |
|---|---|---|---|
| total | 82.2 | 73.3 | 75.6 |
| ours | 21.3 | 9.2 | 10.2 |
| platform | 37.3 | 44.1 | 41.4 |
| workload | 23.7 | 20.0 | 24.0 |

Row by row, seconds on the path of the fork that ended last (k, then r).

| step | owner | again | again2 |
|---|---|---|---|
| the client starts and opens its stream to the base | ours | 1.6 | 2.4 |
| starting our process: stream open to the relay's process begun | platform | 3.4 | 3.5 |
| seal: the relay loads, the request, what was in hand, the snapshot | ours | 0.6 | 0.5 |
| freeze: the containers listed and paused | ours | 0.6 | 0.4 |
| durable: the stores made durable | ours | 0.9 | 1.1 |
| manifest: the look for a still disk | ours | 0.3 | 0.3 |
| manifest: two syncs and the manifest, by the daemon | ours | 0.6 | 0.6 |
| copy asked to answered | platform | 13.6 | 11.3 |
| CREATING to RUNNING | platform | 8.1 | 7.6 |
| wait for the base's after-check | ours | 0.0 | 0.0 |
| the first exec reaches the copy | platform | 7.9 | 6.6 |
| the fork's own disk check | ours | 0.5 | 0.3 |
| Docker's engine answers in the copy | platform | 11.1 | 12.4 |
| /state and /ready | ours | 1.4 | 1.7 |
| `rlocal up` in the fork, before its containers | ours | 1.9 | 1.8 |
| the fork's containers come up | workload | 20.0 | 24.0 |
| `rlocal up`, after its containers | ours | 0.2 | 0.4 |
| results gathered, exit | ours | 0.7 | 0.7 |

- **The manifest's syncs and writing: 3.6 and 3.7 s to 0.6 s.** The guest's own split of one of them: sync 25 ms,
  walk 117, images 236, hash 121, second sync 66.
- **`/take-check`: 2.9 and 2.7 s to 0.9 and 1.2 s.** The fork's own disk check: 2.7 and 3.4 s to 0.5 and 0.3 s.
- **`/state` and `/ready` on a copy: 5.3 and 3.2 s to 1.4 and 1.7 s.** The copies' relays had loaded 4.9 to 7.1 s
  before their first line was sent: the warm stream took the relay's start off this row.
- **The relay's own load on the base: 0.21 and 0.17 s** (`stream:relay`'s `loadMs`), with the compile cache. What
  run 31 could only infer is now marked: the relay's process began 3.4 and 3.5 s after the stream was open, and
  that wait is the row moved to the platform.
- Not shown: a stop seal; any fallback path.

**32-T and 32-T2: a resume from the platform's own teardown capture** (decision `resume-record-is-of-this-sandbox`;
harness legs `teardown` and `teardowncut`, which destroy the sandbox without discarding and resume it by name with
no slice named). Evidence: the scratchpad's `evidence/run-32-T` and `evidence/run-32-T2`.

- **After a good teardown step (32-T, at `32d3305`): all four checks PASS.** Destroyed in 80 s; the platform kept
  `teardown.2d9c8165…`. The resume ended ready in 98.7 s in a new sandbox. It said ONE sentence of the step: "the
  capture's manifest is its own teardown step's: closed, of this sandbox, of the kind a teardown writes; no file in
  6 vouched trees … is newer than the moment that step found the disk still, and the 200 files it hashed are what
  it saved", and nothing of a failure (`capture:disk` whole: true; the platform's word, `ok`, only as the mark
  `resume:platform-prepare`). With no slice named: "it comes back as it was last applied there: --only api --tree
  web,api,worker" (`resume:applied` found: true), the same six containers running after as before, and the file
  left uncommitted before the destroy read back with its bytes.
- **After a step cut short (32-T2, at `50f4bbe`, the leg alone on a fresh base): PASS 13/13.** The installed
  `/etc/sandbox/pre-teardown` was given `RLOCAL_TEARDOWN_LIMITS_MS=1,1,1` just before the destroy; the step's own
  record on the captured disk says `snapshot` ok: false after 44 ms, and the platform's word was `failed`. The
  resume ended ready in 90 s and said ONE sentence: "this capture is a crash image, not a save (its teardown
  step's own record says the snapshot step did not end well, so nothing is vouched for whatever manifest is on
  the disk)", with no vouching line (`capture:disk` whole: false). The slice came back the same way, the same six
  containers, and the uncommitted file read back with its bytes.
- **The cut-short leg failed once in 32-T, by the harness's fault (14/15).** Run second, after the first leg, it
  resumed by name, and the resumed sandbox keeps the name: two teardown captures carried it, and the resume was
  refused in 9 s with "More than one sandbox was named launchpad-0d9e. Say which by its id:" and both listed. That
  is the rule as written, seen live. The leg now names the sandbox by its id and can run alone (`50f4bbe`).
- After both: 0 sandboxes live, the three teardown captures deleted, the slot released.
- Not shown: a sandbox saved as api, applied as the whole project, resumed as the whole (to be run later); a
  record of another sandbox on the disk (unit only).

## A fork asked of the MCP server borrows the stream it holds (decision `borrowed-stream`; run 33: B, B2, W; 2026-12-06 19:43 to 20:45 UTC)

**What was built.** A command is a new process: its own stream to the base costs its start, the exec, and the
platform starting the relay in the guest before the first request is read (the row "platform: starting our
process", 3.4 to 3.7 s). The MCP server on the same machine already holds a stream to the base (it serves the
relay). It now lends it: `lendConnection` (src/connection.ts) listens on a unix socket in the temporary directory
(`lentPathFor`; mode 600) and sends each line a borrower writes up the held connection under the borrower's own id.
The fork job is told of it by `RLOCAL_VIA` and `RLOCAL_VIA_SANDBOX` (mcp/remote.ts `forkJobEnv`, the tools
owner's), and `connectionTo` borrows for that one sandbox. No lender, a lender that goes away, or one that cannot
get a request answered is not a failure: the job opens its own stream and sends what was unanswered again under the
same ids, and stays on its own. Nothing is left running that was not running already. **A fork asked from a
terminal has no such process to borrow from: the cold figures above are the terminal's, and stay as measured.**

A seal is held by its token and the daemon's clock, never by a stream, so a lent stream that outlives the job does
not keep the base sealed: the daemon owner showed a holder with `forSec: 20` that died released 6 ms after its time,
with another client's stream attached throughout (docs/speed/loop.md, "The fourth slot"). A fork's `/seal` now says
its time, `forSec: 600`. The same owner measured that a long `/seal` does not block other requests on the relay,
and that an idle stream still answered after 15 minutes.

**33-B2: the terminal and door B on one base** (clean worktree at `543b1a6`; api slice, small; a warming pass
first, not quoted). The harness's `doorb` leg is the MCP server in the harness's own process: `railway_status`
until the relay is attached, then `railway_fork` of four, timed from the tool call to the job's end, through the
same checks and split as the cold pass.

| | terminal (`again`) | door B (`doorb`) |
|---|---|---|
| the command, as the person waits | 72.3 | 69.8 (from the tool call) |
| the split's total (from the job's start) | 72.1 | 65.6 |
| ours | 10.8 | 8.6 |
| platform | 41.8 | 38.0 |
| workload | 19.5 | 19.0 |
| the client starts and opens its stream | 2.8 | 0.2 |
| platform: starting our process | 3.7 | none: no relay was started |
| `/seal` answered, after the job's start | 9.6 | 2.7 |

- **Not like for like by the pace rule, so no ratio.** The cold pass's paces at an up's start were 21.5, 33.2,
  23.0, 23.3 ms: one over the line of 33, and the harness marks the pass HOST SLOW. Door B's: 30.5, 21.6, 22.3,
  22.4 ms. What the lending touches is on the base before any copy is asked, and there the difference is the rows
  themselves: `/seal` answered 6.9 s sooner after the job's start.
- **It was lent.** One `stream:borrowed` mark; the lender carried 5 requests over the pass (0 before, 5 after); the
  job's `/seal` carries no relay-start marks and answered in 2.57 s. All four forks ended ready, the base sealed by
  one daemon, each fork serving at its own address.
- **The server's own time before the job starts: 4.1 s** (the tool call to the job's `cli:start`), outside the
  split. It is the tools owner's (`toolFork`: the room it asks the platform for, and its waits). With it, door B
  was 2.5 s under the terminal as the person waits.
- **The attach took one `railway_status` call** in both tries (10 s and 7 s to an attached relay).
- One check failed falsely: the job marked `stream:not-lent` 2 ms after its last fork came up, at its own
  disconnect. A command closing its own borrowed stream is no longer marked (`c23eda4`).
- **33-B, the first try, forked nothing**: `railway_fork` refused in 0.1 s ("Forking needs the project to be
  running in a sandbox"), because the checkout's sandbox had been started from the terminal and the server had no
  target file for it. The harness then named the target (`RAILWAY_MCP_TARGET=sandbox`); the tools owner has since
  made a call with no target follow the checkout's sandbox record (`b27fdb8`, not run here).

**Brought up as one slice, applied as the whole, resumed as the whole** (harness leg `teardownwhole`: the api-slice
base has the whole project applied by the same `sandbox up` with no slice named, is destroyed without discard, and
is resumed by name with no slice named). Run twice: **one failure, then one pass. One pass after one failure, not a
fix.**

- **33-B2 (at `543b1a6`, after the two fork passes on that base): the rule held, then Docker in the copy failed.**
  The whole was applied in 232 s. Destroyed in 75 s; the platform's word for its teardown step: `ok`. The resume
  chose the capture and said "it comes back as it was last applied there: --tree web,api,worker" (`resume:applied`
  found: true, no `--only`), and vouched for the capture in its one sentence (`capture:disk` whole: true). Then it
  ended with exit 48 after 66 s:

  > rlocal's daemon could not be started in the sandbox as a durable session: the ready procedure failed at step
  > 1 (remove workload containers without starting them): Error response from daemon: cannot remove container
  > "558a6a729ced": unable to remove filesystem: unlinkat
  > /var/lib/docker/containers/558a6a729ced8aa1d0399faeb4aa08d7504c8418bd0e4b897627a42f963ec32e/.tmp-config.v2.json3550370826:
  > structure needs cleaning

  "Structure needs cleaning" is the kernel refusing a damaged filesystem. The file is one Docker writes beside a
  container's config and renames: a write that was in flight. So Docker's own directory on the captured disk was
  damaged, on a capture whose teardown step said ok and whose manifest was vouched for. The manifest covers six
  trees (rlocal's own, the home's files, the workspace); it has never covered `/var/lib/docker`. **The cause is
  not established**: Docker's state just before that destroy was not recorded, and the capture was deleted by the
  harness's cleanup before anyone read the disk. The four forks of that base were left alive by the same cleanup
  (the failed resume rewrote the checkout's record without them); they were destroyed by id afterwards.
- **33-W (at `40da743`, the leg alone on a fresh base): PASS 14/14.** The whole applied in 308 s. Docker just
  before the destroy: twelve containers, eleven running or exited and one only created (`launchpad-trending-1`, a
  cron function waiting for its schedule); no `.tmp-*` file under `/var/lib/docker/containers`; no filesystem
  error in the kernel's log. Destroyed in 65 s; the step's own record: snapshot ok in 132 ms, containers ok in
  4.8 s (eleven removed), sync ok. The resume ended ready in 126.9 s, with the one vouching sentence, "it comes
  back as it was last applied there: --tree web,api,worker", and the whole running after as before (api, api,
  cache, db, railway-cron, railway-router, railway-storage, unfurl, web, worker), not the six of the slice it
  was first brought up as. The uncommitted file read back with its bytes.
- **What changed because of the failure** (unit tested; the damaged case not seen live again): the resume's
  vouching sentence now names "Docker's own directory (its containers' state and the engine's own files), which no
  manifest covers" among what is not checked; a ready step the daemon marks `damaged` (its `aa54666`: the kernel's
  words of the engine's directory) is said as a disk that cannot be used, with the remedy (destroy it, start
  without the capture, from the exported branch) and never as something to try again (`c71ef6b`); the daemon's
  teardown step now believes its removal only when a second listing shows no workload container. The harness
  records Docker's state before every teardown, keeps the capture and the failed sandbox when a resume fails, and
  takes the ids it destroys from the marks (`40da743`).
- Evidence: the scratchpad's `evidence/run-33-B`, `evidence/run-33-B2`, `evidence/run-33-W`.
- Not shown: a second cold and door-B pair with both passes under the pace line (to be run after the server's
  4.1 s is cut); a lender that goes away mid-fork, live; the damaged-disk words, live.

## The terminal and door B twice on one base, with the harm mark (run 34: P; 2026-12-06 22:00 to 22:31 UTC)

Clean worktree at `680d347` (the tools owner's `14dd999` and `b27fdb8` in it; no target named for the server).
One base, api slice, small: a warming pass, then terminal, door B, terminal, door B, four forks each. Two other
agents ran untimed legs in other slots through it. Evidence: the scratchpad's `evidence/run-34-P`.

| | terminal `again` | door B `doorb` | terminal `again2` | door B `doorb2` |
|---|---|---|---|---|
| the command, as the person waits | 195.1 | 73.9 | 69.0 | 71.3 |
| the split's total (from the job's start) | 194.9 | 70.4 | 68.8 | 68.5 |
| ours | 13.3 | 9.4 | 8.8 | 7.2 |
| platform | 37.4 | 34.3 | 35.5 | 36.5 |
| workload | 144.1 | 26.7 | 24.5 | 24.7 |
| the client starts and opens its stream | 1.8 | 0.6 | 1.9 | 0.2 |
| platform: starting our process | 2.7 | none | 2.3 | none |
| copy asked, after the job's start | 7.5 | 3.0 | 6.6 | 2.7 |
| the tool call to the job's start | | 3.2 | | 2.6 |
| paces at an up's start, ms | 21.6, 31.1, 22.5, 21.4 | 21.7, 22.0, 42.4, 22.1 | 22.2, 21.5, 21.6, 22.0 | 23.2, 22.4, 22.0, 24.1 |
| quoted | no | no | yes | yes |

- **The pair that may be quoted is the second: both passes under the pace line.** Door B's ours is 7.2 s against
  the terminal's 8.8 s, and on the base's side the job asks for its copies 3.9 s sooner (2.7 s against 6.6 s after
  its start). **As the person waits, door B was not faster: 71.3 s against 69.0 s**, because the server spent 2.6 s
  between the tool call and the job's start, which is outside the split.
- That wait was meant to be cut by `14dd999` (the job started beside the room check when a recent count shows
  room). It was not taken here: the server's trace says `room: "asked first"` both times (2.9 and 2.3 s in the
  check), although a `railway_status` had been asked seconds before. Why is the tools owner's to say; its own
  harness measured 0.22 to 0.23 s.
- The first pair is not quoted: `doorb` is host slow (a pace of 42.4 ms); `again` is under the line, but one
  fork's containers took 144 s to come up with this machine's load at 13.
- Lent both times: one `stream:borrowed`, no `stream:not-lent`, the lender's count 0 to 5 and 5 to 10, no relay
  started by the job. One `railway_status` attached the relay each time (6.6 and 5.6 s).
- **The quiet file was this run's throughout each of the four timed commands** (it now carries the agent's id and a
  time, is made only when absent, and is removed only when still its own; a pass that lost it would be marked
  HOST SHARED).
- **The harm mark: 0 damaged of 16 copies** (test/harness/fsmark.sh, the daemon owner's: the root ext4's error and
  warning counts 0, about 121,300 inodes walked without a word, no EXT4 line beyond the two that stand at every
  boot, Docker listing 7 containers, in every copy); the daemon's `seal-quiet` switch off in the base.
- One check failed (68 of 69): after `again2`, fork r's api did not answer at its public address from this machine
  (`/health`: 000; the other three 200). The fork had ended ready and its mark was clean. Unexplained, and not chased: the evidence is kept
  (`evidence/run-34-P`: the fork's own evidence file, the pass's marks, the report).


## Run 35 (F): the cold pass and door B on one base, on main after the flip (2026-12-07 00:04Z, `6554472`)

One base, four small forks asked from a terminal (`again`), then four asked through door B (`doorb`: one
`railway_status`, then `railway_fork` at once). 32 of 32 checks; 9 sandboxes destroyed by id; the fixture unchanged.

- **The fast path of `55c8b4f` was taken in a full run.** The server's trace:
  `fork.beforeStart {siteMs 81, connectMs 0, room "beside the job's start", roomMs 0, earlierForksMs 0, spawnMs 2,
  totalMs 83}`. From the tool call to the job's process starting: 0.3 s, against 2.6 and 3.2 s in run 34.
- Lent: one `stream:borrowed`, no `stream:not-lent`, the lender's count 0 to 5, no relay started by the job; one
  `railway_status` attached the relay (7.2 s).

| | again (terminal) | doorb (door B) |
|---|---|---|
| the command, s | 111.4 | 101.6 |
| ours | 14.0 | 12.4 |
| platform | 66.2 | 38.0 |
| workload | 30.9 | 50.8 |
| the base sealed, s | 47.1 | 17.8 |
| paces at an up's start, ms | 22.1, 22.4, 22.6, 22.5 | 27.9, 22.4, 32.8, 21.8 |

- **The two totals are not quoted as a ratio.** Both passes are under the pace line (door B's 32.8 ms barely), but
  the platform's part and the workload's differ between them by far more than ours does (66.2 against 38.0 s;
  30.9 against 50.8 s). What the run shows is the path taken, not seconds saved as the person waits.
- The quiet file was this run's throughout both timed commands (the first waited 8 s for another agent's).
- The first live run after `fb2dc6a` (`sandbox up` on the workspace path ships no changes document made from the
  tree on this machine); nothing in the run depended on it.
- Evidence: `evidence/run-35-F` (the run's output).

## Not known

- A large sandbox reports 7891 MB at its first exec and 5843 MB MemTotal after bring-up; why is not known
  (platform's). Both figures are the machine's own; the same pair was read on 2026-12-05 and 2026-12-07
  (test/t3/sandbox.ts keeps both in its report, `observations.memory`).
