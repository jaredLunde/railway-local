# Standing directives

These are the owner's instructions for this project. They outlive any one session or agent.
Read them before starting work; do not trade them away for convenience. Dated entries are
quoted or closely paraphrased from the owner.

## What we are doing

1. **Nine jobs, not one.** The storyboards (S1 iterate, S2 verify a migration n ways, S3 build,
   S4 ship, S5 debug, S6 review, S7 resume, S8 no-IaC local, S9 n ways) are nine different user
   jobs. Do the right thing for each job. Do not apply one generic optimisation and call it done,
   and do not rank the jobs against each other to decide which ones matter. (2026-12-05)
2. **Every job as fast as possible.** Every long pole in every job gets cut. Theory of
   constraints and Amdahl's law: measure where the time goes, cut the constraint, re-measure,
   take the next. (2026-12-05)
2a. **No number is the target.** (Owner, 2026-12-07: "we don't have to be locked in on a specific
   number. What we need is to ensure we've removed all of the long poles in the parts we own
   without sacrificing correctness.") A fixed bound in the ledger (1 s, 60 s, one exec) is an
   instrument for finding a pole, never the bar. The bar per job: its time broken down by pole
   and owner; every pole that is ours is either removed or kept for a stated correctness reason;
   what remains is the platform's or the real build or command itself.
3. **Provably.** Every speed claim has a before and after measured on raildev, and every path
   has a stated floor: the time that remains, with evidence that it is the platform or the real
   build or command itself. (2026-12-05)
4. **Do not stop until there is nothing left on the bones** in the code we may touch. (2026-12-05)
5. **What we may touch:** Backboard, the MCP server, rlocal. Nothing else: not the orchestrator,
   stacker, runtime or VM image. No warm pool of VMs. Do not optimise around VM boot; it is
   faster in production. (2026-12-05)
6. **Fix product bugs; do not log them and move on.** The storyboards must actually happen for
   real, and the films must tell the story. (2026-12-04)

5a. **Systematic.** One cycle per job, repeated: measure the job's own number (three runs,
   commits recorded); break it down by pole and owning layer; state the floor; cut the largest
   pole that is ours, in the layer that owns it; re-measure; commit; update the scoreboard and
   residual list. Nothing counts as done without a row on the scoreboard. (2026-12-05)
5b. **Optimise around the real loops. Loops = user stories.** The loops worth optimising are
   the ones inside the nine user stories, run the way a user really runs them, at realistic
   length, by a real thread in T3 on the real app. Iterating means many edits in a row, each
   verified (ten in a row is realistic, not an invention); building means edits across services
   with failures on the way; debugging can take several attempts; after forking or resuming the
   user keeps working. Measure time per turn and the whole story, from the ask to the outcome.
   A one-edit demo is not the measure. Scripted replays are an instrument for locating poles.
   (2026-12-05; I misread this twice the same day: first by weighting one-edit demos, then by
   discarding realistic repetition as "synthetic". Neither.)

6a. **Bulletproof. Fast, elegant, correct software.** In that order of proof: correct first
   (every invariant has a test that fails when it is broken; failure paths are exercised, not
   assumed: crashes, restarts, timeouts, partial failures, concurrent callers, lost connections),
   then elegant (one model, one owner per fact, the smallest design that does the job; when a
   model is wrong it is removed, not wrapped or kept alongside; no stand-ins, flags or fallbacks
   left to rot), then fast (measured, at the floor). Nothing ships on "should work". (2026-12-05)

6b. **Be grounded in reality.** Nothing is stated as fact unless it was run or read first-hand,
   and every statement to the owner says which it is: measured, read in the code, read in a
   document, reported by another agent and unchecked, or a guess. Run the thing before designing
   around it. A summary from another agent is a lead, not a fact (on 2026-12-05 unchecked
   summaries produced three false claims to the owner in one afternoon). No design text ahead of
   the measurement it depends on. (2026-12-05)

## Architecture

7. **The architecture is clear, sacred and authoritative, in one place:** `docs/ARCHITECTURE.md`.
   We must be able to define and describe this system. Everything in its right place. A change
   that crosses a boundary updates that document in the same commit; work that would put
   something in the wrong layer is not done that way. (2026-12-05)

7a. **The experience is part of the system.** Where the agent edits, which copy of the code is
   the truth, what a fork means for code, what the user sees and waits for: these are
   architecture. Design them deliberately per job, write them down (`docs/design/`, then
   `docs/ARCHITECTURE.md`), and build them. Do not treat them as someone else's question.
   (2026-12-05)

7b. **The sandbox is the workspace.** "Agent outside the sandbox" is the sandbox-as-tool
   pattern: the agent's loop and keys run outside; the code lives in the sandbox, and the agent
   reads, edits and runs it there through tools. It does NOT mean editing a local checkout and
   syncing it in. A fork of a sandbox is a fork of the workspace, code and data together. Work
   leaves a sandbox through git. The first build of this project got this wrong at the root
   (local checkout + follower sync, the Okteto pattern); `docs/design/code-model.md` repeated
   the mistake and is withdrawn. Research and sources: the owner's challenge of 2026-12-05 and
   `docs/design/workspace.md`. (2026-12-05)

7c. **Both patterns are supported, seamlessly:** a remote environment (the host's agent runs in
   the sandbox, as with T3 Code's remote environments) and agent outside the sandbox (working
   through tools). The workspace is the same underneath both and neither owns it; a user can
   use either, and move between them, on the same sandbox, without the workspace caring.
   (2026-12-05: first "quite possibly we need to support both patterns", then "we must support
   both patterns seamlessly")
7d. **Video evidence of both patterns driving the same user stories.** Each of the nine
   storyboards is filmed twice, once per pattern, as a real thread on the real app, doing the
   same story to the same outcome. A story is not done until both films exist and both runs
   are green. (2026-12-05)

7e. **We are designing user experience, not sandbox security.** Where the agent's model login
   lives in a sandbox is not a design concern and is not to be raised with the owner, made a
   blocker, or designed around: the agent logs in where it runs, as it would on any machine.
   Do not bring security pedantry to the owner. (Production is still never written and a
   sandbox's data is still a fork: those are product behaviour, not up for debate.) (2026-12-05)

## How to work

8. **Commit as you go.** Local checkpoint commits at every milestone, on a branch, without
   asking, so the work can be rolled back. Pushing and merging need the owner's say. (2026-12-05)
9. **Keep the owner informed with push notifications:** milestones, results worth seeing, and
   decisions that are the owner's. Bring a decision only when it trades something the owner
   cares about (correctness, isolation, honesty) against speed; otherwise act. (2026-12-05)
10. **Report honestly.** Measured, not assumed. Say what is not verified. Never present cached
    or stale state as verified.
11. **raildev only.** Never staging or production. Never modify or destroy the fixture projects.
    Never write `~/.railway/config.json`. Never print secrets. Ask before destroying a live
    sandbox or preview URL the owner may have shared.
12. **Safety is not traded for speed.** Production is never written. A sandbox's data is a fork.
    The isolation guard is in place before any workload container starts.

## Accountability

13. **`docs/LEDGER.md` is how the owner knows it was done.** Every request has a row with the
    evidence required. Rows are closed only by an independent verifier that runs the evidence,
    never by whoever did the work. Keep it current; never delete rows. (2026-12-05)

## Where things live

- Ledger of everything asked and its proof: `docs/LEDGER.md`

- Architecture: `docs/ARCHITECTURE.md`
- Speed scoreboard and per-area residuals: `docs/speed/`
- Tracker and history: `docs/ubersandbox-scope.md`
- Storyboards, proof, films: `docs/storyboards/`, `docs/proof/`, `docs/video/`

## Pace

14. **Always move as fast as we can.** (Owner, 2026-12-05.) Find what the work is waiting on and
    remove it: a queue, a hand-off, an agent idle behind another, a step that could run beside
    another. Nobody waits on something that is not actually needed. Speed never buys a wrong
    result: correctness first (6a), then pace.

## Running on raildev (coordination, set by the coordinator 2026-12-05)

The single harness lock was the build's bottleneck: agents queued 15 to 30 minutes for it.
Rules now:

- **Only timing runs are fully exclusive:** a run whose purpose is a number that will be quoted
  holds `/tmp/t3-harness.lock` (`mkdir` to take, `rmdir` to release; never remove one you do not
  hold) with a file `owner` inside whose first line is `timing`, and nothing else from this
  project runs on raildev meanwhile.
- **A real T3 thread also holds `/tmp/t3-harness.lock`** (one T3 window at a time), with `owner`
  first line `thread`. Functional runs MAY run beside a thread. A thread's story-level counts
  (pass, local touches, stale reads) are what it proves; its times are reported as "under load".
- **Functional runs (does it work, not how fast) run two at a time:** take
  `/tmp/raildev-slot-1` or `/tmp/raildev-slot-2` the same way. They wait only when the lock's
  `owner` says `timing` (or has no owner file). Small sandboxes only; destroy what you create;
  if the stacker refuses for space, release the slot and wait.
- **A third slot, `/tmp/raildev-slot-3`, is for a run that needs exactly one small sandbox and
  no forks.** Same rules. If the stacker refuses for space, release it and wait; do not retry
  in a loop. Never hold more than one slot.
- **A Backboard reload needs the exclusive lock** and both slots free.
- Hold anything for as short a time as the run needs. Write what you hold and why into the
  directory as a file named `owner` so others can see it.

### Saving a file under Backboard's `src/` restarts raildev's Backboard

raildev's Backboard runs as `tsx watch --include='src/**/*'` in the monorepo checkout. Every save
under `~/Code/monorepo/packages/backboard/src` restarts it and it answers nothing for 35 to 60
seconds (measured on 2026-12-06: three saves killed two live runs). So: edit Backboard source in a
git worktree outside that path, and move changes into the checkout in one step only while holding
`/tmp/t3-harness.lock` as `timing` with every functional slot free. `tests/` and `scripts/` are
not watched. A run that sees "fetch failed" from 127.0.0.1:8082 is not evidence about the product.

## Never run `node --test` without naming files

A bare `node --test` (no file paths) makes node run EVERY file under `test/` as a test. In this
repository that starts every live harness at once (loops, bench, door-a, isolation, ship,
template, workspace): on 2026-12-06 at 03:14Z it started eleven, overloaded the dev Stacker, took
the thread lock and a slot under other agents' names, and shipped into the ship-copy fixture
three times before it was found and stopped by PID. Run `npm test`, or name the files:
`node --experimental-strip-types --test test/<file>.test.ts`. Check that a variable holding the
file list is not empty before the command runs. A harness's entry file should exit at once when
it finds itself under the test runner (`process.env.NODE_TEST_CONTEXT` is set): owners add that
line to their own entry files.
