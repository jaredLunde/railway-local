# Workspace: the sandbox is where the work happens

Status: proposed 2026-12-05. Replaces the withdrawn `code-model.md`. Not final until the independent
design review recorded at the bottom has passed. `docs/ARCHITECTURE.md` becomes the authority once
this is built.

## Research

**What a sandbox is.** An isolated machine holding a workspace: code, dependencies, running
processes and, here, a copy-on-write fork of production's data. It exists so work can happen in it
safely, be discarded, be copied, or be resumed.

**Two patterns** (LangChain, "The two patterns by which agents connect sandboxes"; OpenAI sandbox
agents; Tensorlake). They differ only in where the agent's loop runs:

| | Agent in sandbox | Sandbox as tool (agent outside) |
|---|---|---|
| Agent loop and keys | inside the VM | outside |
| Where code is read, edited, run | in the sandbox | in the sandbox, through tool calls |
| Cost | keys inside; agent updates rebuild the image | latency on every call |

In both, the workspace is the sandbox. "Outside" is about the agent's brain and keys.

**How coding agents use them** (Cloudflare Sandbox, Fly.io, Mistral, Replit, Docker Sandboxes): make
a sandbox, clone the repo into it, edit and test there, push a branch or open a pull request. The
user's own working tree is not touched; changes stay in the sandbox until a branch is fetched or
pushed.

**Forking** (Vercel `Sandbox.fork()`, Tensorlake, Morph) exists to run variations in parallel from
one prepared state and keep the best. It works because the code is in the thing being forked.

**Local edit synced to a remote environment** is a real pattern (Okteto, DevSpace, Tilt, Skaffold),
for a person who wants their editor while the app runs in a cluster. It is not how agent sandboxes
are built. The first version of this project built that pattern.

**How Railway's sandbox is meant to be used** (the sandbox product's own page and schema in the
monorepo, read directly 2026-12-05). "Isolated Linux VMs for coding agents and untrusted code…
run commands in it; read and write its files… Prepare once, branch many… Fork a checkpoint five
ways. Keep the winner." Its quick start:

    railway sandbox create --private-network
    railway sandbox exec -- git clone https://github.com/you/app /app
    railway sandbox exec -- bash -lc 'cd /app && npm ci'
    railway sandbox checkpoint create app-ready
    railway sandbox create --checkpoint app-ready
    railway sandbox exec -- bash -lc 'cd /app && claude -p "fix the failing test"'

The code is in the sandbox from the first step. This design is that, with the app's services and
forked production data running beside the code. Other Railway products are out of scope here.

**What exists in the platform at HEAD, measured from an outside client on raildev 2026-12-05**
(medians, n=20, one warm sandbox). An earlier version of this section listed a batch exec and
socket reuse as existing; both claims were wrong (the batch was another agent's uncommitted code;
reuse is refused by the sandbox image's vm-init on raildev).

| Path | Works on raildev | Latency |
|---|---|---|
| Token mint (`POST /api/v1/shell-sessions`), valid 300 s | yes | 558 ms |
| `/ws/exec`, new socket per command | yes | 1,076 ms (socket open alone ~490 ms) |
| `/ws/exec` with socket reuse | no: needs a newer vm-init in the image (outside our scope) | n/a |
| `/http/exec` | failed, cause being captured | n/a |
| `/ws/files` on one open socket | yes | stat 314 ms; read 1 KB 640; write 1 KB 946; list 785; read 1 MB 904; write 1 MB 1,975 |
| `sandboxExec` mutation via Backboard (deprecated) | yes | 1,891 ms |
| `railway sandbox exec` CLI (what rlocal uses today) | yes | ~2,300 ms |

Each gateway-to-VM request costs about 310 ms on raildev whatever its size; whether that is per
stream opened or per message, and what production's figure is, is being measured. The open
question that decides the client design: the round-trip time of messages on one held-open exec
stream to a helper process inside the sandbox.

Also available: SSH, scp and port forwarding; preview domains; named checkpoints, templates built
from instructions, forks of disk plus volume forks; a base image with git, gh, rg and fd. There is
no repository parameter at create: cloning is an exec after boot. Sandboxes idle out to destroy.

## The model

1. **The sandbox holds a git repository at `/work/<project>`**: the workspace. It is a real clone
   with history, on a branch named for the sandbox.
2. **The agent's loop runs outside. Its hands are tools that act on the workspace**: read, write,
   edit, search, list, and run a command in the workspace or in a service's container. Every tool
   names the sandbox (or fork) it acts on.
3. **A save in the workspace is what triggers the rebuild**, by a watcher inside the sandbox. There
   is no copy step between "the agent edited" and "the sandbox has the code", so there is no stale
   code to answer on. A tool that runs something waits for the rebuild its own edits caused.
4. **A fork is a copy of the whole machine: workspace and data together.** Each fork is on its own
   branch from the moment it exists. Trying something n ways means editing each fork's workspace,
   or running a different command in each; both are the same operation.
5. **Work leaves a sandbox as git refs.** Commits in a sandbox are fetched into the user's
   repository under `refs/rlocal/<sandbox>/…` (and pushed to the project's remote when it has one
   and the user asks). The user reviews and merges branches as they always do.
6. **Nothing is stranded.** Before a sandbox or fork is destroyed, uncommitted changes are committed
   to a work-in-progress ref and every ref not already outside is fetched out. Destroy does not
   proceed until that has succeeded, unless the caller explicitly discards the work by name.
   Keeping one fork of n does this for the n-1 others too, so a losing attempt can still be read.
7. **A sandbox is identified by the platform, not by a folder on a laptop.** Backboard's record
   (project, environment, name, labels, lineage) is the truth about which sandboxes exist and how
   they relate. A checkout holds at most a pointer to the sandbox it last used. Any machine or
   conversation with access to the project can pick a sandbox up by name.
8. **A template is a saved workspace-and-build with no data.** Starting from one gives yesterday's
   repository state and build cache on fresh forks of the environment's current volumes; the
   workspace is then brought to the wanted commit by git, inside the sandbox.

## Where the code comes from

- **From the project's repository** when the environment's services name one: cloned in the sandbox
  at the deployed commit (or a named branch), with credentials that never enter the feed, tool
  results or the workspace's git config.
- **From the user's checkout** when the work starts there: the checkout's history is sent once as a
  git bundle and cloned in the sandbox; uncommitted changes are sent as one commit on top, marked as
  such. This is a seed, done once at creation. After it, the sandbox is the workspace and the
  checkout is not consulted again.
- Re-seeding an existing sandbox is refused: it would destroy work. To bring new outside commits in,
  the sandbox fetches them like any git remote.

## The jobs

| Job | What the user asks | Where the agent works | How it ends |
|---|---|---|---|
| S1 iterate | change this, show me | the sandbox's workspace; each save rebuilds and is verified | a branch fetched out |
| S2 verify a migration n ways | which of these is safe on real data | one fork per candidate; each runs its command | verdicts; one fork kept |
| S3 build | build this feature | the workspace, across services, through failures | a branch fetched out |
| S4 ship | merge it | the branch that was verified is the branch that merges | production changed and checked |
| S5 debug | why is this broken | the workspace and the service's logs, on real data | fix on a branch |
| S6 review | let me look | the panel shows the sandbox's branch, commit, changes, preview | approve or comment |
| S7 resume | carry on from yesterday | the same workspace, from a template or a still-running sandbox | continues S1/S3 |
| S8 no Railway file, local | run this here | the local directory is the workspace (no sandbox) | same loop, local Docker |
| S9 try it n ways | try these approaches | one fork per approach, each with its own code and data | compare; keep one branch |

S8 is the one job whose workspace is a local directory. It uses the same watcher, build and check
code with a local target; it does not use the sandbox tools, and it is the only place a local
directory is a workspace.

## What changes, by layer

**Backboard** (generic sandbox capabilities; nothing rlocal-specific). Most of what this needs
already exists and is to be used as it is: resumable exec sessions and WebSocket exec, batch exec,
the Files API. To add only if measurement shows a gap: checkpoint without volumes; anything
missing for finding a sandbox by name and lineage; latency inside the existing session and file
paths.

**rlocal** (`src/`):
- seed and clone at create; no whole-tree upload; nothing ever deletes the workspace;
- the watcher and apply process live in the sandbox and watch the workspace;
- export of refs at destroy, at keep-one, and on request; the destroy guard of rule 6;
- records move from "belongs to this checkout" to "the platform knows; the checkout points";
- the local follower, upload manifests and tree-difference code are deleted. The local target
  (S8) keeps a watcher on the local directory.

**MCP** (`mcp/`):
- workspace tools: read, write, edit (exact-string replace), search, list, and run in the
  workspace; all take `fork=` like the existing tools; edits return when written, and say what
  rebuild they started;
- `railway_fork` gives each fork its branch; `railway_sweep` accepts either a command per fork or
  nothing (forks already edited) plus the common command and measurement;
- `railway_down` reports what was fetched out and where; `keep=` reports the winner's branch;
- instructions and skill teach: the code is in the sandbox; edit it there with these tools; your
  local files are not the workspace. The Changes view and the panel read the sandbox's own git.

**Panel**: branch, commit, uncommitted changes and diff come from the sandbox's repository.

## Risks, stated

1. **The agent's host has its own file tools that act locally.** An agent may edit local files out
   of habit. Mitigations: tool and skill wording; the workspace tools refuse nothing but the status
   tool reports "local files are not the workspace" when a local path under the project changes
   during a sandbox session; a story-level check that no local project file was modified. If real
   threads still do it, the fallback to evaluate is running the agent in the sandbox (the other
   pattern), which this design does not preclude.
2. **Latency.** Every read and edit is a call into the sandbox. Without the Backboard session this
   design is slower than the old one per operation. The session is therefore the first thing built
   and measured; the target is tens of milliseconds per file operation on a warm session.
3. **Credentials for private repositories** inside a sandbox. Scoped, short-lived, never persisted
   in the workspace. Seeding from the user's checkout needs none.
4. **Large repositories.** A full bundle can be big; shallow seed with later deepen is the fallback,
   measured before it is adopted.
5. **Migration.** The old path is removed, not kept beside the new one. Harnesses, storyboards,
   films and both published pages are redone on the new model.

## Invariants this adds

- A sandbox's workspace is never overwritten from outside after creation.
- No tool result reflects code older than the caller's last edit.
- Destroying a sandbox never loses a commit or an uncommitted change unless discarded by name.
- A fork's branch differs from its parent's from creation; two forks never share a branch.
- Credentials never appear in the workspace's git config, the feed or a tool result.

Each gets a test that fails when it is broken, including under crash, restart, lost connection and
two callers at once.

## Design review

(An independent reviewer that did not write this records here: date, what it checked against the
research and the code, objections, and whether each was resolved. Building starts when this section
shows no open objection.)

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
