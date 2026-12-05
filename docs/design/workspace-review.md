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
