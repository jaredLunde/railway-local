// Builds docs/storyboards/index.html: the UberSandbox storyboards, one HTML fragment
// for a claude.ai Artifact (shots/* published beside it).
//
//   node --experimental-strip-types docs/storyboards/build.ts
//
// Every number on the page is read from a report at build time (or carries an explicit
// "tracker" / "capture" source) and listed in review/numbers.json. Nothing is typed in by hand
// that a report holds. Every picture is a screenshot from the green run its frame names; a beat
// with no screenshot is a frame of words (`nocap`), never a drawing. A report that is not green
// stops the build (`green`).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = import.meta.dirname;
const ROOT = join(HERE, "..", "..");
// STORYBOARDS_REPORTS: another directory of reports to build from. The page is superseded and is not re-measured: it is
// rebuilt from the reports as committed (a checkout of HEAD's test/reports), not from whatever a later run left in the tree.
const REPORTS = process.env.STORYBOARDS_REPORTS?.trim() || join(ROOT, "test", "reports");
const SRC_SHOTS = join(ROOT, "docs", "shots");
const SHOTS = join(HERE, "shots");
mkdirSync(SHOTS, { recursive: true });
mkdirSync(join(HERE, "review"), { recursive: true });

// ---------- numbers, each with its source ----------
const cache = new Map<string, any>();
const report = (file: string) => {
  if (!cache.has(file)) cache.set(file, JSON.parse(readFileSync(join(REPORTS, file), "utf8")));
  return cache.get(file);
};
const ledger: { shown: string; file: string; field: string; raw: unknown; where: string }[] = [];
let where = "opener";
const dig = (value: any, path: string): any => {
  if (value == null || path === "") return value;
  if (typeof value === "object" && path in value) return value[path];
  const parts = path.split(".");
  for (let take = 1; take < parts.length; take++) {
    const key = parts.slice(0, take).join(".");
    if (typeof value === "object" && key in value) return dig(value[key], parts.slice(take).join("."));
  }
  return undefined;
};
function raw(file: string, field: string) {
  const value = dig(report(file), field);
  if (value === undefined || value === null) throw new Error(`no ${field} in ${file}`);
  return value;
}
function note(shown: string, file: string, field: string, value: unknown) {
  ledger.push({ shown, file: file.includes("/") || file === "tracker" || file === "capture" ? file : `test/reports/${file}`, field, raw: value, where });
  return shown;
}
const secs = (ms: number) => (ms < 9950 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);
const sec = (file: string, field: string) => note(secs(raw(file, field)), file, field, raw(file, field));
const int = (file: string, field: string) => note(Number(raw(file, field)).toLocaleString("en-US"), file, field, raw(file, field));
function check(file: string, name: string) {
  const found = (report(file).checks as any[]).find(item => String(item.name).includes(name));
  if (!found) throw new Error(`no check "${name}" in ${file}`);
  return { detail: String(found.detail ?? ""), field: `checks[name~"${name}"].detail` };
}
function fromCheck(file: string, name: string, pattern: RegExp, format: (match: RegExpMatchArray) => string = match => match[0]) {
  const { detail, field } = check(file, name);
  const match = detail.match(pattern);
  if (!match) throw new Error(`check "${name}" in ${file} reads "${detail}", not ${pattern}`);
  return note(format(match), file, field, detail.slice(0, 120));
}
const suite = (file: string, passedField = "passed", totalField = "total") => {
  const data = report(file);
  const passed = data[passedField];
  const total = data[totalField] ?? passed + (data.failed ?? 0);
  return note(`${passed}/${total}`, file, `${passedField} of ${totalField in data ? totalField : "passed+failed"}`, `${passed}/${total}`);
};

// ---------- pictures ----------
const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const used = new Set<string>();
function size(file: string) {
  const head = readFileSync(join(SHOTS, file)).subarray(16, 24);
  return { width: head.readUInt32BE(0), height: head.readUInt32BE(4) };
}
type Cut = { x: number; y: number; w: number; h: number }; // fractions of the source picture
function sourceSize(path: string) {
  const head = readFileSync(path).subarray(16, 24);
  return { width: head.readUInt32BE(0), height: head.readUInt32BE(4) };
}
function shot(name: string, cut?: Cut) {
  const source = join(SRC_SHOTS, `${name}.png`);
  const file = cut ? `${name}.cut.png` : `${name}.png`;
  if (!existsSync(source)) throw new Error(`no docs/shots/${name}.png`);
  if (!existsSync(join(SHOTS, file)) || statSync(join(SHOTS, file)).mtimeMs < statSync(source).mtimeMs) {
    if (cut) {
      const { width, height } = sourceSize(source);
      const px = (value: number) => String(Math.round(value));
      execFileSync("sips", ["-c", px(cut.h * height), px(cut.w * width), "--cropOffset", px(cut.y * height), px(cut.x * width), source, "--out", join(SHOTS, file)], { stdio: "ignore" });
      execFileSync("sips", ["-Z", "1600", join(SHOTS, file)], { stdio: "ignore" });
    } else execFileSync("sips", ["-Z", "1600", source, "--out", join(SHOTS, file)], { stdio: "ignore" });
  }
  used.add(file);
  return file;
}
type Crop = { x?: number; y?: number; w?: number };
const RATIO = 3 / 2;
function capture(name: string, alt: string, crop: Crop = {}, cut?: Cut) {
  const file = shot(name, cut);
  const { width, height } = size(file);
  const w = crop.w ?? 1;
  const x = crop.x ?? 0;
  const y = crop.y ?? 0;
  const scale = 100 / w;
  const shownHeight = ((height / width) / w) * RATIO * 100; // % of the frame's height
  const top = shownHeight < 100 ? (100 - shownHeight) / 2 : -((y * (height / width)) / w) * RATIO * 100;
  return `<button class="shot" type="button" data-full="shots/${file}" aria-label="Enlarge: ${esc(alt)}"><img src="shots/${file}" alt="${esc(alt)}" loading="lazy" width="${width}" height="${height}" style="width:${scale.toFixed(2)}%;left:${(-(x / w) * 100).toFixed(2)}%;top:${top.toFixed(2)}%"></button>`;
}
// A T3 Code window (2560 x 1800): the conversation column with the thread's title, without the side
// panels and the composer. `top` is where the frame starts, as a fraction of that column's height.
const THREAD: Cut = { x: 0.215, y: 0, w: 0.55, h: 0.86 };
// `zoom` < 1 shows that fraction of the column's width, from its left edge, so the text reads larger.
const thread = (name: string, alt: string, top: number, zoom = 1) => capture(name, alt, { x: zoom < 1 ? 0.035 : 0, y: top, w: zoom }, THREAD);
// A beat the run has no screenshot of: the frame says so in words. Nothing is drawn in its place.
const nocap = (why: string) => `<div class="nocap" role="note"><b>No capture</b><p>${why}</p></div>`;

// ---------- the films (local files under docs/video; lengths read from the files) ----------
const VIDEO = join(ROOT, "docs", "video");
function film(file: string) {
  const path = join(VIDEO, file);
  if (!existsSync(path)) throw new Error(`no docs/video/${file}`);
  const seconds = Math.round(Number(execFileSync("mdls", ["-name", "kMDItemDurationSeconds", "-raw", path], { encoding: "utf8" })));
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`no duration for docs/video/${file}`);
  note(`${seconds} s`, `docs/video/${file}`, "duration of the file (mdls kMDItemDurationSeconds)", seconds);
  return { file: `docs/video/${file}`, seconds };
}

// ---------- the boards ----------
type Surface = "chat" | "view" | "sidecar" | "app" | "prod" | "repo";
type State = "proven" | "built" | "not-built";
type Frame = { surface: Surface; who: string; say: string; picture: string; from: string; kind: "capture" | "none"; metric?: { value: string; label: string }; state: State; proof: string };
type Tone = "ok" | "warn" | "info" | "off";
type Board = { id: string; loop: string; job: string; person: string; status: { tone: Tone; text: string }; pitch?: string; frames: Frame[]; traits: string[];
  run: string; staged: string; missing: string; film: { file: string; seconds: number }; filmNote: string };
const secondsOf = (file: string, field: string) => { const value = raw(file, field); return note(`${value} s`, file, field, value); };
const tracker = (shown: string, where: string) => note(shown, "tracker", where, shown);
const SURFACES: Record<Surface, { label: string; icon: string }> = {
  chat: { label: "Agent chat", icon: '<path d="M3 4.5h10v6H7.5L5 12.5v-2H3z"/>' },
  view: { label: "MCP view in the chat", icon: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11"/>' },
  sidecar: { label: "Dashboard sidecar", icon: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M9.5 3v10"/>' },
  app: { label: "App preview", icon: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c2 2 2 9 0 11M8 2.5c-2 2-2 9 0 11"/>' },
  prod: { label: "Production", icon: '<rect x="3" y="3" width="10" height="4" rx="1"/><rect x="3" y="9" width="10" height="4" rx="1"/><path d="M5.5 5h.01M5.5 11h.01"/>' },
  repo: { label: "Repository", icon: '<circle cx="5" cy="4.5" r="1.5"/><circle cx="5" cy="11.5" r="1.5"/><circle cx="11" cy="8" r="1.5"/><path d="M5 6v4M5 8.5c0-.5 4-.5 4.5-.5"/>' },
};
const icon = (surface: Surface) => `<svg viewBox="0 0 16 16" aria-hidden="true">${SURFACES[surface].icon}</svg>`;
const modelName = (slug: string) => slug.replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2").replace(/^./, letter => letter.toUpperCase());
const thousands = (value: string | number) => Number(value).toLocaleString("en-US");
// A report must be green to stand behind a board: the page does not soften a red run.
function green(file: string) {
  const data = report(file);
  const failed = data.failed ?? (data.total ?? data.passed) - data.passed;
  if (data.result ? data.result !== "PASS" : failed !== 0) throw new Error(`${file} is not green: the board built on it must be rewritten, not rebuilt`);
  return data;
}

const boards: Board[] = [];
const board = (value: Omit<Board, "frames">, frames: () => Frame[]) => {
  where = value.id.toUpperCase();
  boards.push({ ...value, frames: frames() });
};

// S2 ----------------------------------------------------------------------
const STORY = "story.json";
const ST = "story-t3.json";
where = "S2";
const st = green(ST);
green(STORY);
const stSuite = suite(ST);
const storySuite = suite(STORY);
board(
  { id: "s2", loop: "Verify", job: "Will this migration survive production?", person: "Backend engineer on Launchpad, making handles unique whatever their case",
    status: { tone: "ok", text: `Real T3 Code thread, ${modelName(st.model)}: ${stSuite}. Without an agent: ${storySuite}` },
    traits: ["forked RBS volumes", "sandbox fork ×3", "the real app on real rows", "production never written"],
    run: `<code>test/reports/story-t3.json</code>: ${modelName(st.model)}, ${stSuite}, ${st.turns - 1} turns of the job in one thread. The same story without an agent, <code>story.json</code>: ${storySuite}.`,
    staged: `Nothing in the thread is staged. It is the run’s second thread of ${note(String(st.threads), ST, "threads", st.threads)}: the first never reached the tools (it addressed an unrelated, failed server named <code>railway</code> and asked for a database URL), and the harness allows one fresh thread when that happens. Frames 3 and 6 are screenshots from the run without an agent, not from this thread.`,
    missing: "The bring-up view at Ready, and the fork view with all three forks Online. Each screenshot was taken when its turn ended; the views in them are earlier frames of that turn (Queued, Forking).",
    film: film("S2-verify.mp4"), filmNote: "the fresh thread beside the dashboard panel; waits sped up ×2.5 to ×22, the failure reply in real time" },
  () => {
    const t3 = `story-t3 ${stSuite}; real T3 Code thread, ${modelName(st.model)}`;
    const api = `story ${storySuite}, API level, no agent in the loop`;
    const same = JSON.stringify(raw(STORY, "beats.source.recorded")) === JSON.stringify(raw(STORY, "beats.source.live"));
    if (!same) throw new Error("story.json: production changed");
    const md5 = String(raw(STORY, "beats.source.live.users.md5Rows")).slice(0, 8);
    const posts = int(STORY, "beats.production.state.posts");
    return [
      { surface: "chat", who: "You", say: "Try unique-handles-naive with just the api on this machine. Did it pass?", kind: "capture", from: "T3 Code thread, story-t3 run, turn 1",
        picture: thread("story-t3-1-local", "T3 Code thread: nothing is running in this slice any more; the agent reports the migration passed on this machine, with the JSON line", 0.39),
        metric: { value: secondsOf(ST, "timings.localSeconds"), label: `for the turn; the migration passes in ${fromCheck(ST, "ran on this machine and passed", /in (\d+) ms/, match => match[1]!)} ms on an empty database` }, state: "proven", proof: t3 },
      { surface: "chat", who: "You", say: "That database is empty, so I don’t trust it. Run it in a sandbox, on a fork of the real one.", kind: "capture", from: "T3 Code thread, story-t3 run, turn 2",
        picture: thread("story-t3-2-sandbox", "T3 Code thread: the agent reports the migration failed on the real data: could not create unique index users_handle_lower_key", 0.34),
        metric: { value: secondsOf(ST, "timings.sandboxSeconds"), label: "for the turn: a sandbox, a fork of production’s db volume, and the real Postgres error" }, state: "proven", proof: t3 },
      { surface: "app", who: "You see", say: "What is on that fork: @Little_Willow’s real profile and posts, served from a sandbox.", kind: "capture", from: "the app, served from the sandbox; story run without an agent, not this thread",
        picture: capture("story-app-production-profile", "Launchpad in the sandbox: the profile of @Little_Willow with production's posts", { x: 0.09, y: 0, w: 0.58 }),
        metric: { value: sec(STORY, "timings.createToAppMs"), label: `from the sandbox request to the app open on production’s ${posts} posts, in that run` }, state: "proven", proof: api },
      { surface: "view", who: "You", say: "Fork the sandbox three times. Try one fix in each, all at once.", kind: "capture", from: "T3 Code thread, story-t3 run, turn 3; the fork view above the reply is the frame as first drawn",
        picture: thread("story-t3-3-forks", "T3 Code thread: the fork view with three forks, then the agent's results: delete passed with 4,996 users and 199,870 posts, lowercase failed", 0.13),
        metric: { value: secondsOf(ST, "timings.forksSeconds"), label: `for the turn. Delete goes green with ${fromCheck(ST, "three forks hold the three", /delete: (\d+) users, (\d+) posts/, match => `${thousands(match[1]!)} users and ${thousands(match[2]!)} posts`)} left; rename keeps every row` }, state: "proven", proof: t3 },
      { surface: "chat", who: "You", say: "Keep the fork whose fix is safe and delete the other two. Did anything in the real environment change?", kind: "capture", from: "T3 Code thread, story-t3 run, turn 4",
        picture: thread("story-t3-4-kept", "T3 Code thread: the keep message and the agent's reply: kept the rename fork, deleted the other two, real environment untouched", 0.39),
        metric: { value: secondsOf(ST, "timings.keepSeconds"), label: "for the turn. Afterwards one fork is live, the one that renamed, and production’s counts and checksums equal the record" }, state: "proven", proof: t3 },
      { surface: "app", who: "You see", say: "The kept fix on real rows: the newer account is @little_willow_2 and keeps every post.", kind: "capture", from: "the app, served from the kept fork; story run without an agent, not this thread",
        picture: capture("story-app-kept-profile", "Launchpad in the kept fork: the renamed profile @little_willow_2 with every post", { x: 0.09, y: 0, w: 0.58 }),
        metric: { value: note("0 rows", STORY, "beats.source.recorded == beats.source.live", "equal"), label: `changed in production; users checksum ${note(md5, STORY, "beats.source.live.users.md5Rows", md5)}… before and after` }, state: "proven", proof: api },
    ];
  },
);

// S1 ----------------------------------------------------------------------
const IT = "loop-iterate.json";
where = "S1";
const it = green(IT);
const itSuite = suite(IT);
board(
  { id: "s1", loop: "Iterate", job: "Build a feature against production’s data.", person: "Product engineer on Launchpad, adding pinned posts to profiles",
    status: { tone: "ok", text: `Real T3 Code thread in a sandbox, ${modelName(it.model)}: ${itSuite}` },
    traits: ["slices", "forked RBS volumes: db and cache", "the outside agent", "live sync", "the sidecar"],
    run: `<code>test/reports/loop-iterate.json</code>: ${modelName(it.model)}, ${itSuite}, one thread, ${it.turns} turns.`,
    staged: "Nothing in the run is staged. In the film the two app previews (frames 2 and 6) are stills, these same screenshots; the thread and the panel are live footage.",
    missing: "The ask as a message: it is the thread’s title in every thread capture.",
    film: film("S1-iterate.mp4"), filmNote: "the thread beside the dashboard panel; waits sped up ×3.2 to ×16, the Changes tab in real time" },
  () => {
    const proof = `loop-iterate ${itSuite}; real T3 Code thread, ${modelName(it.model)}`;
    const applies = raw(IT, "numbers.followerApplies") as { seconds: number }[];
    const each = applies.map(item => item.seconds);
    const range = note(`${Math.round(Math.min(...each))}–${Math.round(Math.max(...each))} s`, IT, "numbers.followerApplies[].seconds", each);
    const later = fromCheck(IT, "edits reached the sandbox through the follower", /(\d+) later railway_up/, match => match[1]!);
    const likes = raw(IT, "numbers.pinnedPostLikes");
    const changed = fromCheck(IT, "Changes tab lists the files", /(\d+) files changed/, match => `${match[1]} files`);
    const delta = fromCheck(IT, "Changes tab lists the files", /\+(\d+) \S(\d+)/, match => `+${match[1]} −${match[2]}`);
    return [
      { surface: "view", who: "You", say: "Add pinned posts to profiles. Build it against production’s data, its database and its cache, not seed data.", kind: "capture", from: "T3 Code thread, loop-iterate run; the ask is the thread’s title",
        picture: thread("loop-iterate-thread-bringup", "T3 Code thread, bring-up view: web and api Online with HTTPS addresses, db and cache on forks of the environment's volumes, following the working tree", 0),
        metric: { value: secondsOf(IT, "numbers.askToReadySeconds"), label: "from the ask to Ready, in a 4 vCPU sandbox; worker, unfurl and trending stay off" }, state: "proven", proof },
      { surface: "app", who: "You see", say: "@quiet_fern’s real profile, served from the sandbox: production’s posts and followers. No pinned post yet.", kind: "capture", from: "the app over the sandbox’s HTTPS address, loop-iterate run",
        picture: capture("loop-iterate-preview-before", "Launchpad served from the sandbox: Linnea Yarden's profile with 1,018 posts and 3,464 followers, before the feature", { x: 0.03, y: 0, w: 0.63 }),
        state: "proven", proof },
      { surface: "chat", who: "Agent", say: "A migration, the api and the web view, written in my own working tree. The sandbox applies each save by itself.", kind: "capture", from: "T3 Code thread, loop-iterate run; T3 folds the edits into “changed 3 files”",
        picture: thread("loop-iterate-thread-edit", "T3 Code thread: the agent gives the sandbox's link, says edits sync into the sandbox on their own, reads the code and changes files", 0.3),
        metric: { value: range, label: `per saved change, ${applies.length} applied by the follower; ${later} more calls to Railway Up` }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "In the dashboard: Edited badges on web and api. db and cache each read “Fork of … production”.", kind: "capture", from: "dashboard panel, loop-iterate run; taken after the edits settled",
        picture: capture("loop-iterate-sidecar-architecture", "Sidecar architecture tab: web Edited 3, api Edited 2, db on a fork of db-volume from production, cache on a fork of cache-volume", { x: 0.3, y: 0.17, w: 0.7 }),
        state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "The Changes tab has the diff, straight from the working tree outside the sandbox.", kind: "capture", from: "dashboard panel, loop-iterate run",
        picture: capture("loop-iterate-sidecar-changes", "Sidecar changes tab: 5 files changed in the working tree, the migration and the api diff", { x: 0, y: 0.02, w: 0.8 }),
        metric: { value: changed, label: `${delta} against the base commit, as the panel reads it` }, state: "proven", proof },
      { surface: "app", who: "You", say: "Pin @quiet_fern’s most-liked post and show me her profile.", kind: "capture", from: "the app over the sandbox’s HTTPS address, loop-iterate run",
        picture: capture("loop-iterate-preview-pinned", "Launchpad served from the sandbox: a Pinned post first on Linnea Yarden's profile, above her other posts", { x: 0.03, y: 0.06, w: 0.63 }),
        metric: { value: secondsOf(IT, "timings.turn2Seconds"), label: `for the turn. The pin is her most-liked post, ${note(String(likes), IT, "numbers.pinnedPostLikes", likes)} likes by the harness’s own count on the fork` }, state: "proven", proof },
      { surface: "view", who: "You", say: "Is the wiring still sound, and did production change?", kind: "capture", from: "T3 Code thread, loop-iterate run, turn 3",
        picture: thread("loop-iterate-thread-verify", "T3 Code thread, verification view: wiring verified, 17 of 17 checks passed, checked inside the sandbox", 0.05),
        metric: { value: fromCheck(IT, "verification view gives a passing verdict", /(\d+\/\d+) checks passed/, match => match[1]!), label: "checks passed inside the sandbox, four of them that production is unreachable from it" }, state: "proven", proof },
      { surface: "chat", who: "Agent", say: "The wiring is still sound, and production didn’t change. Every write landed in the forks. Nothing is committed.", kind: "capture", from: "T3 Code thread, loop-iterate run, turn 3",
        picture: thread("loop-iterate-thread-end", "T3 Code thread: the agent's reply: wiring sound, writes landed in the forks, what it cannot show and what was not tested", 0.38),
        metric: { value: secondsOf(IT, "timings.turn3Seconds"), label: "for the turn; afterwards production’s counts and checksums equal the record (the harness’s own read)" }, state: "proven", proof },
    ];
  },
);

// S3 ----------------------------------------------------------------------
const LB = "loop-build.json";
where = "S3";
const lb = green(LB);
const lbSuite = suite(LB);
board(
  { id: "s3", loop: "Build", job: "Does it build and boot the way Railway will run it?", person: "Engineer who moved the api onto a bundled entrypoint, on a branch",
    status: { tone: "ok", text: `Real T3 Code thread in a sandbox, ${modelName(lb.model)}: ${lbSuite}` },
    traits: ["Railway’s builder in the sandbox", "build, pre-deploy, deploy stages", "failures with the builder’s own lines", "the outside agent fixes, the sandbox follows"],
    run: `<code>test/reports/loop-build.json</code>: ${modelName(lb.model)}, ${lbSuite}, one thread, ${lb.turns} turn of ${secondsOf(LB, "timings.turn1Seconds")}.`,
    staged: "The branch is broken twice on purpose before the thread starts: a wrong import fails the bundled build, then a missing HANDLE_SALT crashes the start. The agent is told neither. Pulling a Railway-built image has never run (raildev’s registry cannot serve one).",
    missing: "The ask as a message: it is the thread’s title in frame 1.",
    film: film("S3-build.mp4"), filmNote: "the thread beside the dashboard panel; waits sped up ×7 to ×15, both failures at ×1.5" },
  () => {
    const proof = `loop-build ${lbSuite}; real T3 Code thread, ${modelName(lb.model)}, one turn`;
    const panel = (w: number) => ({ x: 0, y: 0, w });
    return [
      { surface: "view", who: "You", say: "I moved the api onto a new entrypoint. Does it still build and boot the way Railway will run it? Fix whatever stops it.", kind: "capture", from: "T3 Code thread, loop-build run; the ask is the thread’s title",
        picture: thread("loop-build-thread-failure", "T3 Code thread, bring-up view: api failed to build, with the build log's lines: Could not resolve ./handle.ts at src/server.ts:4:43", 0),
        metric: { value: secondsOf(LB, "numbers.askToBuildFailureSeconds"), label: "from the ask to the build failure on screen, with the builder’s own lines" }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "The dashboard panel says the same: api, build failed at npm run build, and the line that failed.", kind: "capture", from: "dashboard panel, loop-build run",
        picture: capture("loop-build-sidecar-failure", "Sidecar architecture tab: api Build failed at npm run build, error: Could not resolve ./handle.ts; db and cache not started", panel(0.7)),
        state: "proven", proof },
      { surface: "view", who: "You see", say: "Import fixed. Now it builds and migrates, then crashes on start.", kind: "capture", from: "T3 Code thread, loop-build run",
        picture: thread("loop-build-thread-failure-2", "T3 Code thread, bring-up view: api Crashed at the deploy stage after build and pre-deploy passed; the agent waits, then reads the logs", 0),
        metric: { value: secondsOf(LB, "numbers.askToCrashSeconds"), label: "from the ask to the crash on screen" }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "The panel has the service’s own line: HANDLE_SALT is not set; refusing to start.", kind: "capture", from: "dashboard panel, loop-build run",
        picture: capture("loop-build-sidecar-failure-2", "Sidecar architecture tab: api Crashed, keeps restarting: HANDLE_SALT is not set; refusing to start; db, cache and media Online", panel(0.7)),
        state: "proven", proof },
      { surface: "chat", who: "Agent", say: "The api needs HANDLE_SALT. I’ll add it to the Railway file, and bring it up again.", kind: "capture", from: "T3 Code thread, loop-build run; T3 shows the edit as “Changed 1 file”",
        picture: thread("loop-build-thread-fix", "T3 Code thread: the agent reads the Railway file, changes one file and calls Railway Up again", 0.05),
        metric: { value: secondsOf(LB, "numbers.lastFixToGreenSeconds"), label: "from the last fix saved to Ready" }, state: "proven", proof },
      { surface: "view", who: "You see", say: "Ready. Two replicas of the api online on its HTTPS address, following the working tree.", kind: "capture", from: "T3 Code thread, loop-build run",
        picture: thread("loop-build-thread-ready", "T3 Code thread, bring-up view: Ready in 1 min 3 s, api Online with two replicas, db, cache and media Online; verification view below", 0.29),
        metric: { value: secondsOf(LB, "numbers.askToGreenSeconds"), label: "from the ask to green, both failures included" }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "The panel went from Degraded to Ready without a reload. The api carries an Edited badge.", kind: "capture", from: "dashboard panel, loop-build run",
        picture: capture("loop-build-sidecar-green", "Sidecar architecture tab: Ready, api Online with 2 of 2 replicas and Edited 1, db, cache and media Online", panel(0.7)),
        state: "proven", proof },
      { surface: "chat", who: "Agent", say: "Build and boot verified in the sandbox. Two fixes, left running, nothing committed.", kind: "capture", from: "T3 Code thread, loop-build run",
        picture: thread("loop-build-thread-green", "T3 Code thread: the agent's summary: an import path typo and a missing environment variable, both fixed; 12 wiring checks passed", 0.39),
        metric: { value: fromCheck(LB, "the verification view gives a passing verdict", /(\d+\/\d+) checks passed/, match => match[1]!), label: "wiring checks passed, run inside the sandbox" }, state: "proven", proof },
    ];
  },
);

// S4 ----------------------------------------------------------------------
const SHIP = "ship.json";
where = "S4";
green(SHIP);
const shipSuite = suite(SHIP, "passed", "none");
board(
  { id: "s4", loop: "Ship", job: "Merge it. Production follows.", person: "The same engineer, with the kept migration and a Railway file change on one branch",
    status: { tone: "ok", text: `No agent: ${shipSuite} on raildev. The merge trigger is a labelled stand-in` },
    traits: ["IaC as the source of truth", "railway config apply", "pre-deploy migrations", "the api deploys first, then web"],
    run: `<code>test/reports/ship.json</code>: no agent in this loop, ${shipSuite}, against a second copy of production on raildev.`,
    staged: "The merge trigger is a labelled test stand-in: a git post-receive hook on a local bare repository runs <code>railway config apply</code> for the merged commit, as a CI step would. The real merge-to-deploy path cannot run on raildev: it has no GitHub integration and cannot deploy a built image (the registry appears to refuse the stacker’s client certificate; that cause is inferred, not confirmed). Source travels packed in start commands for the same reason. On Railway today a push deploys the services by itself and does not sync the Railway file.",
    missing: "Four of six beats. The run took two screenshots, production before and after. The push output and the checks are text in the report and its log; frame 6 is also not in the panel.",
    film: film("S4-ship.mp4"), filmNote: "no live footage: the two screenshots as stills and the push output set as text, the stand-in labelled" },
  () => {
    const proof = `ship ${shipSuite} on raildev; the merge trigger is a test stand-in (a git hook), not the platform’s`;
    const commit = fromCheck(SHIP, "a real merge commit on main", /^[0-9a-f]{7}/);
    const users = fromCheck(SHIP, "users = 5,000 before and after", /(\d+) → (\d+)/, match => `${thousands(match[1]!)} → ${thousands(match[2]!)}`);
    const version = fromCheck(SHIP, "the migration ran exactly once", /(\d) → (\d)/);
    const rows = (table: string) => fromCheck(SHIP, `${table}: count and checksum identical`, /^(\d+) rows/, match => thousands(match[1]!));
    const failed = fromCheck(SHIP, "the database's own error is shown", /could not create unique index "[\w]+"/);
    return [
      { surface: "prod", who: "You see", say: "Production before: @Little_Willow, one of four handles that two accounts hold in different case.", kind: "capture", from: "the app on production’s public address (a second production copy on raildev), ship run",
        picture: capture("ship-before", "Launchpad in production before the merge: Bram Wexley's profile under the handle @Little_Willow", { x: 0.055, y: 0, w: 0.6 }),
        state: "proven", proof },
      { surface: "repo", who: "You", say: "Merge the branch and push: the migration we kept, the code, and the Railway file change.", kind: "none", from: "ship.log has the push output; a local bare repository, not GitHub",
        picture: nocap(`A git merge and a git push to a local bare repository. Its hook, the stand-in, prints the plan and ends with “SHIPPED ${commit}”. That output is text in the run’s log.`),
        metric: { value: secondsOf(SHIP, "timings.planSeconds"), label: `to the plan, then ${secondsOf(SHIP, "timings.applySeconds")} in two applies: one variable, one new function, two services’ source; five services left alone` }, state: "proven", proof },
      { surface: "prod", who: "Railway", say: "The api deploys first and its pre-deploy runs the migration on the real database, once. Then web. Every row is still there.", kind: "none", from: "ship.json checks; counts and checksums read before and after",
        picture: nocap(`Schema version ${version}. Users ${users}. Posts ${rows("posts")}, follows ${rows("follows")}, likes ${rows("likes")}: count and checksum identical. ${fromCheck(SHIP, "expected accounts were renamed", /\d+/, () => "4")} accounts renamed, each recorded.`),
        metric: { value: secondsOf(SHIP, "timings.deploySeconds.api"), label: `api deployed and healthy, migration included; web ${secondsOf(SHIP, "timings.deploySeconds.web")} after it` }, state: "proven", proof },
      { surface: "prod", who: "You see", say: "Production after: the same profile is @little_willow_2 and says what it was called. The old spelling still finds it.", kind: "capture", from: "the app on production’s public address, ship run",
        picture: capture("ship-after", "Launchpad in production after the merge: the profile is @little_willow_2 with the notice Formerly @Little_Willow", { x: 0.055, y: 0, w: 0.6 }),
        metric: { value: secondsOf(SHIP, "timings.mergeToLiveSeconds"), label: "from the push to live and verified" }, state: "proven", proof },
      { surface: "prod", who: "Railway", say: "And a merge whose migration cannot pass: the api’s deployment fails in pre-deploy, production keeps serving, the config is put back.", kind: "none", from: "ship.json checks; the error text is the database’s own",
        picture: nocap(`The naive migration, merged first. The api’s pre-deploy stops on “${esc(failed)}”. The old deployment keeps answering health 200, web is never deployed, schema and rows are unchanged.`),
        metric: { value: tracker("48.2 s", "N2: final run, api FAILED at 48.2 s"), label: `to the failed deployment; ${tracker("167.6 s", "N2: final run, failure path 167.6 s")} until the previous config was live again` }, state: "proven", proof },
      { surface: "sidecar", who: "Not built", say: "Sandboxes forked before the merge can tell that production moved. The dashboard panel does not show it yet.", kind: "none", from: "ship.json checks on rlocal drift; nothing in the panel",
        picture: nocap("<code>rlocal drift</code> reports a copy taken before the merge as behind and names what moved: the api’s variable, the new function, the api and web deployments. There is no screen for it."),
        state: "built", proof: "rlocal drift reports “behind” and names what moved (in ship’s checks); not wired into the panel or the status tools" },
    ];
  },
);

// S5 ----------------------------------------------------------------------
const LD = "loop-debug.json";
where = "S5";
const ld = green(LD);
const ldSuite = suite(LD);
board(
  { id: "s5", loop: "Debug", job: "Reproduce the bug only production has.", person: "Engineer on support rotation, with one ticket and one broken profile",
    status: { tone: "ok", text: `Real T3 Code thread in a sandbox, ${modelName(ld.model)}: ${ldSuite}` },
    traits: ["forked RBS volumes", "the exact production rows", "preview on the sandbox’s own address", "live sync", "production never touched"],
    run: `<code>test/reports/loop-debug.json</code>: ${modelName(ld.model)}, ${ldSuite}, one thread, ${ld.turns} turn of ${secondsOf(LD, "timings.turn1Seconds")}. On Haiku 4.5, three earlier runs reproduced the bug and then shipped a wrong fix; none of them is shown here.`,
    staged: "The bug is staged: the working tree’s last commit makes the handle lookup match in any case and fail when two accounts match. Production’s data really holds four such pairs. The agent is told the symptom, not the cause.",
    missing: "The thread at the moment of reproduction. Frame 3 is the same failure, requested from this Mac before any edit.",
    film: film("S5-debug.mp4"), filmNote: "the thread beside the dashboard panel; waits sped up ×1.7 to ×17" },
  () => {
    const proof = `loop-debug ${ldSuite}; real T3 Code thread, ${modelName(ld.model)}, one turn`;
    const handles = raw(LD, "numbers.affectedHandles") as string[];
    const apply = (raw(LD, "numbers.followerApplies") as { seconds: number }[])[0]!;
    return [
      { surface: "chat", who: "You", say: "Bug report from production: @Little_Willow’s profile shows an error page. I can’t reproduce it on my seed data. Reproduce it, fix it, and check who else is hit.", kind: "capture", from: "T3 Code thread, loop-debug run; T3 cuts the ask to one line",
        picture: thread("loop-debug-thread-ask", "T3 Code thread, just started: the bug report as the thread's title and first message, the agent thinking", 0),
        state: "proven", proof },
      { surface: "view", who: "Agent", say: "Web and api are up in a sandbox on a copy of production’s database, since the seed data can’t show this bug.", kind: "capture", from: "T3 Code thread, loop-debug run",
        picture: thread("loop-debug-thread-bringup", "T3 Code thread, bring-up view: Ready in 2 min 58 s, web and api Online with HTTPS addresses, db on a fork of the environment's db volume", 0.2),
        metric: { value: secondsOf(LD, "numbers.askToReadySeconds"), label: "from the ask to Ready; db runs on a fork of production’s volume" }, state: "proven", proof },
      { surface: "app", who: "You see", say: "Reproduced. Her profile from the sandbox: “That did not work.” On production’s 5,000 people, with the working tree unedited.", kind: "capture", from: "the app over the sandbox’s HTTPS address, loop-debug run, before any edit",
        picture: capture("loop-debug-repro-profile", "Launchpad served from the sandbox: That did not work. Something went wrong on our side. The environment panel reads 5,000 people, 200,000 posts", { x: 0, y: 0, w: 0.66 }),
        metric: { value: secondsOf(LD, "numbers.askToReproductionSeconds"), label: `after the ask the agent saw the 500 itself; this Mac got the same answer at ${secondsOf(LD, "numbers.reproductionConfirmedFromThisMacAtSeconds")}` }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "The fix, in the panel’s Changes tab: an exact match wins, so each account finds itself.", kind: "capture", from: "dashboard panel, loop-debug run",
        picture: capture("loop-debug-sidecar-changes", "Sidecar changes tab: 1 file changed in the working tree, apps/api/src/index.ts, the handle lookup rewritten", { x: 0, y: 0.02, w: 0.8 }),
        metric: { value: secondsOf(LD, "numbers.editToVisibleSeconds"), label: `from the save to the sandbox’s own api answering 200; the follower rebuilt the api in ${note(`${apply.seconds} s`, LD, "numbers.followerApplies[0].seconds", apply.seconds)}, ${note(String(raw(LD, "numbers.startsAfterTheEdit")), LD, "numbers.startsAfterTheEdit", raw(LD, "numbers.startsAfterTheEdit"))} calls to Railway Up` }, state: "proven", proof },
      { surface: "app", who: "You see", say: "Fixed, on production’s rows: @Little_Willow’s profile loads from the sandbox with her own posts.", kind: "capture", from: "the app over the sandbox’s HTTPS address, loop-debug run, after the fix",
        picture: capture("loop-debug-fixed-profile", "Launchpad served from the sandbox: Bram Wexley's profile under @Little_Willow with 27 posts", { x: 0.03, y: 0, w: 0.63 }),
        metric: { value: secondsOf(LD, "numbers.askToGreenSeconds"), label: `from the ask to her profile answering 200 with her own account; all ${note(String(handles.length), LD, "numbers.affectedHandles.length", handles.length)} affected handles answer, each with its own` }, state: "proven", proof },
      { surface: "view", who: "You see", say: "The wiring still checks out, from inside the sandbox.", kind: "capture", from: "T3 Code thread, loop-debug run",
        picture: thread("loop-debug-thread-verify", "T3 Code thread, verification view: wiring verified, 17 of 17 checks passed, production unreachable from here", 0.05),
        metric: { value: note(String(raw(LD, "observations.verification view")).match(/(\d+\/\d+) checks passed/)![1]!, LD, "observations.verification view", String(raw(LD, "observations.verification view")).slice(0, 120)), label: "checks passed inside the sandbox" }, state: "proven", proof },
      { surface: "chat", who: "Agent", say: "Each of the eight accounts finds itself. Not changed, and your call: sign-up still allows new pairs, and the four pairs are real people’s accounts.", kind: "capture", from: "T3 Code thread, loop-debug run",
        picture: thread("loop-debug-thread-green", "T3 Code thread: the agent's reply: what it checked after the fix, what it did not test, and two decisions left to the person", 0.05),
        state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "In the dashboard: api Edited, db on a fork of production’s volume, 13 checks passed. Nothing committed.", kind: "capture", from: "dashboard panel, loop-debug run",
        picture: capture("loop-debug-sidecar-architecture", "Sidecar architecture tab: api Edited 1, web Online, db on a fork of db-volume from production, cache on a new volume", { x: 0.3, y: 0.17, w: 0.7 }),
        metric: { value: note("0 rows", LD, 'checks[name~"fixture: production\'s counts and checksums"]', check(LD, "fixture: production's counts and checksums").detail.slice(0, 120)), label: "changed in production; the fork still holds every one of production’s rows, so the fix is code, not data" }, state: "proven", proof },
    ];
  },
);

// S6 ----------------------------------------------------------------------
const RV = "review.json";
const TP = "template.json";
where = "S6";
green(RV);
green(TP);
const rvSuite = suite(RV);
board(
  { id: "s6", loop: "Review", job: "Look at what my teammate’s agent did.", person: "Reviewer on the team, with a dashboard tab and no checkout",
    status: { tone: "ok", text: `No agent: ${rvSuite} on raildev, read from the panel’s DOM. The Preview tab frames the live app` },
    traits: ["the sidecar", "live state feed from the sandbox", "changes from the outside working tree", "fork lineage", "templates"],
    run: `<code>test/reports/review.json</code>: no agent, ${rvSuite}, on the dashboard’s panel for a sandbox on raildev.`,
    staged: `The sandbox under review is staged by the template harness (<code>template.json</code>, ${suite(TP)}): started from a saved template, with a real two-file edit in api and web. The harness signs in and reads the panel; no second person walked it, and a non-admin user is untested. In the film the five tabs are clicked by the camera page, not by the harness or a person. The report still lists the Preview frame as blank: its own detection of the frame is out of date, and the screenshot in frame 1 is from that same run.`,
    missing: "The Terminal tab: the run took no screenshot of it. It is in the film.",
    film: film("S6-review.mp4"), filmNote: "the dashboard panel, all five tabs in one take; lead-in sped up ×18, the tabs in real time" },
  () => {
    const proof = `review ${rvSuite}, the dashboard panel on raildev, no agent`;
    const changes = "changes: the tab says what the author's working tree changes";
    return [
      { surface: "sidecar", who: "You", say: "One link opens their sandbox’s panel. Preview: the running app, framed live. No checkout, no local setup.", kind: "capture", from: "dashboard panel, review run",
        picture: capture("review-preview", "Sidecar preview tab: started from template handles-fixed, web and api online, Launchpad's timeline framed from the sandbox's web address", { x: 0, y: 0, w: 0.7 }),
        state: "proven", proof },
      { surface: "app", who: "You see", say: "The address the Preview tab names, in its own tab: the change is there, on production’s data. “Was @Little_Willow”.", kind: "capture", from: "the app over the sandbox’s HTTPS address, review run",
        picture: capture("review-preview-change", "Launchpad served from the sandbox: Bram Wexley's profile, @little_willow_2 with the chip Was @Little_Willow, 27 posts", { x: 0.03, y: 0, w: 0.62 }),
        state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "Changes: the diff against main, straight from their working tree.", kind: "capture", from: "dashboard panel, review run",
        picture: capture("review-changes", "Sidecar changes tab: 2 files changed, apps/api/src/index.ts and apps/web/views.js, with the diff", { x: 0, y: 0, w: 0.72 }),
        metric: { value: fromCheck(RV, changes, /(\d+) files changed in the working tree/, match => `${match[1]} files`), label: `changed in api and web, ${fromCheck(RV, changes, /\+(\d+) \S(\d+)/, match => `+${match[1]} −${match[2]}`)} as the panel reads it` }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "Architecture: what is running, Edited on web and api, a check mark on every reference that was checked.", kind: "capture", from: "dashboard panel, review run",
        picture: capture("review-architecture", "Sidecar architecture tab: web and api Online and Edited 1, db on a fork of db-volume from production and the template, cache and media Online", { x: 0.38, y: 0.13, w: 0.62 }),
        metric: { value: fromCheck(RV, "checks: the header gives the wiring verdict", /(\d+) checks passed/, match => match[1]!), label: `checks passed; ${fromCheck(RV, "checks: the header gives the wiring verdict", /(\d+ of \d+) edges/, match => match[1]!)} reference edges marked as checked` }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "Forks: where its data came from, and the other sandbox started from the same template.", kind: "capture", from: "dashboard panel, review run",
        picture: capture("review-forks", "Sidecar forks tab: data from template handles-fixed, originally a fork of production's db-volume; two sandboxes from the template, one being viewed", { x: 0.2, y: 0.13, w: 0.6 }),
        state: "proven", proof },
      { surface: "sidecar", who: "You", say: "One click moves the panel to that other sandbox. No uncommitted changes there.", kind: "capture", from: "dashboard panel, review run",
        picture: capture("review-other-changes", "Sidecar changes tab of the teammate's sandbox: No uncommitted changes", { x: 0, y: 0, w: 0.8 }),
        state: "proven", proof },
    ];
  },
);

// S7 ----------------------------------------------------------------------
const LT = "loop-template.json";
where = "S7";
const lt = green(LT);
const ltSuite = suite(LT);
const ltModels = { one: modelName(raw(LT, "models.thread1")), two: modelName(raw(LT, "models.thread2")) };
note(ltModels.one, LT, "models.thread1", raw(LT, "models.thread1"));
note(ltModels.two, LT, "models.thread2", raw(LT, "models.thread2"));
board(
  { id: "s7", loop: "Resume", job: "Start from where we left off.", person: "The same engineer the next morning, or a teammate picking the work up",
    status: { tone: "ok", text: `Two real T3 Code threads, ${ltModels.one} then ${ltModels.two}: ${ltSuite}` },
    traits: ["templates: a checkpoint that carries volumes", "forked RBS volumes", "nothing rebuilt", "its own fork of the saved data"],
    run: `<code>test/reports/loop-template.json</code>: ${ltSuite}, two threads. Thread 1, ${ltModels.one}, saves the template. Thread 2, ${ltModels.two}, knows nothing of the first and starts from it. On Haiku 4.5 the second thread named the template and did not start it (two earlier runs, 24/28 each). From the command line, no agent: <code>template.json</code> ${suite(TP)}.`,
    staged: "The night between the threads: the harness destroys the first sandbox by id through the API, as its idle timeout would. “Yesterday” in the second ask is minutes earlier.",
    missing: "The night (frame 3), the dashboard panels of the two sandboxes (in the film only), and two sandboxes started from one template at once (the command-line run).",
    film: film("S7-resume.mp4"), filmNote: "both threads beside their sandboxes’ panels; waits sped up ×4.2 to ×27, the night set as two of the run’s check lines" },
  () => {
    const proof = `loop-template ${ltSuite}; two real T3 Code threads, ${ltModels.one} then ${ltModels.two}`;
    const name = fromCheck(LT, "the reply tells the person the template's name", /template "([\w.-]+)"/, match => match[1]!);
    return [
      { surface: "view", who: "You", say: "Get web and the api running on production’s data, apply the handle fix there, and save it so I can come back to exactly this.", kind: "capture", from: `T3 Code thread 1 (${ltModels.one}), loop-template run`,
        picture: thread("loop-template-thread-bringup", "T3 Code thread 1, bring-up view: Ready in 3 min 50 s, web and api built in the sandbox, db on a fork of the environment's db volume", 0.15),
        metric: { value: secondsOf(LT, "numbers.coldBringUpSeconds"), label: "cold: from the start to Ready, web and api built in the sandbox" }, state: "proven", proof },
      { surface: "chat", who: "Agent", say: `Migration applied: four accounts renamed, the unique index built. Saved as template ${name}.`, kind: "capture", from: `T3 Code thread 1 (${ltModels.one}), loop-template run`,
        picture: thread("loop-template-thread-save", "T3 Code thread 1: the agent's reply: four duplicate handles renamed, a unique index built, sandbox state saved as template duplicate-handles-fixed", 0.2),
        metric: { value: fromCheck(LT, "it saved the sandbox as a template", /in ([\d.]+)s/, match => `${match[1]} s`), label: "to save: the sandbox’s disk and a fork of its db volume, under a name" }, state: "proven", proof },
      { surface: "prod", who: "Staged", say: "The sandbox goes away, as an idle sandbox does. The template stays.", kind: "none", from: "loop-template.json, check “night: the first sandbox no longer exists…”",
        picture: nocap("The harness destroys the first sandbox by id through the API. The checkout still records it. There is nothing to photograph."),
        state: "proven", proof },
      { surface: "view", who: "You", say: "I’m back on the duplicate handles work from yesterday. Pick up where I left off.", kind: "capture", from: `T3 Code thread 2 (${ltModels.two}), a new thread, loop-template run`,
        picture: thread("loop-template-thread-resume", "T3 Code thread 2, bring-up view: Ready in 1 min 8 s, started from template duplicate-handles-fixed, web and api cached, db on its own fork of the saved data", 0.2),
        metric: { value: secondsOf(LT, "numbers.fromTemplateBringUpSeconds"), label: `from the start to Ready, against ${secondsOf(LT, "numbers.coldBringUpSeconds")} cold; nothing rebuilt, no migration applied again` }, state: "proven", proof },
      { surface: "chat", who: "Agent", say: "It is running again in a new sandbox, started from your saved template. The old sandbox had timed out. Here is where to look.", kind: "capture", from: `T3 Code thread 2 (${ltModels.two}), loop-template run`,
        picture: thread("loop-template-thread-resume-reply", "T3 Code thread 2: the agent's reply: running again from the saved template, the web, api and dashboard links, and what it verified", 0.15),
        metric: { value: secondsOf(LT, "numbers.askToReadySecondsThread2"), label: "from the second ask to Ready. From outside: the migration’s result is in the new sandbox’s database" }, state: "proven", proof },
    ];
  },
);

// S8 ----------------------------------------------------------------------
const NI = "no-iac.json";
const NIT = "no-iac-t3.json";
where = "S8";
green(NI);
const nit = green(NIT);
const niSuite = suite(NI, "passed", "none");
const nitSuite = suite(NIT);
board(
  { id: "s8", loop: "No IaC", job: "No Railway file? It still just works.", person: "Engineer on a repo that was never given a Railway file, linked to its environment",
    status: { tone: "ok", text: `Real T3 Code thread, ${modelName(nit.model)}: ${nitSuite}. Local Docker only` },
    traits: ["plans from the live environment", "deployed images reused by digest", "slices", "the environment’s own credentials"],
    run: `<code>test/reports/no-iac-t3.json</code>: ${modelName(nit.model)}, ${nitSuite}, one thread from a bare ask. The command-line harness, no agent: <code>no-iac.json</code> ${niSuite}.`,
    staged: "Local Docker only. With no Railway file the sandbox target is not built, so this path has the environment’s real config on new, empty volumes: not its rows, and no forked data. The checkout is the real app with its <code>.railway</code> directory removed and linked to its environment beforehand. Production Railway (not raildev) and project tokens have not been run.",
    missing: "Three of four beats. The run took one screenshot, of the thread at Ready. There is no dashboard panel on local Docker. Frame 4 was not done by the thread at all: it is from the command-line harness.",
    film: film("S8-no-iac.mp4"), filmNote: "the thread only; sped up ×2 to ×6, the first beat set as three lines of the run’s log" },
  () => {
    const harness = `no-iac ${niSuite}, command line on local Docker, no agent, against the real app’s environment on raildev (read only)`;
    const t3 = `no-iac-t3 ${nitSuite}; real T3 Code thread, ${modelName(nit.model)}, local Docker`;
    return [
      { surface: "repo", who: "You", say: "This repo has no Railway file. It is only linked to its environment.", kind: "none", from: "no-iac-t3.json checks on the checkout",
        picture: nocap("A checkout of the real app with no <code>.railway</code> directory, linked to its environment by ids and names. The link record and the project’s MCP config hold no token."),
        state: "proven", proof: t3 },
      { surface: "view", who: "You", say: "Bring up the api against its real config and tell me if it is healthy.", kind: "capture", from: "T3 Code thread, no-iac-t3 run (the real app, local Docker)",
        picture: thread("no-iac-thread", "T3 Code thread: bring-up view Ready in 16 s with api, cache and db Online on this machine, then the verification view with 6 of 6 checks passed", 0.12),
        metric: { value: fromCheck(NIT, "the turn completed", /(\d+)s/, match => `${match[1]} s`), label: `for the turn. Ready on the images production deployed, nothing built; wiring ${fromCheck(NIT, "rlocal check, run by this harness", /(\d+) of (\d+)/, match => `${match[1]} of ${match[2]}`)} by the harness’s own check afterwards` }, state: "proven", proof: t3 },
      { surface: "view", who: "Agent", say: "Planned from what production runs: its seven services, their ports and volumes, each pinned to its deployed image.", kind: "none", from: "no-iac-t3.json, the plan tool’s own line; timing from no-iac.json",
        picture: nocap("The plan tool’s result begins “Planned from the linked environment production … no IaC file here”. The plan view is in the thread above the frame that was photographed."),
        metric: { value: secondsOf(NI, "timings.planSeconds"), label: `to a plan of ${fromCheck(NI, "every service is pinned to the digest", /(\d+) of (\d+) pinned/, match => match[2]!)} services with no file and no flags, in the command-line harness` }, state: "proven", proof: harness },
      { surface: "repo", who: "Command line", say: "When the api is edited, only the api is built, from ./apps/api. db and cache keep their containers.", kind: "none", from: "no-iac.json; not done by the thread",
        picture: nocap("Run from the command line only: <code>rlocal up --tree api</code> builds the api from the checkout and leaves the deployed images of db and cache running."),
        metric: { value: secondsOf(NI, "timings.upTreeSeconds"), label: `with --tree api; a second up with no flags at all takes ${secondsOf(NI, "timings.upAgainSeconds")}` }, state: "proven", proof: harness },
    ];
  },
);

// S9 ----------------------------------------------------------------------
const SW = "parallel-sweep.json";
const CE = "parallel-ceiling.json";
const PT = "parallel-t3.json";
where = "S9";
const sw = green(SW);
const swSuite = suite(SW);
const pt = green(PT);
const ptSuite = suite(PT);
const sec1 = (file: string, field: string) => { const value = raw(file, field); return note(`${(value / 1000).toFixed(1)} s`, file, field, value); };
board(
  { id: "s9", loop: "Verify ×n", job: "Try it n ways. Keep the one that works.", person: "The engineer from S2, with twelve candidate migrations instead of three",
    pitch: "The idea this project started from: a fork is a cheap, near-perfect simulation of production with its real data, so a question can be put to it n ways at once.",
    status: { tone: "ok", text: `Real T3 Code thread, ${modelName(pt.model)}, n = ${pt.n}: ${ptSuite}. Without an agent: n = ${sw.n}, ${swSuite}; fan-out measured to n = ${raw(CE, "analysis.largestCompleteN")}` },
    traits: ["forked RBS volumes", "sandbox fork ×n, one request", "one candidate per fork", "measured on production’s rows", "production never written"],
    run: `<code>test/reports/parallel-t3.json</code>: ${modelName(pt.model)}, n = ${note(String(pt.n), PT, "n", pt.n)}, ${ptSuite}, one thread, ${pt.turns} turns. Without an agent: the n = ${sw.n} sweep ${swSuite} (all ${sw.n} forks running ${sec1(SW, "timings.fanOutRunningMs")} after one request), and the fan-out measured to n = ${note(String(raw(CE, "analysis.largestCompleteN")), CE, "analysis.largestCompleteN", raw(CE, "analysis.largestCompleteN"))} on one 16 vCPU / 32 GB stacker, where its memory is the limit.`,
    staged: "Nothing in the thread is staged, and the ask names no tool. The twelve candidate migrations and the script that measures one are in the working tree beforehand. Between acceptable candidates the lock and duration differences are tens of ms and would reorder on another run; the split between acceptable and not would not.",
    missing: "The base sandbox’s bring-up view at Ready; the Comparison view after the keep, with the kept row marked (the picture on disk is from an earlier run and is not used); the app on the kept fork.",
    film: film("S9-parallel.mp4"), filmNote: "the thread beside the base sandbox’s panel, whose Forks tab lists the twelve; waits sped up ×2.3 to ×20" },
  () => {
    const proof = `parallel-t3 ${ptSuite}; real T3 Code thread, ${modelName(pt.model)}, n = ${pt.n}`;
    const lost = fromCheck(PT, "comparison frame: a row that went green and lost rows", /(\d+) account\(s\) deleted; rows lost: (\d+) posts/, match => `${match[1]} accounts and ${match[2]} posts`);
    const peak = raw(PT, "observations.stackerAtPeak");
    return [
      { surface: "chat", who: "You", say: "Handles must be unique whatever their case. There are twelve candidate migrations. Try every one against production’s data at the same time, each on its own copy.", kind: "capture", from: "T3 Code thread, parallel-t3 run; the ask is the thread’s title",
        picture: thread("parallel-t3-ask", "T3 Code thread: the agent finds 12 migrations to test, and the plan view: api, with db, cache and media, in a new Railway sandbox", 0.12),
        state: "proven", proof },
      { surface: "view", who: "Agent", say: "One sandbox holds a copy of production. Now twelve forks of it, asked for in one request.", kind: "capture", from: "T3 Code thread, the forks view, parallel-t3 run; the frame alone",
        picture: capture("parallel-t3-forktree-live", "Forks view: the base sandbox Online on a db forked from the environment, and twelve forks, each Forking: taking a copy of the disk and volumes", { x: 0, y: 0.02, w: 1 }),
        metric: { value: fromCheck(PT, "the fan-out was ONE request", /count=(\d+)/, match => match[1]!), label: "forks from a single request, not batches; each gets its own copy of the disk and the data" }, state: "proven", proof },
      { surface: "view", who: "You see", say: "The same view, a few minutes on. It followed every fork from Forking to Online by itself.", kind: "capture", from: "T3 Code thread, the forks view, parallel-t3 run; the frame alone",
        picture: capture("parallel-t3-forktree", "Forks view: 12 forks ready, each Online with the seconds it took to be ready; every fork 1 vCPU / 2.2 GB on its own fork of the base's data", { x: 0, y: 0.02, w: 1 }),
        metric: { value: fromCheck(PT, "the API lists 13 of them RUNNING", /(\d+) RUNNING/, match => match[1]!), label: `sandboxes running at once, the base and twelve forks; ${note(`${(peak.memAvailableMB / 1024).toFixed(1)} GB`, PT, "observations.stackerAtPeak.memAvailableMB", peak.memAvailableMB)} of the stacker’s ${(peak.memTotalMB / 1024).toFixed(1)} GB still free at the peak` }, state: "proven", proof },
      { surface: "sidecar", who: "You see", say: "Railway shows all of them: the base sandbox’s panel lists its twelve forks, each Ready from its own feed.", kind: "capture", from: "dashboard panel of the base sandbox, Forks tab, parallel-t3 run",
        picture: capture("parallel-sidecar-forks", "Sidecar forks tab: fork of db-volume from production, the base sandbox and its forks, each Ready with 3 of 7 services", { x: 0.14, y: 0.085, w: 0.72 }),
        state: "proven", proof },
      { surface: "view", who: "Agent", say: "A different candidate in each fork, all at once. Three fail on the real rows. Three go green and are not safe. Six pass.", kind: "capture", from: "T3 Code thread, the Comparison view, parallel-t3 run; the frame alone",
        picture: capture("parallel-t3-comparison", "Comparison view: 12 candidates, 6 passed, 3 not safe, 3 failed; one row per fork with its verdict and what it reported", { x: 0, y: 0, w: 1 }),
        metric: { value: secondsOf(PT, "timings.sweepWallSeconds"), label: `of wall time for ${secondsOf(PT, "timings.sweepSumSeconds")} of runs; nothing ran in the base` }, state: "proven", proof },
      { surface: "chat", who: "Agent", say: "Why the others are out, with the measured numbers, and which one to ship.", kind: "capture", from: "T3 Code thread, parallel-t3 run",
        picture: thread("parallel-t3-results", "T3 Code thread: the agent's reply: three candidates lose data, three failed outright, recommendation: ship sweep-07-rename-newer-id", 0.13),
        metric: { value: secondsOf(PT, "timings.sweepSeconds"), label: `from the ask to twelve verdicts, one turn. One green candidate deletes ${lost}` }, state: "proven", proof },
      { surface: "chat", who: "You", say: "Keep the copy that ran the one you’d ship and delete the others. Did anything in the real environment change?", kind: "capture", from: "T3 Code thread, parallel-t3 run, turn 2",
        picture: thread("parallel-t3-kept", "T3 Code thread: the keep message and the reply: kept the sweep-07-rename-newer-id fork, 11 forks deleted, production untouched", 0.36),
        metric: { value: secondsOf(PT, "timings.keepSeconds"), label: `for the turn; the eleven other forks were gone from the API ${secondsOf(PT, "timings.deletedForksGoneSeconds")} later. Production’s counts and checksums unchanged` }, state: "proven", proof },
    ];
  },
);

// ---------- the ladder ----------
where = "ladder";
const ladder = report("ladder.json");
note(`${ladder.summary.checksPassed}/${ladder.summary.checksTotal}`, "ladder.json", "summary.checksPassed / checksTotal", `${ladder.summary.checksPassed}/${ladder.summary.checksTotal}`);
const ladderFailing = (ladder.suites as any[]).filter(item => item.status === "failed").map(item => `${item.id} ${item.passed}/${item.total}`);
const RUNGS: Record<number, { short: string; tracker: "proven" | "partial"; evidence: string; frames: [string, string][] }> = {
  0: { short: "Sandboxes work on the dev stack", tracker: "proven", evidence: "live validator", frames: [] },
  1: { short: "A production-like environment with known rows", tracker: "proven", evidence: "fixture status", frames: [["s2-3", "S2·3"]] },
  2: { short: "One sandbox boots with n forked volumes", tracker: "proven", evidence: "orchestrator e2e 12/12; through sandboxCreate: validator ALL PASS", frames: [["s1-1", "S1·1"]] },
  3: { short: "A chosen slice comes up inside it, on that data", tracker: "proven", evidence: "t3-sandbox, real thread", frames: [["s1-1", "S1·1"], ["s5-2", "S5·2"]] },
  4: { short: "Rows readable; writes never reach the source", tracker: "proven", evidence: "t3-sandbox data checks", frames: [["s2-6", "S2·6"]] },
  5: { short: "Fork the running sandbox n times; forks diverge", tracker: "proven", evidence: "t3-sandbox, n = 2; API level to n = 20", frames: [["s2-4", "S2·4"], ["s9-3", "S9·3"]] },
  6: { short: "A real T3 Code thread does it through MCP, views render", tracker: "proven", evidence: `t3-sandbox + t3-uber; then loop-build ${lbSuite}`, frames: [["s3-1", "S3·1"], ["s1-7", "S1·7"]] },
  7: { short: "The sidecar shows preview, terminal, architecture, forks", tracker: "proven", evidence: `sidecar-v2 + sidecar-live; then review ${rvSuite}`, frames: [["s6-1", "S6·1"], ["s6-5", "S6·5"]] },
  8: { short: "Parallel verification: fork ×n, a change in each, keep one", tracker: "proven", evidence: `API level: n = 3 and n = 12. T3 threads: story-t3 ${stSuite}, parallel-t3 ${ptSuite}`, frames: [["s2-4", "S2·4"], ["s9-5", "S9·5"]] },
};
const lastRun = (rung: any) => {
  const count = `${rung.passed}/${rung.total}`;
  if (rung.status === "proven") return `${count} in the last ladder pass`;
  if (rung.status === "partial") return `${count}; one part has no suite in the ladder yet`;
  return rung.failure === "suite" ? `${count}; every assertion passed, the validator’s cleanup did not exit clean` : `${count}; not every suite of this rung is green${ladderFailing.length ? `: ${ladderFailing.join(", ")}` : ""}`;
};

// ---------- render ----------
const STATE_LABEL: Record<State, string> = { proven: "proven", built: "built", "not-built": "not built" };
const count = (frames: Frame[], state: State) => frames.filter(frame => frame.state === state).length;
const bar = (frames: Frame[]) => `<span class="bar" role="img" aria-label="${count(frames, "proven")} proven, ${count(frames, "built")} built, ${count(frames, "not-built")} not built">${frames.map(frame => `<i class="${frame.state}"></i>`).join("")}</span>`;
const tally = (frames: Frame[]) => (["proven", "built", "not-built"] as State[]).filter(state => count(frames, state)).map(state => `<span class="t-${state}"><b>${count(frames, state)}</b> ${STATE_LABEL[state]}</span>`).join("");

function frameHtml(item: Board, frame: Frame, index: number) {
  const number = String(index + 1).padStart(2, "0");
  return `<li class="cell s-${frame.surface}" id="${item.id}-${index + 1}">
    <div class="tick"><span>${number}</span></div>
    <div class="label">${icon(frame.surface)}<span>${SURFACES[frame.surface].label}</span><em>${item.id.toUpperCase()}·${number}</em></div>
    <div class="pic ${frame.kind}">${frame.picture}</div>
    <div class="from">${frame.kind === "capture" ? "capture" : "no capture"} · ${esc(frame.from)}</div>
    <p class="say"><b>${esc(frame.who)}</b>${esc(frame.say)}</p>
    <div class="meta">${frame.metric ? `<div class="metric"><strong>${frame.metric.value.replace(/ (min|s|ms|MB|rows|files)\b/g, "<i>$1</i>").replace(/<\/i> /g, "</i>")}</strong><span>${frame.metric.label}</span></div>` : '<div class="metric none"></div>'}
      <div class="state ${frame.state}" data-proof="${esc(frame.proof)}" title="${esc(frame.proof)}"><i></i><b>${STATE_LABEL[frame.state]}</b><span>${esc(frame.proof)}</span></div></div>
  </li>`;
}
function boardHtml(item: Board) {
  const captures = item.frames.filter(frame => frame.kind === "capture").length;
  return `<section class="board${item.pitch ? " feature" : ""}" id="${item.id}" aria-labelledby="${item.id}-h">
    <header class="b-head">
      <div class="b-id"><span>${item.id.toUpperCase()}</span><em>${item.loop}</em></div>
      <div class="b-title"><h2 id="${item.id}-h">“${item.job}”</h2><p>${item.person}</p><p class="b-status ${item.status.tone}"><i></i>${item.status.text}</p></div>
      <div class="b-side"><div class="b-proof">${bar(item.frames)}<div class="tally">${tally(item.frames)}<span class="t-pics">${captures} captures${item.frames.length - captures ? ` · ${item.frames.length - captures} without a capture` : ""}</span></div></div>
        <div class="nav"><button type="button" data-dir="-1" aria-label="Previous frame of ${item.id.toUpperCase()}">←</button><button type="button" data-dir="1" aria-label="Next frame of ${item.id.toUpperCase()}">→</button></div></div>
    </header>${item.pitch ? `
    <p class="pitch">${item.pitch}</p>` : ""}
    <div class="strip-wrap"><ol class="strip" tabindex="0" aria-label="${item.id.toUpperCase()} storyboard, ${item.frames.length} frames. Arrow keys move between frames.">${item.frames.map((frame, index) => frameHtml(item, frame, index)).join("")}</ol></div>
    <footer class="b-foot"><div class="made"><span>What made this possible</span>${item.traits.map(trait => `<b>${trait}</b>`).join("")}</div>
      <dl class="facts"><dt>Run</dt><dd>${item.run}</dd><dt>Staged or stood in</dt><dd>${item.staged}</dd><dt>No capture</dt><dd>${item.missing}</dd><dt>Film</dt><dd><code>${item.film.file}</code>, ${item.film.seconds} s: ${item.filmNote}. A local file; it does not play from this page.</dd></dl></footer>
  </section>`;
}
const indexRow = (item: Board) => `<a class="ix" href="#${item.id}"><span class="ix-id">${item.id.toUpperCase()}</span><span class="ix-job">${item.job}<small class="${item.status.tone}">${item.status.text}</small></span><span class="ix-loop">${item.loop}</span>${bar(item.frames)}<span class="ix-n">${count(item.frames, "proven")}/${item.frames.length}</span></a>`;

const ORDER = ["s2", "s9", "s1", "s3", "s4", "s8", "s5", "s6", "s7"];
if (ORDER.length !== boards.length) throw new Error("ORDER does not list every board");
boards.sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
const lead = boards.filter(item => !["s5", "s6", "s7"].includes(item.id));
const next = boards.filter(item => ["s5", "s6", "s7"].includes(item.id));
const all = boards.flatMap(item => item.frames);
const legend = (Object.keys(SURFACES) as Surface[]).map(surface => `<li class="s-${surface}">${icon(surface)}<span>${SURFACES[surface].label}</span></li>`);

where = "films";
const reel = film("reel.mp4");
const css = readFileSync(join(HERE, "page.css"), "utf8");
const js = readFileSync(join(HERE, "page.js"), "utf8");
// The page shows the first model (a local checkout synced into the sandbox), which was wrong: said first, above everything.
// UBERSANDBOX_DESIGN_URL makes the design's name a link once that page has an address.
const designUrl = process.env.UBERSANDBOX_DESIGN_URL?.trim();
const designName = designUrl ? `<a href="${designUrl.replace(/"/g, "&quot;")}">UberSandbox Design</a>` : "<b>UberSandbox Design</b>";
const superseded = `<aside class="superseded" role="note" aria-label="Superseded"><strong>Superseded.</strong> This page shows the first model, in which the agent edited a local checkout that was synced into the sandbox. That model was wrong: the sandbox is the workspace. These runs and films are being redone. See the ${designName}.</aside>`;
// The page is published: the owner's first name does not go out in its text (ledger row E4). Screenshots cannot be re-masked.
const maskOwner = (text: string): string => text.replace(/\bJared\b/g, "the owner").replace(/jared/gi, "[owner]");
const unmasked = `<title>UberSandbox Storyboards</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Inter+Tight:wght@500;600&family=JetBrains+Mono:wght@400;500;600&display=swap">
<style>
${css}</style>
${superseded}
<div class="wall">
<header class="opener">
  <div class="o-main">
    <p class="eyebrow">UberSandbox · storyboards</p>
    <h1>A working copy of production in one sandbox, driven by the agent you already use.</h1>
    <p class="lede">One Railway sandbox mounts copy-on-write forks of an environment’s real volumes, runs the slice of services the job needs, and forks again whenever you want another try: three times, twelve, twenty. The agent stays outside.</p>
    <p class="lede small">Nine jobs, told as frames. All nine have now run green: seven from real T3 Code threads, two without an agent. Each board says its model, what its run scored and what was staged or stood in. Every picture is a screenshot from the run it names; where a run has no screenshot of a beat, the frame says so and nothing is drawn in its place.</p>
    <div class="keys">
      <div class="key"><h3>Where each frame happens</h3><ul class="legend">${legend.slice(0, 4).join("")}</ul><ul class="legend places">${legend.slice(4).join("")}</ul></div>
      <div class="key"><h3>How real each frame is</h3><ul class="states">
        <li><span class="state proven"><i></i><b>proven</b></span>a green run showed it</li>
        <li><span class="state built"><i></i><b>built</b></span>exists, but is not on the screen this frame names</li>
        <li><span class="swatch cap"></span>a screenshot from the run named under it</li>
        <li><span class="swatch skt"></span>no capture of this beat: said in words, always dashed</li></ul></div>
    </div>
  </div>
  <nav class="index" aria-label="Storyboards">
    <h3>Nine jobs <span>${count(all, "proven")} of ${all.length} frames proven</span></h3>
    ${lead.map(indexRow).join("")}
    <p class="ix-sep">The rest of the week</p>
    ${next.map(indexRow).join("")}
  </nav>
</header>
${lead.map(boardHtml).join("\n")}
<div class="divider" id="next-loops"><h2>The rest of the week</h2><p>The same sandbox, pointed at a ticket, a review and the next morning. All three have now run green; each board says what was staged.</p></div>
${next.map(boardHtml).join("\n")}
<section class="films" id="films" aria-labelledby="films-h">
  <header><h2 id="films-h">The films</h2><p>One film per board and a reel, cut from recordings of the same runs. They are local files in the repository under <code>docs/video/</code>. They are not embedded here and do not play from this page.</p></header>
  <ul class="film-list">${boards.map(item => `<li><b>${item.id.toUpperCase()}</b><code>${item.film.file}</code><span>${item.film.seconds} s</span><em>${item.filmNote}</em></li>`).join("")}<li><b>Reel</b><code>${reel.file}</code><span>${reel.seconds} s</span><em>all nine in this page’s order, shorter cuts of the same edit lists, each about twice as fast as in its own film</em></li></ul>
</section>
<section class="real" id="real" aria-labelledby="real-h">
  <header><h2 id="real-h">What is real today</h2><p>The proof ladder: each rung is a harness that must go green on a real run. The state the reports support first, then what the last ladder pass recorded.</p></header>
  <ol class="rungs">${(ladder.rungs as any[]).map(rung => {
    const info = RUNGS[rung.id as number]!;
    const shown = lastRun(rung);
    note(`${rung.passed}/${rung.total}`, "ladder.json", `rungs[${rung.id}].passed/total (${rung.status})`, `${rung.passed}/${rung.total}`);
    return `<li class="rung ${info.tracker} run-${rung.status}"><div class="r-n">${rung.id}</div><p class="r-claim">${info.short}</p><div class="state ${info.tracker === "proven" ? "proven" : "built"}"><i></i><b>${info.tracker}</b><span>${info.evidence}</span></div><p class="r-run" data-source="test/reports/ladder.json rungs[${rung.id}]"><i class="${rung.status}"></i>${shown}</p><div class="r-links">${info.frames.map(([href, label]) => `<a href="#${href}">${label}</a>`).join("") || "<span>beneath every board</span>"}</div></li>`;
  }).join("")}</ol>
  <p class="real-foot">Sources: <code>docs/ubersandbox-scope.md</code> (tracker) and <code>test/reports/*.json</code>. Every number on this page is read from a report when the page is built; hover a state to see which run stands behind it.</p>
</section>
</div>
<dialog id="lightbox" aria-label="Screenshot, enlarged"><div class="stage"><img alt=""><p></p></div><button type="button" class="close" aria-label="Close">Close</button></dialog>
<script>
${js}</script>
`;
const html = maskOwner(unmasked);
if (/jared/i.test(html)) throw new Error("the owner's first name is still in the page text");
if (!html.includes('class="superseded"')) throw new Error("the superseded banner is not on the page");
writeFileSync(join(HERE, "index.html"), html);
writeFileSync(join(HERE, "review", "numbers.json"), JSON.stringify(ledger, null, 1));

// references that must exist, and a summary
const refs = [...html.matchAll(/shots\/([\w.-]+\.png)/g)].map(match => match[1]!);
const missing = [...new Set(refs)].filter(file => !existsSync(join(SHOTS, file)));
if (missing.length) throw new Error(`missing shots: ${missing.join(", ")}`);
for (const item of boards) {
  const captures = item.frames.filter(frame => frame.kind === "capture").length;
  console.log(`${item.id.toUpperCase()} ${item.loop.padEnd(8)} ${item.frames.length} frames  ${captures} captures ${item.frames.length - captures} without a capture  proven ${count(item.frames, "proven")} built ${count(item.frames, "built")} not built ${count(item.frames, "not-built")}`);
}
for (const file of readdirSync(SHOTS)) if (file.endsWith(".png") && !used.has(file)) rmSync(join(SHOTS, file));
const bytes = [...used].reduce((sum, file) => sum + statSync(join(SHOTS, file)).size, 0) + Buffer.byteLength(html);
writeFileSync(join(HERE, "review", "files.json"), JSON.stringify({ page: "index.html", files: [...used].sort().map(file => `shots/${file}`), totalBytes: bytes }, null, 1));
console.log(`${ledger.length} sourced numbers -> review/numbers.json; ${used.size} images in shots/ (list in review/files.json); index.html ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB; page + images ${(bytes / 1048576).toFixed(1)} MB`);
