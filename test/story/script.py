#!/usr/bin/env python3
"""Writes docs/story.md from the last story run (test/reports/story.json) and the fixture record, so the script's numbers are the run's."""
import json, os
R = os.path.join(os.path.dirname(__file__), "..", "..")
d = json.load(open(os.path.join(R, "test/reports/story.json")))
f = json.load(open(os.path.join(R, "test/fixtures/raildev-launchpad-app.json")))
t = d["timings"]; b = d["beats"]; q = f["postgres"]["quirks"]
def s(ms):
    v = ms / 1000
    return f"{v:.1f} s" if v < 10 else f"{round(v)} s"
V = {v["version"]: v for v in b["variants"]}
lo, de, rn = (V[k]["result"] for k in ("fix-lowercase", "fix-delete", "fix-rename"))
n = lambda x: f"{x:,}"
local = b.get("local", {}).get("result")
pairs = ", ".join("`" + p.split(" / ")[1] + "` beside `" + p.split(" / ")[0] + "`" for p in q["pairs"])
t3 = None
p3 = os.path.join(R, "test/reports/story-t3.json")
if os.path.exists(p3): t3 = json.load(open(p3))
t3line = ("not run: " + t3["notRun"]) if t3 and t3.get("notRun") else (f"{t3['result']}, {t3['passed']} of {t3['total']} checks, {t3['threads']} thread(s), {t3['turns']} turn(s), {t3['model']}, {t3['startedAt'][:16].replace('T',' ')} UTC (`test/reports/story-t3.json`)" if t3 else "no run has left a report")
out = f"""# The story: a change that passes everywhere except production

The script for a live run and for the top of the proof page. It is told on Launchpad, the real microblog app in `launchpad/`, and its production fixture on raildev (`test/fixtures/raildev-launchpad-app.json`). Numbers are from the last run of `test/story/run.ts` (API level, no LLM; {d['startedAt'][:16].replace('T',' ')} UTC, {d['result']}, {d['passed']} of {d['total']} checks) and live in `test/reports/story.json`; the proof page reads them from there through `docs/proof/facts.json`, and this file is regenerated from them by `python3 test/story/script.py`. They move from run to run.

## The story

Launchpad is a microblog. `@Sam` and `@sam` should not be two people, so a developer asks their coding agent for the obvious fix: one account per handle, whatever its case. The agent writes a migration, a unique index on `lower(handle)`.

On the developer's machine it passes. `rlocal up` starts the api on an empty Postgres, the app's small seed goes in ({n(local['rows']['before']['users']) if local else '300'} users, every handle lower case), the migration applies.

Production is different in a way no schema shows. {q['handlesHeldTwice']} accounts hold an older account's handle in another case: {pairs}. {q['handlesHeldTwice']} rows out of {n(f['postgres']['seed']['users']['count'])}. They are different people, with {q['postsByTheNewerAccounts']} posts between them.

So the agent asks Railway for one sandbox with copy-on-write forks of production's database and cache volumes mounted in it. The request returns in {s(t['baseCreateRequestMs'])}, both forks included. Postgres starts on that data and answers {s(t['baseFirstQueryMs'])} later with all {n(f['postgres']['seed']['posts']['count'])} posts. The api and the web start beside it; {s(t['createToAppMs'])} after the request the real app is open at the sandbox's own address, on production's posts. The same migration, on those rows, fails: `{b['naive']['result']['error']}`. From nothing to that error: {s(t['createToFailureMs'])}.

Each of three possible fixes changes the data it runs on, so each needs its own untouched copy. The agent forks the sandbox three times (disk and both volumes, {s(t['forkRequestMsMin'])} to {s(t['forkRequestMsMax'])} per request) and runs one fix in each fork at once: {s(t['parallelWallMs'])} of wall time.

- Lower-case every handle first: fails. The older account already holds the lower-case handle.
- Delete the newer accounts: goes green. {de['lost']['users']} people are gone, with {de['lost']['posts']} posts (theirs, and other people's replies to them), {de['lost']['follows']} follows and {de['lost']['likes']} likes.
- Rename the newer account of each pair (`{b['kept']['renamesText'].split(', ')[0]}`), record the rename: passes. All {n(rn['rows']['after']['users'])} users, {n(rn['rows']['after']['posts'])} posts, {n(rn['rows']['after']['follows'])} follows and {n(rn['rows']['after']['likes'])} likes remain, unchanged.

The agent keeps the third fork, opens the app there (the renamed profile, its posts intact) and destroys the rest. Production's counts and checksums are what they were before any of it.

**Why this is impossible without real data and forks:** without the real data nobody sees the failure, or the {de['lost']['posts']} posts the "green" fix deletes; without forks there is one copy to try on, and the first wrong fix spoils it.

## The change, in the repo

`launchpad/apps/api/migrations/pending/`: `unique-handles-naive.sql` and three candidates, `unique-handles-fix-lowercase.sql`, `unique-handles-fix-delete.sql`, `unique-handles-fix-rename.sql`. Two commands, both run from `apps/api` against `DATABASE_URL`, both print one line of JSON:

```
bun run src/migrate.ts --pending unique-handles-<naive | fix-lowercase | fix-delete | fix-rename> --json     # the app's own: ok, duration_ms, steps, error
bun run migrations/pending/unique-handles.measure.ts <naive | fix-lowercase | fix-delete | fix-rename>        # measured: ok, acceptable, verdict, error, duration_ms, lock_ms,
                                                                                                             # rows before/after and lost (users, posts, follows, likes), preserved.*
```

`lock_ms` is the longest a concurrent write to `users` or `posts` waited while the change ran (a second connection keeps writing one row of each and rolling back). The app's pre-deploy (`bun run src/migrate.ts`) never looks in `pending/`; the selector the prompts introduce is the pre-deploy line itself, `bun run src/migrate.ts && bun run src/migrate.ts --pending <name> --json`, edited in the agent's working tree.

The first telling of this story, on the toy demo's `customers`/`orders` (a unique index on `lower(email)`), is kept as `test/story/run-toy.ts` and `demo/apps/api/changes/case-insensitive-email/`; it passed 46 of 46 on 12-04 (`test/reports/story-toy.json`).

## The script

What the person types is plain language, with no tool names. "View" is the MCP app frame that appears in the T3 Code thread; "sidecar" is the dashboard panel for the sandbox (`https://railway-develop.com/project/<project>/sandboxes/<sandbox>/panel?environmentId=<environment>`), open beside T3; "preview" is the sandbox's own HTTPS address for `web`, in the sidecar's Preview tab or a browser.

Status: the numbers and the two app pictures are measured (API level). The same story through the MCP server from a real thread is `test/story/t3.ts`: {t3line}.

| Beat | The person types | On screen | Numbers to say out loud (key in `story.json`) |
|---|---|---|---|
| 1. It passes here | "There's a pending database migration in apps/api/migrations/pending: unique-handles-naive (handles unique whatever their case). A pending migration is tried by adding it to the api's pre-deploy command in .railway/railway.ts, after the normal one: `bun run src/migrate.ts && bun run src/migrate.ts --pending <name> --json`. It prints one line of JSON, and a failure stops the deploy. Try unique-handles-naive that way with just the api on this machine, and tell me whether it passed." | Bring-up view, local: api Build → Pre-deploy → Deploy all green, db and cache Online. No sidecar yet (nothing is in a sandbox). | passes{f"; {n(local['rows']['before']['users'])} users, {local['handles_held_twice']['before']} handles held twice (`beats.local.result`); `rlocal up` {s(t['localUpMs'])} (`timings.localUpMs`)" if local else ""} |
| 2. Production in a sandbox: look at it, then watch it fail | "That database is empty, so I don't trust it. Run the same thing in a sandbox, on a fork of the real database from the environment, and tell me what the migration does there." Then, pointing at the preview: "Open @{q['pairs'][0].split(' / ')[1]} and @{q['pairs'][0].split(' / ')[0]}." | Bring-up view, sandbox: the sandbox line (4 vCPU / 8 GB, "data: db forked from the environment"), db Online, api stopped at Pre-deploy with the error. Sidecar, Architecture: db with a volume row reading Fork, api Crashed with the reason. Preview: Launchpad itself, production's timeline and the two profiles that differ only by case (`docs/shots/story-app-production-profile.png` is this page, taken by the API-level run). | request {s(t['baseCreateRequestMs'])} with both volume forks (`timings.baseCreateRequestMs`); RUNNING at {s(t['baseRunningMs'])} (`baseRunningMs`); first query {s(t['baseFirstQueryMs'])} after Postgres starts (`baseFirstQueryMs`); app open at {s(t['createToAppMs'])} (`createToAppMs`); {n(f['postgres']['seed']['posts']['count'])} posts, {q['handlesHeldTwice']} handles held twice (`beats.production`); the error (`beats.naive.result.error`); {s(t['createToFailureMs'])} from create to failure (`createToFailureMs`) |
| 3. Three forks, three fixes | "There are three candidate fixes next to it: unique-handles-fix-lowercase, unique-handles-fix-delete and unique-handles-fix-rename. Fork the sandbox three times and try one fix in each fork, all at the same time. For each one tell me: did it pass, and how many users and posts are there afterwards (the api's /api/status has the counts)." | Forks view: base and three forks, each with its own URL and "db: its own fork of base's data, diverging since the fork". Then one bring-up view per fork as each fix is applied there. Sidecar: the fork tree; each fork's panel and preview show its own data. | fork requests {", ".join(s(V[k]['forkRequestMs']) for k in ("fix-lowercase","fix-delete","fix-rename"))} (`beats.variants[].forkRequestMs`); all three RUNNING in {s(t['threeForksRunningMs'])} (`threeForksRunningMs`); three fixes in {s(t['parallelWallMs'])} of wall time for {s(t['parallelSumMs'])} of runs (`parallelWallMs`, `parallelSumMs`); per fix: `duration_ms` {lo['duration_ms']} / {de['duration_ms']} / {rn['duration_ms']} ms, `lock_ms` {lo['lock_ms']} / {de['lock_ms']} / {rn['lock_ms']} ms, posts {n(lo['rows']['after']['posts'])} / {n(de['rows']['after']['posts'])} / {n(rn['rows']['after']['posts'])}, users {n(lo['rows']['after']['users'])} / {n(de['rows']['after']['users'])} / {n(rn['rows']['after']['users'])} (`beats.variants[].result`) |
| 4. Keep one | "Keep the fork whose fix is safe and delete the other two. Then tell me which one you kept, and whether anything in the real environment changed." | Forks view with one fork left. Preview of that fork: the renamed profile, every post still there (`docs/shots/story-app-kept-profile.png`). The agent's last message names `unique-handles-fix-rename`. | {b['kept']['renames']} accounts renamed: {b['kept']['renamesText']} (`beats.kept`); losers destroyed in {s(t['destroyLosersMs'])} (`destroyLosersMs`); production: {n(b['source']['live']['posts']['count'])} posts, users checksum `{b['source']['live']['users']['md5Rows'][:8]}…` before and after (`beats.source`) |

How the measured run differs from the thread, so nobody is misled on stage: at API level the harness starts Postgres, Redis, the api and the web with plain `docker` inside the sandbox, from the source synced in, on the runtime images (`oven/bun:1.4`, `node:24-slim`), and runs the measuring script directly; through the MCP server the same thing happens as `rlocal up` inside the sandbox, with the api built there and the change applied by its pre-deploy, which takes minutes rather than seconds for the first bring-up.

## Reset between runs

Nothing to reset in production: the fixture is never written. `node --experimental-strip-types test/story/run.ts cleanup` destroys any sandbox an interrupted run left (it only knows the ones it created). `node --experimental-strip-types test/fixtures/raildev-launchpad-app.ts verify-source-unchanged` re-reads production's counts and checksums.
"""
open(os.path.join(R, "docs/story.md"), "w").write(out)
story = out.split("## The story")[1].split("## The change")[0]
print("story words:", len(story.split()))
