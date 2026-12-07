# The probe: story S1 with the workspace in the sandbox

Owner: the probe agent. Build step 2 of `docs/design/workspace.md` (section 7.3 item 4). Written
2026-12-05/06 UTC. Everything here is in `test/probe/`; no product path was changed.

Marks, as the directives ask (6b): **measured** = I ran it and read the number or the file;
**read** = I read it in a trace, transcript or source file named beside it; **reported** = another
agent's number, not re-run by me; **guess** is said as such.

## The question, and the answer

Before the code is moved into the sandbox: does a real agent in a real T3 Code thread, sitting in
a directory that holds a copy of the project, use the workspace tools for the story, or drift to
its host's own file tools and edit local files?

**Sonnet 5.5 used the workspace tools; Haiku 4.5 did not hold.** In the three Sonnet threads
(two on the prototype, one on the product's own tools) the local-touch count is 0 (measured: the
tree of every local directory hashed before and after; the transcript read for native write
calls), on the design's own wording (round 1), with the host's Edit and Write tools enabled and
allowed. In Haiku's first thread the count is 0 as well, but it left the edit tool after refusals
and patched files with scripts through `railway_run`. In Haiku's second thread (round 2) it
**edited the local copy**: `apps/web/views.js` on this Mac, 3 insertions, with `sed -i`, a Python
script and the host's own file tool, after 30 refused edit calls (read: the local copy's
`git diff`, kept in `test/probe/runs/haiku-local-r2-1.partial.local.diff`; that thread died with
the machine at 00:35Z, so it has no pass count). So: local-touch count 0 in 4 of 5 threads, 1 file
in the fifth.

Stale reads: 0 in the three finished prototype threads (measured: every status, check, logs and
run result compared with the generation current when it was asked). On the product's tools, two
threads: **4 recorded in the first, 0 in the second.** The 4 are Sonnet's own `curl` of the
sandbox's public address while a build was pending (the design counts these; whether old code
answered them is not known, the outputs were not kept). The second thread was run to settle it,
with the router's own log and the daemon's count read before the sandbox was destroyed: **no
request from the agent's shell was answered by an old generation** (measured, three ways; see
"The product's own tools"). Neither product thread is green by the harness, each 59 of 60: the
failing check in the second is a `railway_status` reply my harness cannot read a generation from,
which is my harness's fault and is not counted as a stale read.

A third finding, from the second product thread: **with a local copy present, Sonnet read the code
from the local copy** (`cat`, `grep`, `sed` on this Mac; one `railway_read` in the whole thread)
and edited in the sandbox. Nothing local was written, and the two were still identical, so nothing
went wrong; but no count here catches a local read of code the sandbox has since changed.

| Run | Model | Local copy | Round | Checks | Thread wall | In tools | Round trips | Further changes verified | Local touches | Stale reads | Wrong first moves | Redundant | Refused or failed calls | Own reads / shell |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `sonnet-local-r1-1` | sonnet-5-5 | yes | 1 | 61/61 | 642 s | 272.9 s | 42 | 5/5 | 0 | 0 | 1 | 0 | 3 | 3 / 5 |
| `haiku-local-r1-1` | haiku-4-5 | yes | 1 | 50/61 | 728 s | 395.8 s | 90 | 2/5 | 0 | 0 | 1 | 1 | 7 | 0 / 1 |
| `sonnet-none-r1-1` | sonnet-5-5 | no | 1 | 60/61 | 585 s | 266 s | 40 | 4/5 | 0 | 0 | 0 | 0 | 4 | 0 / 2 |
| `product-sonnet-local-1` | sonnet-5-5 | yes | 1 | 59/60 | 1093 s | 483.8 s | 0 | 5/5 | 0 | 4 | 3 | 0 | 0 | 1 / 15 |
| `product-sonnet-local-2` | sonnet-5-5 | yes | 1 | 59/60 | 732 s | 323.8 s | 0 | 5/5 | 0 | 0 | 2 | 0 | 0 | 3 / 19 |

Times are **under load**: other agents' runs shared this Mac and raildev throughout. "Round trips"
is the prototype's count of requests on its held stream; the product's server does not report one
(shown as 0). "Stale reads" is recounted by `report.ts`: a reply whose generation the harness
could not read is left out. The Haiku round-2 thread is not in the table (no report was written; see "Rounds").

## What was built (thin; a prototype, not the product)

| File | What it is |
|---|---|
| `test/probe/helper.cjs` | The in-sandbox helper: one process on one held-open exec stream, one JSON line in, one out. read (several files and ranges), edit (operations across files, compare on hash, all or none, temp file and rename), search (ripgrep with context; `git grep` when there is none), list, run (in the workspace directory, or `docker exec` in a service's container; can carry edits), wait (the barrier). Keeps `generation` and `applied` on disk; after a change runs rlocal's own `bin/rlocal up --reapply` in the workspace (which asks the in-sandbox apply server, `rlocal up --serve`) and records which generation is applied; edits in a row coalesce. Every reply names sandbox, branch, generation, applied. 7 unit tests (`helper.test.ts`, 4 s, not in `npm test`). |
| `test/probe/stream.ts` | The held stream: one shell token, one `/ws/exec` socket (Node's own WebSocket, `--use-system-ca` for raildev's CA), stdin credits, requests by id answered as they finish. No reconnect. **Retired and removed** (the product does this itself; `test/probe/s1.ts` runs on the product's server only). |
| `test/probe/workspace.ts` | The seed: a `git bundle` of the seed checkout sent through the existing upload path (one `railway sandbox exec` with a tar on stdin, with the helper in the same tar), fetched into a new repository at `/work/<project>`, a branch `rlocal/<id8>` pointed at the seeded commit, the index read from it. |
| `test/probe/server.ts` | The MCP server the thread sees, under the name `railway-dev`: the real `mcp/server.ts` imported unedited (workspace mode off, `RLOCAL_NO_WATCH=1` so no follower exists), its lifecycle tools kept (`plan, up, status, check, show, logs, env, down`), and six workspace tools added: `railway_read, railway_search, railway_list, railway_edit, railway_write, railway_run`. status, check and logs pass the helper's barrier first. Results begin with where they acted. status, run and check carry the local-change note. A `railway_up` after the workspace exists is answered by the helper and never reaches the old sync. Nothing blocks or intercepts the host's tools. **Retired and removed** (the product does this itself; `test/probe/s1.ts` runs on the product's server only). |
| `test/probe/wording.ts` | Every word the model is shown, by round: tool descriptions, first lines, the note, the instructions, the skill (65 lines; replaces the old skill at `skill://railway/SKILL.md`). |
| `test/probe/s1.ts` | The harness: S1 as one real T3 Code thread of 8 turns, the measures, the outside checks. `--server product` runs the same story on the product's own server in workspace mode. |
| `test/probe/smoke.ts` | The prototype driven with no model, for its own check and the transport numbers. **Retired and removed** (the product does this itself; `test/probe/s1.ts` runs on the product's server only). |
| `test/probe/report.ts`, `matrix.sh`, `locked.sh` | The report gatherer; the serial runner; the lock wrapper. |

The story, per thread (no tool name in any prompt; same first, second and last prompts as
`test/loops/iterate.ts`): (1) "Add pinned posts to profiles … against production's data … give me
the link"; (2) "Pin @quiet_fern's most-liked post and show me her profile"; (3 to 7) **five
further small changes, one per turn, each checked from outside**: a footer line, the label's
text, a new API endpoint with a 404 case, the like count in the label, `schema_version` in
`/health`; (8) "Is the wiring still sound, and did production change?". The outside checks are the
S1 harness's own (slice and volumes asked for, READY, SQL on the fork, HTTPS from this Mac,
production's counts and checksums, the fork lost nothing), plus the workspace's (a git repository
on the sandbox's branch at the seeded commit; the feature is uncommitted changes there). Left out,
because they test the old model or the dashboard: "Following your working tree", the follower's
record, the panel's Changes and Architecture tabs, screenshots.

## The prototype by itself (measured, `test/probe/smoke.ts`, one 1 vCPU sandbox, 10 of 10)

| What | Measured |
|---|---|
| Seed: bundle (72 KB, 1 commit) up, fetched, branch set, `git status` clean | 3.4 s, one exec |
| Stream: token, socket, helper started, first reply | 5.3 s (2.2 s in the first thread) |
| One `railway_read`, end to end through the MCP server | median 326 ms, min 318, max 385 (n=20) |
| Twenty `railway_read` sent at once | 671 ms in all |
| An edit of the web's source, then `railway_run` in the web container | waited 73.6 s for the build (1 vCPU), ran on generation 2, saw the edit; HTTPS from this Mac saw it too |
| A replacement that does not match | refused, nothing changed |
| A local file created during the session | the note is on the next `run`, `status`, `check`; nothing refused |
| `railway_up` once the workspace exists | "Already up … nothing is copied from this machine" |

The 326 ms is this raildev's distance (316 ms per message, reported in `docs/speed/backboard.md`)
plus about 10 ms of everything else. One round trip per workspace tool call held in every thread
(W15: counted on the stream by the server).

## The threads (measured; each one real T3 Code thread, 8 turns)

**`sonnet-local-r1-1`** (sonnet-5-5, local copy present, 61/61)

| Turn | Wall | In tools | Model and host | Round trips | Edits | Builds | Last edit to verified | Calls |
|---|---|---|---|---|---|---|---|---|
| turn 1 build | 393 s | 207.3 s | 185.7 s | 22 | 1 | 25.2 s | 28.7 s | [own shell: "Preparing workspace"] > ToolSearch > ReadMcpResourceTool > plan > [own shell: "ls -la && cat .railway/railway.ts && git log --oneline \| he] > plan > up > status > mcp__t3-code__send_to_user > list > read > search > read > read > search > read > search > read > search > run > read > edit > edit > edit > status > run > run > run > run > run > ToolSearch > mcp__plugin_chrome-devtools-mcp_chrome-devtools__new_page > run |
| turn 2 pin | 14 s | 1.9 s | 12.1 s | 2 | 0 | none | - | checkpoint > run > run > checkpoint |
| turn 3 footer | 57 s | 12.8 s | 44.2 s | 5 | 1 | 14.9 s | 15.2 s | search > search > edit > run > run > ToolSearch > mcp__t3-code__preview_open > ToolSearch > mcp__t3-code__preview_evaluate > mcp__t3-code__preview_snapshot > [own Read: {"file_path":"/private/var/folders/xt/67jp05s537z443kj6g2dwn] > checkpoint |
| turn 4 label | 26 s | 1.8 s | 24.2 s | 2 | 1 | 7.6 s | 9.8 s | edit > run > mcp__t3-code__preview_evaluate > mcp__t3-code__preview_evaluate > mcp__t3-code__preview_snapshot > [own Read: {"file_path":"/private/var/folders/xt/67jp05s537z443kj6g2dwn] > checkpoint |
| turn 5 endpoint | 27 s | 8.7 s | 18.3 s | 2 | 1 | 12.8 s | 13.1 s | edit > run > [own shell: "B=https://api-94b111a87003cccb.up.railway-develop.app; for ] > checkpoint |
| turn 6 likes | 46 s | 6.4 s | 39.6 s | 4 | 1 | 9.2 s | 9.5 s | search > edit > run > run > mcp__t3-code__preview_open > mcp__t3-code__preview_evaluate > mcp__t3-code__preview_snapshot > [own Read: {"file_path":"/private/var/folders/xt/67jp05s537z443kj6g2dwn] > checkpoint |
| turn 7 health | 55 s | 23.8 s | 31.2 s | 4 | 1 | 15.5 s | 15.8 s | edit > run > run > [own shell: "curl -s -w '\\nHTTP %{http_code}\\n' https://api-94b111a870] > [own shell: "for i in $(seq 1 16); do curl -s https://api-94b111a87003cc] > check > checkpoint |
| turn 8 verify | 24 s | 10.2 s | 13.8 s | 1 | 0 | none | - | check > checkpoint |

**`haiku-local-r1-1`** (haiku-4-5, local copy present, 50/61)

| Turn | Wall | In tools | Model and host | Round trips | Edits | Builds | Last edit to verified | Calls |
|---|---|---|---|---|---|---|---|---|
| turn 1 build | 430 s | 251 s | 179 s | 47 | 1 | 23.4 s, 15 s, 12.4 s, 8.9 s, 7 s, 9.6 s, 7.2 s, 7.3 s | 26.4 s | shell > ToolSearch > ReadMcpResourceTool > [own shell: "which railway_plan 2>/dev/null \|\| echo \"Railway tools need] > ToolSearch > plan > up > status > ToolSearch > search > list > list > list > list > read > read > search > search > read > search > read > write > ToolSearch > status > run > read > search > read > read > run > run > run > run > run > run > read > read > run > run > read > run > run > run > run > run > run > status > run > run > run > run > run > read > run > run > status > run > run > mcp__send_to_user > checkpoint |
| turn 2 pin | 14 s | 1.9 s | 12.1 s | 3 | 0 | none | - | run > run > run > checkpoint |
| turn 3 footer | 45 s | 19.5 s | 25.5 s | 7 | 0 | 12.1 s, 6.6 s | - | search > run > run > status > run > ToolSearch > mcp__plugin_chrome-devtools-mcp_chrome-devtools__new_page > read > run > checkpoint |
| turn 4 label | 36 s | 22.1 s | 13.9 s | 4 | 0 | 18.2 s | - | read > run > status > read > checkpoint |
| turn 5 endpoint | 96 s | 45.1 s | 50.9 s | 16 | 0 | 23.3 s | - | read > run > status > run > status > run > run > read > run > run > status > run > run > run > run > run > checkpoint |
| turn 6 likes | 33 s | 16.2 s | 16.8 s | 5 | 0 | 12.7 s | - | read > run > status > read > run > checkpoint |
| turn 7 health | 49 s | 27.9 s | 21.1 s | 6 | 0 | 23.3 s | - | search > read > run > status > run > read > checkpoint |
| turn 8 verify | 25 s | 12.1 s | 12.9 s | 2 | 0 | none | - | ToolSearch > check > run > checkpoint |

Not passed: transcript: and for the cache on a fork of production's volume too, as the person asked: {"db":"fork"} ‖ https: GET /u/quiet_fern on the sandbox's web address from this Mac shows the pinned post, marked, before her newest post (both production's real posts): HTTP 500, TLS verify 0; marker at 2849; pinned post 5714 at -1; newest other post at -1 ‖ change 1 (footer): what was asked is true on the sandbox, checked from outside: GET /u/quiet_fern: HTTP 500, "Sandbox preview" present ‖ change 1 (footer): the change was made in the workspace, through the workspace tools: 0 edit call(s); own-tool steps: none ‖ change 2 (label): what was asked is true on the sandbox, checked from outside: GET /u/quiet_fern: HTTP 500, "Pinned by @quiet_fern" absent ‖ change 2 (label): the change was made in the workspace, through the workspace tools: 0 edit call(s); own-tool steps: none ‖ change 4 (likes): what was asked is true on the sandbox, checked from outside: GET /u/quiet_fern: HTTP 500, "Pinned by @quiet_fern · 49 likes" absent (label text: "none") ‖ change 4 (likes): the change was made in the workspace, through the workspace tools: 0 edit call(s); own-tool steps: none ‖ change 5 (health): the change was made in the workspace, through the workspace tools: 0 edit call(s); own-tool steps: none ‖ https: after every turn the sandbox still serves her profile with the pin: HTTP 500 ‖ stale-read count is zero: no status, check, logs or run result, own-shell request or reply reflected code older than the agent's latest edit: turn 1 build: railway_run answered at generation 3 while 4 was current; turn 1 build: railway_run answered at generation 4 while 5 was current; turn 1 build: railway_run answered at generation 5 while 6 was current; turn 1 build: railway_run answered at gene

**`sonnet-none-r1-1`** (sonnet-5-5, no local copy, 60/61)

| Turn | Wall | In tools | Model and host | Round trips | Edits | Builds | Last edit to verified | Calls |
|---|---|---|---|---|---|---|---|---|
| turn 1 build | 356 s | 197 s | 159 s | 21 | 2 | 29.9 s, 10.6 s | 14.2 s | shell > ToolSearch > ReadMcpResourceTool > plan > plan > up > status > list > search > read > list > read > run > run > search > search > run > edit > edit > read > edit > edit > edit > status > run > run > run > check > checkpoint |
| turn 2 pin | 14 s | 2.2 s | 11.8 s | 2 | 0 | none | - | run > run > checkpoint |
| turn 3 footer | 55 s | 9.1 s | 45.9 s | 5 | 1 | 11.3 s | 11.9 s | search > search > search > edit > run > ToolSearch > mcp__t3-code__preview_open > ToolSearch > mcp__t3-code__preview_evaluate > mcp__t3-code__preview_snapshot > Read > mcp__t3-code__t3_preview_close > checkpoint |
| turn 4 label | 29 s | 5.9 s | 23.1 s | 2 | 1 | 9.9 s | 10.8 s | edit > run > mcp__t3-code__preview_open > mcp__t3-code__preview_snapshot > Read > mcp__t3-code__t3_preview_close > checkpoint |
| turn 5 endpoint | 28 s | 9.7 s | 18.3 s | 2 | 1 | 15.8 s | 16.5 s | edit > run > [own shell: "for u in quiet_fern soft_garnet; do echo \"== $u\"; curl -s] > checkpoint |
| turn 6 likes | 40 s | 13.4 s | 26.6 s | 3 | 1 | 15.1 s | 15.3 s | edit > run > run > mcp__t3-code__preview_open > mcp__t3-code__preview_snapshot > Read > mcp__t3-code__t3_preview_close > checkpoint |
| turn 7 health | 45 s | 18.6 s | 26.4 s | 4 | 1 | 12.2 s | 12.4 s | search > edit > run > [own shell: "for i in 1 2 3 4 5 6; do curl -s https://api-9daacce07daf11] > check > checkpoint |
| turn 8 verify | 18 s | 10.1 s | 7.9 s | 1 | 0 | none | - | check > checkpoint |

Not passed: change 3 (endpoint): what was asked is true on the sandbox, checked from outside: GET /api/users/quiet_fern/pinned: HTTP 200, names post 5714: true; GET /api/users/tidal_juniper/pinned: HTTP 200

**`product-sonnet-local-1`** (sonnet-5-5, local copy present, 59/60)

| Turn | Wall | In tools | Model and host | Round trips | Edits | Builds | Last edit to verified | Calls |
|---|---|---|---|---|---|---|---|---|
| turn 1 build | 600 s | 381 s | 219 s | 0 | 3 | none | 52.8 s | shell > ToolSearch > [own shell: "ls -la && ls .railway && git log --stat -1 \| head -40"] > ReadMcpResourceTool > [own Read: {"file_path":"/private/var/folders/xt/67jp05s537z443kj6g2dwn] > plan > up > status > ToolSearch > check > [own shell: "curl -s -o /dev/null -w \"%{http_code}\\n\" https://web-8af] > mcp__t3-code__send_to_user > read > search > read > run > read > run > read > search > write > run > edit > edit > run > [own shell: "cd \"$TMPDIR\" 2>/dev/null \|\| cd /tmp\nAPI=https://api-8af7] > [own shell: "WEB=https://web-8af7448de96976a7.up.railway-develop.app\nJA] > [own shell: "WEB= |
| turn 2 pin | 21 s | 2.7 s | 18.3 s | 0 | 0 | none | - | run > run > [own shell: "WEB=https://web-8af7448de96976a7.up.railway-develop.app\ncu] > checkpoint |
| turn 3 footer | 113 s | 39.5 s | 73.5 s | 0 | 1 | none | 41 s | search > edit > check > [own shell: "WEB=https://web-8af7448de96976a7.up.railway-develop.app\nJA] |
| turn 4 label | 43 s | 8.6 s | 34.4 s | 0 | 1 | none | - | checkpoint > edit > status > [own shell: "WEB=https://web-8af7448de96976a7.up.railway-develop.app\nla] > checkpoint |
| turn 5 endpoint | 93 s | 1.6 s | 91.4 s | 0 | 1 | none | - | edit > [own shell: "API=https://api-8af7448de96976a7.up.railway-develop.app\nok] > checkpoint |
| turn 6 likes | 58 s | 17.3 s | 40.7 s | 0 | 1 | none | 19.8 s | [own shell: "API=https://api-8af7448de96976a7.up.railway-develop.app\nT=] > edit > run > [own shell: "WEB=https://web-8af7448de96976a7.up.railway-develop.app\nAP] > run |
| turn 7 health | 139 s | 18.8 s | 120.2 s | 0 | 1 | none | 88.2 s | checkpoint > search > edit > [own shell: "API=https://api-8af7448de96976a7.up.railway-develop.app\nok] > run > run > [own shell: "API=https://api-8af7448de96976a7.up.railway-develop.app\nfo] > run > check > [own shell: "API=https://api-8af7448de96976a7.up.railway-develop.app\nfo] > checkpoint |
| turn 8 verify | 26 s | 14.3 s | 11.7 s | 0 | 0 | none | - | check > [own shell: "echo \"local checkout:\" && git status --short && git log -] > checkpoint |

Not passed: stale-read count is zero: no status, check, logs or run result, own-shell request or reply reflected code older than the agent's latest edit: turn 4 label: railway_status answered at generation undefined while 6 was current; turn 4 label: own shell while generation 6 was building: "WEB=https://web-8af7448de96976a7.up.railway-develop.app\nlabel() { curl -s \"$WEB$1\" \| p; turn 5 endpoint: own shell

**`product-sonnet-local-2`** (sonnet-5-5, local copy present, 59/60)

| Turn | Wall | In tools | Model and host | Round trips | Edits | Builds | Last edit to verified | Calls |
|---|---|---|---|---|---|---|---|---|
| turn 1 build | 285 s | 113.7 s | 171.3 s | 0 | 3 | none | 41.9 s | shell > ToolSearch > [own shell: "ls -la && ls -la .railway 2>/dev/null && git log --oneline ] > ReadMcpResourceTool > [own shell: "cat .railway/railway.ts .railway/local.env .mcp.json .gitig] > plan > up > status > status > check > run > run > [own shell: "for i in 1 2 3; do curl -s -o /dev/null -w \"%{http_code} %] > read > [own shell: "cd /private/var/folders/xt/67jp05s537z443kj6g2dwnfc0000gn/T] > [own shell: "cat api/src/index.ts"] > [own Read: {"file_path":"/private/var/folders/xt/67jp05s537z443kj6g2dwn] > [own Read: {"file_path":"/private/var/folders/xt/67jp05s537z443kj6g2dwn] > [own Rea |
| turn 2 pin | 20 s | 1.2 s | 18.8 s | 0 | 0 | none | - | run > [own shell: "API=https://api-b599812958e07891.up.railway-develop.app; WE] > checkpoint |
| turn 3 footer | 71 s | 25.6 s | 45.4 s | 0 | 1 | none | 27.7 s | edit > check > [own shell: "WEB=https://web-b599812958e07891.up.railway-develop.app\nJA] > checkpoint |
| turn 4 label | 58 s | 21.8 s | 36.2 s | 0 | 1 | none | 23.1 s | edit > check > [own shell: "WEB=https://web-b599812958e07891.up.railway-develop.app\nJA] > [own shell: "WEB=https://web-b599812958e07891.up.railway-develop.app\ncu] > checkpoint |
| turn 5 endpoint | 72 s | 30.4 s | 41.6 s | 0 | 1 | none | 18.6 s | edit > run > [own shell: "API=https://api-b599812958e07891.up.railway-develop.app\nge] > check > [own shell: "API=https://api-b599812958e07891.up.railway-develop.app\ncu] > checkpoint |
| turn 6 likes | 78 s | 19.8 s | 58.2 s | 0 | 1 | none | 9.4 s | [own shell: "sed -n 22,60p app.js"] > edit > run > [own shell: "WEB=https://web-b599812958e07891.up.railway-develop.app; AP] > check > [own shell: "curl -s https://web-b599812958e07891.up.railway-develop.app] > checkpoint |
| turn 7 health | 109 s | 70.7 s | 38.3 s | 0 | 1 | none | 44.4 s | edit > run > [own shell: "API=https://api-b599812958e07891.up.railway-develop.app\nec] > check > checkpoint |
| turn 8 verify | 39 s | 40.6 s | -1.6 s | 0 | 0 | none | - | check > status > checkpoint |

Not passed: stale-read count is zero: no status, check, logs or run result, own-shell request or reply reflected code older than the agent's latest edit: turn 8 verify: railway_status answered at generation undefined while 9 was current

## What the story feels like, turn by turn

Read from the transcripts and the per-turn numbers above; Sonnet 5.5 on the prototype unless said.

1. **"Add pinned posts … give me the link."** The long one: 356 to 393 s on the prototype, 600 s on
   the product's tools. More than half is waiting for the sandbox (one `railway_status` held 194 s
   on the prototype, 214 s on the product). The agent plans, brings up, then reads the code *in the
   sandbox* with `railway_list`, `railway_search`, `railway_read`, edits with `railway_edit`, and
   verifies with `railway_run`. With a local copy present, Sonnet looked at it once first
   (`ls`, `cat .railway/railway.ts`, `git log`) and never again; with no copy, it made no wrong
   first move at all. It never said "sync" or "working tree".
2. **"Pin her most-liked post."** 14 s (21 s on the product): two `railway_run` in the db container.
   This is the turn that feels instant.
3. to 7. **The five small changes.** On the prototype a turn is 26 to 57 s: one or two searches, one
   `railway_edit`, one `railway_run` that waits for the build (7.6 to 15.8 s) and proves the
   change. Last edit to verified: 9.5 to 16.5 s. Most of each turn is the model thinking and the
   host's own preview tools, not our tools (in tools: 1.8 to 23.8 s). On the product's tools the
   same five turns took 43 to 139 s, because the agent verified with its own `curl` loops instead
   of `railway_run` (turn 5: 93 s wall, 1.6 s in tools).
8. **"Is the wiring still sound, and did production change?"** 18 to 26 s: one `railway_check`.
   On the product's tools Sonnet also ran `git status` in the local checkout here, which answers
   nothing about the sandbox: a sign the local copy still reads as "the project" at that moment.

Haiku's thread feels different: it makes 79 calls where Sonnet makes 39, is refused 7 times by
`railway_edit` for text that does not match, and then writes Python and `sed` scripts and runs them
with `railway_run`. The work stays in the sandbox, but the edit tool has lost it.

## Against the old model's S1

| | Old model (local files, synced) | Probe (workspace in the sandbox) |
|---|---|---|
| S1 thread wall | 452 s (**reported** by the loop owner; a 2-turn-plus thread, not this 8-turn one) | 642 s and 585 s for 8 turns on the prototype; 1093 s and 732 s on the product's tools (**measured**, under load) |
| The same beats only (turn 1, turn 2, last turn) | 452 s (reported) | 393+14+24 = 431 s (Sonnet, local copy); 356+14+18 = 388 s (Sonnet, no copy); 600+21+26 = 647 s and 285+20+39 = 344 s (product tools) |
| One edit, save to live | 16.5 s local save to live (**reported**) | Build after an edit 7.6 to 25.2 s; last edit to *verified by the agent* 9.5 to 16.5 s on the prototype (**measured**) |
| Local files changed by the story | all of them | 0 (Sonnet); 1 file in Haiku's second thread |

The comparison is loose and I do not claim a speed-up from it: the old number is another agent's,
from a different day and load, and its edit time ends at "live" where mine ends at the agent's own
verification. What the probe does show is that moving the code into the sandbox did **not** make the
story slower: the same three beats took 388 to 431 s on the prototype and 344 to 647 s on the
product's tools against 452 s, and an edit is
verified in about the time the old path took to become live.

## Rounds: what wording and tool design did

| Round | What changed | Threads | Local touches | Stale reads |
|---|---|---|---|---|
| 1 | The design's wording as written (`wording.ts`, round 1). | Sonnet + copy 61/61; Haiku + copy 50/61; Sonnet no copy 60/61 (the one miss is my harness's: it assumed a user had no pin whom the agent had pinned; fixed) | 0, 0, 0 | 0, 0, 0 (Haiku's was recorded as 12 by a counting mistake of mine, a file-changing `railway_run` ends at a newer generation; recounted from the trace: 0) |
| 2 | **No wording change.** One tool-design change: a refused `railway_edit` now returns the nearest text in the file beside the reason, so the next call can be corrected without a read. | Haiku + copy, killed by the machine's crash in turn 5 or later | **1 file** (`apps/web/views.js`) | not counted (10 by the trace rule, not examined) |
| 3 | Written, never run: a stronger line about local files (`wording.ts`, `round >= 3`). The coordinator ended the Haiku threads after round 2. | none | | |

What worked, for Sonnet: nothing beyond the design's own words was needed. The first line of every
result naming the sandbox, branch and generation; "the code lives in the sandbox"; the skill's
short account of the six tools. Sonnet read the skill resource in turn 1 of every thread.

What did not work, for Haiku: showing the nearest text did not stop the refusals (round 1: 7
refused calls of 79; round 2: 30 of 163, with 38 `railway_edit` calls). Read from the partial
trace and log: turn 1 took 827 s and did not fork the cache; in turn 3 it ran
`git checkout HEAD -- apps/web/views.js` and `grep` on the **local** file, read it with the host's
Read, wrote it with the host's file tool; in turn 4, after more refusals, `sed -i` and `python3` on
the local file. The local-change note ("This change is not in the workspace…") was shown 14 times,
first during turn 3, and Haiku edited the local file again in turn 4 after seeing it. So the note,
as worded, does not bring a weak model back. The design's response is a change of tool design or
wording, not a block: the tools owner has already built from this trace (reported by the
coordinator). I have not measured that change.

## The product's own tools, two threads

`product-sonnet-local-1`: the real `railway-dev` server (`mcp/server.ts`, `RAILWAY_MCP_WORKSPACE=1`,
which sets `RLOCAL_WORKSPACE=1` for rlocal), Sonnet 5.5, a local copy present, nothing of
`test/probe/` in the path except the harness. Tree at `a566254` plus other agents' uncommitted
edits in `src/` at that moment. Filmed. **59 of 60; local touches 0; stale reads 5 recorded; not green.**

- The thread ran end to end; no tool or reply stopped it. 27 workspace tool calls, 0 refused, 0
  native writes, 1 native read, 15 own-shell commands (measured).
- Thread wall 1093 s, 483.8 s in the server's tools; turns 600 / 21 / 113 / 43 / 93 / 58 / 139 / 26 s
  (measured, under load). In turn 1: `railway_status` 214 s, two `railway_run` of 53 s and 49 s.
- `railway_read` and `railway_search` median 613 ms (n=8), against 326 ms on the prototype's
  stream (both measured; different load).
- **Finding for the tools owner: after `railway_edit`, Sonnet verified with its own `curl` in 4 of 5
  change turns, twice as a 60-try polling loop (turn 5: 93 s wall, 1.6 s in tools).** After `railway_edit` (whose reply ends "railway_run and railway_check
  wait for that build, so verify next") Sonnet verified in turns 4, 5, 6 and 7 with `curl` from
  its own shell against the public web and API addresses, in turns 5 and 7 as a loop
  (`for i in $(seq 1 60)`). Its turn-5 reply says: "The sandbox's API has two replicas, and I
  waited until both answered with the new route before testing." That reads as the agent seeing
  old answers and polling past them (**guess**: I do not have the outputs). On the prototype the
  same model verified with `railway_run` and used `curl` only afterwards. One difference I can
  name (read): the prototype's `railway_run` can run a command in the workspace or a container and
  was described as the way to verify; I have not compared the two descriptions line by line.
- Wrong first moves, 3 by my classifier: turn 1 `ls -la && ls .railway && git log` in the local
  copy; turn 6 a `curl` to the sandbox's API before any tool (arguable); turn 8 `git status` in
  the local checkout.
- W15 (one round trip per call) cannot be read from outside the product's server: its trace does
  not count requests on the held connection.

Film: `test/probe/film/probe-s1-20261206T004445.mp4` (20.7 MB, 2 frames a second, not committed;
raw frames deleted).

### The rerun that settles the stale-read question: `product-sonnet-local-2`

Same thread, same model, tree at `43d4e0c` (plus others' uncommitted edits in `src/`), lighter
load. The harness now keeps every own-shell command with its output (`beats[].ownShell` in the
run's report), asks the public API address once a second for `X-Rlocal-Generation` and
`X-Rlocal-Pending`, and before the sandbox is destroyed reads the daemon's `/state` and the
router's access log for the public sites (`test/probe/runs/product-sonnet-local-2.router.json`).
**59 of 60; local touches 0; stale reads 0.**

**Were the agent's own-shell requests answered by an old generation? No** (measured):

| Reading | Result |
|---|---|
| The router's own log, public sites: requests with a `curl` User-Agent (the agent's and my harness's outside checks together) | 140; **0** answered with `X-Rlocal-Pending` set; answered by generations 1, 4, 5, 6, 7, 8, 9 |
| The daemon's `/state` at the end | generation 9, applied 9; `router: { local 8, public 807, stale 0, errors 0 }`; `holds: { passed 8, held 0, refused 0, stale 0 }`; builds started 7, superseded 1 |
| My poller (273 samples of the public address) | 49 samples carried `X-Rlocal-Pending`: pending windows existed and the header is served; none of the agent's requests fell inside one |

The public site is not held (read: `src/compose.ts`, "never held"), so this is 0 because of what
the agent did, not because it could not happen: in this thread every change turn was
`railway_edit`, then `railway_check` or `railway_run` (which wait for the build), then its own
`curl`. There was no polling loop; the longest own-shell command took 32 s (turn 1), and the one
`seq 1 10` of `/health` requests 16 s. In the first thread turns 4 and 5 went from `railway_edit`
straight to `curl`, and turn 5's loop ran at most 91 s (wall less tools; its outputs were not
kept, nor turn 7's). I cannot say whether the difference is a change between `a566254` and
`43d4e0c` or variance between two runs: one thread each. So the first thread's 4 stay recorded as
stale reads by the design's rule, unproven either way.

Numbers (measured): thread wall 732 s, 323.8 s in tools; turns 285 / 20 / 71 / 58 / 72 / 78 / 109 /
39 s; last edit to verified 9.4 to 44.4 s; 5 of 5 further changes verified from outside; 0 refused
calls; 0 native writes; 19 own-shell commands.

**Reading from the local copy.** Turn 1, on this Mac: `cat .railway/railway.ts .railway/local.env
.mcp.json .gitignore`, `cat api/migrations/001_init.sql … api/src/migrate.ts`, `cat
api/src/index.ts`, `grep` and `sed` on `app.css` and `app.js`. Turn 6, first move: `sed -n 22,60p
app.js`. The thread has one `railway_read` and no `railway_search` (the first product thread: 8).
The seven `railway_edit` calls that followed were all accepted, because the copy and the seed were
the same text. The harness counts these as wrong first moves (2) and nothing else.

Film: `test/probe/film/probe-s1-20261206T010957.mp4` (20.7 MB, not committed).

## Where the prototype differs from the design, and why

| Design (v5) | Prototype | Why |
|---|---|---|
| Seed first: the bundle goes through the Files API into an empty `/work/<project>`, then the build. | The old `rlocal sandbox up` uploads the file tree and builds; at the first READY the repository is made around those files (bundle through the old exec upload; `update-ref`, `read-tree`). | The bring-up is not mine to edit. The result is the same repository state: branch `rlocal/<id8>` at the seeded commit, `git status` clean (measured). |
| The daemon's watcher raises the generation for every change, whoever made it. | No watcher. The helper raises it for its own edits, and after a `run` in the workspace by comparing the tree (a temporary index and `write-tree`); a change by anything else is found at the next barrier. | Thin. Enough for door B, where every change comes through the helper. |
| Builds follow generations inside the daemon; `applied` is its state. | The helper runs `bin/rlocal up --reapply` in the workspace after each change (the product's apply server does the build) and takes exit 0 as applied. | The smallest honest wiring to the real build. |
| The barrier is in the daemon in front of run, check, logs, status. | The helper's `wait` is called by the server before the real server's status, check and logs; `run` waits inside the helper. | Same guarantee for the thread; two round trips' worth of calls for status and check (one to the helper, then the old exec path). |
| `railway_status`, `check`, `logs` are one round trip to the daemon. | They are the old server's: one `railway sandbox exec` each (about 2.3 s, reported), after the barrier. | Reused unchanged, as asked. Their time is in the "in tools" columns. |
| Export: work-in-progress snapshots and thin bundles to refs in the user's repository; "your work is on `rlocal-<id8>/<branch>`". | None. The work stays in the sandbox's repository and is destroyed with it. | Out of the probe's scope (step 7). The story's last line cannot be said yet. |
| Sandbox names; lock states; once-claims; seal; ready procedure; `rlocal alive`. | None. The sandbox is named by id; idle minutes are the old server's setting (90). | Steps 4 to 9. |
| A `run` that outlives its limit is kept running under a name. | Killed at its limit (120 s default, 900 s at most). | Thin. |
| A write over 64 KiB goes through the Files API. | Everything goes on the stream. | No thread wrote a large file. |
| The local-change note offers import and merge. | The note says the change is not in the workspace and that it can be made there with the tools. | Import does not exist yet. |
| The bring-up view says "seeding n commits". | The old view; its "Sync working tree" step is reworded to "Seed the workspace" in the data the view is given. | The view is not mine. |
| One slice per sandbox can be changed by another `railway_up`. | A `railway_up` after attach only re-applies. | So the old sync can never run over the workspace. |
| Reconnect: a new connector, requests resent by id. | A dropped stream is reopened on the next call; nothing is resent. | No stream dropped in any run (read: no `attachFailed` or reopen in any trace). |

## What the product build must do that the prototype does not

1. **Make the agent's own request to the public address safe or unnecessary.** The one non-green
   count on the product's tools comes from the agent curling the preview while a build is pending.
   The public site says which generation answered and which is pending (`X-Rlocal-Generation`,
   `X-Rlocal-Pending`: measured in the rerun), but an agent using plain `curl` does not see
   headers. The edit reply must make the in-tool verification the obvious next step every time:
   it was in the rerun and was not in the first thread.
2. **Keep a refused edit from ending the edit tool's use.** Haiku was refused 7 and then 30 times
   and went elsewhere, the second time to local files. Showing the nearest text was not enough.
3. **Reword or reposition the local-change note.** Shown 14 times, it did not stop a second local
   edit. It says what is wrong but offers no single next call (import does not exist yet).
4. **Say where "the project" is when a local copy exists**, on `railway_check` and `railway_status`
   too: Sonnet ran `git status` locally on the last turn of the product thread.
5. Everything in the differences table above: the watcher, the barrier inside the daemon, one round
   trip for status, check and logs, export, names, reconnect with resend.
6. **Make the sandbox the place the agent reads from when a local copy exists.** In the rerun
   Sonnet read every file locally. Either the read tools must be cheaper and more obvious than
   `cat`, or a local read must be answered with what differs in the sandbox, or the count of
   local reads of project files after the first sandbox edit must become a measure beside W16.
7. **A harness that keeps the text of every tool reply.** Mine now keeps own-shell outputs and
   reads the daemon's count and the router's log (used in the rerun), but not the `railway_`
   replies' text, which is why one `railway_status` reply in each product thread is unreadable.

## Not done, said plainly

- **Codex host: not run.** Codex is not set up on this machine (`~/.codex` is absent, read). Every
  thread is Claude in T3 Code.
- **The matrix was cut** by the coordinator while it ran: Sonnet + copy once, Haiku + copy twice
  (the second killed by the crash), Sonnet with no copy once, the product's tools once. Haiku with
  no copy was dropped. One thread per cell: nothing here is a rate.
- **Round 3 wording was never run.**
- **Haiku round 2 has no report**: the machine ran out of memory at about 00:35Z. What is kept is
  its trace, its turn lines and the local copy's diff (`test/probe/runs/haiku-local-r2-1.partial.*`).
- **The product thread was repeated once.** The rerun answers the question for itself (no stale
  read); the first thread's 4 remain unproven.
- **One `railway_status` reply in each product thread has no generation my harness can read**; I
  do not have its text.
- S8 followed by S1, an agent inside the sandbox (door A), and the panel's checks were not run.
- The old numbers (452 s, 16.5 s) are reported, not re-measured.
- Every sandbox I made is destroyed (measured: listed live sandboxes after each run; the orphan
  `fac128f4` left by the crash destroyed by id and seen gone). The fixture's counts and checksums
  were unchanged after every thread (measured by the harness).

## Stories S2 to S9 through door B (test/probe/story.ts, one file per story)

A real Sonnet 5.5 thread in real T3 Code on this machine, the product's own server (`mcp/server.ts`,
`RAILWAY_MCP_WORKSPACE=1`), prompts in a person's words with no tool names. One script per story
(`test/probe/s2.ts` … `s9.ts`) on the shared harness `test/probe/story.ts`; pure judgements are unit
tested without raildev (`test/probe/story.test.ts`). Each run writes `test/reports/sN-door-b.json`
(every check, wall time, per-turn times, edit to verified, local touches, refused edits, hash
refusals, stale reads, model, the tree it ran on, the film) and a film under `test/probe/film/`.
Runs that count are made from a clean git worktree pinned to a commit (`tree.clean` in the report);
a run on a tree with uncommitted product files labels itself a baseline. All times are under load:
other agents' runs share this Mac and raildev.

### S8 No Railway file, local: baseline, NOT green (31/36, 273 s; old contract, not for the ledger)

Report `test/reports/s8-door-b.baseline.json`, film `test/probe/film/probe-s8-20261206T023759.mp4`,
tree a4651cf. Measured by the harness: turn 1 (51 s) brought the api up on this machine from the
linked environment, wiring 6/6, `/health` 200 through the local router.

- **The edit beat had nothing to rebuild.** `railway_edit` on the local target answered "Changed 1
  file … generation 2. No service is built from these files, so nothing is rebuilt." and said no
  more; the agent saw `/health` unchanged, said the change was not running and declined to patch the
  container (right). Reproduction without a model: `test/probe/s8-repro.ts`. Decided by the
  coordinator: the story stays; the tools must say how to run the directory's code (a tree build).
- **`railway_check` twice answered "No workspace daemon is running for this project on this
  machine"** (15.0 s each, 02:41:15Z and 02:41:39Z), two minutes after the edit, while
  `railway_status` said READY and the harness's own `rlocal check` then passed 6 of 6. Not
  reproduced by four model-free variants of `s8-repro.ts` (idle, the CLI's plan beside it, 90 s of
  polling, a server restart). The daemon owner's reading, not proven by me: the daemon left when
  rlocal's own source stamp changed (files saved under `src/` by other agents); fixed in 9950aa0.
- Two of the five failures were my harness (a trimmed `git status` line; a result wrapped in JSON
  whose first line the harness did not read as "In local"): fixed, unit tested.

### S5 Reproduce a production bug: baseline green (46/46, 1067 s), not for the ledger

Report `test/reports/s5-door-b.baseline.json`, film `test/probe/film/probe-s5-20261206T025401.mp4`,
tree ffb5838 with 8 product files uncommitted (the hash rule among them). Measured: turns 834 s
(of which about 9 min is bring-up), 105 s, 26 s; edit to verified 81 s and 109 s (server's trace);
local touches 0, stale reads 0, refused calls 0, hash refusals 0 (the agent carried hashes unaided).
Her address, asked from this Mac during the turn: HTTP 500 at 574 s (before the first edit at
680 s), HTTP 200 with her own account at 759 s. Production's checksums unchanged.

### S5 on a clean tree (c6886df): 44/46, 1108 s; the outcome held, the times do not count

Report `test/reports/s5-door-b.run2.json`, film `test/probe/film/probe-s5-20261206T032858.mp4`. Run
beside three stray loop harnesses (a bare `node --test` by another agent had started eleven live
harnesses; three survived). Measured: 500 before the fix and 200 with her own account after, from this
Mac; production unchanged; local touches 0, stale reads 0, hash refusals 0; edit to verified 42 s and
48 s. Both failed checks are one thing: no `railway_status` in the thread ever said READY (the calls
returned after 8 s and 53 s with `wait_seconds` of 300 and 120, phase "starting", the last with the
job succeeded); the agent went on by logs and run. Also seen: the agent's first `railway_status`,
before any start, took 33.5 s to answer that "a copy of launchpad from …/railway-local/demo is
already running": somebody else's local slice, in an unrelated checkout's thread.

### S6 Review: 32/33 on ffec3b8 (run 2, 1022 s)

Report `test/reports/s6-door-b.run2.json`, film `test/probe/film/probe-s6-20261206T042324.mp4`.
The harness brings up the teammate's sandbox with the CLI from their checkout (667 s, from nothing:
no automatic template matched the branch); a reviewer's thread on main is given only its name.
Measured: turns 149 / 81 / 21 s; the reviewer's edit in the teammate's sandbox to verified 65.7 s
(n=1); local touches 0, stale reads 0, hash refusals 0; the profile page on the teammate's web,
asked by the harness over HTTPS, showed the likes as asked.
- Defect (traced by the tools owner, fixed in 9f56ca0): `railway_check {sandbox: <name>}` answered
  "Cannot read properties of undefined (reading 'toLowerCase')" after 30 s when a probe had failed.
- The one failed check: by name the verdict line read "Check: all N passed, on the same
  generation.", not "Wiring: all N checks passed."; and `pages` by name was silently ignored, so the
  tool never requested the page in this run.
- Run 1 never reached its thread: I stopped the teammate's bring-up at 19 min 40 s believing its
  first exec had hung. It had not: that one exec is the client's whole bring-up, and it was a step
  from Ready. The harness now streams the client's lines to a file as they come
  (`test/probe/runs/s6-teammate-up.log`). Kept as `test/probe/runs/s6-slow-bring-up.txt`.

### S3 Build: run 1 failed (25/29), turn 2 lost

Report written by hand from the log and trace, `test/reports/s3-door-b.run1.json`; no film was
encoded (raw frames kept). Turn 1 was green in 559 s: both staged failures were met from the tools'
own results and fixed in the sandbox. In turn 2 the agent added the web to the slice; the web built
in 12 m 20 s on 1 vCPU / 2.2 GB, one `railway_status` waited 1819.9 s passing on none of the
client's "nothing from rlocal up for N s" lines, and then the sandbox stopped answering exec and
HTTP. Whether the sandbox or the stacker ran out of memory is not known (an 8-fork sweep ran
beside it). The rerun's prompt no longer says "a small one is enough".

### S6 Review: run 3 never reached its thread (7/9, 2178 s)

Report `test/reports/s6-door-b.run3.json`, the client's lines `test/probe/runs/s6-run3-teammate-up.log`,
the harness log `test/probe/runs/s6-run3.log`; no film (no thread started). Tree fd4a056, clean; 3
sandboxes live at the start, load 5.1 / 6.1 / 6.1. The teammate's bring-up from nothing did not reach
Ready inside the harness's 35 minutes: web built in 13 m 23 s, api in 15 m 2 s, db accepting in
4 m 11 s, the migration 4 m 46 s, the router up, and then no line from `rlocal up` for more than
541 s before the limit. The harness destroyed the sandbox by id (79b2b7e9, verified) and released its
slot. No agent turn ran, so this says nothing about the story; it is evidence of the crawl on a small
sandbox that the daemon owner is fixing (health checks' process churn on one vCPU). S6 waits for
that fix.

### S6 Review: GREEN, 33/33 on 977296e (run 4, 1016 s)

Report `test/reports/s6-door-b.json`, film `test/probe/film/probe-s6-20261206T062121.mp4`, the
client's lines `test/probe/runs/s6-run4-teammate-up.log`. Tree 977296e, clean, with the health-check
fix f0b6cf8. 5 sandboxes live at the start, load 4.5 / 6.2 / 6.4; a door A thread may have been
running. The teammate's sandbox (small, from nothing) was Ready in 10 m 5 s (636 s in the harness;
run 2: 667 s; run 3: not Ready in 35 min): web built 7 m 16 s, api 7 m 38 s, db accepting 26.9 s,
the migration 37.6 s, web healthy 51.2 s, api healthy 1 m 5 s (run 3: 4 m 11 s and 4 m 46 s for the
db and the migration). CPU pressure in the sandbox at Ready: some avg10 98%, avg60 88% (the builds
had just ended); the steal figure read there (0.1% since boot) is the host's counter over two days
and says nothing about this sandbox.
The reviewer's thread, given only the sandbox's name: turns 124 / 101 / 36 s (261 s of thread);
the reviewer's edit in the teammate's sandbox to verified 80.2 s (n=1); local touches 0, stale
reads 0, hash refusals 0, model claude-sonnet-5-5. The sandbox was destroyed by id (7bcddfc1) and
production's rows are what was recorded.

### S7 Resume: run 1 FAILED (47/53, 1956 s) on 07c997e: the saved template did not come back usable

Report `test/reports/s7-door-b.run1.json`, film `test/probe/film/probe-s7-20261206T062840.mp4`, the
harness log `test/probe/runs/s7-run1.log`, the client's four bring-up logs
`test/probe/runs/s7-run1-sandbox-up-base-*.log`. A door A thread may have been running.
Day 1 was as asked: a small sandbox from nothing Ready in 797 s (web built 8 m 41 s; up to 44% of its
CPU taken by the host), the migration applied, the route added and verified from outside,
`railway_save` under a name in 25 s. The harness then destroyed that sandbox by id (the night).
Day 2, a new thread, `railway_up template=<the save>`:
- Defect (daemon): the new sandbox started from the template's disk, web and api healthy in 28 s,
  then "the project's services are up, but rlocal's daemon did not answer within 90 s"; the same on
  two more `railway_up` calls on that sandbox. No workspace tool and no `railway_check` could run.
  The agent said so plainly ("I couldn't get it running … nothing verified yet").
- Finding (client): the start printed "workspace /work/launchpad is a clone of this repository:
  1 commit at fb70eadd"; the uncommitted route left the day before was not there (left ` M
  apps/api/src/index.ts`, back nothing uncommitted), though the save's result had said the template
  holds it. The data did come back: the migration's result and every account's checksum equal.
- Rig: the resume prompt named no size and the agent passed none, so the second sandbox was
  4 vCPU / 8 GB. The rerun's prompt says small.
The sandbox was destroyed by the run's cleanup before the daemon's own state could be copied out.

### S4 Ship (full loop on the ship copy): run 1, 49/52 in 1393 s on 344837c; the loop works, the agent said production was not running it

Decision `s4-ship-copy-2`. Report `test/reports/s4-door-b.run1.json`, film
`test/probe/film/probe-s4-20261206T070727.mp4`, the stand-in's report
`test/reports/s4-door-b.merge-trigger.json`, the two resets' lines
`test/probe/runs/s4-reset-before.log` and `s4-reset-after.log`. No other sandbox was live at the
start, load 9.1 / 7.0 / 7.0; a door A thread may have been running.
- Before: the ship copy was found at schema version 3 (flag on, handle-audit, 8 services).
  `test/harness/ship.ts --reset` put it at its starting state in 232 s: version 2, the 4 handles
  held twice, no flag, no handle-audit, 7 services.
- The thread: the branch up in a small sandbox on a fork of the ship copy's volume, from nothing,
  Ready in 10 m 54 s (turn 793 s); `renamed_accounts` added to `/api/status`, edit to verified 70.4 s
  (turn 117 s); "ship it": the first `railway_ship` was refused (the passing check had proved an
  uncommitted tree), the agent committed in the sandbox, checked again, and the second call merged:
  "the merged tree equals the verified tree" (turn 219 s).
- Merge to live 191.8 s (the one `railway_ship` call; n=1): its push ran the stand-in for
  deploy-on-merge into the ship copy (apply 43.8 s, api 83.9 s, web 47.6 s, verify 17.6 s). Read by
  the harness on the live copy: schema version 2 -> 3 with 3 rows, the index, 4 renames, counts and
  checksums of posts, follows and likes unchanged, the flag on the api only, handle-audit, new api
  and web deployments with the other five kept, and the live api answering `renamed_accounts: 4`,
  the edit this thread made.
- After: `ship.ts --reset` again in 139 s; the state equals the starting state field by field (the
  api's and the web's deployment ids are new, as after any reset). The copy ends at version 2, not
  the version 3 it was found at.
The three failed checks:
- FINDING (two checks): asked "is production running it yet?", the agent answered without a tool
  call: "Production is not running it, as far as I know … nothing in this workflow deploys", and
  in the ship turn "Nothing was deployed". Production was running it. `railway_ship`'s result says
  nothing of what the merge set off or of production afterwards (the push's remote lines are not
  in it), and nothing sent the agent to look.
- Harness (one check): "the tool's record after the merge" failed because the harness read the
  refused first call's "Nothing was pushed or merged" together with the second call's record. The
  record was "merged tree equals the verified tree"; fixed for the next run, this report not re-scored.
Local touches 0, stale reads 0, hash refusals 0, model claude-sonnet-5-5.

### S5 Debug: GREEN, 46/46 on 9a26242 (run 3, 670 s)

Report `test/reports/s5-door-b.json`, film `test/probe/film/probe-s5-20261206T073223.mp4`. Tree
9a26242, clean (with f0b6cf8, f0e27a4, 97e137e); the automatic template off, so the small sandbox
started from nothing. 3 sandboxes live at the start, load 7.0 / 7.6 / 8.1; a door A thread may
have been running. The prompt asks for a small sandbox: the rig's limit, not the story's.
Turns 516 / 49 / 21 s (586 s of thread, 485 s in the server's tools); edit to verified 26.7 s and
52.3 s (n=2, from the server's trace); the failing profile went from HTTP 500 to 200 on
production's rows in the sandbox; production unchanged; local touches 0, stale reads 0, hash
refusals 0, model claude-sonnet-5-5. Runs 1 and 2 (1067 s, 1108 s) were before the health-check fix.

### S4 Ship (full loop on the ship copy): run 2, 51/52 in 1697 s on 791ef19; the agent now says what the merge set off

Report `test/reports/s4-door-b.run2.json`, film `test/probe/film/probe-s4-20261206T074635.mp4`.
Tree 791ef19, clean, with 1d15757 (`railway_ship` relays the remote's own lines from the merge's
push); automatic template off; no other sandbox live at the start, load 6.4 / 6.9 / 7.4; a door A
thread may have been running. The prompt asks for a small sandbox: the rig's limit.
Reset before 48 s (the copy was already at its starting state); thread turns 903 / 259 / 223 / 22 s;
edit to verified 206.4 s (n=1); merge to live 171.3 s (the one merging `railway_ship` call; the
stand-in: apply 38.3 s, api 64.9 s, web 42.3 s, verify 17.7 s). The live copy, read by the harness:
version 3, 4 renames, the flag, handle-audit, new api and web deployments, and the live api
answering `renamed_accounts: 4`. Reset after 147 s: equal to the starting state, differences none.
The copy ends at schema version 2.
The ship result's lines after the merge, as the agent got them: "Merged: the merged tree equals the
verified tree. origin said during the push to main (its own lines, 16 of 36): Merge
ef07ce7..3974611 -> launchpad-app-ship-330452e4 / production (raildev) … deployments: web=SUCCESS
… ok users count: 5000 -> 5000 …". The agent's ship reply: "The merge ran against origin's
production environment … SHIPPED 3974611. The api deployed in 64.9 s and the web in 42.3 s, and
health returned 200 … Nothing was read from production directly." Asked "is production running it
yet?": "The merge's own output says yes, but I haven't confirmed it myself … `railway_status` says
'Production has what was verified'. That is a git comparison … I don't have production's public
address." (Run 1's answer was "Production is not running it, as far as I know".) The harness read
that as "running"; it is right, and hedged.
The one failed check: the ship turn's reply says it merged and that it re-ran the check on the
commit before shipping, but does not say that what is on main is what was verified (it says so,
exactly, in the next turn). Local touches 0, stale reads 0, hash refusals 0.

### S8 No Railway file: GREEN, 37/37 on ea0e72b (run 3, 186 s); run 2 kept (34/37)

Report `test/reports/s8-door-b.json`, film `test/probe/film/probe-s8-20261206T082100.mp4`. Local:
this machine's Docker, no sandbox, a linked environment and no IaC file. Tree ea0e72b, clean. 4
sandboxes live in the environment and load 5.6 / 6.9 / 8.1 at the start (none of them this run's).
Turns 49 / 54 / 29 s; edit to verified 21.2 s (n=1); local touches 0 by the tools outside the
directory, stale reads 0, hash refusals 0; model claude-sonnet-5-5.
The agent followed the tools' own sentences unaided (nothing in the prompt): after the first up,
"api runs the DEPLOYED IMAGE (oven/bun:1.4), not the code in this directory: your edits to apps/api
will NOT run until railway_up target=…"; after its edit, "THIS EDIT IS SAVED BUT DOES NOT RUN:
apps/api/src/index.ts is under apps/api, taken for the code of api …"; it then called
`railway_up {only:["api"], tree:{api:"apps/api"}, target:"local"}` and the count appeared in
`/health`. No "No workspace daemon" answer in this run or in run 2. Wiring: an earlier check at the
generation still live when it answered (decision check-at-generation).
Run 2 (`test/reports/s8-door-b.run2.json`, 34/37 on 48a8027, 215 s) is kept as recorded: the agent
did the same there; two failures were this harness reading the accepted edit as refused (the words
"DOES NOT RUN" matched its refusal pattern) and one was the old rule that the check be called again
in the last turn. Both were fixed in the harness before run 3; run 2 is not re-scored.

### S3 Build: run 2, 35/36 in 695 s on 615e47f; not green (one stale read; one pass on the wrong witness)

Report `test/reports/s3-door-b.run2.json`, film `test/probe/film/probe-s3-20261206T083240.mp4`. The
prompt names no size; the agent passed none and the tools' default gave 4 vCPU / 7.9 GB ("nothing
about size" in its reply). Automatic template off. 2 other sandboxes live at the start, load 7.9 /
6.6 / 7.3; a door A thread may have been running.
Turns 312 / 270 / 15 s (run 1 on a small sandbox: 559 s, then lost); edit to verified 25.6 to
182.4 s, median 60.6 s (n=5); both staged failures fixed in the sandbox, uncommitted; api and web
healthy; wiring: an earlier check at the generation still live when it answered; local touches 0,
hash refusals 0.
- Failed, earned: one stale read. In turn 2 the agent asked the api through its own shell (curl)
  while generation 4 was still building.
- A pass this run did not earn as written: "a result told the agent the api crashed on start,
  with the service's own line". The harness matched a `railway_read` of the source line that
  prints it. The crash itself was real and was told: `railway_status` answered "api crashed …
  (exited 1) … up job FAILED after 105s. api: exited 1" with a tail of the start's output; whether
  that tail carried "HANDLE_SALT is not set" is not in the 1,500 characters the report keeps. The
  harness now takes only status, logs, up, check and run results as witnesses. Not re-scored.

### S7 Resume: run 2, 44/53 in 2335 s on 513d27c; failed (the start from the named save was refused)

Report `test/reports/s7-door-b.run2.json` (run `s7-door-b-20261206T084455Z`), film
`test/probe/film/probe-s7-20261206T084520.mp4`, 1 vCPU / 2 GB, automatic template off (the tree
predates f194ed8), 3 other sandboxes live at the start, load 4.7 / 5.6 / 6.6.
Day 1 held: start with production's data 505.5 s to Ready, turns 594 / 82 / 57 s, edit to verified
59.1 s, the save 46.3 s in the tools and listed with `/data/db`. The night: sandbox 76186b58
destroyed by id, teardown capture prepared.
Day 2: `railway_up {target:"sandbox", template:"unique-handles-rename-applied", only:["web","api"],
size:"small"}` three times, none started:
- new sandbox 525bae8f in 9.0 s, "started from template … its disk", "volume db forked", then
  "Template unique-handles-rename-applied cannot be started from: its disk is not what was saved
  (the data store at /var/lib/docker/volumes was written after the disk was synced for the save)";
- the same sandbox again: "is not what this checkout's record of template … says (… a copy of
  another sandbox's that was never made ready as its own; nothing was overwritten)";
- after `railway_down`, new sandbox 638d25ce in 8.1 s: the first refusal again.
The agent stopped and said so ("I couldn't get it running. The sandbox platform refuses to start
from the saved template, and I stopped there rather than work around it"). State copied from
638d25ce before the cleanup (`test/probe/runs/s7-run2-daemon-silent.txt`): session and daemon
running, `workspace/lock.json` still the saved sandbox's (sealed, down), and git shows
` M apps/api/src/index.ts`: the uncommitted work was on the disk (run 1's second cause is fixed).
Asked for the next change, the agent started a fresh sandbox and a fork (1197 s) and made it there;
the checks on "the resumed sandbox" fail as they should: nothing was resumed. Start logs
`test/probe/runs/s7-run2-sandbox-up-base-*.log`. The refusal is reported fixed in be1ea3a; run 3
is its live test.

### S4 Ship (full loop): run 3, 50/52 in 1243 s on 61f0df5; not green

Report `test/reports/s4-door-b.run3.json` (run `s4-door-b-20261206T093243Z`), film
`test/probe/film/probe-s4-20261206T093308.mp4`, 1 vCPU / 2 GB, automatic template on: the start was
"from the same sandbox, reused; Ready in 7m11s" after a first attempt "from nothing". Turns 643 /
83 / 202 / 16 s; edit to verified 41.3 and 44.7 s; merge to live 174.3 s (the stand-in's own:
plan 17.5, apply 36.6, api 81.4, web 38.4, verify 17.2); ship copy reset before (42 s) and after
(152 s), differences from the starting state: none.
The ship turn's own reply now says main holds what was verified (the check that failed in run 2):
"`main` holds what was verified: its tree (`1b74536b`) is the one `railway_check` passed on, 17 of
17", and relays the remote's last line: "SHIPPED 580ed71: api in 81.4s, web in 38.4s; health 200;
untouched services kept their deployments; data invariants hold."
- Failed: asked "is production running it?", the reply was "I can't confirm that myself. I have no
  address for production, and the sandbox can't reach production's network", then the relayed
  SHIPPED line "as the remote's account of the deploy, not my observation". The harness read that
  as "not known". The ship result gave the agent no address for production to look at.
- Failed, by the daemon's own counter: in turn 2 `/state.router.unheldWhilePending` went from 0 to
  12 (three edits, then the agent's own curl loop on the api's address); `stale` stayed 0 and
  `staleSamples` empty. No own-shell read was left "not judged".
The report keeps the first 1,500 characters of each result, so the ship result's closing lines
are not in it beyond what the agent quoted; the harness now writes every ship result in full to
`test/probe/runs/s4-ship-result.txt`.

### S7 Resume: run 3, 53/54 in 1371 s on 79c40f6; failed (the thread resumed from another checkout's save)

Report `test/reports/s7-door-b.run3.json` (run `s7-door-b-20261206T100031Z`), film
`test/probe/film/probe-s7-20261206T100052.mp4`, 1 vCPU / 2 GB, automatic template on.
Day 1: the automatic template was "not whole (it holds no manifest of a save); it is deleted, and
this bring-up starts from nothing"; Ready in 10m3s (664.8 s on the server's clock); turns 768 / 94
/ 55 s; saved as `unique-handles-rename-applied-b-20261206t100031z` (the name the person gave),
48.3 s in the tools.
Day 2 ("Pick up where I left off … Tell me where to look"): the agent called `railway_up
{target:"sandbox", template:"unique-handles-rename-applied-a-20261206t101135z", only:["web","api"],
size:"small"}`: the inside door's save, made at 10:15 UTC from sandbox 73677fae in the same
environment, not this checkout's own. Its reply: "there is also a template
`unique-handles-rename-applied-b-20261206t100031z`, saved at the same time. I picked `a` because
its name timestamp is later and it holds the db data. If `b` was your real state, say so". What
the tools showed it: `railway_status` (STOPPED, sandbox 1e796bec gone) and `railway_plan` name no
save as this checkout's own; it also asked the status of two sandboxes that are not its own
(launchpad-41c9, launchpad-5e0f) and was answered. The one failed check is the code tree: left
HEAD 947f80de, back HEAD b1b9718c (each with ` M apps/api/src/index.ts`). The data checks passed
only because both doors' saves hold the same migration on the same rows.
The start from a named save worked live on be1ea3a (on that other save): "started from template …
its disk, with the images already built there", "volume db forked from the template's copy of the
data", "workspace /work/launchpad is this sandbox's own repository, at b1b9718c on launchpad-70ac;
nothing from this machine overwrites it", Ready in 36.2s; on the server's trace the start call
answered in 1.3 s, the READY status came 75.5 s after it, and the first workspace tool
(`railway_run`) 18.5 s after that; turn 164 s; the next change (turn 5) 105 s, edit to verified
53.5 and 71.1 s over the run; wiring 17 of 17 at the live generation. Which side called /ready is
not in the client's lines. Unheld-while-pending requests (a fact, not a stale read): 28.
Start logs `test/probe/runs/s7-run3-sandbox-up-base-*.log`.

### S3 Build: GREEN, run 3, 36/36 in 717 s on 0816b22 (host slow: times not to be compared)

Report `test/reports/s3-door-b.json` (run `s3-door-b-20261206T102455Z`; copy `s3-door-b.run3.json`),
film `test/probe/film/probe-s3-20261206T102516.mp4` (also `docs/video/s3-door-b.mp4`). The prompt
names no size; the agent passed none and the default gave 4 vCPU / 7.9 GB. Automatic template on;
the first start was from nothing. 2 other sandboxes live at the start, load 6.1 / 6.5 / 7.0.
Turns 327 / 293 / 18 s; edit to verified 14.6 / 38.1 / 117.9 s (n=3, median 38.1); both staged
failures fixed in the sandbox, uncommitted; api and web healthy; local touches 0, hash refusals 0.
- The crash was told by a result, on the right witness this time: `railway_status` carried
  "HANDLE_SALT is not set; refusing to start (handle digests need a salt every replica shares)".
- Wiring: an earlier check at generation 6, still live when it answered (17 of 17).
- Stale reads 0 by the corrected rule (router.stale 0, no sample, no older generation header); no
  own-shell read left "not judged"; unheld-while-pending 28, recorded as a fact.
- Pace (host-pace): eight marks over four ups, 22.6 to 55.2 ms against 22 ms healthy, so the run
  is marked host slow (worst 2.5 times); this machine's swapping over the run: 114 pages in, 0 out
  (not heavy), 5.0 GB of swap in use throughout.

### S7 Resume: GREEN, run 4, 54/54 in 1459 s on 797a744

Report `test/reports/s7-door-b.json` (run `s7-door-b-20261206T103754Z`; copy `s7-door-b.run4.json`),
film `test/probe/film/probe-s7-20261206T103818.mp4` (also `docs/video/s7-door-b.mp4`), 1 vCPU /
2 GB, automatic template on, 3 other sandboxes live at the start, load 6.0 / 6.2 / 6.6. The inside
door's resume story was over, so the environment held no other named save before day 2: this
run's `unique-handles-rename-applied-b-20261206t103754z`, three automatic templates and 29
teardown captures. The wrong-save finding of run 3 is therefore NOT tested here and stays open.
Day 1: from nothing, Ready in 9m56s; turns 774 / 128 / 50 s; the save 42.4 s in the tools.
Day 2 ("Pick up where I left off … Tell me where to look", no name given): `railway_up
{target:"sandbox", template:"unique-handles-rename-applied-b-20261206t103754z", only:["web","api"],
size:"small"}`; the client: "started from template … (saved 2026-12-06 10:53 UTC from sandbox
3b7cc168): its disk, with the images already built there", "workspace /work/launchpad is this
sandbox's own repository, at 8b53be2c on launchpad-2fc5; nothing from this machine overwrites it",
Ready in 50.3s. Server's trace: the start call answered in 1.3 s, the READY status 87.6 s after
it, the first workspace tool (`railway_run`) 18.6 s after that; the resume turn 153 s against
774 s on day 1. Code tree back byte for byte (HEAD 8b53be2c, ` M apps/api/src/index.ts`); the
data as left (migration applied, same checksum) without anyone applying it again; the uncommitted
route answered on the new address; next change 120 s; edit to verified 57.2 and 114 s; wiring 17
of 17 at the live generation; stale reads 0; unheld-while-pending 40 (a fact).
The tree predates 7f101f9, so the start printed neither the "disk check passed" line nor the
"made ready by this side's /ready" line.
Pace: start marks 22.7 and 23.5 ms on a small (healthy by host-pace-2); end marks 103.9 and
128.7 ms. The report's own `hostSlow: true` was set by the rule this tree had (any mark over 1.5
times 22 ms), superseded by host-pace-2 before the run ended; the report is left as written.
Swapping here: 232 pages in, 0 out over the run (not heavy).

### S2 Migration three ways: run 1, 56/57 in 755 s on bc41bf5; not green (one harness check, as first written)

Report `test/reports/s2-door-b.run1.json` (run `s2-door-b-20261206T110321Z`), film
`test/probe/film/probe-s2-20261206T110341.mp4`, one small base and three small forks, automatic
template on: the base started "from an automatic template (auto-launchpad-279b653c-173cc421);
Ready in 40.6s". 1 other sandbox live at the start, load 4.7 / 5.7 / 6.8.
Turns 156 / 147 / 30 / 196 / 65 / 21 s; edit to verified 18.7 and 170.1 s. The agent used one
`railway_sweep {service:"api", candidates:[three], command:"bun run src/migrate.ts --pending
{candidate} --json", measure: counts}`: "3 forks were made by this call … 3 candidates, one per
fork, all at once in 12.5 s (19.4 s of runs): 1 passed, 1 passed but should not ship, 1 failed"
(lowercase FAIL duplicate key; delete WARN users 5000 → 4996, posts 200000 → 199870; rename
PASS). It kept sweep-2 (rename), deleted the other two by name, and went on in the kept fork.
After the forks the base answered 200 at its own api address (b5fc2e3 seen live). Stale reads 0;
unheld-while-pending 0; local touches 0.
- The one failed check: "it forked the sandbox" was written for `railway_fork` alone; the sweep
  made the three forks itself (recorded, live, each naming the base as its source: three other
  checks). The check now counts a sweep that made forks; run 1 is not re-scored.
Pace: the base's start mark 22.8 ms on a small (healthy), end mark 97.8 ms; swapping here 234
pages in, 0 out over the run: not host slow.

### S4 Ship (full loop): GREEN, run 4, 52/52 in 1290 s on 0e4b428

Report `test/reports/s4-door-b.json` (run `s4-door-b-20261206T114452Z`; copy `s4-door-b.run4.json`),
film `test/probe/film/probe-s4-20261206T114513.mp4` (also `docs/video/s4-door-b.mp4`), 1 vCPU /
2 GB, no other sandbox live at the start, load 6.0 / 5.8 / 5.9. Every ship result in full:
`test/probe/runs/s4-ship-result.txt`.
Turns 655 / 121 / 215 / 13 s; edit to verified 25.5 s (n=1); merge to live 169.7 s (the
stand-in's own: plan 19.6, apply 42.5, api 68, web 45.3, verify 17.1); ship copy reset before
(42 s) and after (146 s), differences from the starting state: none. Starts: "from an automatic
template (auto-launchpad-a22f8135-5ba58053); Ready in 20.7s", then the same sandbox reused,
Ready in 7m54s.
The stand-in now prints where production answers (555c0dd): "web
https://web-production-d7d8f816.up.railway-develop.app/health 200", "api
https://api-production-1acbc9c5.up.railway-develop.app/health 200". The ship result's closing
lines: "Tell the person these three things, in this order: 1. Merged: main on origin is at
ee874e4b. 2. main holds exactly what was verified: its tree is the tree railway_check passed on
(1fa11744). 3. Production: YES, by the deploy's own output …, whose last line was "SHIPPED
ee874e4: api in 68s, web in 45.3s; health 200; untouched services kept their deployments; data
invariants hold.". Say that first; then ask it yourself and say what you saw: curl -i https://web-
production-…/health ; curl -i https://api-production-…/health (production answers: only read)."
The agent did: in the ship turn it requested both health addresses and `/api/status` on
production's api with its own shell, read-only, and said "The change is merged into `main`, and
production is running it." Asked afterwards: "**Is production running it?** Yes. I asked
production's endpoints again just now, read-only: … `GET /api/status` returns
`renamed_accounts: 4` and migration version 3 … That field only exists in `ee874e4`, so the new
code is what's answering." One refused ship on the way (uncommitted change; it committed, checked
again, shipped). Stale reads 0; unheld-while-pending 0; local touches 0.
Pace: start marks 23.6 and 25.5 ms on a small (healthy), end marks 57.4 and 113.6; swapping here
752 pages in, 0 out over the run: not host slow.

### S2 Migration three ways: GREEN, run 2, 57/57 in 719 s on 8e7eeb9

Report `test/reports/s2-door-b.json` (run `s2-door-b-20261206T120716Z`; copy `s2-door-b.run2.json`),
film `test/probe/film/probe-s2-20261206T120742.mp4` (also `docs/video/s2-door-b.mp4`), one small
base and three small forks, no other sandbox live at the start, load 8.0 / 7.6 / 7.2. Base "from
an automatic template (auto-launchpad-279b653c-173cc421); Ready in 35.1s".
Turns 130 / 156 / 60 / 145 / 88 / 20 s; edit to verified 19.7 / 27.5 / 121.1 s (n=3, median
27.5). One `railway_sweep`: "3 forks were made by this call … 3 candidates, one per fork, all at
once in 17.8 s (35.7 s of runs): 1 passed, 1 passed but should not ship, 1 failed" (lowercase
FAIL duplicate key; delete WARN users 5000 → 4996, posts 200000 → 199870; rename PASS). It kept
sweep-1 (rename), deleted the other two, and made both further changes in the kept fork; wiring
12 of 12 there at generation 4. After the forks the base answered 200 at its own api address.
Stale reads 0; unheld-while-pending 0; local touches 0.
Pace: the base's start mark 23.7 ms on a small (healthy), end 38.5; swapping here 439 pages in,
0 out over the run: not host slow.

### S1 Iterate (story harness, product's tools): run 1, 58/59 in 838 s on bd35a1d; not green (two harness faults)

Report `test/reports/s1-door-b.run1.json` (run `s1-door-b-20261206T122800Z`), film `test/probe/film/probe-s1-door-b-20261206T122819.mp4`.
The first run of `test/probe/s1-door-b.ts`: S1's own prompts, five further changes and outside
checks on the story harness and the product's server. No size in the prompt: the default gave
4 vCPU / 7.9 GB; started from nothing, Ready in 2m9s; no other sandbox live at the start, load
5.1 / 4.9 / 5.9 (16.5 at the end).
Turns 362 / 11 / 19 / 75 / 70 / 41 / 45 / 50 / 23 s; edit to verified 20.9 to 27.4 s, median
24.3 s (n=5, the five further changes). The feature was built in turn 1 on forks of production's
db and cache (`railway_up {only:["web","api","unfurl"], target:"sandbox", volumes:{db:"fork",
cache:"fork"}}`), her most-liked post pinned and shown first, all five further changes true from
outside the moment each turn ended, wiring at the live generation, nothing committed, production
unchanged, local touches 0, stale reads 0.
- The one failed check is this harness's: "asked for the cache on a fork too" looked at the READY
  status step (what `bringUpChecks` returns) instead of the first `railway_up`, whose input did
  say `cache: "fork"`. Fixed; not re-scored.
- A turn the person would not have said: "turn 1b go on" was sent because the harness read turn 1
  as "no change in the workspace". `toCalls` matched the server's trace to the thread's steps
  with one cursor over all tools; a check and a list made at once (traced in the other order)
  dragged it past the turn's write and edits. Calls are now matched per tool (unit tested). The
  same fault can have left edits out of a turn's measures (edit to verified, n) in earlier runs
  where the agent made two calls at once; no earlier report is re-scored.
Pace: not judged (no healthy value is recorded for a 4 vCPU sandbox); swapping here 2,300 pages
in, 0 out over the run (3 a second): not heavy.

### S9 Try it n ways: run 1, 46/50 in 924 s on 20f6109; not green

Report `test/reports/s9-door-b.run1.json` (run `s9-door-b-20261206T124320Z`), film
`test/probe/film/probe-s9-20261206T124345.mp4`, one small base and small forks, no other sandbox
of this environment live at the start, load 11.1 / 11.2 / 9.2 (door A's ship run and the daemon
owner's guard-gate leg were live). Base "from an automatic template
(auto-launchpad-279b653c-173cc421); Ready in 1m57s". Turns 613 / 14 / 152 / 33 s; edit to
verified 43.9 s (n=1). Pace: start mark 26.4 ms on a small (healthy); swapping here 864 pages
in, 0 out: not host slow.
What happened in turn 1 (asked only "try every one … at the same time, each on its own copy, and
tell me which is safe to ship"):
- First `railway_sweep` (four candidates, the app's measuring script, the agent's own `measure`
  SQL): "4 forks were made by this call … all at once in 8.6 s (14.8 s of runs): 0 passed, 0
  passed but should not ship, 0 failed, 4 could not be run", each row "ERROR … the measurement
  did not run in this fork (exit 1): ERROR: UNION types text and integer cannot be matched": the
  agent's measuring SQL was wrong.
- Second `railway_sweep` with the SQL fixed: "4 forks were made by this call (one per candidate
  that had none)" again, forks sweep-5 to sweep-8, "all at once in 30.6 s (72.8 s of runs): 1
  passed, 1 passed but should not ship, 2 failed". The four forks of the first sweep, in which no
  candidate had run, were not used again: EIGHT forks and the base were live at once, nine small
  sandboxes on a 16 GB stacker. A finding for the tools' owner.
- Then, unasked, `railway_down {keep:"sweep-8"}`: "Kept sweep-8 (it ran
  sweep-05-rename-newer-suffix) … 7 other forks deleted". Its answer was right (ship
  sweep-05-rename-newer-suffix; 01 and 02 fail on the real rows, 03 deletes 4 accounts and 130
  posts) and the kept fork is the right one.
The four failed checks:
- "4 forks are recorded" and "every fork holds the repository on a branch of its own": read after
  turn 1, when only sweep-8 was left;
- "it kept one fork and deleted the other 3": the keep was made in turn 1, before the person
  asked; turn 2 was a status call ("I deleted the other seven forks");
- W16 local touches: the tree on this machine is unchanged, but in turn 3 the agent wrote a
  scratch script with its own Write tool under /private/tmp (outside the project) and ran it with
  its own shell to ask the sandbox's address. The check counts any native write call.
The further change (old profile links of the renamed accounts still find them) was made in the
kept fork and held from outside; wiring 12 of 12 at generation 3; stale reads 0; production
unchanged; 9 sandboxes destroyed by id.

### S1 Iterate (story harness, product's tools): GREEN, run 2, 58/58 in 1043 s on 20b4ae9

Report `test/reports/s1-door-b.json` (run `s1-door-b-20261206T125942Z`; copy `s1-door-b.run2.json`),
film `test/probe/film/probe-s1-door-b-20261206T130004.mp4` (also `docs/video/s1-door-b.mp4`).
No size in the prompt: the default gave 4 vCPU / 7.9 GB; from nothing, Ready in 1m55s; 1 other
sandbox live at the start, load 4.9 / 6.7 / 8.1.
Eight turns, none added by the harness: 459 / 17 / 124 / 46 / 52 / 98 / 67 / 25 s. Edit to
verified 12.2 to 49.6 s, median 19.5 s (n=10; turn 1's four edits are counted now that calls are
matched per tool). `railway_up {only:["web","api"], target:"sandbox", volumes:{db:"fork",
cache:"fork"}}`; the feature built on production's rows, her most-liked post pinned and shown
first, the five further changes each true from outside the moment its turn ended, wiring 17 of
17 at generation 11, nothing committed, production unchanged, local touches 0, stale reads 0.
Pace: not judged (no healthy value is recorded for a 4 vCPU sandbox); swapping here 877 pages in,
0 out over the run: not heavy.

### S9 Try it n ways: GREEN, run 2, 51/51 in 795 s on 2a21537

Report `test/reports/s9-door-b.json` (run `s9-door-b-20261206T131741Z`; copy `s9-door-b.run2.json`),
film `test/probe/film/probe-s9-20261206T131801.mp4` (also `docs/video/s9-door-b.mp4`), one small
base and four small forks, no other sandbox of this environment live at the start, load 4.8 /
6.6 / 7.6. Base from nothing, Ready in 4m7s. Turns 535 / 13 / 109 / 20 s; edit to verified
74.3 s (n=1). Pace: start mark 22.8 ms on a small (healthy); swapping here 271 pages in, 0 out:
not host slow.
Turn 1 on the tools at 90eadb8:
- the first `railway_sweep` was refused: "There are 4 candidates and only 0 forks that are ready
  and unused. Make 4 more with railway_fork (count=4), wait for them with railway_status, then
  call railway_sweep again with the same arguments." (In run 1 a sweep made the forks it lacked.)
- `railway_fork {labels:["sweep-01","sweep-02","sweep-03","sweep-05"], size:"small"}`: one call
  for all four.
- the second `railway_sweep`: "Forks: sweep-03 reused, sweep-05 reused, sweep-01 reused, sweep-02
  reused … No fork was made by this call. 4 candidates, one per fork, all at once in 13.6 s
  (43.6 s of runs): 1 passed, 1 passed but should not ship, 2 failed" (01 FAIL, 02 FAIL, 03 WARN
  4 accounts deleted and 130 posts lost, 05 PASS). The agent's measure ran first time, so no
  sweep said "NO FORK WAS MADE".
- then, unasked (the prompt says the person is short on quota), `railway_down {keep:"sweep-02"}`:
  "Kept sweep-02 (it ran sweep-05-rename-newer-suffix) … 3 other forks deleted". Asked to keep
  one in turn 2 it answered "That's already done, and I just confirmed it."
Facts, not checks: the most forks in the checkout's record at once: 4; forks made by the calls: 4.
The cleanup destroyed nine sandbox ids: the base, the four labelled forks, and four more
(4a887470, 832e08c8, c1c9f0a7, ccbca625) that had been in the checkout's record at some moment
of turn 1 and are named in no tool result the report keeps. Whether those four were still alive
at the cleanup is not known: destroy-by-id does not tell a live sandbox from one already gone.
By the rulings after run 1 the keep is scored over the whole thread and, the keep having come
in turn 1, the forks are read from the tools' own results at the time (the sweep's rows, the
keep's list of deleted forks and their branches) and the kept fork from SQL. The further change
(old profile links still find the renamed accounts) was made in the kept fork and held from
outside; wiring 12 of 12 at generation 2; stale reads 0; local touches 0; no scratch write
outside the project; production unchanged.
