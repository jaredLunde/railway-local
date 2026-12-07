# Speed: the MCP server (`mcp/**`)

Owner: the MCP agent. Scoreboard: `test/bench/speed.ts` (`npm run bench`). Everything below was measured on raildev
against the real-app fixture (slice web + api, db forked), tool handlers called directly, no model. "Before" is
`test/reports/bench-speed.json` (run bench-1205192226). "After" is commit 9328326 and later, timed with a scratch
driver that calls `callTool` and counts exec marks the same way the bench does; the scoreboard owner should re-run
`npm run bench -- --only tools,forks` to put the after column in the report (see "For the scoreboard").

Status of this document: the tool-latency work that holds under any code model is done and measured (part 1). The
design for running every tool over one long-lived session per sandbox plus the Files API is part 2; it is a design,
not built, and its latencies are expectations until `docs/speed/backboard.md` has the measured session numbers.

## 1. What is built and measured

### The floor

One exec session into a sandbox through `railway sandbox exec` costs 2.3 s when it runs `true` (bench floor row;
the CLI process alone is 0.12 s). Every sandbox tool is that floor times the number of execs it opens, plus what the
command itself takes inside. So the work was: one exec per call, no call that only exists to wait, and nothing
serial that can be concurrent.

### Per tool

| Tool (sandbox target) | Before: median, execs | After: median, execs | What remains, and whose it is |
|---|---|---|---|
| `railway_status` (nothing in flight) | 2.7–4.4 s, 1–2 | 2.7 s, 1 | one exec (2.3 s) + `docker ps`, `docker inspect`, `nft` inside (0.3 s). Transport. |
| `railway_run` (api: `true`) | 5.25 s, 2 | 2.7 s, 1 | same: one exec + container lookup and mount read inside (0.4 s) |
| `railway_run` (db: one psql query) | 5.27 s, 2 | 2.7 s, 1 | same |
| `railway_logs` | 5.16 s, 2 | 2.5 s, 1 | same |
| `railway_show` | 2.6 s, 1 | 2.9 s, 1 | one exec. Could be zero (the feed) once the feed carries mounts and guard; see residuals |
| `railway_check`, every probe | 20.5 s, 4 | 19.0 s, 1 | 16.5 s is `rlocal check --json` itself inside the sandbox (`src/check.ts`, not ours) + one exec |
| `railway_check`, nothing it reads changed | 20.5 s, 4 | 19.0 s, 1 today | reuse of unchanged probes is built but off until `rlocal check --groups` exists (decision 1); then: isolation probes + one exec |
| `railway_env` | 3.07 s, 1 | unchanged | one exec + `rlocal env` starting inside (0.7 s) |
| `railway_plan` | 0.06 s, 0 | unchanged | none |
| `railway_sweep` n=1 (11 s command) | 34.3 s, 9 | not timed; by construction 1 exec per fork + 1 in the base, concurrent | the candidate and its measurement |
| `railway_down fork=` / `keep=` | 1.0 s, 0 | unchanged | one child CLI + one GraphQL request |

### Waiting

Before: `MAX_WAIT_SECONDS = 15`, a 1.5 s loop with an exec per look. A cold start took 11 `railway_status` calls
(measured again today: 176.7 s, 11 calls), and READY reached the agent 6.0–9.6 s after the job exited.

After (`mcp/remote.ts` `settle`, `pendingOf`, `nextChange`; `mcp/server.ts` `sandboxStatus`):

- One `railway_status` call waits for whatever is in flight and returns the moment it ends: the bring-up (its exit
  file, watched with `fs.watch`), forks coming up (their progress files), a sweep running in this server, an edit
  the follower is applying (its status file). No timer decides when to look; a 1–2 s safety tick only catches a
  process that died without writing.
- The limit is 30 minutes (`MAX_WAIT_SECONDS = 1800`, `RAILWAY_MCP_MAX_WAIT_SECONDS` lowers it). The hosts' real
  limits: Claude Code 2.1.337 defaults to 100,000,000 ms per MCP tool call (`MCP_TOOL_TIMEOUT`, read from the
  binary) and a 630 s tool call was run through it headless and returned its result (scratch server, haiku,
  632.9 s total). T3 Code gives Codex 3,900 s (`CODEX_T3_MCP_TOOL_TIMEOUT_SEC` in its bundle) and runs Claude Code
  for Claude. The "about 20 s" in the old comment is the limit on a view's own call to the server; a view never waits.
- READY is reported when the `rlocal up` inside has printed "Ready in …". The 6 s the process on this machine then
  spends on frame-header probes and the changes document (`src/sandbox.ts`) no longer delays the agent.
- After the wait: one exec (containers, mounts, guard), which is what the answer states.
- Failing before `up` gives up: while a bring-up runs inside the sandbox, its public state feed is read once a
  second (an HTTPS GET, no exec). A build that failed or a container the feed calls crashed, seen in two of the
  feed's own writes, ends the wait with what was seen and that service's last lines (decision 3). `railway_up` called after that
  replaces the start still in flight instead of answering "already in flight".
- An edit that failed to apply leads the status result (`EDIT NOT APPLIED: …` with the error lines).
- `railway_run`, `railway_check` and `railway_logs` wait for an apply in flight (run and check also for a bring-up)
  instead of answering "not yet the code you saved" or refusing; the result says what it waited for and how long.
- A sandbox that is gone: the platform is asked whether it exists at the same time as the exec is tried (when it
  has not answered in the last 30 s), so "gone" takes one GraphQL request, not three exec timeouts with pauses.
- Read-only sandbox calls (`run`, `logs`, `check`, `env`, `show`, `plan`) no longer share the serial queue: three
  `railway_run fork=…` sent together take the time of one. Calls that start, stop or record something still queue,
  and every call on the local target does (they share `state.json` and the Docker project).
- No fixed sleep is left in `mcp/server.ts`; the pauses between retries of a look are gone from `mcp/remote.ts`.

### The check that still stands

`railway_check` repeated after a code-only edit paid 20 s for the same answer. Built (`mcp/remote.ts` `checkStands`,
`wiringOf`, `reuseOf`), and off until the check can run one group alone (decision 1 below): a check that passed is
kept with a digest of everything a wiring check reads from the Railway file (variables with their origins,
references, routes, healthchecks, volumes, the slice). The next call carries the reference, route and health rows,
each labelled `[verified <time> UTC, not re-run]`, only when all of these hold: it passed; same sandbox; under an
hour old; the file evaluates to the same digest; no `railway_up` ended since; no apply is in flight or failed; no
apply since added, removed or restarted a service; the isolation probes, run now in the same exec, pass; and that
exec shows every service up with the same data and guard as then. Isolation probes are never carried.

### Sweep

Before: 34.3 s for an 11 s command at n=1: 4 execs one after another in the base before any fork was touched
(10.9 s), then 5 execs per fork (22.8 s). 46 s at n=4 (24 execs). And three calls: fork, status (polled), sweep.

After (`mcp/server.ts` `toolSweep`, `mcp/fanout.ts` `runScript`/`parseRun`):

- One call. `railway_sweep` makes the forks it lacks (one per candidate), waits for them, then runs.
  Since door B's try-n-ways run (20b4ae9: a wrong measure made 4 forks and ran nothing; the corrected sweep made 4
  more): the measure is tried once in the base before any fork is made, and a measure that does not run makes none;
  a fork in which no candidate ran is reused by the next sweep and said as "reused" (only forks still at the base's
  generation); with a base that cannot be asked, one fork goes first. This adds one exec in the base before the
  forks (before, the same exec ran beside the candidates). **unit**; not yet live or timed.
- One exec per fork: mounts and guard read, the guard decided inside the sandbox, the measurement before the
  candidate (a measurement that cannot run stops there with the fork unused), the candidate, the measurement after.
- The base's reference measurement runs at the same time as the forks (one exec, which also lists its containers
  for the view). If the base cannot be measured, each fork's own before-measurement is the reference, and the
  result says so.
- Each verdict is written to the sweep record (which the comparison view reads) and sent as an MCP progress
  notification the moment it exists.
- Not timed: the timing run was cancelled by the coordinator (the old path is being deleted). Unit-tested, and run functionally (section 7).

### Per job: the ideal sequence, and what each call waits for

| Job | Calls | What each waits for and returns |
|---|---|---|
| S1 iterate | save; `railway_run` (or `curl` the preview) | run waits for the apply of the save, returns the output, exit code, DATA line. `railway_check` after a code-only edit: isolation fresh, the rest carried with their time, once `rlocal check --groups` exists |
| S2 verify a migration three ways | `railway_up`; `railway_status`; `railway_sweep`; `railway_down keep=` | status: READY with data and guard read. sweep: forks made, awaited, one exec each, verdicts. down keep: one call |
| S3 build across services | `railway_up`; `railway_status`; then per change: save, `railway_run`/`railway_status` | status returns FAILED with the lines the moment a build fails or a container crashes; `railway_up` again replaces the failed start |
| S4 ship | `railway_check fresh=true`; `railway_status` | the full proof once before the merge; status carries tree-follow state, preview and panel links |
| S5 debug | `railway_run` (reproduce); `railway_logs`; save; `railway_run` (confirm) | each one exec; the confirming run waits for the fix to be live |
| S6 review | `railway_status` or `railway_show` | panel link, previews, fork tree in one result |
| S7 resume | `railway_status`; `railway_up template=`; `railway_status` | first status lists templates from the platform (connection begun at server start); second returns READY. One call fewer needs a `resume` argument on `railway_up`: not built, see residuals |
| S8 local Docker | `railway_up`; `railway_status`; … | status waits on the job's exit file (was a 1 s loop capped at 15 s); nothing else changed |
| S9 try it 12 ways | `railway_up`; `railway_status`; `railway_sweep` (12 candidates); `railway_down keep=` | as S2 |

### Runs

| What | Before | After |
|---|---|---|
| Cold start, `railway_status` calls until READY | 11 calls | 1 call (by construction; not re-measured cold with the new code) |
| status / run / logs / show | see table | measured 20:37 UTC: 2.69 / 2.71, 2.69 / 2.53 / 2.89 s, 1 exec each |
| check, all probes | 20.5 s, 4 execs | measured 20:41 UTC: 19.0 s, 1 exec |
| save an edit, `railway_run` at once | answered "not yet the code you saved" | not measured on the old path (the re-measurement was cancelled 2026-12-05: that path is being deleted). On the workspace path, local target: 6.3 s, the rebuild (section 7) |
| sweep n=1 including making the fork | fork 7.0 s + status polling + sweep 34.3 s | not timed (cancelled, as above); run functionally in section 7 |

## 2. Design: every tool over one long-lived session per sandbox, plus the Files API

The platform already has what removes the 2.3 s floor: `/ws/exec` with channel reuse and pipelining
(`packages/tcp-proxy/handlers/ssh_listener/ws/exec_reuse.go`, `exec_pipeline.go`: one WebSocket, `exec_hello`
asking for `reuse` and `pipeline`, then one `init_exec` after another), resumable named sessions
(`SandboxSession`), `sandboxExecBatch` (1–100 commands, one session), and the Files API over SFTP on `/ws/files`.
This project opened a new session per call through the CLI. The client for these belongs in `src/` (the Backboard
owner is measuring the paths and writing the client note in `docs/speed/backboard.md`); `mcp/` must not hold a
second transport. What `mcp/` needs from that client is one interface, and `mcp/remote.ts` already funnels every
sandbox call through three functions (`shellIn`, `rlocalIn`, `execIn` via `containersIn`/`mountedIn`/`checkIn`),
so the change on this side is their body, not the tools.

### The interface `mcp/` needs (from `src/`)

```ts
interface SandboxChannel {
  /** One command on the open channel. Rejects only when the channel cannot be (re)opened. */
  exec(command: string, options?: { stdin?: Buffer; timeoutMs?: number; onOutput?: (text: string) => void }): Promise<{ exitCode: number | undefined; stdout: string; stderr: string; ms: number }>;
  /** Several commands sent together (pipelined on the socket, or one sandboxExecBatch). */
  batch(commands: string[], options?: { timeoutMs?: number; stopOnError?: boolean }): Promise<Array<{ exitCode: number; stdout: string; stderr: string; durationMs: number }>>;
  files: { read(path): Promise<Buffer>; write(path, data): Promise<void>; stat(path); list(path); rename(a, b); remove(path); mkdir(path) };
  /** A long-running subscription: lines of a file or command as they appear, until closed. */
  follow(command: string, onLine: (line: string) => void): { close(): void };
  close(): void;
}
function channelTo(box: Box): SandboxChannel; // one per sandbox per server process, opened on first use, reopened when dropped
```

One channel per sandbox and fork, kept by the server process (an MCP server lives as long as the conversation),
opened when `railway_up` first reaches the sandbox or on the first call, reopened on drop with the token renewed.

### Per tool over the channel

"Inside" is the time the command takes in the sandbox, measured today as (tool time − 2.3 s exec floor). "Channel"
is one request and its reply on the held-open stream, measured by the Backboard owner on this raildev: 316 ms per
message (geography: the gateway VM is in Amsterdam), 21.7 ms per request when pipelined; the token is needed only
at connect and the stream survives a Backboard reload. So each row below is inside + about 0.3 s here, and the 0.3 s
is the network path, not ours. One exec per call (part 1) is the state of the code today, not the end state: the
end state is one round trip per call on that stream, and `mcp/` reaches it by changing the bodies named below.

| Tool | Over the channel | Expected | The floor that remains |
|---|---|---|---|
| `railway_status`, nothing in flight | no request at all: a `follow` on the feed file (`tail -F` of `state.json`'s directory, or `inotifywait`) keeps the last document in memory; mounts and guard join the feed (asked of the feed owner) or are one pipelined `exec` | 0 s from the subscription; 0.3–0.6 s if mounts are asked for | the round trip |
| `railway_status`, waiting | the same subscription: READY, a crash or a failed build arrives as the feed line is written (today: a GET a second; the feed is written on an event or an up at once, and by a refresher every 10 s at rest since `94e32f8`, 2.5 s before it) | the event + 0 s | the refresher's interval, until the feed is written on events |
| `railway_run` | one `exec` of today's script; output streamed (`onOutput`) so a long command shows progress through MCP progress notifications | command + 0.4 s inside + 0.3 s round trip | the command; `docker exec` start; the round trip |
| `railway_logs` | one `exec`; with `follow`, a later call can return only what is new since the last | 0.5–0.6 s | `docker logs`; the round trip |
| `railway_check`, every probe | one `exec` of `rlocal check --json` | the check + 0.3 s | the check itself (`src/check.ts`) |
| `railway_check`, unchanged | no request when the feed carries mounts and guard; else one `exec` | 0–0.3 s | |
| `railway_env` | one `exec`; or a file read of what `rlocal up` already wrote, if it writes the masked variables | 1.0 s / 0.3 s | node starting inside, unless it becomes a file read; the round trip |
| `railway_show` | from the subscription | 0 s | none |
| `railway_sweep` | one channel per fork, the script as today; verdicts as each `exec` returns | slowest candidate + measure + 0.7 s | the candidate |
| `railway_fork`, `railway_save`, `railway_down`, `railway_up` (create) | platform GraphQL; unchanged | as today | platform |
| `railway_up` (existing sandbox), the follower's apply | Files API for what changed (or nothing, under the workspace design), then one `exec` | apply + transfer | build and start |

What this would change in `mcp/`: the bodies of `shellIn`/`execIn` callers in `mcp/remote.ts`; `settle` reads the
subscription instead of GET-polling; `psCache`/`mountedCache` become the subscription's last document. The tool
handlers, scripts, parsers and tests stay.

### What the current tools would need to become the agent's hands in the sandbox

Noted here only, not built (the workspace design is under review):

- File tools (read, write, edit by exact string, list, search) are the Files API plus one `exec` for search (`rg`
  is in the base image); each must take `fork=` like every tool today and resolve paths under the workspace root.
- `railway_run` today runs inside a service's container. A workspace command runs in the sandbox itself, in the
  repository; it needs a second place to run (an argument, or a second tool), a background mode with a log to read
  back, and streamed output.
- "Wait for the edit to be live" moves from the follower's status file to the watcher inside the sandbox: an edit
  tool's result should carry the rebuild it started, and `settle`'s `apply` kind should read that from the feed.
  `applyOf` in `mcp/remote.ts` is the single place that answers "is an edit on its way in" (marked `SEAM`).
- Results today name the sandbox and its data; they would also name branch, commit and uncommitted changes, read
  from the sandbox's own git.
- The instructions and skill (15,500 bytes, near full) would have to say that the workspace is the sandbox and the
  host's own file tools do not touch it. That is a rewrite of the method section, not an addition.

## 3. Residuals (what is left in `mcp/**`, by seconds)

| Item | Seconds | State |
|---|---|---|
| The exec floor under every sandbox call | 2.3 s per call today; 0.3 s on the held-open stream | One exec per call is today's state, not the end state. Part 2's channel replaces it once the workspace design's review has passed |
| `railway_check` with every probe | 16.5 s inside | `src/check.ts` owner. From here it is one exec |
| On-screen views refreshing: an exec about every 3 s while a view is open | no agent latency; load on Backboard | Should read the feed (`feedOf` exists). Needs the feed to carry enough for the canvas, or an adapter from feed services to container rows. Not built |
| Status/show at zero execs | 2.7 s | Needs mounts and the network guard in the feed (asked of the feed owner; relayed), or the DATA and PRODUCTION lines would have to say "not verified just now" |
| `railway_check` carrying unchanged probes | about 16 s per repeat check | Needs `rlocal check --groups` (asked; relayed) |
| Save-to-"applying" gap | up to 0.3 s after a save (the follower's debounce) a call can still miss the edit | Not pursued: the local follower goes away under `docs/design/workspace.md` |
| S7 in one call fewer | one model round trip | `railway_up resume=true` (start from this checkout's latest template). Not built |
| Local target: FAILED before `up` gives up | up to `up`'s own timeout | Local `rlocal up` owner; status already returns the moment the job exits |
| First call in a new server | up to 13 s token mint if the call arrives sooner than that after start | `src/raildev.ts` (a token cache across processes); the mint now starts at server start |

## 4. Decisions (decided 2026-12-05 by the coordinator; each has a test in `test/mcp.test.ts`, named "decision n")

1. **Check reuse: only probes whose inputs provably did not change, each labelled; isolation and data never.**
   The isolation probes run on every check, and the data and guard are read on every check. A reference, route or
   health probe may be carried from the last passing check only under the conditions in "The check that still
   stands", and each carried row says `[verified <time> UTC, not re-run]`. `fresh=true` runs everything.
   Consequence today: `rlocal check` cannot run one group alone, so nothing can be carried without skipping
   isolation, and **every `railway_check` runs every probe (19 s)**. The reuse path is built and off: `mcp/remote.ts` `canCheckGroups` returns false (marked `SEAM`) until
   `rlocal check` accepts `--groups Isolation` (asked of the check owner). The 2.65 s measured earlier was the first version, which
   skipped the isolation probes; it is withdrawn.
2. **READY at "Ready in": yes**, because that line is printed only after every service passed `up`'s own readiness
   wait. `upVerified` also refuses a report that holds any failure, and a Ready line that did not come from
   inside the sandbox.
3. **A start seen failing while it still retries: yes, as what was seen.** Two consecutive feed sightings end the
   wait. The first line stays `STARTING`; the result leads with `NOT COMING UP as of <time>: …`, both sighting
   times, "still retrying and has not given up: this is what was seen, not how it ended", and the lines. If the
   start then ends READY, that status says the earlier failure did not last.
4. **`railway_sweep` makes the forks it lacks: yes** (`forksToMake`).
5. **30-minute wait: yes, with progress notifications** (a line whenever the bring-up's step, the built or started
   services, or the forks' counts change), returning at once when the start ends either way, when a start is seen
   failing, and when a fork fails while others are still coming up.

## 5. Boundaries added, moved or crossed (for `docs/ARCHITECTURE.md`)

- `mcp/remote.ts` reads `src/state-feed.ts`'s public document over HTTPS (`feedOf`, `feedFailures`): `mcp/` now
  depends on the feed's `FeedDocument` type and `FEED_PATH`.
- `mcp/remote.ts` reads the follower's status through `following()` only (`applyOf`); it does not scan the tree.
- The scripts a sandbox is sent for a tool call are built and parsed in `mcp/fanout.ts` (pure); `mcp/remote.ts`
  sends them through `execIn` from `src/sandbox.ts`. `mcp/` holds no transport.
- `mcp/remote.ts` owns two new records under `.railway/local/mcp/`: `check-<fork|base>.json` (the last passing
  check) and, as before, `sweep.json` (now written per verdict).
- `callTool(name, input, notify?)` gained a third argument (MCP progress notifications).

## 6. For the scoreboard (`test/bench/**` owner)

- `statusUntil` passes `wait_seconds: 15`: drop it, and record the number of status calls (expected 1).
- `forkRound` calls fork, status, sweep. Add a round that calls only `railway_sweep` on a base with no forks.
- Add `railway_check` twice in the tools section (the second is the unchanged path) and `fresh: true` for the full one.
- Add a "save, then `railway_run` at once" row to iterate: the run must wait for the apply and read the new code.
- A crash-loop bring-up and a build-failure bring-up, timed from the failure inside to FAILED at the agent.

## 7. The workspace tools (design v5): what is built, and the contract assumed (2026-12-05)

Built beside the old tools, offered only when the server is started with `RAILWAY_MCP_WORKSPACE=1`. This section was
first written before the daemon existed; that is no longer the state. What is true now: the tools have been run
against the real daemon on local Docker (two subsections below, **live**), against a raildev sandbox over the held
connection (17 of 17, **live**, below), and from inside a sandbox on the daemon's `POST /up` (section 8.11, **live**).
The stand-in daemon (`test/mcp/daemon.ts`) is still what the unit tests run against; the "contract assumed" table
below is the reading it was built from, and where the real daemon differs the later sections say so.

Built (`mcp/workspace.ts`, `mcp/server.ts`):

- `railway_read` (several paths, line ranges), `railway_search` (context lines), `railway_list`, `railway_edit`
  (several exact replacements across files, delete, rename; all or none), `railway_write`; `railway_run` with
  `where`, `edits`, `check`, `once`, `rerun`, `name`. Each is one request and one reply.
- Every result's first line: sandbox name and id, fork, branch, generation, and whether it is live or building.
- The server remembers the hash of each file it last saw per workspace and sends it with an edit, so a change made
  since (through the other door, a terminal) is refused, never overwritten. A stale refusal does not update that
  memory: the agent must read the file again.
- The local-change note on `railway_run` and `railway_status` (workspace mode): a `git status` baseline at first
  use, compared again per call; names the files, says the sandbox did not see them, blocks nothing. Not yet on
  `railway_check` (its workspace path is not built).
- `railway_status` in workspace mode begins with the one instruction about the agent's home.
- Result words for keep-one (home moves, the new preview address, the base stays and how to remove it,
  `save data=true`) and for ship (the merge prediction; no merge on an unverified tree; confirmation), as pure
  functions with tests. `railway_open` and `railway_ship` are listed and answer that the attached client is not built.

Since built (each in the section named): the channel (`connectionTo`, this section, below); the tools from inside a
sandbox (8.2, 8.10, 8.11); the skill for the workspace model and its inside rewrite (8.9, 8.11); what changed from the
sandbox's own git (8.5, 8.10). Still not built: a sweep that edits each fork in its own call, and generations per
sweep row (8.8, S2).

### Contract assumed with the daemon (for the daemon owner to confirm or correct)

| Route | Request | Reply |
|---|---|---|
| `POST /read` | `{ files: [{ path, from?, to? }] }` | `{ where, files: [{ path, content?, hash?, lines?: { from, to, total }, error?: missing/binary/too-large/outside/directory, size? }] }` |
| `POST /edit` | `{ operations: [{ op: write/replace/delete/rename, path, content?, old?, new?, all?, to?, hash? }] }` | `{ where, ok, generation?, hashes?: { path: hash or null }, rebuilds?: [service], refused?: { index, path, reason: stale/no-match/many-matches/missing/exists/outside/binary, currentHash?, matches? } }` |
| `POST /search` | `{ pattern, globs?, context, max }` | `{ where, matches: [{ path, line, text, before, after }], truncated? }` |
| `POST /list` | `{ path }` or `{ glob }` | `{ where, entries: [{ path, type, size? }], truncated? }` |
| `POST /run` | `{ command?, in: { workspace: true } or { service }, edit?: { operations }, check?, once?, rerun?, name?, timeoutSec }` | `{ where, exitCode?, output, ranOn?, changedTo?, running?, unknown?, recorded?, edit?, buildFailed?: { generation, service, lines }, check?: { passed, failed, failures? } }` |

`where` is `{ sandbox?: { id, name? }, fork?, branch, generation, applied }`. File hashes are the first 16 hex
characters of the SHA-256 of the content (`hashOf`). Questions the stand-in answers by assumption: a whole-file
write over an existing file the caller never read is refused as stale (so a write cannot clobber unseen work);
`rebuilds` names the services the generation rebuilds; a `run` that carries an edit that is refused runs nothing.

Latency: measured in the subsections below (local Docker, and a raildev sandbox: read, search and list 0.38 to
0.62 s once the stream is open, against the Backboard owner's 316 ms for a bare round trip). The unit tests assert
one request per call.

### The local target against the real daemon (2026-12-05, after the daemon's commit 708c418)

For the local target the channel is the daemon on this machine, on its Unix socket (`requestServer` in
`src/apply-client.ts`, a pinned entry point; one request with its own id per call). `railway_up` in workspace mode
starts the daemon building by itself (`RLOCAL_WORKSPACE=1`). The first request waits for the daemon's record to
appear (it is listening a moment after `up` returns; the directory is watched, 15 s bound).

Measured once, live, on local Docker (launchpad copy, slice api; scratch script
`scratchpad/mcp/local-live.ts`, through `callTool`; one run, not a median), ten of ten steps as expected:

| Step | Time | What came back |
|---|---|---|
| `railway_status` (one call, from `railway_up` to READY) | 8.9 s | the home line first, then READY |
| `railway_list` (first call; includes waiting for the daemon to listen) | 0.83 s | entries |
| `railway_search` (pattern, glob, context) | 0.05 s | matches with context |
| `railway_read` (two files, one a range) | 0.05 s | both |
| `railway_edit` (one replacement in the api's source) | 0.17 s | "generation 2. Rebuilding api" |
| `railway_run` in the api container, sent at once after the edit | 6.3 s | exit 0 "on generation 2", and the grep found the edit: the wait is the rebuild |
| `railway_run` in the workspace with an edit and `check` in the same call | 7.3 s | exit 0 on generation 3, "Check: all 8 passed, on the same generation" |
| `railway_write` (new file) | 0.24 s | written on disk |
| `railway_edit`, two operations, the second not matching | 0.55 s | "NOTHING WAS CHANGED (all or none): operation 2 of 2"; the first file unchanged on disk |

The floor for the file tools here is the daemon's own work (tens of ms); for a run after an edit it is the rebuild
(6.3 s for this api, the loop owner's number). Not exercised live: `once`/`rerun`, a named long run (the daemon
does not keep one yet), a stale-hash refusal by a second writer, and anything on a sandbox (no held connection yet).

### Two writers on one daemon, and the check, live on local Docker (2026-12-05)

One run each (`scratchpad/mcp/local-two.ts`, `local-check.ts`; launchpad copy, slice api), every step as expected:

- Writer A is the MCP server; writer B is a second channel straight to the daemon's socket. A reads; B reads and
  edits (applied, generation 2); A's edit from the hash it saw is refused ("NOTHING WAS CHANGED … changed since you
  last read it") and the file on disk is B's. B's request resent with the same id returns the kept reply, same
  generation, and the change is on disk once. A reads again and its edit lands on top of B's.
- A native write on disk (an editor, the other door's own tools), then A's edit from its old hash: refused; the
  native write survives.
- A `railway_run` through A then sees everyone's changes and names the generation: 7 of 7 steps.
- `railway_check` sent at once after an edit: 6.8 s (the rebuild), first line "In local …, generation 2 (live).
  The check below ran on generation 2.", then "Wiring: all n checks passed". With a build that fails the check
  answers "NOT CHECKED: generation n failed to build" with the lines (unit test; not run live).

### Fork, sweep and keep in workspace mode against the old fork machinery (functional run, raildev slot, 2026-12-05)

One run (`scratchpad/mcp/fork-live.ts`; a small sandbox, api on a forked db, two small forks; a functional run, so
the times are what it took, not a timing), 8 of 8 steps as expected:

| Step | Took | Result |
|---|---|---|
| `railway_status`, one call from `railway_up` to READY | 344 s (the cold build on a 1 vCPU sandbox) | home line first, then READY. One call, where the old loop made 11 |
| `railway_sweep`, one call with two candidates and no forks | 106 s in all; the candidates themselves "all at once in 15.1 s (27.2 s of runs)" | "2 forks were made by this call"; a verdict per fork with its numbers (both FAIL: the candidates fail on the real duplicate handles, which is the fixture's point) |
| `railway_down keep=sweep-1` | 1.2 s | "Kept sweep-1 … Home is now sweep-1", the new preview address, "the address you had open … is the base", the other fork deleted and "not exported as branches: these forks were made the old way", "It cannot be removed on its own yet" |
| `railway_status` naming no fork | 3.6 s | describes fork sweep-1 |
| `railway_run` naming no fork / `fork="base"` | 4.0 s / 3.2 s | ran in sweep-1 / ran in the base |

What the v5 shapes cannot say on forks made the old way, and do not: a branch per fork, generations per sweep
row, what was exported, removing the base alone. Sandbox 4aa004c5 (inherited earlier) and everything this run
created were destroyed by id and checked gone.

### The six tools against a raildev sandbox over the held connection (functional run, 2026-12-05)

For a sandbox the channel is `connectionTo` (`src/connection.ts`, pinned entry point; `mcp/remote.ts` `daemonOf`).
One run in a functional slot (`scratchpad/mcp/sbx-live.ts`; one small sandbox, 1 vCPU, api on a forked db, brought
up by `railway_up` in workspace mode), 17 of 17 steps as expected. A functional run: the times are what each call
took once or three times, not medians of a timing run.

| Call | Took | Result |
|---|---|---|
| `railway_status`, one call from `railway_up` to READY | 75 s | READY |
| `railway_search` (pattern, glob, context), three times | 4.3 s (opens the stream), 0.44 s, 0.62 s | "In sandbox 8b85f791, branch launchpad-da73, generation 1 (live)." and the matches |
| `railway_read`, two files, one a range, three times | 0.87, 0.55, 0.43 s | both files |
| `railway_list` | 0.39 s | entries |
| `railway_edit`, one replacement in the api's source | 1.9 s | "generation 2 (generation 1 is live; 2 is building) … Rebuilding api" |
| `railway_run` in the api container, sent at once | 70 s | "exit 0, on generation 2", and it found the edit: the wait is the rebuild on 1 vCPU |
| `railway_run` in the workspace, carrying an edit and `check`, one call | 36 s | "exit 0, on generation 3 (your edit made it; the build was waited for)", "Check: all n passed" |
| `railway_edit`, two operations, the second not matching | 0.38 s | "NOTHING WAS CHANGED (all or none): operation 2 of 2"; a search then finds the first file unchanged |
| `railway_check` | 11.9 s | "The check below ran on generation 3." then all probes passed |

The file on this machine was not touched by any of it (checked on disk). Read, search, list and the refusal are one
round trip each: 0.38–0.62 s here against the connection owner's 328 ms median for a bare round trip; the rest is
the daemon's work and this process. The edit's 1.9 s is the daemon's flush before it answers; not broken down.

What a result shows when the sandbox holds no repository (brought up the old way): the first line says "no branch
(this sandbox holds no git repository: its work is not being exported)" instead of an empty branch name. The
sandbox in this run had one (`branch launchpad-da73`). Still old wording in this mode, to go with the skill rewrite:
`railway_status`'s "your working tree is synced in on every railway_up" line.

## 8. Any sandbox by name, the tools from inside, open, ship, changes (2026-12-05, second MCP agent)

Each claim below is marked: **unit** (a named test under `npm test`, run), **live** (run on raildev or local Docker, with
the run named), **read** (read in the code), or **not run**.

### 8.1 Any sandbox of the environment, by name or id (`mcp/sandboxes.ts`)

- `sandbox=` on `railway_read`, `_search`, `_list`, `_edit`, `_write`, `_run`, `_status`, `_check`, `_open` and `_ship`
  names any running sandbox of the environment by the platform's `Sandbox.name`, its id, or the start of its id
  (four characters or more; a start that fits several is refused with the candidates). It is looked up with one
  `liveSandboxes` query (kept two seconds, shared by calls made together), not in this checkout's record. **unit**
  (`test/mcp/sandboxes.test.ts`, six tests).
- The environment is: `RLOCAL_RAILWAY_ENVIRONMENT`, else the recorded sandbox's (the record outlives the sandbox),
  else the one a template here was saved in (`remote.environmentOf`). A directory with none of these cannot name a
  sandbox, and says how to fix that. **read**. The link record (`.railway/local/link.json`) is not consulted yet.
- The workspace inside a sandbox this checkout did not start is read from that sandbox's own seed record
  (`attachByName`, `/work/.rlocal/seed.json`), so a sandbox of another project in the same environment is reached.
  The lookup is kept per sandbox id and is given 8 s in a listing, after which `/work/<this project's slug>` is used
  (8.11 has the times). **unit** (`test/mcp/sandboxes.test.ts`, "projectDirOf"), **live** (run 8).
- `railway_status` with nothing running for this checkout (no sandbox recorded, or it is gone; on the local target,
  nothing running here or no Docker) ends with the environment's sandboxes: one line each with name and id, lineage
  (`sourceSandboxId`, the whole line for a fork of a fork, "gone" for a source that no longer runs), and what its
  own daemon said to one `/state` request each, all sent together: branch, generation, live or building or failed,
  preparing with its step, sealed, closing. A sandbox whose daemon does not answer in 12 s is listed with why.
- `railway_status sandbox=<name>` describes one: home or not, the where line, lineage, what it is doing, what
  changed (8.5), its addresses, and how to call it.
- `railway_check sandbox=<name>` passes the barrier (`/wait`), then asks that sandbox's own daemon for the check
  (`/run` with `check: true`): the summary and the failures, not the per-probe view, because this checkout has no
  plan of a sandbox it did not start.
- What the server remembers of files it has seen is kept per sandbox id, however the sandbox was named, and per
  caller (a call relayed from inside a sandbox never carries a hash a thread on this machine saw).
- A name that is not running: when this checkout knew it, when it is a whole id, or when the platform holds a
  capture or save of a sandbox of that name (`listCaptures`), the refusal says it is gone, which disk is held, until
  when, how its last snapshot step ended, and that its data is gone (unless the disk was saved with data); then the
  call that carries on: `railway_up target="sandbox" resume="<name>"`. **unit** for the words. `resume=` is passed
  to the sandbox client's own resume (`RLOCAL_RESUME`); that path is **not run** here.
- `sandbox=` on the other tools (`namedArguments`): `railway_logs`, `railway_env` and `railway_show` read any
  sandbox of the environment; `railway_save`, `railway_fork`, `railway_sweep` and `railway_down` take the base or a
  fork of this checkout by name, and for a sandbox this checkout did not start they refuse with the call that makes
  it this checkout's (`railway_up target="sandbox" resume="<name>"`), because each of them changes the checkout's
  record. **unit** (`test/mcp/sandboxes.test.ts`, "namedArguments"), **live** (8.11).

### 8.2 The tools from inside a sandbox (`mcp/inside.ts`, `mcp/uplink.ts`)

What is real:

- The same server decides, per call, whether it leaves the sandbox it runs in (`travels`): home tools stay (the
  local daemon on its socket, exactly the local target's path); a call with `fork=`, a `sandbox=` that is not this
  sandbox, and `railway_fork`, `_sweep`, `_save`, `_down`, `_up`, `_ship`, `_open` go up. **unit**.
- What goes up is `{ tool, arguments }`; the attached client runs `callTool` with it for its own checkout, as that
  caller, and the result comes back whole. So a tool means one thing from either home. One message up per call
  (**unit**: counted), then the client's one request to the fork's daemon.
- With no client attached a relayed tool answers, without throwing: "No client is attached on your machine; this
  needs it. Your work here is safe on this sandbox's disk and is not yet in your repository." Home tools still
  work. A client that goes away mid-call: "whether it was carried out is not known". Two clients on one sandbox: one
  answers; when it leaves, the other takes over. **unit**, against the real carrier process on a real Unix socket.
- `railway_status` inside: with a client attached it is the client's answer (it is how an agent waits for forks and
  a sweep), beginning "Your workspace is this sandbox …: edit it with your own file tools and shell"; with none it
  is home's own answer and says forks are not shown. The hand-over note is shown once.
- The door-B server attaches itself as the client when `railway_status` or `railway_open` reaches the sandbox, and
  detaches on `railway_down destroy=true`.

What is a stand-in (and out of place: `docs/ARCHITECTURE.md` section 10, M1): **the carrier**. The design sends the
request up the stream the client already holds to the daemon. The daemon cannot send a request up yet, so
`mcp/uplink.ts` runs in the sandbox on a second exec stream that this server opens through the SDK handle
(`sdkSandbox`), listening on `/work/.rlocal/uplink.sock`. The cost is the same kind (one message each way). To
replace it:

- **Daemon owner:** `POST /up { tool, arguments }` on the daemon's socket: forwarded up the held stream as a line
  `{ "up": { id, tool, arguments } }` by the relay, answered when the client writes `{ id, result }`; 503 with
  `{ noClient: true }` when no stream is attached; `{ gone: true }` when the stream ends first. Then `sendUp` in
  `mcp/inside.ts` becomes one `requestServer` call.
- **Sandbox client owner:** done (`Connection.serve`, commit `9d56a83`). `attachRelay` already registers the
  handler on the held connection: route `/tool`, body `{ tool, arguments }`, reply the tool's result (**read**; nothing
  has arrived on it, because the daemon has no `/up` yet). So what the daemon's `POST /up` should carry for the
  tools is `{ route: "/tool", body: { tool, arguments } }`, answering with the client's `{ status, reply }`, and 501
  when no client serves. When it exists, `sendUp` becomes one `requestServer(stateDir, "/up", …)` and `mcp/uplink.ts`,
  `serveUp` and the `sdkSandbox` import are deleted.

### 8.3 `railway_open` (`mcp/open.ts`)

One exec in the sandbox, idempotent, each step reported: the `/root/.profile` guard as its first line; a login
`sh` that runs and which agent CLIs it finds; this server's dependency installed beside it (`npm install
--omit=dev` in `/opt/rlocal`) and a check that the server loads there; registration with Claude Code in the sandbox
(`claude mcp add-json --scope user railway-dev …`, with `RAILWAY_MCP_INSIDE`, the sandbox's name and its workspace
as the server's directory); the hand-over note at `/work/.rlocal/handover.md` (what the calling agent passed as
`note`, what changed from the sandbox's git, the last passing check); whether T3's server is already on the disk.
The result gives the exact SSH target (`ssh.railway-develop.com`, port 2222, `sbx:<environment>:<sandbox>`: the
spike's measurement, raildev only) and an `~/.ssh/config` stanza for a dialog that will not take colons.

Manual, and said in the result: an SSH key registered with the Railway account; adding the SSH environment in
T3 Code's own dialog; opening the folder; signing the agent in. Not built: starting T3's server ahead of the
host (it is the app's own launcher script), the door process that outlives the conversation, the pairing link,
marking dead environments. Not run by anyone: the desktop app adding the environment; a real agent session
inside finding the registered server.

### 8.4 `railway_ship`, the client half (`mcp/ship.ts`, `mcp/server.ts` `toolShip`)

- A `railway_check` of a sandbox is run by that sandbox's daemon (`/run` with `check: true`), from the laptop or from
  inside, and the daemon records what passed: commit, tree, generation, and the uncommitted paths (`/git` returns it).
  This server tells the daemon nothing about what passed. `.railway/local/mcp/verified-<id8>.json` is a copy of the
  daemon's record, read only when the sandbox cannot be asked, and the answer then says so (884e9f9). **unit**.
- Whether the probes run is the daemon's decision (2f2f619): asked again at a generation and commit it has verified,
  it answers from its record, and the result says which it was ("NOT RUN AGAIN: ... verified at <time> at generation
  N", or "Every probe was RUN NOW"). `again: true` is sent only when the caller passed `fresh=true`. The check request
  carries no command, since a command in the same request makes the daemon run every probe. **unit**; not yet live.
- `railway_ship` refuses, with the way forward, when there is no such record, when the check proved uncommitted work
  (not a commit), when the code moved since, or when the base is unknown. **unit**.
- Then one export by rlocal's own exporter (`sandboxExport`), then the person's git (`mcp/ship.ts`, 30 tests named
  `W23:` on real scratch repositories, **unit**): the commit must be in the repository with the verified tree; a
  non-forced push to the branch; with `merge=true` the target is fetched into a throwaway ref, the merged tree is
  predicted with `git merge-tree --write-tree`, and a difference or a conflict is refused naming the paths; a merge
  is pinned to the target head seen at the prediction (`--force-with-lease`), so a push that lands in between stops
  it; the person's HEAD, branch, index, files, refs and hooks are untouched; the three statements after a merge.
- Confirmation: through door B the host's approval of the tool call (as the design says). Relayed from inside a
  sandbox nothing can ask yet, so nothing merges and the pull request's address is given.
- Needs a real hosting repository, **not run**: `gh pr create`, `gh pr merge --match-head-commit` (run against a
  stand-in only), protected branches, the compare address opening. On the `gh` path the site pins the head, not the
  base (the review's r1): the target is re-read just before asking and the record is reported after; the lease push
  is exact and is used when no pull request is open.
- **Not run end to end:** `railway_ship` against a sandbox (check, record, export, push in one flow).

### 8.5 What changed, from the sandbox's git (`mcp/changes.ts`)

Branch, HEAD and its tree, the base (the seed's recorded head), commits since, uncommitted changes, the stat and
optionally the diff: one `/run` in the workspace, parsed. `railway_status` carries the summary line for home and for
a named sandbox; the app's sandbox strip shows branch, commit, commits and uncommitted count in place of "synced"
(`mcp/app/DESIGN.md`). No checkout on this machine is read for it. **unit**.

The stand-in (M3): `/run` waits behind the build barrier and has no answer while the newest generation has failed
to build, which is exactly when a person wants to see what changed. **Asked of the daemon owner:** a read-only
`POST /git { diff?, paths?, diffBytes? }` outside the barrier, replying `{ where, branch, head, tree, base?,
commits, uncommitted, stat, diff? }`. The dashboard panel's Changes tab is the feed's (`src/state-feed.ts`), not
this layer's: it still shows what the old path computed from the local checkout.

### 8.6 A refused edit helps the retry

Seen in the probe's first real thread: two all-or-none refusals before a multi-file edit landed. A replacement
refused as not found now says which operation of how many, that the others were not applied and the whole call is
to be sent again, and shows the nearest actual text of the file with line numbers, where it first differs from
`old`, or that it differs only in whitespace; one refused as matching several times gives the lines. **unit** (two
tests in `test/mcp/tools.test.ts`; the copied lines are checked to match exactly once). It costs a second request
(`/read`) on the refusal path only (M4); **asked of the daemon owner:** `refused.near` in the `/edit` reply.

Wording taken from the probe's passing round: the instructions now say an edit is rebuilt by itself and that
`railway_run` and `railway_check` wait for it (the probe's sentence; the product had no such line). One Sonnet
thread is the evidence; nothing was changed in the skill (4 bytes of room).

### 8.7 Needed from other owners

| From | What | Why |
|---|---|---|
| Daemon | `POST /up` and the relay printing upward lines (8.2) | removes the second stream |
| Daemon | `POST /git` outside the barrier (8.5) | changes while a build fails; no run directories for a read |
| Daemon | the check run by the daemon records `{ generation, head, tree, clean }` and `/state` returns it | the verified commit belongs to the sandbox, not a checkout (8.4) |
| Daemon | `refused.near` on `/edit` (8.6) | one round trip on a refusal |
| Daemon | `where.sandbox.name`, or nothing: the name is added here from the platform | fine as is |
| Sandbox client | `Connection.serve(handler)` (8.2) | removes `sdkSandbox` from `mcp/` |
| Sandbox client | a live run of resume (`chooseResume`, commit `7871e5c`, reported built and unit tested, not run live): `railway_up resume=<name>` passes the name through as `RLOCAL_RESUME` | S7's second and third cases through the tools are unproven until then |
| Sandbox client | what a fork made on the workspace path is, as facts the tools can read: its branch, whether its work is exported, whether it was destroyed with `discard`; removing the base alone | keep-one's result still says "made the old way" and cannot say which branches are in the repository |
| Sandbox client | `rlocal sandbox open`: the door process (port forward, attached client) that outlives a conversation; an SSH key registered for the account | 8.3's "not built" |
| Sandbox client | the project directory of a sandbox (its manifest) readable without knowing the slug | `sandbox=` across projects of one environment |
| Feed | the changes document computed from the sandbox's git | the panel's Changes tab |

### 8.8 The nine stories: what each still needs from the tools, per door

"Tools" means this layer. Rewritten 2026-12-06 after runs 7 to 9 (8.11). A line is here only if something is
missing or unproven; what is proven live is in 8.11.

| Story | Door B (home on the person's machine) | Door A (home in the base sandbox) |
|---|---|---|
| S1 iterate | Works with the six tools (section 7). After an edit the result names the files of the local copy that are now old, and status lists them (8.11). Missing: the closing line "your work is on `rlocal-<id8>/<branch>`" is said only by keep and ship, not by a plain session's end. | The server is registered inside by `railway_open` and Claude Code there reports it connected (live). The skill served inside teaches the inside method (`mcp/skill-inside.ts`, live). Unproven: a real agent session inside using the tools; the hand-over note shown in a real thread; the host's server registered with the daemon by `railway_open` (it registers one it finds running; none ran in run 9, and open does not start it). |
| S2 migration three ways | Fork, sweep, keep run and keep says which deleted forks are in the repository as branches (live). Missing: no generation per sweep row; no per-fork edit inside the sweep call (`railway_edit fork=`, one call per fork); `save data=true` is not an argument. | The same calls relayed (live: fork, read, search, edit, run, keep). A relayed `railway_ship` loses its reply because the export closes every connection (client owner: `sandboxExport`'s `disconnectAll`); `reattachRelays` restores the relay after it, the reply is still lost. After keep the kept fork has no attached client until status or open reaches it. |
| S3 build | Works. Missing: `railway_logs` does not pass the barrier or name a generation. | As S1. |
| S4 ship | Check records, ship refuses or pushes and merges (8.4). Unproven end to end against a hosting site; `pr` and `merge` through `gh` not run for real. "Production is behind" is not in status. | Relayed; cannot confirm a merge (no door process to ask), so it stops at the pull request's address; and the lost reply above. |
| S5 debug | Works with run, logs, edit, check; `railway_logs sandbox=` and `railway_env sandbox=` read any sandbox (8.11). As S3 for logs. | As S1; its own shell on the data is the host's. |
| S6 review | Status and the strip show branch, commit, counts (8.5). The diff is not drawn in the app; the panel's Changes tab is the feed's. | The host's own diff view; nothing needed from the tools. |
| S7 resume | Still running: status lists it and `sandbox=` reaches it from a checkout with no record (live). Idled out: the tools say gone, which capture is held, and `railway_up resume=<name>` hands the name to the client's resume. Unproven: any of resume's three cases run through the tools; the status after a resume saying which case applied. | Missing: `railway_open` after a resume has not been run. |
| S8 local, no Railway file | Works on the daemon's socket (section 7). | Not applicable: one machine. |
| S9 twelve ways | As S2. Calls to different forks are independent requests on separate connections; twelve at once not timed. | As S2; twelve relayed calls share one stream up; not timed beyond two forks. |
| Hand-over (G10) | B then A: `railway_open` prepares, registers and leaves the note (live, 63 s first, 6 s again). A then B: any thread reaches the sandbox by name and reads the other's edits; a stale edit is refused (live). | Unproven: the host application actually attached while a door-B thread edits. |

### 8.9 From the probe's Haiku thread (2026-12-06): whitespace in `old`, and the page a person opens

Read in `test/probe/runs/haiku-local-r1-1.trace.jsonl`: all seven refused edits were `railway_run` calls carrying
one replacement in `apps/api/src/index.ts` whose `old` was the file's text indented two spaces deeper on every line
(six) or on some lines (one). None was stale, a fragment, or a line-ending difference.

- **A whitespace-only mismatch is applied when it is certain** (`whitespaceMatch`, `settleEdit` in
  `mcp/workspace.ts`): every line of `old` equals the file's once leading and trailing whitespace is ignored, in
  exactly one place, and the indentation differs by one constant amount (or only at line ends). The edit is sent
  again with the file's own text as `old`, `new` shifted by the same amount, and the hash of the file as just read,
  so it is still compare-and-replace and all or none; the result says which operation, which lines and what was
  shifted. Two places, a fragment of a line, tabs against spaces, uneven shifts, or a `new` that cannot be shifted:
  refused as before, with the nearest text. **unit**: six of the seven real inputs land on the real file and put
  the new lines at the file's indentation; the seventh is refused; a file that changes between the refusal's read
  and the retry is refused as stale. Cost on this path: refusal, read, edit (three requests instead of the
  model's three turns). **Asked of the daemon owner:** do this inside `/edit` (it has the file), reporting
  `corrected: [{ index, from, to, how }]`; then it is one request.
- **Not built:** a line range with a content hash as an alternative to exact text. The trace does not ask for it
  (no refusal was about anything but indentation); it would be a second way to say the same edit.
- **`railway_check` requests pages** (`mcp/pages.ts`): after the wiring check, each public service's root and every
  path given in the new `pages` argument (`"/u/ada"`, or `"web:/u/ada"`), requested from this machine at the
  preview addresses, no redirect followed. A 5xx or no answer leads the result ("A PAGE A PERSON WOULD OPEN FAILS
  …") and makes it an error even when every probe passed; a 404 is listed, not failed. With only roots requested
  the result says how to name a page. Sandbox target only (the local check already requests routes through the
  router). **unit**, with the thread's own case (profile page 500, API 200). Not derived from changed files: that
  would be a guess about routing.
- **What the router saw** is rendered when a reply carries it and not otherwise: `seen: { generation, errors:
  [{ service?, method?, path, status, count }] }` on `/wait` and `/run` replies becomes "REQUESTS FAILED on
  generation n, by the sandbox's own router's count: GET web /u/ada answered 500 (3 times)". **Asked of the daemon
  owner** (it is not sent today): the router's 5xx by route since the live generation was applied.
- The skill's step 5 now reads "Verify the page a person would open, not only the API behind it: give
  `railway_check` its path in `pages`" (15,483 of 15,500 bytes).

### 8.10 The stand-ins that are gone (2026-12-06, after the daemon's `1e24f75` and the client's `9d56a83`)

Sections 8.2, 8.4, 8.5 and 8.7 above were written before these landed; where they differ, this is what is true now.

- **The relay's carrier is the designed one.** Inside: `sendUp` is one `POST /up { route: "/tool", body: { tool,
  arguments }, timeoutSec: 3600 }` to the local daemon; 503 `noClient` (and a client's 501) is "No client is
  attached…", 502 `gone` is "whether it was carried out is not known". Outside: `attachRelay` sets
  `connectionTo(target).serve(answerUp(…))`. `mcp/uplink.ts`, `serveUp`, the second exec stream and the `sdkSandbox`
  import are deleted. `railway_status` inside asks the daemon's `/state` for `clients` to know whether a client is
  attached. **unit** (`test/mcp/inside.test.ts`, against a function that answers as the daemon's `up` does; the
  daemon's and the connection's own halves are tested by their owners).
- **No timer (M5 is gone, client commit `ad386fc`):** a `Connection` keeps its stream open while a handler is set,
  so `holdRelay` serves, asks `/state` once to be attached at once, and on detach clears the handler and calls
  `disconnect(target)`. **unit** (`test/mcp/inside.test.ts`, "holdRelay"), **live** (8.11: the base daemon's
  `clients` is 0 after the detach and a relayed call answers "No client is attached" in 103 ms).
- **What changed** is the daemon's `POST /git` (outside the barrier, so it answers during a build and after a failed
  one). `changesOf` is that one request; the shell script and its parser are deleted.
- **The verified record:** the daemon records it when it runs the check (`/run` with `check`: `railway_run
  check=true`, `railway_check sandbox=<name>`) and `/git` returns it. `railway_check` on home still runs `rlocal
  check` by exec for the per-probe view, which the daemon does not see, so this server still keeps its own record for
  that case; `railway_ship` takes the newer of the two (M2). One owner needs the daemon's check to return the probes.
- Still asked of the daemon owner: `refused.near` and the whitespace-only match inside `/edit` (M4); `seen` (the
  router's 5xx by route on the live generation) on `/wait` and `/run` replies.

### 8.11 Live on raildev (2026-12-06, third MCP agent): what ran, and every number

All from `test/mcp/inside-live.ts` (one raildev slot, one small sandbox and two small forks, everything destroyed and
checked gone), report `test/reports/tools-from-inside.json`. A time is the wall time of one tool call as the harness
saw it, from the call to its result, one sample unless a list is given; nothing here is a bench. "Client ms" is the
same call's time in the door-B server's trace (`RAILWAY_MCP_TRACE`), so inside minus client is what the relay adds.

| Run | Commit | Result | What it was for |
|---|---|---|---|
| 5 | `cf9efeb` | crashed in the harness after the door-B legs | first live pass of: listing from a checkout with no record, check by name, pages, the shifted edit, open's prepare |
| 6 | `cf9efeb` | died: Backboard restarted under it (another owner's saves) | nothing counted; the leftover sandbox was destroyed by hand and checked gone |
| 7 | `e6b45f9` | PASS 38 of 38 | first live proof of the tools from inside on `POST /up` and `Connection.serve`, with no timer |
| 8 | `e5cbf89` | 55 of 57 | `sandbox=` on the other tools, the inside skill, the relay's numbers; two failures, both mine (below) |
| 9 | `2b0ff8b` | PASS 63 of 63 (813 s) | the two fixes, open by name, keep-one's export sentence, the local copy's lines, the edited region, open's line about the host's server. Started with `RLOCAL_AUTO_TEMPLATE=off`: a first attempt from the automatic template failed in the client's seed step (client owner's, reported) and was stopped |

**Proven live** (run 8 unless said):

- **Any sandbox from a checkout with no record.** `railway_status` lists the environment's sandboxes with name,
  branch, generation and state: 11.0 s (49 s in run 7, before the project-directory lookup was bounded at 8 s).
  `railway_status sandbox=<name>` 4.2 s; `railway_read` by name 0.97 s; `railway_search` 0.61 s; `railway_edit` by id
  prefix 16.3 s (the daemon's `/edit` while it starts a build: daemon owner's); `railway_run` by name 131.5 s and
  `railway_check` by name 86.8 s (both wait for a build); a name nobody has is refused with what is running, 1.0 s.
- **The project directory by the sandbox's own record** (`attachByName`): 5.8 to 6.2 s the first time for a sandbox,
  1.7 s after (measured apart from the harness with a scratch script, three samples; the first includes minting the
  connection). It is why the listing is bounded.
- **`sandbox=` on the other tools.** `railway_show` 1.4 s; `railway_fork`, `_save`, `_down` on a sandbox the checkout
  did not start refused in 56 ms with the way in, nothing made; `railway_logs sandbox=<own name>` 4.1 s.
  `railway_logs` and `railway_env` on a sandbox the checkout did not start FAILED in run 8 ("No project selected":
  the platform CLI was given no project); fixed in `e3ae573` (`execBox`), and in run 9 both pass from the checkout with no record: logs 2.9 s, env 5.8 s (21 variables, secrets masked inside the sandbox).
- **The hand-over.** A door-B edit made from what it read before a write inside the sandbox is refused, never merged
  (18.7 s while a build runs: daemon owner's); door B reads the other's change on its next read (0.61 s).
- **The shifted edit** (8.9): applied to the file's own text and said so, 25.2 s for refusal, read and edit while
  building. **Pages:** `railway_check pages=` requested the root and a named page at the preview address; the 404 was
  listed, not failed; 25.4 s.
- **`railway_open`:** 63.2 s the first time (the dependency install is most of it), 6.4 s again with everything in
  place. The sandbox's Claude Code is 2.1.314; `claude mcp add-json` takes `-s/--scope` as used; `claude mcp get`
  there reports the server connected. Run 9: 17.3 s first, 5.3 s again, and by name from the checkout with no record 16.5 s (the workspace found from the sandbox's own record). With no host's server running the result says NOT DONE for registering it with the daemon (`POST /host`) and to call again once the environment is added; the registering itself, with a host's server running, is **unit** for its words only and not run live (the server is started by door A's stand-in, not by open).
- **From inside the base sandbox** (the same server started there): the skill it serves is the inside rewrite
  (15,460 bytes); a home read is the local daemon's, 37, 120 and 66 ms, a home search 147 ms; `railway_fork` of two
  13.8 s to accept, 292 s until status shows both ready; then, through the relay:

  | Call from inside, on fork in-1 | Inside ms | Client ms | Relay adds |
  |---|---|---|---|
  | first `railway_read` (opens the stream to the fork) | 4874 | 3517 | 1357 |
  | `railway_read` again, three times | 1834, 1972, 3474 | 784, 791, 858 | 1050, 1181, 2616 |
  | `railway_search` | 938 | 534 | 404 |
  | `railway_edit` | 3834 | 3379 | 455 |
  | `railway_run` (waits for the build) | 59870 | not separated | |
  | `railway_down keep=in-1` | 12217 | not separated | |

  So a relayed call costs 0.4 to 1.4 s over the same call made on the person's machine, once 2.6 s; one stream up,
  one message each way. The spread is not explained: four samples.
- **Detach.** After the door-B server detaches, the base daemon's `/state` shows 0 clients; `railway_read fork=`
  answers "No client is attached on your machine" in 103 ms and `railway_fork` in 7 ms; home tools still answer
  (52 ms); status answers for home and says forks are not shown (2.6 s).
- **Keep one.** The deleted fork's work was exported first: `refs/remotes/rlocal-b8c0bf7d/launchpad-a4a1-in-2` was
  in the checkout after run 8 (read with git). Run 9 asserts it: the result says the deleted fork's work is in the repository as its branch, and `refs/remotes/rlocal-229a57a3/launchpad-1e0a-in-2` is there; 11.3 s.
- **The local copy and the edited region** (run 9). An edit made from the checkout that holds the file ends "On this machine apps/api/src/index.ts is now OLD: the copy here is the code as it was when the sandbox was created, and nothing updates it. From here on read it with railway_read or railway_search, not from disk."; `railway_status` from that checkout lists the file (3.3 s). The same edit's result shows the region as the file now stands (`--- apps/api/src/index.ts, lines 5-12 ---` with numbered lines), from the daemon's `after` in the `/edit` reply: no second request. Nothing is refused and nothing on the machine is written (**unit**: the file on disk is byte-identical after).
- **Run 9's times for the same calls** (one sample each; run 8's are above): listing 7.9 s; edit by id prefix 2.4 s and the shifted edit 1.9 s (16.3 s and 25.2 s in run 8, before the daemon's `26f5844`); pages check 12.5 s; home reads from inside 24, 10, 16 ms, search 86 ms; relayed first read 8955 (client 7781), again 1888, 1779, 1739 (client 784, 764, 721: the relay adds 1.0 to 1.1 s), search 734 (407), edit 4145 (3804), run 100.3 s, keep 11.3 s.

**Not proven live:** a real agent session inside a sandbox using the tools; the host application attached while a
door-B thread edits; `railway_ship` end to end (and relayed, its reply is lost: `sandboxExport` closes every
connection, client owner); resume through the tools; a sandbox of another project reached by name (the lookup is
proven, on a sandbox of the same project); twelve forks.

### 8.12 Door-B gaps from the stories, the edit contract, copies, and S8 (2026-12-06)

Commits `1dea65d`, `b1d6342`, `cb457d6`, `2850922`, `f1ab050`, `034f8e8`, `d657d4f`, `5527531` (`7d0a000` is
withdrawn by `2850922`). Each item: what it is, and how it is known. Where 8.8 says "missing" for one of these,
this section is what is true now. "Unit" names a test in `test/mcp/tools.test.ts` unless another file is named.
Live: see "Seen live" below the table (two runs on 2026-12-06; the by-name and from-inside legs were not in them).

| Item | What the tools do now | Known by |
|---|---|---|
| Sweep, n ways in one call (S2, S9) | `candidates` may be name -> `{ edits, command }`: the edits are made in that candidate's own fork through its daemon, its build barrier is passed, then the command runs. A refused edit or a failed build is that row's ERROR and nothing runs there. Every row says "on generation n (its edit: paths)". Each edit carries the hash of the file in the base as the agent read it: a fork is a copy, so it is that fork's hash. | **unit** "railway_sweep: candidates as names, as commands, or as { edits, command } per fork…" |
| Save with data | Not added: `railway_save` already saves the disk with a copy-on-write fork of every data volume. | **read** |
| Logs behind the barrier (S3, S5) | `railway_logs` asks the daemon's `/wait` first (300 s bound; not during a bring-up) and its first line names the generation the lines belong to; a failed or unfinished build says the lines are NOT the latest edit's. | **unit** "railway_logs after the barrier…" |
| Resume (S7) | `railway_status` after a start that was a resume says which of the three cases the client took, in the client's own words. A gone sandbox's refusal names a save WITH its data and the call that brings the data back (`template=`), which `resume=` does not. | **unit** "S7 and S1 words…", "resume from the tools' side…" |
| Where the work is (S1) | `railway_down destroy=true` and `fork=<label>` end with the branch of the person's repository that holds the work, or that it could not be verified. | **unit** (same test) |
| Production behind (S4) | `railway_status` says whether the remote's default branch, as last fetched, has the verified commit, the same tree, or neither; a check that passed on uncommitted changes is always behind. Nothing is fetched. | **unit** "S4: production against the verified commit…" |
| `/host` from `railway_open` | One `POST /host { pid, providers: ["claude"] }` when the prepare finds the host's server running. | **unit** "railway_open's call to the daemon…"; not run live by this layer |
| Relayed ship | `reattachRelays` removed (it dropped the stream the reply travels on). | **read**; the client's **unit** in `test/export.test.ts` |
| The hash on an edit is the caller's (decisions `edit-hash-from-the-caller`, `copy-settle-2` 6, `long-think-2` 6) | `railway_read` prints `(N lines, hash H)`, 16 hex, the whole file's; the daemon compares it exactly (no prefix). Every edit item REQUIRES `hash` (schema); a write needs one only over a file that exists. An edit with none is refused in the server before anything is sent. The server attaches nothing and reads nothing to get one. A success prints each changed file's new hash, so a chain needs no read. A refusal prints the daemon's own `message` as given (plus this server's tool names) and never a hash, in words or in data: the same call sent again, or with anything the refusal printed, cannot apply. | **unit** "edit-hash-from-the-caller…" (same call four times: one write); the stand-in words refusals with the daemon's `refusalMessage` |
| A fork asked about from inside | `railway_status fork=` relayed from the base begins "Your workspace is still the sandbox you are in… What follows is ANOTHER sandbox". | **unit** for the words; the branch by **read** |
| In-VM addresses | To an agent inside, status, check and fork give `http://<service>.localhost` and say the public addresses are the person's. | **unit** "from inside a sandbox…"; the address by **read** |
| Home, read at run time (decision `copy-settle`) | `selfOf` reads the sandbox's own identity on every call: `RAILWAY_SANDBOX_ID` (the platform's), else `sandbox` in `/work/.rlocal/seed.json`. The registered `RAILWAY_MCP_INSIDE` means only "inside". Hazard: neither present or settled yet, and the registered (base's) id is used. | **unit** `test/mcp/inside.test.ts` "this server knows which sandbox it is in…" |
| A copy opened for a host (decisions `copy-settle-2`, `copy-identity`) | `railway_open` removes nothing of a host's state and writes no mark; the daemon owns it. For a fork, a start from a template and a resume from a held disk it says what the disk carries, that every copy is a NEW environment to the host, that the settle of a carried turn is not proven for any host (seen once, from outside, with a stand-in), and prints `/state` `carried` (`unsettled[].why`, `failed`, `claimed: false`) as given. `railway_fork` asked from inside says the fork carries the asking turn. | **unit** "railway_open on a copy removes nothing…" |
| Login files | One marked block first in `/root/.profile`, and in `.bash_profile` or `.bash_login` when a login bash reads one instead: the daemon owner's settle line (`settleShellLine`), `IS_SANDBOX=1`, `T3CODE_SERVER_BROWSER_SANDBOX=0`, the guard. | **unit** "railway_open's login-file lines…" (dash -l and bash -l, six scratch homes). Which files the image has: not read |
| Counted session on open (decision `long-think`) | `railway_open` asks the daemon's `/state`; when the session is not running, or no daemon answers, it starts it through the client's `startSession` and waits until the daemon says it runs; the result says "running", "started now", or NOT DONE with why (and then "NOT ready to be opened"). `railway_fork`: each copy's session is started by the client's bring-up. | **unit** "railway_open makes sure the sandbox's counted session runs…"; the fork flow by **read** (`src/sandbox.ts` `bringUp`) |
| S8: a service on its deployed image | For a project read from a linked environment (no Railway file): `railway_up`, local `railway_status` and an edit's result say which service runs the DEPLOYED IMAGE, the directory taken for its code and how sure that is, and the exact call (`railway_up … tree={"api":"apps/api"}`). Two directories that fit are listed, not chosen between. `railway_up` takes `tree`. Not for a sandbox: this server's sandbox path needs a Railway file. | **unit** "S8, a project read from a linked environment…" (the core's `mapTrees` on a scratch directory); the hook into live results by **read** only |
| S8: "No workspace daemon" | Cause, by **read**: at `a4651cf` the local daemon left when rlocal's own source changed under it (other agents saving `src/`), and nothing restarted it; `9950aa0` makes it replace itself. `railway_status` reads Docker, so it said READY meanwhile. The answer now says the services may still run and that `railway_up` brings the daemon back without restarting what has not changed. | **read** (`git show a4651cf:src/cli.ts`); **unit** "the local daemon not answering…" for the words |

Crossings added to `MCP_ENTRY_POINTS`: `startSession` (src/connection.ts), `mapTrees` (src/link.ts),
`settleShellLine` (src/settle.ts).

#### Seen live (2026-12-06, `test/mcp/inside-live.ts` without `MCP_LIVE_FULL`, report `test/reports/tools-from-inside.json`)

Two runs, each one small sandbox (1 vCPU / 2 GB asked, 2,259 MB reported) and two small forks, `RLOCAL_AUTO_TEMPLATE=off`,
beside three other owners' sandboxes. Run 1 at `c0906ce`: 33 of 42. Run 2 at `8823bb0`: **38 of 42** in 882 s; every
sandbox destroyed by id and verified gone both times. Times are one sample each, taken under load, and are not
comparisons: beside each is this Mac's 1-minute load, and the sandbox's own CPU pressure (avg10) and steal over the
last sampling window (read in the sandbox at most every 45 s). The report has them per step.

| Item | Seen (run 2 unless said) | Time, load, sandbox CPU pressure / steal |
|---|---|---|
| A waiting status on a start that went quiet (`843dc70`) | Run 1: the first `railway_status` returned "gone quiet" at 377 s, STARTING, right after the start's own "built in 5m2s" and "Start" lines. Cause: the silence was taken from the client's "nothing from … for 301 s" line, whose counter had not restarted at those lines. Fixed in `8823bb0` (silence is what the log proves: since the first line of the trailing run). Run 2: one `railway_status` waited to READY, no quiet return. | 280.5 s to READY; load 12.4; 58 % / n/a |
| Logs by name, from a checkout with no record | The api's log of a sandbox that checkout did not start. | 6.7 s; 11.9; 58 % |
| The hash on an edit is the caller's | Read, then an edit carrying the read's hash, applied; the shifted edit applied at the file's own indentation; the result shows the region as it stands. | read 0.7 s, edit 1.3 s; 11.9; 58 % |
| Old files on this machine | The edit's result and the next `railway_status` name the file that is now old here. | status 5.6 s; 11.7; 58 % |
| `railway_run` behind the build barrier | The command saw the edit's generation. | 45.3 s (the build); 8.6; 80 % / 34.5 % |
| Logs behind the barrier (S3, S5) | `railway_logs` called at once after an edit waited for the build and named the edit's generation. | 64.0 s; 13.6; 71 % / 32.7 % |
| Sweep, an edit per candidate (S2, S9) | Two forks made, each edited and built, the command run in each, each row one generation past the base; each fork holds only its own edit, the base neither. | 297.5 s; 6.9; 29 % / 9.2 % |
| Where the work is (S1) | Run 1: the branch named did NOT hold the uncommitted edit (it was at the seed commit); the edit was in `refs/rlocal/<id8>/wip/<branch>`. The words were wrong for uncommitted work; fixed in `8823bb0` (the result names the snapshot ref beside the branch). Run 2: fork and base, the snapshot ref named holds the edit (read with git). | down fork 12.8 s and 13.3 s, destroy 11.1 s; 7 to 7.4 |
| Pages under a check; production behind (S4) | The named page and the service's root requested at the preview address, a 404 listed; status then says production is behind what was verified. | check 21.0 s, status 5.4 s; 9.1; 54 % / 5.7 % |
| `railway_open` | Prepared in one exec: login-file lines, the server loads inside, registered with the agent CLI, hand-over note; with no host's server running, "nothing was registered" is said. After a resume by name it prepares that sandbox. | 21.9 s first, 14.4 s after the resume; 9.7 and 8.1; 54 % and 70 % |
| Resume, case 1 (S7) | `railway_up resume=<name>` from the checkout with no record: status says RESUMED, still running, the same sandbox; the other thread's edits are there. | status 33.8 s; 8; 70 % / 10.4 % |
| Resume when gone (S7, cases 2 and 3) | **FAILED both runs**, 4 checks: the client refused in 1 s with "Nothing named <name> can be resumed … the platform holds no capture or save of one, and this repository holds no branch it exported". The repository did hold its branch: by read of `chooseResume` (src/sandbox.ts) and the refs in the run's checkout, the sweep's two forks had each exported their own copy of the base's branch, so three refs end in `/<name>` and the refs case, which wants exactly one, answers "nothing". Why no capture was listed was not looked into. Not this layer's code. | refusal 8.5 s; 8.6 |

As of run 2 (run 3, below, ran them): not exercised live by this layer (the legs are behind `MCP_LIVE_FULL=1`, which was not run): everything by name except
logs (status, read, edit, run, check with the "Wiring:" line, pages and `fresh` by name, the fork refusal), a second
`railway_open` and open by name, and all the tools from inside (the relay, forks from inside, keep-one, the inside
words). Not exercised at all: the unreachable-sandbox words, the daemon's `orphanedTurns` and `homeFit`, the door's
port record, a copy opened for a host. The feed is rewritten every 10 s at rest now, not 2.5 s (`94e32f8`).

`railway_open` now starts the server it registers and waits for `initialize` and `tools/list` inside the prepare exec
(`bc5cae6`). Measured: 306 ms for the asking, one sample, on a laptop under load (load about 8), with the dependency
present. In a sandbox: not measured; the result prints the time on every open ("N tools, X s for the asking"), so the
next live open records it. A tree that does not start costs that, a removal, one `npm install` and a second asking;
the bounds are 20 s of silence and 60 s for each asking. Not exercised live: the reinstall, the stale registration.

**Run 3, the full run (`MCP_LIVE_FULL=1`, at `f347164`, automatic template off; report `test/reports/tools-from-inside.json`):
86 of 88 in 1,753 s; five sandboxes made, all destroyed by id and gone from the platform's list.** One sample each;
load on this machine 4.6 to 20.3, the sandbox's CPU pressure (avg10) 20 to 86 %, steal 6 to 19 % where it was read.

| Leg | Seen | Time; load; pressure / steal |
|---|---|---|
| Start, small, api on a forked db | READY | 442.1 s; 5.2; 77 % / not read |
| By name from a checkout with no record | status 0.9 s, read 0.8 s, edit 1.0 s; run 90.0 s (it waits for the edit's build); check 50.9 s; logs 15.5 s; env 6.0 s; fork, save and down refused in 56 ms | 5.5 to 7.6; 66 to 86 % / 6 to 19 % |
| The listing with no local record | **FAILED**: at 8.3 s the result said "The environment's sandboxes were not listed: asking took more than 8 s". True, and useless: the bound sat at the time the listing took in run 9 (7.9 s). Since fixed: the platform's own list is given when the bound passes, each sandbox said to be not asked | 8.3 s; 5.5; 77 % |
| `railway_show` by name | **FAILED on the harness's own line**: the result led with the daemon's `loop.blocks` sentence ("held by 1 slow call of its own … docker ps 1.1 s"), as `90c1b35` makes it, and the harness anchored the next line at the start. The harness is fixed | 1.4 s; 6.9; 66 % / 6 % |
| Sweep, two candidates, each an edit | forks made, edited, built, run; each row one generation past the base | 314.4 s; 6.2; 30 % / 9 % |
| `railway_open`, first | "this server starts there and answered initialize and tools/list (19 tools, 1.4 s for the asking) (its dependency was installed)"; registered; note written | 19.9 s in all; 9.3; 56 % / 7 % |
| `railway_open` again, by name, after a resume | everything in place | 6.5 s, 6.3 s, 6.3 s; 9.5 to 20.1 |
| Resume, still running | RESUMED, the same sandbox | status 33.7 s; 20.3; 61 % / 8 % |
| From inside: home | answered by the local daemon | reads 42, 6, 7 ms |
| From inside: a fork, through the relay | read 8.3 s the first time, then 1.9, 1.9, 1.8 s; search 0.8 s; edit 0.8 s; run 44.8 s (waits for the build); keep-one 13.0 s. The same calls on the client: read 6.6 s then about 0.75 s; search 0.4 s; edit 0.5 s. So the relay adds about 1.1 s to a read and 0.35 s to a search or an edit | 12 calls answered by the relay |
| Down, destroy | deleted with its fork; the branch and the snapshot ref named, and both are in the checkout | 14.3 s; 8.6 |
| Resume when gone, after a sweep's forks (`a43b2b3` is in this tree) | **PASSED** (failed in runs 1 and 2): RESUMED from the exported branch, case 3 of 3; a new sandbox; the uncommitted edit back | status 161.2 s; 4.6; 20 % |
| `railway_open` on the resumed sandbox | prepared | 23.2 s |

Seen live for the first time: the open probe (`bc5cae6`) in a sandbox, one sample, 1.4 s with a fresh install; the
`loop.blocks` sentence (`90c1b35`), twice; everything by name, the second open, open by name, and the tools from inside.
Still not seen live: `orphanedTurns`, `homeFit`, the lock words, a quiet start (none returned in this run), the
unreachable-sandbox words, the probe's reinstall and stale registration, the fork-by-name refusal in its own words
(from a checkout that did not start the sandbox the older refusal answers first), the door's port record.

**Run 4, the full run again (at `b939f97`, automatic template off): 88 of 88 in 2,018 s; five sandboxes, all destroyed
by id and gone from the platform's list.** One sample each; load 4.4 to 14.4, sandbox CPU pressure 24 to 93 %, steal up
to 24 %. Start to READY 310.4 s. The listing with no local record came back at 23.3 s with the platform's list only
("what each sandbox is doing … was not read, because asking them took more than 8 s"), the harness asked again as an
agent would, and the second answer had every row: 48.0 s for the two. That the first answer took 23 s when the
listing's own bound is 8 s was not looked into: the rest of that status took the time. Check by name 66.7 s.
`railway_open` first: 32.3 s in all, "19 tools, 1.8 s for the asking (its dependency was installed)"; again 10.2 s.
From inside: home reads 45, 16, 15 ms; a fork read through the relay about 2.25 s against about 0.79 s on the client.
Resume when gone: case 3 again, status 301.2 s. NOT shown by this run, because the report keeps only the first 300
characters of a passing result: the building line on up and status and status's new wait, the "Not in this sandbox"
line of a check by name, the home floor's words. Their code ran; their words were not captured.

**Run 5, the full run with the words added since run 4 (at `9551b09`, automatic template off): 101 of 102 in 1,554 s;
five sandboxes, all destroyed by id, the run's save deleted and not listed afterwards; slot released.** Machine load
5.0 before and 4.2 after (up to 14.5 during), memory 56 % free; in the sandbox CPU pressure avg60 47 to 82, steal 3 to
20 %. The one failure is the harness's own: its new home-floor leg registers a stand-in host with the daemon, the
registration lasts the sandbox's lifetime, so the later status from inside rightly began with the TOO SMALL line and the
check was anchored to the first character (anchor loosened after the run; not run again). What the new checks showed,
live: an edit's result ends with the building line (generation 4 building, addresses still answer 3); `railway_up`
while it builds gives the per-service line from `/state.services` ("api is at 3, railway-storage is at 4. api still
answers the OLD code"); one waiting status waited 51.6 s for that build and did not say READY of the generation before;
a check by name lists web and unfurl as "Not in this sandbox" and fails nothing for them; the home floor leads
`railway_open` on a small sandbox with a host registered, in the daemon's words; `railway_save` (38.7 s) ends with "IS
listed now. Tell the person: saved and listed", and the platform's list read afterwards agrees. Not better: the status
of a checkout with no record still gave its first answer at 23.2 s against the listing's 8 s bound (the listing itself
was then given late and asked again); the time is in that status before the listing's clock starts, and is not found yet.

**Run 6, the full run with a leg for whose save and whose sandbox (at `7cb4234`, automatic template off): 115 of 118
in 2,191 s; six sandboxes, all destroyed by id, the three saves of the run deleted and none listed afterwards; slot
released.** Machine load 6.3 before and 7.2 after, memory 57 to 62 % free; in the sandbox steal 2 to 38 %. The new leg
(two checkouts, a sandbox and a save each, one environment), live: the save's result says it is on this checkout's
record as its own; with its sandbox destroyed, the third checkout's status LEADS "YOUR WORK WAS SAVED as … from this
checkout's sandbox launchpad-5fa4 (this checkout was on main at d10ec854): come back to it with railway_up …
template=…"; its own save is listed first as "saved from THIS checkout's sandbox", the first checkout's after it as
"saved from another checkout or machine", and the way back names its own; `railway_plan` lists the same. A status by
name of the other checkout's sandbox begins "launchpad-5fa4 (d20fbc06) was made from another checkout or machine, not
by this one", in both directions, and of its own sandbox does not. Three failures. Two are the harness's: its anchor
for that sentence did not allow the id the tools print after the name (the words were right; anchor fixed after the
run). One is the tools': the status of a checkout with no record now answers at 8.3 s (23.2 s in run 5: the 15 s was
the building line's question waiting for a local daemon after the answer was written, removed in `699a780`), with the
platform's list only and "railway_status again asks"; asked again at once it was handed the same late words, because
the answer shared between askers for 10 s was the late one. Fixed after the run, unit only: the answer kept is the
asking still going (`keepAsking`). The check from inside that failed in run 5 passed with the loosened anchor.

**Where a listing's 8 s went (read, and timed without reaching a sandbox, load about 6).** The platform's list of
sandboxes is one query: 0.53, 0.54, 0.55 s. Per sandbox, in series (across sandboxes in parallel): the platform's
list asked again (`attachByName`, 0.5 s, now `attachById`), one Files API read of the sandbox's seed record (its own
bound was 8 s, the listing's whole time; now 3 s), then the connection and `/state` (now 4 s); a sandbox that does not
answer in its 7 s is a row that says so. On a server that has just started, the token is the wait: `raildev token`
took 13.4 s. **That is raildev's local CLI, a developer tool's path and not the product's (a person's client holds a
token already): it is never counted against a product number**, and a listing that runs out of time behind it says
that the server is still obtaining its token and to ask again. Each listing's own timings (token and target, the
list, per sandbox the locating read and the daemon's answer) are in the trace when `RAILWAY_MCP_TRACE` is set.

Cost removed: an edit is one request again (no read inside the call). Cost added, by design: `railway_logs` waits
for a build in flight; `railway_open` makes one `/state` request, and a session start when there is none; on the
local target of a project with no Railway file, an edit's result loads the plan once more to say what runs.

## The old path's share in `mcp/` is deleted (2026-12-06, branch `cutover/delete-tools`)

Decision workspace-is-the-only-path, stage 3. Everything above that speaks of a follower, of `applyOf`, of the
"your working tree is synced in" line or of a "Sync working tree" stage describes code that is gone: `mcp/` no
longer imports `src/watch.ts`, the old words file and the old skill are deleted, and the stage between a
sandbox's creation and the start inside it is "Prepare sandbox". The `0` escape (`workspaceMode()`) is still
read, until the client's and the daemon's shares are deleted. **Unit** only; no live run on this branch.

## The dev loop's fields, said by the tools (2026-12-06, branch `cutover/delete-tools`)

Built to the names the daemon owner fixed for stage 1 (`/state` `modes` and `lastLive`, `/edit` `modes`, `POST /dev`);
the daemon side is on its own branch, so every claim here is **unit**, against stand-in replies.

- `railway_edit` / `railway_write`: `structuredContent.modes` is the daemon's object as given, and the result says
  per touched service whether the edit goes to a dev server, a restart or a build. Without `modes` the words are as
  they were.
- `railway_status`: after the state, one block "How each service takes an edit" with each service's mode, its
  command, the daemon's `chosen` sentence, a failed dev server with its lines, and what the last edit made live
  with no build said of itself. `structuredContent.modes` and `.lastLive` carry the objects. It costs no request:
  it is read from the `/state` reply the status already asks for. A reload seen is "live"; the block says it is not
  a check.
- A `buildFailed` whose first line is the daemon's "…'s dev server failed after …" leads with that line in run,
  check, logs and a sweep's row, in place of "failed to build".
- `railway_run service=<name> dev=<command | "image" | "auto">` sets, forbids or clears a dev command: one `/dev`
  request, nothing run, no file written; a fall-back is said whole with the lines given.
- A run on a generation made live with no build says what the dev loop said of it (`lastLive.synced[name].said`,
  from the `/run` reply itself, no added request), and only when `lastLive.generation` is the generation the run
  was on. Not done: the check's and the logs' wait (`/wait`) does not say it. Stage 2's `promotion` is not built on.

## The production gate, said by the tools (2026-12-06, same branch; stage 2 names)

Against the daemon owner's built names (`promotion`, `/state` `production`, `lastLive` on `/wait`); **unit** only,
with stand-in replies.

- `railway_check` (and `railway_run check=true`): when the reply carries `promotion`, it is said before the probes
  as the check's own step, with its time and, per service, the production image and whether it was built now or
  reused; what passed is said to be verified on those images. `structuredContent.promotion` is the daemon's object.
- A promotion that failed is `NOT CHECKED`, in the daemon's sentence with its lines, never "Wiring: 1 of 1 checks
  FAILED": no verdict is drawn and the result is an error.
- `railway_status`: one line on where the production image stands against the live generation (built, a build in
  flight, built by itself after the quiet period, or waiting for a check), with the daemon's `why` (the 1-CPU rule)
  and a failed production build with its lines. From the `/state` the status already asks for.
- The `/wait` path: a check's lead and the logs' first line say a no-build sync as a run does, only when
  `lastLive.generation` is the applied generation.
- `/dev` not served: a 404 (a daemon with no dev mode) and a 423 (the workspace not open) each say what to do next.
- Not built: `verified.images` is not yet said outside a check's own result (status and ship name no images).

## An edit answers for its own generation (2026-12-06, branch `edit-confirms`)

The S1 board's largest share was `railway_status` called after each edit (about 4 s a turn, 37 to 41 s of ten
edits) while the edit itself was live in about 1 s. On a laptop nobody asks for status after a save.

- `railway_edit` and `railway_write` send `confirm: true` with the one `/edit` request and read the reply's own
  `lastLive` (when its generation is the edit's) or `buildFailed`. No second request and no exec is made by the
  tools. **Unit**, against a stand-in reply: whether the daemon waits and returns these on `/edit` is the daemon
  owner's to confirm (asked; not answered when this was written), and until it does the result is as it was.
- The result says per service "live, reload seen in N ms", "live, restarted", "live, served on the next request",
  or "NOT CONFIRMED live (the file may not be one the server loads)"; a dev server that broke leads with "THE EDIT
  IS SAVED BUT NOT LIVE" and its lines. `structuredContent.edit` is `live`, `unconfirmed`, `failed` or `building`,
  and `.live` holds the per-service rows.
- The last line, after every note: when everything is confirmed live, that no status call is needed. An edit that
  starts a build returns at once and ends, as before, with the line that the generation is building and what waits.
- The skill's step after an edit reads the edit's result; status is for starts, builds and failures.

## The edit's wait, what detection found, and a status that waited (2026-12-06, branch `edit-wait`)

Unit only: nothing here has run against a daemon. The daemon's side is on branch `devloop-launch`; the names below are the ones its owner gave.

- `railway_edit` and `railway_write` send `/edit` with `wait: true` (the daemon's name; `confirm` is gone). The reply's `lastLive` is the edit's when its generation is the reply's **or a later one**; an older one is not, and nothing is claimed live.
- Two more ways a service says it is live: `installed` (dependencies installed in the dev container, restarted; the production image is rebuilt before a check) and `pre-deploy run` (run to its end; no reload is waited for).
- `building: true`: the call did not wait, and the result ends with the line that says what waits for the build. `timedOut: true`: the result says the edit was still being made live when the wait ran out, and that run, check and one status call wait for it. `structuredContent.edit` is then `"syncing"`.
- `railway_status` read `lastLive` before it waited for a generation in hand, so a status that waited carried the record of the generation before. It now reads `/state` again after the wait and replaces both the sentence and `structuredContent.lastLive` (`withFreshLastLive`).
- Status shows, under each service, what detection found (`modes[svc].found`): launch's answer or its sentence when it gave none, the declared start command, and each candidate with its rule, who proposed it, how it reloads, which was chosen, and for a rejected one why, its exit code and its last three lines. Env names in launch's answer are not shown there.
- Setting a dev command (`railway_run service=<name> dev=<command>`) reads the `/dev` reply's own top-level `mode`, `command`, `chosen` and `found` when `modes` has no row for the service, and shows the same found lines.

## The `0` escape is deleted, and production is refused on every path (2026-12-06, branch `mcp-no-escape`)

**Read**, then **unit**; nothing here was run against a platform.

The hole, as an independent reader found it, and it was there: `backendRefusal` returned nothing when the server was
not in workspace mode, so a server started with `RAILWAY_MCP_WORKSPACE=0` and without `RLOCAL_SANDBOX_TARGET=raildev`
went through `connect` to `useTarget("railway")`, and its commands in a sandbox were then the production CLI's
`sandbox exec` against whatever `sandbox.json` recorded. Reading further found the same hole one step wider: the
client's CLI is the production one until it is aimed, and four of this server's reads in a sandbox (the look, the
mounts, the full feed, the save made inside) called the client's exec without connecting first. In workspace mode they
were kept from it only by their callers.

What is so now:

- `workspaceMode()` is gone from `mcp/`, and every arm that was only for its `false`. A server started with
  `RAILWAY_MCP_WORKSPACE=0` refuses every tool: "Nothing was done: RAILWAY_MCP_WORKSPACE=0 asks for the old way of
  working …, which the server no longer has. … Unset RAILWAY_MCP_WORKSPACE and start the server again."
- `backendRefusal` depends on the backend only. `connect` refuses, then aims the client at raildev by name; it is the
  only `useTarget` call in `mcp/`.
- The client's exec is called in one place, `execIn` in `mcp/remote.ts`, which connects first. A server that is not on
  raildev therefore cannot spawn it.
- A test pins all of that in the source of every file of `mcp/` (the one `useTarget("raildev")`, the one guarded call,
  no spawn of the CLI, no command built for production, no mode switch).
- Gone with it: `checkStands`, and `reuseOf`, `canCheckGroups` and `ALWAYS_FRESH`, which only it used (carrying part of
  an earlier check into a new one was never switched on: every check ran every probe); the plain mode's list of twelve
  tools; the tests of each. The server the sandbox runs inside itself is no longer given `RAILWAY_MCP_WORKSPACE=1`.

## Faults from three live loop runs (2026-12-07, branch `loop-faults`)

From `test/reports/loop-debug.json`, `loop-build.json` and `loop-iterate.json` (commit 9298cbf). Everything below is
**unit**; none of it has been run against a sandbox.

- **A request to a route.** In the debug loop the model asked for the failing page three ways from the api's container
  (curl, node's `fetch`, node's `http` module); curl is not in that image and the other two did not connect, so it
  never saw its 500. `railway_run` now looks at a command that ran in a service and printed that it did not get there
  (no such program, connection refused, fetch failed): when it is a request to localhost, the same request is made
  again from the sandbox itself, where curl is, at the service's in-VM address (`http://<key>.localhost:<router port>`),
  and the result says so and gives the command. curl keeps what it was given; the node forms become one `curl -s -i`
  GET; a request with a method or body is given as a command, not run. A request that got there is untouched, and the
  project is not read for it. Not shown live: that `curl` at that address answers from the sandbox's own shell is the
  skill's existing claim for an agent inside, and was not run again here.
- **"api: Queued" beside "Exited 1".** The start had said api failed in deploy, and the row was read between two tries
  (the container up for a moment, health starting), so its label was the one for a service waiting its turn. A row the
  failure names now reads Crashed, Pre-deploy failed or Build failed.
- **"NOT RUN" cut short.** The line that begins NOT RUN now carries what failed, the first line of why (whole) and what
  to do; a failed pre-deploy command is called that, not a failed build. The daemon refuses a command in ANY service
  while a generation is failed (the debug loop's `psql` in db was refused for api's migration): that is the daemon's
  barrier, said in the line, not changed here.
- **The daemon's seventh way, "not loaded"** (a file no running service loads): its sentence is shown as given, and it
  does not make an edit "NOT CONFIRMED".
- **The bring-up view back at "creating" at 637 s** (iterate): read, not fixed. A view stops asking once it is ready
  (211 s). The frame at 637 s has the same first result as at 42 s, which is what a frame shows when the host mounts it
  again (the thread was scrolled or redrawn): the original railway_up result, "creating". Being "starting" again it
  asks for status after 3 s; 666 s is 637 + 25 + 3, the view's 25 s limit for one answer and one more try, so its first
  question was not answered while the agent's check was in flight. Second round: a first result that is old is shown
  as old ("as of") and asked again at once, and why the host did not answer in 25 s is found.

## The view back at "creating": why, and what was built (2026-12-07, branch `view-asof`)

**Read** and **unit**; not run in a host.

- The server does not put a status call behind a check: `railway_status`, `railway_check` and the workspace tools
  never take the queue (`alone` in `callTool`). What a view's status call did wait for is one look inside the sandbox,
  which is an exec there: once the start has ended, the look is asked fresh (up to 20 s, and the mounts another 20 s
  when they were last read more than 15 s before). A sandbox building its production images for a check answers an
  exec slowly, and the view gives one answer 25 s. That is the read explanation of 637 s to 666 s; no trace of that
  call was kept, so it is not proven.
- Built: a view's look is bounded (`viewLook`, 6 s). Past the bound the view is answered from what this server last
  read in the sandbox (`snapshot` with `kept`: the containers and mounts as last read, nothing asked now), while the
  look goes on for the next call. With nothing read there yet, the look is waited for as before.
- Built, in the view: a result the host hands a frame that is more than 30 s old is one it kept from an earlier
  mount. It is titled "Snapshot, as of <time>", nothing in it spins, and the server is asked again at once, whatever
  phase the old result says (before, a remounted frame showed its first result as current and asked after 3 s).
- Status says, under a service, what the daemon is doing for it while an edit is being made live there
  (`modes[svc].doing`: "RIGHT NOW: … (since …)"). Not in the view: a view stops asking once the slice is ready, and an
  edit is made live after that, so there is no call of the view's to carry it. `plan` in `/state` is not shown.


## A check and a status are one exchange with the daemon each (2026-12-07, branch `fewer-exchanges`)

From `docs/speed/loop.md`, "Bring-up: where ask → running and checked goes" (rows 4a, 4c, 4d, 4e and item 5). Every
claim below is **unit** or **read** unless it says live; the before/after on a large sandbox is not run yet.

What the daemon's replies carry now (`src/workspace-server.ts`, the `/run` reply for a check and `/state`; nothing in
`promote()`, seal or `applyMode` is touched):

- `/run` with `check` and `look: "containers"`: after the verdict the daemon takes that look on its machine
  (`lookNamed`, `runLook`: async, 10 s at most, never throws) and returns what it printed as `look`. The look is
  asked for by NAME. The command is the daemon's own (`src/docker.ts` `LOOKS`), and the MCP server's exec asks the
  same text, taken from there (`mcp/fanout.ts`), so the two pictures have one source. A name the daemon does not know
  is refused in words and nothing is run (ruled by the coordinator, on the daemon owner's view: `/state` is a read,
  served while sealed, and must not be a second `/run`).
- `/run` with `check`: `git` (the repository's facts and the check's standing, as `/git` gives them, read after the
  record is written), `unchangedMs` (for how long what runs had been what the check saw: since the generation went
  live, the last promotion ended, or the daemon started), and `checkMs` (what the whole check took in the daemon when
  the probes were run; beside `check`, not in it, so what is recorded is unchanged).
- `/state` asked with `look: "containers"` and `git: true`: the same two beside the state.
- `src/check.ts`: every row carries `ms`, when its answer was in, counted from the check's start. Rows of one batch
  (the references share probe containers) end together, so the split it gives is by batch. Measurement only: nothing
  about the probes is changed.

What the tools do with it:

| Tool | Before | Now |
|---|---|---|
| `railway_check`, this checkout's sandbox | `/wait`, `/run`, an exec (the look), `/git`, then the pages | `/run`; the pages beside it when that is safe, else after it |
| `railway_check`, a sandbox by name or from inside the home | `/wait`, `/run`, then the pages | `/run`, then the pages |
| `railway_status`, the agent's call | an exec (the look), `/git`, `/state`, `/state` | `/state` |

- A failed generation is NOT CHECKED in the words `/wait`'s answer drew before (`notChecked`), now from the `/run`
  reply's own `buildFailed`. The request's bound is the barrier's 15 minutes plus the check's ten.
- A daemon from before this sends no `look` and no `git`: the exec and `/git` are made as before. A look that was cut
  is not used. `structuredContent.lookedBy` says `daemon` or `exec` on a check and a status.
- A status keeps the exec where the daemon cannot answer: a start is still running, the daemon is from before this, or
  it did not answer in 4 s (`STATE_LOOK_MS`); in the last case the result says so in a line. A view never asks the
  daemon this way.
- Pages beside the check (written before `beside` merged; see the note after this item). Not always, by design: a check of a sandbox in dev mode restarts its services on their
  production images, the router holds nothing during that, and a page asked into the restart would be counted by the
  router as a failure nobody caused. So they go out early only when this server last saw that sandbox end a check on
  production, no call that can change it has been made through this server since, and that was under 5 minutes ago
  (`onProduction`). An early answer stands only by the daemon's word (`standingPages`): `unchangedMs` longer than the
  whole wait, no promotion in the reply, every page answered below 500 by the checked generation (the router's
  `X-Rlocal-Generation`). Anything else is asked again after the verdict, as before. `structuredContent.pagesAsked`
  says which. So the pages' 1.5 s overlap the probes on a second check; on the check after an edit they cannot,
  because the stack they must be asked of does not exist until the promotion ends.
  After `beside` (main f97604d): a check no longer restarts anything. It starts a production set beside the dev
  servers and changes no dev mode, and the public addresses are answered by what answered them before. The rule
  above still reads the right fields and is still correct (`unchangedMs` counts the set's coming up as a change, and a
  reply with a promotion has its pages asked again), but it is now stricter than it must be: pages could go out
  beside every check, the one after an edit included. Not changed here; it needs its own live run.

**Live** (`test/mcp/exchanges-live.ts`, report `test/reports/mcp-exchanges.json`, 38 of 38, 2026-12-07 07:17:53 to
07:19:49Z): one large sandbox (4 vCPU / 7.7 GB, us-west1) brought up from this branch at `3dcae44`; main's server
(`02d663a`) and this branch's ask it the same things turn about, each in a process of its own, four rounds, after a
warm-up call each. The checks are `fresh: true` on a sandbox already on production (no promotion). The host was
loaded by other runs; the exchange counts are what load cannot change.

| Call | Exchanges with the daemon, and execs | Wall, four samples (ms) | Median |
|---|---|---|---|
| `railway_check`, before | `/wait`, `/run`, `/git` + 1 exec, every sample | 13700, 14582, 14183, 12729 | 14.2 s |
| `railway_check`, after | `/run` + 0 exec, every sample | 8011, 9500, 8211, 8564 | 8.6 s |
| `railway_status`, before | `/git`, `/state` twice + 1 exec, every sample | 4532, 4221, 4380, 4596 | 4.5 s |
| `railway_status`, after | `/state` + 0 exec, every sample | 1926, 1413, 1558, 1444 | 1.6 s |

- A repeat check lost about 5.6 s and a status about 3.0 s. All four checks after had their pages asked with the
  check, standing by the daemon's word; all eight calls after were `lookedBy: daemon`.
- Not measured: the check right after an edit (with a promotion), where the pages are asked after the verdict.
- The two pictures are the same: the check's canvas by the daemon's look equals the exec's (eight containers and
  their states, db on its fork, the guard `{ state: on, attached: [] }` on both), and the status's text is the same
  word for word (28 lines, the guard's sentence included). The daemon's shell sees what an exec sees.
- The probes, split by the daemon's stamps (23 rows, four checks; the whole check 6.6 to 8.2 s in the daemon): Health
  ×4 in by 10 to 30 ms; Route ×4 by 47 to 140 ms; Reference ×13 by 2.3 to 5.7 s; Isolation ×2 by 5.7 to 6.8 s.
  Isolation is last in every check and sets its length; the references are second. Nothing is optimised yet.
- `/state` asked inside the sandbox with `look: "touch /tmp/ran-by-a-look"` answered `no look is named …: this
  daemon takes containers. Nothing was run`, and the file was not there.
- An earlier run the same morning (07:12 to 07:14Z) had a Backboard restart inside it; its round 2 is disturbed (a
  check before made six execs, 18.5 s) and is not quoted. Its other samples agree with the table.
- Found, and changed after the run (ruled by the coordinator; **unit**, not live): a server's FIRST status after it
  starts fell back to the exec, because opening the connection takes longer than the 4 s bound, and the result said
  the daemon had not answered, which read like a fault. The first answer from a sandbox's daemon now has 10 s
  (`STATE_FIRST_MS`); every call after one answer keeps 4 s; the line is still said, with the bound that was used,
  when it falls back all the same.

### Next to remove: the isolation probes and the references set a check's length

Measured live in the run above, by the daemon's own stamps (`check.results[].ms`, when each row's answer was in,
from the check's start; `checkMs`, the whole check in the daemon). Not optimised on this branch (ruled).

| Group | Rows | Answer in by (four checks) | What it is |
|---|---|---|---|
| Health | 4 | 10 to 30 ms | the daemon asks each service's health |
| Route | 4 | 47 to 140 ms | a request through the router per public service |
| Reference | 13 | 2.3 to 5.7 s (first to last row of a check: 2326 to 3368, 4603 to 5749, 3471 to 3887, 3372 to 4527) | a connection made from a probe container on the consumer's network |
| Isolation | 2 | 5.7 to 6.8 s (5740, 6825, 6154, 6439) | that the sandbox cannot reach the environment |
| the whole check (`checkMs`) | 23 | 6588, 8176, 7055, 7468 ms | loading the project, the container list, every probe |

- Isolation is the last answer in every check: the check is as long as it is, and 0.6 to 1.4 s more (the load of the
  project and the listing, before and after the probes).
- The references are second: without isolation a check would end at 3.4 to 5.7 s.
- Health and routes together are under 0.15 s: nothing to gain there.
- So the order of work is isolation first (why two rows take about 6 s; whether they wait on a timeout by design, a
  connection that must be refused or time out), then the references (thirteen rows, made from probe containers;
  how their time divides between starting the containers and the connections is not split yet). Both are in `src/check.ts` and `src/isolation.ts`, the daemon's side.

### railway_plan says when the sandbox's Railway file differs (decision `client-plans-from-the-checkouts-file`)

No exchange is added. The plan already made one `/git` request (for the last check's standing); it is now asked with
`diff` and the Railway file's path, so the reply holds the sandbox's diff of that file against the commit it was
seeded from. This machine draws its own diff of the file against the same commit (`checkoutDiff`: local git, the
algorithm and context fixed so the user's git configuration does not change it) and the two are compared from the
first hunk on (`fileDiffers`). Two working trees that differ from one commit in the same way hold the same file. The
line is said only when they differ; nothing is said when it cannot be told (no base, a base this checkout does not
have, a diff that was cut, no answer in the plan's 4 s). **Unit** (two real repositories) and **live** (the same run:
not said with the same file on both sides; said, after the plan's picture, once a comment was appended to the file in
the sandbox only).

## The freeze check of `c8c85ed` (2026-12-07)

Run from a clean worktree at local main `c8c85ed`, no code changed during it. Every figure is **run** (measured in
this check). One sample of each: the figures say what happened once, not a spread. Verdict: fit to freeze.

### Unit

| Tests | Pass | Fail | Red |
|---|---|---|---|
| 835 (the whole `npm test` list, 26 files) | 833 | 2 | only the two ledger tests ("docs/LEDGER.md is exactly what the generator writes", "no row is shown verified in docs/LEDGER.md") |

### Local, a Railway file from scratch (fresh copy, no `.railway/local`, its own instance name)

| Step | Figure |
|---|---|
| `rlocal up` | "Ready in 11.1s", 11.4 s wall, exit 0; no hang at the plan; three builds of 2.4 to 2.5 s (cached); every service healthy; dev servers found for web and api, worker restarts on an edit |
| one edit to `apps/api/src/index.ts` | api printed "listening" again 358 ms after the write (a 100 ms poll is inside that); `GET /` 200 in 48 ms after |
| `rlocal check` | 10.9 s wall, exit 0, 21 of 21 checks passed; the production set came up beside the dev servers, which were left running |
| `rlocal down` | 7.1 s wall, exit 0; no container or network of the instance left (data volumes are kept by design) |

The local `up` ran about 11 s (07:45:48 to 07:45:59Z) while another agent's quiet file was up: a mistake of this
check, reported so that agent's samples in that window are marked disturbed. Nothing here was timed in that window
except the `up` itself.

### Sandbox through the MCP server (raildev, large, 4 vCPU, api slice, db forked; 07:41:43 to 07:45:38Z)

| Step | Figure |
|---|---|
| time to ready | 40,376 ms (railway_up asked, to a railway_status that says READY) |
| the server's first railway_status | `lookedBy: daemon`, no exec fallback line |
| a new server process's first railway_status | 3,868 ms wall; `lookedBy: daemon`; one `/state` (2,801 ms, the stream's open of 585 ms inside it); 0 execs; inside the 10 s bound |
| edit 1, 11.1 s after ready | "reload seen", confirmed; daemon 2,089 ms (api 1,977); `/edit` reply 2,557 ms; wall 2,559 ms; one exchange |
| edit 2, 45.9 s after ready | "reload seen" (the reply's words mark it late); daemon 2,013 ms; reply 2,346 ms; wall 2,348 ms |
| edit 3, 100.9 s after ready | "reload seen"; daemon 1,087 ms; reply 1,481 ms; wall 1,482 ms |
| edit 4, 103.3 s after ready | "reload seen"; daemon 383 ms; reply 762 ms; wall 764 ms |
| railway_check right after an edit | 22,124 ms wall; one exchange (`/run`, 21,217 ms), 0 execs; all 12 checks passed; promotion 14,185 ms (the production set coming up beside the dev servers); `checkMs` 5,978; probes: Reference ×3 904 to 1,179 ms, Route ×2 43 to 72 ms, Health ×3 4 ms, Isolation ×4 4,962 ms; `lookedBy: daemon`; pages asked after the check |
| the same check again | 1,217 ms wall; one `/run` (1,052 ms); answered from the record, no promotion; `lookedBy: daemon`; pages asked with the check |
| railway_status after | 1,346 ms wall; one `/state` (735 ms); 0 execs; `lookedBy: daemon`; READY |
| railway_fork | the call returned in 3,599 ms; the fork was listed READY 40,207 ms later (its own "ready in 11.1s") |
| the fork's first edit | "reload seen", confirmed, live (a dev-mode reload, not a build); daemon 405 ms (api 386); reply 781 ms; wall 782 ms |
| daemons (`rlocal-daemon ` lines) | 1 after ready, 1 after the check, 1 in the base after the fork, 1 in the fork |
| railway_down, destroy | 11,068 ms; base and fork destroyed by id, neither listed after |

- The first edit after a bring-up took 2.6 s and was a reload. The 32.5 s and 8.6 s first edits seen in earlier runs
  did not occur; one run does not show they are gone.
- The api replicas' own stamped lines around edit 1 (sandbox clock; the edit was asked at 07:42:35.273Z by the
  laptop's clock): replica 1 printed "listening on 8080" at 07:42:18.939 (its start) and 07:42:37.532 (the reload);
  replica 2 at 07:42:19.400 and 07:42:37.474. Both answered `GET /` 200 at 07:42:29.01 and 07:42:39.296.
- The check right after an edit is the figure not measured before: 22.1 s, of which 14.2 s is the production set
  coming up and 6.0 s the probes. The repeat is 1.2 s.
