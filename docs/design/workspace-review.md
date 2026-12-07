# Independent review of `workspace.md`

Reviewed 2026-12-05 against `docs/design/workspace.md` at commit `9e14ccd`, `docs/DIRECTIVES.md`,
the withdrawn `code-model.md`, the sandbox product's own code in the monorepo, the public SDK
(`~/Code/railway-ts-sdk`), and public sources on agent sandboxes. The reviewer did not write the
design. Nothing was run live: every latency statement below is read from code, not measured.

Scope, by the owner's instruction: the sandbox product only. Other Railway products are not
compared.

**Verdict: build after the listed changes. Do not build as written.** The root decision (the
sandbox holds the code; the agent works there through tools; a fork carries code and data; work
leaves by git) is right and matches both the research and the sandbox product. Four objections are
blockers: as written, the design cannot keep its own "nothing is stranded" invariant, leaves its
largest risk to wording, does not say where exported work goes, and loses the secret filter the old
upload had. A fifth was raised from major the same day, on the design's own measurements: no
existing path reaches interactive speed on raildev, and one measurement decides whether any can
(B5, under "Major" where it was first written). 5 blockers, 12 major, 6 minor: 23 open.

Paths starting `packages/` are in `~/Code/monorepo`; `sdk/` is `~/Code/railway-ts-sdk`.

## What was checked

1. **Research.** LangChain's post and Deep Agents docs, Docker Sandboxes' git guide, Vercel's fork
   changelog and private-repo guide, OpenAI's sandbox agents guide, Cloudflare's Sandbox docs,
   Fly.io's background-agents write-up, E2B, Daytona and Modal references (links at the end).
2. **Railway's sandbox.** `packages/frontend/src/routes/sandboxes[.]md.ts`,
   `packages/backboard/src/controllers/sandboxes/` (CLAUDE.md, `exec.ts`, `exec-core.ts`),
   `packages/backboard/src/gateways/tcpProxy/{exec,ws}.ts`, `packages/backboard/prisma/schema.prisma`
   (model `Sandbox`), `packages/backboard/src/graphql/v2/schema/sandbox.ts`,
   `packages/tcp-proxy/handlers/ssh_listener/ws/` (exec reuse, pipeline, SFTP bridge),
   `packages/express-agent/images/sandbox-base/safe-clone`, and the SDK's `src/sandbox/` and
   `src/core/exec-socket-pool.ts`.
3. **Each of the nine jobs**, walked under the proposed model.
4. **Each invariant** against a concrete failure.
5. **Elegance**: owners, duplicates, what can be deleted.
6. **Speed**: where a session can live and what it costs.

## The pattern question: agent outside, or agent in the sandbox

For running the agent in the sandbox: the product's own quick start ends with
`claude -p "fix the failing test"` run inside the sandbox, the base image ships the coding-agent
CLIs, and the page says "sign agents in once" (`sandboxes[.]md.ts`, quick start and "The loop").
Cloudflare's coding-agent tutorial and Fly.io's write-up also run the agent inside. It removes
risk 1 completely (the agent's native tools are the sandbox's), removes per-call latency, and
survives a closed laptop.

For keeping it outside: the user's thread, approvals and the inline views live in the host (T3
Code, Claude Code); the user's model credentials would otherwise sit in a VM that holds a fork of
production data and runs the app's code, and a fork would copy them (LangChain: keys inside is the
cost of that pattern; Deep Agents docs: "Never put secrets inside a sandbox"); trying n ways is
coordination across n machines, which belongs outside any one of them; and a sandbox that idles out
would take the agent's transcript with it. Directive 7b also decides it.

Verdict: sandbox as tool is the right pattern here. But the design may not keep "run the agent in
the sandbox" as a fallback to be evaluated later (risk 1): that is two architectures. See B1.

## Blockers

### B1. Risk 1 is left to wording; nothing enforces "local files are not the workspace"

Evidence. In the sandbox-as-tool systems the research cites, the developer owns the harness and
the agent has exactly one set of file tools whose backend is the sandbox (Deep Agents: the standard
`read_file`/`edit_file`/`ls`/`grep` tools "act on the sandbox"; OpenAI: `apply_patch` paths are
relative to the sandbox workspace). No competing local tools exist, so the problem does not arise.
Here the host is not ours: its native Read, Edit, Grep and Bash stay enabled and point at a
checkout that, after "seed from the checkout", contains the same files. A model reading locally
gets plausible, silently stale content after the first sandbox edit; a model editing locally
changes nothing in the sandbox. The design's mitigations are tool wording, a status line, and an
after-the-fact story check. The status line needs something watching the local tree during a
sandbox session, which is the deleted follower returning. `docs/ubersandbox-scope.md` row F4
already records threads ignoring the skill pointer twice.

Required change.
- Make it enforced, per host, and say how: for Claude Code, a `PreToolUse` hook shipped with the
  plugin that denies native Write/Edit (and warns on Read/Grep) under the project path while a
  sandbox session is bound, with the denial text naming the workspace tool to use. For T3 Code,
  state what the equivalent is, or state that there is none.
- Before building anything else on top, run the measurement: real threads in both hosts, ten edits
  in a row (directive 5b), count native-tool touches of project files with and without the hook.
  Record the number in the design. The invariant becomes "zero", with a test.
- Remove "the fallback to evaluate is running the agent in the sandbox". If the measurement fails
  on a host, the design says that host is not supported for sandbox work; it does not switch
  pattern.
- Adopt M9 (one tool set for both targets) so the skill never has to say "your local files are not
  the workspace, except in S8".

### B2. "Nothing is stranded" is enforced in the wrong layer and cannot hold

Evidence. Rule 6 and the third invariant put the guard in rlocal's own destroy. A sandbox is also
destroyed by: the idle timer in Backboard's lifecycle workflow ("Sandboxes idle out to destroy, not
sleep", the design's own words; `packages/backboard/src/controllers/sandboxes/CLAUDE.md`, "Creating
a sandbox… starts an idle timer"; product page: "Destroy the attempts. Or let the idle timeout do
it"). The default idle timeout is 5 minutes on Trial and Free (also the maximum) and 30 on Hobby
and Pro (`packages/common/javascript/pricing/src/limits.ts:428-430`, `:540-542`, `:646-648`); the
reaper defers only while the guest reports a running or recent exec session. Also: the
`sandboxDestroy` mutation from the dashboard, the `railway sandbox destroy` CLI or the
SDK; and environment deletion (`performDestroyEnvironmentSandboxes`). None passes through rlocal.
The commonest real case is the plain one: the user goes to lunch, the idle timer fires, uncommitted
work and unfetched commits are gone. Other providers solve this at the platform (Modal: snapshot on
exit; Fly Sprites: checkpointed automatically, asleep when idle; E2B: pause keeps disk and memory).

Required change. Both of:
- **Export eagerly, not at destroy.** After every tool call that changes the workspace (debounced,
  off the reply path), snapshot uncommitted work to the work-in-progress ref and move new objects
  out to the export target (B3). Keep an "exported up to" mark per sandbox. Destroy then only
  checks the mark; it does not do the export for the first time under time pressure. A crash in the
  middle of an export leaves the previous mark; the export is idempotent and retried.
- **A generic Backboard capability** (in scope: Backboard): a sandbox can be created with "capture
  on teardown", so the idle reaper and every destroy path take a disk-only checkpoint before the
  machine goes, unless the caller passes an explicit discard. That needs the disk-only checkpoint
  the design already lists. State its retention and its place in
  `maxCheckpointsPerEnvironment`.
- Until the second exists, restate the invariant honestly: "rlocal's destroy never loses…", and
  list idle reap, dashboard destroy and environment deletion as known losses bounded by the eager
  export's lag. Test: kill the client mid-session, let the idle timer fire, assert what survives.

### B3. Where exported work goes is undefined, and contradicts rule 7

Evidence. Rule 5: commits "are fetched into the user's repository". Rule 7: a sandbox is not tied
to a folder; any machine or conversation can pick it up. So on a machine or thread with no
checkout (a sandbox seeded from the project's repository, or picked up elsewhere), rule 6 blocks
destroy until work is fetched into a repository that does not exist. The transport is also
unstated: there is no git remote for a sandbox. Backboard's exec path decodes output as UTF-8 text
and caps it (`gateways/tcpProxy/exec.ts:88-104`, `exec-core.ts:16`), so a bundle cannot travel on
its stdout.

Required change. Specify, in order:
- The export target is chosen at create and recorded with the sandbox: (a) a local repository path
  on the machine that created it, or (b) the project's git remote, as branch
  `rlocal/<sandbox-id-short>/<branch>`, or (c) none, in which case B2's capture is the only safety
  and the tools say so at create.
- The transport: `git bundle create` to a file in the sandbox, read out through the Files API
  (binary-safe, streamed: `sdk/src/sandbox/files.ts`), `git bundle verify`, then
  `git fetch --atomic`. Thin bundles against the last exported tips.
- What a second machine does: it can read and work in the sandbox; export goes to its own target or
  to the remote; the design says which and what the first machine sees.

### B4. Seeding and work-in-progress commits drop the secret filter the old upload had

Evidence. The old sync refused to send `.env`-style files and private keys
(`src/sandbox.ts:440`, `createIgnore(directory, { secrets: true, … })`;
`docs/ubersandbox-scope.md` row L3). The design's seed sends "uncommitted changes… as one commit on
top", and rule 6 commits "uncommitted changes" in the sandbox to a ref. An untracked, un-ignored
`.env`, key file or dump becomes a git object, is fetched to the user's repository under a ref,
and reaches the remote when "the user asks" to push. A fork copies it to n machines. Directive 11
(never print secrets) and the last invariant (credentials) do not cover this.

Required change. One rule, three places: seed commit, work-in-progress snapshot, and export all
apply the same secret filter as today and report what they left out, by name. A push to a remote
never includes a seed or work-in-progress commit unless the user names it. Test: an untracked
`.env` in the checkout and one created in the sandbox; assert neither is in any object reachable
from any exported ref.

## Major

### B5 (was M1; raised to blocker 2026-12-05 on the design's own measurements). Interactive speed is unproven, and the session has the wrong owner

Evidence, from code. Backboard's exec is one request, one new WebSocket: read the sandbox, sign a
token, open `wss://ssh…:2226/ws/exec`, run, terminate (`gateways/tcpProxy/ws.ts:107-245`). A
session held inside Backboard would be per-pod memory behind a load balancer, lost on every
deploy, and against the controller's rule ("without adding sandbox state to Backboard…
pass-through", `controllers/sandboxes/CLAUDE.md`). So a session, if there is one, is held by the
client (the MCP server process), straight to tcp-proxy. tcp-proxy supports many execs on one
socket (`exec_reuse.go`, `exec_pipeline.go`) only when the guest releases streams
(`exec_reuse.go:53`, `:274`), and the SDK's pool (`sdk/src/core/exec-socket-pool.ts`) relies on
that. New sockets are rate limited per principal: burst 50, 120 a minute
(`packages/tcp-proxy/config/defaults.go:145-146`).

Evidence, measured by the design's authors on raildev (design, "What exists in the platform at
HEAD"; not re-run by this review). The risk this review named is confirmed: socket reuse is
refused by raildev's sandbox image, which may not be changed. A new `/ws/exec` socket per command
is about 1.08 s; `/ws/files` on an open socket is 0.3 to 1 s per small operation, at about 310 ms
per gateway-to-VM request, so one file operation is two or three such requests; a token costs
558 ms every five minutes; `/http/exec` failed. There is no batch exec in the platform (the one
this review read at `exec-core.ts:292` is uncommitted work, as noted). At 1 s per call and 120
opens a minute, ten verified edits in a row (directive 5b) spend most of their tool time on
transport and can be refused with 429. **As measured today, the design's "tens of milliseconds per
file operation" is not met by any existing path, and the design fails its own risk 2 until one
measurement says otherwise.**

The one path left inside the allowed scope: a single exec, held open, running a helper inside the
sandbox (the in-sandbox rlocal runtime) that takes framed requests on stdin and answers on stdout.
It opens one stream, once, so it does not need stream release. Its message round trip is the
number that decides this, and it is being measured.

Required change. Write the decision into the design before building, both branches:

- **If a message on the held-open stream costs tens of milliseconds:** that stream is the only
  channel for read, write, edit, search, list and run (this also settles m2 and M4: every edit is
  one atomic step inside the sandbox). The MCP server owns one stream per sandbox. Specify what
  the measurement must also cover, because each can break it: the stream's life against the
  300 s token (does an open stream survive expiry, or is it cut); stdin flow control (8 credits of
  16 KiB, `exec_streams.go:23-27`) and 4 KiB output frames for a 1 MB read; the 10 s ping; the
  exec's time limit; reconnect after a drop (requests carry ids and are safe to repeat; the helper
  holds no state that a reconnect loses; a durable session name lets the client reattach instead
  of starting a second helper); two clients on one sandbox (one helper each, the workspace lock of
  M4 between them). The Files API is kept for bundles only.
- **If a message costs the same ~310 ms as any other gateway-to-VM request:** the floor is one
  such request per tool call, and the design changes shape, not pattern. Every tool does its whole
  job in one round trip: read takes several paths and ranges; edit takes several edits across
  files, all or none; search returns matches with context so no read follows; `run` can carry
  edits to apply first and returns the check result. The skill teaches batching. The target is
  restated as "one round trip per tool call, n ms each, measured", and the budget is argued
  against what a turn costs (a model call is seconds; directive 5b measures time per turn and the
  whole story, not time per file operation). State the per-turn and ten-edit story numbers that
  result. If those are not acceptable, the remaining option is the agent running in the sandbox,
  which removes the round trips and B1 together but gives up directive 7b, puts the user's model
  credentials beside forked production data, and loses the host's thread and approvals. That is
  the owner's decision under directive 9, taken once and written into the directives; it is not a
  fallback the design carries.
- **Is raildev the right place to judge this?** For counting round trips and our own overhead,
  yes, and directive 3 requires it. For the absolute figure, probably not: the two things that
  sink it (a guest too old for stream release, and a constant 310 ms per gateway-to-VM request
  whatever its size) are properties of raildev's image and network, not of the design, and
  tcp-proxy and the published SDK are built around reuse working. The review cannot check
  production (directive 11). So the design must state its cost as "round trips per operation ×
  the platform's request time", prove the first factor on raildev, and report the second as the
  platform's floor with the evidence (directive 3 allows exactly that). Two questions go to the
  owner, since both are outside what the agents may decide: whether raildev's sandbox image can be
  moved to one whose vm-init releases streams (a choice of image, not a change to one), and
  whether one read-only timing against a throwaway production sandbox is permitted. Do not design
  around a raildev-only constant (directive 5 says the same of VM boot), and do not claim a speed
  that only production would show.
- In "What changes, by layer": Backboard gets nothing for sessions. The uncommitted
  `sandboxExecBatch` in the monorepo extends a mutation `docs/ARCHITECTURE.md` section 3.2 calls
  deprecated; with a held-open stream it has no caller. Remove it or say who needs it.

### M2. "No tool result reflects code older than the caller's last edit" has no mechanism

Evidence. Rule 3: a save triggers the rebuild through a watcher; "a tool that runs something waits
for the rebuild its own edits caused". Failure: the edit tool writes and returns; `run` arrives
before the watcher has received the file event; nothing is rebuilding, so `run` proceeds on the
old build. Second failure: ten edits in a row (directive 5b) start ten rebuilds, most of
half-finished changes. Third: files changed by `run` itself (`npm install`, `git checkout`, a
code generator) are edits nobody counted. Fourth: two callers; whose edits does a run wait for?

Required change. Specify a workspace generation owned by the in-sandbox watcher: every observed
change bumps it; the apply process builds the latest and records "applied generation". `run` and
`check` first ask the watcher to flush (settle events, compare), take the generation, and wait
until applied ≥ that, or fail with the build error. Edits never start a build by themselves inside
a debounce window; a batch edit is one generation. Say what is ignored (`.git`, dependencies,
build output) and what a branch switch does. Test each of the four failures.

### M3. A fork is not "a copy of the whole machine", and nothing makes it a consistent one

Evidence. A fork is a disk checkpoint plus a re-fork of each volume, taken one after another:
"This clones the filesystem, not live processes/memory"; "n volumes and the rootfs are not one
atomic point in time" (`controllers/sandboxes/CLAUDE.md`, Forking and Volumes). The source must be
running, so a fork can land mid-write, mid-`git commit` (a copied `.git/index.lock` makes every git
command in the fork fail), or mid-build. The fork boots on its parent's branch: the branch switch
is a later exec, so "a fork's branch differs from its parent's from creation" is false for a
window, and stays false if the client dies in it. Processes are not copied: the watcher, the
apply process and the containers all start again, and `docs/ARCHITECTURE.md` I4 already records
that restored containers can run before the guard is back.

Required change. Define fork as a procedure with a ready state: in the source, take the workspace
lock (M4), flush the watcher, wait for or cancel the build, `sync`, checkpoint, release. In the
fork, before it is reported or accepts a tool call: guard first, clear stale git locks, verify the
repository (`git status` succeeds, HEAD matches the recorded commit), switch to its branch, start
the watcher, record lineage. A fork that has not completed this is not listed as usable, and the
next caller finishes or destroys it. Reword rule 4: a copy of disk and data, restarted. Put the
restart cost in S2 and S9's numbers.

### M4. Two callers on one sandbox, and destroy racing an edit

Evidence. Rule 7 invites any machine or conversation onto a sandbox. The edit tool is exact-string
replace; done as read, replace, write from outside, two callers lose an update. The Files API
writes the target in place (`ws_bridge_sftp.go`, `write_start`), so the watcher and any reader can
see half a file. Destroy: export, then destroy; an edit between the two is lost, breaking the
third invariant.

Required change. Edits are applied inside the sandbox in one step by the in-sandbox rlocal runtime
(one exec on the pooled socket: read, check the expected content hash, write a temporary file,
rename), so an edit is atomic and a stale one is refused, not merged. A workspace lock in the
sandbox serialises fork, export and destroy against edits; destroy sets "closing" first, after
which workspace tools refuse, then exports, then destroys. State whether two agents on one
sandbox is supported (recommended: yes for reads and runs, edits refused on stale content) and
test it.

### M5. Identity as specified does not exist in Backboard

Evidence. Model `Sandbox`: `name String?`, no uniqueness, no labels; `origin` is a fixed union;
lineage is `origin.sourceSandboxId` (`prisma/schema.prisma`, model `Sandbox`;
`controllers/sandboxes/types.ts`). The `sandboxes` query filters by environment and `active` only
(`graphql/v2/schema/sandbox.ts:497-520`). The GraphQL `Sandbox` type does not expose `name` and
`SandboxCreateInput` has no name field (`sandbox.ts:402-445`): a sandbox cannot be named or read
by name through the API at all today. So "found by name" needs a Backboard change, "labels" do not exist,
and the project, slice, branch and export target have no home. `refs/rlocal/<sandbox>/…` keyed by
a name collides when a name is reused next week. The checkout "pointer" is a second owner of
"which sandbox", beside Backboard and beside the CLI's own active-sandbox tracking.

Required change. Decide owners and write them down: Backboard owns existence, id, display name and
lineage; the sandbox's own disk owns what the workspace is (git says branch and commit; one small
file says project, slice, export target, seeded-from). Everything is addressed by id; names are
looked up, and an ambiguous name is an error listing the ids. Either add a per-environment unique
constraint on live names in Backboard, or do not promise names. Delete the checkout pointer: every
tool already names its sandbox, and the list comes from Backboard. Key refs by id (M6).

### M6. The refs namespace hides the work, and S4's claim is not true as stated

Evidence. `refs/rlocal/…` is invisible to `git branch`, editors and GitHub, and is not what "the
user reviews and merges branches as they always do" means. Docker Sandboxes, the closest shipped
equivalent, exposes a sandbox as a git remote (`git fetch sandbox-<name>`), so its branches are
ordinary remote-tracking branches. S4 says "the branch that was verified is the branch that
merges": a squash or merge commit is a different commit, and if the base moved, a different tree.

Required change. Export to `refs/remotes/rlocal-<id-short>/<branch>` (shown by `git branch -r`,
checked out the usual way), never force-updated; say who prunes them. S4: what is verified is a
commit id on a base commit id, both recorded; shipping pushes that commit to a branch on the
remote from the user's machine; the tool reports whether the merged tree equals the verified tree
and, when the base moved, says "not what was verified" and offers to verify again in the sandbox.

### M7. Credentials: the design does not say where one comes from

Evidence. "Cloned in the sandbox… with credentials that never enter the feed" names no source.
The sandbox API has no repository parameter (the design says so). `safe-clone` exists in the image
and keeps a token out of the saved remote URL, but the caller must supply `GITHUB_TOKEN`
(`packages/express-agent/images/sandbox-base/safe-clone`). The only credential rlocal has is the
user's own, which would enter a VM running the app's code beside it as the same user. Vercel's
guide passes a fine-scoped token for exactly this reason.

Required change. Default: no git credential ever enters a sandbox. Code arrives by bundle from a
local clone (M8) and leaves by export; pushing to the remote is done on the user's machine with
the user's own git. For the case with no local clone, name the broker (a Backboard call returning
a short-lived token scoped to one repository, read or write stated), pass it only as the
environment of the one `safe-clone` or push command, and test that it is in no file, ref, config,
process list after the command, feed or tool result, and not in a fork.

### M8. "Seed once from the checkout" is a trap as written

Evidence and failures.
- The user's uncommitted changes become a commit in the branch that later merges, while the same
  changes stay uncommitted in the checkout: checking out the exported branch there conflicts with
  the user's own dirty tree.
- "Re-seeding is refused… the sandbox fetches them like any git remote": commits that exist only
  on the user's machine are on no remote the sandbox can reach. S7's "brought to the wanted commit
  by git" depends on this.
- A full-history bundle of a large repository goes through 16 KiB stdin frames or the Files API on
  every cold start; the old upload sent a tree, not history. Cold start for S1 gets slower.
- A bundle carries no submodules and no LFS objects; private ones need credentials (M7). Builds
  fail in ways that look like code faults.

Required change. Define two operations. **Import**: a thin bundle of what the sandbox lacks,
fetched into `refs/remotes/host/*`; never touches the working tree; usable at any time, so
"re-seed" is not needed. **Seed**: import plus one checkout at create. The uncommitted snapshot is
a separate commit on a separate ref that the work branch starts from, labelled, and export reports
it apart from real commits. Starting from a template, import sends only what is new since the
template. State the measured cold-start cost for a small and a large repository and the rule for
submodules and LFS (supported how, or refused with a clear message at create, not at build).

### M9. S8 makes it two models

Evidence. "S8 is the one job whose workspace is a local directory… it does not use the sandbox
tools." So the skill must teach "use the workspace tools, your local files are not the workspace"
and also "use your own file tools, the local directory is the workspace", chosen by target. That
is the exact confusion B1 is about, written into the design. Deep Agents shows the alternative:
one tool set, the backend swapped.

Required change. One model: the workspace tools take the target, and for the local target they
act on the local directory (trivially fast). The agent always uses the same tools; native tools
are never the instructed path. If that is rejected, say why two is better and how the skill keeps
them apart.

### M10. S6 review is not designed

Evidence. "The panel shows the sandbox's branch, commit, changes, preview → approve or comment."
Nothing says where an approval or comment goes, who reads it, or what it changes. The panel reads
the sandbox's feed over HTTPS without credentials (`docs/ARCHITECTURE.md`, section 2, "Panel →
sandbox"), so review ends when the sandbox is reaped, and source diffs are served from a public
address. A reviewer who is not the author has no copy of the branch.

Required change. Say what a review is made of: the exported or pushed commit (by id), the live
preview, and the panel's diff computed from the sandbox's git for that same id. Say where a
comment lands (the agent's thread, a file in the workspace, a pull request) and what "approve"
does (nothing, or it triggers S4). Say what the panel shows after the sandbox is gone. Decide
whether an unauthenticated feed may carry source diffs.

### M11. S7 resume does not survive the platform's defaults

Evidence. "The same workspace, from a template or a still-running sandbox." Sandboxes idle to
destroy by default, so tomorrow there is usually no running sandbox (B2). A template is "a saved
workspace-and-build with no data", but a checkpoint of a sandbox with volumes forks every volume
("Checkpoints with volumes", `controllers/sandboxes/CLAUDE.md`); the design lists the disk-only
checkpoint as "to add only if measurement shows a gap". It is not a gap to be measured; rule 8
needs it. Checkpoints carry a key and nothing else, so which repository and branch one holds is
unknown without booting it. Yesterday's exported refs are in machine A's repository only.

Required change. Make the disk-only checkpoint a stated Backboard deliverable. Say whether a
template includes uncommitted work (it should; it is the workspace). Put the workspace's identity
file (M5) in the checkpoint and its summary in the checkpoint's name or a listing the tools can
read without a boot. Walk S7 on a second machine with no checkout and write down each step.

### M12. Long and repeated commands have no rule

Evidence. S2 runs a migration per fork. The connection drops, or the MCP server restarts, while it
runs: is it still running, did it finish, and does a retry run it twice? The platform has the
answer and the design does not use it: "exec with durable sessions: stream output live, detach,
reattach from another process. Commands outlive the client" (`sandboxes[.]md.ts`;
`sdk/src/sandbox/exec.ts`, `sessionName`, `detach`).

Required change. `run` takes or returns a session name; a command that outlives the tool call's
time limit is detached and read later by name; a retry with the same name reattaches and never
starts a second copy. A sweep records one session per fork. Test: kill the client mid-migration,
reconnect, get the one result.

### M13. The research section overstates what the sources say

Evidence.
- Docker Sandboxes: the default mounts the host working tree and "the agent edits your working
  tree directly"; only clone mode keeps it untouched. The design says the user's tree "is not
  touched".
- Cloudflare's tutorial and Fly.io's write-up, cited under "how coding agents use them", run the
  agent inside the sandbox. They support "the code lives in the sandbox", not sandbox as tool.
- The product quick start quoted in the design ends with an agent run inside the sandbox; "this
  design is that" skips the difference.
- Vercel `Sandbox.fork()` forks "the latest saved state, not the live in-memory state"; Railway's
  fork is disk only too. E2B, Daytona and Modal offer memory snapshots. "A copy of the whole
  machine" promises more than any disk fork gives.
- LangChain names latency as the main cost of sandbox as tool and stateful sessions as the remedy;
  that part the design has right.

Required change. Correct the four statements, and add what the surveyed systems have that the
design is silent on, each with "used", "not needed because…", or "missing": file API beside exec
(used; see m2), sessions that outlive the client (M12), port previews (exist), memory snapshots
(not available; consequence in M3), snapshot on idle or exit (B2), credential brokering (M7).

## Minor

- **m1. Work-in-progress commits must not touch the user's state.** Build them with a temporary
  index and `commit-tree`, never moving HEAD or the index, never running hooks (a `pre-commit`
  installed by the project's own install step would otherwise block or rewrite the snapshot). Say
  that ignored files are not captured.
- **m2. One channel for edits.** With M4, read/write/edit/search/list are all one exec to the
  in-sandbox runtime; the Files API is needed only for binary transfer (bundles). Say so, and
  write files as temporary plus rename so no reader sees half a file.
- **m3. Delete list.** The "Backboard: sessions" bullet (B5); the checkout pointer (M5); a second
  batching path (B5); the status-line detector for local edits (B1); the word "labels" (M5).
- **m4. Keeping one of n exports n-1 forks first.** Run the exports side by side and put the time
  in S2 and S9's numbers; with B2's eager export it should be near zero.
- **m5. Name the cases the tests cover.** Line endings (`.gitattributes`, a Windows checkout), file
  modes, symlinks, a file larger than the tool's cap, a path outside the workspace, a deleted
  file, a rename that changes only case.
- **m6. One table: invariant, mechanism, owner, failing test.** The design promises a test per
  invariant "under crash, restart, lost connection and two callers" and names none. The scenarios
  in this review are the list to start from.

## The jobs, walked

| Job | Where it breaks or drags under the design as written |
|---|---|
| S1 iterate | Risk 1 on every turn (B1); edit-then-run race (M2); ten edits, ten builds (M2); cold start pays a history bundle (M8). Per-edit cost should fall from a ~2.5 s sync to one call if B5 measures out. |
| S2 migration n ways | Forks restart everything and are not atomic with data (M3); a dropped connection can double-run a migration (M12); n-1 exports before keep (m4). |
| S3 build | Same as S1, plus `run`-made changes uncounted (M2) and long installs past the call limit (M12). |
| S4 ship | Hidden refs (M6); merged commit is not the verified one (M6); push needs a credential path (M7); seed snapshot rides into the merge (M8). |
| S5 debug | Works; logs and data are in the sandbox. Risk 1 on reads: local source no longer matches what runs (B1). |
| S6 review | Undefined outcome, dies with the sandbox, public diff (M10). |
| S7 resume | Usually no running sandbox (B2, M11); template without data does not exist yet (M11); local-only commits cannot be "fetched" (M8). |
| S8 local | A second model for the agent (M9). |
| S9 n ways | As S2; plus each fork's branch is not its own until a later step (M3). |

## The invariants, each against a failure

| Invariant | Failure | Survives? | Missing rule |
|---|---|---|---|
| Workspace never overwritten from outside after creation | Import of new outside commits; template resume "brought to the wanted commit" | Unclear | Import never touches the working tree (M8) |
| No result on code older than the last edit | Run arrives before the watcher's event; second caller's edit | No | Generation barrier (M2) |
| Destroy never loses work | Idle reap; dashboard destroy; environment deletion; edit between export and destroy; crash mid-export | No | B2, B3, M4 |
| A fork's branch differs from creation | Client dies between boot and branch switch; fork taken mid-commit | No | Fork ready state (M3) |
| Credentials never in config, feed or result | Token in a process's environment, copied by a fork taken mid-clone; secrets as files in commits | No | M7, B4 |

## Sources

- LangChain, the two patterns: https://www.langchain.com/blog/the-two-patterns-by-which-agents-connect-sandboxes
- Deep Agents sandboxes: https://docs.langchain.com/oss/python/deepagents/sandboxes
- Docker Sandboxes, git: https://docs.docker.com/ai/sandboxes/workflows/git/
- Vercel Sandbox fork: https://vercel.com/changelog/vercel-sandbox-supports-forking
- Vercel, private repositories: https://vercel.com/docs/sandbox/examples/clone-a-private-git-repository
- OpenAI sandbox agents: https://developers.openai.com/api/docs/guides/agents/sandboxes
- Cloudflare, coding agent runner: https://developers.cloudflare.com/sandbox/get-started/build-a-coding-agent-runner/
- Fly.io, background coding agents: https://fly.io/learn/background-coding-agents-pr-workflow/
- E2B SDK reference: https://e2b.dev/docs/sdk-reference/js-sdk/v2.14.1/sandbox
- Modal sandbox snapshots: https://modal.com/docs/guide/sandbox-snapshots
- Daytona fork and snapshot: https://www.daytona.io/changelog/sandbox-fork-and-snapshot-endpoints

Read through search summaries rather than in full: OpenAI, Cloudflare, Fly.io, E2B, Modal, Daytona.
Read directly: LangChain, Deep Agents, Docker, Vercel fork.

## Not verified

- No latency was measured by this review. B5 quotes the design's measurements; they were not re-run.
- The round trip of a message on a held-open exec stream (B5) is not known yet.
- What hooks T3 Code offers (B1) was not checked.
- Whether `/ws/files` activity alone defers the idle reaper was not traced; the reaper's comment
  names exec sessions only.

## Responses

Written 2026-12-05 by the author of `workspace.md` v2, not by the reviewer. One entry per
objection: how v2 resolves it and where. Section numbers are v2's. Nothing in v2 is built or run;
"resolved" below means "the design now says", and each entry names what still waits on a
measurement. Three directions from the owner arrived after the review and shape several answers:
no blocking of the host's tools (B1); both patterns may have to be supported, so v2 is one core
with two doors (directive 7c); and nothing is stated as known unless run or read first-hand
(directive 6b).

**On "The pattern question".** The review's verdict was sandbox as tool, with agent-in-sandbox
removed as a fallback. The owner has since directed (7c) that both may be needed. v2 therefore does
not carry agent-in-sandbox as a fallback for a failing door B, and does not exclude it either: the
workspace core is the same under both, door B (tools) is designed in full, and door A (remote
environment) is stated as what the core provides, what is unknown, and a decision rule per unknown
(section 9). The review's reasons for keeping the agent outside are kept as the costs of door A
(section 1, "What each pattern costs here").

### Blockers

- **B1. Declined in part by the owner; resolved by a different means.** The required per-host
  enforced block (a `PreToolUse` hook denying native Write/Edit) is **declined by the owner**:
  the design must not block, intercept or restrict the host agent's own tools or the user's own
  files; that is heavy-handed and wrong for a developer tool (v2 rule 13). The reviewer is asked to
  judge the alternative on its merits (section 8.4): one tool set for every target, so the only
  instruction is "work through these tools" (adopts M9); tools shaped to be the better choice (one
  round trip, several files, results carrying build and check state); every result names sandbox,
  branch and generation; detection without a watcher (a baseline taken at attach and compared on
  each `status`, reported as information with an offer to import; nothing refused); and a
  local-touch count recorded for every storyboard run, target zero, on the scoreboard (W16). The
  "fallback to evaluate" sentence is gone. The required measurement (real threads, ten edits,
  counted) is kept as build step 1 (baseline) and step 7 (after). Not done: the "zero" is a
  measured target, not an enforced invariant, and v2 says so. Through door A the problem does not
  arise, since the agent's native tools are the sandbox's.
- **B2. Resolved in design: sections 4, 6.6, 10 ("What can be lost"), 11.1; W3, W4.** Both required
  changes are adopted. Export is eager: the daemon snapshots on every generation change and an
  attached client exports; destroy only checks. The client heartbeats while attached. Backboard
  gains capture on teardown inside `teardownSandbox` (the one function idle reap, every signalled
  destroy and environment deletion reach, read in the code), disk-only, kept 7 days, own cap of 20
  per environment outside `maxCheckpointsPerEnvironment`, skipped by an explicit `discard`. Two
  things differ from what was asked, and are stated in v2: (1) environment deletion takes no
  capture, because a checkpoint is a row of the environment and is deleted with it; there the
  eager export is the only protection. (2) A generic `prepareCommand` runs before the capture, so
  the capture is of a sealed machine (needed for B4-like secrecy and for the two architecture
  findings, section 7.4). The loss table states each case honestly. Unmeasured: capture time,
  export time.
- **B3. Resolved in design: sections 3 and 4; rule 4.** Target chosen and recorded at create: the
  user's repository when work started from a checkout, otherwise a bare repository under the rlocal
  home keyed by sandbox id (which is also where a project's repository is cloned, on the user's
  machine, when there is no checkout). Option (b) of the review, the project's git remote as export
  target, is not adopted: it needs a credential in or near the sandbox (M7). Transport as required:
  `git bundle` in the sandbox, read through the Files API, `git bundle verify`, `git fetch --atomic`,
  thin against the target's tips; seeding is the same path reversed. A second machine exports to
  its own target; the first sees it only after a push.
- **B4. Resolved in design: rule 6, sections 3 and 4; W5.** One filter (`secretFile` and the ignore
  rules of `src/sync.ts`, the old upload's) at seed, import, snapshot and export; left-out files
  are named. Added beyond the request: a branch whose new commits add a secret-named path is
  refused at export, which catches a force-added file. Pushes exclude seed-snapshot and
  work-in-progress commits unless named. The test asked for is W5.
- **B5. Resolved as a decision rule, not an outcome: sections 8.1, 8.2, 8.5; W15.** The session is
  the client's; Backboard gets none; `sandboxExecBatch` has no caller and is to be removed. One
  held-open exec stream per sandbox to a connector that relays to the in-sandbox daemon; the Files
  API for bundles only. Cost is stated as round trips × T. The tools take the shapes the review
  required for the slow branch regardless (multi-path read, multi-file all-or-none edit, search with
  context, run carrying edits and returning the check), so each tool call is one round trip and the
  measurement changes only the constant. Go at T ≤ 50 ms; go unchanged at T ≈ 310 ms with the
  target restated per turn and 310 ms reported as raildev's floor; if the stream cannot be held,
  door B is not built past the local target and the numbers go to the owner. The list of what the
  measurement must cover is in 8.5 (token expiry, large frames, concurrency, reconnect, two
  clients). One difference from the review: the connector is an ephemeral exec and is not
  reattached by durable name. All state is in the daemon, so a reconnect is a new connector and
  repeated request ids return stored replies; a durable helper would count as a running session
  and keep an abandoned sandbox from idling. Durable names are used where they are needed (M12).
  Coordinator's answers to the two owner questions: production is never timed; a newer raildev
  image is being looked into and v2 does not depend on it. T is unmeasured.

### Major

- **M2. Resolved in design: section 6.2; W2.** A generation owned by the daemon's watcher, raised
  by every change whoever makes it; builds coalesce on the latest with safe cancellation; a flush
  barrier (sentinel file event, then applied ≥ current) in front of run, check, logs and status;
  files changed by a run raise the generation and the reply says so; what is ignored is stated; a
  branch switch is one generation. The four failures are W2 (a) to (d). Stated limit: a command an
  agent inside the sandbox runs with its own shell is outside the barrier; `rlocal wait` exists
  for it.
- **M3. Resolved in design: sections 6.4, 7.1, 7.2; rule 3; W6, W7, W12.** Fork is a procedure with
  states. The source is sealed: requests drained, no git process, workload containers stopped and
  removed, synced. In the fork the daemon runs a ready procedure before serving anything: no
  containers, guard verified, stale git locks removed, repository verified against the HEAD
  recorded at seal, own branch, manifest, then services. A copy is recognised by its id differing
  from the manifest's, so an interrupted procedure is finished by the next caller. Data: the
  instants differ but nothing writes between them because the source's containers do not exist;
  the production-fork case is stated as crash recovery, verified by a check row. Rule 4 of v1 is
  reworded. Restart cost is in S2 and S9 and is unmeasured. Stated limit: the seal cannot stop
  direct writes by a process in the VM; they are listed in the fork's result.
- **M4. Resolved in design: sections 6.3, 8.3; W3, W8.** Edits are applied by the daemon as
  compare-and-replace on the content hash, temporary file and rename, all or none across files; a
  stale edit is refused. A persisted lock with `sealing`/`sealed` and `closing` orders fork, save
  and destroy against requests; destroy sets `closing`, exports, destroys. Two agents on one
  sandbox are supported as recommended.
- **M5. Resolved in design: section 5; rule 9; W13.** The platform's id is the identity; lineage is
  `sourceSandboxId`; the label, project, slice and export-target kind live in a manifest on the
  sandbox's disk; labels are resolved by listing the environment's sandboxes and an ambiguous one
  is an error listing ids. Backboard is not given names or a uniqueness constraint: the review
  offered "or do not promise names", and v2 promises labels only as resolved by listing. The
  checkout pointer and the word "labels" for Backboard are deleted. What remains on the user's
  machine is listed with reasons.
- **M6. Resolved in design: section 4 (refs), section 10 (S4).** Export goes to
  `refs/remotes/rlocal-<id8>/<branch>` under a remote named for the sandbox, never force-updated
  (a rewritten branch keeps its old tip under a numbered name); pruning is the user's or a named
  discard. S4 records the verified commit, tree and base, and after the merge states: same tree;
  squashed with the same tree; or not what was verified because the base moved, with the offer to
  verify again.
- **M7. Resolved in design: rule 8, section 3; W10.** No git credential enters a sandbox. With no
  local clone, the client clones on the user's machine with the user's own git and seeds from that;
  no broker is added. Pushing is done on the user's machine.
- **M8. Resolved in design: section 3; rule 7; W1.** Seed and import are separate. Import is a thin
  bundle into `refs/remotes/host/*` and never touches the working tree; using it is a merge in the
  sandbox. The uncommitted snapshot is a separate labelled commit, built without touching the
  user's index, reported apart at export and ship. History is full for the seeded branch; a
  shallow checkout, submodules and LFS are each refused at create with the reason (v2 states that
  refusing submodules and LFS is a regression against the old upload, and tracks support). Seed
  time is unmeasured; the rule if it is too slow is a template, not a shallow seed.
- **M9. Resolved in design: rule of section 2, sections 8.2 and 10 (S8).** One tool set; the local
  target is the same daemon on the user's machine reached over its socket. The agent is told
  nothing different for S8.
- **M10. Resolved in design: section 10 (S6), section 11.5; W14.** A review is of a commit id; the
  panel is read-only with no approve control; a comment goes to the agent's thread; approval is the
  person's merge; after the sandbox is gone the exported commit (and pull request, if pushed)
  remains. Diffs are never public. **Existing exposure found and listed as a correctness fix:**
  today's `/_rlocal/changes.json` serves a unified diff per file from the public domain without
  credentials (`src/state-feed.ts`, `patch`). It is removed, with failure text, as build step 6.
  The authenticated path proposed (an exec with the panel's shell token) is unverified; the
  fallback rule is stated.
- **M11. Resolved in design: section 7.3, section 11.1.** The disk-only checkpoint is a stated
  Backboard deliverable (it exists uncommitted). A save includes uncommitted work. Resume is
  defined for three cases (running; a save or teardown capture exists; only exported refs exist),
  with what the user gets and what works across machines. A checkpoint's key carries the label, so
  it is found without a boot. One consequence written down that the review did not raise: a restore
  onto fresh data clears once-claims, so a migration runs again.
- **M12. Resolved in design: section 6.5; W9.** A `once` command runs in a platform durable named
  session behind an exclusive claim file; a retry reattaches by name or returns the recorded
  result. An ordinary long run is reported as running and read later by name. A sweep records one
  name per fork. The test asked for is W9.
- **M13. Resolved: section 1.** The four misstatements are corrected (Docker's default mounts the
  host tree; Cloudflare's and Fly.io's examples run the agent inside; the product's quick start
  runs the agent inside; no disk fork copies a machine). The table of surveyed capabilities with
  "used / not needed / missing" is added. The writer of v2 did not re-read the public sources and
  marks those statements as the reviewer's.

### Minor

- **m1. Adopted: section 4 (Snapshot).** Temporary index, `commit-tree`, HEAD and index untouched,
  no hooks, ignored files not captured.
- **m2. Adopted: sections 6.1, 8.1, 8.3.** One channel; the Files API for bundles only; temporary
  file and rename.
- **m3. Adopted.** No Backboard session bullet; no checkout pointer; no second batching path; no
  watcher-based detector of local edits (the note is computed on demand, section 8.4); no "labels"
  in Backboard.
- **m4. Adopted: section 10 (S2).** With eager export, keep-one only checks that each loser's
  export is complete, side by side; the time is unmeasured and goes in S2 and S9.
- **m5. Adopted: W8.** The cases are named in the test.
- **m6. Adopted: section 13.** One table: invariant, mechanism, owner, failing test (W1 to W16).

### Also folded in, from `docs/ARCHITECTURE.md`

- **The guard window after a fork or template boots (I4):** section 7.4, W12. Captures are of
  sealed machines with no workload containers; the ready procedure verifies the guard first.
- **Production's decrypted variables on the sandbox disk (R7):** section 7.4, W11. Memory-backed
  storage plus sealed captures. Two platform behaviours this rests on are unverified and gated by
  W11's test.

## Re-review of v2

Written 2026-12-05 by the reviewer, against `docs/design/workspace.md` at commit `ccb2857` and the
author's Responses above. How each statement here is known: **read** means I read the file named
today; **ran** means I ran it today; **reported** means someone told me and I did not check.
Nothing was run on raildev.

**2026-12-05 verdict on v2: do not start building past step 1 (measure); 0 open blocker, 5 open major, 9 open minor.**

v2 is a different and much better document. The five blockers are structurally answered. What is
left open is listed below; none is a matter of taste, each names a failure.

### The owner's three changes of direction, judged on their merits

1. **One core, two doors (7c).** Sound. The decisive property is rule 2: the core learns of a
   change from its watcher, not from the door, so generation, barrier, snapshot and seal work for a
   native write as for a tool call. That is what makes it one model and not two. Honest limit,
   stated by v2: three core functions still need a client outside the VM (export, the ready
   procedure's id, and handing over the environment's variables), so door A with no client attached
   has a workspace that can never leave `preparing` on a copied disk and exports nothing. That is
   "the same underneath" for the agent's edits, not for the lifecycle. See N3.
2. **No blocking (rule 13), and the alternative in 8.4.** The owner owns this trade and I do not
   reopen it. On its merits the alternative is the right shape: one tool set for every target
   removes the "except when local" instruction, every result names where it acted, detection needs
   no watcher, and the count is on the scoreboard. Two things keep it from being closed; see B1
   below.
3. **Grounded marks (6b).** Mostly honest, and the legend is good. I checked the `[code]` marks I
   could: `teardownSandbox` is the one function behind idle reap, destroy and environment deletion
   (read: `controllers/sandboxes/destroy.ts:31`, `:145`; `sandbox-lifecycle/activities.ts:60`);
   `sandboxHeartbeat` signals the lifetime extension (read: `heartbeat.ts`); `SandboxCheckpoint`
   cascades with its environment (read: `schema.prisma`); `includeVolumes` exists uncommitted
   (read: `checkpoint.ts:256`, `schema/sandbox.ts:677`); `secretFile` (read: `src/sync.ts:52`);
   `railway ^3.20.3` (read: `package.json:15`); SDK `stdin`, `ephemeral`, `Sandbox.connect` (read:
   `sdk/src/sandbox/types.ts:179`, `:185`, `sandbox.ts:134`); `restart: "on-failure"` (read:
   `src/compose.ts:179`). All hold. Three statements are written as fact and are not; see N2, N4.

### The facts reported by the Backboard agent

| Reported | What I could check |
|---|---|
| Socket reuse arrived in tcp-proxy with #4146 on 2026-11-27, `/http/exec` with #4060 on 2026-11-30 | Read: both commits exist with those dates (`git log`: `37a6c36857`, `b240e462fe`). |
| raildev's deployed tcp-proxy is a build older than both | Not checkable without raildev. Reported only. |
| The guest's vm-init comes from the stacker's runtime bundle, not the sandbox image | Read: the sandbox image's Dockerfile installs no vm-init (it only refers to it in comments), and `packages/stacker/init/init.go` exists. Consistent with the report; I did not trace the bundle. |
| Per-principal limit: burst 50, 120 a minute, per socket upgrade | Read: `packages/tcp-proxy/config/defaults.go:145-146`; applied before the upgrade in `ssh_listener/ws.go:174-182`. |

Consequence for v2: its table says several commands on one socket are "refused by the guest". In
the code reuse needs both a proxy that has #4146 and a guest that releases streams
(`ws_bridge_exec.go:82`). Which one raildev lacks is reported, not known. The row must say so (N4).
The earlier raildev latencies are then numbers from an environment that may be two releases
behind; v2 already refuses to claim anything about production from them, which is right.

### The 23 objections

| # | Status | Evidence |
|---|---|---|
| B1 | **Partly. Open, now major.** | Enforced block declined by the owner; fallback sentence removed; one tool set adopted (8.2, 8.4). Open: (a) the risk is measured last. Step 1's "baseline local-touch count on today's system" measures a system where editing locally is the instructed behaviour, so it says nothing; the first real number comes at step 7, after the whole switch is built and the old path deleted. (b) The local-change note appears only on `status`; the place the mismatch bites is a `run` or `check` that does not show the agent's change. (c) No rule says what a non-zero count leads to. Required: a probe before step 4, with the six tools stubbed over any transport against a seeded sandbox, real threads in both hosts, ten edits each, count recorded in the design; the note on every `run` and `check` result (computed from the baseline, off the reply path); a stated rule, for example "non-zero in more than one of three runs of any story after one round of wording changes goes to the owner as evidence for the door decision of 7c". |
| B2 | **Partly. Open, major.** | Eager export, `closing`, capture inside `teardownSandbox`, retention and the loss table are all there (4, 6.6, 10, 11.1). Open: see "Departures" 2 and 3 below. The capture is skipped exactly when the sandbox is unhealthy, and is taken on every healthy destroy where it is not needed. |
| B3 | Resolved. | Target chosen at create, bare repository under the rlocal home when there is no checkout, bundle through the Files API, `verify`, `fetch --atomic` (3, 4). The remote's URL is a new defect: N2. |
| B4 | Resolved. | Rule 6, W5. Residue: N5. |
| B5 | Resolved as a gate. | Session is the client's; one held stream; cost as round trips × T; three-way decision rule; door B not built if the stream cannot be held (8.1, 8.5). I read that a single exec with stdin open needs no reuse (`ws_bridge_exec.go:91-101`). T is unmeasured; step 2 is correctly barred until it is. |
| M2 | Resolved. | 6.2, W2. Residue: N7. |
| M3 | Resolved. | 6.4, 7.1, 7.2, W6, W7, W12. Sealing closes the I4 gap as a by-product. Residue: N7. |
| M4 | Resolved. | 6.3, 8.3, W3, W8. |
| M5 | Resolved. | Section 5, W13. Residue: N8. |
| M6 | Resolved, except the remote's URL. | 4 (refs), S4's three statements. N2. |
| M7 | Resolved. | Rule 8, W10. No credential, so no broker. |
| M8 | **Partly. Open, major.** | Import and seed separated; snapshot commit built without touching the user's index (3, W1). Open: see "Departures" 7. |
| M9 | Resolved. | 8.2, S8. |
| M10 | Resolved. | S6 outcome stated; `changes.json` leaves the public feed (11.5, W14). I had flagged the public diff; v2 found it also carries failure text. The authenticated path is unverified and has a rule. |
| M11 | Resolved. | 7.3 three cases; disk-only checkpoint a stated deliverable. |
| M12 | Resolved. | 6.5, W9. Residue: N6. |
| M13 | Resolved. | Section 1 corrected and marked as the reviewer's reading. |
| m1 to m6 | Resolved. | Section 4 (snapshot), 8.1, 11, S2, W8, section 13. |

### The departures the coordinator asked about

1. **No capture on environment deletion.** Accepted. Read: checkpoints cascade with the
   environment, so a capture would be deleted with it. Deleting an environment is a deliberate act
   on everything in it, and the loss table says what remains.
2. **`prepareCommand` on capture-on-teardown.** Generic enough: "run this before the capture" is a
   pre-stop hook and Backboard learns nothing about rlocal. Two problems.
   - *If prepare fails or hangs, no capture is taken* (11.1). rlocal passes `rlocal seal`, and a
     seal fails when a container does not stop in time (6.4), or when the daemon is hung, or when
     stopping n services one after another passes 60 s (the time is unmeasured, section 16.8). So
     the one mechanism that protects work when no client is attached gives nothing in the cases
     where the machine is in trouble. The seal's care exists for forks, where the data must be
     clean; a teardown capture is disk-only and the machine is about to be deleted. Required: a
     teardown-specific prepare that cannot refuse: snapshot, kill and remove the containers without
     waiting, sync. And say what Backboard does on a prepare timeout: the author chose "no
     capture" to keep secrets off a captured disk; with containers force-removed that reason is
     gone. If any case of "no capture" remains, the loss table gets a row for it.
   - Storing a command on the `Sandbox` row departs from the controller's own rule that the row
     holds identity only and that command text is never recorded (read:
     `controllers/sandboxes/CLAUDE.md`). Say so in that file in the same change, and bound the
     Temporal activity's timeout to prepare plus capture (N9).
3. **Capture on every destroy, with a cap of 20, oldest replaced.** A keep-one of 20 forks (S9)
   seals and captures 19 losers whose exports are already complete, and evicts older captures,
   which are exactly what case 2 of resume needs for yesterday's work. Required: rlocal's own
   destroy passes `discard` when the export is verified complete and no file changed after the
   final snapshot; a capture is taken only when something would otherwise be lost. This is part of
   B2's open major.
4. **The ephemeral connector and the idle reaper.** The reasoning is right: an ephemeral exec is
   not in the guest's session list (read: `gateways/tcpProxy/exec.ts:79-81`), so it cannot keep an
   abandoned sandbox alive, and the client heartbeats instead. But 6.6 heartbeats "while a client
   is attached", and through door B the client is the MCP server's process, which lives as long as
   the host has the thread open. A laptop left open over a weekend keeps the sandbox, and every
   fork the session touched, alive and billed, and defeats the plan's idle ceiling (5 minutes on
   Free, read: `limits.ts:428-430`). Today lifetime is extended only by real execs. **N1, major.**
5. **Export by generation; door A needs `rlocal attach` on the user's machine.** Export on the
   daemon's notification is right and is door-independent. For door A it means the benefit people
   expect of a remote environment (close the laptop) does not include export, and nothing says who
   starts `rlocal attach`. v2 says both plainly and builds nothing for door A before the spike.
   Accepted for now; N3.
6. **The 5 s unexported window.** Accepted. It is a budget, marked unmeasured, and the loss it
   bounds needs the client to die and the capture to fail together.
7. **Direct writes cannot be stopped by the lock.** Accepted: honest, and consistent with rule 13.
   Detection by the watcher is the right remedy. One hole: a direct `git commit` between the
   seal's git check and the checkpoint leaves a fork whose HEAD differs from the HEAD recorded at
   seal, and the ready procedure's step 4 then fails with no stated outcome (N7).
8. **Refusing submodules and LFS.** Correct to refuse at create instead of failing at build, and
   correct to call it a regression. Not acceptable as the end state: the old upload served these
   projects, step 7 deletes it, and section 14 has no step that restores them; section 16 says only
   "tracked". Also, the stated reason for LFS is too strong: fetching objects in the sandbox would
   need a credential, but the checkout already holds the objects for its checked-out files under
   `.git/lfs/objects`, and they can be sent as files with the seed, with no credential (not run by
   me; a rule, not a fact). Required: a numbered build step before step 7 for both, or the owner's
   recorded acceptance of the regression. **M8 stays open, major.**
9. **Restore onto fresh data clears `once` claims.** Correct: the claim is a fact about the data.
   Two missing rules in N6.

### New objections

- **N1 (major). Heartbeat while attached keeps sandboxes alive for as long as the host is open.**
  Evidence: 6.6; departure 4 above. Required: the client heartbeats only while it has work in
  hand: a request in flight, an export owed, or a tool call within the last few minutes (state the
  number, below the plan's idle default). After that the platform's idle timer runs, and the
  capture is what protects the work. Test: an attached client with no tool calls for longer than
  the idle timeout; the sandbox is reaped and a capture exists.
- **N2 (major). The export remote's URL makes git dial a host called `rlocal`.** Section 4 adds a
  git remote with URL `rlocal:<sandbox id>` to the user's repository and says "plain `git fetch` of
  it fails with that note". Ran today (git 2.54): `git remote add r rlocal:0b0e…; git fetch r`
  treats the URL as `host:path` and runs ssh to host `rlocal` (with `GIT_SSH_COMMAND` set to a
  marker, git executed the marker). So `git fetch --all`, `git remote update` and an editor's
  background fetch would try to open an SSH connection to whatever `rlocal` resolves to on the
  user's network, from the user's repository, on every fetch. It also writes to the user's
  `.git/config`, which sits badly with rule 13. Also ran: `git branch -r` lists
  `refs/remotes/<name>/…` when no remote of that name is configured. Required: configure no
  remote; write the refs only. This sentence was written as fact and had not been run (6b).
- **N3 (minor). Door A is not yet "the same underneath" for the lifecycle.** Export, the ready
  procedure's id and the variables each need a client outside the VM. Read:
  Backboard puts `RAILWAY_SANDBOX_ID` in a session's environment
  (`controllers/ssh/index.ts:550`, `:956`, `:1277`); if that reaches an exec's environment, the
  daemon can learn its own id with no client, which settles section 16 item 7 (which session kinds
  get it, I did not trace). Required: before step 10, a re-review of section 9 against the spike;
  until then the design must not describe door A as supported.
- **N4 (minor). Three marks to correct.** (a) "refused by the guest" in the platform table: cause
  is reported, not known; and the stale-proxy report belongs in the table as `[reported]`. (b) The
  `git fetch` sentence of N2. (c) Add a mark for statements reported by another agent and not
  checked; `[measured-A]` covers measurements only.
- **N5 (minor). A refused export has no way forward.** Export refuses a branch whose new commits
  add a path the secret filter matches (4). The filter matches any `*.pem`, `*.key`, `*.p12`
  (read: `src/sync.ts:55`), so adding a test certificate stops that branch's export, and with it
  the work-in-progress commit that descends from it, until history is rewritten. Required: the
  refusal is also returned on the `run` or `apply` that made the commit, and the user can allow a
  named path for a named sandbox.
- **N6 (minor). `once` claims.** A claim that exists with no running session and no recorded
  result (the wrapper died after claiming) has no rule: it must report "started, outcome unknown"
  and never run again without the user naming it. A claim should record a hash of its command and
  refuse the same name with a different command.
- **N7 (minor). Ready procedure and barrier details.** A ready step that fails (step 4, a guard
  that cannot be verified) needs a terminal state that is listed, serves nothing, and can only be
  destroyed. The flush barrier's sentinel file must not be a change itself: say where it lives
  (outside the repository, same watcher), that it raises no generation and is in no snapshot.
- **N8 (minor). Labels by listing.** Resolving a label costs one new stream per live sandbox, each
  a socket upgrade against the 120-a-minute limit, and a sandbox still `preparing` cannot answer.
  The `Sandbox` row already has `name` (read: `schema.prisma`); exposing it on create and on the
  type is a few lines in Backboard and makes resolution one query. v2 declined it without a
  reason beyond "not added". Give the reason or take the smaller design. Also say which capture a
  label resolves to when several dead sandboxes shared it.
- **N9 (minor). Backboard details for 11.1.** Update `controllers/sandboxes/CLAUDE.md` for the new
  row field; bound the teardown activity's timeout; say what happens when a fork or checkpoint of
  the same sandbox holds the per-source checkpoint lock at teardown (read: the lock waits up to
  60 s, `CLAUDE.md`, Forking).

### What may start

Step 1 of section 14 is measurement with no product code and depends on none of the open items; it
also produces the numbers B5's gate and several `[unverified]` marks wait on. The B1 probe belongs
in it. Nothing after step 1 should start until the five majors (B1, B2, M8, N1, N2) are answered
in the design and this section says 0 and 0.

## Responses to the re-review

Written 2026-12-05 by the author of `workspace.md` v3, not by the reviewer. One entry per open
objection of the re-review. Section numbers are v3's. v3 is a design; nothing in it is built.
Statements about git marked `[ran]` in v3 were run by the author in a scratch repository (git
2.54.0, macOS); nothing was run on raildev.

Three directions from the owner arrived after the re-review and change v3's shape; the reviewer is
asked to judge v3 against them:

- **7c, now firm: both patterns, seamlessly.** Door A (the agent's home is the sandbox) is designed
  in full, not listed as unknowns: opening it, what the agent has there, moving between doors
  (v3 section 6), and each of the nine stories through each door (section 8).
- **The owner's decision on n-way stories:** an agent running inside the base sandbox is simply
  outside every fork, and reaches forks through the same workspace tools. The doors are now "where
  the agent's home is". S2 and S9 are one story through either door (rules 9 to 11, 6.3).
- **7e: this is a user-experience design, not sandbox security.** Where the agent's model login
  lives is not a design concern. v2's rule "no git credential enters a sandbox", its memory-backed
  storage for secrets, its refusal to export a committed secret-named file, and invariants W10 and
  W11 are withdrawn. Four product behaviours stay, one line each (section 2).
- **7d:** every story is run and filmed through both doors (build steps 11 and 12; W19 to W21).

### Majors

- **B1 (probe, note, rule). Adopted: section 7.3, build step 2, W16.** A probe before anything is
  switched: a thin prototype of the six tools in `test/`, real threads on S1 in both hosts, ten
  edits, three runs each, the local-touch count recorded in the design. The meaningless baseline on
  today's system is dropped. The local-change note is on every `run`, `check` and `status` result,
  computed off the reply path. The rule: a story run with a non-zero count is not green; the
  response is a change to tool design or wording, tracked on the scoreboard.
- **B2 (prepare cannot refuse or hang; no needless captures). Adopted: sections 4.4, 5.4, 9.1; W4.**
  The teardown prepare is separate from the seal: three bounded best-effort steps (snapshot,
  force-remove containers, sync), run from a file in the sandbox with a 30 s limit; its outcome is
  recorded on the capture and decides nothing; the capture is taken regardless. The remaining
  no-capture cases (machine not running, capture failed or late, lock not free, evicted, expired)
  each have a row in the loss table. A destroy by a client that has verified export complete, with
  no file changed since the final snapshot, passes `discard` and takes no capture, so keep-one of
  twelve forks evicts nothing. Cap 50 per environment, oldest replaced, with the stated reason it
  is safe enough and where it is not. No command text is stored: the row holds a boolean and
  Backboard runs a file by convention, which also answers the reviewer's point about the
  controller's rule.
- **M8 (submodules and LFS). Adopted: section 3.1, build step 6, W18.** Submodules are supported by
  seeding each submodule's repository the same way; rebuilt that way with the URL unreachable it
  worked `[ran]`. LFS objects travel with the seed as files; this is unverified (git-lfs is not on
  the author's machine) and has a decision rule. The step lands before the step that deletes the
  old upload; until then such a project is refused at create with the reason and stays on the old
  path. No regression is an end state.
- **N1 (heartbeat). Adopted: rule 6, section 4.6, build step 7, W17.** Heartbeat only with work in
  hand: a request in flight, a build, run or export in progress, or an explicit bounded `hold`.
  An idle host keeps nothing alive; forks idle out by themselves. What the user sees after an
  idle-out and how resume covers it is stated. The reviewer's test is W17.
- **N2 (the remote's URL). Adopted: section 3.2, W13.** No remote is configured; refs only;
  `.git/config` untouched. Run by the author: with no remote of that name, `git branch -r` lists
  the refs, and `fetch --all --prune`, `remote update --prune` and `gc --prune=now` leave them. The
  author's v2 sentence was stated as fact without being run; v3 marks every such statement. Two
  more things the runs showed, both now in the design: `git bundle verify` passes a truncated
  bundle (the fetch is what fails), so a SHA-256 is carried with every bundle; and a bundle made
  in a shallow clone is created without error and then fails to fetch, which is why a shallow
  checkout is refused.

### Minors

- **N3 (door A and the lifecycle).** Superseded by directive 7c: door A is now supported and
  designed (section 6). The three functions that need a client outside the VM are stated, and the
  process that holds the door open is that client (6.1), which answers "who starts it". A
  re-review of the door-A sections is asked for here. `RAILWAY_SANDBOX_ID` is used if an exec has
  it; that is marked unverified (5.2).
- **N4 (marks).** Adopted. A `[reported]` mark is added; the socket-reuse row now says the cause is
  not known and which part is reported; the `git fetch` sentence is gone; the spike's numbers carry
  their own mark.
- **N5 (refused export).** Dissolved under 7e: nothing is refused at export any more. Only
  untracked secret-named files are kept out of automatic snapshots, and `*.pem`/`*.key` only when
  they contain a private-key marker (section 2).
- **N6 (`once`).** Adopted: section 4.5, W9. A "started, outcome unknown" state that never reruns
  unless the user names it; a command hash that refuses the same name for a different command.
- **N7 (ready and barrier).** Adopted: sections 4.2, 4.3, 5.2; W2 (f), W6. A terminal `failed`
  state; a HEAD that moved after the seal is reported, not a failure; the sentinel lives in
  `/work/.rlocal/flush/`, raises no generation and is in no snapshot. That the watcher orders
  events across the two directories is marked unverified and W2 (a) is its test.
- **N8 (names).** Adopted the smaller design: Backboard exposes the existing `Sandbox.name`, unique
  among live sandboxes; resolution is one query. Dead sandboxes sharing a name: resume lists every
  capture and save with it and asks for the id (section 3.3).
- **N9 (Backboard details).** Adopted: section 9.1. The controller's `CLAUDE.md` is updated in the
  same change; the added teardown time is bounded at 210 s inside the unchanged 10 minute
  activity; a held per-source lock means no capture after its 60 s, said in the wide event.

### On the reviewer's secrecy points (directive 7e), briefly

The reviewer's earlier points about credentials and secrets are answered in v3 section 12 in four
lines: bundles need no git credential, as a convenience and not a policed rule; the agent logs in
where it runs; production's variables on the sandbox disk (R7) are left where the architecture
document puts them, with the owner; committed files are exported like any commit. The guard before
any workload container (I4) stays, because "a sandbox's data is a fork and production is never
written" is product behaviour (5.2, W12).

### Addendum, same day: the held-stream measurement

Reported to the author by the coordinator after v3 was first committed; measured by the Backboard
agent on raildev, n=200, not re-run by the author (marked `[measured-B]` in v3). One message on a
held-open `/ws/exec` stream to a helper in the sandbox: median 316 ms, p90 320; a WebSocket ping
between client and gateway on the same socket 159 ms; 200 requests sent without waiting 21.7 ms
each; the token is needed only at connect; the stream survived a Backboard reload. v3 section 7.4
now states the cost as round trips × the caller's round-trip time to the sandbox, treats 316 ms as
this raildev's geography and not as a property of the design, claims nothing about production, and
replaces the earlier go/no-go threshold with the legs still to run (two clients, drop and
reattach, 330 s without traffic). Bulk transfer stays on the Files API because the stream is slow
inbound (1 MB in 7.8 s). For an agent inside a sandbox reaching a fork, section 6.3 now names two
routes (direct, VM to gateway to VM; or relayed through the client on the user's machine), both
unmeasured, and the rule that builds one of them.

## Re-review of v3

Written 2026-12-05 by the reviewer, against `docs/design/workspace.md` at commit `c664325`, the
author's "Responses to the re-review", `docs/design/t3-remote-spike.md` and `docs/DIRECTIVES.md`
(7c, 7d, 7e as they now stand). **Read** means I read the file today; **ran** means I ran it today
in a scratch repository (git 2.54.0, macOS). Nothing was run on raildev; the spike's and the
Backboard agent's numbers are quoted, not re-run. No objection below rests on where a credential
or secret lives (directive 7e).

**2026-12-05 verdict on v3: not yet; 0 open blocker, 6 open major, 8 open minor.**

All fourteen objections left open on v2 are resolved. The six majors are new: one is a git defect
I ran, one is in the build order, and four are places where the story through door A is not the
same story, which is what 7c now asks of the design.

### The fourteen objections left open on v2

| # | Status | Evidence |
|---|---|---|
| B1 | Resolved. | The probe is build step 2, before anything is switched; the note is on every `run`, `check` and `status`; a run with a non-zero count is not green (7.3, W16). One residue: m3. |
| B2 | Resolved. | The teardown prepare is separate from the seal, bounded, and decides nothing; the capture is taken whatever it does; verified destroys pass `discard`, so keep-one takes no capture; every no-capture case has a row (4.4, 5.4, 9.1, W4). A boolean on the row and a file convention keep Backboard generic and store no command. |
| M8 | Resolved in design. | Submodules seeded per repository (`[ran]` by the author); LFS objects travel as files, marked unverified with a rule; step 6 precedes the deletion (3.1, W18). The rule's fallback is in P6. |
| N1 | Resolved for door B. | Heartbeat only with work in hand; `hold`; the idled-out message (4.6, W17). Door A: P2. |
| N2 | Resolved. | No remote; refs only (3.2, W13). Ran: with an `origin` configured, `git fetch --all --prune`, `git remote update --prune` and `git gc --prune=now` left `refs/remotes/rlocal-1a2b3c4d/main` in place and `git branch -r` listed it. |
| N3 | Superseded by 7c; door A re-reviewed below. | |
| N4, N5, N6, N8, N9 | Resolved. | Marks added, including `[reported]` and the reuse row's unknown cause; no export is refused; the unknown-outcome state and command hash (4.5); `Sandbox.name` through Backboard (3.3, 9.1); the 210 s bound and the lock (9.1). |
| N7 | Resolved. | `failed` state; HEAD moved is reported; the sentinel is outside the repository, with its ordering marked unverified and W2 (a) as the test. Residue: m7. |

### The git behaviour, spot-checked

| Claim in v3 | Ran |
|---|---|
| `git bundle verify` passes a truncated bundle; the fetch fails and creates no ref (3.1) | True. A 1,011,630-byte bundle cut by 5,000 bytes at the tail, and cut in half: `verify` exit 0 both times; `fetch` exit 1 both times; zero refs. The SHA-256 is needed, as v3 says. |
| Refs under `refs/remotes/<name>/` with no such remote survive prune and gc (3.2) | True (above). |
| `git restore --source=<wip> --worktree -- .` reproduces modified, deleted and untracked files (5.3) | True: status before the snapshot and after the restore in a fresh clone were identical (` M f1`, ` D f2`, `?? untracked.txt`). |
| `--atomic` creates no ref when one update is rejected (3.2) | True, and it is what turns P1 from a nuisance into a stop. |

### Is it seamless (7c)

For the workspace, yes, and for a good reason: rule 2. The core hears of a change from its watcher,
so a native write and an `edit` request are the same event; generation, build, barrier, snapshot
and seal follow from that with no knowledge of the door. W19 (same story, both doors, compared
outcome fields) and W20 (hand-over, both attached) are the right tests. Both attached at once is
sound: a stale `edit` is refused, and the reverse is the host's own stale-file check.

It is not yet seamless in four places, each a story beat a user would hit: the sandbox's life
through door A hangs on a process on the user's machine (P2); the commonest way a door-A agent
verifies is outside the barrier (P3); shipping is not something the agent can do through door A
(P4); and after keep-one the door-A agent's home is not the winner (P5). The conversation does not
move between doors; v3 says so plainly and 7c's own words are about the workspace, so that is a
minor (m6).

### New objections: major

- **P1. The work-in-progress refs collide with ordinary branch names, and one collision stops all
  export.** Section 3.2 exports commits to `refs/remotes/rlocal-<id8>/<branch>` and work in
  progress to `refs/remotes/rlocal-<id8>/wip/<branch>`. Ran: with
  `refs/remotes/rlocal-1a2b3c4d/wip/main` present, fetching a branch named `wip` fails with
  "cannot lock ref … 'wip/main' exists; cannot create 'wip'", and under `--atomic` the other
  branch in the same fetch (`feature`) was not created either. A branch called `wip/main` is the
  same ref as the snapshot of `main`. `wip` and `wip/…` are everyday branch names; the first one
  an agent or user creates silently ends export for that sandbox. `<branch>.<n>` for a rewritten
  tip has the same problem with a branch named `foo.1`. Required: snapshots and kept old tips live
  in namespaces no branch can enter, for example `refs/remotes/rlocal-<id8>/<branch>` for commits
  only, `refs/rlocal/<id8>/wip/<branch>` and `refs/rlocal/<id8>/old/<n>/<branch>` for the rest
  (they need not show in `git branch -r`; `status` names them). Add the case to W3.
- **P2. Through door A the sandbox lives only while a process on the user's machine is awake.**
  4.6 makes the attached client the only thing that extends lifetime. The spike found a held
  tunnel does not defer the reaper, and an agent running under the host's server is not an exec
  session. So: the laptop sleeps, or the door's process exits (10, "The door-A process … exits"),
  and a sandbox whose agent is in the middle of a turn is destroyed at the idle timeout (5 minutes
  on Free, 30 on Pro), thread and all. It is captured, and resume brings back a new sandbox with
  fresh data, but a remote environment that dies under a working agent is a broken S1, S3 and S5.
  Also undefined: "agent activity in the last minute" when the agent thinks for three minutes or
  runs a ten-minute test in its own shell, neither of which changes a file. Required: the daemon
  owns lifetime from inside. While it has work in hand (a build, a run, a generation change, a
  live agent turn, defined by something the daemon can observe, such as the host server's child
  processes), it holds one platform durable exec session open; with none for the stated time it
  ends it. The spike saw every exec listed as an `EXEC` session, which is what the reaper defers
  on `[measured-S]`; that a durable one defers it is already item 4 of section 15 to run. The
  client's heartbeat then only covers what the daemon cannot see (a request in flight before it
  arrives, `hold`). One owner of "work in hand", the same through both doors. Test: door A, client
  killed, agent mid-turn for longer than the idle timeout: not reaped; then idle: reaped and
  captured.
- **P3. Through door A the natural verification is outside the barrier, and nothing counts it.**
  4.2 says so: the agent's own shell sees a service that "may still be on the previous build", and
  the remedy is a line in the skill. That is risk B1 moved to the other door: after a native edit
  the agent's reflex is `curl localhost` or the test command in its own shell, and it gets an
  answer from the old build with nothing to say so. "Same results through either door" (seamless,
  item 4) then holds only when the agent remembers. Required, both: (a) measure it as 7.3 measures
  local touches: per story run through door A, the number of own-shell calls that reached a
  service while `applied` was behind `generation`; non-zero is not green; in the probe of step 2.
  (b) Decide whether rlocal's own router holds a request from inside the VM until the current
  generation is applied (bounded, with a header naming the generation). The router is rlocal's,
  not the host's tool, so rule 8 is not touched, and it would make the result right by
  construction. If (b) is declined, say why.
- **P4. S4 is not a story the agent can perform, and through door A it has no way to try.** "The
  user pushes the exported branch and merges, as they always do" (S4, 3.2 "pushing is the user's
  act"). Through door B the agent is on the user's machine and can at least push the exported ref
  with the user's git when asked. Through door A the agent's repository has no remote at all
  (code came in as a bundle into `refs/remotes/host/*`), so "merge it" or "open a pull request"
  said to the door-A thread ends in a failed `git push` and an explanation. The user has to know
  which door they are in to know what "ship it" will do. Required: one ship operation that runs
  on the attached client with the user's own git, reachable from either home like fork and sweep:
  push the verified commit to a named branch on the user's remote, optionally open the pull
  request, return the verified-versus-pushed statement. S4's table then has an agent beat that is
  identical through both doors. W19 compares it.
- **P5. After keep-one, a door-A agent's home is not the winner.** S2 and S9 end with "kept
  `<name>`": the winning fork survives with its code and its data, and so does the base, where the
  door-A agent and its thread live. The base has neither the winning code nor the winning data.
  The next thing a user says is "good, carry on with that one". Through door B that is the same
  tools on another name. Through door A it is every file operation through the tools at relay
  cost, or a door opened on the fork, which 6.4 says is not offered (the copied
  `environment-id`), or a merge of the winner's branch into home, which brings the code and not
  the migrated data. v3 stops the two n-way stories at "keep". Required: say what "keep" leaves a
  door-A user with and what "carry on" does, and make it one request. The ready procedure already
  rewrites a fork's identity (manifest, branch); giving the fork its own host environment id there
  is the obvious candidate and needs the run section 15 item 14 already lists. Until that run, S2
  and S9 through door A are green only up to "keep", and the design must say that.
- **P6. The build order proves the switch with things it builds later, and its LFS rule keeps two
  models.** (a) Step 8 deletes the follower and the upload when "the nine story harnesses pass
  through door B", but `once`, sweep with per-fork edits, keep-one and the three resume cases are
  step 10. S2, S7 and S9 cannot pass on the new model at step 8. Either those move before the
  deletion or the deletion moves after them. (b) Step 6 proves submodules and LFS "in the seed",
  and the seed is built in step 8. (c) "If LFS cannot be made to work in the image, the old upload
  stays for LFS projects" contradicts step 8's deletion and directive 6a (a wrong model is
  removed, not kept beside the new one). Required: reorder so that every deletion follows the
  green run of what replaces it, by step number; and replace the LFS fallback with a rule that
  leaves one model (for example: step 8 does not land until W18 passes, and the finding goes to
  the owner).

### New objections: minor

- **m1. The rule that chooses the fork route cannot be run fairly on raildev.** 6.3 will measure
  the direct route (VM to gateway to fork) and the relay and build the faster one that works. By
  v3's own note, raildev's Backboard and proxy addresses resolve to the developer's machine and
  are unreachable from a VM, so the direct route fails there by topology and the relay is chosen
  whatever production would show. Say that, and choose on what is known: the relay needs no second
  Railway login in the sandbox (seamless, item 5), works on raildev, and export needs the client
  anyway. State what no attached client means in one place: home keeps working; forks, fork,
  sweep, save, down and export wait for the client; and, until P2, the sandbox's life does too.
- **m2. Two attached clients, one target.** A door-B MCP server and a door-A process on one
  machine both run the export loop into the same repository. Concurrent `git fetch --atomic` on
  the same refs contend for ref locks. Name one exporter per target (a lock in the target) and
  which client answers a relayed request.
- **m3. What the agent is told on the local target.** Rule 9 says an agent whose home is the
  user's machine uses the workspace tools; S8 says the local target "is door A's situation
  exactly: it edits natively". One host then edits natively in S8 and must not in S1 through door
  B. Say which is the instruction on the local target, and add to the probe one thread that does
  S8 and then S1 through door B, which is where the habit carries over. S8 "through both doors"
  as native edits versus the six tools is a fair reading of 7d, because there is one machine.
- **m4. The loss table does not mention data.** Every idle-out or teardown discards the sandbox's
  volumes; captures are disk-only. A kept winner's migrated data, or the reproduced state of S5,
  is gone after the first idle timeout, and resume says "a fresh fork". That is the platform's
  nature and 4.6's message is honest about it, but "What can be lost" says "nothing from the
  disk" and has no row for the data. Add it, and offer "save with data" at keep.
- **m5. The base is down for all n forks.** The seal holds the base's services stopped across n
  platform forks taken one at a time; for twelve that is twelve checkpoints of downtime, with the
  preview answering errors. A fork that has not started its services is already quiescent: take
  one fork under the seal, unseal the base, and take the other n−1 from that fork before its
  ready procedure starts anything. Measure both in step 1. Say what the preview shows while
  sealed.
- **m6. Arriving through door A.** The first door-A thread starts with no context and the user
  restates the task; first open costs 43 s plus a sign-in. `railway_open` could leave a hand-over
  note in the workspace (what was asked, what was done, the last check), and the default save
  could carry the host's server so the next open is warm. Also: each destroyed or resumed sandbox
  leaves a dead environment in the host's list; say who removes it.
- **m7. A capture whose prepare was cut short can hold containers.** W12 "records whether any
  workload container runs" on such a boot but there is no rule for when one does. The guard
  before any workload container is one of the four fixed behaviours. State the rule (for example,
  a boot-time unit written at create that installs the guard before Docker starts).
- **m8. Marks.** 7.4 says "the gate is passed"; four legs are listed as not run in the same
  paragraph. Say "passed on the round trip; four legs open". 6.1 step 1 says rlocal "already
  wrote" the profile line at creation; nothing is built; it is a proposal.

### The coordinator's seven questions, in one place

1. **Seamless:** yes for the workspace (rule 2, W19, W20); not yet for lifetime, verification,
   ship and keep-one through door A (P2 to P5).
2. **The nine stories:** S1, S3, S5 read well through both doors once P2 and P3 are answered; the
   waits are named and real (VM boot, seed, builds, 43 s first open). S2 and S9 are right up to
   "keep" (P5, m5). S4 lacks an agent beat (P4). S6 is fine. S7's usual case is honest about the
   fresh data (m4). S8 is fine with m3.
3. **Tools from inside reaching forks:** sound as "one route, built once". The relay is the right
   first build; the rule that chooses needs correcting (m1).
4. **S8 through both doors:** a fair reading; one instruction must be stated (m3).
5. **Decisions and departures in v3:** accepted: no remote; no refused export; the private-key
   marker for `*.pem` and `*.key`; the boolean plus file convention for capture; cap 50;
   `Sandbox.name` with a partial unique index; resume not automatic because data changes; `hold`;
   door A not offered on forks until run (but see P5); the conversation not moving (m6). Not
   accepted: the old upload kept for LFS (P6).
6. **Git spot-checks:** four of four hold; one new defect found (P1).
7. **Build order:** not yet (P6).

## Responses to the re-review of v3

Written 2026-12-05 by the author of `workspace.md` v4, not by the reviewer. Section numbers are
v4's. v4 is a design; nothing in it is built. What the author ran is listed at the end; nothing was
run on raildev.

### Majors

- **P1 (ref collision). Fixed: section 3.2, W3.** Exported branches stay at
  `refs/remotes/rlocal-<id8>/<branch>` and hold commits only. Snapshots are at
  `refs/rlocal/<id8>/wip/<branch>` and kept old tips at `refs/rlocal/<id8>/old/<n>/<branch>`,
  a namespace no branch name can enter. Ran: the reviewer's failure reproduced on v3's layout
  ("cannot lock ref", and under `--atomic` the other branch not created); on v4's layout the same
  fetch with branches named `wip`, `old`, `foo.1` and `feature` exited 0 and created all; a
  sandbox with branches `wip/main` and `rlocal/x` exported both beside the snapshots of `main` and
  `wip/main`; the `refs/rlocal/` refs survived `gc --prune=now` and `fetch --all --prune`, and a
  plain `git push origin` did not send them.
- **P2 (lifetime from inside). Adopted: rule 6, section 4.6, build step 6, W17.** The daemon owns
  "work in hand", the same through both doors. The means is the one the reviewer proposed: one
  durable named exec session (`rlocal-alive`) whose process runs while there is work in hand and
  exits after a 10 minute linger. Read in the code: the reaper defers on a command session that is
  running, attached or not, and its comment names a detached exec whose client disconnected. Not
  run: that it holds for longer than the idle timeout; that is W17 (a) and item 4 of section 15,
  and the design says its lifetime rests on it, with the rule if it fails. Work in hand is a
  table: builds and runs; a request or file change in the last 10 minutes; a door-A agent turn in
  flight including a long think (the observable is marked unverified and is a named item to run);
  a long own-shell command (a process descended from the host's server, counted for at most 2
  hours); a connected person; an explicit hold. When none holds, the session ends and the
  platform's timer does the rest, so an abandoned sandbox still idles out. The laptop sleeping no
  longer takes a working agent's sandbox. The client's heartbeat covers only a request in flight
  before it arrives.
- **P3 (verification through door A). Adopted, both parts: section 4.2, 7.3, W22.** (b) rlocal's
  router holds a request arriving from inside the VM until the current generation is applied, for
  at most 60 s, then passes it with `X-Rlocal-Generation`, or answers 503 saying "still building"
  or "failed to build" in words. Requests from outside the VM are not held. Whether the router can
  hold on the daemon's answer is unverified, with a rule (a small rlocal proxy in front). Not
  covered, stated: `docker exec`, a container's own address, a direct database connection. (a) A
  stale-read count is recorded per story run and by the probe, beside the local-touch count; a
  non-zero count is not green.
- **P4 (ship). Adopted: section 6.5, S4, W23.** `railway_ship` runs on the attached client with the
  user's own git, called directly from door B and relayed from door A: push the verified commit to
  a named branch, optionally open and merge the pull request with the user's own `gh`, return the
  verified-versus-pushed and verified-versus-merged statement. S4 has an agent beat and reads the
  same through both doors. Ran: pushing a commit from an exported ref to a branch on a remote put
  exactly that commit there and left the user's branch and uncommitted changes untouched.
- **P5 (after keep-one). Designed: section 6.6, S2, S9, W24.** `keep=<fork>` makes the kept fork
  home, in one request. Through door B that is the tools' target. Through door A: a hand-over note
  is written for the fork; the fork gets its own host environment identity in its ready procedure;
  `railway_open` opens it as a new environment; the base's thread stays readable in the base, and
  the user sees a new environment starting from the note plus whatever earlier threads the copied
  disk shows. Everything about T3 on a copied disk is marked unverified and is item 14 of section
  15. Until it is run, the design says plainly what the user gets, and the tool's result says it
  too: home stays the base; the agent can carry on in the kept fork through the tools; opening the
  fork as an environment is not offered yet. The data point is also made: only the kept fork has
  the winning data, which is why home moves and the code is not merged back.
- **P6 (build order). Reordered: section 13.** The workspace path is built beside the old one
  (step 7); submodules and LFS are proven after the seed exists (step 8); `once`, sweep, keep-one,
  resume and ship come next (step 9); door A (10); every story through both doors (11); and only
  then the deletion (12), by step number. No second model is kept: the old upload is deleted for
  every project in step 12; if LFS could not be made to work, such projects are refused at create
  with the reason and that refusal goes to the owner before step 12 lands.

### Minors

- **m1.** Adopted: the relay is the one route built, on stated grounds (no second login, works on
  raildev, the client is needed anyway). The "measure both" rule is gone. What no attached client
  means is one table in 6.3.
- **m2.** Adopted: one exporter per target, by a lock file in the target's git directory; its
  holder also answers relayed requests (3.2).
- **m3.** Adopted: one instruction, stated by every `railway_status` (rule 9): workspace tools for
  a sandbox the agent is not in; own file tools when it runs beside the workspace, which includes
  the local target. The probe gains a thread that does S8 and then S1 (7.3).
- **m4.** Adopted: the loss table has a row for data; `save data=true` is offered at every keep;
  the idled-out message says the data is gone (section 8, 4.6).
- **m5.** Adopted with a mark: one fork under the seal, the base unsealed, the other n−1 taken from
  that fork before it starts anything. The platform's own description allows a fork of a fork
  (read); it is unrun, measured in step 1, with the rule if it fails. While sealed the preview
  answers "sealed for a fork" (5.1).
- **m6.** Adopted: `railway_open` reports each stage of the first open; a hand-over note is shown
  to the arriving agent; a save and the automatic template carry the host's server so later opens
  are warm; `railway_status` lists environments rlocal added and marks dead ones with the one
  action to remove each, since the host has no command for it (6.1).
- **m7.** Adopted, by a different means than the example: workload containers get Docker's restart
  policy `no` and the daemon restarts a crashed service, so Docker starts none by itself at boot;
  the ready procedure removes what it finds before the guard is verified. This is wholly rlocal's
  and testable locally; a boot-time unit would depend on the image's init, which is not known.
  That Docker leaves such a container stopped after a boot from a checkpoint is marked unverified
  and W12 runs exactly that case (5.2).
- **m8.** Corrected: "passed on the round trip; four legs open" (7.4); the profile line is a
  proposal (6.1).

### What the author ran for v4 (scratch repository, git 2.54.0, macOS)

The P1 collision on the old layout and its absence on the new one, with branches named `wip`,
`old`, `foo.1`, `feature`, `wip/main`, `rlocal/x`; survival of `refs/rlocal/` through gc and
prune; that a plain push does not send them; the ship push from an exported ref. Not run: anything
about Docker, the router, the reaper, T3 or raildev; each is marked in the design.

## Re-review of v4

Written 2026-12-05 by the reviewer, against `docs/design/workspace.md` at commit `a42e7e8` and the
author's "Responses to the re-review of v3". **Read** and **ran** as before (scratch repository,
git 2.54.0, macOS). Nothing was run on raildev. Directives 7c, 7d, 7e in force; no objection rests
on where a credential lives.

**2026-12-05 verdict on v4: two design changes short; 0 open blocker, 2 open major, 7 open minor.**

P1 to P6 and m1 to m8 are answered. Two majors remain, both small and both fixable on paper (Q1,
Q2). **Everything else still open can only be settled by running it, and is listed at the end.
Build steps 1 (measure) and 2 (probe) depend on neither major and on no open minor; they can
start now.** Steps 3 onward wait for Q1 and Q2 and for the runs that gate each step.

### The fourteen objections left open on v3

| # | Status | Evidence |
|---|---|---|
| P1 | Resolved for names. One case left: Q1. | Ran the new layout: a sandbox with branches `main`, `feature`, `foo.1`, `rlocal/x`, `wip/main`, `wip2` and snapshots of `main`, `feature`, `wip/main` exported in one `--atomic` fetch, exit 0, to `refs/remotes/rlocal-<id8>/*` and `refs/rlocal/<id8>/wip/*`; the snapshot of `wip/main` landed at `refs/rlocal/<id8>/wip/wip/main` with no conflict. `refs/rlocal/` survived `gc --prune=now`; a dry-run `git push origin` and `git push --all origin` listed none of them. (`--mirror` pushes every ref by definition; I did not rely on my dry run of it.) |
| P2 | Resolved in design; rests on one run. | Read `sandbox-lifecycle/activities.ts`: `sessionRunningNow` returns `s.attached \|\| s.runState.running` for a command session, so a detached exec whose process runs counts; `hasActiveSandboxSessionsActivity` also defers on a session that ended within the idle window. Read `sandbox-lifecycle/index.ts`: on timeout the workflow calls that activity and loops if it is true; its comment names "a detached long-running exec whose client disconnected". Two caveats in the same code, both for the run: the activity returns false "when sessions can't be reported (old vm-init…)", and any error in the check reaps. v4 names the run (W17 (a), section 15 item 4) and the fallback, and sends the fallback to the owner. That is the right shape. |
| P3 | Resolved. | The router's wait and the stale-read count (4.2, 7.3, W22). Residue: n1, n2. |
| P4 | Adopted; one defect: Q2. | `railway_ship` on the attached client, relayed from door A (6.5, S4, W23). |
| P5 | Resolved as an honest interim; the rest is a run. | 6.6: until the kept-fork environment has been run, the result says home is still the base and the agent carries on in the fork through the tools. That works by this design without the run, says what it costs, and is the same data and code the user kept. Acceptable. The eventual hand-over (a new environment, a first thread from the hand-over note, the base readable until it idles out) is as seamless as it can be given that a conversation lives with its server; whether T3 accepts a fork's own environment identity is section 15 item 14. Residue: n5. |
| P6 | Resolved. | Section 13: the new path beside the old (7), submodules and LFS after the seed exists (8), the remaining jobs (9), door A (10), every story through both doors (11), deletion only then (12). The LFS rule leaves one model. The local follower is replaced inside step 5 by the step that proves its replacement, and the local target has one machine, so that is in order. `sandboxExecBatch` is reverted in step 4; read: nothing in `src/` or `mcp/` calls it. Nothing is deleted before its replacement is proven through both doors. |
| m1 to m8 | Resolved. | One route (the relay) on stated grounds, with the no-client table (6.3); one exporter per target (3.2); one instruction per target and the S8-then-S1 probe thread (7.3); the data row (section 8); one fork under the seal and n−1 from it, with the rule if a fork of a fork fails (5.1); stages of the first open, the hand-over note, dead environments (6.1); restart policy `no` (5.2); the two marks. |

### New objections: major

- **Q1. A branch deleted or renamed in the sandbox can still stop all export.** The target's
  exported refs are never removed (3.2: "never force-updated"; removed only by `rlocal forget` or a
  discard). Ran, on v4's layout: export a sandbox that has branch `wip/main`; in the sandbox delete
  it and create branch `wip`; export again: "cannot lock ref 'refs/remotes/rlocal-<id8>/wip':
  'refs/remotes/rlocal-<id8>/wip/main' exists", and under `--atomic` nothing else in that fetch is
  created. The same happens for `git branch -m fix fix/login` (the target still has `fix`), which
  is an ordinary thing for an agent to do, and in the snapshot namespace for the same pair. It is
  P1's failure with a rarer trigger: from then on nothing reaches the user's repository. Required:
  export sends the sandbox's list of branches; for a branch that no longer exists there, the
  client first moves the target's ref to `refs/rlocal/<id8>/old/<n>/<branch>` (so nothing is
  lost) and drops its snapshot ref, then fetches; one `update-ref --stdin` transaction plus the
  fetch. Say what `status` shows for a branch deleted in the sandbox. Add the two cases to W3.
- **Q2. `merge=true` learns that the wrong thing merged after production has changed.** 6.5 step 4
  and S4 return, "after a merge", one of three statements, the third being "not what was verified:
  the base moved". By then the platform has deployed it. S4's whole claim is that what was
  verified is what ships. Required: the comparison is made before the merge. With the target
  branch fetched, compute the tree the merge would produce (`git merge-tree --write-tree`, or the
  hosting site's test merge) and compare it with the verified tree: equal, merge; different,
  refuse and offer to import the new base, merge in the sandbox and verify again. The post-merge
  statement stays as the record. And because a merge is the one operation here that changes
  production and it can arrive by relay from a sandbox, it is confirmed on the user's machine by
  the attached client (the host's own approval when called through door B; an explicit prompt
  from the door's process through door A); if that client cannot ask, it prints the pull
  request's address instead of merging. With those two, reversing today's rule ("do not push or
  merge", `mcp/skill/railway/SKILL.md:191`) is right: "ship it" is something the user asks the
  agent to do, and the push uses the user's own git either way. Add to W23: a base that moved
  between verification and merge is refused, not merged.

### New objections: minor

- **n1. What the router holds.** Hold only requests from the VM's own network namespace (the
  agent's shell), not from workload containers that reach a sibling through the router, or a
  build of one service stalls the others for up to 60 s. Hold per service: a request to a service
  the pending generation does not rebuild need not wait. A test runner with a 5 or 30 s timeout
  never sees the explanatory 503; put `Retry-After` and the same words on it, and have the skill
  name `rlocal wait` for suites.
- **n2. The stale-read count through door B.** After an `edit`, a door-B agent's reflex is `curl`
  of the public preview address from the user's machine. That is outside the VM, so it is not
  held, and 4.2's count is defined for requests "from inside the VM". Count it too (from the
  transcript against the daemon's build log), and consider `X-Rlocal-Generation` and a "pending"
  header on public responses.
- **n3. Linger against the plan's idle limit.** `rlocal alive` lingers 10 minutes after the last
  work, and the reaper then also counts a session that ended within the idle window, so an idle
  sandbox lives up to 10 minutes plus about twice its idle timeout. On Free (5 minutes, also the
  maximum) that triples it. Bound the linger by the sandbox's own idle timeout and state the
  resulting figure.
- **n4. Restart policy `no`.** Accepted, with two additions: the daemon applies the restart policy
  the service is configured with (today passed through as `service.restart`, `src/compose.ts:159`),
  including never and any retry limit, not a blanket "restart on crash"; and when the daemon
  starts (after a crash, or replaced by new code) it reconciles services that died while it was
  away.
- **n5. After keep, the addresses change.** A fork does not inherit its source's public domains
  (`controllers/sandboxes/CLAUDE.md`, Forking). The preview the user has open is the base's. The
  keep result should give the kept fork's address and say the old one is the base's.
- **n6. Who starts `rlocal-alive`.** Accepted that a client must (only an outside client can
  create a platform session). State the one case it leaves: the session has ended, no client is
  attached, and work begins again inside the VM by itself (a queued agent turn). Either the
  daemon's signal for a turn in flight (section 15 item 10) makes that impossible, or the loss
  table gets a row.
- **n7. The base after keep.** Accepted that it stays until it idles out. Say that it does so
  through door B as well, and that an untouched base costs up to the figure of n3.

### The four departures

1. **Restart policy `no` plus daemon restarts:** accepted (n4). It is wholly rlocal's and testable
   locally, which the alternative was not.
2. **A client starts `rlocal-alive`:** accepted (n6).
3. **The base left running after keep:** accepted (n5, n7).
4. **Ship can merge:** accepted once the check precedes the merge and the merge is confirmed on
   the user's machine (Q2).

### Is a 60 s hold then 503 a good experience

For the case it is built for, yes: the agent's `curl` after an edit returns the new build's answer
or a sentence saying the build is still running or failed, never the old build's answer without a
word. A typical rebuild in a sandbox was measured at about 39 s for a one-line change
(`docs/ubersandbox-scope.md`, the edit-loop table after row L3: "the build 38.6 s"; measured by its authors, not by me), inside the bound. It is wrong for callers with short
timeouts and for container-to-container traffic (n1). The uncovered paths (`docker exec`, a
container's own address, a direct database connection) are named and counted, which is the honest
treatment under rule 8.

### What can only be settled by running it

None of these is held against the verdict. Each has a rule in v4 for either outcome. Step 1 and
step 2 are these runs.

Gating step 3 (the connection):
1. Held stream: two clients on one sandbox; a drop and the time until requests are served again;
   330 s with no traffic; a request sent up the stream by the daemon and answered.
2. The SDK's public surface holding one stdin-open exec against raildev with a raildev token.

Gating step 5 and step 6 (the daemon, lifetime):
3. A detached durable exec session against the reaper, for longer than the idle timeout, on
   raildev's guest (does it report sessions at all); then exit and reap.
4. Watcher event order across two directories (the flush sentinel), on Linux and on macOS.
5. Docker on the sandbox image after a boot from a checkpoint: does a `restart: no` container
   stay stopped.
6. Seal, unseal, capture and ready times; a fork of a fork that has started nothing, and both
   fork timings; whether an exec's environment has `RAILWAY_SANDBOX_ID`.

Gating step 7 and step 8 (the workspace path):
7. The probe: local-touch and stale-read counts from real threads in both hosts (S1 from the
   user's machine; S8 then S1 in one thread; S1 with the agent inside).
8. Files API time for a small and a large bundle; seed time for a small and a large repository;
   export time after a typical change.
9. Git LFS end to end in the image; nested submodules.
10. Whether the router can hold a request on the daemon's answer.
11. How editors and hosting sites show `refs/remotes/<name>/…` with no remote; whether the panel
    can run an exec with its shell token.

Gating step 10 (door A):
12. The desktop app adding the sandbox: the pairing link; the SSH dialog with colons in the user
    name.
13. A real agent session in the sandbox: sign-in, a turn; which observable tells a turn in flight
    from an idle provider process, per provider.
14. The MCP server starting in the sandbox image and the host's agent there seeing its tools.
15. T3's server as root with `T3CODE_SERVER_BROWSER_SANDBOX=0`; its diff and terminal views.
16. A fork's copied host state: its own environment identity; `railway_open` on it; what threads
    show.
17. What the host shows when its environment vanishes, when the laptop wakes, and when a sandbox
    resumed from a capture returns; the transient SSH key failure the spike saw.

## Responses to the re-review of v4

Written 2026-12-05 by the author of `workspace.md` v5, not by the reviewer. Section numbers are
v5's. Nothing in v5 is built. What was run is at the end; nothing was run on raildev.

### Majors

- **Q1 (a deleted or renamed branch stops export). Fixed: section 3.2, W3.** The daemon sends its
  branch list with every bundle. Before the fetch the client moves each exported ref whose branch
  no longer exists to `refs/rlocal/<id8>/old/<n>/<branch>` and deletes its snapshot ref, in one
  `update-ref --stdin` transaction, then fetches. The daemon keeps the same order in the sandbox:
  drop a vanished branch's snapshot, then write the new ones. Ran, each as one export after the
  change: `wip/main` deleted and `wip` created; `fix` renamed to `fix/login`; `feat/login` renamed
  to `feat`; a branch deleted with nothing in its place. All four: transaction exit 0, `--atomic`
  fetch exit 0, the new branch created, the old tip reachable under `old/`. The reviewer's failure
  was reproduced without the move. One thing the run added: in the sandbox, writing the new
  snapshot before dropping the vanished one fails the same way, so the order is part of the
  design. `status` says a branch was deleted in the sandbox and where its last tip is kept.
- **Q2 (merge learns too late). Fixed: section 6.5, S4, W23.** Before `merge=true` merges, the
  client fetches the target and computes the tree the merge would produce
  (`git merge-tree --write-tree`); if it differs from the verified tree, or would conflict, the
  merge is refused, the differing paths are named, and the offer is to import the new base, merge
  in the sandbox, verify again and ship that. Ran: base unmoved, predicted tree equals the
  verified tree; base moved in another file, it differs in exactly that file; base moved on the
  same line, `merge-tree` exits 1; a squash merge produces the predicted tree; the user's branch
  and files are untouched by the computation. The merge is confirmed on the user's machine: the
  host's approval through door B, a prompt from the door's process through door A; where the
  client cannot ask it prints the pull request's address and does not merge. The merge is
  requested for the verified commit only, so a push landing between the check and the merge stops
  it. The post-merge statement stays as the record.

### Minors

- **n1.** Adopted (4.2, W22): the router holds only requests from the VM's own network namespace,
  and only for a service the pending generation rebuilds; container-to-container traffic is never
  held. A 503 carries `Retry-After`. A caller with a short timeout gets the 503 at once if it
  sends `X-Rlocal-Wait: 0` (the skill gives suites that and `rlocal wait`), or its own timeout
  error otherwise; never a silent stale answer.
- **n2.** Adopted (4.2): every router response, public ones included, carries
  `X-Rlocal-Generation` and, during a build, `X-Rlocal-Pending`; every tool result names the live
  generation; the stale-read count includes a door-B agent's requests to the public preview during
  a build, from the transcript. Not countable, stated: a person's browser; anything not in the
  transcript.
- **n3.** Adopted and tightened (4.6, W17 f): the linger is the smaller of 10 minutes and half the
  sandbox's idle timeout. With the reaper's own recent-session rule, an idle sandbox is gone at
  most 2.5 times its idle timeout after its last work, against the platform's own two; on Free at
  most 12.5 minutes.
- **n4.** Adopted (5.2, W12): the daemon applies each service's configured restart policy (never,
  on failure with its limit, always) and reconciles on start.
- **n5.** Adopted (6.6, S2): the result of `keep` gives the kept fork's preview address and says
  the one that was open is the base's.
- **n6.** Adopted (4.6, loss table, W17 g): `rlocal alive` does not exit while a turn is queued or
  running. For work that starts inside with the session ended and no client, the daemon records
  it and `status` shows it; the sandbox can be reaped with that work unfinished; the files are in
  the capture and the loss table has the row.
- **n7.** Adopted (6.6): the base stays after `keep` through either door, costs a running sandbox
  for at most the bound of n3, and the result gives the one call that removes it now.

### What the author ran for v5 (scratch repository, git 2.54.0, macOS)

The four delete and rename cases of Q1 with the move, and the first without it; the snapshot
order in the sandbox; `git merge-tree --write-tree` for an unmoved base, a base moved in another
file, a base moved on the same line, and against a squash merge. Not run: the router, the reaper,
Docker, the hosting site's merge, T3, raildev.

## Re-review of v5

Written 2026-12-05 by the reviewer, against `docs/design/workspace.md` at commit `0f69c66` and the
author's "Responses to the re-review of v4". **Ran** means run today in a scratch repository (git
2.54.0, macOS). Nothing was run on raildev.

**2026-12-05 verdict on v5: the design passes review; 0 open blocker, 0 open major, 1 open minor.**

Nothing is left that more design would settle. What remains is the list of runs below, each with
the build step it gates. Passing review means the design is the one to build step by step on that
evidence; it does not mean any of it works. Nothing in it is built.

### Q1, run against the described procedure

I wrote the procedure as section 3.2 states it (client: for each exported branch the sandbox no
longer has, create `refs/rlocal/<id8>/old/<n>/<branch>` at its tip, delete the exported ref and
its snapshot ref, all in one `git update-ref --stdin` transaction; then `git fetch --atomic`.
Sandbox: drop snapshots of vanished branches, then write the new ones) and ran one export after
each change:

| Case | Without the move | With the move |
|---|---|---|
| `wip/main` deleted, `wip` created | fetch fails: "cannot lock ref" | transaction exit 0, fetch exit 0 |
| `fix` renamed to `fix/login` | | exit 0, exit 0 |
| `feat/login` renamed to `feat` | | exit 0, exit 0 |
| a branch deleted, nothing in its place | | exit 0, exit 0 |

Afterwards the target held `rlocal-<id8>/{main,wip,fix/login,feat}`, the old tips at
`old/3/wip/main`, `old/4/fix`, `old/5/feat/login`, `old/6/gone`, and one snapshot per live branch.
The sandbox's order matters as v5 says: with a branch `a/b` replaced by `a`, writing the new
snapshot before dropping the old one fails ("cannot lock ref 'refs/rlocal/wip/a'"). **Q1 is
resolved.**

### Q2, run

`git merge-tree --write-tree <target> <verified commit>`:

| Case | Result |
|---|---|
| Base unmoved | exit 0; predicted tree equals the verified tree |
| Base moved in another file | exit 0; predicted tree differs from the verified tree in exactly that file |
| Base moved on the same line | exit 1 |
| Squash merge of the verified commit onto the unmoved base | its tree equals the predicted tree |
| The user's branch, index and an untracked file | unchanged by the computations |

Refusing on any difference or conflict, confirming on the user's machine, and not merging where
the client cannot ask are all in 6.5. **Q2 is resolved**, with one sentence to correct (r1).

### n1 to n7, and the two additions

All seven are adopted as asked: the router holds only the VM's own namespace and only for a
service the pending generation rebuilds, with `Retry-After` and `X-Rlocal-Wait: 0` for
short-timeout callers (4.2, W22); the generation and pending headers are on every response and
door-B requests to the preview are counted (4.2); the daemon applies the configured restart
policy and reconciles on start (5.2); the keep result gives the new address and the call that
removes the base (6.6); work that starts inside with no session and no client has a row in the
loss table (4.6).

- **Linger at the smaller of 10 minutes and half the idle timeout:** right. With the reaper's own
  rule that a session ended within the idle window defers once (read:
  `sandbox-lifecycle/activities.ts`, `hasActiveSandboxSessionsActivity`), 2.5 times the idle
  timeout is the correct bound, against the platform's own two.
- **Merge pinned to the verified commit:** right as far as it goes; see r1.

### Open minor

- **r1. "Merge if head is `<sha>`" pins the pull request's head, not the base.** 6.5 says this
  means "a push that lands between the check and the merge stops it", and that the tool "cannot
  produce" a merge of an unverified tree. A push to the pull request's branch is stopped. A push
  to the target branch in the seconds between the prediction and the merge is not: the hosting
  site merges onto the new base. That the site's merge behaves either way is unrun (v5 lists the
  hosting site's merge as not run). Correct the sentence: the window is the time between the
  prediction and the merge; the post-merge record reports it if it happens. Where the target is
  not protected there is an exact alternative for the unmoved-base case: a plain, non-forced
  `git push <remote> <verified sha>:refs/heads/<target>`, which git rejects when the target has
  moved (ran: rejected as non-fast-forward after the base moved), so the comparison and the update
  are one step. Not held against the verdict.

### The runs, and the build step each gates

Steps 1 and 2 are these runs and are under way. A later step starts when the runs listed for it
are recorded in the design with their outcome and the rule each selected. The seventeen of the
last round stand; v5 adds the eighteenth.

| Gates | Run |
|---|---|
| Step 3, the connection | 1. Held stream: two clients on one sandbox; a drop and the time until requests are served again; 330 s with no traffic; a request sent up the stream by the daemon and answered. 2. The SDK's public surface holding one stdin-open exec against raildev with a raildev token. |
| Step 4, Backboard | None beyond its own unit tests (W4). Capture time is measured with run 6. |
| Step 5, the daemon and sealed captures | 4. Watcher event order across two directories, on Linux and macOS. 5. Docker on the sandbox image after a boot from a checkpoint: a `restart: no` container stays stopped. 6. Seal, unseal, capture and ready times; a fork of a fork that has started nothing, and both fork timings; whether an exec's environment has `RAILWAY_SANDBOX_ID`. |
| Step 6, lifetime | 3. A detached durable exec session against the reaper for longer than the idle timeout on raildev's guest (does it report sessions at all), then exit and reap. If it fails, the fallback goes to the owner before step 6 lands. |
| Step 7, the workspace path | 7. The probe: local-touch and stale-read counts from real threads in both hosts. 8. Files API time for a small and a large bundle; seed time for a small and a large repository; export time after a typical change. 11. How editors and hosting sites show `refs/remotes/<name>/…` with no remote; whether the panel can run an exec with its shell token. |
| Step 8, submodules and LFS | 9. Git LFS end to end in the image; nested submodules. |
| Step 9, the remaining jobs | 18. `railway_ship` against a real hosting repository: the pull request, the pinned merge, a squash, and what the site does when the target moves in the window (r1). The fork timings of run 6 choose the fork procedure here. |
| Step 10, door A | 10. Whether the router can hold a request on the daemon's answer. 12. The desktop app adding the sandbox: the pairing link; the SSH dialog with colons in the user name. 13. A real agent session in the sandbox: sign-in, a turn; which observable tells a turn in flight, per provider. 14. The MCP server starting in the sandbox image and the host's agent there seeing its tools. 15. T3's server as root with `T3CODE_SERVER_BROWSER_SANDBOX=0`; its diff and terminal views. 16. A fork's copied host state: its own environment identity; `railway_open` on it; what threads show. 17. What the host shows when its environment vanishes, when the laptop wakes, and when a sandbox resumed from a capture returns; the transient SSH key failure. |
| Step 11, both doors, every story | No new run: it is the comparison (W19) with local-touch and stale-read counts of zero. |
| Step 12, the deletion | Step 11 green, and every harness run again after it. |

A run whose outcome selects a rule that changes the experience (run 3's fallback; LFS refused in
run 9; door A's pairing needing the dialog) is reported to the owner when it happens, as v5
already says for each.

## Review of v6 (round 6)

Written 2026-12-05 by the reviewer, against `docs/design/workspace.md` at commit `6c12c83` (no
later commit touches the file and the working tree's copy is identical), the diff
`52d4aeb..6c12c83`, `docs/decisions.md`, this repository's `mcp/` and `src/` in the working tree
(several of those files have uncommitted changes), and `~/Code/monorepo` at `343d3765cc`, branch
`jared/road-to-glory`, read with `git show 343d3765cc:<path>` so that line numbers are the
commit's. **Read** means I opened the file at the lines named. **Ran** is said where something was
run; the only things run were `test/workspace-home.test.ts` and `git ls-remote` on the CLI's
public repository. Nothing was run on raildev. Nothing in the monorepo was changed.

**v6 does not pass.** The standing line is the last line of this file. In short: the claim "no
mechanism changed" is true, and section 16.1 is an accurate reading of the monorepo. Section 16.3
is wrong for two of its rows and incomplete for two more, section 16.2 proposes production homes
that contradict 6.5, 4.6 and 5.2 without saying so, and the design and the decision record of
2026-12-06 disagree with each other and with what is now in Backboard's working tree. The
prototype's design (sections 1 to 15) is not reopened by any of this: the verdict on v5 stands for
those sections as mechanism.

### 1. Did any mechanism change outside section 16

No. Read the whole diff (286 lines). Outside section 16 it adds: the v6 status paragraph; the three
marks; and "stand-in for" sentences in Words, 3.1, 3.2, 6.1 item 3, 6.3 (two places), 6.5 and 9.2.
No line of v5 is deleted except where it is re-flowed around an insertion. No rule, state, ref
name, limit, order or test changed. Two of the inserted sentences state more than a name and are
taken up below: 6.5's "what ship means, below, is the same in both" (finding 6) and 6.1's "no code
in `src/` or `mcp/` holds one" (confirmed: read the header of `mcp/open.ts` lines 10 to 12; a
search of `src/` and `mcp/` for an `ssh -N -L` or `"-L"` found none).

### 2. Section 16 against the code: every `[code-6]` and `[doc-6]` claim

Monorepo paths are under `packages/backboard/src/handlers/http/routes/` unless a package is named.

| # | Claim (section) | Where read | Result |
|---|---|---|---|
| 1 | The MCP server's code is `mcp/` with `index.ts`, `server.ts`, `tools/` (16.1) | directory listing at the commit | confirmed |
| 2 | Served at the root of `mcp.*` and at `/mcp` | `index.ts` 61 to 62 (comment), 68 to 95 (the two routes); `mcp/tokenAudience.ts` 58 to 60 | confirmed |
| 3 | Production load balancer routes `mcp.railway.app` and `mcp.railway.com` to it | `packages/backboard-proxy/deploy/terraform/production/load_balancer.tf` 368 to 371 | confirmed |
| 4 | No credential gets a 401 pointing at protected-resource metadata that names Backboard | `mcp/index.ts` 107 to 121, 785 to 802 | confirmed |
| 5 | Authorization code with S256, refresh, device grant | `mcp/authorizationMetadata.ts` 38 to 45, 62 | confirmed |
| 6 | Project tokens refused | `mcp/index.ts` 792 to 798 | confirmed |
| 7 | `tools/list` answered without a credential | `mcp/index.ts` 382, 760 to 783 | confirmed |
| 8 | Three surfaces on one registry | `mcp/tools/index.ts` 179, 200, 249 | confirmed |
| 9 | `agent` is a cloud agent's machine presenting its own token | `mcp/index.ts` 750 to 758, 1003; `mcp/agentTokenAuth.ts` 1 to 5 | confirmed |
| 10 | `claude mcp add railway --transport http https://mcp.railway.com` | `packages/frontend/src/components/agents/agentData.tsx` 270 | confirmed |
| 11 | Six local-agent tools on `http` behind a flag; "the client's own model does a cloud agent's work" | `mcp/tools/index.ts` 551 to 561; `mcp/tools/localAgent.ts` 40 to 46 | confirmed; the comment is at 40 to 46, not 39 to 45 |
| 12 | Each such call is one exec into the machine | `controllers/cloudAgent/localAgent.ts` 410 to 437 | confirmed |
| 13 | A new server per request that "carries no caller state" | `mcp/index.ts` 432 to 438 | confirmed, quoted in part: the same sentence goes on to say the handler does own an event bus and keep-alive timers that outlive a request |
| 14 | A tool that reaches a machine opens `/ws/exec`, runs one command in an ephemeral session, closes | `gateways/tcpProxy/exec.ts` 66 to 78 | confirmed |
| 15 | Load balancer ends a response at 120 s; `agent-bash` waits at most 90 s | `mcp/limits.ts` (the `MCP_EDGE_TIMEOUT_MS` comment); `load_balancer.tf` 71; `mcp/tools/localAgent.ts` 66 to 69 | confirmed; see minor m2 |
| 16 | `create-sandbox`, `list-sandboxes` on `ssh` and `agent` only | `mcp/tools/index.ts` 592 to 593 | confirmed |
| 17 | `create-sandbox` clones nothing | `mcp/tools/createSandbox.ts` (no clone anywhere in the file) | confirmed |
| 18 | `fork-create` gives a sandbox with every GitHub repository the fork's services use cloned | `mcp/tools/forkSandbox.ts` 194 to 204 | confirmed |
| 19 | `fork-push` commits and pushes `HEAD:refs/heads/<the fork's branch>` | `mcp/tools/forkPush.ts` 31 to 43 | confirmed |
| 20 | `fork-create`, `fork-exec`, `fork-push` on `http` | `mcp/tools/index.ts` 565 to 578 | confirmed |
| 21 | A cloud agent's `git push` goes through a credential helper that asks Backboard per operation | `gitCredential.ts` 22 to 49 | confirmed |
| 22 | `manage-pr` on `agent` only | `mcp/tools/index.ts` 599 | confirmed |
| 23 | A cloud agent's machine runs a stdio proxy that dials `mcp.railway.com`, "the same server an editor connects to" | `packages/express-agent/src/mcp/mod.rs` 55 to 62 | confirmed |
| 24 | The same, in the reconciler | `packages/express-agent/src/agents/reconcile/desired.rs` 208 to 215 | confirmed |
| 25 | The connector tunnel runs in a customer's network and opens one outbound WebSocket | `packages/connector-tunnel/README.md` 1 to 5 | confirmed |
| 26 | Backboard holds the tunnels' connections and serves them to its other processes over NATS | `clients/mcpTunnels.ts` 64 | confirmed; line 64, not 65 |
| 27 | It carries requests to an MCP endpoint the customer configured; nothing reaches a sandbox | `clients/mcpTunnelFetch.ts` 14 to 23; the README | confirmed; lines 14 to 17, not 13 to 16 |
| 28 | `agentMcpBridge.ts` serves no platform tools | `agentMcpBridge.ts` 57 to 62 | confirmed |
| 29 | The hosted server registers tasks for two kinds (16.2) | `mcp/server.ts` 175 to 176 | confirmed |
| 30 | `localRunAnswer` puts a question to a client that can show one (16.2, Ship) | `mcp/tools/localAgent.ts` 81 to 100 | confirmed, with what the row leaves out: line 85 returns "accepted" with no question when the client cannot show one (finding 6) |
| 31 | A sandbox can be created with a public domain for a port | `mcp/tools/forkSandbox.ts` 224 | confirmed |
| 32 | `fork-push` takes only an environment fork's sandbox and pushes only to the fork's own branch | `mcp/tools/forkPush.ts` 77, 100 to 112, 139 to 147 | confirmed |
| 33 | The prototype is a checkout, `node mcp/server.ts` by path, `bin/rlocal`, a `raildev token` (16 intro) | `package.json` 22; `bin/rlocal`; `src/raildev.ts` 10 to 19 | confirmed |
| 34 | No code holds a port forward (6.1, 16.2) | `mcp/open.ts` 10 to 12; search of `src/`, `mcp/` | confirmed |
| 35 | The daemon is rlocal's source uploaded to `/opt/rlocal` and started as a durable session | `src/sandbox.ts` 59, 488, 945, 1056 | confirmed |
| 36 | `mcp/workspace.ts` imports only `node:crypto`; a test fails if that stops | `mcp/workspace.ts` 17 (the only import, committed and working tree); `test/workspace-home.test.ts`. Ran: 3 of 3 pass | confirmed |
| 37 | The hashes remembered between calls are `Seen` | `mcp/workspace.ts` 114 to 124 | confirmed |
| 38 | `railway_run` allows 600 s | `mcp/workspace.ts` 582 | confirmed |
| 39 | Create and the rest start `rlocal` as a job, send GraphQL to raildev, spawn `railway sandbox exec`, keep records under `.railway/local` | `mcp/server.ts` 456 to 463; `src/sandbox.ts` 311, 331; `src/state.ts` 46; the GraphQL endpoint is in `src/raildev.ts` 28 and 584, not `src/sandbox.ts` | confirmed; path imprecise |
| 40 | Seed: a bundle of history plus one labelled commit of uncommitted changes, through the Files API | `src/seed.ts` 11 to 13, 119, 157 | confirmed |
| 41 | Export: the daemon writes a thin bundle, the client reads it through the Files API and fetches | `src/export.ts` 11 to 12, 188 to 221 | confirmed |
| 42 | Ship spawns the user's `git` and `gh`; `git merge-tree` predicts | `mcp/ship.ts` 72, 91, 138, 181 | confirmed |
| 43 | The relay: `mcp/inside.ts`, `/up`, `Connection.serve` | `mcp/inside.ts` 10, 94 to 98, 123, 160; `src/connection.ts` 223 | confirmed |
| 44 | The local-change note is `checkoutBaseline`: `git status` and hashes "after every tool call" | `mcp/server.ts` 1884 to 1906, 2077 | confirmed, except "every": the note is attached to `railway_run` and `railway_check` on a sandbox only (2087, 1934) |
| 45 | The local target drives local Docker through Compose; `dockerAvailable` is checked | `mcp/server.ts` 29, 509; `src/docker.ts`, `src/compose.ts` | confirmed |
| 46 | The held connection is an exec stream through the public SDK | `src/connection.ts` 282 to 293 | confirmed |
| 47 | `rlocal-alive` is started by `startDurable` | `src/connection.ts` 333 | confirmed |
| 48 | A destroy with `discard` follows a verified export | `src/export.ts` 306; `src/sandbox.ts` 2350, 2360 | confirmed |
| 49 to 64 | The sixteen rows of 16.3 | see section 3 below | 12 confirmed, 2 wrong, 2 wrong in part |

Totals for `[code-6]`: 64 checked. **60 confirmed** (three with a line number one off, one with a
path imprecise, three with something material left out, noted in the table), **2 wrong and 2 wrong
in part** (all four in 16.3), **0 could not be found**.

`[doc-6]`, five uses:

- `railway setup agent`, `railway mcp`, `--remote`: `packages/frontend/src/lib/agents-briefing.ts`
  46, 94, 125 to 127. Exists; fairly represented. Line 125 also says the local MCP "is preferred"
  when configured, which the design does not repeat and which bears on 16.4's open choice.
- `railway mcp` "now bridges to this surface by default", as `railway mcp proxy` with the CLI's own
  login token, replacing an in-process server with 25 more tools: `mcp/unknownTools.ts` 10 to 14,
  `mcp/tokenAudience.ts` 42 to 44, `mcp/index.ts` 864 to 865. Exists; fairly represented.
- "The pull request is then opened by Railway's GitHub app, not by the user's account": supported
  by `mcp/tools/managePr.ts` 83 to 88 and 283 to 284 (its refusals name Railway's GitHub app), but
  stated more firmly than the source: `gitCredential.ts` 39 to 41 says the push credential is the
  app's installation token "where the owner can push ... else the owner's own OAuth token". Which
  identity authors the pull request in each case was not read by the author or by me.
- The last row of 16.2 (`railway setup agent`): as the first item.
- `~/Code/cli` is v4.5.6 with no `mcp` command: read (`Cargo.toml` line 3; `src/commands/` has no
  `mcp`). True of that checkout. See finding 5.

`[measured-S]` in the port-forward row ("T3 Code's SSH launcher forwards the port itself"): the
spike says so (`docs/design/t3-remote-spike.md` 49 to 51, the tunnel "kept as a child process").

### 3. The classification table (16.3) against `mcp/` and `src/`

16.3 defines "Nothing" as "the code reaches only Backboard and the sandbox, so a hosted server
could run it as it is". By that definition:

- **Row 2 (`railway_status`, `railway_check`, `railway_logs`, `railway_env`, `railway_show`:
  "Nothing for the answer") is wrong.** Every one of these on a sandbox begins with
  `remote.siteFor(options)` (`mcp/server.ts` 1055, 1233; `mcp/remote.ts` 58 to 62), which runs
  `evaluate(findConfigFile(options.cwd, …))`: it finds and evaluates the plan file in the user's
  directory. The canvas that status and show return is then computed on the user's machine from
  that plan (`mcp/remote.ts` 10 to 13 says so in words; 1046 calls `planInSandbox`, which also
  reads `readOverrides(root)`, `src/sandbox.ts` 667 to 680). The sandbox and its environment are
  found from the record in `.railway/local` (`remote.record`, `remote.boxOf`). The named route is
  no different: `reach` calls `siteFor` and fails with "this directory has no record of one" when
  the checkout has none (`mcp/server.ts` 1744 to 1746). `railway_check` also writes the verified
  record into the checkout (1960 to 1964, 1938) and fetches the preview pages from the user's
  machine (1942).
- **Row 5 (`railway_fork`, `railway_sweep`, `railway_save`: "Nothing but rlocal's own records") is
  wrong** for the same reason: `siteFor` at `mcp/server.ts` 1451, 1493, 1534; fork then starts
  `bin/rlocal` from the checkout as a job (`mcp/remote.ts` 239 to 251, 289 to 291) and save runs
  it from there (`mcp/server.ts` 1461; `mcp/remote.ts` 1100 to 1102).
- **Row 1 (the six tools: "Nothing") is right about `fileTool` and `runTool` and wrong in part
  about the tools.** The file is clean and the test proves it. The call is not: the channel is
  resolved by `channelFor` (`mcp/server.ts` 1660 to 1692) through `siteFor` and the checkout's
  record, "home" after a keep is read from the checkout's `target-<instance>.json`
  (`mcp/remote.ts` 77, `homeFork`), and `railway_run` on a sandbox returns with the local-change
  note attached (2087). 16.2's "Lacks today" for this row lists four things and not this one.
- **Row 8 (`railway_open`: "Nothing for what is built (one exec in the sandbox)") is wrong in
  part.** It also reads the verified record from the checkout (2043), calls `siteFor`, and
  attaches the relay, which is a process that must keep running (2057).
- 16.2 and 16.3 disagree with each other on `railway_down` and `keep=`: 16.2's row "Create, fork,
  status, sweep, keep (and save, down, resume)" says "the user's directory only for the plan and
  its own records"; 16.3 says they need the user's repository for the export that is verified
  before a destroy. 16.3 is the one the code supports (`src/sandbox.ts` 2350).
- Nothing is classified as needing something local when it needs nothing. The other twelve rows
  match the code.
- Not in either table: the user-facing `rlocal` commands the design gives the user (3.2:
  `rlocal forget <sandbox>`), and the skill and canvas resources the MCP server reads from the
  checkout's disk (`mcp/skills.ts` 25, `mcp/app/document.ts`).

### 4. 16.2 and 16.4 as design

What holds: the daemon as the piece that carries over, with its lock, generations, seal, teardown
prepare and capture, is coherent in every proposed home, because none of those depend on who
calls. Capture on teardown follows the daemon (the prepare is installed by it) and 9.1 item 3
asks nothing of a client. The relay's production home (the sandbox's MCP server dials the hosted
server, as a cloud agent's machine does) is read, not guessed. The port forward's home (the host's
own) is supported by the spike.

What does not hold, or is left for the build to discover, is in the findings.

### Findings

**Blocker.** None.

**Major.**

- **1. 16.3 misclassifies eleven tools and the path of the six.** Evidence in section 3 above.
  The table's own test ("a hosted server could run it as it is") fails for status, check, logs,
  env, show, fork, sweep and save, and for how the six tools find their sandbox. The decision of
  2026-12-06 rests on "the tools' contract carry to production unchanged (a test now fails if the
  six tools import anything local)": the test covers one file, not the call. To change: correct
  rows 1, 2, 5 and 8; reconcile 16.2 with 16.3 on down and keep; add to 16.2's "Lacks today":
  (a) resolving which sandbox a call means with no checkout and no local record, (b) where "home"
  lives after a keep (6.6 says "every later tool call without a name acts there"; today that is a
  file in the checkout, 3.3 deletes that file at step 12 and names no other owner, and a handler
  that keeps nothing between requests cannot be it), (c) the plan for every view computed in the
  sandbox, not only for create, (d) the verified record kept by the daemon alone.

- **2. Export's production home contradicts 6.5 and 3.2, and the row does not say so.** 16.2:
  "Work leaves by `git push` from the sandbox to the user's remote, by the daemon, on each
  snapshot". 6.5 item 2: "A seed-snapshot or work-in-progress commit is pushed only if the user
  names it", and the whole of S4 rests on ship being the one act that puts something on the
  remote ("pushed `<sha>` to `<branch>`: this is the verified commit"). In the prototype an export
  reaches only the user's own disk; in the proposed home every generation of unverified work,
  uncommitted changes included, is published to the shared remote. That is a change of what the
  user and their team see, presented as a change of wording ("then means the remote"). Left
  undecided and needed: (a) what the exported commit branches are called on a remote
  (`refs/remotes/rlocal-<id8>/…` is a local convention; 3.2's "shown by `git branch -r`, never
  force-updated, a plain `git push origin` did not send them" has no meaning there); (b) that a
  push to a branch on a hosting site fires whatever the repository runs on push, CI and deploys
  included (`forkPush.ts` 77: a push to a fork's branch "redeploys the fork's services from it");
  (c) that with a clone at create the sandbox's repository has `origin`, so 6.5's last paragraph
  ("`git push` there has nowhere to go") is false in that home and a door-A agent can push
  unverified commits itself; (d) that Railway's GitHub app may never push a change under
  `.github/workflows` (`managePr.ts` 281 to 284, read in the tool's own text), so "your repository
  has its work up to generation n" fails for any tree that touches a workflow; (e) 5.4 and S9:
  "keep-one of twelve takes no captures" depends on the losers' exports being verified complete,
  which in this home depends on the `[unknown]` about snapshot refs; if they cannot be pushed,
  keep-one takes eleven captures. 16.4 lists the refs question and none of its consequences. To
  change: state the production export as a proposal that alters 6.5 and S4, with these five
  decided or listed in 16.4.

- **3. The attached client's remaining duties have no production home, and the lifetime rule
  depends on one of them.** 16.2 gives homes for export, relay and forward. The design gives the
  attached client four more duties and 16.2 is silent on each: (a) 4.6: "When a client first
  attaches it starts one durable named exec session, `rlocal-alive`" and "Only a client outside
  can create a platform session, so the daemon cannot start `rlocal-alive` by itself". With hosted
  tools that run one ephemeral exec per call (`exec.ts` 72 to 74: "never registered in the VM's
  durable-session listings") and no process attached anywhere, nothing starts it, and a sandbox
  with an agent working through hosted tools is reaped at its idle timeout between calls. 16.3
  lists the duty ("Nothing" local, true) and 16.2 never places it. (b) 5.2 step 8: a fork "waits
  in `preparing` for a client" to deliver the environment's variables; who delivers them when no
  client exists is not said. (c) 4.6: the client's heartbeat for a request sent and not arrived.
  (d) 5.4: the verification before `discard`. And the states the design defines by the client's
  presence (6.3's "with no client attached" table, 4.6's "no session and no client" row, the
  one-exporter lock of 3.2) are not restated for a home in which there is never one. To change:
  one row per duty, or a sentence that the hosted handler does each at a named call.

- **4. The design, the decision of 2026-12-06 and Backboard's working tree say three different
  things.** (a) 16.4: the home of door B's tools "is the owner's to decide and needs a measurement
  first". `docs/decisions.md` 2026-12-06: decided by the coordinator, the six tools go into
  Backboard's registry behind a flag. (b) 16.4: the cost of a call from Backboard "cannot be
  measured on raildev in a way that says anything about production". The decision: that cost "is
  measured before choosing between them", and only raildev may be used (directive 11). One of the
  two sentences is wrong, or the choice has no evidence available to it; the design must say
  which. (c) 16.2's own row puts the six tools' home in the hosted server as a settled column
  entry while 16.4 calls it undecided. (d) v6 says "nothing that is built changed" and "sections
  13 and 15 stand"; 9.1 is headed "Backboard (generic; no knowledge of rlocal)"; 7.1 and the
  failure table say "Backboard holds no session". Read in the monorepo's working tree,
  uncommitted: `mcp/tools/sandboxWorkspace.ts` (1,183 lines), `sandboxWorkspaceTransport.ts` (426
  lines) and six registrations in `mcp/tools/index.ts` behind a gate `sandboxWorkspace`; the
  transport's header describes a `held` mode, "one `/ws/exec` socket per sandbox and user, kept
  open in this process". That is Backboard holding a stream and knowing the daemon's routes: work
  that no section of the design describes, orders, gates with a run, or covers with an invariant,
  and that contradicts three of its sentences. (e) Decision item 1, "stand-ins get no hardening
  beyond what the nine stories need", against section 11, whose invariants W9, W17, W21 and others
  are owned by the client and each "has the test that proves it", and against directive 6a ("no
  stand-ins, flags or fallbacks left to rot"): the design does not say which tests are given up,
  and 6a is the owner's rule, not the coordinator's to relax. To change: the design carries the
  decision (9.1, 7.1, section 10's Backboard row, section 13, section 11) or the decision is
  withdrawn; 16.4 and the decision agree on who decided and on what measurement can inform it.

- **5. Five production homes are assigned to a program whose source was not read, and it could
  have been.** Seed from a checkout with uncommitted or unpushed work, export with no remote, the
  local target (S8, one of the nine jobs), the local-change note, and the port forward where the
  host holds none, all land on "the Railway CLI" or its `railway mcp` process, and each row ends
  in the same `[unknown]`: whether that process can serve tools of its own beside the ones it
  bridges. The author read a checkout at v4.5.6. Ran: `git ls-remote --tags` on that checkout's
  own remote lists v5.77.2. The current source is public; the question is answerable by reading
  it, and directive 6b says read before designing around it. Also unsaid: the CLI is not among
  the things this project may change (directive 5 names Backboard, the MCP server and rlocal), so
  for those five rows, S8 among them, the production home is outside this project's reach whatever
  the answer. And the mixed case has no flow at all: an agent on hosted tools is asked to start a
  sandbox from a checkout with uncommitted work; which tool it calls, and how a hosted create
  receives a bundle from a CLI on the user's machine, is not described. To change: read the CLI
  at a current tag and replace the `[unknown]`; say which rows this project cannot build; describe
  the mixed create.

- **6. Ship's production home, built as cited, merges without asking.** 6.5: "Where the client
  cannot ask ... it does not merge." 16.2 names the hosted mechanism: `localRunAnswer`. Read:
  `if (!call.canElicit) return { accepted: true, ask: {} }` (`mcp/tools/localAgent.ts` 85), and
  the hosted server's own rule for such callers is "confirm-gated calls run unasked, and its tool
  list says so" (monorepo `mcp/server.ts` 166 to 168). The row says "where the client can show
  one" and gives no rule for where it cannot; "Whether T3 Code shows a server's question is
  `[unknown]`" has no rule attached either, against this document's own convention for an
  unverified fact. Through door A in that home there is also no process on the user's machine, so
  6.5's "the merge is confirmed on the user's machine ... the door's process asks" has no subject.
  And 6.5's new sentence, "what ship means, below, is the same in both", is not true of items 3
  and 4 as written (whose account opens the pull request; where the confirmation happens). To
  change: the rule, in the row: no question shown, no merge; and say what differs.

**Minor.**

- **m1. The one-round-trip budget: the row understates what changes.** 16.2 (2) names the missing
  owner of the held stream and the unmeasured exec. Also lost with an exec per call and unsaid:
  7.4's pipelined beat (k independent calls "about R in all", 21.7 ms per extra request); 7.1's
  measured property that "no part of Backboard is on the per-message path" (39 of 39 round trips
  through a Backboard reload), with section 10's row "Backboard restarts: it holds no session";
  and R itself gains a hop (caller to load balancer to Backboard to gateway to VM). "Per caller"
  for the kept hashes and for the daemon's 1,024 kept replies "per client" has no definition when
  the caller is a handler with no session. There is a precedent in Backboard for connections held
  per process and served across pods (`clients/mcpTunnels.ts` 64), which the `[unknown]` in 16.1
  does not mention as a lead.
- **m2. Limits.** `agent-bash`'s wait is 90 s, not 120, because the step's own bookkeeping needs
  room (`localAgent.ts` 66 to 69); `mcp/limits.ts` also defines `MCP_CALL_HOLD_MS = 240_000`,
  which the design does not mention and which the builder has to reconcile with the 120 s edge.
  Besides `railway_run` and the sweep, `railway_check` waits at the barrier for up to 15 minutes
  (`mcp/server.ts` 1920) and `railway_status` takes `wait_seconds`; neither is in the row.
- **m3. "Nothing named rlocal would be installed on anyone's machine."** By the design the user
  still sees `refs/rlocal/…` and `rlocal-<id8>/…` in their repository and is told to run
  `rlocal forget <sandbox>` (3.2). Either those are renamed in the production column or the
  sentence is narrowed.
- **m4. The port-forward row's home selects 6.1 item 4's fallback.** If T3's own launcher holds
  the forward, the environment was added through T3's dialog, which 6.1 calls "the hand work" and
  whose user name with colons is `[unverified]`. The pairing-link route needs a forward someone
  else holds. The row should say which route production is.
- **m5. Citations to correct:** `localAgent.ts` 40 to 46; `mcpTunnels.ts` 64; `mcpTunnelFetch.ts`
  14 to 17; GraphQL is sent from `src/raildev.ts`; the note is attached to run and check, not to
  every call (7.3 says run, check and status; status does not carry it in workspace mode by my
  reading of `namedStatus`, which I did not read to the end).
- **m6. The header cites one decision of two.** v6's header cites only the decision of
  2026-12-05; the one dated 2026-12-06 (the date in UTC; this machine's local date was still
  2026-12-05 when I read it) is the one that changes what is built. The header should cite both
  once the design carries the second.
- **r1 of the v5 review** (the merge pins the pull request's head, not the base) is still open
  and unchanged.

### 5. `docs/decisions.md` against the design

- **2026-12-05 client-on-users-machine:** no contradiction. It asks for "stand-in for" at 3.2,
  6.1, 6.3 and 9.2 and for how the client is installed; v6 has all four (and Words, 3.1, 6.5), and
  section 16's opening says it is not installed in any repeatable way. Its three door-A stand-ins
  match 6.1 item 3 word for word.
- **2026-12-06 production-home:** contradicts 16.4 on who decides and on whether the measurement
  can inform the choice, and puts work in Backboard that 7.1, 9.1, section 10 and section 13 do
  not contain (finding 4). Its item 3 ("the daemon stays the real piece and keeps full
  hardening") agrees with 16.2. Its reason cites the guard test, which is real and passes, and
  proves less than the reason says (finding 1).

### What must change for v7 to pass

Findings 1 to 6. None needs a mechanism of sections 1 to 15 changed; all are in section 16, in the
sentences v6 added to 6.5, and in bringing the design and the decision record into agreement.
Until then the review of record for the prototype's mechanism is the one on v5, and the ledger
row that reads this file does not close on v6.

**2026-12-05 verdict on v6 (`docs/design/workspace.md` at commit `6c12c83`): does not pass; 0 open blocker, 6 open major, 7 open minor.**

## Review of v7 (round 7)

Written 2026-12-05 by the reviewer, against `docs/design/workspace.md` at commit `47cba17` (no
later commit touches the file; the working tree's copy is identical), the diff
`6c12c83..47cba17` (613 lines, read whole), `docs/decisions.md` entry production-home-2, this
repository's `mcp/` and `src/` in the working tree, the monorepo at `343d3765cc` and its commit
`7121419547` (both read with `git show`; I also read the monorepo's working tree, without
changing it), and the Railway CLI's public source, which I cloned myself at tag v5.77.2 into my
own scratch directory (commit `1a71951`, the commit the design names) instead of using the
author's copy. **Read** means I opened the file. Nothing was run except that clone. Nothing was
run on raildev.

**v7 does not pass, by one finding.** The standing line is the last line of this file. All six
majors and all seven minors of round 6, and r1, are closed; I say so without reservation for
five of the majors and with a note for one. Section 16 is now an accurate reading of the code:
of 58 new claims, one is wrong and four are wrong in part, all small. What stops it is the
question the author raised itself: what keeps a sandbox alive. The design (4.6) and the build
disagree, v7's own row offers both as if they were interchangeable, and they are not.

### 1. Did any mechanism of sections 1 to 15 change

The author says four sentences outside section 16 changed. Read against the diff: the header and
the marks; 3.2 "Who exports" (one sentence replaced by three, which withdraw the push-per-snapshot
and state the fixed rule); 6.5's opening (one clause replaced by a paragraph of what is the same
and what differs); 6.5 item 4's last point; item 5's parenthesis; 6.5's last paragraph (two
sentences added). Nothing else outside section 16 is touched. Sections 1 to 5, 7 to 15 are
byte-for-byte v6.

"No mechanism changed" is true of all of these but one. **6.5 item 4's last point now states two
behaviours v6 did not:** the client reads the target a second time just before it asks for the
merge and refuses if it moved; and where there is no `gh` or no pull request it merges by pushing
to the target itself. Both are what `mcp/ship.ts` already does (read: lines 332 to 348) and both
answer r1, so this is the design catching up with the build, in the direction I asked for. It is
still a change to the stated mechanism of section 6 and the header should say "6.5 item 4 gains
two steps that the build already has" instead of "no mechanism changed". Minor (n4).

### 2. The round-6 findings

| Finding | State | Evidence |
|---|---|---|
| Major 1: 16.3 misclassified eleven tools and the path of the six | **Closed.** | 16.3 is redone from the entry of each call. Checked row by row against `mcp/server.ts` and `mcp/remote.ts` (section 3 below): every sandbox call is shown starting at `siteFor`; `channelFor`, `reach`, `homeFork`, `localNote`, `readVerified`, `writeVerified`, `attachRelay`, `requestPages` are each in the row they belong to. 16.2 gains (a) to (d). 16.2 and 16.3 now agree on down and keep. The paragraph on the guard test says what it proves and no more. |
| Major 2: export's production home contradicted 6.5 and 3.2 | **Closed.** | v6's row is withdrawn in words (16.4). The rule "no work in progress and no unverified commit is ever pushed to a branch" is fixed for every home; the push of snapshots is a proposal under a namespace that is not a branch, with a fallback, and my five points are its unknowns (a) to (e), each with a rule. 3.2 and 6.5's last paragraph are corrected to match. See n6 for what "fixed" still depends on. |
| Major 3: the attached client's duties had no production home | **Closed, except what finding 1 below reopens.** | Four rows (the session, the heartbeat, the variables at ready step 8, the verification before `discard`) and 16.5, which restates the three client-defined states. The heartbeat's and the session's rows each carry an error (findings 1 and n1). |
| Major 4: design, decision and Backboard's tree disagreed | **Closed.** | production-home-2 withdraws the four contradictions by name. 16's opening, 16.2's row ("Open (16.7)") and 16.7 agree: where the six tools live is open; "Backboard holds no session" stands; the `held` transport is not part of the design; 9.1 and 13 gain nothing from the experiment; raildev can count sockets, round trips and shares and cannot say production's milliseconds; no test of section 11 is given up. See n2 for where the experiment actually is, and n8 for who decides. |
| Major 5: five homes rested on an unread program | **Closed.** | The CLI was read at v5.77.2 and I read it again independently (section 3). The `[unknown]` is replaced by a finding: the bridge serves no tool of its own; `mcp local` and the bridge are alternatives. Each CLI row says "outside directive 5". S8 is said to have no production home this project can build. 16.6 describes the mixed create and says no flow exists. |
| Major 6: ship's production home merged without asking | **Closed.** | The rule is in the row, in 16's opening and in 6.5: no question shown, no merge, in every home; the existing hosted helper is quoted as not meeting it (`localAgent.ts` 85; monorepo `mcp/server.ts` 166 to 168, both read again). "The same in both" is replaced by a list of what is the same and what differs. See n7. |
| m1 budget understated | Closed. | "What candidate H costs, beyond one exec": the socket, pipelining, Backboard on the path, the extra hop; the `mcpTunnels.ts` precedent is in 16.1. |
| m2 limits | Closed. | The limits bullet: 90 s, 120 s, 240 s; check's 15 minutes and `wait_seconds` are in the row. |
| m3 "nothing named rlocal" | Closed. | "No program named rlocal"; the row "Names the user sees". |
| m4 port-forward route | Closed. | The row names the pairing link with the CLI's forward as production's route and T3's dialog as the fallback. |
| m5 citations | Closed. | All five corrected as asked; checked. |
| m6 header cites one decision | Closed. | The header cites both and production-home-2. |
| r1 (v5) | Closed. | 6.5 item 4 says the pin is on the head, not the base, that a push in the last window is "not prevented; it is reported", and item 5 no longer says the tool "cannot produce" the third record. One citation in it is imprecise (n3). |

### 3. Every `[code-7]` claim

`cli:` is my own clone at `1a71951`.

| # | Claim | Where read | Result |
|---|---|---|---|
| 1 | `railway setup agent` installs skills, writes an MCP entry, logs in | `cli:src/commands/setup.rs` 18 to 27, 248 to 263, 287 to 307, 346 | confirmed (login is skipped with `-y` or when embedded) |
| 2 | Default entry `{command: "railway", args: ["mcp"]}`; `--local` gives `["mcp","local"]`; `--oauth` the URL; `--remote` an alias of the default; Claude Code's file is `~/.claude.json` | `cli:src/commands/mcp/install.rs` 36 to 58, 65, 70, 199, 648 | confirmed |
| 3 | A bare `railway mcp` and `railway mcp proxy` run `serve_proxy` | `cli:src/commands/mcp/mod.rs` 23 to 47 | confirmed |
| 4 | The bridge forwards to `mcp.railway.com` with a fresh bearer per request | `cli:src/commands/mcp/proxy.rs` 1 to 8 | confirmed |
| 5 | It adds only the linked project's id to a `tools/call` that names no scope | `proxy.rs` 481 to 530 ("Only projectId") | confirmed |
| 6 | It registers no tools and adds nothing to a result | `proxy.rs`, every function (324 to 1090): forward, stream, retry; none builds a tool or edits a result | confirmed |
| 7 | "Server-initiated messages (the optional GET SSE stream) are not proxied" | `proxy.rs` 17 to 19 | confirmed |
| 8 | `railway mcp local` is an in-process server with about 45 tools | `mod.rs` 26, 49 to 76; `handler.rs` 694 (`#[tool_router]`); 47 `#[tool(` attributes | confirmed (47) |
| 9 | Its `deploy` reads the current directory and uploads it | `handler.rs` 1921 to 1926 | confirmed (the current directory is used when no path is given) |
| 10 | No mode serves hosted and local tools from one process | `mod.rs` 43 to 47: three arms, each one or the other | confirmed |
| 11 | `railway sandbox forward` forwards local ports into a sandbox | `cli:src/commands/sandbox.rs` 77 to 79, 446 to 465, 2227 | confirmed |
| 12 | `railway dev` runs services locally with Docker Compose | `cli:src/commands/dev.rs` 8 to 22, 80 to 84, 177 | confirmed; it builds from the environment's configuration fetched from Railway, which is not S8's "no Railway file" case and the row does not claim it is |
| 13 | `railway sandbox` has create, fork, exec, forward and no bundle command | `sandbox.rs` 52 to 83 (also template, checkpoint, list, ssh, destroy) | confirmed |
| 14 | The push credential is the app's installation token where the owner can push, else the owner's own OAuth token | monorepo `routes/gitCredential.ts` 39 to 41 | confirmed |
| 15 | `MCP_CALL_HOLD_MS = 240_000`, "returns early with a way to pick back up" | monorepo `mcp/limits.ts` 1 to 11 | confirmed |
| 16 | The experiment is commit `7121419547`, in a worktree, on no branch | `git cat-file`, `git branch -a --contains` (empty) | confirmed, and incomplete: see n2 |
| 17 | Six `sandbox-*` tools on `http` behind gate `sandboxWorkspace` | `7121419547:mcp/tools/index.ts` 140 to 146, 244, 258, 574 to 586 | confirmed |
| 18 | Two transports, `exec` and `held`; "a cache and nothing else" | `7121419547:mcp/tools/sandboxWorkspaceTransport.ts` 15 to 29 | confirmed |
| 19 | The server keeps nothing between calls; the caller passes the hash | `7121419547:mcp/tools/sandboxWorkspace.ts` 28, 490 to 505 | confirmed |
| 20 | Its commit message: "Proven only against raildev." | `git log -1 7121419547` | confirmed |
| 21 | `localRunAnswer` accepts with no question when the client cannot show one; "confirm-gated calls run unasked" | monorepo `mcp/tools/localAgent.ts` 85; `mcp/server.ts` 166 to 168 | confirmed |
| 22 | `sandboxHeartbeat` exists | monorepo `graphql/v2/schema/sandbox.ts` 851 | confirmed |
| 23 | Railway's GitHub app may never push a workflow file | monorepo `mcp/tools/managePr.ts` 281 to 284 | confirmed |
| 24 | 6.5: the direct push "the client uses when there is no `gh` or no pull request" is "a plain, non-forced `git push <remote> <verified sha>:refs/heads/<target>`" | `mcp/ship.ts` 138, 341 to 347 | **wrong in part**: n3 |
| 25 | `railway_check` waits up to 15 minutes; `railway_status` takes `wait_seconds` | `mcp/server.ts` 1920, 677, 687 | confirmed |
| 26 | Status and the rest evaluate the plan file on every call and find the sandbox from `.railway/local` | `mcp/remote.ts` 58 to 62; `mcp/server.ts` 950, 1055, 1233 | confirmed |
| 27 | Create, fork and save start `bin/rlocal` from the checkout (`startUp`, `startFork`, `runCli`); GraphQL from `src/raildev.ts` | `mcp/remote.ts` 239 to 291, 1100 to 1102; `src/raildev.ts` 28 | confirmed |
| 28 | As built the durable session a client starts is the daemon itself; no `rlocal alive` is in `src/` | `src/connection.ts` 18 to 19, 325 to 342; `src/sandbox.ts` 442 to 444, 488, 1056; a search of `src/`, `mcp/`, `bin/` for `alive` and `linger` finds one comment | confirmed |
| 29 | "The attached client's own heartbeat (`heartbeat()` on the SDK handle, `src/connection.ts`)", marked `[code-6]` | `src/connection.ts` 424; a search of `src/` and `mcp/` for a call | **wrong**: n1 |
| 30 | A client reads the environment and hands the scoped facts in (`readEnvironmentFor`, `scopeSnapshot`, `src/sandbox.ts`) | `src/sandbox.ts` 815, 983 to 985; `scopeSnapshot` is defined in `src/environment.ts` 368 | confirmed; path imprecise |
| 31 | The note is attached to `railway_run` and `railway_check` only; `namedStatus` does not | `mcp/server.ts` 1903 to 1906, 1934, 2087 (the only three uses) | confirmed |
| 32 | Skills and the canvas are read from the checkout's disk | `mcp/skills.ts` 4 to 5, 25; `mcp/app/document.ts` 10 to 13 | confirmed |
| 33 | 16.3's preamble: `siteFor`; the record, the target file with `home`, the verified file; the header's sentence | `mcp/remote.ts` 10, 58 to 62, 77 to 84, 351; `mcp/server.ts` 1960 to 1975 | confirmed |
| 34 to 57 | The twenty-four rows of 16.3 | below | 22 confirmed, 2 wrong in part |
| 58 | The guard test reads one file and checks five routes | `test/workspace-home.test.ts` | confirmed |

16.3 row by row, against the code: the six tools (`channelFor` 1660 to 1692, `homeFork` 2147 to
2157, 2087): confirmed. The six with a sandbox named (`reach` 1740 to 1771, `environmentOf` at
`mcp/remote.ts` 808): confirmed. Status and show (`snapshot`, `readJob`, `forksInFlight`):
confirmed. Check (1914 to 1950; `sandboxCheck` 1136 to 1180): confirmed. Logs and env
(`sandboxPlanOf` 1218, 1236): confirmed. Plan (`sandboxPlan` 949 to 956): confirmed. Up:
confirmed. Fork (1493, 1514 to 1517): confirmed. Sweep (1534, 1551, 1563 to 1631): confirmed.
Save (1451 to 1461): confirmed. Down and keep (1269 to 1293, `writeTarget` with `home`):
confirmed. Ship (1987 to 2022): confirmed. Open (2029 to 2057): confirmed. **`rlocal forget`
("as built": deletes refs in the user's repository): wrong in part**: there is a function
`forgetRefs` (`src/export.ts` 322) and no `forget` command in `src/cli.ts` or `bin/`; 3.2 designs
the command and nothing provides it. Skills and canvas, the local target, and the duties for the
held connection, seed, export, relay, forward, note and variables: confirmed. **"Starting the
durable session, heartbeat" (`startDurable`, `heartbeat()` in `src/connection.ts`): wrong in
part**, as claim 29.

Totals for `[code-7]`: 58 checked. **53 confirmed** (two with a path or count imprecise),
**1 wrong, 4 wrong in part, 0 could not be found.** The Railway CLI readings are all confirmed.

### Findings

**Blocker.** None.

**Major.**

- **1. What keeps a sandbox alive: the design says one thing, the build does another, and v7's
  row offers both.** This is the contradiction the author flagged, and it is one.

  The design, 4.6: a separate durable session, `rlocal-alive`, asks the daemon whether there is
  work in hand and **exits** when there has been none for the linger; "nothing else" keeps a
  sandbox alive; an idle sandbox is gone within 2.5 times its idle timeout. Invariant W17 (c),
  (d) and (f), 6.6 ("the base ... is gone within the bound of 4.6"), S9's "the base idles out by
  itself" and the idled-out message all rest on that exit.

  The build, read: the durable session is the daemon itself (`daemonCommand`,
  `src/sandbox.ts` 488, started by `startDurable` at 1056; `src/connection.ts` 325 to 331 says
  this is "how the workspace daemon is started" and that a running durable process is "the only
  thing besides a heartbeat that holds" the sandbox). That process leaves only when its project's
  containers are gone, its state directory is gone, or newer code has replaced it
  (`src/cli.ts` 892 to 908). It has no linger and no notion of work in hand: the idle timeout is
  written into `seed.json` "for the daemon's linger" (`src/sandbox.ts` 868, 963) and nothing in
  `src/` reads it. Together with the measurement the design now cites ("a durable session with a
  running process holds the sandbox, client or no client", `docs/speed/backboard.md`, "What
  keeps a sandbox alive"), the consequence by reading is: **a sandbox whose services are up is
  never reaped for being idle, as built.** I did not run that; it follows from the two facts.
  It would also explain sandboxes accumulating on the dev stacker.

  That the build is behind the design is not itself a finding: lifetime is build step 6 and
  step 6 is not done. The finding is that v7 treats the two as one. 16.2's row says "Either way a
  client outside starts it" and, for production, "the hosted create starts one durable named
  session for the sandbox (the daemon, or 4.6's `rlocal alive`)". They are not alternatives: with
  the daemon as the session, either the sandbox never idles out (as now), or the daemon must exit
  by 4.6's rule, and then the workspace has no daemon for up to two idle timeouts while the
  platform waits, every request in that time meets "no daemon answers", and something has to
  start it again. Neither is what 4.6 describes. And 4.6 and section 15 item 4 still say that a
  detached durable session holding the reaper off "has not been run", while 16.1 and 16.2 cite
  it as measured.

  Which has to change: **the build, at step 6, and the design has to say so now.** 4.6 is the
  rule the stories need, and nothing found in the build is a reason to weaken it. What the
  design owes: (a) one sentence in 4.6 or 9.3 that the daemon as the durable session is the
  interim state of steps 3 to 5, with its consequence (no idle-out while services run); (b) how
  the daemon stays up once it is no longer the counted session: `src/connection.ts` 6 to 8 says
  a process whose stream drops is ended, so a daemon that is not a durable session needs another
  way to outlive its starter, and whether a second durable session (the daemon) beside
  `rlocal-alive` is counted by the reaper is exactly what would defeat 4.6. That is a run, and it
  gates step 6: can a process in the VM outlive the exec that started it without being a session
  the reaper counts. If it cannot, 4.6 changes to "the daemon is the session and exits by the
  work-in-hand rule", with the restart path and the window written out; (c) the row in 16.2
  names one of the two, not both; (d) 4.6 and section 15 item 4 take the measurement. Until
  then W17 cannot pass as built and nothing in the design says why.

**Minor.**

- **n1. The heartbeat row describes something that is not built.** 16.2: "The attached client's
  own heartbeat (`heartbeat()` on the SDK handle, `src/connection.ts`) covers a request that has
  been sent and has not arrived `[code-6]`." `heartbeat()` is one line of an interface
  (`src/connection.ts` 424); nothing in `src/` or `mcp/` calls it or `sandboxHeartbeat`. The row
  should say "designed (4.6), not built", as the forward's row does.
- **n2. Where the experiment is.** 16.1 says commit `7121419547`, "in a worktree, not on
  `jared/road-to-glory`". True of the commit. Also true and not said: the checkout at
  `~/Code/monorepo`, which is the one raildev's Backboard runs from (DIRECTIVES, "Saving a file
  under Backboard's `src/`"), has an uncommitted copy of the experiment in its working tree:
  `mcp/tools/sandboxWorkspace.ts` and `sandboxWorkspaceTransport.ts` untracked, both different
  from the commit's, and the six registrations in `mcp/tools/index.ts` modified. So raildev's
  Backboard is running with experimental code that is in no commit, behind its gate. "Nothing
  that is built changed" is true of this repository and not of the Backboard every run here is
  measured against. Say so, and either commit it or take it out, because a number measured there
  cannot name the Backboard it ran on.
- **n3. 6.5's citation of the direct push.** The design calls it "a plain, non-forced
  `git push <remote> <verified sha>:refs/heads/<target>`". `mcp/ship.ts` 138 and 345 push with
  `--force-with-lease=refs/heads/<target>:<the head seen at the prediction>`, and what is pushed
  is the verified commit only when the target's head is its ancestor; otherwise it is a merge
  commit the tool makes with `git commit-tree` over the verified tree (344). The effect is the
  one the design wants (the remote refuses if the target moved; nothing is overwritten) and the
  description should be the code's. It also bears on 6.5's new "only the verified commit is
  pushed to a branch": on this path a commit that is not the verified commit, with the verified
  tree, is pushed to the target.
- **n4. "No mechanism changed."** As section 1 above: 6.5 item 4 gains two steps.
- **n5. `rlocal forget` is listed as built.** It is a function with no command (section 3).
- **n6. "Fixed in every home" depends on 16.4 (c).** The rule is fixed for what the tools do. For
  an agent with a shell in a sandbox that has `origin`, (c) itself says it holds only if the
  credential can be issued by ref, and that otherwise "the design would have to say so". 16's
  opening and 6.5 state it without that condition. One clause.
- **n7. The every-home rule is stronger than door B as built.** 6.5's new paragraph: "where no
  question can be shown to a person, nothing merges". Through door B the build passes
  `confirm: async () => true` for any call that did not come by relay (`mcp/server.ts` 2018 to
  2020), on the ground that the host's approval of the tool call is the confirmation (6.5 item 4,
  unchanged since v5). A host set to approve tool calls without asking shows no question and the
  merge goes ahead. Either the paragraph is worded as item 4 is, or the prototype's door B is
  said not to meet it.
- **n8. Open questions that are not in 16.7, and who answers the first.** The marks say every
  `[unknown]` in v7 "carries a rule or is listed in 16.7". Not so for: how a 240 s hold sits
  inside a 120 s edge; which identity authors a pull request; how the daemon is delivered (image
  or fetch); whether T3 Code can pair at a public domain; and where "home" lives after a keep,
  which 16.2 (b) gives two candidates for, the first of which (the base's daemon records it) is
  lost when the base idles out, as 6.6 says it will. And v6 said the home of the six tools was
  "the owner's to decide"; v7 says it is open and no longer says whose it is. It trades an
  architecture rule (Backboard holds no session) against speed, which by directive 9 is his.
- **n9. A lead for one `[unknown]`.** Whether a hosted question passes the CLI's bridge "was not
  established by reading". Read: the hosted server returns its question as the result of the
  call (`inputRequired({ inputRequests })`, monorepo `mcp/tools/localAgent.ts` 88, 192) and reads
  the answer from the next call's arguments (93), and the bridge writes every event of a call's
  reply to the editor (`cli:proxy.rs`, `stream_sse`, `emit_sse_event`). So the question is not a
  server-initiated message and the header's caveat does not apply to it. Whether a given editor
  shows it is the part that needs a run. The rule (no question, no merge) is right either way.

### 4. New problems v7 introduces

Finding 1 and n1 to n8. Nothing else: sections 16.4 to 16.6 are proposals stated as proposals,
each unknown has a rule or is named, the CLI rows say what this project cannot build, and I found
no place where v7 presents a proposal as a fact.

### What must change for v8 to pass

Finding 1: the design names the one thing that holds a sandbox alive, says what the build does in
the meantime and what step 6 changes, names the run that decides whether the daemon can stop
being the counted session, and brings 4.6, section 15 item 4 and the row in 16.2 into agreement
with the measurement and with each other. The minors are one sentence each.

**2026-12-05 verdict on v7 (`docs/design/workspace.md` at commit `47cba17`): does not pass; 0 open blocker, 1 open major, 9 open minor.**

## Review of v8 (round 8)

Written 2026-12-05 by the reviewer, against `docs/design/workspace.md` at commit `5aac998` (no
later commit touches the file; the working tree's copy is identical), the diff
`47cba17..5aac998` (504 lines, read whole), `docs/decisions.md` entry public-hold, and the build
as committed: `src/compose.ts` (commit `bac05a6`, clean in the working tree),
`src/workspace-server.ts`, `src/cli.ts`, `src/state-feed.ts`, `mcp/ship.ts`, `mcp/server.ts`, and
`docs/speed/loop.md` and `docs/speed/probe.md`. **Read** means I opened the file at the lines
named. Nothing was run. Nothing was run on raildev.

**v8 does not pass.** The standing line is the last line of this file. The round-7 major and all
nine minors are closed. What stops v8 is the mechanism it changes on purpose: the public hold is
written as "the agent's `curl` is now right" and it is in fact "every caller that is not a
browser is now held or refused", which reaches callers the design does not mention and breaks one
of its own sentences; the text of 4.2 disagrees with the builder's committed record of the same
change in four places, one of which would undo the hold if followed; and the fallback of 4.6,
which step 6 may build on the result of one run with no further review, has a hole through
door A.

### 1. Every change of behaviour in the diff

| Change | Intended | Coherent and complete |
|---|---|---|
| 4.2: a request to the public address from a client that is not a browser is held | Yes (decision public-hold) | No: findings 1 and 2 |
| 4.2: the stale-read count for public requests is "only those sent as a browser, counted from the router's log" | Follows from the hold | No: minor p2 |
| 4.2: the router's hold is no longer `[unverified]` (built with `forward_auth`, run on local Docker) | Yes | Yes. Read: `src/compose.ts` 369, 417; `docs/speed/loop.md` 505 to 519 |
| 4.2: a 502 window that a browser sees is recorded, not designed | Recorded on purpose | Minor p4 |
| 4.6: the reaper measurement replaces "has not been run"; the heartbeat rule of v5 is dropped | Yes | Yes. `docs/speed/backboard.md` 237 to 253, read in round 7 |
| 4.6: "As built" (the interim state), the gating run, the eight-point fallback | Yes (round-7 major) | The interim state and the run: yes. The fallback: finding 3 |
| 6.5: the same-in-every-home paragraph is conditioned (n6), the pinned push described as the code does (n3) | Yes | Yes. `mcp/ship.ts` 138, 341 to 347, read again |
| 6.5 item 4: through door B the host's approval is the question, and the merge's result says so in a quoted sentence | Yes (n7) | The sentence is not in the build: minor p5 |
| Section 8 (S1's "The agent verifies" row), 9.3, W22, build step 6, section 15 items 4, 4a, 5, 5a, 5b | Follow from the above | W22 and 15 inherit finding 2 |
| Section 16: n1, n2, n5, n8, n9, one sentence or row each | Yes | Yes |

Lock states, generations, the bound and the 503's words are the daemon's `hold` unchanged
(`src/workspace-server.ts` 551 to 579): the public site asks the same question and gets the same
answer, so on those the public hold is coherent with the in-VM hold by construction. Nothing else
in sections 1 to 15 changed. I looked for text that still assumes public requests are not held
(a search of the design for "not held", "never held", "public address", "from outside", "the
preview") and found one: 4.2 item 1 still says, without the exception, "Requests from workload
containers to a sibling are never held" (finding 1).

### 2. The round-7 findings

| Finding | State | Evidence |
|---|---|---|
| Major 1: what keeps a sandbox alive | **Closed** as a contradiction between design, build and 16.2. | 4.6 takes the measurement; "As built, and until build step 6" says the daemon is the session, never leaves while services are up, and names every sentence that is untrue of the build until then; the run is stated with both legs and gates step 6 (13, and 15 item 4a); 16.2's row names `rlocal-alive` alone; 9.3 says "step 6; until then". The `[code-8]` claims behind it are confirmed (`src/cli.ts` 892 to 908). The fallback it added is finding 3. |
| n1 heartbeat row | Closed. | "Designed, not built", in 16.2 and 16.3. |
| n2 where the experiment is | Closed. | 16.1, "Where it runs today". Still true: the monorepo checkout has the two untracked files and the modified registrations today. |
| n3 the direct push | Closed. | 6.5 describes the lease and the merge commit as `mcp/ship.ts` has them. |
| n4 "no mechanism changed" | Closed. | The header says 6.5 item 4 gained two steps in v7. |
| n5 `rlocal forget` | Closed. | Both rows say designed, not built. |
| n6 "fixed in every home" | Closed. | 16's opening and 6.5 carry the condition of 16.4 (c). |
| n7 door B and the question | Closed, with p5. | Item 4 says what the question is and that a host set to approve without showing is the user's setting. |
| n8 unknowns without a rule; who decides | Closed. | 16.7 lists the five and names the coordinator, with what the entry must say. Home after a keep no longer rests on the base's daemon. |
| n9 the bridge and the question | Closed. | 16.1 takes the reading; the editor's part stays `[unknown]`. |

### 3. `[code-8]` and the other new claims

| # | Claim | Where read | Result |
|---|---|---|---|
| 1 | As built the router tests the `User-Agent` only (`PUBLIC_UNHELD`) | `src/compose.ts` 318, 411 to 414 | confirmed |
| 2 | rlocal's feed probes under its own `User-Agent` and is not held | `src/state-feed.ts` 1680 (`rlocal-feed`); `src/compose.ts` 413 | confirmed |
| 3 | The daemon leaves only when its containers are gone, its state directory is gone, or newer code replaced it | `src/cli.ts` 892 to 908 | confirmed |
| 4 | It does not exit while services are up | the same lines | confirmed |
| 5 | The hold is built with `forward_auth` and was run on local Docker (`[reported]`) | `src/compose.ts` 369, 417; `docs/speed/loop.md` 505 to 519 | confirmed as recorded there |
| 6 | The filmed thread: `curl` in 4 of 5 change turns, twice a 60-try loop (`[reported]`) | `docs/speed/probe.md` 227 to 228 | confirmed as recorded there |
| 7 | 30 s old, 11 s of 502, 3.5 s under the old header; replicas replaced together (`[reported]`) | `docs/speed/loop.md` 133, 885 to 889 | confirmed as recorded there |
| 8 | "A call that did not come by relay is taken as confirmed" (`[reviewer]`) | `mcp/server.ts` 2018 to 2020 | confirmed |
| 9 | The result of a merge through door B "says" the quoted sentence | a search of `mcp/` and `src/` | **not found**: p5 |

`[code-8]`: 4 claims, **4 confirmed, 0 wrong, 0 not found.** Of the five other new statements of
fact, four are as recorded and one (9) describes text the build does not have.

**Do design and build agree on the browser test?** No, and the design says so. The design: a
browser is a client that sends `Sec-Fetch-Mode` or whose `User-Agent` begins `Mozilla/`; "the
`Sec-Fetch-Mode` test is still to be added". The build: `User-Agent` only. The build is right and
the design is wrong: finding 2 (a).

### Findings

**Blocker.** None.

**Major.**

- **1. The public hold catches callers the design does not name, and one of them hangs the
  person's page.** The rule, as designed and as built, is not "the agent's `curl` is held". It is
  "every request to the public address that does not look like a browser is held, or refused"
  (`src/compose.ts` 411 to 418: everything but `^Mozilla/` and `rlocal-feed`). Who that is,
  besides the agent:

  (a) **A workload container that calls a sibling by its public address.** The builder's own
  record says it: "Not covered: a workload container that calls a sibling by its PUBLIC address
  is held like any other non-browser client" (`docs/speed/loop.md` 912 to 913). The design says
  the opposite twice, with no exception: 4.2 item 1, "Requests from workload containers to a
  sibling are never held, so a build of one service does not stall the others", and the new
  list, "Still not held: a request from one workload container to another"; W22 tests that
  sentence. A service wired to another by its public domain is an ordinary Railway arrangement
  (a web service that renders on the server and calls its API at the API's public address). Then:
  a person's browser asks the web service, which is never held; the web service's own request to
  the API is not a browser's and is held for up to 60 s while the API rebuilds; the person's page
  hangs for that time. That is the outcome the design gives as the reason a browser is never
  held: "A person's preview must not hang on a build." And where two services are rebuilt by one
  generation and one calls the other's public address while starting, its start waits on a hold
  that passes only when the generation is applied, which waits on that start: bounded at 60 s,
  ending in the hold's 503 to a starting service. Neither was run by me or, by its record, by
  the builder; both follow from the rule as read.

  (b) **A failed build refuses these callers for as long as it stays failed.** `hold` answers a
  request to a service whose pending generation failed to build with the 503 at once, every time,
  until a newer generation builds (`src/workspace-server.ts` 560 to 562, 571). For the agent's
  `curl` that is the point. For every other non-browser caller it means the running, older
  version, which a browser still reaches, is refused to them for the whole time the agent's code
  does not build: the web service above gets 503 from an API that is up.

  (c) **Third parties.** A webhook or callback from another company's server, an API client that
  is not a browser, a monitor. They cannot send `X-Rlocal-Wait: 0`. During a rebuild they are
  held to 60 s, past most senders' own timeouts, where before they reached the running version;
  during a failed build they get 503. The design says nothing about them; the coordinator's
  brief names them.

  The decision's reason is sound: the agent's natural move has to be right. What is missing is
  the other half of the decision: what the hold does to callers that are not the agent, and
  whether that is accepted. To change: the design states the rule for each of (a), (b) and (c).
  The options are the design's to weigh, and they differ in experience: hold everything that is
  not a browser and say what it costs (then correct item 1, the "still not held" list and W22,
  and say that a page rendered through a sibling's public address hangs); or hold only what
  asks from outside the sandbox's own workloads, if the router can tell (it sees these through
  the edge like any other, so that needs a fact nobody has read); or, for a failed build, pass
  non-agent callers to the running version with the two headers and keep the words for the
  agent. Until one is written the mechanism is not complete.

- **2. Section 4.2 disagrees with the builder's committed record of the same change in four
  places.** `docs/speed/loop.md`, "Public requests are held too", was committed with the build
  (`bac05a6`) 95 seconds before v8 (`5aac998`). Each of its statements is marked live there; I
  ran none of them.

  (a) **`Sec-Fetch-Mode`.** The design and the decision define a browser as a client that sends
  `Sec-Fetch-Mode` or a `Mozilla/` `User-Agent`, and the design says the missing test "is still
  to be added". The record (lines 898 to 900): "node's own `fetch` sends `Sec-Fetch-Mode: cors`
  with `User-Agent: node`; a script an agent writes with `fetch` must be held like its `curl`."
  Adding the test the design asks for would stop holding exactly the client the hold exists for.
  W22's new leg, "with `Sec-Fetch-Mode`, is not held", tests the wrong thing.
  (b) **The edge's timeout.** The design: "has not been measured"; a rule for when it is; W22
  records "what the caller gets"; section 15 item 5a, "Not measured". The record (904 to 906): a
  request answered after 20 to 310 s with no byte before came back 200 through raildev's edge
  every time. So on raildev it is measured and 60 s is far under it; what is unmeasured is
  production's edge, which this project never touches, and the design should say that instead.
  (c) **The platform's probe.** The design: `[unknown]`, section 15 item 5b. The record (901 to
  903): 269 lines of the router's log, none of the platform's own. One sandbox, one log: a
  measurement to cite, with its size.
  (d) **The header lag.** The design: "why is `[unknown]`". The record (907 to 911) gives the
  cause (the router labels from the daemon's two files; a replica answers from the moment it is
  up; the generation is applied only when every replica is ready) and the property that holds
  (the header is never ahead of the code).

  Also: the record says "**live:** below" for the hold itself and the file ends there (line 927).
  The evidence that exists for the public hold is a unit test against a real Caddy and a stand-in
  hold (`test/workspace.test.ts` 1633). No run of a held request through a sandbox's edge is
  recorded, while the header calls the mechanism "built now". To change: 4.2, W22, section 15
  and the decision's wording take the record; the `Sec-Fetch-Mode` clause goes; the live run is
  recorded or the design says it has not been made.

- **3. The fallback of 4.6 has a hole through door A, and no supervisor.** It is a proposal (no
  mark, and the author says it was neither read nor run), it is stated as a proposal, and most
  of it is sound: the exit is deliberate and recorded, the bound is unchanged, the restart
  resends under the same id, the daemon recomputes the generation from the tree because no
  watcher ran, the teardown prepare does not need the daemon (4.4 says it never waits on it).
  Three things are not:

  (a) **Work that starts inside the window while a door is open.** Point 6 says "An agent turn
  through door A is not this case: the daemon sees it as work in hand and does not exit." True
  of a turn in flight when the linger is counted. Not true of a turn that starts after the exit.
  The table gives a connected, untouched door one linger; after it the daemon exits with the
  door's process still attached. The person comes back to the open window and types. The turn
  runs in the VM. Point 4 restarts the daemon on "a tool call from the user's machine" or when
  the door's process "attaches or reconnects": neither happens. Nothing inside can start a
  session, and the one thing that could carry a request out, `/up`, is a route of the daemon
  that is gone. So the agent's home tools answer "the daemon exited idle", its native edits are
  not watched, built or snapshotted, and by point 5 its own `curl` is passed to the old build
  with `X-Rlocal-Daemon: gone`. That is a stale read on every request, in the commonest door-A
  moment there is, and "zero by construction" (4.2) is false in the window. What it needs: a way
  for something in the VM to wake the attached client that does not pass through the daemon (the
  stream's command is the relay, not the daemon, by the header of `src/connection.ts`; a wake
  could ride it), and the door's process starting the daemon on that wake.
  (b) **A crash ends the session and nothing restarts it.** Point 7 says so plainly: "from the
  crash to the next call from outside nothing holds the sandbox." Through door A with the laptop
  asleep, a daemon crash in the middle of an agent's turn then gets the sandbox reaped while the
  agent works, which is the sentence 4.6 exists to make true ("the user's laptop sleeping does
  not destroy a working agent's sandbox"). The usual answer is one the fallback does not
  consider: the session's command is a small supervisor that starts the daemon again when it
  dies and itself exits only on the daemon's idle exit. Then a crash costs a restart, not the
  sandbox. (4.6 as written has the same silence: nothing says who starts a crashed daemon again
  when it is not the session. 5.2 says only what it does once started.)
  (c) **Point 5 states router behaviour that Caddy does not have by default.** "The router,
  asking a daemon that does not answer, passes the request on unheld with `X-Rlocal-Daemon:
  gone`." As built the question is a `forward_auth` (`src/compose.ts` 369, 417) and there is no
  error handler in the generated file (a search for `handle_errors` and `X-Rlocal-Daemon` in
  `src/` finds nothing); a `forward_auth` whose upstream does not answer fails the request. So in
  the window, as the router is built, every held route answers the router's own error, public
  ones included since v8. Failing open is a design choice that has to be built and run, and it
  should be marked as such.

  Undecided besides: two callers that both find no daemon and both start one (the build has a
  rule for a second daemon, `src/cli.ts` 868 to 880, and a comment on a live failure of it; the
  fallback does not say which caller's request waits for which daemon). To change: (a) and (b)
  get a rule, (c) a mark and a run on local Docker, before step 6 may build the fallback on the
  run's result; or the design says the fallback returns for review when the run fails.

**Minor.**

- **p1. Since v8 a non-browser caller of the public address depends on the daemon answering.**
  Through v7 the build's own comment said the public site "never depends on the daemon"; that is
  now true of browsers only. When the daemon is being replaced by newer code (the old one is
  told to go before the new one listens, `src/cli.ts` 868 to 880) or has crashed, the hold's
  port does not answer and a held request gets the router's error, not rlocal's words. 4.2 gives
  no rule for "the daemon does not answer" outside the fallback. One sentence, and the same
  fail-open or fail-closed choice as finding 3 (c).
- **p2. The stale-read count cannot come from the router's log for these requests.** 4.2 now
  counts "the agent's own requests to the public address ... sent as a browser ... from the
  router's log", and the next sentence says a person's browser "cannot be counted". The log
  cannot tell the two apart. As built, a stale read is counted only for the held local site
  (`src/workspace-server.ts` 611 to 616, `entry.local`). v7's source, the transcript against the
  daemon's build log, was the right one for the agent's requests; say that again.
- **p3. A public request does work in the daemon.** Every non-browser request to a public
  address makes the daemon flush its watcher, and one to a service with a pending generation
  starts that build if it has not started (`hold`, lines 552 and 565 to 568). A monitor that
  asks every second does that every second. It is cheap and probably right; the design should
  say that an outside caller can start a build.
- **p4. The 502 window is logged, not designed, and a story still says otherwise.** S1's row
  "The user sees it: the preview updates when the build finishes" is unchanged; with two
  replicas the person's browser sees 11 s of 502 first, on every edit that rebuilds the service.
  The builder's record sketches the fix (replicas one at a time, lines 914 to 922) and the
  design says "not designed here". Directive 6 says product bugs are fixed, not logged. Either
  the roll is designed (it changes what a browser sees during it: old and new side by side) or
  the story's row says what the person sees today.
- **p5. The door-B merge sentence is stated as what the result says.** "The result of a merge
  through door B says 'merged on your host's approval of this call ...'" is in no file under
  `mcp/` or `src/`. It is a good sentence; mark it as to be built.
- **p6. `public=1` is sent and ignored.** The public site's question carries `&public=1`
  (`src/compose.ts` 418) and the hold's server reads only `service` and `X-Rlocal-Wait`
  (`src/cli.ts` 851 to 858). So there is no separate bound for a public hold to be set to, which
  the design's rule ("the smaller of 60 s and that timeout less a margin") assumes. Harmless
  while the edge waits 310 s; say where the bound would live.
- **p7. The run that gates step 6 should also record one thing it does not name:** whether the
  guest's session list still shows the session as running while its detached child runs, since
  that list is what the reaper reads (`docs/speed/backboard.md` 249 to 250). "Reaped on time"
  observes it indirectly; the list says why.
- **p8. A stale comment in the build** contradicts the mechanism it sits above:
  `src/compose.ts` 393 to 394, "A service with a public address is reached from outside at that
  address, never held". Not the design's, noted for the builder.

### What must change for v9 to pass

Finding 1: the design says what the public hold does to a sibling container, to a caller during
a failed build and to a third party, and corrects the three sentences that say a container's
request to a sibling is never held. Finding 2: 4.2, W22, section 15 and the decision's wording
take the builder's record; `Sec-Fetch-Mode` goes. Finding 3: the fallback gets a wake path from
inside the VM, a supervisor or a rule for a crash, and a mark and a run for the router failing
open; or it is said to return for review if the gating run fails. The minors are a sentence each.

**2026-12-05 verdict on v8 (`docs/design/workspace.md` at commit `5aac998`): does not pass; 0 open blocker, 3 open major, 8 open minor.**

### Addendum to round 8: the amended decision and the live record

Two things landed while this round was being written, both after v8 (`5aac998`, 17:20) and
neither in it: `docs/speed/loop.md` gained the live run of the public hold (commit `3ceaa1b`,
17:25, lines 929 to 939), and `docs/decisions.md` gained public-hold-2 (commit `41cd145`, 17:26).
Read now, both. This addendum judges v8's 4.2 against public-hold-2 and the code at `bac05a6`.

**One sentence of finding 2 above is withdrawn.** I wrote that the record says "live: below" and
ends there, and that no run of a held request through a sandbox's edge is recorded. When I read
the file it had 927 lines; `3ceaa1b` added the run a few minutes later. It is there: one rebuild
of the two-replica api, 288 s, two clients at once. The `curl` client got four 503s with the
hold's words, each after 60 to 70 s, then one request held 30.2 s and answered by a new replica
under the new generation; no answer from the old version and no 502. The browser client was
never held: 131 answers from the old replicas with `X-Rlocal-Pending`, three 502 over about 20 s,
then the new replicas under the old header for about 15 s. So the mechanism is proven live, once,
by its builder, as the coordinator says. I did not run it.

**The code at `bac05a6` and public-hold-2 agree with each other in every clause**: the test is
the `User-Agent` alone (`src/compose.ts` 318, 411 to 414); the feed is exempt by its
`User-Agent` (413; `src/state-feed.ts` 1680); nothing of the platform's is exempted; the bound is
the daemon's 60 s (`src/workspace-server.ts` 133).

**v8's 4.2 disagrees with both.** What the design text must change to agree, exactly:

1. The header's first bullet and 4.2's opening cite `public-hold`; cite `public-hold-2` with it.
2. 4.2, "A browser is never held": delete "if it sends `Sec-Fetch-Mode` or"; delete "As built the
   router tests the `User-Agent` only ... the `Sec-Fetch-Mode` test is still to be added". The
   rule is: a client whose `User-Agent` begins `Mozilla/` is a browser. Give the reason from the
   record: node's `fetch` sends `Sec-Fetch-Mode: cors` with `User-Agent: node`. A client with no
   `User-Agent` is held (the unit test has that case).
3. 4.2, "The platform's own probe of the address is exempt": the `[unknown]` and its rule become
   the measurement and its size: 269 lines of one sandbox's router log, 204 of them the feed's,
   none of the platform's; there is nothing to exempt today; the rule stays for the day one
   appears.
4. 4.2, "The bound has to be shorter than the edge's own timeout": "has not been measured" and
   "until then ... it is not known" become: raildev's edge returned a silent request after 20 to
   310 s every time, so 60 s is far under it there; production's edge is not measured and this
   project does not touch it. The bound is 60 s, by decision.
5. 4.2, the poller's numbers marked `[reported]` "measured live once": there are now two runs
   (30 s old, 11 s of 502, 3.5 s under the old header; and the after-run's about 20 s and about
   15 s for a browser). Cite both and the lines.
6. 4.2, "Known and not built": "11 s, measured once" takes the second figure; "why is
   `[unknown]`" for the header lag becomes the record's cause (the router labels from the
   daemon's two files; a replica answers from the moment it is up; the generation is applied
   when every replica is ready and the apply has ended) and its property (the header is never
   ahead of the code; with `X-Rlocal-Pending: n` present the answer is from the labelled
   generation or from `n`).
7. 4.2, add what the live run showed a held client gets from a build longer than the bound: the
   503 with the words every 60 to 70 s, and the caller asks again. A 288 s build was four of
   them. That is the experience of the agent's 60-try loop on a slow build and belongs in the
   text and in S1's row.
8. W22: delete "or with `Sec-Fetch-Mode`"; add the client with no `User-Agent` (held) and node's
   `fetch` (held); replace "with the build made longer than the edge's timeout, what the caller
   gets is recorded (the edge's timeout is unmeasured, 4.2)" with the leg the live run made:
   a build longer than the bound answers the words, never the old version and never a 502.
9. Section 15: item 5a becomes "measured on raildev (no cut within 310 s); production's
   unmeasured"; item 5b becomes "none seen in one sandbox's log".
10. 4.2 item 1 and the "Still not held" list: the exception the record states ("a workload
    container that calls a sibling by its PUBLIC address is held like any other non-browser
    client"). This one is finding 1, not wording.

**Classification.** Items 1 to 9 are finding 2. It stays major for v8 as a document, for one
reason: item 2. The text under review tells the builder to add a test that the decision has
withdrawn and that would stop holding the client the hold exists for. A reader who follows the
design breaks the mechanism. It is also the cheapest major in this file to close: every
correction is a sentence, the facts are all in the record, and nothing has to be decided or run.
Public-hold-2 does not touch findings 1 or 3: it settles how a browser is told from everything
else, not what the hold does to callers that are neither the agent nor a browser, and the live
run had no such caller in it (its two clients were a `curl` and a browser's `User-Agent`).

The counts are unchanged.

**2026-12-05 verdict on v8 (`docs/design/workspace.md` at commit `5aac998`), with the addendum: does not pass; 0 open blocker, 3 open major, 8 open minor.**

## Review of v9 (round 9)

Reviewed: `docs/design/workspace.md` at commit `08515b3` (v9), the diff `5aac998..08515b3`,
`docs/decisions.md` public-hold-3 (`7aac3d4`), and the code: committed at HEAD (`26f032a`) and the
daemon owner's uncommitted working tree (`src/alive.ts`, new; `src/cli.ts`,
`src/workspace-server.ts`, `src/compose.ts`, `test/workspace.test.ts`, `docs/speed/loop.md`
"Lifetime", all modified and not committed). Everything here was read. Nothing was run: no
raildev, no sandbox, no test, no type check.

**Verdict: does not pass. 0 blocker, 3 major, 8 minor.** All three majors of round 8 are closed.
The three new ones come from what v9 itself changed (the per-service release) and from what the
build of step 6 shows about 4.6. Two need a decision of the coordinator's; one is text.

### 1. Every change of behaviour in the diff

| Change | Intended | Coherent and complete |
|---|---|---|
| Browser test is the `User-Agent` alone; no `User-Agent` is held | yes (public-hold-2) | yes; agrees with `src/compose.ts` 318, 411 to 414 |
| Hold released per service; label per service; both sites | yes (public-hold-3, 1) | **no: major 1.** Four places still state the old rule or a definition the new rule breaks |
| Router fails open on both sites, `X-Rlocal-Daemon: gone`, no label | yes (public-hold-3, 4) | yes as a rule; who counts such a pass is not said (q6) |
| Sibling by public address is held; third parties held; failed build refuses non-browsers | yes (public-hold-3, 2 and 3) | yes; the costs are stated and attributed to the decision |
| `/state` counts | yes (public-hold-3, 5) | names only; `stale` has no definition that survives the per-service release (major 1c) |
| The 4.6 fallback deleted; daemon detached, `rlocal alive` the one session | yes | yes; the hole it leaves is major 2 |
| `rlocal alive` restarts a silent daemon (proposal) | flagged as proposal | built already, differently (q1) |
| Work-in-hand comparison table | flagged | one row is wrong about what ends (major 3) |
| Section 15 items 6, 7, 8 and 9 deleted | **not announced, and I take it for an accident** | the list now runs 5c, then 10 (q2) |
| S1's row in section 8, W22, section 15 items 4a, 5a to 5c, 6.5's sentence, build step 6 | yes | yes |

### 2. The round-8 findings

- **Major 1 (callers the hold catches unnamed): closed.** (a) Item 1 of 4.2, the "still not held"
  list and W22 now say a sibling by its public address is held and by its internal name is not;
  the hanging page is stated with its bound. (b) "A build that stays failed" says who is refused
  and for how long. (c) Webhooks and third parties are named with what they get. Each cost is
  marked as accepted by public-hold-3. Neither case was run, and the text says so.
- **Major 2 (4.2 against the decision and the code): closed.** The ten changes: 1 done (header and
  4.2 cite all three). 2 done (the `Sec-Fetch-Mode` clause gone, the reason given, no
  `User-Agent` held). 3 done (269 lines, 204 the feed's, none the platform's; the rule kept).
  4 done (20 to 310 s on raildev; production unmeasured; 60 s by decision). 5 done (both runs
  cited). 6 done (second figure; the cause of the lag and what holds). 7 done ("A build longer
  than the bound", and S1's row). 8 done (W22). 9 done (section 15, 5a and 5b). 10 done (it was
  major 1).
- **Major 3 (the fallback): closed by deletion.** (a) and (b) went with it. (c) is now a decision
  (public-hold-3, 4) and is in the text as not built.
- p1 closed ("never depends on the daemon"; "When the hold cannot be reached"). p2 closed (counted
  from the transcript, with the reason). p3 closed. p4 closed (S1's row carries the 502 window).
  p5 closed ("to be built"). p6 closed. **p7 half closed**: 4.6 and 15 item 4a say the session
  list was not recorded; W17's row is unchanged and still does not ask for it (q7). p8 is the
  build's; it is corrected in the working tree's `src/compose.ts` 393 to 395, not committed.

### 3. Claims

v9 adds no `[code-N]` mark and says so. It leans on `[reviewer]` and `[reported]`.

- `[reviewer]`, seven statements attributed to me (the hold ignores `public=1`; a hold request
  flushes and starts the build; the old daemon is told to go before the new one listens; no error
  handler in the generated file; stale counted for the local site only; the merge sentence in no
  file; `heartbeat()` called by nothing): 7 confirmed against HEAD, 0 wrong.
- `[reported]`, checked against the record: the public hold's numbers agree with
  `docs/speed/loop.md` 884 to 939. The gating run's numbers (147 s, 139 s, 40 s, sandbox
  `7eb61548`) agree with `docs/speed/loop.md` "Lifetime", **which is in the working tree and not
  committed**; the design cites the run with no file. Cite it once it is committed.
- Two unmarked statements about the build are wrong against the working tree: "The builder's rule
  as reported does not include this" (it does: q1), and "A seal, a `preparing` fork and a restore
  are work and end" (major 3).

### 4. Built against decided

At HEAD, committed: nothing of public-hold-3 and nothing of step 6. `src/` differs from `bac05a6`
only in `src/sandbox.ts` (`attachById`). 4.2's "Built" and "Decided and being built" lists are
right about HEAD, and 4.6's "As built" paragraph is still true of HEAD.

In the working tree, not committed:

| | Text | Code |
|---|---|---|
| Per-service release and label | decided, being built | not there. `hold()` still waits for the generation |
| Fail open, `X-Rlocal-Daemon: gone` | decided, being built | not there. No `handle_errors`, no such header anywhere in `src/` |
| `/state` counts | `local`, `publicHeld`, `publicUnheld`, `stale`, `unheldWhilePending`, `holds.public` | `router: { local, public, stale }` as before |
| Daemon detached, `rlocal alive` the counted session | 4.6 | built: `alive()` in `src/cli.ts`, `src/alive.ts`. The session's command is still `rlocal up --serve --durable`, which becomes `rlocal alive` and spawns the daemon detached |
| Work in hand | 4.6's table | `workInHand()`: a request being answered, a build running or waiting, a live run, `lock !== "open"`. Every route counts but `/alive` and `/up/reply`; the router's hold does not go through it and is not work |
| Restart of a silent daemon | "proposed; the builder's rule does not include this"; silence is not "no work" | built: started again at most every 30 s; **after one linger of silence the session exits** (`aliveDecision`) |
| Lock states | "a seal, a `preparing` fork and a restore end"; `failed` proposed for one linger | every state but `open` is work for as long as it lasts, `failed` included |
| Linger | half the sandbox's own idle timeout | read from `seed.json`; after a resume that is the first sandbox's timeout (the builder's record, item 3) |
| Session started again by a returning client | "a client that attaches starts the session again at once" | nothing in `mcp/` or `src/sandbox.ts` reads `alive.session.running`; the builder's record asks the client owner for it |
| Door A's three rows, `hold`, the idled-out message | 4.6, step 6 | not there |

### Findings

**Major 1. The per-service release is not carried through what depends on it.** The new
paragraph says the hold on a service ends when that service's replicas are ready and the label
is per service, on both sites. Four other places were left as they were:

- (a) 4.2 item 1 still says a request "is held until that generation is applied" and that every
  response carries "`X-Rlocal-Generation: <applied>`". Both are the old rule.
- (b) The label of a service the generation does not rebuild is not defined. "The newest
  generation whose replicas of it are all ready" reads, for a service generation `n` did not
  touch, as the last generation that did rebuild it. Then an agent that edits (generation `n`)
  and asks an untouched service gets a label below `n`, with no `X-Rlocal-Pending` once `n` is
  applied, and by item 1's own teaching concludes it was answered by old code. If instead the
  label of an untouched service advances with the applied generation, the text has to say so.
- (c) **The stale-read count's definition is now false.** "Requests that reached a service from
  inside the VM while `applied` was behind `generation` (zero by construction through the
  router)". Under the per-service release every correctly released request to the first of two
  rebuilt services is answered while `applied` is behind. Counted as written, a correct run is
  not green. The count needs the per-service definition: answered by replicas older than the
  newest generation that rebuilds that service. `/state`'s `stale` is that number and has no
  other definition in the text.
- (d) There are now two "live" generations. `railway_status` and every tool result name the
  applied generation; a `curl` a second earlier may carry `n` while status still says `n-1`
  applied, `n` pending. One sentence saying which is which, and that a service's label may be
  ahead of the applied generation and never behind what answered.

Evidence: v9 lines 453 to 470 and 600 to 616 against the paragraph "During a build, and after one
fails". Major because the count gates every story run and the builder is building from this text
now.

**Major 2. After `rlocal alive` exits, the user who comes back is working in a sandbox that will
be taken, and the design has no rule for it.** With the fallback gone the daemon answers until
the reap, so a call that arrives after the idle exit succeeds. It holds nothing: work in hand
matters only to a running session, and a request on a held stream is not a session (4.6's own
measurement). 4.6 says only "a client that attaches starts the session again at once". A door-B
host left open over lunch is attached already; its next call is not an attach. The window is up
to two idle timeouts (2.3 measured). The builder's record states the hole and the remedy
(`docs/speed/loop.md`, "Lifetime", "For the client owner", item 2: when `alive.session.running`
is false, start the session with that same call) and no client does it. What the user gets
without it: a sandbox destroyed mid-work, data gone, the idled-out message. Required: the rule in
4.6 (every call from outside that finds the session ended starts it before going on; through
door A the door's process does on reconnect, and what a door-A turn with no client does is
already the "no session and no client" paragraph), a leg in W17, and the hosted row of 16.2
already says it for production.

**Major 3. A lock state that does not end holds a sandbox for ever, and it is three states, not
one.** The author flags `failed` and proposes one linger, undecided. The flag's own sentence, "a
seal, a `preparing` fork and a restore are work and end", is wrong by the design's own 5.2:
ready step 8 "waits in `preparing` for a client; not a failure" (line 851). So a fork that no
client ever visits is in `preparing` for ever, is work in hand for ever, and never idles out,
against 4.6's "an untouched fork ... all idle out" and S9's eleven forks. `sealed` is the same
for a base whose client died between seal and unseal. As built all three hold
(`lock !== "open"`, `src/workspace-server.ts`, `workInHand`). This must be decided for the design
to pass: it is the difference between forks that clean themselves up and forks that are billed
until someone finds them.

**Minors.**

- q1. **The restart proposal is built, and differently.** The text says the builder's rule does
  not include restarting a silent daemon, and proposes that silence never counts as "no work".
  The working tree restarts it at most every 30 s and ends the session after one linger of
  silence. The two differ in exactly the case that matters (a daemon that cannot start). Needs a
  decision; my recommendation is the built one, because the proposal holds a broken sandbox for
  ever.
- q2. Section 15 items 6 to 9 are gone (fork of a fork and fork timings; watcher order and
  `RAILWAY_SANDBOX_ID` in an exec; `restart: no` after a checkpoint; LFS, seal and export
  times). Nothing says they were answered. Restore them, or say what closed each. One is now
  load-bearing: the working tree's `serve` chooses `rlocal alive` on `RAILWAY_SANDBOX_ID` being
  set.
- q3. **The bound is stated as a fact beside a measurement that breaks it.** "No later than two
  idle timeouts", "at most 2.5 times", "on Free: at most 12.5 minutes", and W17 (f) "gone within
  2.5 times". One run took 2.3 from the last exec; the other (`[measured-B]`) took 117 s on 60.
  As worded, W17 (f) fails on a repeat of the first run (0.5 + 2.3). This may stand as an unknown
  with a rule, but then the words must be "about two; measured 1.95 and 2.3 on a one-minute
  timeout; whether the excess is fixed is unknown", W17 (f) records the time and asserts a bound
  with the measured margin, and the Free figure is "about". Note also that 2.3 was measured from
  the last exec, not from the session's end, so it is not yet a measurement of the design's
  bound.
- q4. "Asking is not work" is settled by the code and needs no decision: only `/alive`,
  `/up/reply` and the router's hold are excluded; a polling `railway_status` counts, as the
  table says. The text should take that, and add the one thing it does not say: **a request held
  by the router is not work**, or a third party's monitor would hold a sandbox alive now that
  public requests reach the daemon.
- q5. The export row needs no decision either: the daemon's part of an export is requests
  (`/seal`, `/snapshot`, `/git`) and a lock state, all counted. The client's download between
  them is not seen by the daemon and is covered only while it is shorter than a linger (30 s on
  a one-minute timeout). Say so.
- q6. Fail open: "a request passed this way while a build was pending is counted", in the
  daemon's `/state`. The daemon was not there. Say from what it counts on return (the router's
  log), or that it cannot.
- q7. W17 should record the guest's session list at each observation (p7), and the idle timeout
  the linger was derived from: after a resume the build reads the first sandbox's (item 3 of the
  builder's record), so "half the sandbox's own idle timeout" is not true of a resumed sandbox.
- q8. The door-A rows and `hold` may stand as they are: flagged, tied to build step 10 and step
  6, with the interim consequence stated. Nothing to decide. The sentence "So the user's laptop
  sleeping does not destroy a working agent's sandbox", which follows the table unqualified,
  should carry the qualification the table gives it.

### What must change for v10 to pass

Of the author's flags: the costs "accepted by decision" stand as they are. The door-A rows,
`hold`, the export row and "asking is not work" stand with the sentences in q4, q5 and q8. The
2.3 stands as an unknown once reworded (q3). Three things need the coordinator:

1. **A lock state that does not end by itself (major 3).** Options: (a) `failed`, `preparing`
   waiting at step 8, and `sealed` each count as work for one linger after they are entered and
   then no longer, so the sandbox idles out and is captured; (b) they are never work; (c) only
   `failed` is bounded, and `preparing` and `sealed` hold, in which case "an untouched fork idles
   out" and S9's cleanup are withdrawn. I would take (a); `sealing`, `closing` and `preparing`
   before step 8 stay work, since they end.
2. **A daemon that does not answer `rlocal alive` (q1).** Options: (a) as built: restart every
   30 s, exit after one linger of silence; (b) as proposed: restart, and never treat silence as
   no work.
3. **Who starts the session again after an idle exit (major 2).** Options: (a) every call from
   outside checks `alive.session.running` and starts it first, as the builder asks; (b) only an
   attach does, and the window is stated as a cost with its message; (c) the client heartbeats
   instead. (a) is the only one under which a returning user is safe.

And one for the author with the builder, no decision needed unless they disagree: the label of a
service a generation does not rebuild (major 1b).

Then text: major 1 (a) to (d); the rule and W17 leg of major 2; q2 to q8.

**2026-12-05 verdict on v9 (`docs/design/workspace.md` at commit `08515b3`): does not pass; 0 open blocker, 3 open major, 8 open minor.**

## Review of v10 (round 10)

Reviewed: `docs/design/workspace.md` at commit `ad60a01` (v10), the diff `08515b3..ad60a01`,
`docs/decisions.md` lifetime-and-labels (`7f3039d`), and the code at HEAD: `src/` and `mcp/` have
no uncommitted change now; the daemon owner's work is committed in `5eeee3f` (the session and the
detached daemon) and `26f5844` (per-service release, labels, fail open, counts, bounded lock
states, `keep`, the host's processes), the second of them after v10 was written.
`docs/speed/loop.md` has an uncommitted addition ("Lifetime, live" and a table "After the round-9
decisions"). Everything here was read. Nothing was run.

**Verdict: passes. 0 blocker, 0 major, 9 minor.** The three majors of round 9 are closed by a
decision and by text that follows it through. What is left is of two kinds, and neither holds
the design: sentences about the state of the build that the build has since overtaken (in the
direction of the design), and limits that the text states as limits with a rule. No decision of
the coordinator's is outstanding.

### 1. The diff

Every change of behaviour in it is one of four, and each is announced in the header and traced
to lifetime-and-labels: the label of a service (item 4), the definition of a stale answer (item
4), the three lifetime rules (items 1 to 3), and the bounds of 4.6 reworded from fact to
measurement. Section 15 items 6 to 9 are back, with one sentence added to 7. I found no change
that is not announced.

### 2. The round-9 findings

- **Major 1 (per-service release not carried through): closed.** (a) Item 1 now holds "until that
  service is ready at that generation" and labels with "the service's label". (b) The label is
  defined, and an untouched service is ready at a generation at once. (c) A stale answer is
  defined per service, and the count and `/state`'s `stale` take that definition. (d) "Two
  numbers, and which is which"; S1's row and W22 carry it.
- **Major 2 (the returning user): closed as design.** The rule is in 4.6 with what the client
  does, W17 has leg (h), build step 6 lists it, S1's row says it, and the text says plainly that
  no client does it yet and what a user gets until one does. That is a build gap stated
  truthfully. Confirmed: nothing in `mcp/` or `src/sandbox.ts` reads `alive.session.running`.
- **Major 3 (lock states that do not end): closed.** Decided, written in 4.6, 5.2 step 8 and S9,
  W17 (i). Built since, in `26f5844` (`lockSeen` in `workInHand`).
- q1 closed (the decision takes what is built, and the text withdraws v9's two wrong sentences).
  q2 closed. q3 closed ("about", both measurements, W17 (f) records and reports the margin). q4
  closed. q5 closed. q6 closed, with one contradiction left (r2). q7 closed (W17's last
  sentence). q8 closed.

### 3. The author's flags

- **"Ready at once" for an untouched service: the code does it, at the moment the generation is
  raised.** `onGeneration` calls `relabel()` before it publishes (`src/workspace-server.ts` 266
  to 275); `relabel` walks the generations raised since the service's own and moves its label
  past each that does not rebuild it (671 to 687); `hold()` then finds `generation > live()`
  false and passes with the edit's generation. Two conditions the text should carry, both
  conservative: the label moves only when what a generation rebuilds is known, and only across
  consecutive generations; otherwise it stays until the generation is applied, and the request
  is held instead. So the sentence "was not read to the end" can go (r1).
- **`X-Rlocal-Pending` on an answer whose label is already `n`.** The text's reading is sound and
  the two sites differ in the build. Public site: the header is the whole generation's `pending`
  file, so an answer labelled `n` carries `Pending: n` until the apply ends, as the text says.
  Held local site: the hold's answer leaves `Pending` out when the label equals the generation,
  and `heldSite` copies only `X-Rlocal-Generation` to the response, so a local answer carries no
  `Pending` at all. "Every response from the router ... carries ... `X-Rlocal-Pending`" is
  therefore not true of the local site as built. Nothing a caller concludes from the header is
  wrong either way. A build gap to state (r3).
- **`keep`: bounded, by a constant; shown, but not in `status`.** At most `KEEP_MAX_MINUTES`, 240,
  because "the plan's maximum is known to nothing in the sandbox" (the code's own comment); kept
  on disk; reported in `/alive`'s `work` and in `/state` under `alive.work` with its end. No MCP
  tool sets it and `railway_status` does not show it. The design's row (bounded by the plan's
  maximum, shown in `status`) stands as the design; the table should say what is built (r4).
- **Stale reads from fail-open passes, counted from the transcript.** This may stand: the text
  says the daemon cannot tell, and gives the rule. It is weaker than it need be. The transcript
  shows the agent's `curl`, and not the `X-Rlocal-Daemon: gone` header unless the agent printed
  headers. The router's log has every such pass with its time (`daemonGone` in
  `parseRouterLog`), and the daemon's build log has when a generation was pending. The count is
  the join of those two; the transcript only says which were the agent's (r2).

### 4. Every `[code-10]` claim

Seventeen statements, counted by sentence. 15 confirmed, 1 wrong, 1 overtaken. All the code they
name is committed now.

| Claim | Result | Where |
|---|---|---|
| The daemon reads the router's log and counts `daemonGone` | confirmed | `src/compose.ts` 367; `observe`; `26f5844` |
| `readyAt`, `serviceReady`, `liveOf` | confirmed | `src/workspace-server.ts` 648 to 665; `26f5844` |
| A label file per service that the router reads | confirmed | `serviceGenerationFile`; `src/cli.ts` 775; `26f5844` |
| `failOpen`: an error while the hold is asked passes on with the header | confirmed | `src/compose.ts` 383 to 386; `26f5844` |
| The counts under `router`, up to ten `staleSamples` | confirmed | `state()`, `observe`; `26f5844` |
| `unheldWhilePending` includes fail-open passes | **wrong** | `observe` counts it only when the request was not one the router holds; a fail-open pass of a held client is `daemonGone` and nothing else |
| `stale` as defined, with the public site's limit | confirmed | `observe` and its comment |
| The session is `rlocal alive`, the daemon detached, chosen on `RAILWAY_SANDBOX_ID` | confirmed | `src/cli.ts` 706, `alive()`; `5eeee3f` |
| `aliveDecision`: 30 s, one linger of silence ends it, the reason recorded | confirmed | `src/alive.ts`; `5eeee3f` |
| `/state` carries `alive: { session: { running, ended? } }` | confirmed | `src/cli.ts` 839; only in a sandbox |
| Nothing in `mcp/` or `src/sandbox.ts` reads it | confirmed | searched |
| `failed` not counted beyond its request; `preparing` and `sealed` counted while they last | **overtaken** | at HEAD all three count for one linger from entry and no longer (`26f5844`) |
| An export's daemon part is counted requests and a lock state | confirmed | `/seal`, `/snapshot`, `/git` go through `answer` |
| Every route counts but three | confirmed, and it is five | `/alive`, `/keep`, `/host`, `/up/reply`, and the hold |
| The linger from the seed's record | confirmed | `seedIdleMinutes` |
| `hostWork`: two hours, CPU advanced, the long think unseen | confirmed | `hostWork` and its comment |
| `keep` on disk; a person attached not found | confirmed | `keep`, `setKeep`; no such row in the code |

`[reported]`, new in v10: the linger after a resume (30 s, record 1, created with 2) agrees with
the record. "The builder's record has no live run of an idle exit yet" was true of the committed
record; the working tree's `docs/speed/loop.md` now has one (r5).

### Findings

No blocker. No major.

**Minors, for the next edit of the text. None needs a decision.**

- r1. 4.2, "Decided, and in the working tree uncommitted": it is committed (`26f5844`). Drop
  "was not read to the end" and give the two conditions under which a label moves at once
  (section 3 above).
- r2. 4.2 says in one place that the daemon cannot tell a fail-open pass during a build from any
  other, and in another that `unheldWhilePending` counts fail-open passes while a build was
  pending. The first is right. Name the router's log joined to the build log as the source of
  that count, the transcript as what says whose request it was. Also worth one sentence: the
  daemon's memory of what was raised for which service does not outlive a restart, so `stale` is
  blind across one.
- r3. Item 1's "every response from the router carries `X-Rlocal-Pending`" is not built on the
  held local site. Say so, or have it built.
- r4. The `keep` row: as built it is bounded by 240 minutes, shown in `/state` and `/alive`, set
  by no tool and absent from `status`.
- r5. 4.6, "The build, and where it stands": the uncommitted record has a live run (sandbox
  `daea73f6`: held through a 420 s named run with no client, 4.5 idle timeouts; then reaped and
  captured 176 s after the run ended, about 146 s after the linger ran out, on a two-minute
  timeout). That is a third measurement of the reaper's part, and it is about 1.2 idle timeouts,
  not two. "About two" is so far 1.95, 2.3 from the last exec, and 1.2. Cite it when it is
  committed; W17 (f) is the place that settles it.
- r6. 4.6, "Lock states": "`preparing` and `sealed` are counted for as long as they last;
  bounding those two is to be built" is no longer true. And the text says `preparing` before
  step 8 is work until it ends, where the build counts only `sealing` and `closing` so; a ready
  procedure is covered by the request that drives it. One sentence.
- r7. "The client reads `running` on the answers it already gets ... and only then sends the
  user's request." The answer a client already has is from before the user went to lunch and
  says `true`. Either the check is a request of its own before the user's (which W15's one round
  trip has to allow for), or the session is started on the answer to the user's request, just
  after it. Both are safe; the text should pick one. Today `alive` is in `/state` and in replies
  that include the state, not in every answer.
- r8. Section 16.2, the hosted cell of "starting the session": "a hosted call that finds it ended
  while there is work in hand starts it again". By item 3 of the decision it is every call that
  finds it ended.
- r9. The same shape as the export's download, not said: a base stays `sealed` for one platform
  fork, during which the daemon gets no request. If a fork takes longer than a linger the session
  ends under the seal, and the unseal that follows is the call from outside that starts it
  again. Covered by the rule of item 3 once a client follows it; worth a line beside the export
  row.

### What stands, so that nobody takes the pass for more than it is

The pass is of the design as a design. Of the build it says only what was read: per-service
release, labels, fail open, the counts, the session, the bounded lock states and `keep` are in
the code and have unit tests that I did not run; none of 4.2's v9 and v10 changes has a live
run in the committed record; no client starts the session again; door A's person-attached row,
the `hold` tool and the idled-out message are not built. W17 and W22 are the tests that turn
these into facts, and the design says so.

**2026-12-05 verdict on v10 (`docs/design/workspace.md` at commit `ad60a01`): passes; 0 open blocker, 0 open major, 9 open minor.**

## Review of v11 (round 11)

Reviewed: `docs/design/workspace.md` at commit `8737eb7` (v11; `cb0a13f` and `8737eb7`), the diff
`ad60a01..8737eb7`, `docs/decisions.md` production-home-3, and the code by commit: this
repository at HEAD `7c0d4d8` (`src/workspace-server.ts`, `src/workspace.ts`, `src/alive.ts`,
`src/apply-client.ts`, `src/connection.ts`, `src/sandbox.ts`, `src/seed.ts`, `src/compose.ts`,
`mcp/workspace.ts`, `test/`), and `~/Code/monorepo` at `96122e539c` (`sandboxWorkspace.ts`,
`sandboxWorkspaceTransport.ts`, `sandboxWorkspaceConnector.ts`, their test file, the bench
script, `controllers/sandboxes/lifecycle.ts`). The working trees of both repositories carry other
agents' uncommitted changes; nothing here is cited from them except where it says so. Read, with
two things run: `test/connection.test.ts` (9 of 9 pass), and `applyEdit` of `7c0d4d8` called
twice with one operation in a scratch directory (major 1). No raildev, no sandbox, no `npm test`.

**Verdict: does not pass. 0 blocker, 1 major, 11 minor.** r1 to r9 are all closed. The three
built things exist and do what the text says. Section 16.0 is careful about its numbers and about
what is not proven live. The major is one sentence of 16.0 that the code contradicts, in exactly
the case the section sets out to close: an edit that was applied and whose reply was lost.

### 1. The diff

Changes of behaviour in it, all announced in the header: the production home and the rule
(16.0, 7.1, 9.1 item 8, section 10's row); the session started on a call's own answer instead of
before it (4.6, r7); `/ready { start: false }` (5.2); the tool tree by digest (16.2); the linger
of a copy (4.6's table); what the daemon keeps of replies (7.1: 400 in all by request id, where
the design said 1,024 per client). I found no change of behaviour that is not announced. One is
announced as a minor and is a departure from the letter of a decision (s5).

### 2. The round-10 minors

- r1 **closed.** 4.2 says committed in `26f5844` and gives the two conditions; `relabel` at
  `7c0d4d8` stops on a raise with no list, on a gap, and on a raise that rebuilds the service
  (`src/workspace-server.ts` 760 to 775).
- r2 **closed.** One statement now, the right one; the router's log joined to the build log is
  named as the source; `stale` blind across a restart is said (`raised` is a field, line 788).
  `observe` adds to `unheldWhilePending` only when the request was not held (line 814).
- r3 **closed** as a stated build gap (`copy_headers X-Rlocal-Generation` only, `src/compose.ts`
  397; the public site's header at 454).
- r4 **closed.** `KEEP_MAX_MINUTES = 240`; nothing under `mcp/` names `/keep`.
- r5 **closed.** The run is committed (`a4c7342`, `docs/speed/loop.md` 1000 to 1010) and the
  three readings are given as three readings, not as a bound.
- r6 **closed.** `lockSeen` in `workInHand`; `sealing` and `closing` named; the rest for one
  linger from entry.
- r7 **closed.** The text picks the second way and it is built (`sessionEnded`,
  `restartSession`, `connectionTo` in `src/connection.ts`; the relay's line in
  `src/apply-client.ts` 236). See s5 for what the decision file still says.
- r8 **closed.** "Every hosted call that finds it ended."
- r9 **closed.** The row is in 4.6's table.

### 3. The questions pressed

- **Does correctness ever rest on the held stream?** Between calls, no: I found nothing kept in
  the Backboard process that a later call reads but the socket itself, and a miss opens one
  (`heldStream`). Several replicas: each holds its own stream and its own connector in the
  sandbox; nothing is shared; safe by reading, not run, as the text says. Within a call it rests
  on the request id, and the id covers one tool call in one process. What lies outside the id is
  where the text is wrong: major 1.
- **A Backboard process dying mid-call; a whole-call retry; an edit applied and its reply
  lost.** All three are a new call with a new id. With a hash the repeat is refused. Without one
  it is applied again: major 1.
- **A command that is not `once`.** Runs again, as the text says. Not said: the first may still
  be running under a name the caller never received (s7).
- **Does a hosted call keep a returning user's sandbox alive as 4.6 requires?** No, and the
  text says no, in 16.0's last paragraph and in 16.2's row. Confirmed: Backboard's connector
  posts to the daemon's socket itself and does not run rlocal's relay, so no `session: false` is
  ever produced on that path, and `parseLine` keeps `id`, `status` and `reply` only. What the
  text does not say is s3.
- **Numbers.** Every new number carries how it is known. The hosted sums in section 8 are
  labelled as sums of medians and not as measurements. Three things are off: s1, s2, s11.
- **Built, and exists?** Yes for all three, by commit. One citation is to code that is in no
  commit (s4).
- **A stand-in described as the product?** Not in section 16. Two older places still read that
  way (s10).
- **`docs/decisions.md`.** production-home-3 is carried whole, with the two places the code
  differs from it said (the key includes the user; the default transport is still `exec`).
  production-home-2 items 2 to 4 are still held to. lifetime-and-labels item 3 is departed from
  in its wording (s5).

### 4. Claims marked `[code-11]`, `[unit-11]`, `[unit-H]`

Thirty-two statements checked, counted by sentence. 30 confirmed, 2 wrong.

| Claim | Result | Where |
|---|---|---|
| The server "keeps nothing between calls"; the hash is passed through | confirmed | `sandboxWorkspace.ts` header, `editOperations` (`withHash`) |
| A stream is looked up by environment, sandbox and user; a miss opens one | confirmed | `heldStream` |
| One reopening under the same id, then it gives up | confirmed | `heldTransport.request` (`attempt >= 1`) |
| The connector passes the id as `x-request-id`, holds nothing, exits when stdin ends | confirmed | `sandboxWorkspaceConnector.ts` |
| The daemon keeps each reply under its id and joins a second asking to the first | confirmed | `handle`, `answering`, `src/workspace-server.ts` 979 to 1005 |
| 400 replies, oldest first; 404, 423, 503 not kept | confirmed | `KEPT_REPLIES`, `NOT_KEPT`, `prune` (the constant also has `ms: 3600000`, which nothing reads) |
| Six tools on `http` behind `sandboxWorkspace`; the flag is the agent dashboard's | confirmed | `mcp/tools/index.ts` 574 to 586; `requireSandboxWorkspace` |
| One query resolves the sandbox; nothing read from a checkout | confirmed | `resolveSandbox` |
| One request per call but for `settleEdit`'s read; 110 s; 90 s | confirmed | `CALL_BUDGET_MS`, `MAX_RUN_WAIT_SEC` |
| An ephemeral exec with stdin held; closes after 5 minutes idle | confirmed | `HeldStream`, `HELD_IDLE_MS` |
| Each call resets the idle timer, not waited for | confirmed | `openWorkspace`; `extendSandboxLifetimeSoon` (`lifecycle.ts` 152) |
| `DEFAULT_TRANSPORT` is `"exec"`; the argument's words | confirmed | `sandboxWorkspace.ts` |
| The id is `randomUUID()` per request inside the call | confirmed | `openWorkspace`, `ask` |
| The two timeout results, in those words | confirmed | `fileTimeout`; the `catch` in `registerSandboxRun` |
| **"For an edit the hash decides ... nothing is written twice"** | **wrong** | major 1 |
| The bench: three operations, quantiles, a row in the VM | confirmed | `bench-workspace-tools.ts` header, `quantile` (see s1) |
| The six `[unit-H]` test titles quoted in 16.0 | confirmed, all six | `sandboxWorkspace.test.ts` 285, 759, 787, 808, 827, 845 |
| The relay adds `session: false` beside the reply, in a sandbox, by the recorded pid | confirmed | `relay` (`counted`), `aliveRunning` |
| The connection starts the session once, not again for 30 s, again after a failure, without holding the reply | confirmed, and its tests pass | `restartSession`; `test/connection.test.ts` 179, 237 |
| `/ready { start: false }`: steps 1 to 8, no service, `open`, `skipped` | confirmed | `ready`, `src/workspace-server.ts` 627 to 633; test at `test/workspace.test.ts` 2114 |
| Every copy's bring-up asks so | confirmed | `makeReady`, `src/sandbox.ts` 478 |
| The tool tree by digest, three cases | confirmed | `stageSync`, `src/sandbox.ts` 606 to 646; `test/sandbox.test.ts` 144 |
| A copy's seed record made its own; the idle timeout only when given | confirmed | `seedRecordScript`; `src/sandbox.ts` 961; `test/seed.test.ts` 328 |
| `relabel`'s two conditions; `unheldWhilePending`; `raised` in memory; `copy_headers` | confirmed | section 2 above |
| `lockSeen`; `KEEP_MAX_MINUTES`; no tool names `/keep` | confirmed | `workInHand`, `setKeep` |
| Section 11's table of tests named for an invariant | confirmed for the unit tests | by number in the test titles at `d78c1e2` and `7c0d4d8`; "34 so named" is HEAD's count |
| **"The story harness has a leg that reads the connection's count of starts (`test/harness/workspace.ts`) `[code-11]`"**, and W17 in section 11's third row | **wrong as cited** | in no commit: s4 |

### Findings

No blocker.

**Major 1. 16.0, "What the id does not cover": the hash does not decide for an edit that
carries none, and the hosted tools let an edit carry none.** The text: "A call whose Backboard
process dies under it, or whose caller retries the whole call, is a new call with a new id ...
For an edit the hash decides: an edit that was applied changed the file's hash, so the repeat,
carrying the hash the caller read, is refused as stale and nothing is written twice." Reason 1
says the same: "an edit is right or refused whichever process serves it".

- (a) **The code.** `hash` is optional on `sandbox-edit` (`editSchema`, and the tool's own
  `hash: z.string().optional()`, monorepo `96122e539c`), and `editOperations` sends none when
  none was passed. The daemon checks staleness for a `replace` and a `rename` only when a hash
  came with it: `if (operation.hash !== undefined) { const stale = seen(); ... }`
  (`src/workspace.ts` 161 and 180 at `d78c1e2`, unchanged at `7c0d4d8`). That is 7.2's rule ("for
  a file the caller never read, an exact-string replace must match exactly once") and it is
  applied to every edit with no hash, read or not.
- (b) **Run.** `applyEdit` of `7c0d4d8`, called twice with the one operation
  `{ op: "replace", path: "f.ts", old: "import a", new: "import a\nimport b" }` on a file
  holding `import a`: both calls answered `ok: true`, and the file is
  `import a\nimport b\nimport b`. Any replacement whose new text contains its old text (a line
  added beside an anchor, which is how agents add a line) and any `replaceAll` of that shape is
  applied twice by a repeat. A repeat of the other shapes is refused (`no-match`, `missing`, or
  `stale` for a write and a delete, which always check).
- (c) **The prototype does not have this hole and the production home does.** In the stand-in the
  server attaches the hash itself to every operation on a file it has read or edited (`Seen`,
  `hashed` in `mcp/workspace.ts` 117 to 127 and 233 to 248). 16.2's row carries that over as "the
  hashes of files read are sent by the caller, as the hosted tools do". In the hosted tools the
  caller is the model, and passing the hash is its choice. So W8 ("a stale edit is refused, never
  merged") and 6.4's "the tools never overwrite a native write unknowingly" hold in the
  production home only for the edits whose caller chose to send a hash; 16.1's "W8 ... hold for
  any caller" is true of the daemon and not of what reaches it.
- (d) **The path that gives up says the opposite of what is known.** When the stream ends under
  a request and the one reopening fails too, the caller is told "Sandbox ... could not be
  reached ... Nothing was read or changed by this call unless a result above says so"
  (`openWorkspace`, the `catch` around `transport.request`). The first asking was written to an
  open stream; the daemon may have carried it out. 16.0 gives the words for a timeout ("whether
  the request was carried out is not known") and none for this case. A model told "nothing was
  changed" sends the edit again, which is (b), or runs the command again.

Why major: the section's claim is that correctness never rests on the stream and that the cases
outside the id are covered by the hash and by `once`. For an edit with no hash they are covered
by nothing, the result is the user's file changed twice with two `ok` answers, and the sentence
that says otherwise is marked as read in the code. It is also the first place where the
production home is weaker than the stand-in on an invariant, which production-home-2 item 2
forbids in the other direction and nobody has decided in this one.

What closes it, and the first needs the coordinator: **either** an edit of a file that exists
carries its hash or is refused, on the hosted tools at least (then 7.2's sentence about a file
the caller never read goes, or is kept for the stand-in only, and the cost is one read before a
first edit, which the tools already ask for in their descriptions); **or** the rule stays and
16.0 says plainly that a repeated call can apply a hash-less replace twice, 6.4 and 16.1 lose
"never" and "any caller" for the production home, and W8 gains the leg. In both cases: the words
of the give-up path become "not known: read before you edit again", in 16.0 and in the tool; and
15 item 9a gains the run (kill the Backboard process after the daemon has applied an edit and
before the reply; repeat the call; the file is changed once).

**Minors. s5 needs one line from the coordinator; the rest are text.**

- s1. 16.0's table, "median / p95, N=20". The script's `quantile` takes
  `sorted[min(n-1, floor(q*n))]`: at N=20 its "p95" is index 19, the slowest sample. So
  "15,582 ms" is one call, and "removes the tail" (the decision's reason, repeated in 16.0) rests
  on one sample per cell. By the same column the held edit's slowest was 3,421 ms on a median of
  2,188: for an edit the tail is not removed. Say "slowest of 20" and qualify the reason.
- s2. Three sums that do not hold together. (i) Section 8: "Three such shares are more than half
  of the 3.2 s turn". The 3.2 s turn is two hosted calls (2,188 + 1,019), so two shares, 1,080
  ms, a third of it. (ii) 16.0 gives a held read as 540 + 330 of 945 ms and an edit as "about 1.5
  s inside the daemon"; 540 + 330 + 1,500 is 2,370, more than the held edit's 2,188. The 1.5 s is
  the bench's row in the VM and the 2,188 its hosted row; say they are two rows that do not add,
  or give the residual (about 1.3 s). (iii) 16.0's "3.2 s ... against 2R = 0.6 s" sets a whole
  call against transport only; section 8 has the like for like (about 2.1 s) and 16.0 should
  quote that.
- s3. The hosted home's lifetime, as far as it is said, is said too kindly. "Keeps a sandbox for
  one idle timeout after the last call": the timer is reset when the call starts
  (`openWorkspace`), a call may last 110 s, and the shortest idle timeout is a minute, so after
  an idle exit a sandbox can be reaped under a hosted call that is still waiting, and under the
  command a `sandbox-run` left running by name. 16.5's row ("'a client that attaches' becomes
  'the next hosted call'") reads as how it is, and it is how it would be. And nothing lists the
  work: 9.1 item 8 names the tools without the session, W17 has no hosted leg, 15 item 9a has no
  such run. Add all three; the row of 16.2 already has the mechanism.
- s4. 4.6, "How it is known", and section 11's third row cite a W17 (h) leg in
  `test/harness/workspace.ts` as `[code-11]`. That file has no mention of W17 or of
  `sessionStarts` at `d78c1e2`, `8737eb7` or `7c0d4d8`; the leg is in the working tree only, in
  another agent's uncommitted change. Mark it uncommitted, as `[code-10]` did, and cite the
  commit when there is one.
- s5. `docs/decisions.md`, lifetime-and-labels item 3, says every call "starts it first". v11
  starts it on the call's answer, "the choice ... made here". Round 10 said either is safe and I
  still think so (the difference is one exec's opening, and the old wording could not be built
  without a second round trip). But the design does not amend a decision; the file needs a line.
- s6. Reason 3 has a limit the text leaves out. The reply is kept after the request has been
  carried out, and the record of a request still being answered is in the daemon's memory
  (`answering`). A daemon that goes between the two (it is replaced when rlocal's source changes;
  4.6 restarts one that does not answer) carries a resent id out again. Narrow, and the hash and
  `once` cover the same cases they cover in major 1; one sentence.
- s7. "Any other command asked for again runs again, as it does in any tool an agent calls
  twice." Not the same as any tool: the name of a run is made in Backboard
  (`run-<8 hex>` in `registerSandboxRun`) and reaches the caller only in the result. If the call
  dies, the first run goes on under a name nobody was told, and the repeat runs beside it. Say
  so, and say how it is found (the daemon reports runs in hand; no hosted tool reads that), or
  let a caller name a command that is not `once`.
- s8. Directive 7. 9.1 is headed "Backboard (generic; no knowledge of rlocal)" and its item 8 is
  Backboard knowing the daemon's routes; section 14 lists what `docs/ARCHITECTURE.md` gains and
  has nothing for the hosted tools, the rule or that crossing, and `docs/ARCHITECTURE.md` at
  `7c0d4d8` says nothing of them. Section 14 gains the line and the heading its exception. With
  it: the rule has "the test of the rule, as a sentence" and no invariant. 16.1 says "no
  invariant of section 11 names them yet"; directive 6a wants one with a test (kill any process,
  close any stream, between calls and under one; no answer changes and nothing is done twice).
- s9. `/ready { start: false }` makes a duty that section 16 does not list. Every copy's
  services are now started by the client's own `rlocal up` with the copy's addresses (5.2). 16.2
  and 16.3 name the client's duties one by one and this is not among them, and the fork's row
  says only "Backboard's fork controller in process". In a home with no client, who starts a
  fork's services, and with whose addresses, is not said.
- s10. Two older places still read as the product. 9.4 ("MCP server (`mcp/`) ... runs in either
  home") has no "stand-in", where 9.2 has; and every story of section 8 and 6.2 names
  `railway_*` tools where the production home's are `sandbox-*`, taking an environment and a
  sandbox on every call, with no `fork` and no `home`. "Names the user sees" in 16.2 is the row
  for it. Also in section 11: W9 is listed under "no unit test named for it", and its subject has
  one here (`test/workspace.test.ts` 952, "once: a command already started is never started
  again"); true to the letter, and it undersells what exists.
- s11. The table of 16.0 has no record but a sentence in `docs/decisions.md`, and the text says
  so. Directive 5a asks for a row on the scoreboard. The script writes every sample to a file
  (`WORKSPACE_BENCH_JSON`); the next run of it belongs in `docs/speed/` with its commit, and the
  design then cites that and not the decision.

### What stands, so that nobody takes this for more or less than it is

The decision itself I do not dispute: by reading, no call depends on which process or stream
carried the one before it, and the text is exact about what was measured (N=20, three
operations, raildev, medians), what is unit-tested against a stand-in socket, and what has
never been run (search, a long command, the refusals, a real drop, the idle close, replicas).
The default transport at `96122e539c` is still an exec per call, as the text says. The hosted
tools start no session, as the text says; until they do, a sandbox worked on only through them
lives by its idle timer. None of the six live runs of 15 item 9a has been made. The pass that is
withheld is withheld for one thing: an edit can be applied twice in the production home, and
16.0 says it cannot.

**2026-12-05 verdict on v11 (`docs/design/workspace.md` at commit `8737eb7`): does not pass; 0 open blocker, 1 open major, 11 open minor.**

## Review of v12 (round 12)

Reviewed: `docs/design/workspace.md` at commit `5b73e65` (v12, as amended before review), the
diff `8737eb7..5b73e65`, `docs/decisions.md` edit-hash-required (`d9dd595`) and
fork-open-for-host (`02097c6`), and by commit: door A's evidence under `test/door-a/runs/gate/`
at `33ff39b` (every gate file, `gate-2.addendum.json`, `gate-5.fork-rerun.txt`, the door logs'
JSON) and `test/door-a/gate.ts` there; this repository's `src/workspace.ts`,
`src/workspace-server.ts`, `mcp/workspace.ts`, `mcp/open.ts`, `mcp/inside.ts`,
`test/door-a/keeper.mjs` at `5b73e65` and at HEAD `cb457d6`; the monorepo's branch at
`96122e539c` and the hosted-tools owner's worktree (tip `04c57fe1c2`, on no branch:
`c3553e93c6`, `f33b97b5bb`, `04c57fe1c2`). Commits made after `5b73e65` (`ae2957e`, `cb457d6`)
are named where they bear on a finding and are not part of what v12 is judged on. Read, with one
thing run: the prototype's `fileTool` of `cb457d6` called twice with one edit against
`applyEdit` in a scratch directory (major 2). No raildev, no sandbox, no `npm test`.

**Verdict: does not pass. 0 blocker, 2 major, 9 minor.** The major of round 11 is closed as
written, and s1 to s11 are closed. Both new majors are places where a guarantee is worded wider
than the mechanism under it: "no turn ever runs in a fork unasked", and "the hash makes a
repeated edit harmless, for every caller in every home". The second one corrects a sentence of
mine in round 11 that was wrong, and that the decision and v12 took from me.

### 1. The round-11 findings

- **Major 1 (16.0, the hash does not decide for an edit that carries none): closed as design.**
  Decided (edit-hash-required); 7.2 states the rule and withdraws the old sentence; 16.0's
  reason 1 and "what the id does not cover" are conditioned and say in bold what is true today;
  6.4 and 16.1 lose "never" and "any caller" until it is built; the give-up words are decided;
  W8 has the legs; 15 item 9a has the run. What it leaves open in the stand-in is major 2.
- s1 **closed** ("slowest of 20"; the reason qualified). s2 **closed** (all three sums). s3
  **closed** (16.0 says it as it is; 9.1 item 8, W17 (h-hosted) and 9a list it; the worktree
  commit `f33b97b5bb` exists, with `startSessionIfEnded`, `SESSION_RESTART_MS` of 30 s and the
  five test titles quoted). s4 **closed**. s5 **closed** (the decision is amended in `d9dd595`,
  and the text is right that the amendment's reason is true of a hosted call only). s6, s7
  **closed** as stated limits, by the decision's own last sentence. s8 **closed** as text
  (heading, section 14, W25; `docs/ARCHITECTURE.md` itself is still to gain it, as 9.1 now
  says). s9 **closed**. s10 **closed**. s11 **closed** as a stated lack; there is still no
  record.

### 2. The hash rule: decided, and what is built where

| Where | State | Evidence |
|---|---|---|
| The daemon (`src/workspace.ts`) | **not built** | `git log -- src/workspace.ts` has no commit for it (the newest, `2c47e4c`, is about counting an edit); `applyEdit` at `cb457d6` still checks a replace and a rename only `if (operation.hash !== undefined)`; the file has no uncommitted change |
| The hosted tools | built **in a worktree, on no branch, not on raildev**: `04c57fe1c2` | `editOperations` throws before asking the sandbox when a replace, rename or delete has no hash; `NOT_KNOWN` and `WorkspaceGaveUp` replace "nothing was read or changed"; tests "refuses a replace, a delete and a rename with no hash, before asking the sandbox", "an edit sent twice with the hash it was made against applies once: the second is stale", "an edit says it is not known whether it was carried out, never that nothing changed". The monorepo's branch is still `96122e539c` |
| The prototype's MCP server | built **differently from the design**: `7d0a000` | major 2 |

Is the text honest about decided against built? For the daemon and the hosted tools, yes, in
every place I found: the header, 6.4, 7.2, 16.0 reason 1, 16.0's "an edit", 16.1, W8 ("not
built: these legs fail today"). Two places still say it flat: section 10's row "the later `edit`
carries a stale hash and is refused", and W20's last leg (t3). For the prototype it is not:
major 2.

### 3. Door A's numbers against the committed evidence

Every figure of 6.7 items 1 to 8 is in a file at `33ff39b` as quoted: 90 s; 36.7 s
(02:06:25.413Z to 02:07:02.091Z, one reading, labelled as an interval between two records);
210 s and 326 s; 114 s with 53 s for the host's stage; the three rows of the fork's runs and
their times; `curl` exit 7 after 32 ms; 122 s and 7 of 7. Item 9's figures (36.9 s and its six
stages; attempts 3, 7, 9, 27, 54, 68 and 153 s apart; 02:32:58Z to 02:35:16Z) are in the copy
that was uncommitted when v12 was written, as v12 says; the committed copy at `33ff39b` is the
FAIL of 2 of 4, as v12 says. That reading is committed since (`ae2957e`, with the early one kept
as `gate-6a2.too-early.json`). No number of 6.7 lacks a record. What is read as more than it
shows, and what committed evidence the text does not use, are t4 to t6.

### Findings

No blocker.

**Major 1. 6.6 step 2, W24, section 10's new row: the rule as decided does not deliver "no turn
ever runs in a fork unasked".** The text says the unproven part plainly (the settle rests on one
setting read in one version's bundle, "not yet proven by a run", a "stated hazard" until built).
That part is honest and is not the finding. The finding is that, proven or not, the mechanism is
narrower than the sentence in four ways, and one of them contradicts the evidence the text
cites.

- (a) **It binds the remedy to an opener that, in the product's own tool, does not start the
  server.** The rule is "opening a fork for the host ... before the host's server starts there".
  In the gates the server was started by the test harness's door (`test/door-a/door.ts`).
  `railway_open` as built does not start it: "NOT done here ... starting the host's server (T3's
  own launcher does that when the person adds the environment; it is the app's script, not ours
  to copy)" (`mcp/open.ts` 13 to 15, at `5b73e65`). 6.1 item 4 keeps that route as the fallback
  (the "add SSH environment" dialog). A server started by T3's launcher passes through nothing
  of ours at start. So the guarantee holds only where our process is the one that starts the
  server, and 6.1 step 2 (which says `railway_open` starts it) and the tool disagree on whether
  that is the case. The commit after v12 says so itself in the tool's result: the carried turn
  "is NOT settled by this tool" (`cb457d6`, `describeCarried`).
- (b) **The setting has a per-project override, and the text leaves it out.** The file the text
  cites: "when the server setting `continueThreadsAfterServerUpdate` is true (its default;
  settings.json in the state directory, **also a per-project override**)"
  (`gate-5.fork-rerun.txt`, item 4). 6.6 gives "two writes on the fork", one key in
  `userdata/settings.json`. Whether a project's override set true defeats that write is not
  known and not asked.
- (c) **Through door A the hazard is the ordinary case, and the text words it as the
  exception.** The fork in the evidence was made by the turn that was in flight: "forked ... by
  gate 3's turn at 02:10:52Z while that turn ... was in flight" (the same file, its head). A
  fork asked for from inside is always taken mid-turn, by the turn that asks. So "a fork taken
  while a turn is in flight" is every fork of S2 and S9 through door A, and what each carries is
  the instruction that made it, which may itself say fork, ship or keep. In the one run the
  continued turn produced model output, a `railway-dev` tool call and a shell command in the
  fork. 5.1, 6.7 item 4, section 10's row and "a fork's result says when the base had a turn in
  flight" should say always, from inside.
- (d) **W24 states it of every host and every copy; the mechanism is T3 0.1.13's and a fork's.**
  `railway_open --terminal` and any other host have no settle and none is asked of them. A
  sandbox started from the automatic template "saved after the first open" (6.1), and a resume
  from a save, carry the same `~/.t3`; by the mark a resume is "own" and is not settled, so a
  save taken mid-turn continues that turn on reopening after a resume. Whether that is "asked"
  is not said.
- (e) **A third carried thing acts in the fork and is not in the rule.** The fork's copy of the
  agent's tool registration names the base as home (`gate-5.json`, check 3:
  `RAILWAY_MCP_INSIDE=<the base's id>`), and `mcp/inside.ts` 41 takes that before the VM's own
  id. 6.1 lists configuring the agent's tools as step 5, after the server starts in step 2. Any
  turn in a fork before that is rewritten, asked or not, runs tools that believe they are in the
  base.

Why major: W24 now carries an invariant in the design's name, section 10 answers the case with
"so nothing runs", and what runs unasked is an agent with a shell, on the fork's data, holding
the instruction that made the fork. What closes it needs the coordinator: (1) **where the settle
lives**: in the one place every copy passes before anything can start a host's server (the ready
procedure of 5.2, which W6 already describes as "a copied disk ... runs nothing until"; the cost
is that the core then knows of a host's files, against W19's spirit), or in `railway_open`'s
prepare with the tool's result saying that a server started any other way is not covered; (2)
**the scope of the invariant**: per host, with the rule that a host for which no settle is known
is not opened on a copy, and a sentence for template and resume; (3) the override of (b)
established; the registration of (e) added as the third reset; (c) reworded. And the proof the
decision already asks for: a fork taken mid-turn, opened, nothing run.

**Major 2. 7.2, 6.4, W8, and the decision's "the prototype's server already attaches it": in the
stand-in the hash is the server's and not the caller's, so a repeated edit is applied twice with
a hash on both, and `7d0a000` made the stand-in do the opposite of W8's new leg.**

- (a) **Run.** `fileTool("railway_edit", { path: "f.ts", old: "import a", new: "import a\nimport
  b" })` of `cb457d6`, called twice on one `Seen`, against `applyEdit` and `readFiles` of the
  same commit on a file holding `import a`. The requests sent: `/read`; `/edit` with hash
  `06b24095782b0c47`; `/edit` with hash `1973c77b0f22d3d1`. Both answered ok. The file:
  `import a\nimport b\nimport b`. The server notes the hash each edit returns (`noteEdit`) and
  attaches its own newest to the next (`hashed`), so the second sending carries the hash of the
  file as the first left it and is never stale. What the model saw plays no part.
- (b) **I said otherwise in round 11** ("the prototype does not have this hole", major 1 (c)).
  That is true only of a reply lost between the daemon and the server; for the same call sent
  twice by the model it was wrong then and is wrong now. The decision's reason ("the prototype's
  server already attaches it"; "the stand-in must not be stronger than the production home") and
  v12's 6.4 ("until the daemon enforces it, it holds through the prototype's server") and 7.2
  rest on it and are marked `[reviewer]`. The rule as 7.2 words it, "the hash of the file as the
  caller last read it", is met in the hosted tools (the caller sends it) and is not what the
  stand-in does: there the daemon's check, once built, will pass every repeat.
- (c) **`7d0a000`, committed four minutes before the amended v12, is not in the text and
  contradicts it.** For a replace, rename or delete of a file the thread has not read, the
  server now reads the file inside the call and attaches the hash of that moment
  (`attachHashes`). 7.2 says of the prototype "for a file it has not, it too sends none" (false
  at `5b73e65`); says "decided ... not built at any commit this document cites" (so by citing
  none newer); gives the cost as "one read before a first edit, which the tools' descriptions
  already ask for" (the stand-in asks for none and reads for the model); and W8's leg wants "the
  same through ... the prototype's server on a file it never read": refused with "read the file
  first", and the repeat changed once. Against `7d0a000` both halves of that leg fail by
  construction, daemon built or not. It is also a second request in one call, which W15 ("every
  workspace tool call is one round trip") does not allow for.
- (d) **So the two homes now differ on the same call in both directions.** A model that edits a
  file it has not read: applied by the stand-in with a note, refused by the hosted tools
  (`04c57fe1c2`). A model that sends one edit twice: applied twice by the stand-in, refused by
  the hosted tools. The nine stories are run and filmed on the stand-in.

Why major: production-home-2 item 2 holds every invariant of section 11 for the stand-ins, and
W8's own new leg names the stand-in; the decision that closed round 11's major says "every
caller in every home"; and what is built for one home cannot pass the test the design wrote for
it. What closes it, and it is the coordinator's: **either** the stand-in's edit tools take the
hash from the model as the hosted ones do (`Seen` then goes, or only checks; the in-call read
goes; the two homes behave alike and W8's leg can pass), **or** the stand-in is excepted in so
many words (a hash attached by the server protects against another writer and not against a
repeat; W8's repeat leg is the hosted tools' and the daemon's; 6.4 and 7.2 say which "caller"
they mean; W15 gains the in-call read) and the decision's reason is corrected. Either way 7.2's
"what the code does today" is brought to `7d0a000` and `04c57fe1c2`.

**Minors.**

- t1. What a copy carries besides `~/.t3`, as far as I could read it, and what acts by itself.
  The daemon's explicit hold (`keep.json`, an absolute end time, up to 240 minutes) and the
  host's registered pid (`host.json`) are in the state directory on the disk, and `ready`
  removes neither (`src/workspace-server.ts` at `cb457d6`: it removes git locks and, with fresh
  data, `runs`): a fork inherits its base's hold and stays up without work until it ends, twelve
  forks alike; and a carried pid names whatever process has that number on the fork. The counted
  session's pid file is carried too (`aliveRunning` answers for any process with that number).
  Carried and inert, or already designed: `once` claims (inherited by 4.5), named runs with no
  process (answered "unknown", not run again), kept replies, the hand-over note. Carried and
  worth a sentence: the host's pairings (the fork's server listed two clients paired through the
  base's door, `gate-5c.json`, check 4) and the provider's sign-in. 5.2 should list what a
  copy's ready procedure resets, with the hold and the two pids on it.
- t2. 6.6 keys "carried or own" on the sandbox's **name**. Names are unique among live sandboxes
  only (9.1 item 2), so a new sandbox that takes a destroyed one's name reads a carried identity
  as its own. The code written since uses the id in one place (`HOST_OPENED_FOR` in
  `mcp/open.ts`, `cb457d6`) and the name in another (`hostScript`, `ae2957e`); by id a resume is
  "carried" and by name it is "own". Pick one and say what a resume is. With it: 16.7 still says
  how carried runs are settled "is `[unknown]`" beside 6.6's "how, as now understood"; and
  whether the setting is put back is left open in 6.6 and is built since (`ae2957e`).
- t3. Section 10, "the later `edit` carries a stale hash and is refused", and W20's "a stale
  `edit` is refused": the two places left that state the hash flat. Same qualification as 6.4.
- t4. 6.7 item 8 reads gate 6a as "a turn does not need the user's machine" and "the daemon saw
  it with no client attached". The gate shows that the turn does not need **the door's
  process**. Throughout it, the harness on the same machine was running execs into the sandbox
  ("watched through the client's exec, which needs no door", `test/door-a/gate.ts` 385 to 395:
  `threadSettle`, then `daemonState` by exec every 5 s), each of which is a call from outside
  and resets the idle timer; and no check reads the daemon's count of attached clients. The
  text's own caveat (not W17 (b), nothing about the reaper) is right and should carry these two.
- t5. 6.7 item 9: "the wait is T3's own backoff, and it grows with how long the door was shut"
  is one sequence of eight attempts in one run; say so. Cite `ae2957e` now that the reading is
  committed.
- t6. Committed evidence the text does not use, and which contradicts 6.1. `gate-1.json` and
  `door-base.first-open.json` (`33ff39b`): the first open took 99 s by the door's clock (prepare
  41.5 s, host 36.7 s with a cold install), and after one click the app was connected 31 s
  later. 6.1 still gives 43 s for a first open and 9 to 14 s after, from the spike; the door's
  own reopen with the server already running was 36.9 s and a warm open on a fork 114 s. 6.1
  item 4 still says "that the link completes is `[unverified]`" and 15 item 11 still lists the
  pairing link as not run; gate 1 ran it. 6.6 step 3 still says "on a fork unmeasured" two pages
  above 6.7's 114 s.
- t7. Gate 3, left out of 6.7 item 2: the agent's reply says one of the 17 wiring checks failed;
  and `railway_status` about the fork, asked from inside the base, began "Your workspace is
  sandbox launchpad-69e6-try-1 ... not with your own file tools" (`gate-3.json`, notes), a
  second and contradictory home line in the same turn as the one the text quotes as passing.
  Changed since (`cb457d6`); the measurement should say what was seen.
- t8. s7, partly answered by the build and not yet by the text: in the worktree a run whose call
  gives up now names the run to ask about (`04c57fe1c2`). The case of the Backboard process
  dying is as 16.0 states it.
- t9. Small. `[code-12]` is defined as the monorepo's `f33b97b5bb` and is used for
  `test/door-a/keeper.mjs` in 6.7 item 7. W24's row in section 11 has five cells in a table of
  four, so its older legs fall off the end. `[measured-D]` says "gates 2 to 6a2" and the
  evidence directory also holds gates `login` and 1.

### What stands

Door A is no longer a design on paper: a real turn in the sandbox with the agent's own tools
and the daemon seeing the write, a fork made from inside through the relay, the fork's carried
state and what the host does with it, and a turn outliving the door's process were each run
once, and their figures are in committed files. The finding that a carried turn runs again was
found by that work and written down at once, with a decision. The hash rule is decided, built
for the hosted home in a worktree, and not built in the daemon, which is the part that makes it
true of every caller. Neither major is a reason to stop building either thing; each is a
sentence that promises more than what is being built can keep.

**2026-12-05 verdict on v12 (`docs/design/workspace.md` at commit `5b73e65`): does not pass; 0 open blocker, 2 open major, 9 open minor.**

## Review of v13 (round 13)

Reviewed: `docs/design/workspace.md` v13 at commit `f6979a7` (`e6cd52a`, amended by `f6979a7`;
read as `git diff 5b73e65 f6979a7`), with `docs/ARCHITECTURE.md` at `e283736` and
`docs/decisions.md` at `ff92715` (edit-hash-from-the-caller, copy-settle). Code is cited by
commit: this repository at `978607b` (HEAD when this was written; it is one commit after the
design and commits door A's evidence), the hosted tools at the worktree tip `04c57fe1c2` (on no
branch, unchanged since round 12). **Where something exists only in a working tree it is said
so**: at the time of writing `src/workspace.ts`, `src/workspace-server.ts`, `src/cli.ts`,
`mcp/workspace.ts`, `mcp/server.ts` and `test/workspace.test.ts` are modified and `src/hosts.ts`
is untracked. I ran one thing: `node --experimental-strip-types --test
--test-name-pattern="copy-settle|hash" test/workspace.test.ts` on that working tree (3 of 3
pass). Nothing live.

**Verdict: does not pass. 0 blocker, 1 major, 8 minor.** Round 12's second major (whose hash)
is closed: the design now says what is true, and the uncommitted builds in both homes agree with
each other almost word for word. Round 12's first major is answered in the part it named
(`railway_open` does not start the server; the override; inside is always mid-turn; the scope;
the registration) and reopened by the remedy: the ready procedure is a gate on the daemon's own
routes, driven by a client, and the host's launcher passes through neither.

### 1. The round-12 findings

| Round 12 | v13 | Closed? |
|---|---|---|
| Major 1 (the fork-open rule does not deliver W24) | copy-settle: the settle in every copy's ready; W24 per host; inside is the ordinary case; home at run time | The five parts as named: yes. The remedy: no, Major 1 below |
| Major 2 (the stand-in's hash is the server's) | edit-hash-from-the-caller; `7d0a000` withdrawn; 6.4, 7.2, 16.0, W8, W15, W20, section 10 corrected; a per-home table | Yes. u1 and u7 are what is left |
| t1 (what a copy carries) | 5.2's table | Yes, with two rows wrong or missing: u2 |
| t2 (mark by id; 16.7; the restore) | 5.2 "carried or own"; 16.7 | Yes as written; what is being built does it another way: u3 |
| t3 (section 10 row, W20) | both rewritten | Yes |
| t4 (gate 6a over-read) | 6.7 item 8 | Yes |
| t5 (one sequence; cite `ae2957e`) | 6.7 item 9 | Yes |
| t6 (gates login and 1; 99 s; the link) | 6.1, 6.4, 6.6 step 3, 6.7 item 10, 15 item 11 | Yes |
| t7 (gate 3's failed check; second home line) | 6.7 item 2 | Yes |
| t8 (the run named on give-up) | 16.0; the words are at `04c57fe1c2`, `sandboxWorkspace.ts:1282` | Yes |
| t9 (marks; W24's cells) | `[code-13]`, `[measured-D]`; W24 has four cells | Yes |

### 2. Decided against built, as the commits and trees stand

| Thing | The design says | At a commit | In a working tree only |
|---|---|---|---|
| Daemon refuses an edit of an existing file with no hash | not built at any commit; an uncommitted change begins it | `978607b:src/workspace.ts`: replace and rename still check only when a hash came | `seen()` now runs for replace and rename; a missing hash is `stale` with `hashRequired: true` and `currentHash`. Its unit test passes |
| Stand-in takes the hash from the caller | decided; not changed at `cb457d6` | `978607b:mcp/workspace.ts`: still `Seen`, `hashed`, `attachHashes` | `attachHashes` gone; `hash` is an argument of edit, write, run's edits and a sweep's candidate edits (`EDIT_ITEM`, required); `settleEdit` resends with the caller's hash, not the one it just read |
| Hosted tools | built in a worktree | `04c57fe1c2`, no branch | none |
| The settle in ready | decided, not built | `978607b:src/workspace-server.ts`: `ready` clears git locks and, on fresh data, `runs` | A settle after the guard step: `keep.json`, `host.json`, the pid of each run with no status; then `settle` from `src/cli.ts` (the alive pid file when its pid is dead; `settleHosts`). `src/hosts.ts`, untracked, holds T3. `/host` starts a restore timer. Unit test passes |
| Home read at run time | decided, not built | `978607b:mcp/inside.ts:41`: `RAILWAY_MCP_INSIDE` still first | none (`mcp/inside.ts`, `mcp/open.ts` unmodified) |
| Door A's mid-turn evidence | "none committed when the writer read them" | committed since, at `978607b`, with two files the design has not seen (`fork-alive.readings.txt`, `idle-pair.trace.txt`) | none |

The design's own account of each row is accurate at `f6979a7`. The two homes' uncommitted
contracts match: the refusal sentence ("The edit of <path> needs hash ... Nothing was changed"),
`HASH_RULE`, and the stale sentence are the same text in `mcp/workspace.ts` (working tree) and
`sandboxWorkspace.ts` at `04c57fe1c2` (lines 215, 396, 598, 1064).

### 3. The questions pressed

**Does a repeat still apply twice anywhere, or do the homes differ, once the three rows are
built?** Read against the working tree and `04c57fe1c2`; I found no path where the same call
sent twice changes a file twice.

| Path | A second sending of the same call | Note |
|---|---|---|
| replace, rename, delete | stale (replace), `missing` (the others) | the hash is the caller's in both homes |
| write over an existing file | stale | a create sent twice: the second is refused, `hashRequired` |
| run with edits | the edit is stale, "The command was NOT run" | so a repeat of run-with-edits runs nothing |
| the refusal path's second read (`settleEdit`) | resent with the caller's hash (working tree); at `978607b` with the hash just read | stale is checked before the match, so a repeat is refused either way |
| a relayed call (`mcp/inside.ts`) | the hash rides in the arguments through the relay | at `978607b` the relayed call lands on another process's `Seen`; with the hash an argument that no longer matters |
| a sweep's per-fork edits | "a fork that has run a candidate is not reused" (`978607b:mcp/server.ts:206`), so a repeat makes new forks, each edited once | the repeat doubles forks, not lines; the design does not say whose hash a candidate's edit carries: u7 |
| door A's native Edit | passes through none of this | honest in 6.4 ("the reverse is the host's own behaviour"); W8 is claimed of the daemon only. Its one repeat is the unasked continuation, which is Major 1 |

What is left is not the same call: it is the third call, u1.

**Is T3 knowledge confined?** In the working tree, yes by name: `grep` for `.t3`,
`environment-id`, `T3CODE` over `src/` finds `src/hosts.ts` alone, and `WorkspaceCore` knows
only `settle` and `hostRegistered`. Outside the daemon, `mcp/open.ts` at `978607b` (lines 36 to
77) still removes the same file by a mark of its own: u3. Timing that only T3 explains sits in
`src/cli.ts`: u8.

### Findings

#### Major 1. The ready procedure does not stand between a copy and a host's server; a copy that never finishes ready, or was never rlocal's, is not settled, and what the settle changed is not put back when the host starts itself

Sections: 5.2 ("Every copy passes it ... and nothing of the copy is served before it"), 6.6 step
2 ("so when a host's server starts there, by `railway_open`, by a door or by the host's own
launcher, it finds an identity to mint and no turn to continue"), section 10's rows (a copy made
mid-turn; "A ready step cannot be completed: `failed`: ... running nothing"), W6, W24, 15 item
14b. v13 moved the settle because "nothing that must happen before a host's server starts can
rest on a step that no tool of ours performs" (6.1). The same sentence applies to where it was
moved.

(a) **Ready is a request a client sends; it gates the daemon's routes and nothing else.** The
only sender of `/ready` is `makeReady` in the rlocal client (`978607b:src/sandbox.ts:498`); the
hosted tools at `04c57fe1c2` send none. A daemon that finds another sandbox's id in its
manifest sets `preparing` and refuses its own routes (`978607b:src/workspace-server.ts`,
`start()` and `handle`); it clears nothing until asked. The host's server is started over SSH
by the host's launcher and asks the daemon nothing. So a host's server meets an unsettled disk
on: (i) a copy still `preparing`: the mid-turn fork of the evidence was READY 199 s after it
was asked for (`idle.json`, `fork.readySeconds`), and section 10's own row "the client dies
between the platform fork and ready: the fork stays `preparing`" is this state held for as
long as the copy lives; (ii) a copy that ended `failed` before the settle. As being built the
settle is the third thing ready does, so a failure removing containers or installing the guard
leaves the carried turn and identity in place; as the design proposes it ("after step 7") any
failure in steps 1 to 7 does. W6 and section 10 say such a copy runs nothing and can only be
destroyed; a host launched on it runs the carried turn, and in the guard case it does so on the
one copy whose isolation could not be verified; (iii) a copy rlocal did not make (the
platform's own fork of the sandbox, from the dashboard, the CLI or a hosted tool): no client
sends `/ready`, and there may be no daemon. None of the three is named in 5.2's "Not proven"
list or in W24's proof, which starts the server "each way it can be" only after ready has ended
open.

(b) **The restore waits for a registration that the host's own launcher never makes.** 5.2:
"The daemon puts each value back when that host's server registers with it (`/host`) ... so the
copy does not lose T3's own continuation after a real server update." `/host` is posted by
`railway_open` when it finds a server already running (`978607b:mcp/open.ts:122`,
`registerHost`: nothing is sent without `prepared.serving`) and by the harness
(`test/door-a/door.ts:100`, `lib.ts:329`). In the one live run the registration came from the
stand-in's script and from `railway_open` called a second time with the server up
(`fork-alive.readings.txt`, registrations A and B). With the product's order (`railway_open`
first, then T3's launcher, 6.1 step 2) nothing registers, so on every copy the setting stays
false in the server's settings and in every project's override for good, which is the loss the
sentence says does not happen; and the same missing registration means work under that host is
not counted (4.6). As being built the restore is also a timer in the daemon's memory
(`src/cli.ts`, working tree), lost with the process.

(c) **"Claimed for T3 0.1.x" has nothing that knows the version, and "says so" has no
speaker.** The settle runs at ready; which server version then starts is the launcher's choice
at open (it installs the server, 6.1). Nothing in the design, and nothing in `src/hosts.ts`,
reads a version at either moment, so a copy started under a T3 that reads the setting
differently is treated as settled. And "for any other host it is not claimed, and opening a
copy in one says so in the result" (5.2, W24) is a sentence spoken by a tool; a host opened by
its own launcher gets no result from us. That is 6.1's argument turned on the scope.

Evidence in one line each: `git grep '"/ready"' 978607b -- src mcp` (one sender);
`grep -rn /ready` over the hosted tools at `04c57fe1c2` (none); `978607b:mcp/open.ts:122-125`;
the working tree's `ready` (settle placed after the guard, both numbered step 2).

What would close it: (1) say what actually precedes a host's server on a copy and bind the
settle to that, or say plainly that it cannot be bound: the earliest point the core has is the
daemon's own start when it sees the manifest name another sandbox (no client needed), and that
still leaves a copy with no daemon running, which must then be listed as not claimed; (2) say
what a `failed` and a `preparing` copy hold of a host and make W6's "runs nothing" either true
of a host's server or scoped to the workload, with the settle first in ready, before any step
that can fail; (3) name who registers a host that started itself, or restore on something the
daemon can see by itself, and add to W24's proof "T3's own launcher, no `/host` from any tool:
the setting is back"; (4) say how the version that starts is known, or scope the claim to "a T3
whose startup honours this setting" and list a newer server as not claimed; (5) add to W24 and
15 item 14b the legs: server started while the copy is `preparing`; on a copy failed at each
step before the settle; on a copy made by the platform with no rlocal client.

#### Minors

**u1. The refusal hands out the hash, so "read it first" is not what is enforced, and a repeat
lands twice on the third call.** W8 and section 10: refused "with the current hash". As being
built in both homes a stale or hash-less refusal prints "The file's hash is now <hash>"
(`mcp/workspace.ts` working tree, `describeEdit`; `sandboxWorkspace.ts:396` at `04c57fe1c2`).
A model that never read the file sends an edit, is given the hash, and sends it again: applied
to a file it never saw, in two calls where `7d0a000` took one, which is what 7.2 withdrew that
commit for. A model whose repeat was refused as stale and that passes the offered hash back
gets the line twice; only the words "it may already be applied: read the file" stand in the
way. Also 7.2 and W8 give the refusal as "read it first" / "read the file first"; neither build
says that. Close: no hash in a refusal of a hash-less edit, or state that the rule is "holds a
current hash", not "has read"; make W8's quoted words the built ones.

**u2. 5.2's table of what a copy carries: one row is wrong as written and one pid is missing.**
(a) "`alive.pid`: removed". On a copy the client starts `rlocal alive` before any `/ready`, and
`alive` overwrites that file with its own pid (`978607b:src/cli.ts`, `alive`); removed
unconditionally at ready it would be the copy's own. The working tree removes it only when its
pid is dead, which keeps exactly the case the row gives as the reason (a carried pid that names
a live process). (b) Each run in flight on the source carries `runs/<name>/pid` with no
`status`, and the daemon answers "running" for any live process with that number
(`978607b:src/workspace-server.ts:1142`, `1411`); 5.2 lists such runs under "carried and left
alone ... answered unknown". The working tree clears them; the design does not know. (c) "After
step 7 and before step 9" is not where it is being built (after step 2), and for Major 1 (a) it
should be first.

**u3. Two owners of the carried identity, deciding by different marks.** 5.2: carried or own is
"a mark beside the host's state holding the sandbox's id". The daemon's build keeps no such
mark: a copy is known by the manifest, and the stash under its state directory is deleted at
restore. `railway_open` at `978607b` still decides by `/root/.t3/rlocal-opened-for`
(`mcp/open.ts:73`): on a copy the daemon settled and T3's launcher then opened, a later
`railway_open` with the server stopped finds no mark and removes the copy's own identity. The
design says both stand-ins sit where the decision moves the settle from; it should say they
must go in the same change, and W24 should have the leg.

**u4. "Home is read at run time from the sandbox's own identity" does not name the source.**
`RAILWAY_MCP_INSIDE` exists because some processes lack `RAILWAY_SANDBOX_ID`
(`978607b:mcp/inside.ts:36-41`, its own comment), and a server started by the host's launcher
over SSH is the likely case. The seed record and the manifest are on the copied disk and name
the copy only after rlocal has rewritten them. The daemon's build reads the variable in
`hostRegistered` and ready's argument in `settle`. Name one source that is right in a process
the host's launcher started, before ready, and test that.

**u5. Two interim results are written as fact and are in no code.** 5.1: "Until that is built
the fork's result says, from inside always, that the copy carries the asking turn"; 5.2: opening
a copy in an unknown host "says so". `git grep -i "asking turn\|may run it again" 978607b --
mcp` finds nothing. Mark both not built.

**u6. Door A's mid-turn run: two places where the files show less than the sentence, and two
they now settle.** (a) "The door's script wrote `continueThreadsAfterServerUpdate: false`": no
file records the write or the value when T3 read it; the files hold the end state (key absent,
`fork-open.settled.txt`) and the outcome. That the setting is the cause rests on the harness's
source in an uncommitted tree and on one run against one (gate 5, which also differed: its fork
was made from inside). "Proven live, once" should read "the outcome was seen once; the write is
the harness's code". (b) "An idle host is not work": the longest stretch with no reset was
137 s, under the 180 s linger, and the harness reset the clock itself between readings
(`fork-alive.readings.txt`); no copy with a registered host has been seen to idle out. (c) Now
settled by files committed at `978607b`, after the design: the pairing did happen on the first
click (`idle-pair.trace.txt`), the FAIL in `idle.json` being a text check; and the relayed
readings "64.6 s and 137.1 s with no reset" were in the wrong order with a reset between them,
so the writer's `[reported]` was right and the sentence should now be replaced by the file's.
Cite `978607b`.

**u7. The design does not say whose hash a sweep's per-fork edit carries.** The working tree's
tool description says the base's hash "is the fork's too". That holds for a new fork of a base
unchanged since the read, and not for a candidate run against an existing fork. 7.2 and W8
should state it and W21's sweep leg should send one.

**u8. What the restore waits for is T3's and lives outside the list.** `docs/ARCHITECTURE.md`
at `e283736`, 3.3: `src/hosts.ts` is "the only place in `src/` that names a host". True by
name. The working tree's `src/cli.ts` holds 5 s ("the server ... reads [its settings] once,
first thing") and a forced restore at 60 s whatever the host's recovery says; 5.2 says the
restore follows the recovery. Put the times in the host's entry and say in 5.2 that there is a
bound and what happens at it.

### What stands

- The hash rule as now written is right, and the design is honest that it holds in no home
  that raildev or the prototype runs. The two uncommitted builds are one contract; the daemon's
  refusal is unit-tested in the working tree.
- The correction of v12 and of my round-11 sentence is complete in every place I looked (6.4,
  7.2, 16.0, W8, W15, W20, section 10, 16.2).
- The per-host wording of W24 does not claim the invariant for any host today, and 15 item 14b
  says so. Major 1 is about the mechanism that is meant to earn the claim, not about a claim
  already made.
- The writer's refusal to take two relayed facts without a file was correct on both.
- The T3 knowledge in the daemon is confined by name to one file in what is being built.
- t1 to t9 are closed, t1 with u2.

**2026-12-05 verdict on v13 (`docs/design/workspace.md` at commit `f6979a7`): does not pass; 0 open blocker, 1 open major, 8 open minor.**

## Review of v14 (round 14)

Reviewed: `docs/design/workspace.md` v14 at commit `c702404` (`34cfd20`, completed by `c702404`;
read as `git diff f6979a7 c702404`), with `docs/ARCHITECTURE.md` at `ffb5838` and
`docs/decisions.md` at `cf7d3d8` (copy-settle-2, long-think). Code is cited by commit: this
repository at `ffb5838` (HEAD), the hosted tools at the worktree tip `97c39b5619` (on no
branch; one commit newer than the design read). **Working tree only, at the time of writing**:
`src/hosts.ts`, `src/workspace-server.ts`, `src/cli.ts`, `mcp/inside.ts`, `mcp/open.ts`,
`mcp/workspace.ts`, `mcp/server.ts` are modified, `src/settle.ts` is untracked, and gate 6c's
FAIL lines are in an uncommitted `test/door-a/runs/gate/idle-think.out`. Nothing was run.

**Verdict: does not pass. 0 blocker, 1 major, 6 minor.** Round 13's major is closed: the settle
is bound to the earliest points the core has, what that leaves is listed as not claimed, W6 is
scoped, and the restore no longer waits for a registration nobody sends. u1 to u8 are closed.
The new major is in what is new: long-think, as decided and as written into 4.6 and W17, holds
a sandbox without bound and contradicts the design's own rule for an open, idle host.

### 1. The round-13 findings

| Round 13 | v14 | Closed? |
|---|---|---|
| Major 1 (ready does not stand before a host's server; restore; scope) | copy-settle-2: one step at three points; the not-claimed list; W6 scoped; restore by the daemon finding the server; version read at settle | Yes. v2 and v3 are what is left |
| u1 (the refusal hands out the hash) | no hash in a stale or hash-less refusal; built in the daemon (`65252e5`) | Yes; the words per home: v4 |
| u2 (alive pid, run pids, where the settle sits) | 5.2's table, with a built column; step 0 | Yes |
| u3 (two owners) | the daemon is the one owner; `railway_open` removes nothing; W24 leg 9 | Yes, as decided |
| u4 (source of home) | the sandbox's record or the platform's identity file; `[unknown]` said; leg 10 | Yes, as stated; it reaches further than the design says: v3 |
| u5 (interim words in no code) | marked "decided words, in no code" | Yes |
| u6 (door A's files) | rewritten to the files at `978607b` | Yes |
| u7 (a sweep's hash) | 7.2, W8, W21 | Yes |
| u8 (restore timing outside the list) | every host-specific time in the list; the bound said | Yes, as decided |

### 2. Decided against built

| Thing | The design says | At a commit | Working tree only |
|---|---|---|---|
| The settle at the daemon's start and first in ready | (a) not built; (b) built after the guard | `ffb5838:src/workspace-server.ts`: still its own step after step 2 (line 650) | `settleNow` before listening and first in ready (`fail(0, ...)`); `settleCopy` in `src/hosts.ts` |
| The login-profile point | not built | none | `src/settle.ts`, untracked |
| Restore with no `/host` | not built; `hostRegistered` and two times in `src/cli.ts` | so at `ffb5838:src/cli.ts:601-602, 884` | a tender in `src/hosts.ts` that finds the server (`host.server(table, home)`), `restoreByMs` in the entry |
| One owner of the identity | two owners at `95707af` | `ffb5838:mcp/open.ts`: `HOST_OPENED_FOR` still there | `mcp/open.ts` modified |
| Home at run time | registered variable first; a change begun | `ffb5838:mcp/inside.ts:41` unchanged | `mcp/inside.ts` modified |
| No hash in a refusal | daemon built; neither home's words | daemon `65252e5`; stand-in at `ffb5838` still has the "hash is now" branch, never reached; **hosted `97c39b5619` removes it**, which the design does not know | the stand-in's sentence rewritten |
| A turn in flight as work | all of long-think unbuilt | none | `turnsInFlight` in `src/hosts.ts`, called from `hostWork`, **with a bound (`host.turnMaxMs`) the design does not have** |
| A resent id after a restart | closed in code (`5c7c395`) | yes | none |

The design's account is accurate at `c702404` in every row but the hosted one, where it is a
commit behind in the pessimistic direction.

### Findings

#### Major 1. Long-think holds a sandbox without bound, and its forward rule contradicts the design's own rule that an open, idle host does not hold one

Sections: 4.6 ("A long think, after gate 6c failed", items 2 and 3; the work table's rows "a
door-A agent turn in flight" and "a person attached through door A"), principle 6 ("nothing
else does: not an open host"), W17 (the new legs and leg (d)), `docs/ARCHITECTURE.md` 3.3 at
`ffb5838`.

(a) **A turn in flight is work "for T3: a run with no completion time", and nothing ends it but
the host.** The decision refused "a registered host alone keeps the session" because "an idle
host would then hold a sandbox for ever". A run row that never gets a completion time does the
same: a provider process that hangs, a host that crashes its turn without closing the row and
stays up, a turn waiting on a person who has left. W17's own new leg is that case: the agent is
stopped with `SIGSTOP` and the sandbox is "not reaped for three idle timeouts"; nothing in the
leg, in 4.6 or in the decision says when it would be. The two rows beside it in 4.6's table are
bounded for this reason and say so (a shell command "at most 2 hours, so a forgotten `sleep`
does not hold a sandbox for ever"; a hold "bounded by the plan's maximum"). The uncommitted
build has a bound per host (`turnMaxMs` in `src/hosts.ts`, working tree); the design and the
decision have none, so principle 5 ("an abandoned one idles out") is not kept by what is
decided.

(b) **"A client that holds a forward ... restarts an ended session when traffic passes through
it" does not say what traffic is, and a forward cannot tell.** The door forwards a port; the
app holds a connection through it for as long as its window is open, and gate 6a2 shows the app
sending attempts by itself with nobody at the keyboard (`gate-6a2.json`, its trace). If that is
traffic, an open and untouched window restarts the session each time it ends, for ever, which
is what principle 6, 4.6's row ("an open but untouched window does not hold it") and section
10's "the host sits open, idle: ... idles out" forbid. If it is not, the design does not say
how the door knows a person's message from the app's own chatter. W17 now holds both: "traffic
through a held forward after the session ended: the session is running again" and leg (d) "an
open host with an idle thread: reaped". One of the two fails by construction until the term is
defined.

(c) **What a person meets who is slow to answer is not written down.** After a turn ends, the
only row that could hold the sandbox is "a person attached through door A ... one linger after
the last input", which is "not found, not built" and for which long-think names no signal. So
with the app open and nothing in flight the session ends one linger after the turn (at most
ten minutes; 2.5 on a five-minute timeout) and the sandbox goes about two idle timeouts later.
The person's next message then meets a sandbox that is gone, its data with it (4.6, "its data
is gone"), and the resume is a copy by 5.2: settled, with a new host identity, so not the
environment the app has saved. Each piece is in the design; the consequence for the commonest
moment of door A (reading the answer) is said nowhere, and 15 item 15 still lists what the
host shows as unknown.

What would close it: (1) a bound on a turn in flight, in the host's entry, stated in 4.6's row
and asserted in W17 (a stopped agent: held up to the bound, then reaped); (2) define what the
forward counts, by something the door can observe, and make W17's two legs one consistent pair,
or drop item 3 and say an idle-out under an open window is restarted only by a tool call;
(3) one paragraph in 4.6 or 6.x for the slow person: how long they have, what the app shows,
what comes back after resume, each marked as known or not.

#### Minors

**v1. Sentences outside 4.6 still say the sandbox keeps itself alive, unqualified.** 4.6 now
says holding "needs a session that only an outside client can start, so a sandbox no outside
client has started a session on is owned by nobody", and that W17's long-think leg FAILED.
Unchanged and unqualified: principle 6 ("Lifetime is owned from inside the sandbox"); section
10, "The user's laptop sleeps while a door-A agent is mid-turn: the turn, the host's server and
`rlocal alive` are in the VM and carry on. The sandbox stays" and "The door-A process ... exits:
... the sandbox lives while it has work in hand"; 4.6, "`rlocal alive` does not exit while the
host's server has a turn queued or running"; W17's title. Gate 6c is the second of those rows,
run, and it failed. Each needs "where an outside client started the session" and, until
long-think is built and W17 (b) passes, "failed as built".

**v2. "Or there is no mark: clear what was carried" is not the decision's, and it clears live
things on an original.** copy-settle-2 says "this disk's mark names another sandbox's id". 5.2
adds "or there is no mark". Every sandbox that exists when the mark is first written, and any
whose daemon replaces itself with the new code (`9950aa0`), has none: by the sentence its
explicit hold, its live host's registration, its running runs' pids and a running host's
identity are cleared. The uncommitted build does otherwise (no mark and the manifest names this
sandbox: write the mark, clear nothing; `settleCopy`). Say what the mark is, and the rule for
no mark.

**v3. The not-claimed list is honest and three cases short.** (a) The login-profile point
needs this sandbox's id in the launcher's shell; 5.2 says under "Home" that such a shell may
lack `RAILWAY_SANDBOX_ID` and that the platform's identity file is `[unknown]`, and does not
say the same unknown decides whether point (c) can run at all (the untracked `src/settle.ts`
answers "not in a sandbox ... nothing to settle" without the variable). (b) A settle that
fails on a copy whose daemon did start: section 10 says it "is not claimed (5.2)", and 5.2
says "that is case 1 unless a daemon started there", which leaves exactly this case in no
item. (c) Where a host's recovery cannot be told, the restore is forced after a fixed time:
the claim then rests on that time being long enough, and the list should say so.

**v4. The hash rule's words differ in each place, and the per-home table is a commit behind.**
At the tips: the daemon gives no hash for `stale` and `exists` (`65252e5`); the hosted tools
print none since `97c39b5619` and say "Read it with sandbox-read, then pass its hash"; the
stand-in at `ffb5838` still carries the "The file's hash is now" branch (unreachable) and the
older sentence; its working tree says "only a read gives the hash an edit needs". 7.2 says the
hosted refusal without a hash is "not built" and that "the two homes now agree"; they agree in
effect and not in text, and W8's leg quotes none of them. Fix the row, and pick the sentence
W8 asserts in both homes.

**v5. Long-think and copy-settle meet on one query and the design does not say how.** On a
copy the carried run has no completion time. It is not work only because "registered" means a
host's server found running there, and because T3's own recovery then closes the row; neither
is said in 4.6 or 5.2, and at `ffb5838` registration is still `/host` alone. Missing legs: a
copy with a carried in-flight run and no host's server idles out as an untouched fork does; a
host of a not-claimed version started on a copy, which may never close the row, holds it no
longer than the bound of Major 1 (a). The same query also decides "the recovery has run"
(5.2); say that one reading serves both.

**v6. Long-think's facts, and gate 6c's cause against 4.6's own sentence.** Fact 2 ("nothing
inside a sandbox can start one") and the decision's "measured in the gating run": the record
(`docs/speed/loop.md` at `86a00c6`, "Lifetime ... the gating run") shows that detached
processes and running containers do not hold a sandbox and that a counted durable session
does; it records no attempt to start a counted session from inside. The design's `[reported]`
with "the writer found no file for it" is the right mark; "measured" in the decision is not
borne out. Separately, 4.6 still says "through door A the door's process holds the same
connection and so does the same" (starts the session on `session: false`); the fork's door
was attached at 02:44:12Z (`door-idle-1.out`), and the fork went at minute 7 of a six-minute
timeout, about 1.2 timeouts after the last touch, which reads as no session at all. Either the
door did not start one, and that sentence is not true of the stand-in, or it did and the cause
is elsewhere, and decision item 1 restates what is built. The design says "untraced"; it
should set those two beside each other. Also for whoever commits `idle-think.out`: the detail
of its second FAIL line is the output of an account query and holds a name and an email
address.

### What stands

- The not-claimed list is the right shape: what the core cannot reach is said to be unreached,
  and W24 claims the invariant for no host until its twelve legs pass.
- Gate 6c is written as failed, in 4.6, 6.7, W17 and 15, with its cause given as untraced.
- The hash rule is built in the daemon with no hash in a stale refusal; the argument for
  leaving `currentHash` on `no-match` and `many-matches` is correct (the stale check runs
  first, so the hash is the one the caller sent).
- `5c7c395` closes round 11's s6 in code; the design says not run live.
- T3 knowledge in `src/` is in `src/hosts.ts` at `ffb5838`, apart from the two times in
  `src/cli.ts` that the design names.

**2026-12-05 verdict on v14 (`docs/design/workspace.md` at commit `c702404`): does not pass; 0 open blocker, 1 open major, 6 open minor.**

## Review of v15 (round 15)

Reviewed: `docs/design/workspace.md` v15 at commit `b27f9fa` (read as `git diff c702404
b27f9fa`), with `docs/ARCHITECTURE.md` at `9b43369` and `docs/decisions.md` at `167e1d8`
(long-think-2). Code is cited by commit: this repository at `9b43369` (HEAD), where the daemon
is at `a0b30df`, the client at `04823ae` and the tools at `f1ab050`; the hosted tools on the
branch at `97c39b5619`. Working tree only, and not relied on: `mcp/open.ts`, `mcp/server.ts`,
`test/door-a/{door,lib}.ts` modified. Nothing was run.

**Verdict: does not pass. 0 blocker, 1 major, 6 minor.** Round 14's major is closed: the turn is
bounded, the forward rule is withdrawn and W17's legs no longer contradict each other, and the
slow person has a paragraph. v1 to v6 are closed. The new major is in the one thing
long-think-2 added that the review did not ask for: a resume keeps the host's identity, with
no rule for who establishes that the source is gone.

### 1. The round-14 findings

| Round 14 | v15 | Closed? |
|---|---|---|
| Major 1 (a): no bound on a turn | two hours from the request, in the host's entry; W17 (b3) | Yes as decided; the build has another number: w1 |
| Major 1 (b): the forward rule against the idle host | withdrawn; the daemon tells an attached client; every reply says no session; W17 (b5), (b6) | Yes; who can be told: w3 |
| Major 1 (c): the slow person | one paragraph in 4.6; section 10's row | Yes; two sentences in it are firmer than the rest of 4.6: w4 |
| v1 (lifetime sentences) | principle 6, 4.6, section 10's two rows, W17's title | Yes |
| v2 (no mark) | the mark defined; no mark and own manifest: an original | Yes |
| v3 (three cases) | not-claimed 5, 6, 7 | Yes |
| v4 (the refusal's words) | the sentence is the daemon's, printed by both homes; decided, not built; the hosted row at `97c39b5619` | Yes |
| v5 (long-think and copy-settle) | item 6; W17 (b9), (b10) | Yes; "one reading serves both" is no longer exact: w5 |
| v6 (facts' marks; the door's sentence) | fact 2 marked; gate 6c traced (`9112d81`); the sentence set beside the trace | Yes |

### 2. Decided against built

The design says of long-think-2 "all of it is decided and none of it is at a commit", and of
copy-settle-2 that point (a) is not built, (b) is after the guard, the settle command is "an
untracked `src/settle.ts`" and "the daemon's mark is in no commit". **Its own parent commit says
otherwise**: `a0b30df` ("daemon: one settle step for a copy ...") and `04823ae` ("long-think-2,
the client's half") both precede `b27f9fa`; the design read the repository at `d986a0a`.

| Thing | The design says | At `9b43369` |
|---|---|---|
| The settle at the daemon's start and first in ready | (a) not built; (b) after the guard | built: `settleNow` in `start()` (`src/workspace-server.ts:345`) and first in `ready` (`:645`, failing as step 0) |
| The settle as a command for the login files | in no commit | `src/settle.ts`, committed in `a0b30df` |
| The mark | in no commit | `settled-for`, owned by `src/hosts.ts` |
| Restore with no `/host`; the times in the host's entry | not built | built: `restoreAfterMs`, `restoreByMs` in T3's entry; a tender that finds the server |
| A turn in flight is work, where the host's server runs | in no commit | built: `turnsInFlight`. **Its bound is six hours** (`turnMaxMs: 6 * 3600_000`, `src/hosts.ts:163`), not the two the decision and W17 state |
| A host found already running on a copy | not in the design | built: "NOT settled: its server was already running on this copy", nothing changed under it (`src/hosts.ts:117-119`) |
| The daemon tells an attached client "work in hand, no session" | not built | the client's receiver is built (`SESSION_ROUTE` in `src/connection.ts:72, 240`, `04823ae`); **nothing in `src/` sends it** (`git grep '"/session"\|SESSION_ROUTE' 9b43369 -- src mcp`: the receiver only) |
| No-session on every reply; `/keep` and `/host` say so | in no commit | built in `a0b30df` by its message (`session: false` in `where`, `src/workspace-server.ts:961`) |
| A resume keeps the host's identity | decided; not run | the client writes `continues` (`src/sandbox.ts:1685`, `src/seed.ts:215`); **the daemon reads it nowhere** and removes the identity on every copy (`src/hosts.ts:125-128`) |
| One sentence for a refusal, the daemon's | decided, not built | so |

None of this has a live run recorded. The design errs toward "not built" in every row; w1 is
about the two rows where what is built is not what is decided.

### Findings

#### Major 1. "A resume keeps the host's identity" can put one identity on two live sandboxes, and the settle's earliest points run before anything says which kind of copy the disk is

Sections: 5.2 ("Which kind of copy, and what each keeps"; "A resume keeps the identity and
nothing else"), 4.6 (the slow person), W24, 15 item 15. The identity is cleared on a copy
because "the host's app takes the copy for the original and saves nothing" (6.7, item 3, seen
live). The new row reintroduces a carried identity for one kind of copy and rests on one
phrase, "a resume of a sandbox that no longer exists", with no word on who establishes it.

(a) **As the client decides it, "no longer exists" is "no live sandbox has the word that was
asked for as its name or id".** `chooseResume` (`9b43369:src/sandbox.ts`) returns `running`
only for a live box whose name or id equals the word; otherwise any capture or save whose
source name, source id or own key matches is a `capture`, and `continues` is written whenever
that capture has a source (`:1685`), for a save as for a teardown capture. So: a save of a
sandbox that is still running, resumed by the save's own key, continues a sandbox that exists;
the same key resumed twice gives two sandboxes that both continue the one source (the second
call's word is the key, which is no live sandbox's name); a source listed as `STOPPED` is
treated as gone. Each ends with two live sandboxes carrying one host identity as soon as the
daemon honours the record, which is the decided behaviour. The design names none of these and
W24 has no leg for them.

(b) **The settle is "one idempotent step at the earliest points the core has", and the kind of
copy is "said by the client in the record it writes for the copy".** The daemon's start with
no client and the login-file command are the points that exist because no client need be
there. At those points the record on the disk is the source's. The design does not say what
the step does with the identity then; removing it is not undone by a record that arrives
later, and keeping it is the hazard of 6.7 item 3 on every fork whose host starts first. A
fork of a resumed sandbox carries a record that says `continues` until the client rewrites it.

(c) **Not built on the side that matters, and the design does not know which side.** The
daemon at `a0b30df` removes the identity on every copy and reads no `continues`; the design
says the daemon's mark is in no commit and that the row "has not been run".

What would close it: state who establishes that the source is gone and by what (the platform's
listing of the source's id at resume time, not a name match), and what a resume of a live
sandbox's save and a second resume of one capture get (a new identity); state the step's rule
when the record does not yet name this sandbox (the identity set aside, not removed, until
the kind is known; or new by default); add W24 legs: a save resumed while its source runs, one
capture resumed twice, a fork of a resumed sandbox, and the host started before the client's
record on a resume.

#### Minors

**w1. Two things are built differently from what is decided, and the design reports neither
because it reports nothing of `a0b30df`.** The turn's bound is six hours in the host's entry
against "two hours from the turn's request" in the decision, 4.6 and W17 (b3). A host's server
found already running on a copy is left unsettled and said to be so, which is a not-claimed
case the list lacks (it is case 1 seen from the daemon's side, and now has words in the
product). Bring 4.6, 5.2 and the per-point table to `a0b30df` and `04823ae`, and say which
number is right.

**w2. The upward ask has a receiver and no sender.** Item 3's first rule is the answer to gate
6c's exact sequence (W17 (b5)). At `9b43369` the connection answers `/session`
(`src/connection.ts:240`) and nothing in the daemon sends it. The design says item 3 is in no
commit; with `04823ae` cited by the coordinator as "the client's half committed", the design
should say the half that decides the leg is not there.

**w3. Who can be told is narrower than "an outside client that holds a connection" reads.**
By the client owner's statement a client holds its stream only while it serves or has
something to send. So an idle door-B server holds none and cannot be told; the hosted tools
"may hold a stream" and nothing says their transport answers `/session`; the one client that
holds a connection with nobody calling is door A's door. 4.6 item 3 and W17 (b5) should say
that this rule is the door's and that for every other client the second rule (the reply to its
next request) is all there is.

**w4. The slow-person paragraph is firmer than the section around it in two places.** (a) "The
sandbox [lasts] its idle timeout from the last touch from outside": the same section still
says "about 2.5 times its idle timeout after its last work", gives three readings that "do not
agree" (1.2, 1.95, 2.3) and has W17 (f) assert against 2.5; gate 6c's trace is a fourth reading
(reaped 6 min 41 s after the session ended on a six-minute timeout) and is not added there.
(b) "The host's threads come back from the capture": 4.6's "what the user sees after an
idle-out" marks the same thing `[unverified]`. Carry the marks into the paragraph and add the
fourth reading.

**w5. "One reading serves both" is no longer one reading.** Item 6 says the query "is any run
without a completion time" tells both that the recovery has run and that there is work. With
the bound, work is "any such run younger than the bound"; a row never closed stops being work
and still says "recovery not run", so the restore then rests on the forced time (not-claimed
case 7). Say so.

**w6. The fork's words claim what the design claims for no host.** `FORK_CARRIES`
(`9b43369:mcp/open.ts:138`) tells the agent "the turn it carried does not go on there by
itself ... (claimed for T3 0.1.x ...)". 5.2 and 15 item 14b: "the claim is made for no host
until [W24's legs] pass". The writer listed this as found and not fixed; it is a product
sentence ahead of its proof, and directive 6b applies to it as to the design. The other two
things the writer listed (section 16's sentences on the branch at `96122e539c`; three
`[reported]` facts with no file) are marked where they stand and are not counted here.

### The questions pressed, in one line each

- **Do W17's legs hold together?** Yes as written: (b3) bounds (b2); (b5) and (b6) differ by
  work in hand, not by traffic; (b9) and (b10) cover the copy. (b5) cannot pass as built (w2).
- **The two-hour bound against the hold and the reaper.** Coherent: a hold is bounded
  separately (240 minutes) and holds nothing without a session; after the bound the session
  ends one linger later and the reaper's rule applies. An agent still working after two hours
  is held by its requests, file changes and commands, not by the turn. The built number is
  six (w1).
- **Did the design soften or drop anything of the decision?** No item is dropped. Item 4's "a
  sandbox that no longer exists" is carried over as loosely as the decision has it, which is
  Major 1.

### What stands

- Gate 6c is traced and written as what it was: a turn begun nine seconds into "no session",
  with a hold renewed from inside holding nothing.
- The harness's byte-count door (`d986a0a`) is named as the withdrawn rule and as removed
  (`35f5ce3`); the personal details are out of the evidence.
- The hash rule is built in the daemon and both homes with no hash in a refusal; the single
  sentence is decided and said to be unbuilt.
- The not-claimed list has seven cases and no sentence I found still promises one of them.

**2026-12-05 verdict on v15 (`docs/design/workspace.md` at commit `b27f9fa`): does not pass; 0 open blocker, 1 open major, 6 open minor.**

## Review of v16 (round 16)

Reviewed: `docs/design/workspace.md` v16 at commit `447c5c1` (read as `git diff b27f9fa
447c5c1`), with `docs/ARCHITECTURE.md` at `ac8da14` and `docs/decisions.md` at `838efc2`
(copy-identity). Code is cited by commit: this repository at `ac8da14` (HEAD; the daemon at
`a0b30df`, the client at `04823ae` and `e10ec3b`, the tools at `034f8e8`), the hosted tools
on the branch at `97c39b5619`. Working tree only, and not relied on: `src/hosts.ts`,
`src/settle.ts`, `src/workspace-server.ts`, `src/workspace.ts`, `mcp/open.ts`,
`mcp/server.ts`, `mcp/workspace.ts` are modified. Reports under `test/reports` were not used.
Nothing was run.

**Verdict: passes. 0 blocker, 0 major, 3 minor.** Round 15's major is closed by removing its
cause: every copy gets a new host identity, so no rule depends on knowing that a source is
gone, and the settle's earliest points need no client's word. w1 to w6 are closed. **Nothing
I can find now stands between this design and a pass other than work that is unbuilt or
unrun and is marked as such.** What a pass means here is in "What this pass is not", below.

### 1. The round-15 findings

| Round 15 | v16 | Closed? |
|---|---|---|
| Major 1 (a resume keeps the identity) | withdrawn (copy-identity): one rule for every copy; `continues` a fact that decides nothing; the proposal kept apart with what it needs from the platform; W24 legs 8 to 8e | Yes |
| w1 (the design did not report its parents; six hours; a host already running) | 4.6 and 5.2 by commit; "decided two, built six" said in 4.6, section 10 and W17 (b3); not-claimed case 8 | Yes |
| w2 (the notice has no sender) | 4.6 item 3, W17 (b5): "cannot pass as built" | Yes |
| w3 (who can be told) | the first rule is the door's; for every other client the next reply is all there is; 16.0 says the same of the hosted transport | Yes |
| w4 (the slow person's two firm sentences) | the four readings; `[unverified]` carried; the new environment said | Yes |
| w5 (one reading) | two readings of one query; the restore falls to the forced time; case 7 widened | Yes |
| w6 (the fork's words) | named as a tools-side wording ahead of its proof, with the design's claim beside it | Yes, as a statement; the words are the tools owner's |

### 2. Does the design state decided against built truthfully?

Each row checked at `ac8da14` by `git show`.

| Thing | The design says | Found | True? |
|---|---|---|---|
| Every copy gets a new identity | the daemon removes it on every copy and reads `continues` nowhere, "which is the decision" | `src/hosts.ts:125-128`; no reader of `continues` in `src/hosts.ts` | Yes |
| `railway_open`'s words for a resume | still say the identity "is KEPT"; against the decision; listed for its owner | `mcp/open.ts:165` | Yes |
| `keepIdentity` | an uncommitted change in the working tree adds it; not the design's | in the working tree's `src/hosts.ts`, in no commit | Yes |
| The login-file point | two halves not joined: `src/settle.ts` exists, `SETTLE_COMMAND` is the empty string | `mcp/open.ts:32` | Yes |
| The turn's bound | decided two hours, built six; the working tree sets two | `src/hosts.ts:163` at HEAD is six; the working tree has two | Yes |
| The settle at the daemon's start and first in ready | built at `a0b30df`; a failure at the start is swallowed and met again at ready; not run live | `src/workspace-server.ts:343-347`, `:645` | Yes; see x2 |
| The notice | receiver at `04823ae`, no sender | `git grep` at HEAD: the receiver only | Yes |
| `/keep` and `/host` with no session | built, the daemon's words quoted | `src/workspace-server.ts:1251` | Yes |
| The hosted tools | on the branch at `97c39b5619`; raildev reloaded on it is `[reported]`; no live run | the branch tip; section 16 rewritten to it | Yes |
| The refusal's one sentence | decided, not built; three places, three sentences | so | Yes |

### Minors

**x1. Three sentences still say "not built" of what the same document says is built.**
Section 10, "The client dies between the platform fork and ready": "(5.2; decided, not built:
today nothing is settled before `/ready`)", against 5.2's point (a), built at `a0b30df`. S9's
table, "untouched forks ... (4.6; decided, not built yet)", against 4.6, "this is built"
(`26f5844`). `docs/ARCHITECTURE.md` at `ac8da14`, section 12's row "a host's server on a
copy": "three cases not claimed", against the eight of 5.2. Each errs toward saying less.

**x2. A settle that fails at the daemon's start leaves a copy that is neither settled nor
`failed`.** 5.2 says the failure "is swallowed and met again at (b)", which is the code
(`start()` catches it). Not-claimed case 6 says of a failed settle "the copy is `failed`". On
a copy that no client ever sends `/ready` to, that is not so: it stays `preparing`, unsettled,
with a daemon running. It is inside what the list disclaims ("whether or not a daemon started
there") and should be said in case 6 in those words, with a leg beside W24 (3).

**x3. The design's reading stops one commit short of its parent again, harmlessly.**
`[code-16]` reads this repository at `034f8e8`; `e10ec3b` ("seed: 'continues' is a fact and
decides nothing") is also a parent of `447c5c1` and is what makes 5.2's sentence about
`continues` true of the client's own comment. Cite it.

### What I pressed and found sound

- **One identity on two live sandboxes.** With one rule for every copy there is no path left
  for it through the settle: a save resumed while its source runs, one capture resumed twice,
  a fork of a resumed sandbox and a host started before the client's record all end with a
  new identity, and each is a W24 leg. The only route to a shared identity is a host started
  on a copy before any settle, which is not-claimed cases 1 and 8.
- **The cost of the rule is said.** After every idle-out and resume the person finds a new
  environment and a dead old entry; 4.6, 5.2, 6.6, S7 and section 10 say so, and that the
  carried threads show in it is `[unverified]` everywhere it appears.
- **No sentence promises time after a session ends.** The four readings are given as readings.
- **W17 and W24 name, leg by leg, which cannot pass as built**: (b3) on the number, (b5) for
  want of a sender, and every W24 leg for want of a run.

### What this pass is not

It is a pass of the document: its claims are bounded by what it can show, and where the code
or a product sentence differs, it says which and whose. It is not a statement that the thing
works. By the design's own account: W17's long-think leg FAILED in its one live run and has
not been run on the new code; W24 is claimed for no host; the settle, the turn as work, the
hash rule in both homes and the hosted tools have unit tests and no recorded live run; the
login-file settle writes no line; the notice that answers gate 6c has no sender; two product
sentences (`describeCopy` for a resume, `FORK_CARRIES`) say more than is proven or decided.
Those are build and proof work, each listed in 15 or in W17 and W24, and the next review
should be of runs, not of wording.

**2026-12-05 verdict on v16 (`docs/design/workspace.md` at commit `447c5c1`): passes; 0 open blocker, 0 open major, 3 open minor.**

## Review of v17 (round 17)

Reviewed: `docs/design/workspace.md` at `5974848` (v17), as the diff `447c5c1..5974848` and its
coherence with the rest; `docs/decisions.md` at the same commit (seal-freeze, sweep-chain-2,
template-per-slice, fallback-default, build-fit, steal-compare, door-locks, check-at-generation,
s4-ship-copy-2, door-port-copy); the code at `b4772d6`, which is the commit v17 says it reads,
by `git show`; the commits `a43b2b3`, `1803a40`, `b679e36`, `5ff702d`, `dea8f64`, and `97e137e`
(committed after v17, read at the coordinator's request for finding y1); the evidence
`test/door-a/runs/s3-run2/template-disk.empty-files.txt`, `test/reports/seal-freeze.json`,
`test/reports/workspace-template.json` at `5ff702d`, and `docs/speed/loop.md` section 13.
Run by me: `node --test test/sandbox.test.ts` filtered to the resume and start rules (6 pass).
Not run: anything live. Not read by me: the platform's checkpoint code (Backboard, the
stacker); what I say of it is `[reported]` from `97e137e`'s message and the coordinator.

**Verdict: does not pass. Three majors.** v17 is an honest revision: it withdrew a decision
within the hour (sweep-chain-2), it says what was found live against itself (the empty files,
run 18, the copy nobody made ready), and of the nineteen daemon points every one I checked is
in the code where the note says. The three majors are all about what a copied disk is when
the copy was not taken of a stopped, sealed, manifest-carrying disk, which is exactly the
ground v17 newly walks on: the save rule as written would not have caught the failure it was
written for; a disk that comes up open has carried containers that the daemon's own start may
start with no guard; and the freezing seal is made default by this review while W7 still
asserts the opposite of what it does.

### 1. The round-16 minors

| | Round 16 | In v17 |
|---|---|---|
| x1 | two stale "not built" sentences in section 10 and S9 | **Closed** for those two. Siblings of the same kind remain (z2). |
| x2 | a settle that fails at the daemon's start is swallowed; the copy stays `preparing`, unsettled | **Answered, and the answer is false of the code v17 reads** (z1): since `dea8f64` that failure makes the copy `failed`. |
| x3 | `e10ec3b` not cited | **Closed.** |

### 2. The coordinator's six questions, in short

| | Question | Answer |
|---|---|---|
| (a) | the nineteen daemon points | **All hold at `b4772d6`** where I read them: seal's manifest id (`src/workspace-server.ts:788-789`), `preparing` at step 0 (`:435-438`), 503 but for `/state` and `/ready` (`:1607-1610`), the four askers (`src/sandbox.ts:2018`, `:2020`, `:2355`; `readyBeforeUp`, `src/cli.ts:554`), `upOnLock` (`src/apply-client.ts:255`), the settle first in `ready`, `takeLock` (`:643`), no replacement while `sealing` (`src/cli.ts:1136`), the switch (`src/cli.ts:902`), `freezeWorkload`, `thawWorkload`, `ownCheckPasses`, `healthBack` (`src/docker.ts:170`, `:199`, `:213`, `:235`), `healing` (`:562`), `untrusted` and `predeploysHeld` (`src/compose.ts:618`, `:634`), `recordStale` (`src/apply-client.ts:68`), `aliveFileText` and `serveTitle` (`src/alive.ts:57`, `:76`), `settleCopy` and `turnsWithoutServer` (`src/hosts.ts:403`, `:514`), `homeState` (`:1485`), the two warnings (`src/build.ts:560`, `:573`), `procTable` (`:79`), the once-a-minute Docker look (`src/cli.ts:1149`), 250 ms (`:1968`), `evaluateAsync` (`src/evaluate.ts:136`), `ensureGuard` (`src/isolation.ts:234`), `reuseBuild` (`src/build.ts:375`). Two things the note does not say and the design needed: point 1's "a disk with no manifest comes up open" has a consequence (y2), and the note's state-feed lines are `:1633` and `:1644`, not `:1647` and `:1645` (the design does not cite them). |
| (b) | is the save rule sufficient | **No** (y1). |
| (c) | the `[reported]` and `[unknown]` marks | Three can be raised, one must be lowered, one stays (z3). |
| (d) | leftover "not run live" sentences | Six (z2). |
| (e) | are freeze and the fallback behind their switches | **Yes, both, in the code**: `RLOCAL_SEAL === "freeze"` (`src/cli.ts:902`), `RLOCAL_NEAREST_TEMPLATE === "1"` (`src/sandbox.ts:1830`), and the design states each decision's condition as the decision has it. The fallback's condition is a live test and is said to be unmet, which is right. The freeze's condition is this review (y3). |
| (f) | is a copy of a frozen disk acceptable | **For Postgres, Redis and the bucket store as built, yes, on the reasoning and on two sightings; as the default, not yet** (y3). |

### Majors

**y1. 5.3, "A save of any kind is taken only of a disk whose writes are on it": the rule as
written would have passed the template that had 3,637 empty files.**

*Evidence.* The record on the poisoned disk says the template was "saved 06:43 UTC"; the empty
files are stamped 06:44:13 to 06:44:21
(`test/door-a/runs/s3-run2/template-disk.empty-files.txt`). So the save's own record and its
flush came first and the damaged files were written after, while the platform took the disk.
The rule's three bullets are a sync acknowledged before the capture is asked for, a manifest
written last and verified at the start, and a failing template not used. On that night's
order of events all three are satisfied: the sync was before, a manifest written "last" by
the save would have been whole, and the start would have verified it. The rule names the
wrong instant. What matters is not that the disk was flushed before the capture was asked
for but that **nothing a start will trust changed between the flush and the platform's
acknowledgement**, and the manifest must say what it vouches for or it vouches for nothing.
Two further facts the design does not state: the automatic save's flush at `b4772d6` was not
a sync of the disk at all (`FLUSH` in `src/isolation.ts:76` is `sync` with file arguments,
the hold's own files and Docker's host configs, and the plain `sync` runs only if that
fails); and the same file shows empty files outside `node_modules` written in the same
minutes (the product's `session-store` segments), so the exposure is the whole filesystem,
not rlocal's tree.

*The mechanism the design should require* (asked of me; this is the rule, not its code):

1. **Stillness is proven across the capture, on the source, after the acknowledgement**: no
   file in a vouched tree is newer than the manifest (`find -newer` and `-cnewer`, which sees
   an in-place rewrite that a count does not) and the count is the manifest's. A save that
   fails it is deleted, and said.
2. **The manifest names what it vouches for**, and it is written after the sync and synced
   itself. Counts and hashes of the trees, and for each tree the rule in 3.
3. **Every tree a start uses without rebuilding it is in one of two classes, and the design
   lists them**: *vouched* (rlocal's tree with what is installed beside it; the workspace for
   a named save; Docker's image store, by the image ids the template exists to carry) or
   *not trusted* (rebuilt, emptied or reinstalled by the start, and said). Nothing is in
   neither class. Today the host's own state under the home directory, which 5.3 says a
   named save exists to carry ("sign agents in once"), is in neither.
4. **Data stores are vouched by having no writer, not by hashes**: under a seal the stores are
   stopped or paused, so their files cannot be caught mid-write; the after-check asserts that
   no store container ran between the seal and the acknowledgement and that no file under a
   store's volume is newer than the manifest. A save with data taken without a seal is
   refused. An automatic template never serves a store's data (5.3 already), so its stores
   are in the "not trusted" class and need no vouching.
5. **The start checks first and acts on the class**: an automatic template that fails is
   deleted and the start goes on from nothing; a named save that fails is refused with what
   failed, never thrown away.
6. **A capture this side does not take** (a teardown capture; any copy the platform makes
   with no rlocal client): there is no after-check, because the machine is gone. The design
   must say so in these words: the prepare writes the same manifest as its last step; a
   resume checks it; a capture with no manifest, a failed one, or one whose prepare was cut
   at 30 s is a **crash image**, on which the workspace is taken from the exported branch
   and its snapshot ref when `git fsck` fails, rlocal's tree is reinstalled, stores recover
   by their own means or start fresh, and the tools say which of these happened. 5.3's first
   bullet claims the flush "for ... a teardown capture alike"; with the platform out of this
   project's hands that cannot be promised, only detected.

*`97e137e` against that* (read, unit-tested by its commit, not live). It is the right shape
and it is sufficient for the failure that was seen: the wait for stillness, a whole `sync`,
a manifest last with counts, the empty-file count, 200 newest files hashed and a closing
self-hash, the after-check on the source with deletion, the check first at a start, delete
for automatic and refuse for named. Where it is short of the rule above: (i) the after-check
compares counts and the 200 listed files, so a file rewritten in place that is not among
the 200 passes both sides (item 1's `-newer` test is cheaper and complete); (ii) the
stillness wait is two equal counts a second apart, which a single large file being written
passes; (iii) it vouches two trees; Docker's image store and the home directory are synced
and not vouched (its own stated limit); (iv) nothing covers a store's directory on a named
save with data, which needs item 4's assertion, not hashes; (v) teardown captures are
outside it (its own stated limit). Its reading of the platform (the guest's root frozen and
thawed at once, blocks claimed while the guest writes) is `[reported]`; if true the copy is
not a point in time, which is the reason item 3 has to be exhaustive: a write anywhere
during the claim can reach the copy without its contents.

*The same applies to a fork.* A fork is taken by the same capture. The seal quiets the
daemon and the workload; it does not quiet a host's server writing its own database, and a
fork asked for from inside is by construction taken mid-turn. 4.3 says the lock cannot stop
a native write and section 10 says a native write during the capture is reported; neither
says the copy may hold the name without the contents. The settle then edits exactly that
state.

*To close:* 5.3 states items 1 to 6 as the rule (in its own words), cites `97e137e` as what
is built with its limits, and gives the fork the same sentence.

**y2. 5.2 and 4.4: on a disk that comes up open, the daemon's own start may start carried
workload containers with no guard, and the design's rule says that cannot happen.**

*Evidence, by code at `b4772d6`; not run.* v17 states as new fact that a disk with no
manifest "comes up open" (5.2, `[reported]`), and that a carried container on a booted disk
is exited 255 (4.4; run 20). On the workspace path each container's real restart policy
travels in a label and Docker's is `no` (`src/compose.ts:249-257`), and the daemon applies
the label: at its start `RestartSupervisor.reconcile` lists exited containers of the project
and runs `docker start` on each whose label is `always`, or `on-failure` with an exit code
other than 0, 137 and 143 (`src/docker.ts:557-573`; called at `src/cli.ts:1025`). 255 is such
a code, and `on-failure` is the default policy (`src/plan.ts:570-574`). The only gate is the
lock being `open` (`src/cli.ts:1024`). The guard is installed in two places only: ready step
2 (`src/cli.ts:935`) and the apply (`src/cli.ts:1340`). So on an open-coming copy whose
daemon starts before an apply, the carried containers are started as they were created on
the source, with the source's variables, before this sandbox has a guard. On a `preparing`
copy this cannot happen, which is why the two frozen forks showed nothing before the guard.
What I did not establish: on a start from an automatic template, whether the daemon is
always started before the apply's guard (the comment at `src/cli.ts:563` says the client
starts the session "just before this up"), and why run 20's database container was found
never started (Docker not yet answering when `reconcile` asked would explain it, and would
make this a matter of timing). The staging step removes containers that hold a project
volume (`templateDataShell`); an app container holds none.

*Why major.* 5.2's rule ("a container found on a booted disk never runs before the guard")
and W6 are the design's isolation guarantee, and 4.4 now rests the rule on "restart policy
`no`" and "the ready procedure removes them", neither of which is true of a disk that comes
up open. The design cites `reconcile` for what happens after a machine's processes restart
(4.6, section 10) and does not connect it to a copy.

*To close:* the elegant answer is that there is no such disk: **every save, the automatic
one included, writes the manifest with the sandbox's id, so every copy comes up `preparing`
and the ready procedure is the one path to a container**; then the row "a disk with no
manifest comes up open" is only a disk rlocal never saved. Or the design states the rule
"nothing starts a carried container in a boot where no guard has been verified" and names
the leg that shows it. Either way W6 gets the leg: a start from an automatic template whose
source had an app with policy `on-failure`, daemon started first, no container started
before the guard.

**y3. 4.4: this review is made the gate that turns the freezing seal on by default, and the
design does not yet agree with itself about what the freeze guarantees.**

The freeze held behind `RLOCAL_SEAL=freeze` is correct and I have no finding against it as
an experiment. My reading of (f): for the three stores `DURABLE` knows
(`src/docker.ts:141-158`), the order is right (apps paused, each store's command, stores
paused, then the seal's `sync`, `src/workspace-server.ts:788-791`), a store of any other
kind is not frozen and the whole workload is stopped instead, and a Postgres that replays
an empty redo after a checkpoint is the store's own contract, not a risk taken. Exit 255
containers are removed at ready step 1 before the guard and before anything starts. That is
acceptable by 5.1's rule that the contents of all copies are the same and nothing writes in
between. What stops it being the default on a pass of this text:

1. **W7 still says "the database starts without recovery"** (section 13, unchanged in v17),
   and 5.1 now says "a fork's database starts by recovery". One of them is the invariant.
   Under the freeze W7's test fails as written. It needs the freeze's own assertion: every
   row committed before the seal's reply is in the fork, the redo is empty, and the store
   says so.
2. **A service that is not a store and writes files.** `isStore` is a database service or
   the bucket store (`src/cli.ts:903`). An app with a volume (uploads, an embedded database
   file) is paused wherever it stands and gets no durable command; the stop gave it its
   signal and let it finish. The decision's "the stop bought nothing the freeze does not
   hold" was measured on a fixture with no such service. The design must give the rule: a
   non-store service that mounts a volume falls back to the stop for the whole workload, or
   its volume's contents in a fork are said to be as after a kill.
3. **What makes the policy `no`.** 4.4 reports "restart policy `no`" as something seen. It
   is a rule of the renderer (`src/compose.ts:249-257`) and the freeze now depends on it:
   Docker starts an exit-255 container with policy `always` at boot. Cite it as the reason.
4. **The unshown cases are the ones the default would meet first.** A named save under the
   freeze has never been taken, and a save is where y1 lives; replaced or crashed while
   frozen is unit only; one fork of each kind was read, and the second freeze fork is
   invalid by the report's own word. fallback-default asks a live test before a default;
   seal-freeze asks a review. The design should hold both to the same bar.

*To close:* 4.4 states the condition for the default as runs (a named save under the freeze
resumed with `fsck` and y1's check; W7's freeze leg; the crash while frozen, live once),
W7 is rewritten, and item 2 has its rule. The decision's own sentence then needs amending
by its owner; until it is, a pass of a later version must not be read as that switch.

### Minors

**z1. 5.2 not-claimed case 6, the table row (a), and W24 leg 3a describe a daemon that no
longer exists.** v17's answer to x2 says a settle that fails at the daemon's start "is caught
there and the copy stays `preparing`", "neither settled nor `failed`", and adds a leg
asserting "the copy reads `preparing`, not `failed`". At `b4772d6` the catch sets the lock
to `failed` at step 0 and writes it to the manifest (`src/workspace-server.ts:445-453`),
since `dea8f64`, whose message ends "a failed settle fails the copy"; v17 cites `dea8f64`
two lines earlier for `/state`'s `carried`. Decision long-think-2, item 7, says the same as
the code. The leg as written would fail against a correct build. Row (a) at line 1826 still
says "A failure there is swallowed". To close: the three places say `failed`, and leg 3a
asserts it.

**z2. Sentences the sweep missed** (d). Each is contradicted elsewhere in v17:
(1) 5.2's opening, "run live nowhere" (line 1757), against section 10's "seen once, inside
gate 6c's rerun"; (2) row (a), "Not run live" (1826), the same; (3) W6, "(fails today)"
twice, for the settle with no `/ready` and for a copy failed at steps 1 and 2: built since
`a0b30df`, as 5.2's step-0 row says; (4) 7.2, "that is decided and not built. None of it has
been run live" (2824), against W8's "built in the daemon (`dea8f64`) and printed as given by
the prototype's server (`5527531`) ... run live"; (5) W24, "none run with the daemon doing
the settle", beside the same sighting (a sighting is not a leg; say that instead); (6) 4.6,
"Built for item 1 (`f1ab050`, unit tests only; not run live)" (1318): gate 6c's rerun is
leg b1 of the same item, so either it ran or the rerun's account is incomplete.

**z3. Marks** (c).
- *Raise.* The resume-by-name fix: `[reported]` "read by its message, not in the code". I
  read it (`a43b2b3`, `src/sandbox.ts`, the owner rule and `severalSaid`) and ran its unit
  test: it is as 5.3 item 3 states. `[code]`, unit-tested, not live.
- *Raise.* Run 19: `[reported]` "the decision's record". Its report is committed at
  `5ff702d`, an ancestor of v17 (`test/reports/workspace-template.json`, 14 of 14, 160.5 s
  against 418.5 s). Measured by report; and its checks 10 and 12 are the live check of
  `templateDataShell` that 5.3 says is "not yet run".
- *Raise, with a limit.* "A disk with no manifest comes up open": the branch is as stated
  (`:435`), and by the code only a seal and the ready procedure write the id, so an
  automatic template of a source that was never sealed has none. `[code]`. **The limit**:
  the automatic save runs in the background after the bring-up; a source sealed for a fork
  before that save's capture carries a manifest, and a start from that template comes up
  `preparing` with only the last resort to make it ready. The sentence "which is what an
  automatic template is" is not always true.
- *Lower.* Run 20 is `[measured-C]` in 5.2 and `[reported]` in 5.3. It has no section in
  `docs/speed/sandbox.md` and no report; the record is the daemon owner's paragraph in
  `docs/speed/loop.md` section 13, which says "Why Compose left it is not established".
  `[reported]` in both places, with that sentence.
- *Stays.* The named-save leg (`1803a40`, `b679e36`): the harness has it; no report holds a
  result. `[unknown]` is right.

**z4. The last resort makes a copy ready with "the data is not fresh" whatever the data is.**
`readyBeforeUp` sends `freshData: false` (`src/cli.ts:572`), and the only thing that clears
the once-claims is `freshData` in ready step 7 (`src/workspace-server.ts:924`). A resume from
a capture without data whose client died before `/ready`, completed by an `rlocal up`, keeps
the claims of commands that ran on data it no longer has, against W9 ("fresh data clears
claims"). The same question stands for every start from an automatic template, which comes
up open on fresh forks of the environment's data with no ready procedure at all: I found
nothing else that clears the claims and did not trace the seed to the end. 5.2's table gives
the last row as "kind restore, `start: false`" and is silent on the data. To close: say what
the last resort assumes of the data and why that is safe, and what clears the claims on a
template start.

### What stands

- The copy order as OPEN, with what one clean run must show: this is how a decision taken on
  a confounded run should be withdrawn, and steal-compare is the right rule to have learned
  from it.
- The lock on disk, the refusal to replace a daemon while `sealing`, and "a seal caught
  half-way is not a seal": read, and the reasoning is sound.
- The distrust of what a copied disk carries (the record that must answer as this daemon,
  the pid file that names its sandbox, the dead container removed): each is the right
  general rule and each came from a live failure. y2 is the fourth of the family.
- Who sends `/ready`, per kind of copy, with `rlocal up` as the last resort and the lock
  states it refuses on: as built, line for line.
- Resume rules 1 and 3 and where uncommitted work of a destroyed sandbox lives.
- 16.7's product gaps said as gaps.

**2026-12-05 verdict on v17 (`docs/design/workspace.md` at commit `5974848`): does not pass; 0 open blocker, 3 open major, 4 open minor.**

## Review of v19 (round 18)

Reviewed: `docs/design/workspace.md` at `ae2c7b5` (v19; v18 at `3e6322d` was not sent), as the
diff `5974848..ae2c7b5`; `docs/decisions.md` at `6228fd9` (save-vouched, save-vouched-2,
copy-always-preparing, seal-freeze-2, ready-says-data, auto-template-on, host-pace,
host-pace-2, s8-inside-door); the code at `01aa989` by `git show` (`src/sandbox.ts`,
`src/workspace-server.ts`, `src/cli.ts`, `src/isolation.ts`, `src/docker.ts`,
`src/teardown.ts`); the record of runs 28 and 29 in `docs/speed/sandbox.md`. One line of the
platform read, read-only (`docs/rfc/vm-shutdown-sequence.md:32` in the monorepo). Nothing
run. `src/hosts.ts` `checkHome` and the daemon's `takeHold` were read by their headers and
callers only; what I say of them is the design's account, not mine.

**Verdict: does not pass. Two majors, both what is left of y1.** y2, y3, z1, z2, z3 and z4
are closed. The save itself is now sound by construction, and I say why below, because it
is the best thing in this version. What is not sound is the two copies that have no source
left to ask or whose source nobody asks: a teardown capture, and every fork of a sweep but
the first.

### 1. The round-17 findings

| | Round 17 | At v19, by the code at `01aa989` |
|---|---|---|
| y1 | the save rule would have passed the poisoned template | **Closed for a save rlocal takes; open for two kinds of copy** (a1, a2). |
| y2 | a disk that comes up open can have carried containers started before a guard | **Closed.** The supervisor's gate installs the guard and reads it back in this process before any start, at the daemon's start and after a die event (`guardGate`, `src/isolation.ts:268-281`; `src/cli.ts:1069-1076`), and the automatic save has the daemon write its id (`saved`, `src/workspace-server.ts:913-925`; asked at `src/sandbox.ts:3018-3029`, and with no answer nothing is saved). One overstatement left (b1). |
| y3 | a pass would flip the freeze | **Closed.** seal-freeze-2 makes it three live runs; 4.4 says "a pass of this version or a later one does not turn the switch" and "none of the three has run"; W7 and 5.1 and 4.4 now say the same thing of recovery; the renderer's rule is cited; a non-store service with a volume falls back (`src/cli.ts:924-930`). The code default is still the stop (`src/cli.ts:921`). One note (b3). **This verdict, and any later pass, is not that switch.** |
| z1 | a failed settle at the daemon's start | **Closed** in case 6, row (a) and W24 leg 3a. |
| z2 | six leftover sentences | **Closed**, all six. |
| z3 | marks | **Closed** as asked. |
| z4 | the last resort says "not fresh" whatever the data | **Closed**: the last resort says nothing of the data (`src/cli.ts:575`), the daemon reads the disk (`dataFromDisk`, `src/workspace-server.ts:369-380`), and step 7 clears the claims on fresh data whoever called. One note (b2). |

### 2. Why the save is sound, and what that rests on

The copy's own question (`whole_copy`, `src/sandbox.ts:1857-1864`) gives up almost
everything: a hashed file that is newer than the save's mark is excused as the copy's own,
and a file outside the 200 is not looked at. The 3,637 empty files were newer than the
mark, so **this check would excuse exactly the failure that was seen.** That is acceptable
for a save, and only for this reason: the source's after-check is the whole guarantee
(`whole`, `:1845-1851`: counts, nothing newer than the mark by content or inode in any
vouched tree or store, the hashes, the image ids, and no workload container running where
there is data), and **a save cannot have its name without it** (`:3105-3131`: taken as
`unchecked.<id8>.<time>`, deleted under that name if the check fails or never runs, renamed
only after). A copy of a named thing was therefore vouched on its source, and the copy need
only show its manifest is whole. The design says both halves; it should say this sentence,
because it is the argument: the copy's check proves nothing about movement and is not
meant to. Everything below follows from where that argument has no source to stand on.

### Majors

**a1. 5.3 point 6 and section 10: a teardown capture is read as vouched in cases the design
calls a crash image.**

*Evidence, by code; not run.* A resume from a capture asks one question, `whole_copy`
(`captureCheckShell`, `src/sandbox.ts:1894-1895`), and on a pass prints "the capture's disk
is the one its teardown step vouched for" (`:1337`). Three things follow.

1. **The manifest on a live disk outlives the save that wrote it.** Every named save, every
   automatic save and every fork leaves `template-whole` and its mark on the source, and
   nothing removes them after the after-check (`wholeAfterShell`, `:1872-1876`). The
   teardown prepare removes them as its first statement (`src/teardown.ts:84-89`). So "cut
   anywhere, the capture holds no manifest" (5.3) is true of a prepare that began. A capture
   taken with the prepare not begun, of a sandbox that was ever saved or forked from,
   carries a closed manifest of some earlier day, and everything written since is newer
   than its mark and excused. It reads as vouched. The check does not look at the
   manifest's first line (`save <sandbox> <kind>`), which would tell a `capture` from a
   `fork`. How long a process takes to reach its first statement on a loaded one-vCPU
   sandbox is not small: run 27 records 9,983 ms to an `up`'s first line.
2. **With a good prepare, a write after its mark is excused.** There is no after-check
   (the design says so), so a file written into the workspace or rlocal's tree between the
   prepare's mark and the platform's capture can reach the resume as a name without its
   contents and be called the copy's own. The daemon and a host's server are not stopped by
   the prepare. This is the failure of `s3-run2` by the one route that has no source check.
3. **Point 6 says what is detected only as "a resume checks it".** What is detected is: no
   manifest, a manifest cut short, or one of 200 files that is older than the mark and
   differs. What is not: anything newer than the mark.

*To close.* The design states item 3 in those words, and gives the rule that closes 1 and
2: **a manifest vouches for one take.** On a capture the first line must be this capture's
(`capture`, and the sandbox the platform says it was captured from), or it is a crash
image; and on a capture, where no source was asked, a vouched tree holding any file newer
than the mark is read as a crash image for that tree (rlocal's tree reinstalled, the
workspace put through `git fsck` and, failing it, taken from the export). If the copy's own
boot touches a tree, that costs a reinstall and never a wrong answer. Removing the manifest
on the source once its save is named would close 1 from the other side.

**a2. 5.1, "A fork owes what a save owes ... Built": true of the one copy of the base, and
not of the forks copied from the first fork, which by default are all the others.**

*Evidence.* The chain is the default (`src/sandbox.ts:2591`). The base is made still, given
its manifest and checked after its copy is answered (`:2765`, `:2800`), and a copy of the
base is handed over only on that check (`:2667`: `from === source.id ? await baseVouched :
undefined`). Forks two to n are copies of the first fork (`:2620`), which is a booted
sandbox that nobody made still, synced or checked after; for them `moved` is undefined by
that same line. Each then asks `whole_copy` of the base's manifest, which by section 2
proves nothing about movement. So for n minus one of n forks the rule's first point,
"stillness is proven after the platform's acknowledgement, on the source", is not carried
out on their source. 5.1 says "it is checked again after the last copy is answered", which
on the chain is the first and only copy of the base, and does not say what the siblings
rest on. Run 27 ran the chain twice with nothing refused; that shows no damage, not a
check.

*What they rest on today*: that nothing writes a vouched tree in the first fork between
its boot and the last sibling's acknowledgement (the client holds its bring-up until
`siblingsTaken`, `:2669-2672`). That may well be true. It is asserted nowhere and tested
nowhere, and the first fork has booted, so its Docker is rewriting its own directory while
it is copied (the design's own finding, 5.3).

*To close*: either the first fork owes the pair for its copies (the after-check of the
trees against the mark it inherited, run there after the last sibling is answered and
before its bring-up, the siblings handed over on it), or 5.1 says in words that a sibling
is vouched by the first fork being untouched, names what guarantees that, and gives the
leg. If the order of copies is decided for "together" (5.1, open), this finding goes away,
and that is worth a line in the comparison.

### Minors

**b1. "Every copy comes up `preparing`" is true of every save and not of every capture.**
The daemon's id reaches its manifest from a seal, a ready procedure or `/saved`
(`src/workspace-server.ts:1051`, `:1192`, `:918`) and from nowhere else. A sandbox started
from nothing whose automatic save did not happen (the switch off, as the tools' live runs
still run; a template of that name already kept, `src/sandbox.ts` at the scheduling line;
the sandbox reaped first) and that was never forked has none, and a resume from its
teardown capture comes up open. The gate now puts the guard before any container, so this
is no longer y2; it is the sentence and the "one path" that are too wide. The simpler rule
is that **a daemon writes its sandbox's id into its manifest when it first starts on a
disk that names none**; then every copy of a disk a daemon ever ran on is `preparing`, and
`/saved` is not needed for it. Beside it, for the record: `rlocal cron run` starts a
container found on the disk with no look at the guard (`src/cli.ts:2153`); it is a
person's own command.

**b2. The one case the disk cannot tell should read "unknown", not "fresh".** An automatic
template started on its own data, only mounted stores, completed by the last resort alone:
`dataFromDisk` says fresh and the claims are cleared, so a `once` command runs a second
time on data it ran on. W9 already has the state for this ("never again after an unknown
outcome unless named"). The design states the case honestly and expects the leg to fail;
it should decide the direction, and running twice is the direction `once` exists to
prevent.

**b3. The freeze's volume test reads the plan the daemon started with** (`first.plan`,
`src/cli.ts:928-929`), while `2259fd3` moved the hold's contexts to the plan last applied
for exactly that reason. A service given a volume by an edit after the daemon started is
paused where it stands. Behind the switch; add it to what the three runs must show or fix
it with them.

**b4. Two things 5.3 lists as open "in no commit read" are in an ancestor of the design's
own commit.** `5243c5d` ("turns at a save, tool servers") is before `ae2c7b5`:
`saved()` records the turns in flight at the save so a copy does not take them for orphans
(`src/workspace-server.ts:919-920`). This is the fourth time a version has not read its own
parents (w1, x1, z2). `[code-19]` is honest that it reads `2aad98c`; the open list should
then say "as of `2aad98c`".

**b5. Point 3 still opens "one of two classes, and there is no third"**, over a two-column
table, and three paragraphs later says there are three. Write the table with three columns
and the heading as save-vouched-2 has it.

**b6. A named save's earlier copy is deleted before the new one is renamed into its place**
(`src/sandbox.ts:3126-3127`). If the rename fails the person has neither: the old is gone
and the new is `unchecked.` and cannot be started from. The error says so. 5.3 says a named
save "is never thrown away"; this is the one place it can be.

**b7. Marks, and what run 29 carries** (f).
- "Edits are unmoved under it" rests on ten edits each way in one run (medians 379 and
  337 ms). It carries "not slower in ten edits, once".
- "Kept at the first take with no retry", "the rename", "the lock read as `preparing`":
  each is said as seen once or twice, which is what was seen. Run 29's evidence is outside
  the repository by its record's own word, so each is the owner's record and no more; the
  design says that in `[code-19]`. Fine.
- **The platform's copy "is not a point in time" is still `[reported]`, and the whole rule
  stands on it.** I read one line: `docs/rfc/vm-shutdown-sequence.md:32` in the monorepo
  names a guest flush as FIFREEZE then FITHAW. That agrees with half of the report. That
  blocks are claimed while the guest writes is still read by nobody on this side at first
  hand; whoever read it should give the file and line.
- The other `[reported]` marks v19 adds (the hold of 61.1 s, the tool server counted as a
  command, the Backboard field prepared and not applied, runs 20 and 21) are each said to
  be relayed and by whom. They are rightly marked. I did not audit the roughly fifty older
  ones again.

### What is unit-only, and what needs a live leg (e)

A design may state a thing as built and unit-tested where the rule is this side's own logic
and the unit test exercises that logic. It may not where the claim is about what a real
sandbox or the platform does.

| Unit-only today | May stand as built-and-unit | Why |
|---|---|---|
| a save with data and no seal is refused | yes | a pure rule (`savedStores`) |
| what the data is at ready | yes | pure (`dataFromDisk`, `dataAtReady`); W9's legs stay listed |
| the hold's build contexts | yes | pure (`rebuiltBy`) |
| the freeze's fallback for a service with a volume | yes, behind the switch | the fallback itself ran once against real Docker; make it a fourth condition of the default |
| an unvouched fork destroyed | yes | client logic; the destroy is the ordinary one |
| **the guard gate and `/state.notStarted`** | **no: one live leg** | the gate now runs `ensureGuard` in every daemon at its start. If that fails in a real sandbox, no crashed service is ever restarted and only `/state` says so. A unit test cannot show nft in a sandbox. The leg: a service killed in a real sandbox is restarted by its policy (the gate passes there), and on a disk that comes up open nothing starts before the guard. |
| **a capture read as a crash image** | **no: a live leg, after a1** | it is about what a real capture's disk holds, and by reading it is wrong in two cases |

Neither row is a major by itself: the design marks both as unit only and lists the legs.

### What stands

- The save: the mark, the after-check on the source, the unchecked name. Sound by
  construction, for the reason in section 2.
- The home's live-written state as a class of its own, checked by its own integrity. v18's
  two-class table could not save a home at all; a third class with a named check is the
  right answer and the design says why.
- The gate. It closes y2 from the daemon's side whatever a disk says of itself.
- seal-freeze-2. Holding the freeze to runs, with W7 rewritten, is what y3 asked.
- Run 27 reported as deciding nothing, and host-pace for why. The copy order stays open on
  evidence, not on preference.
- "The start after an unseal is the daemon's to finish": found live, fixed, seen after,
  and what is not established is said.

**2026-12-06 verdict on v19 (`docs/design/workspace.md` at commit `ae2c7b5`): does not pass; 0 open blocker, 2 open major, 7 open minor.**

## Review of v20 (round 19)

Reviewed: `docs/design/workspace.md` at `93c6c0a` (v20), as the diff `ae2c7b5..93c6c0a`;
`docs/decisions.md` from capture-one-take to data-line-says-when; the code at `8030997` by
`git show` (`src/sandbox.ts`, `src/workspace-server.ts`, `src/cli.ts`, `src/docker.ts`,
`mcp/server.ts`, `mcp/changes.ts`, `mcp/ship.ts`). Nothing run, no slot taken.
`test/reports/seal-freeze-live.json` was not opened by me: what I say of the three runs is
the design's account of it, which reads as careful. `src/isolation.ts` `guardAtStart` and
`src/hosts.ts` were read by their callers only.

**Verdict: does not pass. One major, and it is new ground, not round 18's.** Every finding
of round 18 is closed in the code. The major is in the rule the coordinator asked about
third: the daemon's record of "verified" outlives things it should not, and a ship can go
by a pass that a later check of the same tree contradicted.

### 1. The round-18 findings

| | Round 18 | At v20, by the code at `8030997` |
|---|---|---|
| a1 | a teardown capture read as vouched on a stale manifest or after a write past the mark | **Closed.** The after-check removes the manifest and its mark from the source whatever its answer (`wholeAfterShell`, `src/sandbox.ts:1938-1942`). A capture's check requires a closed manifest whose first line is `save <this sandbox> capture`, then each vouched tree with a file newer than the mark is a crash image for that tree, and a tree the manifest does not name counts as one (`captureCheckShell`, `:1980-1997`). No source named by the platform: a crash image. The design says what is and is not detected in plain words. |
| a2 | forks copied from the first fork had no check on their source | **Closed.** Together is the default (`forkOrder`, `:2089`); every fork waits on the base's one check (`:2846-2847`; the check, `:2992-2999`). In the chain the first fork's trees are checked after the last sibling is answered and a sibling waits on it (`:2852-2864`); a first fork that fails resolves the check as failed (`:2918-2922`). |
| b1 | not every copy comes up `preparing` | **Closed**, with the defect the design names: the daemon writes its id at its first start on a disk that names none (`src/workspace-server.ts:572-589`), and the write's failure is swallowed (`:585-587`). |
| b2 | the undecidable case read as fresh | **Closed** (`:394`: `unknown`; the claims stand). |
| b3 | the freeze's tests read the starting plan | **Closed** (`current.plan`, `src/cli.ts:936-940`). |
| b4 | parents unread | **Closed**: `5243c5d` and the others are placed, and the list of commits read is given. |
| b5 | "two classes, no third" | **Closed**: three columns. |
| b6 | a failed rename left neither | **Closed** (`nameChecked`, `src/sandbox.ts:2055-2082`): aside, rename, then delete; put back on failure. One dependence on the platform's words (d2). |
| b7 | marks | **Closed**: "not slower in ten edits, once"; the platform's copy stays `[reported]` with what was and was not read. |

### 2. The five questions

**(1) fork-copies-together, as built in `396f892`: sound.** One source, sealed; made still,
synced and given its manifest before any copy is asked for; one after-check when the last
copy is answered (`copies = labels.length`, counted down once a fork, in a `finally`, so a
fork that fails still counts); the unseal only after it; every fork handed over only on it;
a failed check destroys all n. Under the freeze the check's "no workload container
running" holds because paused is not running. I found no path by which a fork is handed
over without the base's answer. The chain's second check is sound for what it claims (the
first fork's vouched trees against the inherited mark) and the design says what it does
not cover (the first fork's stores; a change that leaves no newer file); behind a switch
that is the right place for it. The cost is honestly stated as two single samples on the
stopping seal. One thing to write down: a request the platform never answered is counted
as taken after its 5 s look (`:2620-2640` region), so the after-check can run while the
platform is still making a copy nobody will be handed. That copy is never handed over, so
the rule holds; it is a sandbox left behind, and the sweep should count them.

**(2) seal-freeze-3: enough to decide, not yet enough to say it is shown; d1.**

**(3) "Verified" has one authority: the authority is right, and its record has three holes;
c1 (major).**

**(4) ship-confirmation-one-rule: what is merged is the verified tree and nothing else, by
the code.** The record's commit is what is pushed (`mcp/server.ts:2631-2633`); the merge is
predicted against the target as fetched and refused unless the merged tree is the verified
tree (`predictMerge`, `mayMerge`, `mcp/ship.ts:691-695`); the site's merge is pinned to
the verified commit (`--match-head-commit`, `:722`); a target that moved after the
prediction refuses (`:712`). `confirm` is now always true (`shipConfirmation`,
`mcp/server.ts:2594-2598`), which is the decision, and it changes who is asked and nothing
about what is merged. A relayed ship reads the same record by the same function. So the
rule is correct for what is merged **given a record that is right**, and c1 is where it
may not be. The design's 6.5 says in one place that the result "names" a host's
approve-without-showing setting and in another that the sentence "is still to be built";
keep the second.

**(5) What must be seen live, beyond round 18's two.** By the rule I gave then (this side's
own logic may stand on its unit test; a claim about a real sandbox or the platform may
not):

| Unit only in v20 | Needs a live leg | Why |
|---|---|---|
| guard-at-start, its retry, `/state.guard` | **yes** (round 18's, owed again) | rebuilt after the one run that saw the gate; `nft` in a sandbox |
| a capture read as a crash image | **yes** (round 18's) | what a real capture's disk holds |
| the freeze taken as the default, no switch | **yes** | every fork and save now takes a path no run has taken (d1) |
| every check of a sandbox run by its daemon, from the laptop | **yes** | it is now the only path of `railway_check` from outside, against a real daemon and a real relay; door B's green ship was before it |
| `nameChecked`, the success path | **yes, once** | it reads the platform's own words for "no such save" (d2); every named save goes through it |
| a check answered from the record | after c1 | the rule changes |
| a merge by a relayed ship | owed to W23, not to a pass | the change is `confirm` returning true; W23's leg was unrun at v16 too |
| the data read as `unknown`; the first-start id; the unchecked save's failure paths; `nameChecked`'s failure paths; the chain's second check | no | pure, or behind a switch |

None of these rows is a major by itself: v20 marks every one as unit only, in a list near
its top that I checked against the body and found complete.

### Major

**c1. 6.5, "the daemon's record is the one authority": the record survives a failed check,
answers for things it did not see, and travels to a copy without saying whose it is.**

*Evidence, by code; not run.* The record is one file, `verified.json` in the daemon's
state directory. It is written only when a check the daemon ran passes
(`recordVerified`, `src/workspace-server.ts:2111-2119`; called at `:2297`). It is changed
in one other place: an apply's settle and a seal drop the check's own answer and keep the
generation, commit and tree (`forgetCheck`, `:2100-2109`; `:825`, `:1103`). Nothing removes
it.

1. **A check that fails does not withdraw an earlier pass of the same tree.** Check at
   generation 5: pass, recorded. Nothing is edited. A service then dies, or a command
   changes the data, and a check with `fresh=true` fails. The record still says verified at
   generation 5, the head and tree are the same, the workspace is clean, so `notShippable`
   finds nothing (`mcp/server.ts:2609-2610`) and ship pushes and, with `merge=true`,
   merges. The authority's last word on that tree was "failed" and the ship goes by the
   word before it. This is the "ship that can go by a stale record" the coordinator asked
   for.
2. **A repeated check is answered from the record after things a probe would see.**
   `checkFromRecord` (`:2088-2094`) asks only: same generation, applied, same commit and
   tree; and the caller (`:2291`) adds: no command in this request. Not asked: whether a
   command ran in an earlier request (a migration, a `DELETE`, anything that writes only
   to a store changes neither generation nor tree); whether a container of the workload
   died, was restarted by the supervisor, or is down now. So after a crash the agent's
   check answers "NOT RUN AGAIN ... verified at <time>" with a service down. The words are
   honest about not having run, and an agent that reads them closely can ask with
   `fresh=true`; but a check is how an agent asks whether the thing works now, and
   decision check-at-generation counts "the agent was told the api crashed" only on a real
   crash result, which this path cannot give.
3. **The record does not name its sandbox, and every copy carries it.** A fork, a start
   from a named save and a resume inherit `verified.json` with the disk. A seal drops the
   check's answer first, so a copy's first check is a real run; the generation, commit and
   tree stay, and a ship from a copy in which no check ever ran passes on the source's
   record. For a fork that is the same tree on a copy of the data and arguably what a
   person means. For a resume onto fresh data it is a tree verified on other rows, and
   data-line-says-when's "a ship says what rows the verified check ran on" will name this
   sandbox's rows, on which nothing ran. "Every check of a sandbox is run by that
   sandbox's daemon" is then not true of the record a copy holds.

*To close.* The rule needs three sentences, and the code about as many lines. **The record
is the last check's, not the last pass's**: a check that fails at a commit and tree
withdraws the record for them, and ship says "the last check of this tree failed at
<time>". **The record answers a repeated check only while nothing a probe could see has
happened since it**: no command ended, no workload container died, started or was
restarted, the health the daemon already follows unchanged; otherwise the check runs. **The
record names the sandbox whose daemon ran the check**: on a copy it is read as the
source's, said as such ("verified in <source> at <time>; no check has run here"), and
whether a ship may go on it is decided, per kind of copy, in 6.5.

### Minors

**d1. seal-freeze-3 against seal-freeze-2's own conditions.** Was it enough to flip? For
the data, yes: three runs with rows, checksums, the Redis key and the bucket's object equal
on the base before, the base after and each copy is the evidence the question needed, and
the stop remains one variable away. As a statement that the conditions were met, not
quite, and the design half says so:
- condition 1 asked for `git fsck`; "it is not in the report's record of this run";
- condition 2 asked for the machine's processes restarted with the workload frozen. The
  platform would not restart them, which is a fact about the platform and well recorded.
  What it leaves unshown is the case that can happen: Docker gone or a container dead
  while the lock says frozen, where the unseal finds nothing to thaw and must start the
  services (`thawWorkload`'s `missing`; unit only);
- all three were driven by hand with `RLOCAL_SEAL=freeze` set. `sealKindOf` as the default
  and the client's `sealAsked` and `sealTook` have not run;
- one prepare's container step timed out at 10 s on a frozen workload and nobody knows
  why.

**What the first default-freeze sweep must show**, each in its report: (i) no `RLOCAL_SEAL`
in the daemon's or the client's environment, and the seal's reply says frozen and not
`fellBack`, per pass; (ii) the base's after-check ok with the workload paused, and no fork
refused; (iii) in every fork: Postgres's log says it recovered and the redo was empty, a
marker row written immediately before the seal is there, rows and checksums equal the
base's at the seal, the Redis key and the bucket's object equal, `rlocal check` n of n;
(iv) W7's leg as written, a loop writing rows and files until the seal, the fork's last
row matching its last file; (v) `git fsck --full` and `git status` in the base after and
in each fork; (vi) the base after the unseal: the same container processes (start times
unchanged), 200 at its address, the time from unseal to the barrier, and how long it was
sealed for n forks, with pace and steal; (vii) the `stop` pass on the same base, at like
pace, for the comparison; (viii) at the end a teardown of a fork and of the base, the
prepare's container step timed and its manifest written; (ix) once, live: a container
killed while frozen, then the unseal, services started and data equal; (x) once, live: a
service with a volume that is not a store, and the reply says it fell back. Until (i) to
(vi) are in, W7's freeze leg is "seen by hand behind the old switch", as v20 says.

**d2. `nameChecked` decides "nothing under the name" by the platform's words**
(`/not found/i`, `src/sandbox.ts:2062`). If the platform says it another way, the first
save of any new name throws "could not be moved aside" and no named save can be made. The
design says the success path has not been seen live since `396f892`. One run closes it;
until then the row in section 10 should say the rule rests on that string.

**d3. 16.2, "Ship", hosted home, last cell.** It still opens "A way to ask that fails
closed" and proposes "a ship tool for which 'cannot ask' is a refusal to merge". Under
ship-confirmation-one-rule nothing asks, so that is no longer what is lacking. What the
cell should say: *what is lacking is a way for the hosted server to know that a ship call
was made from a person's agent host at all. `localRunAnswer` returning accepted when the
client cannot show a question (`mcp/tools/localAgent.ts:85`) is consistent with the rule
where a person's host approved the call, and it is the same answer for a caller with no
person in it (a cloud agent, a scheduled run, a token used by a script), for whom nothing
confirmed. Needed: the hosted ship tool refuses `merge=true` for a caller it cannot place
in a person's host and returns the pull request's address, and its result for the others
says "merged on your host's approval of this call". Whether Backboard can tell the two
apart is `[unknown]`.* The rest of the cell (`manage-pr` for editors and for a sandbox,
the merge prediction) stands. The middle cell already says this; the two should agree.
`16.3`'s `railway_ship` row still ends "A person who can be asked, before a merge".

**d4. Two defects v20 lists as "being fixed" are open in the design until they are.** The
guard installed at the daemon's start lets through the hosts of the plan the daemon
started with (`first.plan.attached`, `src/cli.ts:875` and `:987`), so a host attached by a
later edit is cut off until an apply installs the guard again: the error is on the closed
side, and it is b3 again in another place. And the first-start write of the sandbox's id
swallows its failure (b1). Both are stated honestly. Say for each which invariant is
weaker meanwhile (W6's "every copy").

### What stands

- capture-one-take, and the paragraph "why a save is sound, in one sentence, and where that
  argument has nothing to stand on". That is the rule and its limit in the right order.
- fork-copies-together decided on correctness, with speed owed to a sweep and not traded.
  It also removed the open question v17 to v19 carried.
- "There is no route by which anything tells the daemon what passed", with the route that
  was built and removed named. c1 is about what the daemon keeps, not about who may write.
- The three platform facts the freeze's runs found (a FAILED sandbox keeps no capture; a
  dead guest stays RUNNING; a teardown capture does not carry the mounted volume), said as
  the platform's and placed in 16.7.
- The list near the top of what is unit only where a reader would expect it seen. It is
  complete against the body, and nothing in it is rounded up.

**2026-12-06 verdict on v20 (`docs/design/workspace.md` at commit `93c6c0a`): does not pass; 0 open blocker, 1 open major, 4 open minor.**

## Review of v21 (round 20)

**Reviewed**: `docs/design/workspace.md` at commit `c3f5617` (v21, with its "further pass"),
by its diff against v20 (`git diff 93c6c0a c3f5617`, read whole) and the sections it
changes. `docs/decisions.md` from verified-is-the-last-check to the end, read whole. Code
read by `git show` at `c3f5617` (HEAD; no commit after it touches `src/`, `mcp/` or the
design): `src/workspace-server.ts` (the record: `:228-240`, `:836-864`, `:1132-1140`,
`:1880-1895`, `:2095-2240`, `:2380-2410`; the first-start naming, `:595-606`),
`src/docker.ts:545-575` and `:668-673`, `:729`, `src/cli.ts:872-880`, `:940-952`,
`:988-1000`, `:1013-1020`, `src/sandbox.ts:2040-2095` and `:2832-2850`,
`src/raildev.ts:490-500`, `mcp/changes.ts` whole, `mcp/server.ts:2466-2575` and
`:2650-2712`, `:2736-2742`. The design's own line citations were checked at the commit it
names for them (`442f324`) and hold there; the lines below are HEAD's. In the platform's
monorepo, read only, at `6f6c85bcf0`: `routes/mcp/tools/createMcpTool.ts:1036-1066` and
`routes/mcp/index.ts:916-928`. Of the harness: `test/harness/sweep-facts.ts:60-130` and
`test/harness/workspace.ts:612-624` and its line `:324`, no more. Of the reports:
`test/reports/s4-door-a.json`'s head and two strings in it, and the ancestry of its tree.
**Not read**: `f1edae3` and `90eadb8` beyond the design's account of them; `mcp/ship.ts`;
the harness line by line; the other reports ("17 of 17" is the coordinator's word, not
checked here). **Run**: nothing. No test, no sandbox, no slot.

**Verdict: v21 passes.** c1 is closed in all three holes by the code. What is left of it
is four narrower places, each a minor: none lets a tree merge that the sandbox's own daemon
did not verify by a real run. d1 to d4 are closed. The runs that are owed are conditions on
the pass, listed at the end with what each would reopen.

### c1, hole by hole

| Hole | Closed? | By what, at `c3f5617` |
|---|---|---|
| (a) a failed check withdraws the pass, and ship refuses | **Closed** | Every real run writes the record, pass or fail: `recordCheck`, `src/workspace-server.ts:2220-2225`, called at `:2406` for every run that is not answered from the record. A pass that cannot stand (the build had failed, or the tree moved while it ran) is written as a failure (`stands`, `:2405`). `verified()` returns nothing for a failed record (`:2108`); `/state` and `/git` then carry `lastCheckFailed` and no `verified` (`verifiedState`, `:2118-2124`; `/git` at `:2039`). In the tools `verifiedForShip` takes only `changes.verified` when the sandbox answered (`mcp/changes.ts:127-131`), `notShippable` says the daemon's reason first (`mcp/server.ts:2560-2562`; the sentence, `mcp/changes.ts:69-76`), and ship returns before any export or push (`mcp/server.ts:2666-2672`). Residue: e1, e3. |
| (b) the record answers a repeat only while nothing happened | **Closed, as far as the daemon can know** | `checkFromRecord`, `src/workspace-server.ts:2157-2175`: own record, with the check's answer, not failed, the same generation and applied (`:2159`); the same commit and tree (`:2161`); no `/run` command with a `status` or `pid` file at or after the record's time, nor one running (`commandSince`, `:2182-2198`; the wrapper writes `status` only at the end and `pid` at the start, `:2351-2355`, so started, ended and running are all three covered); no agent host registered and alive (`:2168`; `host()`, `:1880-1888`); the supervisor saw no death, start or removal since (`changedSince`, `src/docker.ts:671-673`, set at `:729`), and then Docker is asked all the same, because the supervisor's "nothing" is `undefined` and `??` goes on (`src/cli.ts:950`): any container restarting, dead or paused, any with a health check that is not `healthy`, any that ended other than with 0, any started or finished at or after the record's time (`workloadChangedSince`, `src/docker.ts:551-570`). Docker not answering, or the record's time unreadable, is a real run (`:2163-2167`, `:2171-2173`; `docker.ts:553`, `:557`). A command in the same request, `again`, a failed or timed-out build: real run (`:2397`). An apply and a seal drop the check's answer (`forgetCheck` at `:860`, `:1138`). `/run` is the daemon's only route that runs a command (the routes read by name). Residue: e2. |
| (c) the record names its sandbox; on a copy no ship goes | **Closed** | The record carries the daemon's sandbox id (`:2223`); `ownRecord` compares it with this daemon's (`:2127-2129`; the id is `RAILWAY_SANDBOX_ID`, `src/cli.ts:884`). On any other sandbox `verified()` is nothing (`:2108`), no check is answered from it (`:2159`), `/git` says `verifiedInSource` for a source's pass and nothing for a source's failure (`:2121`), and ship refuses with "is a copy ... run railway_check in this sandbox first" (`mcp/changes.ts:74-75` through `notShippable`). The first real check on the copy writes the copy's own record. The laptop's file is keyed by the sandbox's id and refused when its `sandbox` field differs (`mcp/server.ts:2534`, `:2550-2553`), so a copy does not read its source's file either. A record written before `a57422b` names nobody and is read as a source's inside any sandbox: one more real check. |

### The stated limit

**Acceptable as a limit, and only as one that is stated at its true width.** Why it is
acceptable: what ship claims is about a tree, and that claim holds whatever was done to the
data. The commit and tree that merge are the ones a real run by this sandbox's daemon
passed on; a moved head or an uncommitted change refuses (`notShippable`,
`mcp/server.ts:2565`); the merge is tied to the commit. The limit touches one thing only: a
check asked again may be answered "NOT RUN AGAIN, verified at <time>" about data that has
since been changed by something the daemon cannot see. The answer says it was not run and
when it was; `fresh=true` runs it; through door A it always runs. The alternative, a real
run every time, gives up the reason the record was built, which is measured. I would not
hold a design to seeing what no process in its position can see.

But v21 states the limit narrower than the code leaves it. That is e2 below: three more
ways the data can change unseen, none of them "a command run by hand where no host is
registered". The limit is acceptable with those named.

### d1 to d4

| | Closed? | By what |
|---|---|---|
| d1 | **Closed** | 4.4 no longer says the three runs met seal-freeze-2's conditions: it says which they missed, calls the default "decided, not shown", and names the ten things and who runs each. W7 says the same. That is the finding answered. One wording in it is e4. |
| d2 | **Closed** | `nameChecked` asks the platform's list first (`src/sandbox.ts:2068`; `templateExists`, `src/raildev.ts:497-500`, an exact match on the key); not knowing renames nothing and says so. The one string left (`Sandbox checkpoint not found`, `:2075`) is read only for a save that was listed and is gone at its rename aside, and reading it wrong there fails the save with the earlier one in place. The design says the first live success is owed, which is true. |
| d3 | **Closed** | 16.2's cell, 16.3's row and 6.5 now say one thing: a hosted ship's merge takes Backboard's gate for a destructive tool, decided and not built. The passage the cell quotes is there as quoted (`createMcpTool.ts:1047-1061` at `6f6c85bcf0`: asked when the client can be, an agent principal asked and failing closed, an editor that cannot be asked left to its own prompt), and `authMethod` is the four values the cell lists (`index.ts:920-926`). The cell names the gap this leaves (a token used by a script with no host meets no prompt) as Backboard's for every destructive tool and marks it `[unknown]`. 6.5 no longer says the result "names" a setting it does not name. |
| d4 | **Closed** | The guard is asked for `current.plan.attached` at the daemon's start and in ready's step 2 (`src/cli.ts:877`, `:993`). The first-start write keeps its failure, says it in `/state.manifestUnnamed`, and is tried again at every settle (`nameManifest`, `src/workspace-server.ts:845-855`, `:858`; `/state` at `:1064`). The design says what is weaker while it is set and that neither fix has been seen live. |

### Findings

**Major**: none.

**Minor**

**e1. A withdrawn pass can still ship from the laptop's copy.** The copy is written and
removed only by a `railway_check` or a `railway_ship` asked from this laptop while the
daemon answers (`mcp/server.ts:2507-2512`, `:2668`). A check that fails when asked from
inside (door A), or by any other caller, does not touch it. If `/git` then does not answer
within its 30 s at the ship (`changesOf(...).catch(() => undefined)`, `:2665`),
`verifiedForShip` returns the file (`mcp/changes.ts:128`), `notShippable` has no `now` to
compare with, and the ship goes on, `merge=true` included, wherever the commit is already
in the person's repository or the export still completes. The result says the record was
read from this machine's copy. So 6.5's sentence "a withdrawn pass does not live on in the
checkout" is true only of failures this laptop asked for. This is round 19's accepted
file-copy path meeting the new rule, and what merges is still a tree a daemon-run check
passed, which is why it is not a major. *To close*: either a ship that reads the file does
not merge (it pushes and opens the pull request, and says why), or the sentence is cut to
what holds and the case is added to 9's table.

**e2. The limit is wider than its sentence.** By the code the record also answers a repeat
after each of these, and v21 names none of them:
1. *A host that was there and is gone.* `host()` is "registered and alive now"
   (`src/workspace-server.ts:1880-1888`, used at `:2168`), not "since the record". The
   agent in the sandbox checks (a real run, the record written), runs a command in its own
   shell, and its host exits; the next check from the laptop is answered from the record.
   `host.json` keeps its registration time, which is before the record's, so nothing on
   disk says a host was alive after it.
2. *A request through the sandbox's address.* A POST to the app that writes or deletes rows
   is no command. The router counts requests and the record does not ask it.
3. *A container removed while no daemon watched.* `workloadChangedSince` reads only
   containers that exist (`docker ps -a`), and none at all is "no change"
   (`src/docker.ts:555`). The decision's words are "every followed service is healthy
   now"; the code's are "every container that exists is". With a supervisor alive a removal
   is an event; the gap is a removal between two daemons with no apply after it.
*To close*: name the three in 6.5's limit and in 9's row, or close the first cheaply (a
host's exit or deregistration leaves a time the record is compared with). The second is
the product's normal use and I would state it, not chase it.

**e3. A failure that cannot be written leaves the pass.** `writeVerified` swallows its
error (`src/workspace-server.ts:2211-2217`, an empty `catch`), so a failed check whose
record cannot be written (a full disk, which is also a way to fail a check) leaves the
earlier pass standing and ship goes. A check that throws writes nothing either
(`:2402`). It is d4's fault in another place. *To close*: when a failure cannot be written
the record is removed, and if that fails too `/state` says so, as `manifestUnnamed` does.

**e4. "The harness records and checks its six" is more than was read.** The design says it
read the harness by name and header. Two things by line: the redo is "recorded and not
judged" (`test/harness/sweep-facts.ts:69-70`, `:76-77`), while condition 3 and W7 ask that
"the redo was empty"; and the marker at the seal that I found is a file written by `/edit`
(`test/harness/workspace.ts:324-325`), where condition 3 says a marker row (I did not read
further for a row). *To close*: whoever calls seal-freeze-3 shown reads the redo field and
the marker in the report themselves; 4.4 says "records" where the harness does not judge.

### Which runs the pass waits for

**None.** v21 passes as a design, because every one of these is marked as not run where it
is claimed, and the marks are true: I found no sentence in v21 that rounds a unit test up
to a sighting. The two live sightings it does claim are on a tree before `a57422b`
(`15868ff`; `a57422b`, `442f324`, `41e0b34` and `362b526` are not its ancestors), and v21
says so.

The conditions, and what each reopens if it fails:

| Owed | If it fails |
|---|---|
| The first default-freeze sweep, conditions 1, 2, 3, 5, 6, 7 (the headline sweep now running) | A fork refused, a store unequal, Postgres not recovered or a redo that replayed, `fsck` failing, or the base's processes changed: the default goes back to the stop and W7's freeze leg is a **major** until it does. Until the six are in, the headline number is a number under a default that is decided and not shown, and must be published as that. |
| Conditions 4, 8, 9, 10 (the daemon owner's live slot) | 9 failing (a container killed while frozen, the unseal not starting it or data unequal) is a **major** on the freeze as default. 4, 8 and 10 failing are minors unless data differs. |
| The last-check rule live: a pass withdrawn by a failure; a ship refused on a fork, a start from a save and a resume; a real run forced by a command, a death, an unhealthy container and a registered host; one answer from the record | The copy legs rest on `RAILWAY_SANDBOX_ID` differing on every kind of copy, which only a live run shows for a resume. A ship let go on a copy, or after a failure, is c1 open again: **major**. |
| A check asked from the laptop and run by the daemon | Minor unless the record is not written. |
| `nameChecked`'s first live success | A first save of a new name failing is a **major** on named saves: every named save goes through it. |
| Guard-at-start and its retry, a host attached by an edit let through after a restart, `manifestUnnamed` said and cleared | A container started before the guard is verified is W6 open: **major**. |

These are the same legs as round 19's table, less the two seen once. None of them is new
ground: a failure in any is a defect in what is built, not a decision the design has left
unmade.

### What stands

- The three sentences of the record's rule in 6.5 are the code's, and the daemon's further
  choices listed under them each err toward a real run or toward no record, as said.
- The health is asked of Docker on every answer from the record, including when the
  supervisor saw nothing; the supervisor's time is when it handled the event, which is
  never earlier than the event.
- A copy cannot ship on its source's pass by either path: not by the daemon's word and not
  by the laptop's file.
- The note under round 19's first question is kept and true: an unanswered fork request is
  looked for once after 5 s and adopted if found (`src/sandbox.ts:2838-2846`), and
  otherwise counted as taken; the copy is a sandbox left behind and the sweep counts it.
- hosted-ship-follows-destructive-rule is an honest decision: it takes no rule of its own,
  names the one caller no gate places, and builds nothing yet.
- The list of what is owed, at the top and in section 10, is complete against the body.

**2026-12-06 verdict on v21 (`docs/design/workspace.md` at commit `c3f5617`): passes; 0 open blocker, 0 open major, 4 open minor.**

## Review of v21 as it stands after the build (round 21)

By a reviewer who wrote neither the design nor the earlier rounds.

**Reviewed**: `docs/design/workspace.md` at commit
`e1b4216ce4c863086933244fb2eeb2046cdffc08` (still titled v21). Round 20's pass was
recorded against `c3f5617`; the file has changed once since (`e1b4216`, 16 lines added and
one heading changed, all in section 1), and 211 commits of code, harnesses and decisions
have landed on main beside it.

**Read whole**: the diff `c3f5617..e1b4216` of the design; the design's lines 1-120 (the
status and the round 19 and 18 tables), 695-1100 (words, sections 1 to 4.2's start),
2029-2050, 3478-3492 and 4105-4600 (sections 8 to 14: the nine stories, what changes by
layer, failure handling, the invariants, the build order); `docs/decisions.md` lines 70 to
93, lines 85 to 93 word for word; `docs/DIRECTIVES.md` 7 to 7e; this file's "Sources" and
round 20. **Read by search, not whole**: the rest of the design (sections 4.2 to 7, 15,
16), for the words the later decisions turn on ("dev server", "dev command", "production
image", "restarts on edit", "destroying", "follower", `treeDifference`, `shipChanges`,
`RLOCAL_WORKSPACE`). Those sections are byte-identical to what round 20 passed, so what is
judged of them here is only whether they are still true. **Code read, at main `58da6bd`**:
`src/sandbox.ts:232`, `:598-615`, `:987`, `:4200-4231`, `:4275-4279`; `src/seed.ts:79-92`;
`src/dev-mode.ts:1-25`; `src/workspace-server.ts:345-358`, `:710-775` (the comments);
`src/apply-client.ts:45-58`; `src/watch.ts:1-30`, `:680-690`; `src/state-feed.ts:1573`;
`mcp/remote.ts:42-46`, `:99`; `docs/ARCHITECTURE.md:954`, `:951`, `:344`, `:363`. In the
platform's monorepo at `6f6c85bcf0`: `packages/frontend/src/routes/sandboxes[.]md.ts:63`,
`:88-93`, `:106`; `packages/backboard/src/controllers/sandboxes/CLAUDE.md:320`. **Run**:
nothing. No test, no sandbox. **Web sources: not re-fetched**, none of the seven.

**Verdict: does not pass as the design of what is now built.** The one change to the file
is true and harmless. What fails is everything the file did not change: two things the
design states as its model are no longer the model, by recorded decisions and by the code.
Round 20's pass of `c3f5617` stands as history; it was a pass of a design for a system in
which every edit builds an image and the workspace path is being built beside the old one.
Neither is so now.

### The change since `c3f5617` (section 1, "What is known: the research")

| Claim added | Checked against | Finding |
|---|---|---|
| The heading names section 1 as the research | the section | True: it is the survey of the two patterns, the platform's measured paths and the code read. Nothing else in the design refers to the old heading by its words. |
| "Sources for the paragraph above, as the first review listed them" (seven links) | this file, "Sources" (lines 472-486) | True. The seven are character for character seven of that list's eleven. The four left out (Vercel private repositories, E2B, Modal, Daytona) are not cited in the paragraph, so leaving them out is right. |
| "by that review's own note it read LangChain, Deep Agents, Docker and Vercel's fork directly and the rest through search summaries" | this file, lines 485-486 | True, and it is the honest thing to say: of the seven, OpenAI, Cloudflare and Fly.io are named there as read through search summaries. So the paragraph's "Cloudflare's tutorial and Fly.io's write-up do too" and "OpenAI's sandbox agents keep it outside" rest on summaries, and the design now says so. I did not re-fetch any of them and do not vouch for what they say. |
| "Railway's own use is read in the monorepo, not on the web: the quick start quoted above" | `sandboxes[.]md.ts:93`, `:63` at `6f6c85bcf0` | True. Line 93 is the quoted command exactly; line 63 reads "Clone, install, and sign agents in once. Checkpoint the result, then boot or fork copies per attempt", of which the design quotes the middle. |
| "A disk fork ... restarts the machine; processes are not copied (`controllers/sandboxes/CLAUDE.md`)" (unchanged, now under the sources) | `CLAUDE.md:320` | True for Railway's: "This clones the **filesystem**, not live processes/memory (fresh boot ...)". Vercel's half is a web source: not re-fetched. |
| "directive 7b rules it out. Directive 7c: both patterns are supported, seamlessly" (unchanged) | `docs/DIRECTIVES.md:67-80` | True, in the directives' words. |
| "and the findings under 'Read in the code' below" | design line 761 | The list is there under those words. |

Contradictions with the rest of the design or with `docs/decisions.md` from
workspace-is-the-only-path to the end: **none in the added text.** It claims nothing the
local sources do not say. One thing it leaves as it was: "Editing locally and syncing in
(Okteto and others)" has no source in the list and none in the first review's (g6).

### Stale against what was built

Every row is the design saying one thing and a decision or the code saying another.

| | The design says | Where | Now | Where |
|---|---|---|---|---|
| f1 | Every change is built: "Builds follow the latest generation"; "`applied` is the newest generation whose build finished and whose containers run"; S1's beat "The edit is built: the same build of the touched service: real"; the agent waits "R + the build's remaining time"; S3 "a build fails", "per round: R or 2R plus the real build"; S5 "about 3R per attempt plus builds"; S8 "under 20 ms plus the build"; identical in every story: "the generation each edit produces and the build that follows it" | `workspace.md:829`, `:1078-1082`, `:4170`, `:4171`, `:4197`, `:4199`, `:4226`, `:4264`, `:4149` | "an edit does not build an image": a service with a dev command runs it from the production image built once, with the workspace mounted; one without is restarted on the mount; lockfiles, the Dockerfile and the definition alone force a build. Built and merged (`0805693`). | `decisions.md:89`; `src/dev-mode.ts:1-5`; `docs/ARCHITECTURE.md:344` |
| f2 | Nothing about which image a check, a save, a fork or a ship runs on; "verified" is the last check's answer and no more | `workspace.md:45`, 6.5 (`:3392` on), S4 `:4210` | "before any of them the daemon puts every service on the production image of the current generation, and `verified` is written only then and names that"; "live" is never "verified" | `decisions.md:89`; `src/workspace-server.ts:348-352`, `:771-775`, `:264`; `docs/ARCHITECTURE.md:363` |
| f3 | Status has no per-service mode; the words "dev server", "restarts on edit", "production image", "dev command" occur nowhere in the file | the whole file, by search | `/state` says per service one of the three; the dev command is found from the source by `launch`, tried, and may be set by a daemon request | `decisions.md:90`, `:92`; `src/workspace-server.ts:345` |
| f4 | The stories' measures are sums of R and "the real build" | `workspace.md:4112-4136`, `:4174` | Each job is judged against a developer's own machine; "a measure defined by our own mechanism is a defect in the measure"; S1, S3, S5, S6, S7, S8, S9 each get a bar the design does not carry; S1's old measure is superseded by name | `decisions.md:91`, `:89` (last sentences) |
| f5 | The workspace path is "being built beside the old one"; the old upload "is deleted in step 12"; the follower and the rest are "Deleted at build step 12 and not before"; "The new path is built beside the old one and chosen per sandbox at create by the harnesses until step 12" | `workspace.md:911-915`, `:4357-4359`, `:4531-4534`, `:4580-4584` | The workspace model is the only path; the old one is deleted on both sides and asking for it is refused in words | `decisions.md:85`; `src/sandbox.ts:598-603`, `:612-614`; `mcp/remote.ts:42-46` |
| f6 | "Not a git repository: The client makes one in the rlocal home from the directory's files, one root commit." A project in a subdirectory of its repository, and a repository with no commit, are not mentioned | `workspace.md:909` | Refused, in words: not a git repository, a subdirectory of one, a shallow clone, no commit. "nothing falls back" | `decisions.md:86`; `src/seed.ts:80`, `:83`, `:85`, `:91-92` |
| f7 | Target `railway` is not spoken of; the client is a stand-in that "talks to Backboard and to sandboxes" | `workspace.md:700-703` | Every sandbox command aimed at the production platform is refused before anything is read | `decisions.md:86`; `src/sandbox.ts:605-616` |
| f8 | "No fact about a sandbox is owned by a checkout"; "The checkout's sandbox, sync and template records and the MCP server's `target-<instance>.json` are deleted (build step 12)"; W13 | `workspace.md:844-845`, `:1009-1010`, `:4494`, `:4582` | The checkout's record names what runs (`sandbox.raildev.json`); a destroyed sandbox's record is moved to a list beside it as "destroying" and closed only when the platform no longer lists the sandbox; a call that names no target follows the checkout's record; the MCP target file is still written | `src/sandbox.ts:232`, `:4200-4231`, `:4275-4279`; `mcp/remote.ts:99`, `:133`; `decisions.md:83`; `docs/ARCHITECTURE.md:951` |
| f9 | S6: "after the sandbox is gone: the panel shows it destroyed" | `workspace.md:4238` | Between the platform's acknowledgement and its teardown rlocal's own word is "destroying", for minutes | `src/sandbox.ts:4278` |
| f10 | I8 "is restated as 'the agent has one home; the core does not depend on which'" | `workspace.md:4515-4517` | I8 is restated otherwise: through door B the loop stays on the person's machine and nothing sent in carries a secret file, a private key or the agent's configuration; through door A the agent runs inside by design | `decisions.md:87`; `docs/ARCHITECTURE.md:954` |
| f11 | Step 12 deletes, by name, `src/watch.ts`'s sandbox follower, `treeDifference`, `shipChanges` and every checkout record | `workspace.md:4357-4359`, `:4580-4583` | The deletion is called done (stage 3), and these names are still in the tree: `treeDifference` exported, `shipChanges` defined and called from the follower's sandbox arm, the follower file's header still describing the sandbox case | `src/sandbox.ts:987`; `src/state-feed.ts:1573`; `src/watch.ts:23-28`, `:688`, `:793` |
| f12 | "none of the ten has run" (the freeze's conditions); "The last version to pass review is v16"; "Status: v21, proposed" | `workspace.md:46`, `:3` | Six of the ten are recorded as shown; v21 passed round 20 (`99fea77`); the design is built and its old path deleted | `decisions.md:72`; this file, line 4871 |
| f13 | "a withdrawn pass does not live on in the checkout"; the record's limit as round 20's e2 found it too narrow | `workspace.md:3485-3487` | Decided and built since, and not carried: a ship from the file copy never merges; a host that exited, a removed container and an unwritable failure each stop the record answering | `decisions.md:70`, `:71` (`86f67a2`, `b4f28d7`) |

`docs/decisions.md` lines 70 to 93 are 24 decisions, every one made after the design's
last revision of substance (`c3f5617`). The design carries none of them. I judged the nine
from line 85 on and lines 70 to 72 and 83; lines 73 to 82 and 84 (the manifests per take,
the take's steps in the daemon, ready after a thaw, the resume's record, what a copy
vouches) were not laid against sections 4.4 and 5 line by line, and I would expect more
rows there.

### Findings

**Blocker**: none. Nothing in the design, followed today, would write production, lose
work or let an unverified tree merge; the code is ahead of the design in the safe
direction on each of those.

**Major**

**g1. The edit loop the design describes is not the one that is built or decided (f1 to
f4).** This is the centre of the subject, not an edge of it: row A2's design is "per job
S1..S9 what the user and agent do", and for S1, S3, S5 and S8 what the design says they
wait for (an image build per edit) is what edits-reach-a-dev-server was made to remove,
because the owner tried it and it was 12 to 25 s a save. A reader of this file learns a
loop that no longer exists, does not learn that "live" and "verified" are now two things
with a promotion between them, and does not learn that a check, a fork, a save and a ship
each put the services on the production image first. Core rule 2 and section 4.2 need the
two kinds of "applied" (reloaded by a dev server; running the production image); section
6.5 needs what `verified` names; section 8 needs each job's beats and its bar from
jobs-are-judged-against-a-laptop. W2, W19 and W22 are written in terms of builds and need
the same reading. *To close*: a revision that carries `decisions.md:89-92` into core rule
2, 4.2, 5.1 and 5.3 (what a fork and a save run on), 6.5, 7.2 (what an edit's result
says), section 8 per story, and the invariants.

**g2. The design still describes the old path as present and the workspace path as an
option, and promises a behaviour that is refused (f5 to f7).** 3.1's table says a
directory that is not a git repository gets a repository made for it; the decision and the
code refuse it. Section 13 is a plan whose step 12 has happened; 9.2 says "not before".
Nothing in the file says the model is the default, that there is no way back, or what is
refused where it cannot run. *To close*: 3.1's row and "One model, and no silent
regression" rewritten to no-workspace-means-refused; 9.2 and section 13 put in the past
tense with what was in fact deleted; target `railway` said once.

**Minor**

**g3. A checkout does hold facts about a sandbox (f8, f9).** Core rule 7 and W13 say none;
the code keeps the checkout's record, a "destroying" list beside it, and the MCP target
file, and no-target-follows-the-checkouts-sandbox makes a rule of the first. The
"destroying" rule itself is sound and is in `docs/ARCHITECTURE.md` as I5. *To close*: rule
7 and W13 say what a checkout holds and why it is a pointer and not the truth (the
platform is asked before a record is closed), or the records go as 3.3 says.

**g4. I8 is restated two ways (f10).** The design's sentence and the decision's are not
opposed, but only one is the invariant on record. *To close*: section 11's last paragraph
takes the decision's words.

**g5. The deletion named is wider than the deletion done (f11).** Either the design's list
is what step 12 owes and the tree still owes it, or the list is cut to what was deleted
and why the rest stays (the local target's follower). I did not trace whether the
follower's sandbox arm can still be reached; `f15b8d5` says a test pins where a follower
may start. This is as much a finding on the build as on the design.

**g6. The design's own standing is out of date (f12, f13), and one source is missing.**
Line 3 says the last version to pass is v16; line 46 says none of the ten conditions has
run; 6.5 keeps the sentences round 20's e1 to e3 found untrue or too narrow, which the
code has since made true or wide enough without the text following. "Okteto and others"
has no source.

**g7. Section 8 and section 13 contradict 5.1 on the fork's order** (not new; round 20
passed it and I count it because I read it). S2 says "one platform fork; unseal; two more
forks from the first", S9 "one fork under the seal, then eleven from it", step 9 "one
sealed fork and n−1 from it" (`workspace.md:4184`, `:4273`, `:4569-4570`); 5.1 says n copies of
the one sealed base, all under one seal (`:2036-2044`, fork-copies-together).

**g8. Round 20's e4 is as it was** (what the harness records against what it judges);
nothing in the file changed for it.

### What stands

- The root decision, the two doors, the six tools, work leaving by git, the fork as code
  and data together, the seal, the ready procedure and ship's rule are not touched by
  anything built since, as far as I read. The dev loop is a change to how a generation
  becomes live, not to where the code lives.
- The research section is true to the sources that can be checked here, and says plainly
  which of its web sources were read only in summary.
- agent-outside-is-door-b-only, no-workspace-means-refused, dev-command-is-found-not-asked
  and detection-is-launch contradict nothing in the added text.

### What would turn this

A v22 that closes g1 and g2, reviewed at its own commit. g3 to g8 need not all close for a
pass, but g3 and g4 are each one paragraph. No run is asked for by this round: every
finding is the text against decisions and code already on main.

**2026-12-07 verdict on v21 as it stands (`docs/design/workspace.md` at commit `e1b4216ce4c863086933244fb2eeb2046cdffc08`): does not pass; 0 open blocker, 2 open major, 6 open minor.**

## Review of v26 (round 22)

By a reviewer who wrote neither the design nor the earlier rounds. 2026-12-07.

**Reviewed**: `docs/design/workspace.md` at commit
`57268eb1b6309883526577dda95a685b6ece8f7b` (v26; local main). The design says it describes
main at `c8c85ed`; `c8c85ed..57268eb` changes that one file only (read: `git diff --stat`),
so the code read here is the code the design names. v22 to v25 were never reviewed; this
round judges v26 as it stands and does not judge them apart.

**Read whole, by me**: the status line and section 0 (lines 1 to 577); sections 2 and 3
(1377 to 1607); sections 8 to 14 and the current list of section 15 (4821 to 5450); round
21 of this file. **Read whole, by four helpers working from my reading of section 0, each
reporting line and sentence**: section 4 (1608 to 2673), section 5 (2674 to 3908), sections
6 and 7 (3909 to 4820, with 6.7's gate records 3, 4, 9 and 11 skimmed), section 16 and the
"Design review" tail (5653 to 6596). I opened the lines behind each of their findings that I
carry below as h2, and I did not re-read the rest of what they read. **Read by search only**:
the history of earlier rounds and "Words" (579 to 1286), section 1 (1287 to 1376), the older
lists of section 15 (5451 to 5652).

**Code read, at `57268eb`** (each by opening the file at the name): `src/sandbox.ts`
(`workspacePath`, `noWorkspaceRefusal`, `seedCheckedFirst` and its call before the create,
`stageSync`'s one call, `SANDBOX_SIZES`, `smallerAfterNoRoom`, `noRoomError`, the two nested
`try` blocks around `create(size)`, `forkResources`, `readSaved`, `stillThere`,
`destroyingName`, `recordCredentialNames`, `lacksCredentialNames`); `src/seed.ts`
(`seedable`, `submodules`; no LFS); `src/cli.ts` (`WATCH_REFUSED`, the refusal before
`loadForSandbox`, `shipChanges`' two calls, `stopFollowing`'s calls, `POST /plan` and
`handOver`, `applyMode`'s one call); `src/state-feed.ts` (`shipChanges`' early return,
`publicFeed`, `publicChanges`); `src/watch.ts` (`editInFlight`, `following`,
`stopFollowing`); `src/sync.ts` (its exports); `src/dev-mode.ts` (`ModeSaid`, `modesOf`,
`launchAt`, `readDevState`, `recordRejected`, `classifyEdit`, `Synced.how`, `syncEdit`'s
seven answers, `RELOAD_WAIT_MS`, `BROKEN_AFTER_MS`, `readsAsBroken`, `SYNC_STEP`,
`devTrialVerdict`, `DEV_TRIAL_MS`, `productionQuiet`); `src/dev-command.ts`; `src/launch.ts`;
`src/plan.ts` (`ServiceMode`, `forcesBuild`, `preDeployDue`); `src/compose.ts` (the dev
mount, `besideProject`, `renderBeside`, `predeployHolds`, `FULL_FEED_PREFIX`, `feedToken`,
`caddyfile`); `src/beside.ts` (`applyMode`, `besideUp`'s pre-deploy hold, `joinStores`,
`besideDown`); `src/build.ts` (`options.abort`); `src/apply-client.ts` (`takeDaemonLock`);
`src/applied-plan.ts`; `src/workspace-server.ts` (`VerifiedRecord`, `lookNamed`,
`productionRun`, `productionAbort`, `promote`, `endBeside`, the routes `/state`, `/run`,
`/edit`, `/dev`, `/seal`, `/take-check`, `editLive`, `EDIT_WAIT_MS`, the run beside a
failure and `notRunning`); `src/docker.ts` (`LOOKS`); `src/check.ts` (the row's `ms`);
`mcp/remote.ts` (`backendRefusal`, `targetFile`); `mcp/server.ts` (`VIEW_LOOK_MS`, the
status look, `STATE_FIRST_MS`, `STATE_LOOK_MS`, `stateBound`, `lookedBy`, `checkoutDiff`,
`onProduction`); `mcp/changes.ts` (`fileDiffers`, `PLAN_FILE_DIFFERS`); `mcp/pages.ts`
(`standingPages`); `mcp/app/canvas.html` (`dataset.asOf`). By a helper, read:
`mcp/ship.ts` (`ship`, `push`), `mcp/workspace.ts` (`editOutcome`, `wait: true`), the six
tools' registration in `mcp/server.ts`. **Figures read against** `docs/speed/loop.md`
("Dev mode" and its subsections, "A command in a service whose container has stopped", "A
check beside the dev servers, live", the S1 board, the bring-up section's head) and
`docs/speed/mcp.md` (its last section). **Run**: `node --test test/architecture.test.ts`,
20 of 20 pass. Nothing else: no other test, no sandbox, no Docker.

**Verdict: does not pass, on one finding.** Section 0 is, with that one exception, true to
the code where I opened it: of the claims I checked in 0.1 to 0.7 and 0.13, more than forty
by name, every one but the size fall-back of 0.5 is as the file says, and the figures I
laid against the speed files are there with who ran them. The centre of round 21 (g1, g2)
is answered. What fails is one paragraph of the governing section that says "built" of
something the code no longer does and "planned, not on main" of something that is on main,
repeated in sections 10 and 15. The rest is leftovers the in-place corrections missed.

### Round 21's findings

| | Then | Now |
|---|---|---|
| g1 | major: the edit loop described is not the one built | **Closed** by 0.2, 0.3 and the corrections in rule 2, 7.2, section 8, W2, W19, W22 (read). Two sentences in section 4 were missed (h2). |
| g2 | major: the old path as present; a refused behaviour promised | **Closed.** 0.1, 3.1's rows, 9.2 and section 13 (read); each refusal read in the code. |
| g3 | minor: a checkout holds facts | **Closed.** 0.7, rule 7, 3.3, W13; `readSaved`, `stillThere`, `destroyingName`, `targetFile` read. |
| g4 | minor: I8 two ways | **Closed** (section 11's last paragraph). |
| g5 | minor: deletion named wider than done | **Closed as a finding on the design**: 0.1 lists what is left and what is owed, and each is as it says (`treeDifference` and `editInFlight` have no caller in `src/` or `mcp/`; `shipChanges` returns at once on the workspace path). The dead code is still owed by the build. |
| g6 | minor: standing out of date | **Closed** for the status line; not for the "Design review" tail (h9). |
| g7 | minor: the fork's order | **Closed** in S2, S9 and step 9; one line of 5.1 still says "(one platform fork)" (h10). |
| g8 | minor: records against judges | Not re-checked. |

### Findings

**Blocker**: none. Nothing in the design, followed as written, writes production, loses
work or lets an unverified tree merge. The ship path is as 0.3 says (read, by a helper:
`mcp/ship.ts` `ship` refuses unless the verified commit is in the person's repository and
its tree equals the verified tree, and `push` sends that commit).

**Major**

**h1. 0.5's size fall-back is not what the code does, and what it calls planned is built**
(0.5, lines 306 to 315; section 10, line 5161; section 15, line 5413). The design, marked
**built** and "read for v23 in `src/sandbox.ts`, `sandboxUp`": "If the create still fails
... the sandbox is created with no size named, which is the platform's default; the person
is told 'using the default size'. ... So a sandbox of 1 vCPU can still exist by this path
... **planned**: to ask for small first before settling for the default. Not on main at
the commit this was written on." The code (read, `src/sandbox.ts`, the `catch` after the
second `create(size)`): `smallerAfterNoRoom(size)` gives the small size when what was asked
is larger, that is asked once, and if it fails too the start ends with `noRoomError` ("No
sandbox could be made at a size rlocal runs on ... Nothing smaller was asked for: rlocal
does not run on 1 vCPU"). A start that asked for small and found no room fails at once. The
platform's default is asked for only by name (`RLOCAL_SANDBOX_SIZE=default`). The words
"using the default size" are nowhere in `src/` or `mcp/` (search). The change is `32d7dec`,
an ancestor of `c8c85ed` (read: `git merge-base --is-ancestor`). Why it is major and not a
slip: it is in the section that governs, under a mark that means "read in the code at
`c8c85ed`"; it is said three times; it tells a reader that the one-CPU case of 0.3 is
reached by ordinary shortage, which it is not; and it leaves out a failure a person can now
meet, a start refused for lack of room with what to do. *To close*: 0.5 says what the code
does (once more after a failed boot; then small once; then a refusal in words; the default
only by name) and drops "planned"; section 10's row and section 15's line follow; 0.3's
"unknown: the set on one vCPU" says when one CPU can occur at all.

**Minor**

**h2. Two sentences of section 4 still state the model v25 withdrew, and the status line
says none does.** Line 3: "each sentence elsewhere that said a check or a seal switches the
services to the production image corrected in place". 4.2, lines 1685 to 1688, under a
"(v22)" mark: "Before a check or a seal the daemon puts every service on the production
image of the generation (`promote`, `src/workspace-server.ts`)". Read in code: `promote`
starts the set beside and changes no mode; the seal takes the set down and builds nothing.
4.4, lines 2218 to 2221: "the promotion before a check runs a service's pre-deploy step
again ... Holding it there is a proposal ... **planned**, not built"; 0.3 says it is built,
and it is (`src/beside.ts`, `besideUp` asks `predeployHolds` before each one-shot; read).
Minor only because section 0 is right and says it wins; 4.2 is where rule 2 sends the
reader for what "applied" means, so it should be the next thing corrected. *To close*: both
reworded to 0.3, and the status line's "each sentence" made true or softened.

**h3. Section 0 disagrees with itself about a fork.** 0.8, S2's bar: "A fork starts on what
was verified", which is jobs-are-judged-against-a-laptop's "a fork starts on the production
image"; 0.3 says "A fork starts in dev mode". 0.8, S2 and section 15 (line 5411): "not
measured in a fork"; 0.3's table has "First edit in the fork, and the next: 4.66 s, then
0.98 s" (`docs/speed/loop.md`, the second sitting; read). *To close*: S2's bar in 0.3's
words; "a migration in a fork: not measured; a source edit in a fork: 4.66 s then 0.98 s,
one sitting".

**h4. One worst case is understated against its own source.** 0.2: "1 to 1.5 s at worst on
a loaded host", citing `docs/speed/loop.md`, "Dev mode", 2 vCPU. The 2 vCPU rows there
(read) give maxima of 1627 and 1886 ms in one sitting and 761 and 753 ms in the other with
the first two api edits set aside; the section's main table was taken on a 1 vCPU small and
a medium. The medians (0.4 to 0.5 s) are as said. *To close*: the maxima as the file has
them, and which subsection.

**h5. The sums around section 8 and in 7.4 still carry the daemon's old share of an edit.**
Lines 4845 to 4848 and 4856 to 4858: "plus about 1.5 s in the daemon (7.4)", "about 21 s
with the daemon's edit", "about 1.5 s of each edit in it is the daemon's work, which is
being cut"; 7.4, lines 4778 to 4811, the same and "20R ... about 21 s for ten". 0.2 gives
0.4 to 0.5 s for the whole edit and 0.8 gives 37 to 42 s measured for ten verified edits.
The "(v22)" note above the table says what remains "describe the transport only"; these
figures are not transport. Also line 4823 is a broken sentence ("'B' is home on the
user's"). *To close*: a note at each that the figure is from before 0.2, or its removal.

**h6. Two jobs are thin in "what the user and the agent do and see".** S6: 0.8's bar is
"checking out a teammate's branch costs a checkout, an install and a restart", and the
measured install answers it, but section 8's S6 has no beat in which a branch is brought
into a sandbox; its beats are a person looking at the agent's work. How a teammate's branch
gets in (3.1's import and a merge, or a new sandbox seeded from it) is said nowhere for
this job. S7: the "ready" beat does not say the services come back in dev mode (0.3: "So
does a resume"), and 0.8 gives no figure at all, where `docs/speed/loop.md` records at
least one whole resume (106 s; read by search, not judged). The other seven have their
beats and a bar with its standing. *To close*: one beat in S6; one clause and one whole
figure, with its owner, in S7.

**h7. LFS and submodules are still said as carried in three places.** 7.1, lines 4627 to
4628 ("seed and export bundles and LFS files"); 9.2 ("seed and import by bundle with
submodules and LFS"); W18, stated as an invariant with no note. 0.1 and 3.1 say submodules
are not carried and LFS is unknown (read: `src/seed.ts` names no LFS).

**h8. Three things are said in the present that are not built.** 3.1 point 1 and 3.2: a
bare clone "under the rlocal home (`~/.rlocal/repos/<sandbox-id>.git`)" where work does not
start from a checkout; no such path is in `src/` or `mcp/` (search). 3.2: "`rlocal forget
<sandbox>`"; 16.2 itself says it is designed and not built. 9.5: the panel "reads branch,
commit, base and diff from the full documents with the stack's token"; 0.6 says it reads
the public summary and holds no token, with the hand-over seen once and unmerged.

**h9. The "Design review" tail gives the wrong standing.** Line 6448: "v21 answers those
five; v21 has not been reviewed." The status line says v21 passed round 20 and failed round
21, and v22 to v26 are unreviewed. *To close*: point the tail at the status line.

**h10. Leftovers the section readers found, each a stale tense or an unsaid case, none
contradicting what a person does.** 5.1, line 2678: "(one platform fork)", and lines 2727
to 2730, "build step 1 measures both ways", for a default that is decided and built. 5.3,
lines 3729 to 3731: under an automatic save's hold "their generations are one build at the
lift", the build-per-edit model; what a hold does to a dev sync and to a check's set is not
said (read: a hold does stop the background build). 5.2 and 5.3: an automatic save is not a
seal, so a template taken while a production set is up may carry that set's containers and
router; 0.3 says only what a seal does with the set. Not traced in code: **unknown**, and
the design should say so. 7.1 and 7.4: "not yet run, and required before build step 3
starts", of a step section 13 puts in the past. 4.6: W17 "FAILED as built until it is run
again" beside "run again, passed 10 of 10". 16.5, line 6328, against 16.0 on whether the
session part is on the branch. 4.2: the router's hold is described only for a service a
generation rebuilds, with no pointer to the unknown 0.10 names. 0.11's warning about line
numbers covers 4.4, 5.2 and 5.3 and not 6.5, whose `file:line` citations have also moved.

**h11. Words the code still says that the design's model contradicts** (on the build; here
because 0.1 and 0.3 cite them as what a person is told). `WATCH_REFUSED` (`src/cli.ts`)
says the daemon "builds and applies each edit as it is saved". `productionQuiet`'s reason
on one CPU (`src/dev-mode.ts`) says the image "is built when a check, a fork or a save
asks for it"; 0.3 says a seal neither promotes nor builds, and that `/state` says "which
rule applies and why". `applyMode` obeys `RLOCAL_MODE=dev|production` before anything
else; 0.3's "every apply is dev mode unless" does not name it.

### What stands

- Row A2's five parts are each in the design and in the code as read: the sandbox holds
  the code and nothing sends a local tree (0.1); the six tools read, list, search, edit,
  write and run there (`mcp/server.ts`, registered; read by a helper); a fork is disk and
  data together and starts in dev mode (0.3, 5.1); work leaves as git refs and a ship
  pushes the verified commit (3.2, 0.3); and each of S1 to S9 has its beats in section 8
  and its bar in 0.8, with h6's two gaps.
- 0.13 is exact against `mcp/server.ts`, `mcp/changes.ts`, `src/docker.ts` and
  `src/workspace-server.ts`, and its caveat (nothing run live since the two branches were
  merged) is the honest one.
- 0.3's table is `docs/speed/loop.md`'s, figure for figure, with the disturbed step and
  the unexplained 32.5 s said.

### Not checked

- Anything live. No figure was measured again; I checked that each is in the file cited.
- The platform's monorepo: 0.6's panel claims, all of 16.1, the hosted halves of 16.0 and
  16.2, 9.1.
- `docs/decisions.md`, except the lines for jobs-are-judged-against-a-laptop,
  smallest-sandbox-is-two-vcpu and checks-run-beside-the-dev-servers.
- The history of earlier rounds, "Words", section 1 and section 15's older lists, beyond a
  search for the withdrawn words.
- `file:line` numbers in sections 4 to 6; names only.
- 4.3, 4.5 and 4.6 against code; the lifetime code; `src/workspace.ts`; the fork path's own
  size rule beyond `forkResources`; whether a resume in fact comes up in dev mode beyond
  reading `applyMode`.
- The test titles the design quotes, except the four I searched for and found by name
  (`test/architecture.test.ts` twice, `test/dev-mode.test.ts`, `test/workspace.test.ts`),
  and only the first file was run.

### What would turn this

h1 corrected in its three places. h2 should go with it, being two sentences. The other
minors need not close for a pass. No run is asked for: every finding is the text against
code and files already on main.

**2026-12-07 verdict on v26 (`docs/design/workspace.md` at commit `57268eb1b6309883526577dda95a685b6ece8f7b`): does not pass; 0 open blocker, 1 open major, 10 open minor.**

## Review of v28 (round 23)

By the reviewer of round 22. 2026-12-07.

**Reviewed**: `docs/design/workspace.md` at commit
`b87290b17d33d3b2a319afda989450a13c25dcd1` (v28; local main). The design says it describes
main at `ab9a8b6`; `ab9a8b6..b87290b` changes that one file only (read: `git diff --stat`),
so the code read here is the code the design names. v27 was not reviewed apart; this round
judges v28 and, through it, v27's answers.

**Read whole**: every line the design gained or changed since `57268eb` (the diff
`57268eb..b87290b` of the file, 412 lines added, all of them, with the status line, 0.14 and
0.15 entire); the whole diff of `src/` and `mcp/` over the same range (10 files, 106 lines
added). **Not read again**: the lines of the design that did not change since round 22. So
this round does not vouch that nothing else in sections 4 to 16 is stale; it vouches for
what v27 and v28 wrote and for the eleven findings. v27 says its four readers read sections
4 to 16 whole; I did not repeat that.

**Run**: `node --test test/architecture.test.ts`, 20 of 20 pass. Nothing else: no other
test, no sandbox, no Docker.

**Verdict: passes.** The major is closed in all three places and the code is as 0.5 now
says. Each of the ten minors is closed where it stood, and h11 is closed in the code. The
fresh pass found three minors and nothing above that.

### Round 22's findings, each opened

| | Closed? | The sentence now | The code or file behind it (read) |
|---|---|---|---|
| h1 | **Closed** | 0.5 gives four steps: once more after a failed boot; small once; a refusal in words; the default only by name. Section 10's row and section 15's line say the same, and 0.3 says when one CPU can occur | `src/sandbox.ts`: the two nested `try` blocks, `smallerAfterNoRoom`, `noRoomError` (its words are the ones 0.5 quotes, and it does name `RLOCAL_SANDBOX_SIZE=default` and what it costs), `forkResources`. `test/sandbox.test.ts` names `smallerAfterNoRoom` (found by name, not run) |
| h2 | **Closed** | 4.2: "A check starts the production set ... beside the dev servers and changes no dev mode ... A seal starts nothing". 4.4: "The same hold is built for a check's production set". The status line says two were missed | `promote`, `endBeside` (`src/workspace-server.ts`); `besideUp` asks `predeployHolds` (`src/beside.ts`). A search of the file for the withdrawn sentence finds it only where it is said as withdrawn |
| h3 | **Closed** | 0.8, S2: "A fork starts in dev mode", with the decision it corrects named; the fork's edit figures given; "a migration in a fork is not measured". Section 15 follows | `applyMode`; `docs/speed/loop.md`, the second sitting |
| h4 | **Closed** | 0.2 gives 1.6 and 1.9 s with their sitting, and 0.76 and 0.75 s with theirs | `docs/speed/loop.md`, "Measured again with exactly one daemon" (a medium, guest load 3 to 6) and the small sandbox's table |
| h5 | **Closed** | Section 8's opening and 7.4 mark each old sum as from before the dev loop with the measured figure beside it; the broken sentence is mended | the figures are 0.2's and 0.8's, checked in round 22 |
| h6 | **Closed**, with i1 below | S6 has the beat "the branch under review gets into a sandbox", with what is built and what is not. S7's ready beat says dev mode, read not run; 0.8 gives three whole resumes and says the split is unknown | 99.7 and 127.2 s are in 5.3 as said; 106 s is in `docs/speed/loop.md`, "The third slot". `applyMode` read; that a resume in fact comes up in dev mode is still not run, and the design says so |
| h7 | **Closed** | 7.1: "not LFS, which is not handled"; 9.2: "seed by bundle", with what v21 wrote; W18: "Not built, and so not held" | `src/seed.ts` (round 22) |
| h8 | **Closed** | 3.1: the bare clone "designed and is not built"; 3.2: `rlocal forget` "designed, not built as a command"; 9.5: the panel as merged shows counts | no `.rlocal/repos` and no `forget` command in `src/` or `mcp/` (search, round 22); the monorepo not read |
| h9 | **Closed** | The tail gives rounds 20 to 22 and points at the status line | this file |
| h10 | **Closed** | Each leftover corrected where it stood. The unsaid case is now said in 5.3: an automatic save leaves a production set on the disk; a start from the template removes it; two things stay unknown | `takeHold` waits for work in hand and has no call of `endBeside`; `pump` returns while held; the background build's guard names `held`; `promote` does not; `besideDown` is called at the daemon's start ("one that came with a copied disk") and in `removeContainers` (`src/workspace-server.ts`, `src/cli.ts`). `sandboxSaveHeld` names nothing of `src/beside.ts` (search) |
| h11 | **Closed, in the code** | 0.3 names `RLOCAL_MODE` and quotes both reworded sentences | `WATCH_REFUSED` now says the daemon "makes each edit live as it is saved"; `productionQuiet` now says "built when a check asks for it" in both places; `RLOCAL_MODE` is in `PER_APPLY_ENV`, is set to `dev` at two places in `src/cli.ts` and to `production` nowhere in `src/` or `mcp/` |

### The fresh pass: what v27 and v28 added, against the code at `ab9a8b6`

Each opened at the name; all as the design says unless a finding below says otherwise.

| Claim | Where | Found |
|---|---|---|
| pnpm's form, with the store inside `node_modules` | 0.2 | `installInPlace`, `src/dev-command.ts`: the string is exact |
| the run it rests on; yarn classic seen, berry not | 0.2 | `docs/speed/loop.md`, "pnpm installs in place ..." and the subsection before it (yarn 1.22, 4.2 s) |
| "installed" adds that the lockfile was not changed; the reply carries `lockfileNotChanged` | 0.2 | `syncEdit`, `Synced.lockfileNotChanged`, and the `lockfile` look in `src/cli.ts`; said only when no path of the edit is a lockfile and one exists |
| another manager's lockfile is a build; bun left out | 0.2 | `otherManagersLockfile` and its use in `classifyEdit` |
| the freeze check's figures (22.1, 14.2, 6.0, 1.2, 1.3, 3.9, 40.4 s; edits of 2.6, 2.3, 1.5, 0.8 s) | 0.13, 0.3 | `docs/speed/mcp.md`, "The freeze check of `c8c85ed`": each is there, one sample each, as said |
| S2 on the board: 126.2, 135.3, 138.8 s; forks online 46.6 to 53.7 s; the survivor's edit 2.3 to 3.5 s; before, 15.3 and 28.6 s and 199 to 300 s | 0.15 | `test/reports/bench-boards.json`, rounds `r2612070735` and `r2612070717`: `s2.story`, `s2.forks`, `s2.next` as said |
| S9 at four forks: 125.7, 132.4, 139.3 s; 45.8 to 55.5 s; sweep 19.0 to 22.6 s; survivor 3.7 to 5.2 s | 0.15 | the same file, round `r2612070748` |
| the data line after an automatic template | 0.15 | `describeSandbox` (`mcp/model.ts`): the words are exact; `environmentData` is set in `sandboxUpHeld` only when a template is used, there are volumes and the data is not the template's; a named save keeps the older words. `test/mcp.test.ts` asserts the sentence (found, not run) |
| the local data line | 0.15 | `dataLine` (`mcp/server.ts`): the three cases as said; a test of that name exists |
| the tools promise no import | 7.3, 6.5, S4, S6, 0.14 | `localChangeNote` and `describeShip` (`mcp/workspace.ts`), the refused push (`mcp/ship.ts`): each gives the route the design gives. A search of `mcp/` and `src/` for the old promises finds none left |
| the session's command and titles | 4.6 | `sessionCommand` (`src/connection.ts`); `serveTitle("session")`, `serveTitle("daemon")` (`src/cli.ts`) |
| not built: `--terminal`, `RLOCAL_WAIT`, bulk on the stream | 6.1, 4.2, 7.2 | no `terminal` in `mcp/open.ts` or `mcp/server.ts`; no `RLOCAL_WAIT` in `src/` or `mcp/`; the header `x-rlocal-wait` is read in `src/cli.ts`; `src/connection.ts` says "Not built here" |
| the teardown's step names; `PROFILE_EXPORTS`; `INSIDE_WHERE`; `relayCommand`; `startSession`; `tellSession`; the save's words "held (frozen, or stopped)" | 4.4, 6.7, 4.2, 7.1, 16.2, 4.6, 5.3 | each present under that name with the words quoted |

One thing the design says of itself that I checked: the boards' rounds are of main
`f97604d`, which is an ancestor of `ab9a8b6` with 16 files of `src/` and `mcp/` changed
since. 0.15 names the commit, so nothing is hidden; "the merged tree" is that tree, not the
frozen one.

### Findings

**Blocker**: none. **Major**: none.

**Minor**

**i1. S6's new beat credits the install in place to a start from a branch, where the code
has it only on an edit.** Section 8, S6, "the branch under review gets into a sandbox":
"**Built**: a sandbox started from a checkout that is on that branch ... A lockfile that
differs from what the image was built with is installed in the dev container, not built:
2.7 to 5.3 s against 53 to 71 s". Read in code: the install is `EditTarget.install`, set
only in `classifyEdit`, which has one caller, the daemon's sync of an edit
(`src/cli.ts`). I found no path by which a start compares a lockfile with an image and
installs; a start builds what its inputs ask for. And the same beat says no branch can be
brought into a running sandbox. So for the job's own case, a teammate's branch, the wait is
the bring-up and its builds; the 2.7 to 5.3 s is what a manifest edit made inside a running
sandbox costs. 0.8's S6 row has the same gap less sharply: "built" answers the bar's second
sentence for an edit, not for a checkout. The beat is otherwise honest about what is not
built, which is why this is minor. *To close*: the sentence moved to "an edit to a manifest
made in the sandbox", and the beat's wait given as the bring-up alone; or the path shown in
code if there is one I did not find.

**i2. The whole-app figures have no file** (0.15: "the whole app fits on a small sandbox,
with 979 MB the least memory free; the first check took 82 s on small and 51 s on large ...
quoted as reported, not read"). The question put to this round was whether that is
acceptable as marked. It is acceptable for a pass, and it is a finding. Acceptable, because
the sentence says exactly what it is, no other sentence rests on it, and the lists that
would be closed by it are not closed: 0.3 still has the whole app under "not exercised" and
section 15 still has it open (read). A finding, because section 0's own marks are built,
measured, planned and unknown, "measured" means a figure in a named file, and this is none
of the four: no file, no round, no commit, no word of which app or how many services, and
"fits" is a conclusion and not a figure. I searched `docs/speed/` and
`test/reports/bench-boards.json` for 979 and found nothing that is it. *To close*: the run
written into `docs/speed/` or the report by its owner and cited, or the three figures taken
out and the line left as "reported to fit; not on record".

**i3. Two small misstatements in what v28 added.** (a) 7.3 cites `mcp/server.ts` for the
words of a ship that is not merged; they are in `describeShip`, `mcp/workspace.ts`. (b)
0.13: "a fork listed ready 40.2 s after it was asked"; the file has the call returning in
3.6 s and the fork "listed READY 40,207 ms later", which reads as 40.2 s after the call
returned.

### Not checked

- The unchanged lines of the design, as said above; the history, "Words" and section 15's
  older lists.
- Anything live. No figure was measured again; each was found in the file cited.
- The platform's monorepo, and so 0.6, 9.5's "seen live once", 16.1 and the hosted halves
  of 16.0 and 16.2.
- The tests the design names, beyond finding four by name; only the architecture file was
  run.
- Whether the "before" round of S2 had a failed run, as 0.15 says; the two story times are
  there.
- v27's list "what that reading found beyond the review" (0.14), except the items in the
  table above: `rlocal sandbox open`, the template saved after a first open, the status
  that lists dead environments, the settle at the daemon's start, a fork of a fork and the
  hash required on an edit were not opened in code this round.
- The five unknowns 0.14 lists. They are said as unknown and I did not try to settle them.

### What stands open after a pass

A pass of the design is not a pass of the system. By the design's own word these have not
been run: a resume since dev mode; the set on one CPU; a check with a service that only
consumes or a scheduled job; twelve and twenty forks; the ten verified edits since the
check moved beside; the dev loop on local Docker as a measure; the first edit after a
bring-up, 32.5 s once and unexplained. Git LFS is unknown and submodules are not carried.

**2026-12-07 verdict on v28 (`docs/design/workspace.md` at commit `b87290b17d33d3b2a319afda989450a13c25dcd1`): passes; 0 open blocker, 0 open major, 3 open minor.**

## Review of v29 (round 24)

By the reviewer of rounds 22 and 23. 2026-12-07.

**Reviewed**: `docs/design/workspace.md` at commit
`6903b186d6a0555f5cd79cfebe8d0234e4345fec` (v29), as it stands on local main at the merge
`3622471`. The design says it describes main at `fb849eb`; nothing under `src/` or `mcp/`
differs between `fb849eb` and `3622471` (read: `git diff --stat`), so the code read here is
the code the design names.

**Read whole**: every line the design gained or changed since `b87290b` (177 lines added:
the status line, the new bullets of 0.2, 0.3, 0.6, 0.8 and 0.13, the notes in 0.15, all of
0.16, 7.3's note, section 8's S6 row, section 10's paragraph, section 15's line); the whole
diff of `src/` and `mcp/` over the same range (15 files, 371 lines added); the decision
`set-follows-the-slice` in `docs/decisions.md`. **Not read again**: the lines of the design
that did not change since round 23. **Reports read**: `test/reports/bench-boards.json`
(rounds `r2612070825`, `r2612070848`, `r2612070859`, and `r2612070735` beside the second,
step by step); `test/reports/whole-app-small.json`, `whole-app-large.json`,
`whole-app-small-cold.json`. **Run**: `node --test test/architecture.test.ts`, 22 of 22
pass. Nothing else: no other test, no sandbox, no Docker.

**Verdict: passes.** Round 23's three minors are closed. What v29 says of the third code
round is in the code where it says, with four places where the sentence is narrower or
surer than what stands behind it. None of the four misleads a reader about what a person or
an agent does.

### Round 23's findings, each opened

| | Closed? | The sentence now | Behind it (read) |
|---|---|---|---|
| i1 | **Closed** | 0.8, S6: "By an edit only ... a start from a checkout does not install in place. It builds the image, or reuses one whose build context is the same. So a reviewer's wait for a teammate's branch is the bring-up". Section 8, S6: the same, and the wait column "the bring-up alone" | `classifyEdit` has one caller, the daemon's sync of an edit (round 23); `reuseBuild`, `src/build.ts` |
| i2 | **Closed** | 0.16's table, cited to three report files | Every cell is in the files: 2,259, 7,891 and 2,259 MB; ready 84.5, 67.3 and 484.0 s (builds 318.2 s); first check 82.0, 51.3 and 108.4 s (the set 63.3, 37.5 and 81.0 s); again 11.4, 1.7 and 2.5 s; the edit after 1.5, 1.8 and 3.4 s, each "reload seen"; least free 979, 5,141 and 781 MB; no container marked killed for memory; web and api built and the worker reused in each first check. Each file's note says code `c8c85ed`, as the design does |
| i3 | **Closed** | 7.3 names `describeShip`, `mcp/workspace.ts`; 0.13 says 40.2 s after the fork call returned, 43.8 s from the ask | as round 23 read them |

### What v29 added, against the code at `fb849eb`

All as the design says unless a finding says otherwise.

| Claim | Where | Found |
|---|---|---|
| `railway_edit` carries the lockfile sentence, in the service's line and again in the last line | 0.2 | `lockfileLeft` and `editOutcome`, `mcp/workspace.ts`: the words quoted are the code's; the last line adds "Before railway_check: update ...". Both tests named exist |
| a plan handed over takes down the set of the plan before; that plan's record does not answer | 0.3 | `planChanged`, `recordOfPlanBefore`, `checkFromRecord`, `src/workspace-server.ts`; see j2 |
| a start that fails still hands its plan over | 0.3 | `src/cli.ts`, the `!outcome.ok` branch of `apply`: `writeAppliedPlan`, then `POST /plan` |
| a set with a service not healthy is kept, checked, fails with that sentence first, then taken down | 0.3 | `besideUp` returns `notHealthy` with the set described; the daemon keeps `besideNow` for it; `run` puts the sentence first, with `failed` at least 1, and ends the set |
| a set that cannot start still asks isolation alone | 0.3 | `run`: `check({ groups: ["Isolation"] })`, the rows after the failed start's own; the words quoted are the code's |
| a dead reference fails the start after 30 s of failing answers; only for the bring-up's own HTTP request, on Linux, with a health path; the dev command is not given up; the set waits 30 s | 0.3 | `DEAD_REFERENCE_START_MS`, `follow` and `apply` in `src/cli.ts`; `deadReferences`, `src/plan.ts`; `failingSince` and `httpProbe`'s `answered`, `src/probe.ts`. 857 s is in the decision |
| the feed token is made at the router's render | 0.6 | `feedToken`, now in `src/compose.ts`: read or made, 32 random bytes, mode 0600; the comment gives the 401 |
| pages after a check: four at a time; no answer or 502, 503, 504 asked again after 2, 4, then every 8 s, to 60 s; slow listed, not failed; a 500 not asked again | 0.13 | `requestSettled`, `unsettled`, `SETTLE_MS`, `PAGES_AT_ONCE`, `describePages`, `mcp/pages.ts`; the test of that name scripts each case |
| a failed page is a failed check in the words, the structured result, the trace and the frame | 0.13 | `recordPages`, `pageEvidence`; `traceOf`, `mcp/server.ts`; see j4 |
| `railway_up` says how the start will begin, by the start's own rule; 1.5 s; neither claimed when not read | 0.16 | `startChoice`, `automaticOf`, `mcp/remote.ts`; `chooseStart`, `src/sandbox.ts`; `passedBySaves`, `mcp/server.ts`, with its three cases tested by name |
| the lean rows carry `differs` and `forksReadAt`; what every fork shares is said once | 0.16 | `leanStatus` and `describeForks`, `mcp/model.ts`. The writer flagged that `differs` may have no unit test: it has one (`test/mcp.test.ts`, the assertions on `leanForks.forks[1].differs[0]` and `forksReadAt`; found, not run) |
| the boards on the frozen commit | 0.16, 0.8 | S1 135.6, 144.8, 139.5 s; ready 68.6 to 73.7 s; ten edits 30.4 to 37.1 s; api 4.0 to 7.7, web 4.4 to 5.6, migration 2.3 to 4.8 s. S2 145.6, 152.6, 191.3 s; forks 54.7 to 65.8 s; next edit 2.4 to 3.0 s. S9 119.8, 139.7, 142.6 s; forks 46.5 to 54.7 s; sweep 18.7 to 23.6 s; next 2.1 to 2.8 s. Every run marked ok. All as said |

### Findings

**Blocker**: none. **Major**: none.

**Minor**

**j1. Two figures of 0.3's fourth bullet are in no file** ("a bring-up without the database
fails in 64.7 s ... the half of the isolation harness that runs without the database passed
13 of 13. The writer did not find the 64.7 s or the 13 of 13 written in a file"). Searched:
`docs/speed/`, `docs/decisions.md`, `test/reports/isolation.json` (that file is of the first
snapshot commit and is not this run). As with round 23's i2: honestly marked, nothing rests
on them, acceptable for a pass, and a finding until they are on record. They are the only
evidence in the document that the 30 s rule was run at all; everything else in the four
bullets is "read; not run by the writer". *Corrected sentence, if no file is written*:
"Reported by the fix's builder and on no record: such a bring-up now fails in about a
minute (857 s before, by the decision), and the harness's legs without the database
passed."

**j2. 0.3's first bullet is narrower than the code.** "A sandbox's plan can change: an `up`
there with another slice hands the daemon a new plan (`/plan`). The daemon then takes down
a set that was made for the plan before. That plan's check record does not answer for the
new one". In the code every `up` that applies posts `/plan`, the same slice or another
(`src/cli.ts:2187`, and `:2143` after a failed start), and every hand-over calls
`core.planChanged()` with no comparison of the two plans (`src/cli.ts:1461`;
`src/workspace-server.ts:856`). So any `up` on a running sandbox takes a set down and makes
the next check a real run, not only an `up` that changes the slice. The decision's own
words are the wider ones ("A plan handed to the daemon ... at whatever generation").
*Corrected sentence*: "Every `up` that applies hands its plan to the daemon (`/plan`),
whether or not it differs from the one in force. Each hand-over takes down a set that is
up, and the last check's record stops answering until a check has run since; so the first
check after any `up` is a real run."

**j3. 0.16 says of S2's slower round what the file it cites does not bear out.** "These are
slower than the rounds of `f97604d` in 0.15 (126 to 139 s). The file does not say why, and
the writer does not know: the host's load differs between rounds." The file does say
where, step by step (`test/reports/bench-boards.json`, `r2612070848` against
`r2612070735`): in the second run the step "railway_run fork=<label> ×3, at once: one fix
in each fork" took 32.3 s against 3.9 s, which is 28 s of that run's 191.3 s; "3 forks
online" took 56.3 s against 41.9 s in that run, and the forks measure is 54.7 to 65.8 s
against 46.6 to 53.7 s over the three; `railway_up` to the start job's end was 43.0 and
46.1 s against 36.8 and 35.7 s in the first two runs. "The host's load differs" is offered
as the reason and nothing I read shows it. The question put to this round was whether the
document must carry what the bench has since read: yes, as where the time is, since it is
in the file the paragraph cites; the cause stays unknown. *Corrected sentence*: "These are
slower than the rounds of `f97604d` (126 to 139 s). Where, by the file's steps: in the
second run the fixes run in the three forks took 32.3 s against 3.9 s, 28 s of that run's
191.3 s; the forks were online 8 to 12 s later (54.7 to 65.8 s against 46.6 to 53.7 s);
and the bring-up was 6 to 10 s longer in two runs. Why is not known: nothing in the file
ties it to the code between the two commits or to the host."

**j4. Two limits of 0.13's last bullet are not said, and one change is not listed.** "A
page that fails is a failed check. It is counted with the other failures in the words, in
the structured result, in the trace and in the frame, and the verdict begins 'Not
verified'." (a) From inside a sandbox, when the tool could not read which services the
sandbox runs, the pages are listed and not judged: `recordPages(ran.structured, askedPages,
"after the check", inSlice.known)` (`mcp/server.ts:2896`), and with `judged` false no page
is a failure (`mcp/pages.ts:114`). (b) "Not verified" is written into the result's
`checks.verdict`, which the canvas result carries; the workspace reply's `check` gets the
count and the failure lines and no verdict string (`recordPages`). (c) The third round also
changed the hand-over note, which now says its last check is "a copy of the last verified
record as it was read at <time> ... the note is not updated afterwards" (`handoverNote`,
`mcp/open.ts`); 0.16 lists what the round "changed in behaviour" and does not have it.
*Corrected sentence*: "A page that fails is a failed check, except where the tool could not
read which services the sandbox runs: there the pages are listed and not judged. It is
counted with the other failures in the words, the structured result and the trace; where
the result draws a frame its verdict begins 'Not verified'."

### Not checked

- The unchanged lines of the design; the history, "Words" and section 15's older lists.
- Anything live. No figure was measured again; each was found in the file cited, or is
  said in j1 to be in none.
- Whether a ship still goes on a commit verified under the plan before: `recordOfPlanBefore`
  is read only by `checkFromRecord`, and I did not trace the ship's reading of the record.
  Nor what becomes of that flag when the daemon is replaced (it is held in memory).
- That a check with a service not healthy writes its record as failed: I read `failed` set
  to at least 1 and did not follow it into `recordCheck`.
- The tests the design names, beyond finding each by name; only the architecture file was
  run.
- The platform's monorepo.
- Whether the dead-reference rule's 30 s can fail a healthy but slow service on its
  production image in such a slice. The design says the set "waits 30 s for health, not the
  whole budget", which is the code (`Math.min(budget, DEAD_REFERENCE_START_MS)` when any
  service of the plan has a dead reference); what that does to a slow starter beside the
  dead one was not run by anyone I read.

### What stands open after a pass

As round 23 listed, less the whole app, which has now been run once at each size. Added by
this round: the four cases of 0.3's new bullets are read and unit-tested and, by the
design's own word, not run by its writer; j1's two figures are the only report that any of
them ran.

**2026-12-07 verdict on v29 (`docs/design/workspace.md` at commit `6903b186d6a0555f5cd79cfebe8d0234e4345fec`): passes; 0 open blocker, 0 open major, 4 open minor.**

## Review of v30 (round 25)

By the reviewer of rounds 22 to 24. 2026-12-07.

**Reviewed**: `docs/design/workspace.md` at commit
`1ed2a11beb68bdad0fbbb23c494b624476ca0fba` (v30, branch `design-v30`), against the code
at `8419664`. Between the two commits only the design differs (read: `git diff --stat`).

**Read whole**: every line the design gained or changed since `6903b18` (233 lines added:
the status line, 0.2's lockfile cell, 0.3's two bullets, 0.6's bullet, 0.13's bullet and
its two unknowns, 0.16's S2 paragraph, all of 0.17, 5.3's note, section 10's paragraph,
section 15's line); the whole diff of `src/` and `mcp/` over `fb849eb..8419664` (11
files, 455 lines added); the decision `router-file-id`; the three watch logs the
coordinator named (`framing-watch-1.log` to `-3.log`, in the session's scratch directory,
not in this repository). **Searched, not read whole**: sections 4 to 16, for sentences
the fourth round made stale (the words searched are in k4). **Run**:
`node --test test/architecture.test.ts`, 23 of 23 pass. Nothing else: no other test, no
sandbox, no Docker.

**Verdict: passes.** Round 24's four minors are closed. What v30 says of the fourth code
round is in the code where it says. Five places are surer, narrower or staler than what
stands behind them; none misleads a reader about what a person or an agent does.

### Round 24's findings, each opened

| | Closed? | The sentence now | Behind it (read) |
|---|---|---|---|
| j1 | **Closed** | 0.3: "Reported by the fix's builder and on no record ... Neither figure is in a file, so neither is given as a figure here" | the figures are gone from the sentence; but see k1, where the same kind of figure comes back |
| j2 | **Closed** | 0.3: "Every `up` that applies hands its plan to the daemon ... Nothing compares the two ... the first check after any `up` is a real run" | as round 24 read it; section 10's line has the wide wording too |
| j3 | **Closed** | 0.16: where the time is, by the file's steps; "Why is not known" | the figures are the file's (round 24) |
| j4 | **Closed** | 0.13: the exception, the frame's verdict; 0.17: the hand-over note | `recordPages`, `handoverNote` (round 24) |

### What v30 added, against the code at `8419664`

All as the design says unless a finding says otherwise.

| Claim | Where | Found |
|---|---|---|
| the lockfile sentence says where | 0.2 | `lockfileWhere`, `lockfileLeft`, `editOutcome`, `mcp/workspace.ts`: both strings as quoted |
| a full check adds an "image" row in Health for each code service; the four cases; none for a check of one group | 0.3 | `imageOfTree`, `src/build.ts`; the daemon's `check`, `src/cli.ts` (`!asked?.groups`; with a set, `set.built` and `set.images`; without, the applied image and the record as it is). The sentences quoted are the code's. Test found in `test/workspace.test.ts` |
| the router's file has an id at `/_rlocal/router-file`; an apply waits up to 15 s and says so past it; the feed asks only under that file, at once after another, after 20 s all the same; answers dropped when the routes move, and one that came back meanwhile not written | 0.6 | `ROUTER_FILE_PATH`, `routerFileId`, `caddyfile`, `src/compose.ts`; `routerTookUp` (15,000 ms), `probeTurn`, `ROUTER_FILE_WAIT_MS` (20,000), `publish`, `refresh`, `src/state-feed.ts`; `apply`, `src/cli.ts`. The decision says the same |
| the "Preview:" line is asked with the feed's User-Agent, once more at ready, and says "could not be read just now" | 0.6 | `headersOf`, `previewProbes`, `previewLine`, `src/sandbox.ts`. One limit the design does not give: an address this `up`'s output did not name gets no line (its 502 is the router's). That is a service outside the slice, so "never left out silently" holds for the slice's own |
| a start from an automatic template drops the other bring-up's records; a named save, a capture and a fork keep them and take this sandbox's addresses and frame origins, in the state and the handed plan; never fails the start | 0.17, 5.3, 0.13 | `TEMPLATE_RECORDS`, `templateRecordsShell`, `bringUp`'s `templateDisk`, `sandboxUpHeld`, `sandboxForkHeld`, `src/sandbox.ts`; the script ends `|| true`; the "could not be settled" line is there. See k5 |
| no automatic template from a sandbox that runs an image it did not build, or cannot say, in 30 s | 0.17, 5.3 | `automaticSaveRefused`, `sandboxSaveHeld` (`timeoutMs: 30_000`); route `/images`, `src/workspace-server.ts`; `imagesOfTree`, `src/cli.ts`, which passes `dev`, so a dev server's image passes on `devCurrent` |
| "this edit does not reach it"; "Written, not building" | 0.17 | `NOT_REACHED` and the edit's `hold`, `src/workspace-server.ts`; `describeModes` (it prints any other mode as "<service>: <mode>") and `describeEdit`, `mcp/workspace.ts`. Both tests found. The 34 s is the code's comment |
| a fork has a row from when it is asked for; the frame asks again for two minutes; the trace counts fork rows | 0.17 | `startFork`, `askedNotSeen`, `forkTree`, `mcp/remote.ts`; `forksAsked`, `mcp/app/canvas.html`; `traceOf`, `mcp/server.ts`. See k3 |
| where the work is; idle and capture; named saves lead; captures apart, the latest three | 0.17 | `workIsThere`, `behindAfterEdit`, `behindInStatus`, `localChangeNote`, `idledOut`, `idleAsked`, `CAPTURE_KEPT`, `mcp/workspace.ts`; `isTeardownCapture`, `ownSaveLead`, `describeSaves`, `mcp/remote.ts`; `passedBySaves`, `mcp/server.ts`. No reply in `mcp/` or `src/` still says "two idle hours" or a multiple of the timeout (searched) |
| the four items marked unit-tested only | 0.6, 0.13, 0.17, 15 | each is marked where it stands and again in section 15: the hold sentence, a fork's addresses, the fork frame's guard, the "could not be read" line |

### Findings

**Blocker**: none. **Major**: none.

**Minor**

**k1. 0.17, "A start from a template": two figures in no file.** "Measured by the daemon's
owner ... as reported to the coordinator and found in no file by the writer: a commit
that cannot build, started from a template, now fails at Build in 58 s. Before, the same
start said 'Ready in 20.6s', on the wrong image." Honestly marked, and nothing rests on
the figures. But it is j1 again, in the revision that answered j1 by taking such figures
out. It is the only report that the rule was run. *Fix*: put the run on record
(`test/reports/` or `docs/speed/`) and cite it; *or the corrected sentence*: "Reported by
the daemon's owner and on no record: a commit that cannot build, started from a template,
now fails at its build, in about a minute; before, the same start came up ready, in about
20 s, on the wrong image."

**k2. 0.17, "The router's file and the feed": the count is in files, and the files do not
say quite what the sentence says.** "Measured by the same builder, as reported to the
coordinator and found in no file by the writer: states in which the feed and the router
contradicted each other, 13 on `63c5871` and 0 on `e37f1c7`, over five rounds per mode."
The logs exist, outside the repository; none names its commit (the coordinator's word:
the first is of `63c5871`, the second and third of `e37f1c7`). Read:
- `framing-watch-1.log`: **two** rounds per mode, not five (four switches, which is the
  decision's "four switches"). 29 states watched. The feed's answer contradicts the
  header the router served in 7; the routes on record contradict it in 6. 7 and 6 make
  13, if that is the count; no line of the log gives a total.
- `framing-watch-2.log`: five rounds per mode, 60 states. The feed's answer contradicts
  the served header in 3, each an answer about 2 s old.
- `framing-watch-3.log`: five rounds per mode, 56 states. The feed's answer contradicts
  the served header in 0. The routes on record still run ahead of the served header in
  18, which is what the fix expects (the routes are published before the file is
  written; the feed now waits for the file).
So "0" holds for the last run, by the feed's answer only; "five rounds per mode" holds
for the fix's runs and not for the run before it; and the two counts are not of the same
thing. *Fix*: file the three logs in the repository and cite them. *Corrected sentence*:
"By the builder's watch logs (three; not in this repository): on `63c5871`, over two
rounds per mode, the feed's answer contradicted the header the router served in 7 of 29
states watched; on the fix, over five rounds per mode, in 3 of 60 in one run, each an
answer about 2 s old, and in 0 of 56 in the last."
Not a finding: the second log prints the "could not be read just now" line ten times (a
service whose address answered 502), and the third prints none. So the line was seen
live on an earlier build of the fix and not on the last; "unit-tested only" stands for
the code as merged, as far as these logs show.

**k3. 0.17, "A fork has a row from the moment it is asked for": the paragraph reads as
the answer to the fault it opens with, and nothing shows it is.** "Seen in a real thread:
the fork tree was drawn with the base alone while the forks came up, and a frame handed a
tree with no fork row asked no more", then the three changes. The design does not say
"fixed". It also does not say what the coordinator reports: the fault was not reproduced
at the server, so its cause is not known. The repository agrees as far as it goes: the
two commits after the change (`e4bb954`, `0995841`) add a record of the frame's looks and
a count of fork rows to the trace, and assert nothing on them; and the guard's test
matches the page's source text, it runs no page. *Sentence to add*: "Why the frame in
that thread held no fork row is not known: it was not reproduced at the server. The row
and the guard close two ways it could happen. Neither has been seen to end it; the count
in the trace is there to show the next one."

**k4. Sentences the fourth round made stale, outside 0.17.** Searched in sections 0 and
4 to 16 for: two idle hours, idle out, 2.5, hold with edit or building, rebuilt for it,
newest own save, automatic template, frame, front page, Preview, fork tree, the old and
new words of the local-change and old-copy notes. Found:
- **6, "The base after keep"**: "gone in about the time 4.6 gives (about 2.5 times its
  idle timeout; not yet a measured bound) ... The result of `keep` says so". It did
  (`describeKeep` gave `idleMinutes * 2.5`); it no longer does. *Corrected*: "The result
  of `keep` says the base was not destroyed and removes itself when idle, with the idle
  minutes this server asks for ((v30) it no longer gives a time; 0.17), and gives the one
  call that removes it now."
- **5.3, "(v27) What a hold does in the dev loop"**: "so the edit's reply says nothing
  of how it went live". *Corrected*: "... ((v30) the reply now carries the hold, and the
  tool says 'Written, not building'; 0.17)".
- **0.2**: 0.17's table sends the reader to "below; 0.2" for the edit's two new replies,
  and 0.2 has neither. Its sentence "If a build is what makes the edit live, the reply
  says `building` at once" is no longer the whole of it. *Fix*: one line in 0.2 ("(v30)
  Under a save's hold the reply says 'Written, not building'; of a service whose image is
  not built here, 'this edit does not reach it'; 0.17"), or take 0.2 out of the table's
  row.
- Older than this round, and now beside its built form: **4.6, "What the user sees after
  an idle-out"** quotes a message with the time it idled out, a date the capture is kept
  until and a generation. The built sentence (`idledOut`, which 0.17 now describes) has
  none of the three: it says "kept for a limited time (7 days by rlocal's reading)". The
  paragraph carries no mark that it is the design's wording and not the tool's.
No standing sentence quotes "two idle hours"; 4.6's own "about 2.5 times" is the
design's reading of the platform, marked as not a bound, and is not made stale by a
reply ceasing to repeat it.

**k5. 0.17, "An automatic template", the list of what is dropped is two short.**
"Dropped from its disk: the plan the daemon was last handed; the link to an environment
and its snapshot; the dev commands another tree proved; the feed's record of routes and
probes; the record of what was verified there; the production set's files."
`TEMPLATE_RECORDS.dropped` (`src/sandbox.ts`) has nine names; the sentence accounts for
seven and leaves out `changes-inputs.json` and `compose.early.json`. And "kept for its
built images and nothing else" beside "Only the addresses and the frame origins are
replaced" (said of a named save) leaves unsaid that an automatic template's state gets
this sandbox's addresses and frame origins too (`settle("state.json")` runs for both
kinds). *Corrected*: add "; and two more of that bring-up's records
(`changes-inputs.json`, `compose.early.json`)", and to the first bullet: "Its state takes
this sandbox's addresses and frame origins, as a named save's does."

### Not checked

- The lines of the design that did not change, beyond the search of k4. Sections 4 to 16
  were searched by those words, not read whole; a stale sentence that uses none of them
  is not found.
- Anything live. No figure was measured again.
- The commits of the three watch logs: taken from the coordinator; the logs do not say.
- That a fork's own addresses are in place before its daemon starts. The script is
  staged before the session starts (`bringUp`); whether a daemon carried in a forked
  machine's memory is already running then was not traced. The design marks it
  unit-tested only and leaves the question open, which is right.
- Whether a full check can run with no set while a dev server's image is behind the tree
  (the check does not pass `dev`, so such a row would fail). By reading, a full check in
  the dev loop always has a set or is the isolation-only one; not run.
- The tests the design names, beyond finding each by name; only the architecture file
  was run.
- `test/reports/` of this round (the thread boards and shake-out reports): v30 cites
  none of them.
- The platform's monorepo.

### What stands open after a pass

As round 24 listed. Added by this round: the fourth round is read and unit-tested, and
of its two live reports one is in no file (k1) and the other in files outside the
repository (k2); the fork frame's fault is unexplained (k3).

**2026-12-07 verdict on v30 (`docs/design/workspace.md` at commit `1ed2a11beb68bdad0fbbb23c494b624476ca0fba`): passes; 0 open blocker, 0 open major, 5 open minor.**
