# The MCP app views: design notes

One HTML document (`canvas.html`, with `layout.js` inlined by `document.ts`) served as `ui://railway-dev/canvas.html`. It draws one of six views, chosen by the tool that opened the frame. This file records where the look comes from in Railway's monorepo, when a frame is shown, and what each one is for.

Paths below are relative to `~/Code/monorepo`. `FE` is `packages/frontend`.

## 1. Railway's design language, and what is used here

### Colour

Tokens live in `FE/src/styles/theme.ts` as a light scale per colour (50 to 950). Dark is the same scale reversed (`invertTheme`, theme.ts:13-39), so dark `gray-200` is light `gray-800`. `FE/src/providers/theme.tsx:19-22` turns them into CSS custom properties and `FE/tailwind.config.cjs:6-13` maps Tailwind classes onto them. The app declares the same custom properties under the same names, for both themes, so its rules read like Railway's classes.

| Role | Railway token | Dark | Light |
|---|---|---|---|
| Canvas | `bg-secondaryBg dark:bg-background` (`FE/src/components/layouts/MetroLayout/NestedMetroCanvas.tsx:582`) | `#13111C` | `#FAFAFA` |
| Card | `bg-white dark:bg-secondaryBg` (`FE/src/components/canvas/Node.tsx:101-130`) | `#181622` | `#FFFFFF` |
| Border | `border-gray-200`; hairlines `gray-100` | `#33323E`, `#211F2D` | `#DCDCE0`, `#F2F1F3` |
| Text | `foreground`; secondary `gray-600`; muted `gray-500` | `#FFFFFF`, `#A1A0AB`, `#878593` | `#13111C`, `#6C6B7B`, `#878593` |
| Brand (called `pink`, a violet) | `pink-500` buttons and spinner; `pink-600` text; `pink-200` hover border | `#853BCE`, `#A667E4`, `#3D2259` | `#853BCE`, `#6E31AA`, `#D9BEF4` |
| Success | `green-500` fill, `green-600` text, `green-200` ring | `#42946E`, `#72C09C`, `#1C362A` | `#42946E`, `#367859`, `#B9DFCD` |
| Warning | `yellow-500`, `yellow-600`, surface `yellow-50` | `#DFAF2A`, `#EAC153`, `#1D180C` | `#DFAF2A`, `#AD871F`, `#FDFAF2` |
| Error | `red-500` icon, `red-600` text, `red-400` errored border, surface `red-50`, border `red-200` | `#B62D2B`, `#D85C5A`, `#912422`, `#221111`, `#4F1817` | `#B62D2B`, `#912422`, `#D85C5A`, `#FDF7F7`, `#F1C1C0` |
| Info | `blue-500`, `blue-600` | `#306EE8`, `#5E8EED` | `#306EE8`, `#2057C5` |

Scales: gray theme.ts:100-112, pink 128-140, green 142-154, yellow 156-168, red 114-126, blue 72-84. Semantic aliases (`text-success` = green-600 and so on): tailwind.config.cjs:163-255.

### Type

- Sans is Inter (`FE/tailwind.config.cjs:89-103`), loaded from Google Fonts (`FE/src/components/fonts/Inter.tsx:8-10`). Mono is the system stack (tailwind.config.cjs:132-140).
- **Inter is used, inlined.** The frame has no network, but the content policy T3 Code injects into an app document includes `font-src data:` (read from the live frame by `test/t3/uber.ts`: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; ...`). So `document.ts` inlines one file, `fonts/inter-latin-wght-normal.woff2` (variable weight, latin subset, 48 KB, from `@fontsource-variable/inter` 5.2.8), as a `data:` URI. Inter is under the SIL Open Font License 1.1, which allows embedding; the licence text sits beside the file. The harness asserts the face loaded in every frame.
- **Not used:** Railway's four `FE/public/fonts/InterDisplay-*.woff2` (about 110 KB each; the display cut is for headings, and the views have none that large), JetBrains Mono and IBM Plex Serif (Google Fonts only; mono text here uses Railway's plain `font-mono` system stack, as its log viewer does), and anything outside latin (names in other scripts fall back to the system face).
- Sizes: Railway's `xs` 12/18 and `sm` 14/20 (tailwind.config.cjs:257-296). Node names are `font-semibold` (`FE/src/components/canvas/Node.tsx:139-142`), badges `font-medium`.

### Radius, shadow, spacing, motion

- Cards `rounded-xl` (12 px) with `shadow-sm`; buttons `rounded-md`; tooltip `rounded`. Canvas grid 24 px (`FE/src/components/canvas/constants.ts:1`).
- Hover on a card: `border-pink-200` plus a 4 px ring `rgba(166,103,228,0.06)`, white at 6% in dark (Node.tsx:101-130). Errored: `border-red-400` (`FE/src/components/metro/ServiceCanvas/nodes/ServiceNode.tsx:366-368`).
- Motion: node transitions 100 ms ease-in-out (constants.ts:34-35); `rise-in` 240 ms `cubic-bezier(0.22,1,0.36,1)` and `flash` 1200 ms ease-out for a new row (`FE/src/styles/animations.json:165-187`); button press `active:scale-95` over 50 ms (`FE/src/components/core/Button.tsx:134-140`); the spinner on a service card is `border-2 border-gray-300 border-t-pink-500`, linear (ServiceNode.tsx:1140).
- Used here: the spinner on whatever is in progress, the flash when a row turns Online, rise-in for the failure block, the 240 ms spring when the canvas refits. Nothing else moves. `prefers-reduced-motion` turns all of it off.

### The canvas vocabulary

| Thing | In Railway | Here |
|---|---|---|
| Service card | 288 x 144, `p-6`, icon 24, name 16 semibold, status line 14 at the bottom (Node.tsx:101-130, ServiceNode.tsx:110-125, 396-413) | Same anatomy at about two thirds scale, because the frame is 644 px wide: 140 to 208 wide, 70 tall, name 13.5 semibold, status 12 |
| Modifier tab (volume, replicas, cron) | A second rounded box tucked 24 px under the card (`FE/src/components/canvas/NodeModifier.tsx:51-73`); HardDrive + volume name, Layers + "N replicas", Calendar + "Next ..." (`.../nodes/modifiers.tsx:64-133, 306-313`) | Same, 24 px visible. The volume tab also says where the data comes from |
| Status | "Online" with the two-circle `OnlineIcon` (`.../ServiceCanvas/statusIcons.tsx:3-27`); "Building (0:42)", "Deploying (...)", "Queued (...)" in gray with a spinner or clock; "Crashed" with the Crash icon; "Build failed" with AlertTriangle; "Completed"; "Service is offline" (ServiceNode.tsx:597-599, 711-767, 825-879, 956-1006) | Same words and marks. Two additions the product has no word for: "Running pre-deploy" and "Off in this slice" |
| Change badge | `NodeBadge`: "New" green, "Edited" blue, "Removed" red, 10 px semibold (Node.tsx:57-63) | Same, on the plan |
| Background | Dots, gap 24, size 1, `gray-400` (`FE/src/components/canvas/index.tsx:405-411`) | Same at two thirds |
| Edge | Smooth step, radius 5, `gray-400`, 1 px, dashed 5,5, open arrowhead; staged edges `pink-500` (`.../edges/ServiceReferenceEdge.tsx:360-430`, `.../edges/Markers.tsx:24-57`) | Same. Hovering a card turns its edges `pink-500` |
| Controls | Bottom left, `bg-secondaryBg border rounded-md`, Plus / Minus / Expand (`FE/src/components/canvas/CanvasControls.tsx:294-331`) | Same three, in a row so they clear the cards at this height. Zoom range 0.5 to 1.26 in Railway; up to 1.7 in full screen here because the cards start smaller |
| Icons | Feather and Lucide SVGs in `FE/src/icons/*.svg`; database brand marks in `FE/public/icons/plugins/{postgresql,redis,mysql,mongodb}.svg`; logo `FE/src/assets/railway.svg`. Fallbacks: function -> FunctionSquare, image -> Box, otherwise Terminal (`FE/src/hooks/useIconAndName.tsx:72-82`) | Those files, inlined (about 20 KB in all) |

Other components mirrored: tooltip (`FE/src/components/core/Tooltip.tsx:54-64`), copy button that turns into a check (`Button.tsx:320-337`), code block for an address (`FE/src/styles/codeblock.css:9`), log rows in mono 12 on `red-50` (`FE/src/components/logs-v2/TableCell.tsx:17-21`).

### Words

From `.claude/skills/style-guide` and `.claude/skills/design-principles`: sentence case everywhere, no period on labels, numerals with a space before the unit ("12 s", "8 ms"), calm and specific errors that say what to do next, product nouns in lower case (service, volume). The five values are Clear, Precise, Efficient, Durable, Delightful; the two this work leans on are Precise ("accurately represents reality": a volume is never called empty unless it is known to be new) and Efficient (one frame per job, not one per call).

## 2. When a frame is shown, and what it shows

A host attaches a frame to every result of a tool that declares the app; a tool cannot decide per result. So the decision is made per tool: six tools draw, the rest answer in text.

| Tool | Frame | The job | What the person sees | Why a picture |
|---|---|---|---|---|
| `railway_plan` | Plan | Decide before spending minutes | The whole project on the canvas with the slice solid and the rest dashed; "New" / "Edited" badges; under it three columns: what will run and build, what data each stateful service uses, what is left off and which references that leaves dangling | The slice only makes sense against the whole, and a dangling reference is an edge |
| `railway_up` | Bring-up, live | Iterate, build | One row per service in the slice: build (builder, cached or not), pre-deploy, deploy, each with its time, and Railway's status word with a running clock. It refreshes itself through the host every 2 s. When everything is up the rows turn into addresses with copy and open buttons. On failure it leads with what broke, the stage, the last log lines and what to try | Progress changes while the agent waits; one frame that follows it replaces a frame per poll |
| `railway_status` | none | Waiting, asking | Text for the agent. The bring-up frame is already following the same job | A sentence is enough |
| `railway_check` | Verification | Verify | A one-line verdict, then every check as a row: what was tested, from where, the answer. Failures first, in full. A passing answer longer than two lines (the ten private addresses an isolation check tried) is cut at two, with the whole of it on hover and in place on a click or Enter, so every row stays a row | Evidence is the deliverable of a verify job; a count is not evidence |
| `railway_show` | Architecture | "Show me" | The canvas with live state. Only when asked, or when how things connect is the answer | It is the picture people know from Railway |
| `railway_fork` | Fork tree, live | Try alternatives, protect data | The base sandbox and each fork as a tree: state (Forking, Starting, Online), its own preview address with copy and open, a dashboard link, and chips for what sets it apart (code synced into it since, data diverging since the fork). Past four forks it is one line per fork (name, state, what it is doing, an open button), and what every fork shares is said once in the footer: twelve forks are about 500 px, twenty about 700. It refreshes itself every 3 s until every fork is up, then every 6 s, so forks deleted later read Destroyed | Which sandbox is which, and where each one answers, is a list a person reads at a glance and a paragraph they would not |
| `railway_sweep` | Comparison | Verify, fanned out | The same tree as a table, titled Comparison: per fork the candidate that ran in it (the part of the name all candidates share is dropped), a verdict (Passed, Changed data, Not acceptable, Failed, No result) and why: the measured difference against the base in yellow (`users 5000 → 4996`), the database's own error, or for a pass the numbers the command reported. The bar carries the tally. The base row says it is the untouched reference. After `railway_down keep` the kept row is tinted and tagged Kept and the deleted rows dim, with every verdict still there | n verdicts side by side are a table; in the agent's prose they are a paragraph nobody can scan |
| `railway_logs`, `railway_env`, `railway_down` | none | Debug, stop | Text | Text is the content |

Rules that follow from the principle that a frame appears only when a picture helps more than a sentence:

- **No stack of look-alikes.** The frame `railway_fork` opened stays the tree of what exists and never shows results; only the frame `railway_sweep` opened compares. Status polling adds nothing to the thread. A second `railway_up` gets its own frame and the older one says it was replaced and shrinks to a line.
- **Sized to the moment.** Every view measures itself and asks the host for that height. "Nothing is running" is one line; a passing check is a verdict and its rows; a build failure grows to hold the log.
- **Honest when it cannot be live.** Once the host stops running tools for a thread, a bring-up that was still starting says it is a snapshot and gives the time.
- **The model is told what is on screen.** Each framed result ends with an `On screen:` sentence and carries it as `on_screen`, so the agent answers with what it means instead of repeating the frame. Status hands the model a lean summary (phase, services, URLs), not the drawing data.

Why one document and not several `ui://` resources: the bring-up changes view in place (progress to ready or to failure), which separate resources cannot do; the views share tokens, icons, the font and the host bridge; and T3 snapshots the document per tool result, so one document (about 160 KB, 64 KB of it the font) is cheaper than four.

### When the slice runs in a sandbox

The same views, with one strip added under the header of the bring-up (and above the architecture): the sandbox's short id, its size and region as the machine reported them, and "Open in dashboard", which opens the dashboard's panel for that sandbox (previews, terminal, architecture) through the host's `ui/open-link`, or copies the link when the host has no such capability. While it starts, the strip carries the three stages that come before any service's own: Create sandbox (or Reach sandbox), Sync working tree, Start slice. A database on a fork of the environment's volume gets a line there saying so, that writes stay in the sandbox, and that it uses the credentials the data was created with (names in the tooltip of the model's text only; never a value). Addresses that would mean this machine (a database's `localhost:5432`, the storage endpoint) are not drawn for a sandbox.

In workspace mode the strip carries, in place of what was synced, **what changed in the sandbox**: the branch, the commit it is at, how many commits since it was started and how many files are not committed (`data-changes`; the tooltip names the files and the base). It is read from the sandbox's own git through its daemon (`mcp/changes.ts`, one request, kept for fifteen seconds for a view that refreshes itself), never from a checkout on this machine; when the daemon cannot answer about git (no repository in the sandbox, or its newest build has failed) the strip shows nothing there rather than a guess. The diff itself is not drawn in the app: the dashboard's panel has the Changes tab.

When a follower is sending saved edits in by itself (`rlocal sandbox up` leaves one behind), the strip says **Following your working tree**, with the last change it applied: it is the one thing a person wants to know before they touch a file. `railway_down` stops it.

A ready bring-up, on either target, leads with the service the person asked for: its row comes first and its address is set larger. A service that is only waiting its turn is one quiet line (smaller clock, no stage dots) until it starts.

The frame passes its place back when it refreshes: the canvas carries `refresh: { target, fork, forks }` and the app adds it to its `railway_status` / `railway_check` / `railway_show` call, so a frame about a fork keeps asking about that fork.

### Data wording

| What it is | Words on the card and in the plan | When |
|---|---|---|
| Named volume, not there yet | "new volume" | Docker was asked and has no such volume |
| Named volume that exists | "existing volume" | Docker has it; it keeps the data from earlier runs |
| Named volume, nobody looked | "volume" | A fixture, or Docker did not answer |
| A directory given through `mounts` | "mounted directory" and its path | The slice mounts existing data in place |
| A fork | "fork" and what it is of ("the environment's db volume", "base's db data") | Only when the caller states it (`forks` in `buildCanvas`): the sandbox target does, for a volume it asked the platform to fork |

"Empty" is not used anywhere.

## 3. Layout

`layout.js` is a layered drawing. A consumer sits above what it reads, so data settles at the bottom. A layer wider than the frame wraps onto another row. An edge that spans more than one row gets a narrow lane reserved in every row it passes, and edges run as right-angled steps on separate tracks in the gaps, so no edge passes behind a card (unit tested on the demo project and on a 14-node tangle at several widths, and measured again inside the live frame by the T3 harness). At 644 px the demo's eight resources take three rows with no label cut. Pan by dragging, zoom with the buttons or pinch / ctrl + wheel; plain wheel is left to the conversation's scroll.

## 4. Known limits

- A frame that is unmounted and mounted again by the host starts from the result it was opened with. While the thread is alive it catches up through the host; after that a bring-up that was opened mid-start can only say it is a snapshot.
- A `railway_up` whose job failed is shown as failed even when every service is up (a port taken between planning and starting does this): the view says the bring-up did not finish and keeps the addresses below. `rlocal up` files such an error under the first service still pending, so the service name in it is dropped.
- A failed pre-deploy is inferred: `rlocal up` prints it under the service's name with "exited N", the same line a crashed service gets.
- Clipboard access is the host's to give. If it is refused the address is selected so one keystroke copies it.
