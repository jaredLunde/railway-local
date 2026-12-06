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

### Gates 6c, 6d and the rest of the table: section 3

## 3. Lifetime: the long think, idle-out, resume; the fork settle

*(written when those runs end; see the table at the end of this file for what is in)*

## 4. Story S1 through door A

*(written when the run ends)*

## 5. What a person does by hand, and what the product lacks

*(written last)*
