> **WITHDRAWN 2026-12-05.** This design is wrong. It reads "agent outside the sandbox" as "the agent
> edits a local checkout and the code is synced in". The pattern means the opposite about the
> workspace: the agent's loop runs outside, and the sandbox is its workspace, reached as a tool.
> The agent reads, edits and runs code *in the sandbox*. Do not build from this file. A replacement
> follows in `docs/design/workspace.md`.

# Code model: where code lives and how it reaches a sandbox

Status: decided 2026-12-05; being built. `docs/ARCHITECTURE.md` is the authority once this lands there.

The experience is part of the system. Where the agent edits, which copy of the code is the truth,
and what a fork means for code are architecture, not implementation detail.

## Rules

1. **The agent stays outside the sandbox and edits a working tree on the user's machine.**
   Git, the editor, review and shipping by merge work as they always do.
2. **One truth per line of work: a working tree.** A sandbox never holds code that exists nowhere
   else. Anything in a sandbox can be rebuilt from a working tree at a known commit plus its
   uncommitted changes.
3. **Every sandbox, base or fork, is bound to exactly one working tree.** The base is bound to the
   checkout. A fork made to try an alternative is bound to its own git worktree on its own branch,
   created from the base's tree as it stood at the moment of the fork (including uncommitted
   changes). The binding is recorded and shown to the agent and the user.
4. **Edits flow one way: working tree to its sandbox**, over a persistent connection, fast enough
   that the agent never observes the sandbox behind the tree. A tool that runs something after an
   edit waits for that edit to be live; it never answers on stale code.
5. **Trying n ways covers code as well as commands.** n forks, n worktrees: the agent edits each
   alternative in its own tree and each fork rebuilds its own version on its own fork of the data.
   Candidates that are only commands (a migration, a script) need no worktree and get none.
6. **Keeping a winner keeps its branch.** The winning fork's worktree becomes the line of work
   (merged or checked out into the main checkout, the user's choice stated plainly); the losers'
   worktrees and branches are removed with their forks, never silently if they hold work that
   exists nowhere else.
7. **A template holds a build, not the truth about code.** Starting from one syncs the bound
   working tree and applies the difference.
8. **Reviewing (the dashboard panel) shows which tree, branch and commit a sandbox is running,**
   and whether it has uncommitted changes.

## Per job

| Job | Code lives in | What the user sees |
|---|---|---|
| S1 iterate, S3 build, S5 debug | the checkout | save, and it is live and verified |
| S2 verify a migration n ways | the checkout; forks differ by command | verdict per fork |
| S9 try it n ways | one worktree and branch per alternative | verdict per fork; keeping one keeps its branch |
| S7 resume | the checkout at its current commit | yesterday's build, today's code |
| S6 review | the branch under review | tree, branch, commit and changes named in the panel |
| S4 ship | the merged commit | what was verified is what merges |
| S8 no Railway file | the checkout | the same loop on local Docker |

## Who builds what

- Follower (`src/watch.ts`): one follower per bound tree; persistent connection; "live" known per edit.
- Sandbox code (`src/sandbox.ts`): binding record per sandbox and fork; worktree created at fork, removed at destroy with the safety in rule 6.
- MCP (`mcp/**`): fork/sweep/down express the binding; results name the tree and branch; code candidates in a sweep.
- State feed and panel: tree, branch, commit, dirty flag.
