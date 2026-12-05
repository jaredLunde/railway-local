# Spike: a Railway sandbox as a T3 Code SSH environment

Date: 2026-12-05. Time-boxed, evidence only, raildev only. One plain sandbox was created, used and
destroyed (project `rlocal-t3remote-d44a8661`, ledger `d44a8661-…`, status `cleaned`). No provider
was logged in and no credential from this machine was copied into the sandbox. `~/.t3`,
`~/.railway/config.json`, `~/.ssh` and the fixture projects were not written. Scratch files (scripts,
generated launcher, outputs) are in the session scratchpad under `t3remote/`.

Question: can T3 Code's "remote environment over SSH" use a Railway sandbox as the host, and what
would that give compared with driving the sandbox through MCP tools from outside?

## Short answer

- Every SSH operation T3's launcher performs works against a raildev sandbox from the command line:
  non-interactive exec with a script on stdin, `-N -L` forwarding, ControlMaster, scp/sftp.
- T3 v0.1.13's own remote launch script, run unmodified, **fails on the stock sandbox image**
  (exit 2) because of two things in the sandbox's exec environment. A one-line change inside the
  sandbox makes it pass. With that change the T3 server installed itself, started, and answered
  HTTP 200 from this machine through the forward. Claude Code and Codex are already in the image and
  report "not logged in".
- **Not tested:** the desktop app itself adding the sandbox as an environment (UI only; it would
  write `~/.t3`), a real provider session, forks, and idle destroy with a tunnel held.
- Inside the VM a file operation costs microseconds to about 2 ms. The network hop does not go away:
  one message round trip on a held forwarded connection is about 315 ms on raildev, the same figure
  this project measured per gateway-to-VM request. What changes is what pays it: the UI stream, not
  each of the agent's file operations.

## 1. How T3's SSH environment works (source and docs)

Sources: `docs/user/remote-access.md`, `docs/user/providers-claude.md`, `packages/ssh/src/command.ts`,
`packages/ssh/src/tunnel.ts`, `apps/desktop/src/ssh/DesktopSshEnvironment.ts`,
`apps/desktop/src/settings/DesktopSavedEnvironments.ts` in `pingdotgg/t3code` (main at `bbc36b3`, and
`tunnel.ts` at tag `v0.1.13`, the version installed here: `t3 --version` → `t3 v0.1.13`). The
installed `app.asar` contains the same launcher strings (`T3_ARCHIVE_VERSION=`, `ssh-launch`,
`__ssh-helper`).

The ssh invocations, in order:

1. `ssh … -G <alias>` to resolve hostname, user and port from the user's own `~/.ssh/config`.
2. Launch: `ssh -o BatchMode=yes|no -o ConnectTimeout=10 -o RemoteCommand=none -o RequestTTY=no
   [-p port] -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -- [user@]alias sh -c '<case>'`
   with a ~32 KB POSIX script on stdin. `<case>` is
   `case "${SHELL##*/}" in bash|zsh|ksh|fish|nu) exec "$SHELL" -l -c "exec sh -s -- <stateKey> [launcherId]" ;; *) exec sh -l -s -- … ;; esac`.
   The script writes `~/.t3/ssh-launch/<stateKey>/run-t3.sh`, downloads
   `t3-<version>-linux-x64.tar.gz` plus `SHA256SUMS` from the GitHub release into
   `~/.t3/runtime/versions/<version>` (curl or wget, tar, gzip, sha256sum), picks a port from 3773,
   runs `nohup env T3CODE_NO_BROWSER=1 run-t3.sh serve --host 127.0.0.1 --port <p> --base-dir ~/.t3 &`,
   waits for it, and prints `{"remotePort":…,"serverKind":"managed"}`. An existing server is reused.
3. Tunnel: `ssh … -o ExitOnForwardFailure=yes -o ControlMaster=no -o ControlPath=none
   -o ControlPersist=no -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -n -N
   -L <local>:127.0.0.1:<remote> -- host`, kept as a child process.
4. Pairing: the same stdin-script form running `run-t3.sh auth pairing create --base-dir ~/.t3 --json`;
   the desktop keeps the resulting bearer token, encrypted, in `userdata/saved-environments.json`.

What it requires of the host:

- Linux x64/arm64 (glibc) or Apple Silicon macOS; writable `$HOME`; curl or wget; tar; gzip;
  sha256sum or shasum; `ps`; outbound HTTPS to `github.com` releases (or a mirror via
  `T3CODE_RELEASE_BASE_URL` set on the desktop).
- **Node is not required in the packaged app.** The release archive is self-contained; Node
  (`^22.16 || ^23.11 || >=24.10`) is only needed in dev mode, where the desktop points at a source
  checkout. This differs from the brief.
- A login shell that does not fail. The launcher runs `$SHELL -l` or `sh -l`.
- Port forwarding (`direct-tcpip`). ControlMaster is optional: T3 only falls back to the user's own
  live ControlMaster when a fresh login fails authentication (2FA hosts).
- Host key already trusted: the app never answers a host key prompt.
- Docs: "Never run the T3 server as root (Chrome's sandbox rejects root)", or set
  `T3CODE_SERVER_BROWSER_SANDBOX=0`. This affects server-side browser tabs and HTML renders.

Provider authentication: "T3 Code drives your Claude Code installation, login, skills, and plugins."
The provider CLI must be on the remote login shell's `PATH`, and its login lives on the remote host:
`claude auth login` there (config dir `~/.claude` or a `CLAUDE_CONFIG_DIR`), or API keys set as
environment variables on the provider instance in T3's settings, which the remote server stores.
Either way the credential is on the remote host's disk.

Adding an environment without the UI: none found. `t3 --help` (v0.1.13) has no subcommand that adds
an SSH environment to the desktop app; `t3 environment link` links one T3 server to another for
agent delegation and takes a URL plus pairing code. The saved registry holds a token encrypted with
the OS keychain, so it cannot be hand-written. A headless route exists that skips the SSH feature:
run `t3 serve` on the host, forward the port yourself, and pair with `t3 pair` /
`t3 auth pairing create --json` (a `t3code://pair` link opens in the desktop app). Whether that link
completes without a click was not tested.

## 2. The sandbox as an SSH host on raildev (measured)

Sandbox `4618c3b8-…` in environment `e34d4020-…`, created with this project's `createProject` /
`createSandbox` helpers (`idleTimeoutMinutes: 30`, no volumes), `RUNNING` 34.1 s after the request.

| Question | Result | Evidence |
|---|---|---|
| Endpoint on raildev | `ssh.railway-develop.com` resolves to `127.0.0.1`; port **2222**, not 22 | `nc` to 22 refused; raildev agent listens on `127.0.0.1:2222`; ed25519 host key |
| User | `sbx:<environmentId>:<sandboxId>` | `buildSandboxUseCommands` |
| Auth | Public key registered on the Railway account. The raildev seeded user had none; this machine's three keys were refused | `Permission denied (publickey,keyboard-interactive)` in 2.2 s. Registered a throwaway key with `sshPublicKeyCreate`; deleted it afterwards |
| Non-interactive command | Works with `BatchMode=yes`; runs as **root**, `HOME=/root` | `uid=0(root)` |
| Connect + `true` | median **2.51 s** (2.46–3.27), n=20 | 19 ok, 1 failed |
| Transient failure | "Railway can't verify your SSH key right now…" then permission denied, at ~1.5 s | about 5 of ~75 connections during the spike |
| ControlMaster | Works; exec over the master **0.50 s** (first 1.14 s), n=10; `-O forward` works | |
| `-N -L` with T3's flags | Works; first answer through the tunnel 2.3–3.8 s | `forwarded-ok` |
| New TCP connection through the tunnel | median **481 ms** per HTTP GET, n=20 | |
| Round trip on one held forwarded connection | 1 B: **315 ms**; 1 KB: 316 ms; 64 KB: 522 ms; 1 MB: 1,211 ms (medians, n=30) | node echo server in the sandbox |
| scp / sftp | Work (sftp subsystem and legacy `-O`); **4.4 s** per small file up, 4.7 s down, byte-identical | one upload failed with `Connection closed`, three succeeded |
| Detached process outlives the ssh session | Yes (`nohup … &` still serving on later connections) | |
| Image | Ubuntu 26.04.1 x86_64, glibc 2.43; Node **v26.13.0** (mise), npm, curl, tar, gzip, sha256sum, git, gh, rg, fd, python3; **`claude` 2.1.314 and `codex` 0.166.0 preinstalled**; no wget, no t3 | `command -v` |
| Home | writable; 26 GB free | |
| Size (default) | 1 vCPU; 467 MB RAM reported before the T3 server, 1,235 MB after | `nproc`, `free -m` |
| Outbound | `github.com` release download and `https://api.anthropic.com` reachable (0.12 s) | |
| File operations inside the VM | stat 0.004 ms; read 1 KB 0.005; write 1 KB 0.48; readdir 0.11; read 1 MB 0.44; write 1 MB 1.6 (medians, n=200) | node, `/tmp` |
| Idle SSH connection keeps it alive | **Not verified.** By code, no | see below |

Idle, from Backboard's code (not run; a real test needs 30–60 min with the shared lock held): the
SSH controller calls `extendSandboxLifetimeSoon` when a connection is routed, once. When the idle
timer fires, the lifecycle workflow defers only if vm-init reports a session that is running or
ended within the idle window. Every ssh exec here appeared in `sandboxSessions` as an `EXEC` session
that ended when its command returned, including the ones that left `nohup` children running. No entry
was seen for the `-N -L` tunnel. So a held tunnel with a detached T3 server would not, on this
reading, stop idle destroy. `idleTimeoutMinutes: 0` creates a sandbox with no idle timer.

### The wall: T3's launcher fails on the stock image

Running T3's exact launch command against the untouched sandbox:

    sh: 13: shopt: not found
    sh: 21: shopt: not found
    sh: 103: [[: not found
    sh: 5: eval: Syntax error: "(" unexpected
    exit=2

Two causes, both confirmed:

1. `SHELL` is not in the exec environment (`env` over ssh shows `HOME`, `PATH`, `PORT`, `RAILWAY_*`,
   no `SHELL`; the command is run by `/usr/bin/bash -c`). T3's `case "${SHELL##*/}"` therefore takes
   the `sh -l` branch.
2. `/root/.profile` is byte-identical to `/root/.bashrc` (`cmp`), and `/bin/sh` is dash. `sh -l`
   sources it, hits bash-only syntax and exits 2 before reading the script. The docs' own check,
   `sh -lc "command -v claude codex"`, fails the same way.

With `SHELL=/bin/bash` exported by hand the same command succeeds. The fix used for the rest of the
spike, inside the sandbox only: insert `[ -n "${BASH_VERSION:-}" ] || return 0` as line 1 of
`/root/.profile`. After it, T3's command shape ran a stdin script, saw its arguments, and found
`node`, `claude` and `codex` (3.2 s).

Where a permanent fix would live: the image's `.profile` or the exec environment's `SHELL` are
outside what this project may touch; writing the guard at sandbox creation, or baking it into a
template, is inside rlocal.

## 3. T3's server in the sandbox

The launch, pairing and stop scripts were rebuilt from `tunnel.ts` at `v0.1.13` by evaluating its
template constants and applying the same placeholder substitutions as `buildRemoteLaunchScript`
(archive mode; no unresolved placeholders; `sh -n` clean), then piped to T3's ssh command.

| Step | Result |
|---|---|
| Cold launch (downloads the 185 MB archive, verifies, unpacks, starts) | `{"remotePort":3773,"serverKind":"managed"}` in **43.3 s** |
| Warm relaunch (reuse) | same output in 13.9 s and 8.8 s; a third attempt hit the transient key failure |
| Pairing script | JSON with a credential and `expiresAt`, 4.2 s (credential not recorded) |
| Forward `43773 → 127.0.0.1:3773`, GET `/` from this machine | **HTTP 200**, 23,506 bytes of T3's web app, first answer 3.8 s after starting the tunnel; later requests 0.50–0.64 s |
| On the host | `~/.t3/runtime` 492 MB; `server-runtime.json` says `serverVersion 0.1.13`, pid, port 3773; `t3 serve` RSS 256 MB plus a 26 MB `__process-launcher` |
| Provider state | `claude auth status` → `"loggedIn": false, "authMethod": "none"`; `codex login status` → `Not logged in`; no `~/.claude/.credentials.json`; no `ANTHROPIC`/`OPENAI` variables |
| T3 stop script | `{"stopped":true}` |

Stopped there, as instructed. What a real session would need: a Claude (or Codex) login performed in
the sandbox, or an API key entered in the remote server's provider settings. In both cases the
credential is stored on the sandbox's disk (`/root/.claude` or `/root/.t3/userdata`), readable by
anything running as root there, and included in any checkpoint, template or fork taken of that disk.

## 4. Cleanup

T3 server stopped; tunnels killed; `cleanup(ledger)` returned `{"sandboxes":1,…}`; afterwards
`project(id)` → "Project not found", ledger `cleaned`; throwaway key deleted (`sshPublicKeys` → `[]`,
ssh to the old target refused) and its files removed; lock released at 13:10:45 PST (held from
12:56:29).

## What is unknown

- Whether the desktop app accepts this target end to end. It needs an `~/.ssh/config` alias (port
  2222 on raildev, the `sbx:…` user, the identity) or the same typed into the UI; how the UI parses a
  user name containing colons was not tested.
- What T3 does when one of its two or three connections per connect hits the transient key failure.
- Idle destroy with a tunnel held (code reading above only).
- Production's figures. raildev shows the number of round trips, not production's latency.
- Anything about forks: whether a fork's disk carries `~/.t3` state consistently, and how T3 treats
  two hosts whose `~/.t3/userdata/environment-id` is identical. `workspace-review.md` M3 says a fork
  is restarted, which would mean no running T3 server in a fresh fork; not checked here.
- Whether T3's server-side browser works as root in this VM.
- Behaviour of a real agent turn on 1 vCPU with about 1.2 GB.

## Comparison for the nine jobs

Common to all, from the evidence: with the server and provider session in the VM, the agent's reads,
edits, searches and commands are local (0.004–2 ms per file operation measured) instead of 0.3–1 s
each through the gateway, and need no workspace tools, no "local files are not the workspace" rule
and no stale-code guard, because the agent's native tools point at the only copy. The model call
leaves from the VM. The UI pays about 315 ms per message round trip on raildev. Against that: the
model credential sits in the VM; each sandbox is a separate T3 environment that today can only be
added through the desktop UI; connect costs 43 s cold or 9–14 s warm plus 2.5 s per ssh connection;
the stock image needs the `.profile` guard; and nothing here keeps the sandbox from idling out.

| Job | Simpler or faster with T3 and the agent inside | Cost or break |
|---|---|---|
| S1 iterate | Ten edit-and-check turns pay no per-operation round trip; the watcher and the agent share a filesystem | Credential in the VM. Rebuild and check time is unchanged |
| S2 verify a migration in 3 forks | Inside one fork, running the migration is a local command | A thread belongs to one server. Three forks are three environments, each added by hand and each holding the credential next to forked production data. One thread comparing three verdicts still needs something outside (MCP) or T3's linked environments (beta, needs servers that can reach each other; these bind 127.0.0.1). Untested |
| S3 build | Same as S1 across services; failures are read locally | Default size is 1 vCPU; the T3 server takes about 280 MB before any build or agent |
| S4 ship | Nothing measured in its favour | Merging and changing production from inside a VM needs git and Railway credentials there as well |
| S5 debug | Logs and data are local to the agent; repeated attempts are cheap | Same credential exposure, on real data |
| S6 review | T3's own diff and terminal views read the sandbox's repository directly | The reviewer's app must have that sandbox added as an environment. Server-side browser tabs are documented not to run as root |
| S7 resume | T3 thread history is in `~/.t3` on the sandbox disk, so a still-running sandbox resumes where it stopped; warm relaunch 9–14 s | A sandbox that idled out takes the threads with it. A template of the disk would carry threads and credentials |
| S8 no-IaC local | No change; T3 already runs locally | None |
| S9 try 12 ways | Each fork's agent works at local speed and they run in parallel | Twelve environments to add and twelve places holding the credential; choosing a winner from one thread has no path inside T3 that was shown to work here |

Changes this would need outside Backboard, MCP and rlocal: none are strictly required by what was
run (the `.profile` guard can be written by rlocal at creation). Adding environments without the UI
would need a change in T3 Code. A clean fix for `SHELL` or `.profile` would be in the VM image or
the exec path. Keeping a sandbox alive while a tunnel is open would be a Backboard change if the code
reading is right.
