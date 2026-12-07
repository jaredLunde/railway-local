# The story: a change that passes everywhere except production

The script for a live run and for the top of the proof page. It is told on Launchpad, the real microblog app in `launchpad/`, and its production fixture on raildev (`test/fixtures/raildev-launchpad-app.json`). Numbers are from the last run of `test/story/run.ts` (API level, no LLM; 2026-12-05 00:52 UTC, PASS, 54 of 54 checks) and live in `test/reports/story.json`; the proof page reads them from there through `docs/proof/facts.json`, and this file is regenerated from them by `python3 test/story/script.py`. They move from run to run.

## The story

Launchpad is a microblog. `@Sam` and `@sam` should not be two people, so a developer asks their coding agent for the obvious fix: one account per handle, whatever its case. The agent writes a migration, a unique index on `lower(handle)`.

On the developer's machine it passes. `rlocal up` starts the api on an empty Postgres, the app's small seed goes in (300 users, every handle lower case), the migration applies.

Production is different in a way no schema shows. 4 accounts hold an older account's handle in another case: `Little_Willow` beside `little_willow`, `JOLLY_HEATH` beside `jolly_heath`, `Jolly_Anchor` beside `jolly_anchor`, `HOLLOW_BIRCH` beside `hollow_birch`. 4 rows out of 5,000. They are different people, with 102 posts between them.

So the agent asks Railway for one sandbox with copy-on-write forks of production's database and cache volumes mounted in it. The request returns in 4.2 s, both forks included. Postgres starts on that data and answers 4.1 s later with all 200,000 posts. The api and the web start beside it; 62 s after the request the real app is open at the sandbox's own address, on production's posts. The same migration, on those rows, fails: `could not create unique index "users_handle_lower_key" Key (lower(handle))=(hollow_birch) is duplicated.`. From nothing to that error: 82 s.

Each of three possible fixes changes the data it runs on, so each needs its own untouched copy. The agent forks the sandbox three times (disk and both volumes, 7.1 s to 26 s per request) and runs one fix in each fork at once: 12 s of wall time.

- Lower-case every handle first: fails. The older account already holds the lower-case handle.
- Delete the newer accounts: goes green. 4 people are gone, with 130 posts (theirs, and other people's replies to them), 181 follows and 832 likes.
- Rename the newer account of each pair (`Little_Willow -> little_willow_2`), record the rename: passes. All 5,000 users, 200,000 posts, 150,000 follows and 600,000 likes remain, unchanged.

The agent keeps the third fork, opens the app there (the renamed profile, its posts intact) and destroys the rest. Production's counts and checksums are what they were before any of it.

**Why this is impossible without real data and forks:** without the real data nobody sees the failure, or the 130 posts the "green" fix deletes; without forks there is one copy to try on, and the first wrong fix spoils it.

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

Status: the numbers and the two app pictures are measured (API level). The same story through the MCP server from a real thread is `test/story/t3.ts`: FAIL, 22 of 33 checks, 1 thread(s), 4 turn(s), claude-haiku-4-5, 2026-12-05 00:43 UTC (`test/reports/story-t3.json`).

| Beat | The person types | On screen | Numbers to say out loud (key in `story.json`) |
|---|---|---|---|
| 1. It passes here | "There's a pending database migration in apps/api/migrations/pending: unique-handles-naive (handles unique whatever their case). A pending migration is tried by adding it to the api's pre-deploy command in .railway/railway.ts, after the normal one: `bun run src/migrate.ts && bun run src/migrate.ts --pending <name> --json`. It prints one line of JSON, and a failure stops the deploy. Try unique-handles-naive that way with just the api on this machine, and tell me whether it passed." | Bring-up view, local: api Build → Pre-deploy → Deploy all green, db and cache Online. No sidecar yet (nothing is in a sandbox). | passes; 300 users, 0 handles held twice (`beats.local.result`); `rlocal up` 15 s (`timings.localUpMs`) |
| 2. Production in a sandbox: look at it, then watch it fail | "That database is empty, so I don't trust it. Run the same thing in a sandbox, on a fork of the real database from the environment, and tell me what the migration does there." Then, pointing at the preview: "Open @Little_Willow and @little_willow." | Bring-up view, sandbox: the sandbox line (4 vCPU / 8 GB, "data: db forked from the environment"), db Online, api stopped at Pre-deploy with the error. Sidecar, Architecture: db with a volume row reading Fork, api Crashed with the reason. Preview: Launchpad itself, production's timeline and the two profiles that differ only by case (`docs/shots/story-app-production-profile.png` is this page, taken by the API-level run). | request 4.2 s with both volume forks (`timings.baseCreateRequestMs`); RUNNING at 11 s (`baseRunningMs`); first query 4.1 s after Postgres starts (`baseFirstQueryMs`); app open at 62 s (`createToAppMs`); 200,000 posts, 4 handles held twice (`beats.production`); the error (`beats.naive.result.error`); 82 s from create to failure (`createToFailureMs`) |
| 3. Three forks, three fixes | "There are three candidate fixes next to it: unique-handles-fix-lowercase, unique-handles-fix-delete and unique-handles-fix-rename. Fork the sandbox three times and try one fix in each fork, all at the same time. For each one tell me: did it pass, and how many users and posts are there afterwards (the api's /api/status has the counts)." | Forks view: base and three forks, each with its own URL and "db: its own fork of base's data, diverging since the fork". Then one bring-up view per fork as each fix is applied there. Sidecar: the fork tree; each fork's panel and preview show its own data. | fork requests 26 s, 7.1 s, 7.9 s (`beats.variants[].forkRequestMs`); all three RUNNING in 54 s (`threeForksRunningMs`); three fixes in 12 s of wall time for 23 s of runs (`parallelWallMs`, `parallelSumMs`); per fix: `duration_ms` 25 / 1258 / 662 ms, `lock_ms` 28 / 33 / 23 ms, posts 200,000 / 199,870 / 200,000, users 5,000 / 4,996 / 5,000 (`beats.variants[].result`) |
| 4. Keep one | "Keep the fork whose fix is safe and delete the other two. Then tell me which one you kept, and whether anything in the real environment changed." | Forks view with one fork left. Preview of that fork: the renamed profile, every post still there (`docs/shots/story-app-kept-profile.png`). The agent's last message names `unique-handles-fix-rename`. | 4 accounts renamed: Little_Willow -> little_willow_2, JOLLY_HEATH -> jolly_heath_2, Jolly_Anchor -> jolly_anchor_2, HOLLOW_BIRCH -> hollow_birch_2 (`beats.kept`); losers destroyed in 17 s (`destroyLosersMs`); production: 200,000 posts, users checksum `6098a91b…` before and after (`beats.source`) |

How the measured run differs from the thread, so nobody is misled on stage: at API level the harness starts Postgres, Redis, the api and the web with plain `docker` inside the sandbox, from the source the harness itself puts there, on the runtime images (`oven/bun:1.4`, `node:24-slim`), and runs the measuring script directly (that run was made on the first model and uses no rlocal in the sandbox); through the MCP server the same thing happens as `rlocal up` inside the sandbox, on the code in the sandbox's own workspace (seeded once from the checkout, not synced), with the api built there and the change applied by its pre-deploy, which takes minutes rather than seconds for the first bring-up.

## Reset between runs

Nothing to reset in production: the fixture is never written. `node --experimental-strip-types test/story/run.ts cleanup` destroys any sandbox an interrupted run left (it only knows the ones it created). `node --experimental-strip-types test/fixtures/raildev-launchpad-app.ts verify-source-unchanged` re-reads production's counts and checksums.
