# Backboard and the gateway: what a sandbox client pays, and what to call

Owner: the Backboard speed agent. Measured on raildev on 2026-12-05 with the benches in
`~/Code/monorepo/packages/backboard/scripts/sandbox/` (`bench-client.ts`, `bench-stream.ts`,
`bench.ts`; run as `scripts/raildev/run-live.ts sandbox-client-bench | sandbox-stream-bench |
sandbox-bench`). Medians unless a line says otherwise; n is given per table. Every number is from a
client outside Backboard unless it says "inside Backboard".

## Read this first: three facts about this raildev that shape every number

1. **The gateway is across an ocean.** `ssh.railway-develop.com` resolves to the laptop's raildev
   proxy, which forwards to `dev-jared-tcp-proxy-dpams-0` (100.93.191.123). `tailscale status` shows
   it `active; relay "ams"`: the tcp-proxy VM is in Amsterdam, reached through a Tailscale relay. A
   WebSocket ping from the client to the gateway and back is **159 ms** (n=50, p90 162); ICMP ping
   is 184 ms at best. The gateway-to-VM leg costs about the same again (157 ms). So **one message to
   a process in the sandbox and back is ~316 ms on this raildev, whatever the message is.** In
   production the first leg is the user's own round trip to `ssh.railway.com` and the second is
   in-region (1 to 2 ms).
2. **A dependency hop from a dev Backboard is 30 to 75 ms.** Postgres, Redis, Temporal and the
   orchestrator are a network hop from the laptop's Backboard (same run as below: Postgres
   `SELECT 1` 33 ms, Redis `GET` 30, Temporal signal 32, orchestrator `GetFactoryVM` 29; an hour
   earlier all four were 75 to 115 ms). In production a hop is about 1 ms. A Backboard request costs
   about (calls it makes one after another) x (the hop). The count is Backboard's; the hop is
   raildev's.
3. **raildev's gateway and guest runtime are older builds than the source tree.**
   `POST /http/exec` answers `404 page not found` (route added by #4060, 2026-11-30). `/ws/exec`
   answers `exec_capabilities {"version":2}` with no `reuse` (socket reuse is version 3, #4146,
   2026-11-27, and also needs a guest speaking tunnel protocol v4; current `vm-init` source
   advertises v5). The guest's `vm-init` is not part of the sandbox base image: it ships in the
   stacker's `vmruntime` bundle, chosen by the orchestrator dynamic config `stacker_vm_runtime`,
   which on raildev has `vmruntime: null` (only `vmguest` and `vmm` are mirrored to raildev's bucket;
   `packages/runtime/DISTRIBUTION.md`). So a different sandbox base image would not enable reuse; a
   current tcp-proxy and stacker runtime on raildev would. Nothing there was changed.

## The measured table

"raildev artefact?" says whether the number is produced by one of the three facts above.

| Path | Measured | n | raildev artefact? |
|---|---|---|---|
| **Token**: `POST /api/v1/shell-sessions` (scope `shell` or `files:read files:write`) | 558 to 563 ms | 20 | Mostly fact 2: about 18 dependency hops in a row. The count is Backboard's (see residuals). |
| **Held-open `/ws/exec` stream**, one request line, one reply line: echo | 316 ms (p90 320, p99 346) | 200 | Fact 1 entirely: 159 ms client-gateway + 157 ms gateway-VM. |
| same stream: stat / read 1 KB / write 1 KB of a file by an in-sandbox helper | 316 / 316 / 325 ms (p90 321 / 321 / 339) | 200 each | Fact 1. |
| same stream: 200 requests sent without waiting for each reply | 21.7 ms each | 200 | No: this is the stream's own cost per request once distance is taken out. |
| same stream: open socket + hello + start helper + first reply | 1282 ms | 5 | Fact 1 (about four round trips) plus the access callback into Backboard (fact 2). |
| same stream: 1 MB client to sandbox, as one base64 line | 7.8 s, 6.5 s of it waiting for stdin credits | 5 | Fact 1 x flow control: 8 credits of 16 KiB per round trip. Use `/ws/files` for uploads. |
| same stream: 1 MB sandbox to client | 1.33 s, 396 frames of at most 4096 bytes, no stall | 5 | Fact 1 mostly. |
| WebSocket ping, client to gateway and back | 159 ms (p90 162) | 50 | Fact 1: this is the leg itself. |
| **`/ws/exec` one-shot** (new socket per command: open + `true` + exit) | 1076 ms (p90 1442) | 20 | Fact 1 and 2: the open alone is 484 to 492 ms. |
| **`/ws/exec` socket reuse** (`exec_hello {reuse:true}`) | not available | - | Fact 3: gateway answers version 2, no `reuse`. |
| **`POST /http/exec`** | not available: HTTP 404 | - | Fact 3: route not in raildev's tcp-proxy build. |
| **`/ws/files`**, one open socket: stat | 314 ms | 20 | Fact 1: one request. |
| `/ws/files`: read 1 KB / write 1 KB / ls / rename | 640 / 946 / 785 / 315 ms | 20 | Fact 1: two, three, three and one requests. |
| `/ws/files`: read 1 MB / write 1 MB | 904 ms / 1975 ms | 20 | Fact 1 mostly. |
| `/ws/files`: socket open / first operation | 492 ms / 1429 ms | 1 | Fact 1 and 2. |
| `sandboxExec` mutation (through Backboard) | 1891 ms (p90 3071) | 20 | Facts 1 and 2 both; deprecated in the schema in favour of the paths above. |
| GraphQL read, dev Backboard: `me{id}` / `sandbox(id)` / `sandboxes` / `sandboxSessions` / `sandboxCheckpoints` | 225 / 475 / 523 / 505 / 458 ms | 12 | Fact 2: about 7 hops of auth, then 6 to 9 more. |

### What the ~310 ms is

Per message, and it is distance, not a cost per stream or per request inside the platform:

- every operation on an already-open stream costs one unit (min 310.7 ms, p90 320 ms), the same as a
  `/ws/files` stat; a file read through `/ws/files` costs two and a write three, because SFTP makes
  two or three requests for them;
- the WebSocket ping (answered by the gateway alone) is half of it;
- 200 requests written back to back come back at 21.7 ms each, so nothing on the path is slow per
  request;
- there is no timer of that size on the path (searched tcp-proxy, the tunnel library and vm-init).

Production estimate (reasoned, not measured): one message costs the client's round trip to
`ssh.railway.com` plus a few milliseconds.

## What a client should call

The path that works on raildev today and stays right when raildev catches up:

1. **One token**, then no more Backboard on the path.
2. **A daemon in the sandbox, started as the command of its own durable session** (it must not read
   stdin). That session is also what keeps the sandbox alive while there is work.
3. **One held-open `/ws/exec` stream per client whose command is a relay to the daemon.** One line
   per request, one per reply, either direction; requests carry a key so a resend after a reconnect
   gets the stored reply.
4. `/ws/files` for large transfers.

It needs neither socket reuse nor a batch call (Backboard's `sandboxExecBatch` was written, measured
against this and reverted), costs one socket upgrade against the rate limit for the whole session,
keeps working when the token expires and when Backboard restarts, and the public SDK already speaks
it (`sandbox.exec(cmd, {stdin: true, onStdout})`).

### 1. Get a token (the only call to Backboard)

```
POST {backboard}/api/v1/shell-sessions
Authorization: Bearer <account, workspace or project token>
Content-Type: application/json

{"environmentId": "<env>", "instanceId": "<sandbox id>", "kind": "sandbox", "scope": "shell"}

200 {"token": "<jwt>", "baseUrl": "https://ssh.railway-develop.com:2226", "expiresInSec": 300}
```

- Scopes: `shell` for `/ws/exec` and `/http/exec`; `files:read` or `files:read files:write` for
  `/ws/files`. One token per scope.
- The caller needs MEMBER on the environment. `generateShellToken` is the GraphQL form of the same.
- **The token is checked when a socket opens and not again.** A stream opened at token age 0 was
  still answering after 6 minutes; a new socket with the same token after 300 s was refused with
  HTTP 401. Mint a fresh token for each new socket you open (or keep one for up to 5 minutes).

### 2. Open the stream and start the helper

```
GET wss://<baseUrl host>:2226/ws/exec
Sec-WebSocket-Protocol: railway-shell, <jwt>          (or Authorization: Bearer <jwt>)

-> {"type":"exec_hello","data":{}}
<- {"type":"exec_capabilities","data":{"version":2,"stdin_chunks":8,"stdin_chunk_bytes":16384}}
-> {"type":"init_exec","data":{"command":"<relay to the daemon>","ephemeral":true}}
```

- stdin: binary frames, first byte `0x02`, at most `stdin_chunk_bytes` each. You start with
  `stdin_chunks` credits; each frame spends one; `{"type":"stdin_credit","data":{"chunks":1}}`
  gives one back. Sending past your credits ends the exec with `stdin_credit_exceeded`.
- stdout: binary frames, first byte `0x01`, at most 4096 bytes of payload. stderr: `0x03`.
- End: `{"type":"exit","data":{"exit_code":N}}`. Do not send `stdin_close` while you want the helper
  to keep reading.
- Without `exec_hello` (the legacy form Backboard's own gateway uses) the first frame is `init_exec`
  and stdin has no credits; frames must still stay under the gateway's 32 KiB frame limit.
- `python3` and `node` are both on the exec PATH in the sandbox base image (mise shims); `sh` and
  `bash` too. A `sh -c 'while IFS= read -r l; do ...; done'` loop measured the same 316 ms as the
  python helper.
- Send requests without waiting for the previous reply when you can (tag each with an id): 200
  stats took 4.3 s that way against 63 s one at a time.
- The gateway pings every 10 s and expects a pong within 5 s. Any WebSocket library that answers
  pings keeps the stream up.

### 3. Files

Small reads and writes are cheapest as requests to the helper on the open stream (one round trip
each). For anything large, and for uploads in particular, use `/ws/files` (SFTP behind a JSON
framing; scope `files:read files:write`), which moved 1 MB up in 2.0 s where the exec stream's stdin
credits took 7.8 s:

```
GET wss://<host>:2226/ws/files      Sec-WebSocket-Protocol: railway-shell, <jwt>
-> {"type":"stat","id":"1","data":{"path":"/p"}}                 <- {"type":"stat_result","id":"1",...}
-> {"type":"ls","id":"2","data":{"path":"/dir"}}                 <- {"type":"ls_result",...}
-> {"type":"read","id":"3","data":{"path":"/p"}}                 <- binary frames, 12-byte header
-> {"type":"write_start","id":"4","data":{"path":"/p","mode":420,"size":N}}  <- {"type":"write_ready","id":"4"}
   then binary frames: u16 id, u16 kind (3 chunk, 4 last), u32 seq, u32 length, payload <= 64 KiB
                                                                  <- {"type":"ok","id":"4"}
-> mkdir {path} / rm {path} / rename {old,new} / readlink / realpath   <- ok / *_result
errors: {"type":"error","id":"...","data":{"message":...}}
```

Read frames carry the same 12-byte header; kind 2 marks the last one. `read` also takes `offset`,
`length` and `fromEnd`.

### 4. Limits to design around

- **Socket opens are rate limited per principal**: a token bucket of 50, refilled at 120 a minute,
  one token per upgrade (`packages/tcp-proxy/config/defaults.go`, `wsRateLimited`); a refused open
  is HTTP 429 with `Retry-After`. A client that opens a socket per command is capped at two
  commands a second sustained, across every sandbox that user touches. A held-open stream spends
  one token for its life. (Read from code; not probed, because every agent on this raildev shares
  one dev user's bucket.)
- An open stream does not depend on Backboard: with the stream open, a Backboard reload took the
  API down for 26 s and the stream answered 39 of 39 round trips in that window.
- Sandboxes still idle out. A stream opened directly at the gateway extends the sandbox's lifetime
  once, at open (the gateway's access callback into Backboard). While the helper runs, the idle
  check sees a live session only if the exec is a durable one (`ephemeral: false`); for an
  ephemeral helper, call `sandboxHeartbeat` on a timer shorter than the idle timeout.

## A dropped socket ends whatever reads stdin: the stream's command must be a relay

Measured, and it shapes the client: **when the client's socket drops, the process the exec is
running gets end-of-file on stdin.** A helper that reads requests from stdin therefore exits, in a
durable session as much as in an ephemeral one:

| Session options (`init_exec.data`) | Command | 3 s after the socket dropped | Reattach by name |
|---|---|---|---|
| `{"ephemeral": true}` | stdin-reading helper | process gone | not possible (no session) |
| `{"ephemeral": false, "durable_session_name": "bench-…"}` | stdin-reading helper | process gone (it read EOF and exited 0) | the socket opens, the gateway sends `durable_session`, then `exit {"exit_code":0}` and closes with "session ended": the session replays its exit, there is nothing to talk to |

So:

- **State that must survive a reconnect lives in a daemon that no stream owns** (started once,
  detached from any stream's stdin, listening on a unix socket).
- **The held stream's command is a relay** to that daemon (copy stdin to the socket and the socket
  to stdout). When the socket drops only the relay dies; a new stream starts a new relay.
- **A durable session meant to hold the sandbox alive must not read stdin** (or must treat EOF as
  "no client", not as "exit").
- Requests carry a key; the daemon keeps its reply by key, so a request resent after a reconnect
  gets the stored reply and is not run twice.

Two clients on one sandbox at once do not disturb each other: two held streams, each with its own
helper process (pids 18 and 75), 20 stats each at the same time: medians 316 ms and 317 ms, p90 324
ms both.

Run on raildev, with exactly that shape (`bench-stream.ts`, step "a daemon behind the stream"):

| Step | Result |
|---|---|
| Daemon (python, unix socket, replies kept by request key) started as the command of its own durable session: `{"command": "python3 /tmp/stream-daemon.py", "ephemeral": false, "durable_session_name": "daemon-…"}`; the socket that started it then terminated | daemon listening, and still running after its client left |
| Stream 1: `{"command": "<relay>", "ephemeral": true}`; ask the daemon its pid; send request key `k1` | pid 82; `k1` answered `n=1` |
| Stream 1's socket terminated; 3 s later stream 2 opens with a new relay | open to first reply 1514 ms (four round trips on this raildev); daemon pid 82, **the same process** |
| Stream 2 resends key `k1`, then sends a new key `k2` | `k1`: `n=1`, `replayed: true` (the stored reply, not run again); `k2`: `n=2`. State kept. |
| A durable `sleep 120` (reads no stdin), 5 s after its client dropped | still running |
| The same daemon started the other way: `setsid nohup python3 … &` from a one-shot ephemeral exec | also survives that exec ending (still running 2 s later). It is then no session of any kind, so it holds nothing alive (next section): prefer the durable session. |

The relay used (stdin to socket, socket to stdout, exit on stdin end-of-file):

```
python3 -u -c 'import socket,sys,threading,os
s=socket.socket(socket.AF_UNIX); s.connect("/tmp/stream-daemon.sock")
def down():
    while True:
        d=s.recv(65536)
        if not d: os._exit(0)
        os.write(1,d)
threading.Thread(target=down,daemon=True).start()
while True:
    d=os.read(0,65536)
    if not d: break
    s.sendall(d)'
```

## Other answers a client design needs (run on raildev 2026-12-05)

| Question | Answer | Measured |
|---|---|---|
| Is `RAILWAY_SANDBOX_ID` set in an exec session? | Yes, and it is the sandbox's id. `RAILWAY_ENVIRONMENT_ID` and `RAILWAY_PROJECT_ID` are set too. | `echo` in a `/ws/exec` session |
| Does the public SDK hold a stdin-open exec against raildev, or must a client speak the WebSocket protocol itself? | The SDK does. `Sandbox.connect(id, {token, endpoint: "<backboard>/graphql/v2", environmentId, webSocketImpl: WebSocket /* ws */, tcpProxyWsEndpoint: "wss://ssh.railway-develop.com:2226/ws/exec"})`, then `sandbox.exec(cmd, {stdin: true, captureOutput: false, onStdout})` and `handle.stdin.write(line)`. | `railway@3.20.3`: 30 round trips, median 316 ms, p90 322 ms (one at 2474 ms): the same as the hand-written client |
| A request sent up the stream (the sandbox asks, the client answers)? | One round trip, like a request going down. | n=60, median 318 ms, p90 339 ms, timed by the sandbox's monotonic clock |
| Fork of a fork that has not run anything? | Allowed as soon as the first fork reads RUNNING. | first fork: create returned in 4370 ms, RUNNING 2994 ms later; fork of it: 3449 ms, RUNNING 2979 ms later; `sourceSandboxId` is the first fork |

## What keeps a sandbox alive, and what does not

Four sandboxes with `idleTimeoutMinutes: 1` (the smallest the API takes), side by side; seconds are
counted from the last thing that extended each one's lifetime.

| Left in this state | Reaped | Defers the idle reaper? |
|---|---|---|
| nothing running, nothing attached | DESTROYED at 66 s | (baseline: on time) |
| a detached durable exec: `{"ephemeral": false, "durable_session_name": "hold-…"}`, command `sleep 150`, client socket terminated 2 s after start | DESTROYED at 267 s: alive while the command ran, reaped 117 s after it exited at 150 s | **Yes.** A durable session with a running process holds the sandbox, client or no client, and the sandbox goes within two idle timeouts of the session ending. |
| a held **ephemeral** exec stream, a message every 10 s | DESTROYING at 67 s, under the live stream | **No.** |
| a held `/ws/files` socket, a stat every 10 s | DESTROYED at 78 s | **No.** |

Why (from the code): the idle check reads vm-init's session list, and an ephemeral exec is not in
it; a socket opened at the gateway extends the sandbox's lifetime once, when it opens, and its
traffic never reaches Backboard. So a relay stream and a file channel keep nothing alive. What does:
a durable session whose process is running (it must not read stdin, see above), `sandboxHeartbeat`
on a timer, or an exec made through Backboard's own `sandboxExec`.

An idle stream is not closed for being idle: a stream with no traffic at all for 330 s answered its
next request in 328 ms, at token age 335 s (35 s after the token expired); a busy stream answered 25
of 25 messages over the same time; a new socket with the expired token was refused with HTTP 401.

## Fork n ways: one checkpoint for forks asked for together

n forks of one source each took their own checkpoint, one at a time. Forks asked for together now
share one (commit `e7facf7a73`). All forks requested at once, time until every `sandboxCreate` had
returned (`scripts/raildev/run-live.ts sandbox-bench`, `BENCH_FORKS=4,12`):

| n | before | after | checkpoints of the source: before, after |
|---|---|---|---|
| 4 | 9179 ms (each returned at 3071 to 9177 ms) | 5027 ms (4631 to 5027 ms) | 4, then 1 |
| 12 | 22909 ms (3178 to 22906 ms) | 4796 ms (3613 to 4795 ms) | 12, then 1 |

All forks RUNNING about 3.0 s after that in both (platform boot, 2 s poll). The rule: a fork gets
the source's disk as of the moment it was asked for, or later, so it may share any checkpoint that
started at or after that moment, and never an earlier one. Each fork still has its own row, machine,
`sourceSandboxId` and volume forks. Nothing for a client to change. The floor for one fork on raildev
is the platform's checkpoint (1.3 to 2.5 s measured alone) plus the create.

## What changed in Backboard (local commits on `jared/road-to-glory`, none pushed)

Every interface added or altered, for `docs/ARCHITECTURE.md`:

| Commit | What | Interface |
|---|---|---|
| `21a42da777` | A checkpoint can be captured without its volumes. | `sandboxCheckpointCreate(environmentId, sandboxId, name, includeVolumes: Boolean = true)`. With `false`: no volume is forked or recorded, `volumeMountPaths` is `[]`, and `sandboxCreate(template:{name}, volumes:[...])` is accepted and mounts fresh forks of the environment's current volumes. |
| `5d96ccad09` | Lifetime signals no longer block a request (exec through Backboard, and the gateway's access callback on every socket open); at most one a second per sandbox. | None for a client. The exec wide event gains `sandbox.exec_phase_ms`. |
| `e7facf7a73` | Forks of one source asked for together share one checkpoint. | None. |
| `5155ec1b9a` | Names. | `SandboxCreateInput.name: String`; `Sandbox.name: String`; `sandboxRename(id, environmentId, name: String): Sandbox` (null clears). 1 to 63 letters, digits, dots, dashes, underscores, starting with a letter or digit; unique among the environment's live sandboxes (`A sandbox named "x" already exists in this environment`); free again after a destroy. |
| `5155ec1b9a` | Capture on teardown. | `SandboxCreateInput.captureOnTeardown: Boolean`; `Sandbox.captureOnTeardown: Boolean!`; `sandboxDestroy(id, environmentId, discard: Boolean = false)`; `SandboxCheckpoint.expiresAt: DateTime`, `.sourceSandboxId: String`, `.sourceSandboxName: String`, `.teardownPrepare: String` (`ok`, `failed`, `timed_out`, `absent`). Convention inside the sandbox: `/etc/sandbox/pre-teardown`, run for at most 30 s before the capture if it exists. The capture is the checkpoint `teardown.<sandbox id>`: disk only, 7 days, not counted toward the plan's checkpoints, 50 per environment with the oldest replaced; boot it with `sandboxCreate(template:{name:"teardown.<id>"}, volumes:[...])`. Renaming it (`sandboxCheckpointRename`) makes it an ordinary checkpoint. A teardown adds at most 210 s for it and is never failed by it. Not taken on `discard`, on environment deletion, or by a fork from its source. |
| `40cb7433aa` | `sandboxExecBatch` reverted (it was `ade9ee5fa1`, never called). | Removed. There is no batch or session API in Backboard: a held stream replaces it. |
| `841d7fde13`, `17f042fe53` | Benches. | `run-live.ts sandbox-bench | sandbox-client-bench | sandbox-stream-bench`. |

Three additive migrations ran on the raildev database (`20261205200000`, `…200100`, `…200200`).

### Usable now (to the sandbox-code owner)

- **`includeVolumes: false` is live on raildev and validated.** Hardening validator leg G4b, 9
  checks, all passed: the capture records no volume and holds no fork; a sandbox from it with no
  volumes named has the disk and no data; one that names `volumes` mounts fresh forks of the
  environment's own volumes and sees the environment's current data, not the captured sandbox's
  writes; destroying them removes their forks from the stacker; the checkpoint deletes.
- **Names, `captureOnTeardown`, `discard` are live on raildev and validated** (`run-live.ts
  sandbox-teardown-capture`, 21 of 21): a destroy without `discard` ran `/etc/sandbox/pre-teardown`,
  captured, and was tombstoned 7 s after the request; the capture booted with both the sandbox's
  file and the file the prepare step wrote; an idle reap captured with `teardownPrepare: "absent"`.

### Verification

| What | Result |
|---|---|
| Backboard unit tests, 27 files (sandboxes controllers, lifecycle and reaper workflows, ssh access callback, tcp-proxy gateway) | 542 of 542 at `effb22b2d6` (`test/reports/backboard-unit.json`) |
| Live validator `sandbox` | 19 of 19 |
| Live validator `sandbox-volumes` | 55 of 55 |
| Live validator `sandbox-volumes-hardening` (80 before, plus G4b) | 89 of 89 |
| Live validator `sandbox-teardown-capture` (new) | 21 of 21 |

Property tests behind each change: `execLifetime.test.ts` (12: a signal before the command starts,
one every 30 s while it runs, one at or after its end, none for a sandbox the caller may not exec
in, never waited for); `forkCapture.test.ts` (8: never a checkpoint older than the request, never
two in flight, a failed capture fails only its own request, named captures never shared);
`teardownCapture.test.ts` (24: a capture never stops a teardown, who takes none, the 210 s bound,
expiry, cap, names); the lifecycle workflow test for `discard` behind patch
`sandbox-teardown-discard`.

## The exec floor, before and after

| | Per call | What it is |
|---|---|---|
| before | 2.1 s (1791 ms and 1891 ms in this work's runs) | `sandboxExec` mutation: authentication, a sandbox read, a Temporal signal, a new gateway socket (with its own access callback and signal), the command, another signal |
| after, same call shape | 1076 ms | one `/ws/exec` socket per command with a cached token: no Backboard on the path except the gateway's access callback |
| after, the path to use | 316 ms (p90 320 ms), and 21.7 ms each when requests are not sent one at a time | one request to a daemon over a held-open stream: all of it raildev's network, none of it Backboard |

## For the dashboard panel: reading a sandbox's state with the viewer's own session

Nothing new is needed in Backboard. The dashboard already does this for its shell and file panels:
`generateShellToken(input: {environmentId, instanceId: <sandbox id>, kind: "sandbox", scope:
"shell"})` under the viewer's session (MEMBER on the environment; a VIEWER is refused), then a
WebSocket from the browser to `wss://<gateway>:2226/ws/exec` with subprotocols `["railway-shell",
<token>]`. Run on raildev with a browser-style socket (an `Origin` header set):

| Step | Result |
|---|---|
| `generateShellToken` (GraphQL) | 497 ms |
| one exec: `git status --porcelain=v2 --branch`, `git diff`, `git rev-parse HEAD` in a repository in the sandbox | 1407 ms, exit 0; returned the branch, a modified file, an untracked file, the diff and the commit |

So the panel can read branch, commit, changed files and diffs with one exec per refresh (or hold a
stream to the same daemon the client uses and pay one round trip per read), and log lines the same
way; file contents through `/ws/files` with scope `files:read`, as `FilePanel.tsx` does for
deployments. What this run did not cover: it used an API token, not a browser cookie session (the
token then carries caller `api`; a session gives caller `dashboard`, for which the gateway checks
`Origin` against its allowlist: `*` on raildev, the dashboard's origins in production, where the
existing shell panel already passes). A token lasts 300 s and is needed only to open a socket.

## Residuals in Backboard, by size

What is left on each path after the changes, on raildev (a dependency hop was ~30 ms in these runs),
and who owns it. "Platform" is below Backboard; "raildev" is this environment only.

| Path | Now | What remains, by size | Owner |
|---|---|---|---|
| One message to a process in the sandbox (the per-call cost once a stream is held) | 316 ms | 159 ms client to gateway + 157 ms gateway to VM | raildev's network (the gateway VM is in Amsterdam behind a relay). Nothing of Backboard's is on this path. |
| Open a stream to first reply | 1282 to 1514 ms | about four network round trips plus the gateway's access callback into Backboard (one sandbox read, then non-blocking) | raildev's network mostly. Paid once per stream. |
| Token (`shell-sessions`) | 571 ms | 192 ms authentication and middleware (the same request refused with 400 before any access check), ~330 ms the access check (the 404 for a missing sandbox returns at 521 ms), ~50 ms sandbox read and signature | Backboard's shared authentication and authorization: about 16 hops in a row, ~16 ms in production. **Decided 2026-12-05: left alone** (shared, security-critical, paid once per connection). |
| GraphQL read (`sandbox`, `sandboxes`, `sandboxCheckpoints`) | 458 to 523 ms | 225 ms authentication (`me{id}`), then 6 to 9 hops of access check and read | the same shared path; raildev's hop. |
| Fork, one of n asked together | 3.6 to 5.0 s until create returns | the platform's checkpoint (1.3 to 2.5 s measured alone, 100 ms poll), then about 2 s of Backboard: the fork's reads (source, its machine's spec, plan, firewall), the row, the machine create, the lifecycle workflow start, and up to 2 s of checkpoint polling when no wake message arrives | platform for the checkpoint; the rest is a dozen hops (~15 ms in production) and the 2 s poll interval (see decisions) |
| Save (`sandboxCheckpointCreate`) | 2380 ms | platform checkpoint 1527 ms alone; the other ~850 ms is 225 ms authentication, about 8 hops, and poll slack | as above |
| Create from a checkpoint | 1371 ms until create returns, RUNNING 3.0 s later | hops, then platform boot | platform boot is out of scope by directive |
| Destroy | 722 to 872 ms until `sandboxDestroy` returns; row tombstoned 3.7 s later; 7 s with a teardown capture | authentication, one read, one Temporal signal-with-start; then the lifecycle activity and the machine delete | platform for the delete |

### Decisions that are the owner's

1. **Checkpoint poll interval.** Backboard polls the orchestrator every 2 s for a checkpoint to
   finish, with a wake message as a shortcut. The platform's checkpoint took 1.3 to 2.5 s; a save
   took 2.4 s and a fork 3.6 to 5.0 s. A shorter interval (say 250 ms) would cut up to ~1 s from
   save and fork at the price of more orchestrator calls per capture. Not changed: it is a gateway
   constant shared with cloud agents.
2. **Lifetime signals are no longer waited for** (`5d96ccad09`). A request used to fail slowly if
   Temporal was slow; now the signal is sent beside the work. The properties are under test, but it
   is a change in when a failure would be noticed: a failed signal is logged, never returned.
3. **A sandbox dies under a busy ephemeral stream.** That is the platform's rule as measured, not a
   bug in this work, and the client must hold a durable session or heartbeat. If the product wants
   "an attached client keeps it alive" to be true without that, it is a change to what the idle
   check counts.

### Not verified

- The exec-through-Backboard floor before and after the lifetime-signal change in isolation: the
  two runs (1791 ms, then 1599 ms and 1891 ms) had different network conditions (a 75 ms hop, then
  30 ms), so the difference cannot be attributed. What is established is that three awaited Temporal
  calls (two in the exec, one in the gateway's callback, 32 to 113 ms each on raildev) are no longer
  on the request path, by test and by reading.
- Rate limits were read from code, not probed (one shared dev user).
- Everything "production" in this note is reasoned from hop counts, not measured.
- `biome` could not be run in this checkout (its configuration fails on a directory under
  `packages/mobile-app`), so the new files are not formatter-checked.
