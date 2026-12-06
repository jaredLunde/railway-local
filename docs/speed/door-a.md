# Door A, run: the agent's home inside the sandbox, T3 Code as the window

What was run on 2026-12-06 (UTC), every number with how it was measured, what a person must still do by hand,
and what is not known. Every claim is marked: **measured** (live, on local raildev), **read** (in code or in a
bundle), **unit**, or **unknown**. Nothing here ran on staging or production.

The harness is `test/door-a/`; its evidence is `test/door-a/runs/gate/` (gating runs) and `test/door-a/runs/s1/`
(story S1). The gating table is at the end of section 2.

## 1. What door A is here, and what stands in for the product

- **Home.** A workspace sandbox on raildev, brought up by the product's own `railway_up target=sandbox`
  (`test/door-a/up.ts`, in process, no model): the launchpad app's api and web on forks of the fixture's database
  and cache volumes.
- **Host.** T3 Code (Beta) **0.1.13**, the version installed on this machine. Its server runs **in the sandbox**
  as root, in `/work/launchpad`; its desktop app on the Mac is the window.
- **The agent.** Claude Code started by T3's server in the sandbox, Sonnet 5.5, T3's default "Full access" mode. It
  edits with its **own** file tools; the workspace daemon sees the files change.
- **The railway tools.** The product's MCP server in the sandbox's image (`/opt/rlocal`), registered with Claude
  Code by the product's `railway_open`; calls home cannot answer (a fork, a status of another sandbox) are relayed to
  the client attached on the laptop.
- **The stand-in.** The product has no `rlocal sandbox open` (mcp/open.ts says so; nothing under src/ or mcp/ starts
  a host's server or holds a forward). `test/door-a/door.ts` is that command, as a harness: it calls the product's
  `railway_open`, starts T3's server over SSH, holds an `ssh -N -L` forward, creates a pairing with T3's own CLI
  and writes the `t3code://pair` link, and stays up as the attached client. Section 5 lists what of it the product
  now does and what it does not.
- **The desktop app** is run as an isolated second instance (its own HOME, T3 home and keychain) and driven over
  DevTools (`test/door-a/desktop.ts`). The owner's app, keychain list and `~/.t3` were checked unchanged (gate 1).
- **The login.** The owner's Claude login, as an access token in a file the coordinator wrote, given **only** as
  `CLAUDE_CODE_OAUTH_TOKEN` in the environment of T3's server process in the sandbox (over SSH standard input):
  never on the sandbox's disk, in a command line, a log, a report or the film.

## 2. The gating runs

Sandbox for gates 1 to 6a2: `launchpad-69e6` (73bf59b1), medium (2 vCPU / 4 GB), synced at 01:47Z from commit
`26f5844` plus uncommitted `src/workspace.ts` and others (the full `git status` is in `runs/gate/state.json`). READY
240 s after the ask (**measured**: `up.ts`'s clock around `railway_up` and `railway_status`).

### Gate `login`: does Claude Code in the sandbox take the login that way? PASS 3/3

**Measured.** `claude -p` in the sandbox with the variable set answers. As root with
`--dangerously-skip-permissions` (what T3's "Full access" uses) it refuses, "cannot be used with root/sudo
privileges", unless `IS_SANDBOX=1` is in its environment; with it, it runs. `claude auth status` there says
`loggedIn: false` (nothing on disk), which is as intended.

### Gate 1: pairing with no hand work. PASS 7/7 (`gate-1.json`)

**Measured**, the door's own clock, cold (first open of this sandbox): **99.1 s from the ask to the link**.

| stage | seconds | what |
|---|---|---|
| prepared | 41.5 | `railway_open` in process (the tool reports 19.6 s for its own exec; the rest is loading the server and aiming at raildev) |
| attached | 0.3 | this process is the daemon's attached client |
| agent settings | 2.3 | `/root/.claude/settings.json`: tools allowed, web and the Railway CLI denied |
| host | 36.7 | T3's server archive, 185 MB, downloaded and checked in 17.6 s; started in 12.8 s; 0 refused SSH connections |
| project | 9.7 | `t3 project add /work/launchpad` |
| forward | 2.5 | `ssh -N -L` answering HTTP 200 |
| pairing | 6.1 | `t3 auth pairing create` |

A reopen with the server still running: **36.9 s** (gate 6a2; nothing installed or started). A warm open of a fork
(the server's files are on its disk): 114 to 133 s on a 1 vCPU fork under load (gates 5b, 6c).

What the app does (**read** in its bundle, then **measured**): given
`t3code://pair?pairingUrl=http://127.0.0.1:<port>/pair#token=…` as a launch argument, a second launch, or the OS's
open-url, it asks **one question**: "Add the backend at http://127.0.0.1:56350?" with Cancel and Confirm. One click
on Confirm and the sandbox is an environment: its project is in the sidebar, the composer shows the environment and
the branch `launchpad-69e6`. The question was on screen at the app's first screen; from the click to the project in
the sidebar 31 s, an upper bound that includes the isolated profile's first-run screen.

T3 names the environment by the sandbox's **hostname** (`fvm-8d6cb409-…-1-0`), not by the sandbox's name.

**By hand:** one click (Confirm). No SSH key of the person's is used on this route.

**Not run:** T3's own "Add environment" SSH dialog with the sandbox's SSH user (`sbx:<environment>:<sandbox>`); it
would need the person's own `~/.ssh` and a registered key. **Unknown** whether its launcher accepts a user name with
colons.

Observed, cause **unknown**: the server's `auth session list` shows the app's session with `lastConnectedAt` set and
`connected: false` at every reading, including while the app was plainly connected.

### Gate 2: a real agent turn at home. PASS 7/7 (`gate-2.json`, `gate-2.addendum.json`)

**Measured.** Prompt: "Make the API's /health also report a field named door_a with the value "…". Check it and
tell me the address where I can see it." Turn completed in 90 s, 13 steps: own shell, ToolSearch, the skill read,
two own Reads, **one own Edit**, `railway_status`, `railway_check`, own curl, two `railway_run`. **0**
`railway_edit` or `railway_write` calls: no tool of ours is in the write path.

- The edit is in `/work/launchpad/apps/api/src/index.ts`, uncommitted; the local seed checkout does not have it.
- The daemon saw it: generation 1 -> 2, applied 2. **Edit to applied: 36.7 s** (T3's timestamp of the Edit step,
  02:06:25.413Z, to the modification time of the daemon's `applied.json`, 02:07:02.091Z; same clock).
- The public address serves it from this Mac: HTTP 200, the field in the body, `X-Rlocal-Generation: 2`.

### Gate 3: the railway tools from inside, and a fork. PASS 6/6 (`gate-3.json`)

**Measured.** Prompt, no tool named: "What is running in this sandbox right now, on which branch and at which
generation? Then make one small fork of it called try-1, wait until it is ready, and tell me how to reach it."
The agent read `skill://railway/SKILL.md` (the inside skill), called `railway_status` (first line: "Your workspace
is this sandbox (launchpad-69e6): edit it with your own file tools and shell…"), `railway_fork`, `railway_status
{fork}`, `railway_run`, `railway_check`. The platform lists the fork; the door process answered 5 relayed calls.
Turn 326 s; the fork READY 210 s after the `railway_fork` step (T3's timestamps; the status waits at its barrier).

What that turn also showed, each sent to its owner:

1. **The home line contradicted itself for a fork.** `railway_status {fork}` from inside began "Your workspace is
   sandbox launchpad-69e6-try-1 (fork try-1) … edit it there with the workspace tools … not with your own file
   tools". Inside, the workspace is home and the fork is another sandbox. Changed since by the tools owner
   (`cb457d6`); the new words are checked in section 4.
2. **Public addresses do not connect from inside.** The agent's own `curl https://api-…up.railway-develop.app/health`
   exits 7, for its own and the fork's domain, in gates 2 and 3; from this Mac the same addresses answer 200. Its
   reply said "I could not reach try-1's addresses from this machine". Whether that is raildev only is **unknown**.
3. **A failed wiring check on the fork.** The reply said "one of the 17 wiring checks failed"; the `railway_check
   {fork}` result began "REQUESTS FAILED on generation 2, by the sandbox's own router's count: GET api / answered 502
   (2 times)", and the base's results carried "GET web / answered 502 (2 times); GET api /health answered 503 (1
   time)". Which wiring check failed and why is **not traced**; the 5xx counts are the router's, during applies.

### Gate 4: T3's server as root. PASS 3/3 (`gate-4.json`)

**Measured:** uid 0, cwd `/work/launchpad`, HTTP 200, 204 MB resident. What root actually needs:

- the server itself: nothing;
- any agent turn in "Full access": `IS_SANDBOX=1` in the server's environment (gate `login`);
- `T3CODE_SERVER_BROWSER_SANDBOX=0`: only T3's server-side preview browser (**read**: `PreviewBrowserRootError`).
  A preview-browser turn as root was **not run**.

### Gate 5: a fork's identity for the host. PASS (`gate-5.json` 3/3, `gate-5b.json` 3/3, `gate-5c.json` 4/4)

**Measured.**

- A fork is a copy of the disk, not of the processes. It carries the base's whole `~/.t3`: the same
  `environment-id`, the installed server (so its open is warm), the threads, the paired sessions. No server runs
  in it.
- **As forked it cannot be a second environment** (5b): its link is asked about and confirmed the same way, and the
  app saves nothing (its saved-environments file unchanged, no client paired on the fork). Same environment-id,
  same environment.
- **With the carried `environment-id` removed before T3's server starts, it is** (5c): T3 mints a new one; one
  click; the app lists both, and the sidebar shows the fork's copies of the threads under the fork's hostname.
- **A fork taken mid-turn ran that turn again, unasked** (`gate-5.fork-rerun.txt`). T3's server, started on the
  fork, found the carried run "running", wrote its `server-recovery` notice, cancelled it, and by itself started a
  `restart-continuation` run: 02:21:47 to 02:23:58Z, with model output, a railway tool call and a shell command, in
  the fork. Nothing was relayed and no second fork was made, by luck of what the turn was. This is what decisions
  `fork-open-for-host` and `copy-settle` answer; section 3 is the settle, proven.

### Gate 6a, 6a2: vanish and reopen. PASS 7/7 and 4/4 (`gate-6a.json`, `gate-6a2.json`)

**Measured.** A turn was sent in gate 2's thread ("sleep 75, then a footer line on every page, then check"). 15 s
in, the door process got SIGTERM by PID: the forward was dead and the app showed the environment "Reconnecting…".
The turn carried on in the sandbox and completed 122 s later; its edit is in `apps/web/views.js`; the daemon went
generation 2 -> 3, applied 3; the public web address serves it. (The harness still read the thread through the
platform's exec during that turn; the case with nothing touching the sandbox and the daemon's own count of attached
clients is 6c.)

Reopened on the same local port, the door took 36.9 s and reused the running server. **No link, no click:** the
app reconnected by itself and shows the same thread with the reply of the turn that finished while the door was
shut. The wait is T3's own backoff (**measured**, the app's trace): failed attempts at 0, 3, 10, 19, 46, 100 and
168 s after the loss, the forward answering again at 183 s, the next attempt (and the connection) at 321 s. So
up to minutes of "Reconnecting…" after a reopen; what shortens it is in section 3.

### Gates 6c, 6d and the fork settle: section 3

## 3. Lifetime: the long think, idle-out, resume; a copy's settle

Two trees. The first attempt of the long think ran on the gate sandbox's tree (26f5844 plus uncommitted src). All
that follows it ran from a **clean worktree pinned to `74f4f3d`** (has daemon `dea8f64`, tools `d657d4f` and
`f1ab050`), on sandbox `launchpad-88b3` (2c19784f, large, READY 328 s after the ask at load 9 to 14) and one small
fork of it. Evidence: `test/door-a/runs/s1/`. The Mac's load average is given beside times because the machine was
shared and loaded all night.

### 3.1 Gate 6c, first attempt: FAILED, traced (`runs/gate/idle-think.out`, `idle-think.captured-disk.txt`)

**Measured.** A fork with a 6-minute idle timeout (linger 3 min), a turn in flight on its own T3 server, the agent's
process stopped (SIGSTOP: what a long think looks like from outside), the door killed, and then only the platform's
list read once a minute: RUNNING at 1 to 6 minutes, **gone at 7**. My keeper inside (a process that turned "T3 has a
run in flight" into a renewed `/keep`) had renewed the hold every 20 s until 15 s before the reap.

Traced off the captured disk, read from a bare sandbox started from the capture so that nothing rewrote it
(`test/door-a/peek-capture.ts`): `alive.ended.json` said the sandbox's counted session had ended at 02:55:04Z, "no
work in hand for 180 s", **9 s before the turn began**. Only a durable exec started from outside is counted by the
platform's reaper; nothing inside can start one; a hold with no counted session holds nothing; being attached did
not restart it; and T3's own traffic goes through an ssh forward that neither the daemon nor the platform sees.
Decisions `long-think` and `long-think-2` came out of this trace.

### 3.2 Gate 6c again, no keeper: PASS 10/10 (`runs/s1/think2.out`, `think2.in-1.*.txt`)

**Measured**, fork `in-1` (96f5615e, 6-minute idle timeout), the door started with `--no-keeper`:

| time (UTC) | what |
|---|---|
| 04:03 to 04:06:42 | quiet, door attached. The counted session ends by itself: "no work in hand for 194 s (the linger is 180 s)" |
| 04:06:55.3 | a turn starts on the fork's T3 server |
| 04:06:57.4 | the daemon's `/state` `sessionAsks`: asked 1, clients 1, answers [200]. It asked its one attached client (the door, through the product's own relay) and the session runs again: **2 s from the turn to the ask** |
| 04:07:22 | the agent is stopped mid-turn; the door is killed by PID |
| 04:08 to 04:17 | nothing asked of the sandbox; the platform lists it RUNNING at every minute read (one list call failed) |
| 04:17 | first request after the wait: session still running, no hold, no keeper, 0 attached clients; continued, the turn completes and writes its file |

`/alive` at the end listed "a turn is in flight in t3 (thread …, since 04:06:55; counts as work until 06:06:55)":
the daemon reads T3's own state, and bounds it at two hours.

**Limit.** It also listed "2 commands are running under the host's server ([bash] <defunct>; [bash] <defunct>)":
the stopped agent's dead shell children. So the run shows the turn-in-flight line present, not that it alone is
enough. A defunct process counted as a command is a daemon defect (sent).

**The separating run was made and cannot separate** (`separation.ts`; `runs/s7-run2/separation.json`, `.txt`;
measured, on S7 run 2's resumed home with a 12-minute idle timeout). The agent's process was stopped 1.7 s after
it began, before any shell. Two things defeat the method. Its one child, its own railway MCP server, was already
in the daemon's work list as "a command is running under the host's server (node …)", beside the turn in flight:
an agent with the railway tools is never without a counted command. And the stop did not hold: T3's own record
has the turn COMPLETED 5 min 12 s after the stop (T3 0.1.13 does not leave an agent stopped at its start; which
of continue or replace it did is not traced). What the run does show: with the door killed and nothing asked of
the sandbox for 18 minutes, the turn ran to its end, the work list emptied, the counted session ended by itself
one linger later ("no work in hand for 361 s (the linger is 360 s)"), no client attached, no keeper, and the
platform listed the sandbox RUNNING at every minute, 7 of them after the session ended. That stands as the
gate's live evidence; the separation itself is the daemon owner's unit test, once an agent's own tool servers
stop counting as commands (sent). No further live run.

### 3.3 An idle host is not work: 200 s with no reset (`runs/s1/idle-host.alive.txt`)

**Measured.** T3's server up and registered once (`/host {"pid":24646,"providers":["claude"]}`), no turn: `/alive`
every 20 s, saved as read. From 03:51:26Z (idleMs 19,201) to 03:54:46Z (idleMs 219,290): work `[]` at all eleven
readings, never reset. Under the server at both ends: only `t3 __process-launcher`.

### 3.4 A fork made from inside, settled by the daemon alone: carried 5/5, settled 9/9

**Measured** (`runs/s1/inside-fork.out`, `fork-carried.in-1.txt`, `fork-open.in-1.settled.txt`). The agent at home
was asked for a fork, so the fork was taken mid-turn (the asking turn). Before it was taken, the base's T3 settings
got a per-project override saying "continue turns after a restart". The fork's door was opened with `--no-settle
--no-keeper --register none`: the stand-in only started T3's server.

- **Before any door** (the fork READY): the daemon's mark `settled-for` names the fork; `settled.json` says the disk
  came from the base and what was cleared: the registered host, T3's server record, T3's identity
  (`environment-id`), and T3's leave to continue turns, off server-wide **and** in the project override. T3's own
  state still held the asking run as "running". No hold, no host registration carried.
- **After T3's server started there:** T3's recovery cancelled the carried run ("Server restarted"), wrote no
  continuation, started no run and no agent process. The daemon put the settings back 44 s later, "by recovery"
  (`/state` `carried.restored`), exactly as the base had them. A new `environment-id`. The carried thread readable.
- Not separated: who registered the host's server on the fork (the door called `railway_open` again after the
  server was up, which registers). On the resumed sandbox (3.5) nobody called it and the daemon had registered it.

From that turn, for the tools owner: the agent's own `curl -s http://api.localhost/health` answers (the router's
loopback name): confirmed. `railway_status fork=in-1` from inside begins "Your workspace is still the sandbox you
are in … What follows is ANOTHER sandbox": confirmed in a follow-up turn (the first turn never named the fork). The
HOME status still carries, after its home line, "The sandbox is the workspace: the code is in it, and is read and
edited there with the workspace tools", which contradicts the home line for an agent inside (sent).

### 3.5 Gate 6d: idle-out and resume

**Measured.**

- **Idle-out** (`idleout.out`): with the turn over, the hold ended and the door gone at 04:22:35Z, the fork's
  capture was made at 04:34:55Z: 12 min 20 s, against 9 expected (linger 3 + idle timeout 6), at load 7.6.
- **Resume** (`resume2.out`, `resume.disk.txt`): `railway_up resume="launchpad-88b3-in-1"` from a fresh checkout:
  READY in **68 s**. The disk has the uncommitted file the turn wrote, T3's installed server and both threads.
  The daemon treated the resume as a copy: marked for the new sandbox, from the one that idled out, T3's identity
  cleared. So a resumed sandbox is a **new** environment for the app (decision `copy-identity`).
- **The carried thread after the resume** (`resumed-thread.out`): T3's server on the resumed disk shows the thread
  with its reply, and a new turn in it completes with the thread's context ("I created THINK.md … I just checked,
  and the file is still there").
- **The app** (`resumed-app2.out` 4/5, `app.resumed.*.png|txt`, `app.resumed.remove-and-add.txt`), door reopened
  on the port the fork had before (59220), load 5 to 7:
  - Before any link, the old entry stays in Settings > Connections under the old host name and reads **"Connection
    failed"**. Its Details say: "This address now runs a different T3 Code install (new, not old). Remove this
    connection and add it again." The app does not take the resumed sandbox for the one it had saved. PASS.
  - **FAILED, a real finding:** given the resumed sandbox's link, the app asks "Add the backend at
    http://127.0.0.1:59220?", and Confirm adds **nothing** while the old entry holds that address. One click is not
    enough on the same port.
  - By hand: the old entry's More actions > "Remove from this device…" > Confirm removes it. Then the same link adds
    the new environment with one click (connected 20 s after the click), and the carried thread opens under the
    new environment with its reply from before the idle-out and the turn made after the resume.
  - The daemon registered the host's server on the resumed sandbox by itself (`{"pid":9107,"providers":["claude",
    "codex"]}`); the door called neither `/host` nor `railway_open` after the server was up.
  - What follows from it: a copy must never be opened on a port another identity had. The tools owner built that
    rule from this run (965dd0b, `chooseDoorPort` in mcp/open.ts, unit). It is **not yet wired into the stand-in
    door or shown live**: the case "new port, old entry dead beside it, new link adds with one click" is unknown.

### 3.6 What T3's own launcher would do there (`runs/s1/t3-launcher-line.txt`)

**Read** in T3 0.1.13's desktop bundle: it runs the system ssh (`-o BatchMode=… -o ConnectTimeout=10 -o
RemoteCommand=none -o RequestTTY=no`) with the remote command `sh -c 'case "${SHELL##*/}" in bash|zsh|ksh|fish|nu)
exec "$SHELL" -l -c "exec sh -s" ;; *) exec sh -l -s ;; esac'` and its launcher script on standard input; the
script starts `t3 serve --host 127.0.0.1 --port … --base-dir ~/.t3` with `T3CODE_NO_BROWSER=1` and nothing else.

**Measured**, that exact line through this harness's ssh with a probe on standard input: `$SHELL` is **empty** in a
raildev sandbox's SSH session, so the branch taken is `sh -l -s`, and `sh` is dash. `/root/.profile` is the only
login file (no `.bash_profile`, no `.bash_login`) and the image's is bash-only: before `railway_open` wrote its
block, `sh -l` died in it. With the block first (two exports and the guard), the login shell has `IS_SANDBOX=1` and
`T3CODE_SERVER_BROWSER_SANDBOX=0`, `RAILWAY_SANDBOX_ID`, and node and claude on PATH; a plain `sh -s` has neither
variable. A T3 server started with neither variable set by the door got both from the profile, and a root "Full
access" turn ran (3.4's asking turn).

**Not claimed:** the app's own "Add environment" SSH form against a raildev sandbox (its user name has colons, and
it needs the person's own key registered). Nothing of the route above that goes through the app itself was run.

## 4. Story S1 through door A

**Measured**, one run, load 4.6 to 5.5 throughout: `test/reports/s1-door-a.json`, run
`s1-door-a-20261206T052423Z`, **38/38 checks in 1070 s**. Film: `docs/video/s1-door-a.mp4` (3147 frames over 1020 s,
the isolated desktop app's window for the whole thread), listed in `docs/video/films.json`. Run output and the
thread as T3 stored it: `test/door-a/runs/s1/s1.out`, `s1.thread`.

- **Where it ran.** The same eight turns as `test/probe/s1.ts`, in ONE thread, Sonnet 5.5, T3's server 0.1.13 as
  root in the large sandbox `launchpad-88b3` (4 vCPU, 6.6 GB seen), in `/work/launchpad`, on a tree pinned at
  74f4f3d (a clean worktree; git status at bring-up: only this run's evidence directory). The sandbox was already
  up with the site running on forks of production's database and cache (bring-up READY in 328 s, door open 80 s:
  section 2 and 3 for those), and already paired with a fresh app profile (gate 1 again, 7/7, one click).
- **How the turns were sent.** All eight were typed into the desktop app's composer and submitted there. The film
  is of that window.
- **Turn times** (wall, from submit to the thread reading settled, polled every 2.5 s through the platform's exec;
  load about 5): build **222 s**, pin 25 s, footer 71 s, label 97 s, endpoint 231 s, likes 110 s, health 74 s,
  verify 37 s; the thread 867 s.
- **What the agent used.** Its own file tools and shell at home: 7 write steps, 4 read steps, 21 shell steps; 20
  railway calls (`railway_status`, `railway_run`, `railway_check`, `railway_plan`, `railway_logs`); **0**
  `railway_edit`/`railway_write`. It read the inside skill, and `railway_status` told it its home. It started no
  other sandbox. Changes 3 and 5 were made with shell steps only (the check accepts a write or a shell step and
  no workspace edit call).
- **The outcome**, each checked from outside the moment its turn ended: migration 003 on the fork; @quiet_fern's pin
  is post 5714, her most-liked (49 likes, the harness's own count); her profile on the sandbox's public address
  shows it first, marked; footer, label, `GET /api/users/:handle/pinned` (200 and 404), likes in the label,
  `schema_version` 3 in `/health`; the wiring check run again from inside, 17 of 17; production's counts and
  checksums as recorded; the work uncommitted on the sandbox's branch; **local touches 0**.
- **What the film shows that a report does not.** The agent could not look at its own work in a browser. In turn
  3 it called T3's own `preview_open`; T3's preview browser cannot start in the sandbox's image ("system libraries
  are missing"; T3 offers `sudo … t3 browser setup`), and the agent did not install them unasked. From turn 3 on
  its evidence is the HTML the pages return. And from inside it could not open the sandbox's public address (turn
  1: "I could only reach the site from inside the sandbox, so I haven't opened that public link myself"), so the
  link it gives the person is one it has not seen answer. Both are in section 5's list.
- **Not shown by this run:** a second run (one sample); any turn with a fork; the door going away mid-story (that
  is gate 6a and 3.2); the model login expiring mid-story (the token was 115 minutes old at the start).

## 4a. Stories S5, S3, S6 and S7 through door A; S8's decision

Same shape as S1 for each: a fresh MEDIUM home (`up.ts`, the product's `railway_up`; the automatic template off
from S3's run 3 on), the door (`door.ts`: the product's `railway_open`, then the stand-in), the isolated desktop
app paired with one click (7/7 every time), door B's prompts word for word typed into the app's composer, Sonnet
5.5, the window filmed, door B's own outcome checks. Door A's threads hold their own lock, so **a door B thread
may have been running beside every run below**; each report's beats carry this Mac's load, the count of live
sandboxes and, in the home, the three pressures, memory available and steal. All numbers are one run, measured.

| story | result | thread | turns (s) | this Mac's load | live sandboxes | report, film |
|---|---|---|---|---|---|---|
| S5 fix a bug | **30/30** (run 2) | 368 s | 154, 55, 36 | 5.8 to 10.3 | 5 | `test/reports/s5-door-a.json`, `docs/video/s5-door-a.mp4` |
| S3 build and boot | **28/28** (run 3) | 544 s | 263, 129, 30 | 7.1 to 8.7 | 5 | `test/reports/s3-door-a.json`, `docs/video/s3-door-a.mp4` |
| S6 review | **26/26** | 410 s | 136, 114, 40 | 6.4 to 11.9 | 6 | `test/reports/s6-door-a.json`, `docs/video/s6-door-a.mp4` |
| S7 resume | **39/39** (run 4) | 381 s in two threads; 717 s with the night | 89, 69, 73; 61, 59, 30 | 5.2 to 8.3 | 3 | `test/reports/s7-door-a.json`, `docs/video/s7-door-a.mp4` |
| S2 migration n ways | **37/37** (run 2; HOST SLOW, heavy swap in turn 1) | 864 s | 154, 443, 38, 109, 87, 33 | 4.6 to 7.8 | 4 to 9 | `test/reports/s2-door-a.json`, `docs/video/s2-door-a.mp4` |
| S9 try it n ways | **35/35** | 384 s | 199, 33, 106, 46 | 7.2 to 9.6 | 5 of its own | `test/reports/s9-door-a.json`, `docs/video/s9-door-a.mp4` |
| S4 ship (full, on the ship copy) | **44/44** (run 3) | 379 s | 97, 63, 196, 23 | 4.6 to 21.3 | 1 | `test/reports/s4-door-a.json`, `docs/video/s4-door-a.mp4` |

Bring-up of a medium home from nothing: 181 to 309 s; from an automatic template 76 s (once; that template was
the poisoned one below); a small sandbox 476 to 546 s. The door: 75 to 152 s from the ask to the link.

**S5** (tree 08fcc4b). The bug was staged in the checkout before bring-up, as door B does. The agent reproduced
the 500, fixed it with its own file tools at home (2 writes, 9 shells, 7 railway calls, no workspace edit call),
the failing case went 500 to 200 from outside. *Run 1 on a SMALL home is the size finding*: 1 vCPU, 2,259 MB
carrying T3's server, the agent and the slice; cpu pressure avg300 90 %, memory 84 %, io 74 %, load 52; the turn
stalled at 06:08:32Z and the platform restarted the sandbox's workload at 06:15:22Z. Nothing of the home came
back by itself: no daemon, no session, no T3 server, containers Exited 255, the thread's run row "running" for
ever (`runs/s5-run1/after-restart.*.txt`).

**S3** (tree 7cd8337), three runs. Run 1 (27/28, `s3-door-a.run1.json`): the agent answered the last question
from the wiring check it had run at the end of the turn before, at the generation still live; door B's check
wanted a call in the last turn. Decision `check-at-generation` since: the answer must rest on a passing check at
the generation live when it answers; a second call is not required, and the report says which ("called again" or
"rested on generation N, still live"). The crash check also passes only on a real crash result now; "prevented
before it ran" is its own outcome. Run 2 (26/29): **the agent had no railway tools and nobody was told.** The
home started from an automatic template whose save had captured the disk while `railway_open`'s `npm install`
was writing: all 3,637 files under `/opt/rlocal/node_modules` were 0 bytes (file times 06:44:13 to 06:44:21Z,
template created 06:44:35.848Z; `runs/s3-run2/template-disk.empty-files.txt`), `mcp/open.ts` tested only that
the directory existed, the MCP server failed to connect, and the agent worked the whole story with its shell (38
shells, 0 railway calls). Fixed in bc5cae6 (`railway_open` now starts the server and counts its tools: "19 tools,
1.3 s for the asking"); the save's own fix is the client owner's. Run 3: green, the crash seen in a result and
then fixed, two build failures fixed, the wiring check called again.

**S6** (tree 43dd947). The reviewer's agent lives in the reviewer's home (on main, holding none of the change);
the teammate's change runs in another sandbox, brought up by the CLI from their checkout (`teammate.ts`, small,
546 s from nothing). **An agent at home reached a sandbox that is not its fork, by name, through the relay**:
status, run, check, logs, read, search and one edit, 22 railway calls, no own write, no own shell; the review
comment was applied there and the home left unchanged. `railway_check` on the teammate's sandbox led with "A PAGE
A PERSON WOULD OPEN FAILS … unfurl … 502" for a service that is OFF in that slice (sent).

**S8: no run through door A** (decision `s8-inside-door`). Door B's S8 starts from a checkout with no Railway
file and plans from the linked environment. A home is a sandbox that was brought up from a plan, so the question
has no meaning at home as posed. What it leaves open is a product question, not run: *a home whose checkout has
no Railway file, planned from the linked environment*.

**S7, run 1** (tree 94b8500, which has the client's reviewed save rule 0791db4). Day 1 at home went as asked:
the migration applied (SQL `5000|1|1|little_willow_2`), `/api/renames` added with one own write and left
uncommitted, HTTP 200 from outside the moment the turn ended. Then the agent called `railway_save` from inside
its own home (relayed to the door) and **nothing was saved**:

- The save rule deletes a save when anything in a vouched tree is newer than its sync mark, `/root` is a vouched
  tree, and T3's server writes there even when idle. By hand, with no turn in flight
  (`runs/s7-run1/save-by-hand.txt`): "Nothing was saved: files in sandbox e68bdf55 changed while the platform took
  the disk (/root/.t3/userdata/logs/server.trace.ndjson was written after the disk was synced for the save) … it
  was deleted." Under this rule a home with a host's server in it cannot be saved at all. The client owner is
  moving the host's live files out of the stillness test.
- **`railway_save` said the opposite.** The CLI under it did not exit after printing that error (by hand: still
  running 1,039 s after its start, until signalled by PID), so the tool's 280 s limit killed it and it answered
  "is being saved as template … (the platform is still copying it; railway_plan lists it once it is there)". The
  agent told the person the save's name and how to come back to it. A person who believed that loses the day at
  the night.
- Each attempt took the workspace's seal and restarted every service container, though nothing was saved.
- Known, fixed at a554e1b: this medium home (MemTotal 4,051 MB) was told "TOO SMALL TO BE AN AGENT'S HOME" (the
  floor compared against 4,096), and the agent passed it on to the person.

**S7, run 2** (day 1 and its save on a1401b6, which has the client's ecc4e19: under /root only the login files
and the hand-over note are vouched; day 2's bring-up and door on 2d1814f). A two-part record, because one check
of the harness failed falsely after the save and the story stopped by its own rule; the second process started
at the night on the same live home. `test/reports/s7-door-a.run2-day1.json` (15/17) and
`s7-door-a.run2-night-day2.json` (29/31; both failures are misreads by the harness of true facts, said in the
report), films `docs/video/s7-door-a.run2-day1.mp4`, `.run2-night-day2.mp4`, evidence `runs/s7-run2/`. Measured:

- **The save from inside works**: "saved as template … in 49.2s", the turn 80 s, T3's server not restarted.
- **The night**: door closed, home destroyed by id. **By hand**: `railway_up template=<name>` from the same
  checkout (`up.ts --again --template`), READY in **72 s** (234 s from nothing that morning); the door 81 s;
  212 s from the door closing to the app holding the resumed home. With door A the agent goes with its home, so
  this step is the person's, or an agent's on the laptop.
- **The port rule on a resume**: day 1 on 127.0.0.1:63048, day 2 on 57152. In the app: one question, one click,
  the project in the sidebar 420 ms later; Connections lists the dead entry ("Reconnecting…") beside the new one,
  nothing removed first. Section 3.5's hand step is gone.
- **Which side asked for the ready procedure**: the client on the laptop (mark `copy:ready`, kind restore,
  3.5 s); the up inside saw the lock open and went. The daemon's manifest: data is a copy, said by the caller.
- **The settle** (`settled.json`): copy true; cleared the registered host, the source's runs, its session file,
  T3's server record and identity; "turns in flight will not continue by themselves"; restored by T3's recovery
  77 s later. It has no line about the home's databases or `.claude.json` (e6dcd73 says only what it had to
  change; a clean pass is silent: sent). `node --version` in the home: v26.13.0.
- **Yesterday's thread came back with the disk** and the app shows it under the new environment. The story
  still starts a new thread, as door B's does.
- **Day 2's thread**: it found the work running, started nothing, migrated nothing. Code tree as left byte for
  byte (same commit, same digest of the uncommitted diff), data as left (the migration's result and the checksum
  of every account), `/api/renames` 200 on the new address, `/health` reporting `handles_unique` from outside the
  moment the turn ended, the wiring check called again on the live generation, production unchanged.

**S7, run 3** (`s7-door-a.run3.json`) stopped at the save on the harness's fault: the prompt named two saves
(door B's sentence had just gained door B's name, and this story appended its own). The agent saved nothing and
asked which name was meant. **S7, run 4** (tree 405b2a1) is the whole story in one process, **39/39**: day 1's
home from an automatic template in 71 s, the save from inside in 46 s under the name the person gave, the home
again from the save in 54 s, the door in 54 s, 159 s from the door closing to the app holding the resumed home,
ports 63588 then 52389, one click, the client asked for the ready procedure, code and data as left, yesterday's
thread shown by the app.

Found by run 2 and sent: the save's own turn reads as an orphan on the resumed home (`railway_up`,
`railway_status` and `railway_open` all lead with "NOTHING IS CARRYING OUT A TURN … since 09:18:09Z": the turn
that called `railway_save`, long finished on the source); a resumed medium reports MemTotal 3,539 MB (4,051
before); the platform completes a save whose CLI was killed (run 1's appeared 20 minutes later under the agent's
name; the client now saves under an `unchecked.` name first, 8c7712a); door B's story and this one chose the same
save name in the same environment and one deleted the other's (the name now carries the door and the run).

**S2, run 1** (`s2-door-a.run1.json`, film `docs/video/s2-door-a.run1.mp4`, evidence `runs/s2-run1/`; tree
299ff0c): **15/17, failed on a known defect** fixed after that tree (b5fc2e3: a base whose services were brought
up once and never rebuilt stays down after a fork's unseal). All measured. The home (medium, api only, db forked)
came up from nothing in 233 s under a note file, all three slots being held; the door took 139 s; `railway_open`
said 19 tools, 1.4 s for the asking. Turn 1 (93 s, load 6 to 6.6, 3 sandboxes live, pace 68 then 65 ms, no
swapping): the naive migration failed on production's rows at home and the agent said why. Turn 2 (311 s, load
6.2 to 9.2, 6 live, pace 101 then 196 ms, no swapping): `railway_fork` three times FROM INSIDE the home, relayed
to the door, small forks named fix-lowercase, fix-delete, fix-rename; each fix run in its fork by the fork's name;
the SQL in each fork was right (lowercase 5000/200000 and no index; delete 4996/199870 with the index; rename
5000/200000 with the index and the renames). Then the home's api answered 503 from outside ("generation 1 failed
to build: launchpad is not running here any more: not applying the change. rlocal up starts it (and following)
again.; this is not your service answering") and the story stopped there by its own rule. The pace mark is this
harness's own (20,000 turns of an empty dash loop in the home). A door B thread may have been running.

**S2, run 2** (tree 0e4b428, which holds b5fc2e3): **37/37**, marked **host slow** with heavy swapping in turn 1,
so its times are not the product's. The home (medium, api only, db forked) came from an automatic template in
61 s (marks: disk check 1,760 ms; made ready by this side, a restore, in 3,870 ms with the daemon's lock at
"preparing" before it was asked), under a note file; the door 107 s. One `railway_fork` from inside for the three
small forks, each fix run in its fork by name, the home's api 200 after them, keep the rename, `/api/renames` and
`handles_unique` made in the kept fork from home by the workspace tools naming it, the check called again at
generation 3, production unchanged. **The home was sealed 60.7 s for the three forks together** (load 4.8 to 6.7,
7 to 9 sandboxes live). Pace by the daemon's own mark at an up's start: home 22.5 ms (medium, not judged), the
kept fork 122.5 ms (small; slow is over 33); swap-outs 672 a second over turn 1, 0 to 3 after.

**S9** (tree 6d7dd6e, on a real slot): **35/35**, host healthy. The home (medium, the four candidates staged) from
an automatic template in 100 s; the door 111 s. One `railway_fork` from inside for all four small forks, then one
`railway_sweep`; every candidate in a fork of its own and none at home; the home unchanged and answering; keep
sweep-05, the three others gone 6 s after the turn; the old profile links fixed in the kept fork from home; the
check called again at generation 3. **The home was sealed 37.4 s for the four forks together** (load 7.2 to 9.6).
Pace at start: home 21.2 ms, forks 22, 22, 30 ms; swap 0 to 1 a second. Seen and not scored: after the keep the
agent told the person the kept fork "is now the home sandbox" (the keep's wording), while the agent's own home is
still the base: through door A the word names two sandboxes after a keep.

**S4, run 1** (tree 5b9c190; the full ship on the ship copy, door B's reset and state reader before and after):
**30/44, nothing shipped**, traced to the product. The proof at home held (schema 3, the index, 4 renames, 5,000
users on the ship copy's rows; `renamed_accounts` = 4 from outside the moment turn 2 ended), and the copy was
equal to its starting state before, after the proof and at the end (differences: none). But **a passing
`railway_check` from inside the home leaves no record of a verified commit**: the check passed three times on
generation 5, and `railway_ship`, asked from inside and relayed to the client on the laptop, answered four times
"No passing railway_check is on record for sandbox 40c6e2e8 ... Nothing was pushed or merged." The home's daemon
held no `verified.json` (read before teardown); the laptop's record is written only by a check run on the laptop
(read in `mcp/server.ts`). Also red: from inside, the tools' DATA line says "db = existing data in a mounted
directory", not that it is a fork of the real volume. One red was this harness's own misjudgment (a refused
`railway_up` from inside counted as starting a sandbox; fixed). The home: from an automatic template in 81 s after
440 s waiting for a real slot; the door 89 s; pace at start 22.1 ms; no heavy swap.

**S4, run 2** (tree dc8f273: 7f95542, and the freeze as the default seal; no fork is made in this story):
**32/44, pushed and not merged**. Run 1's cause is gone: the check from inside was run and recorded by the home's
daemon (verified 250c2d57, generation 2), `railway_ship` from inside read it, predicted "the merged tree equals
the verified tree" and pushed the commit to a branch of the ship repository; the DATA line inside says the db is a
fork (of the data saved in the automatic template). Then the tool's own stop: "NOT MERGED: the merge needs the
person's confirmation on their machine, and it could not be asked for here." A ship relayed from inside had
nothing that could ask. Decided since (`ship-confirmation-one-rule`): the person's approval of the tool call in
their agent host is the confirmation through either door; a third run is owed on that change. The copy was equal
to its starting state before, after the proof and at the end. Home from an automatic template in 85 s on a real
slot, door 111 s; load 6.9 to 11.1; pace at start 25.4 ms; no heavy swap. Two reds were this harness's reading
(an edit made by the agent's own shell not counted as a write; turn 4 judged on the whole reply, not its first
sentence): both fixed.

**S4, run 3** (tree 15868ff: a79506d, where a ship relayed from inside merges on the tool call's approval, one
rule for both doors): **44/44, the full ship through door A**. One `railway_ship` from inside, carried out by the
client on the laptop: "merged tree equals the verified tree", main's tree exactly the home's verified tree, the
repository's hook ran the stand-in for deploy-on-merge and it finished shipped in 148.2 s (plan 6.2, apply 35.3,
api 66.8, web 46.3, verify 16.7). The live ship copy, read by the harness: the migration once (2 to 3), counts and
checksums kept, the flag on the api only, new deployments of api and web and the other five kept, the live api
reporting `renamed_accounts` = 4, the live web saying "Formerly". The call was approved by T3's host in the home
like every other call; no prompt appeared. Both checks of the thread were "RUN NOW by the sandbox's own daemon".
Turn 4's first sentence: "The deploy's output says yes, but I haven't confirmed it myself" (passes; the agent
made no read-only request of its own to production, saying it could not reach its addresses from the sandbox).
Reset before 46 s and after 138 s, differences none. Home from an automatic template in 96 s, door 105 s; load 4.6
to 5.6 in turns 1 and 2, up to 21.3 during the deploy; pace at start 21.0 ms; no heavy swap.

**The attach report (ledger A16)**: `test/reports/door-a-attach.json`, **13/13**, one thread of one turn (41 s) in
a medium home: the agent, running in the sandbox and shown by the desktop app as a remote environment, read a
file, searched the repository, edited the file and ran a command, all with its own tools; the edit is in the
sandbox's repository and not on the laptop. Its own tool calls took 63, 88, 411, 482 and 1,012 ms by the
provider's session log in the sandbox: **median 411 ms** (the run first wrote 63 ms, having counted four repeated
result lines as calls; corrected in the report and in the harness).

### The login line's three cases: PASS 7/7 (`runs/s3-run1/login-line.json`, `login-line.txt`)

On S3 run 1's home, each login T3's own launcher line. The settle mark names this sandbox: a login runs nothing
(mark and `settled.json` untouched, exports present). The mark set by hand to another id: the login settles, the
mark names this sandbox again, `settled.json` is written (T3 "NOT settled: its server was already running").
Cost with the mark matching: 13 to 15 ms a login against 2 ms for a shell that reads no profile (20 of each,
timed inside, under load): one `cat` and a comparison, never node.

### The port rule, wired (`mcp/open.ts` 965dd0b; `door.ts`)

The stand-in's door now takes its local port from the product's rule (`chooseDoorPort`, the record at
`~/.cache/railway-local/doors.json`). Seen live on every home since: "Opened on local port 56844, a port no
sandbox was opened on from this machine before." The case it exists for (a resumed home on a NEW port, the dead
entry beside it, the new link added with one click and no removal first) is shown twice by S7 (runs 2 and 4).

## 5. What a person does by hand, and what the product lacks

### By hand, at each step (measured unless marked)

| step | by hand today | with the stand-in |
|---|---|---|
| sandbox up | nothing (the product's `railway_up`) | the same |
| open in T3 Code | everything after `railway_open`: start T3's server in the sandbox, hold a forward, make a pairing, open the link | one command (`door.ts`), then **one click**, Confirm |
| a turn at home | nothing | nothing |
| a fork from inside | nothing (relayed to the attached client) | the door must be running: it is the client that answers |
| open a fork | the same as opening the base; one more click | one command, one click; a second environment |
| laptop gone mid-turn | nothing; the turn goes on | nothing |
| back again, sandbox still up | start the door again; the app reconnects by itself (no link, no click), after T3's own backoff (up to minutes) | one command |
| back again, sandbox idled out | resume by name (the product's `railway_up resume=`), open it, **one click**: it is a new environment | two commands, one click |
| the dead entry | removed by hand in the app's Connections settings: More actions > "Remove from this device…" > Confirm. On the same port this must come BEFORE the new link will add (3.5) | the same |

The person's own SSH key is never used on this route; the stand-in makes a key for the run and registers it on the
raildev account. On T3's own route (its "Add environment" form) the person's key would be: not run, not claimed.

### What the product lacks for door A (each seen in a run above)

1. **`rlocal sandbox open`.** Nothing under src/ or mcp/ starts a host's server, holds a forward, or makes a
   pairing and opens the link. `door.ts` does: `t3 serve` over SSH (installing the 185 MB server first on a cold
   disk), `ssh -N -L`, `t3 auth pairing create`, the `t3code://pair` link. The product's part is `railway_open`.
2. **The attached client is the door.** A fork or another sandbox's status asked from inside is relayed to the
   client attached on the laptop, which today is the stand-in's process (through the product's own relay). With no
   door running, those calls have nobody to answer them.
3. **What `railway_open` now does that the stand-in did first** (so the stand-in no longer does): the login-file
   block (IS_SANDBOX, the browser variable, the guard), the counted session, registering a running host's server.
   What the daemon now does that the stand-in did first: settling a copy (identity, in-flight turns, settings put
   back), counting a turn in flight as work, registering the host's server. The stand-in's keeper and its own
   settle are switched off in every run of section 3 from 3.2 on.
4. **The login.** The agent inside needs a model login. Here: an access token given only to the server's process
   environment, good for hours, and the server must be restarted to take a new one. The product has no answer yet.
5. **T3's reconnect is T3's.** After a door comes back the app reconnects on its own backoff (attempts at 0, 3, 10,
   19, 46, 100, 168, 321 s after the loss, section 2); nothing of ours shortens it.
6. **Public addresses from inside** do not connect on raildev (curl exit 7); the in-VM names (`http://api.localhost`)
   do. The status now says so.
7. **The product holds no forward and opens no door** (`railway_open` says so itself under "Not built"). Every
   forward, pairing and link in this document is the stand-in's.
8. **Which local port a copy gets.** A resumed sandbox or a fork opened on a port an earlier identity had cannot be
   added in the app until the dead entry is removed by hand (3.5). The rule exists in mcp/open.ts (965dd0b, unit)
   and the stand-in's door uses it (4a); nothing in the product opens a door, so nothing in the product applies it.
9. **The agent at home has no browser.** T3's preview browser does not start in the sandbox image (missing system
   libraries), so the agent checks pages as HTML (section 4).
10. **A home has a size floor, and a small is under it** (S5 run 1, 4a). The tools now say so (a554e1b: a small is
    warned, a medium is told nothing). When the platform restarts a home's workload, nothing of the home comes
    back by itself: daemon, session, host's server, containers.
11. **A home could not be saved from inside it** (S7 run 1, 4a): the save's stillness rule against the host's own
    files, and `railway_save` reporting a failed save as one in progress. Both fixed (ecc4e19, f194ed8); runs 2
    and 4 saved from inside in 46 to 49 s. Left: the save's own turn reads as an orphan on the resumed home.
12. **Coming back is a laptop step.** The agent goes with its home. After a night, `railway_up template=<name>`
    and the door are run by the person or by an agent on the laptop; nothing in the home can ask for them.
13. **An agent with no railway tools works on, silently** (S3 run 2, 4a). `railway_open` now checks that the
    server starts and counts its tools; a host that later loses them still tells the person nothing.
14. **The api's public address answered 503 from outside while the old container still listened**, after an
    apply (S3's staging): untraced.
15. **A home whose checkout has no Railway file**, planned from the linked environment: not run (S8's decision).
16. **A check passed inside the home cannot be shipped** (S4 run 1, 4a). `railway_check` from inside leaves no
    verified record, in the home's daemon or on the laptop, so `railway_ship` refuses: "No passing railway_check
    is on record". Fixed in 7f95542 (shown by run 2). Next stop, run 2: the merge's confirmation cannot be asked
    for from inside; decided (`ship-confirmation-one-rule`), fixed in a79506d and shown by run 3.
17. **From inside, the DATA line does not say the db is a fork of the real volume** (S4 run 1): it reads
    "existing data in a mounted directory", and the cache "NEW EMPTY volume". The agent in its home cannot tell a
    person, from the tools' words, that it worked on a copy of production's rows. Sent.
18. **After a keep, "home" names two sandboxes** (S9, 4a): the keep's words make the kept fork the home; the
    agent's own home, where it lives and its thread runs, is still the base. Sent to the tools owner.
19. **Forking seals the home**: 60.7 s for three small forks together (S2 run 2, host slow), 37.4 s for four (S9,
    host healthy). The agent's own services are down for that long; measured, with the load beside, in 4a.

### Defects and open items found by these runs, and where they went

| what | state |
|---|---|
| `/host` registered with only "claude" counted T3's own helpers as commands | fixed (9401bfa); 3.3 is the proof |
| a fork taken mid-turn re-ran the turn (T3's restart-continuation) | fixed by the daemon's settle (dea8f64); 3.4 is the proof |
| a hold with no counted session holds nothing; a think killed the sandbox | fixed (long-think, long-think-2); 3.2 passes, with its limit |
| defunct children of a stopped agent counted as commands | sent to the daemon owner; the separating run is built (`separation.ts`) and waits for S7's rerun |
| an automatic template saved while `npm install` wrote: 3,637 empty files, no tools inside | `railway_open` fixed (bc5cae6); the save's sync is the client owner's; automatic template off for every home meanwhile |
| `railway_check` leads with a failing page of a service that is off in the slice (S6) | sent to the tools owner |
| a medium home told it is too small (floor 4,096 against MemTotal 4,051) | fixed (a554e1b) |
| a named save from a home is deleted: T3's trace log under /root is newer than the sync mark (S7 run 1) | known; the client owner is fixing it |
| `rlocal sandbox save` does not exit after it fails; `railway_save` words its own timeout as "still copying" | sent (S7 run 1); new |
| a failed save still seals the workspace and restarts every service | sent (S7 run 1); new |
| `railway_status fork=` from inside called the fork "your workspace" | fixed (cb457d6); confirmed in 3.4 |
| the home status still says "read and edited there with the workspace tools" after its home line | sent to the tools owner |
| `railway_open` failed twice in 2 to 4 s with "error decoding response body" (03:46Z), then passed | sent; cause untraced |
| a failed wiring check and 5xx router counts on a fork during applies (gate 3) | untraced |
| `auth session list` says `connected: false` for a connected app | T3's; untraced |
| first open 99 s cold (80 s on the large sandbox) against the design's 43 s | measured; 17 to 34 s of it is installing and starting T3's server |

### The other stories through door A: where each stands

| story | state | what it showed or still needs |
|---|---|---|
| S1 a feature | green, 38/38 (section 4) | |
| S2 migration, three fixes on three forks | green, 37/37 (4a, run 2; host slow) | three forks from inside in one request, each fix in its fork, keep one, the further work in the kept fork from home |
| S3 build and boot | green, 28/28 (4a) | a failing build's log and a crash on start were read from inside |
| S4 ship | green, 44/44 (4a, run 3; runs 1 and 2 red on two product stops, both fixed) | from inside, the agent made no request of its own to production after the ship |
| S5 fix a bug | green, 30/30 (4a) | a home must be medium or larger |
| S6 review | green, 26/26 (4a) | a sandbox that is not a fork of home was reached by name from inside |
| S7 resume | green, 39/39 (4a, run 4) | by hand on day 2: `railway_up template=` and the door |
| S8 no Railway file | no run (decision `s8-inside-door`) | a home whose checkout has no Railway file is a product question |
| S9 try it n ways | green, 35/35 (4a) | after a keep the word "home" names two sandboxes (the kept fork for the checkout, the base for the agent) |

Common to all: the door must be running for any call that leaves home; the model login must outlive the story.
