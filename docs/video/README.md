# The storyboard films

One film per storyboard (S1 to S9) and a reel. Each film shows what one real run on raildev (or local Docker) did.
Numbers on screen are read from that run's report when the film is cut. Waits are sped up and carry a "×N" badge;
the clock in the corner runs in real time from the ask. Stills and report lines are tagged as such on screen.
Typography: the storyboard page uses Inter and JetBrains Mono (not on this machine); the films use SF Pro and SF Mono.

| Film | Run it shows | Model | Checks | Live footage | Sped up, stills, baked |
|---|---|---|---|---|---|
| `S2-verify.mp4` | `test/story/t3.ts`, 12-05 12:57 UTC (`runs/story-t3.json`) | Haiku 4.5 | 33 of 33. The thread on film is the run's second: the first never reached the tools (it addressed the failed, unrelated server named `railway` and asked for a database URL), and the harness starts one fresh thread when that happens | thread + dashboard panel | waits ×2.5 to ×22, the failure reply in real time |
| `S9-parallel.mp4` | `test/parallel/t3.ts --n 12` run 9, 12-05 12:20 UTC (`runs/parallel-t3.json`) | Haiku 4.5 | 45 of 45 | thread + dashboard panel (the base sandbox's; its Forks tab lists the twelve) | waits ×2.3 to ×20 |
| `S1-iterate.mp4` | `test/loops/iterate.ts --model claude-sonnet-5-5` run 11, 12-05 11:09 UTC (`runs/loop-iterate.json`) | Sonnet 5.5 | 50 of 50 | thread + dashboard panel | waits ×3.2 to ×16, the Changes tab in real time; the two app previews are stills from the same run (`runs/shots/`) |
| `S3-build.mp4` | `test/loops/build.ts`, 12-05 10:26 UTC (`test/reports/loop-build.json`) | Haiku 4.5 | 35 of 35 | thread + dashboard panel (failure strip with the builder's and the service's own lines) | waits ×7 to ×15; both failures at ×1.5 |
| `S4-ship.mp4` | `test/harness/ship.ts`, 12-05 01:42 UTC (`test/reports/ship.json`, `ship.log`) | no agent | 51 of 51 | none | STILLS: two screenshots and the push output, verbatim. The merge trigger is the labelled test stand-in |
| `S8-no-iac.mp4` | `test/harness/no-iac-t3.ts`, 12-05 10:46 UTC (`test/reports/no-iac-t3.json`) | Haiku 4.5 | 31 of 31 | thread (local Docker: there is no panel) | ×2 to ×6; the first beat is three lines of the run's log |
| `S5-debug.mp4` | `test/loops/debug.ts --model claude-sonnet-5-5` run 6, 12-05 11:43 UTC (`runs/loop-debug.json`) | Sonnet 5.5 | 45 of 45 | thread + dashboard panel | waits ×1.7 to ×17 |
| `S6-review.mp4` | the panel of the sandbox `test/harness/review.ts` checked, 12-05 09:56 UTC (`runs/review.json`) | no agent | 11 of 11 | dashboard panel, all five tabs in one take; Preview shows the live app | lead-in ×18, tabs in real time. The tabs are clicked by the camera page, not by the harness or a person |
| `S7-resume.mp4` | `test/loops/template.ts --model2 claude-sonnet-5-5`, 12-05 12:38 UTC (`runs/loop-template.json`) | thread 1 Haiku 4.5, thread 2 Sonnet 5.5 | 36 of 36. On Haiku 4.5 the second thread named the template and did not start it (11:52 and 12:10 UTC, 24 of 28 each). The command-line run is still 46 of 46 (`runs/template.json`) | two threads + the dashboard panels of the first sandbox and of the one started from the template | waits ×4.2 to ×27; the night between the threads is two of the run's check lines set as text |
| `reel.mp4` | all nine, in the page's order, shorter cuts of the same edit lists | | | | every segment about twice as fast as in its board film, badge included |

`runs/` holds the report (and log) of each filmed run, because `test/reports/` is overwritten by later runs.

## Cutting

```
node --experimental-strip-types test/video/cut.ts S3        # one board, from test/video/boards/S3.json
node --experimental-strip-types test/video/cut.ts all | reel | info
node --experimental-strip-types test/video/cut.ts ls        # raw films under docs/video/raw
node --experimental-strip-types test/video/cut.ts sheet <raw label | film.mp4> <columns> <tile width> <seconds>…
node --experimental-strip-types test/video/cut.ts clean <label>… | clean --unused [--older-than-min 180]
test/video/run-board.sh <name> <report.json> <shots prefix> <watcher args> <harness.ts> [args…]   # one filmed run: lock, screenshot backup to docs/shots/_prev, panel watcher
```

- Raw material: every `Browser` of `test/t3/cdp.ts` records Chrome's screencast into `docs/video/raw/<label>/`
  (`frames.tsv`, `meta.json` with the wall-clock start). `T3_RECORD=0` turns it off; `T3_RECORD_FPS` (6) and
  `T3_RECORD_MAX_MB` (1,200) bound it.
- The dashboard panel is a Playwright page and is not filmed by the harnesses. `test/video/panel-watch.ts` films it
  from outside: one camera page per new sandbox in the fixture's environment, read-only, aligned with the thread
  on wall-clock time (`--walk` walks the tabs once when the panel reads Ready with changes).
- An edit list gives times in seconds since the ask and how long each stretch runs in the film; the compositor
  (`test/video/compose.swift`, AVFoundation and CoreText) derives the speed and prints it.
- `test/video/run-board.sh` stops the watcher when its run ends: TERM, eight seconds for it to close its browser, then KILL
  for it and its child processes; a watcher still alive after that is named in the board's log.
- A second run of a board copies the first run's screenshots over what `docs/shots/_prev/` held. Copy the pictures
  somewhere else first when the run before was not green (`docs/shots/_prev/before-final-pass/` is such a copy).
- The films are rendered from the raw frames: `clean` a run only when its board will not be cut again.
