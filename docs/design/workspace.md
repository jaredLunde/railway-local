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

**Railway's own use of sandboxes** (monorepo, read 2026-12-05). Railway's public copy: "Isolated
Linux VMs for coding agents and untrusted code… run commands in it; read and write its files…
Prepare once, branch many. Clone, install, and sign agents in once. Checkpoint the result, then
boot or fork copies per attempt… Fork a checkpoint five ways. Keep the winner." Every existing
consumer keeps the code in the VM and takes work out by git:

| Consumer | Agent runs | Code lives | Edits | Work leaves |
|---|---|---|---|---|
| Cloud agent | in the VM | cloned to `/app` | in the VM | `git push`, PR |
| Build agents | in the VM | `/app` (clone) | in the VM | push + PR, or publish |
| Dev studio | in the VM | `/app` | in the VM | `railway up` from the VM |
| Local Agent (remote MCP) | **outside** (the user's own Claude Code, Cursor…) | in the VM at `/app` | MCP tools `agent-bash`, `agent-read`, `agent-write`, `agent-edit` | ship |
| Dashboard chat agent | outside, in Backboard | cloned in the sandbox | exec + write-file tools | open a PR |
| Environment forks (MCP) | outside | cloned to `/workspace/<repo>` | `fork-exec` | `fork-push` to the fork's branch |

The only thing in the monorepo that syncs an outside tree into a sandbox is this project's own
dashboard panel. Local Agent is NOT the thing to build on. It is a feature of the cloud-agents product: it lets a
user's own coding agent do one cloud agent's work, bound to a `CloudAgent` record, its harness and
its chat (each step is written into that chat so the Railway Agent can take over). It shows the
same tool shape (run, read, write, edit acting in a VM) and nothing more. The correct base for this
project is the sandbox product's own primitives: exec sessions, the Files API, checkpoints and
forks, as the Railway SDK and CLI use them.

**Capabilities that already exist in the platform and must be used, not rebuilt:** durable,
resumable exec sessions (reattach by name) and WebSocket exec (`/ws/exec`); `sandboxExecBatch`
(1–100 commands in one call); a Files API (read, write, list, stat, mkdir, rename, remove) over
SFTP-on-WebSocket (`/ws/files`, scoped tokens); SSH, scp and port forwarding; preview domains;
named checkpoints, templates built from instructions, and forks of disk plus volume forks; a base
image with git, gh, rg, fd and the coding-agent CLIs; `safe-clone`. There is no repository
parameter at create: cloning is an exec after boot. Sandboxes idle out to destroy, not sleep.
This project used none of the session, batch or file capabilities: it opened a new exec per call
(about 2.1 s each) and built its own upload.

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
