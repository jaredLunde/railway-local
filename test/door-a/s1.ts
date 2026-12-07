// Story S1 (iterate) through door A: the agent's home is the sandbox, and the thread runs on T3's own server there,
// shown in the real T3 Code desktop app as a remote environment (the window is what is filmed).
//
// The same eight turns as test/probe/s1.ts (door B), word for word, with no tool named in any prompt:
//   1. "Add pinned posts to profiles … against production's data … give me the link."
//   2. "Pin @quiet_fern's most-liked post and show me her profile."
//   3-7. five further small changes, one per turn, each checked from outside the moment the turn ends
//   8. "Is the wiring still sound, and did production change?"
// What differs from door B is where the agent is, not what it is asked: the sandbox was brought up first (up.ts: the
// product's railway_up, api and web on forks of production's database and cache) and opened (door.ts), which is the
// state `railway_open` leaves a person in. The agent edits with its OWN file tools; the workspace daemon sees the
// files change. The outcome is checked from outside: SQL on the fork, HTTPS from this Mac, production's own counts.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/s1.ts --label s1 [--model claude-sonnet-5-5] [--no-film]
//
// Writes test/reports/s1-door-a.json and, when filming, docs/video/s1-door-a.mp4.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { domainOf, fixture, httpsGet, inside, newRun, recordOf, verifySourceRetried } from "../loops/lib.ts";
import { Page, sleep, waitFor } from "./cdp.ts";
import { newThreadInApp, openDesktop, sendInApp } from "./desktop.ts";
import { REPO, TOKEN_FILE, aimAtRaildev, alive, evidenceDir, execInSandbox, flag, inputText, loadState, option, repliesOf, sshScript, threadSend, threadSettle, threadShow, threadStart, threadSteps, treeFacts } from "./lib.ts";
import type { Step } from "./lib.ts";
import { statSync } from "node:fs";

const label = option("--label", "s1");
const model = option("--model", "claude-sonnet-5-5");
const filming = !flag("--no-film");
const state = loadState(label);
const dir = evidenceDir(state);
const run = newRun("s1-door-a");
run.model = model;
const runId = `s1-door-a-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
const WHO = "quiet_fern";
const facts = fixture();

const PROMPTS = {
  build: "Add pinned posts to profiles: one pinned post per user, shown first on their profile page. Build it against production's data (its database and its cache), not seed data: get the site running on that first and give me the link, I want to watch it take shape. Leave it running, and don't commit anything yet.",
  nudge: "Go ahead and build the feature now, against that same sandbox.",
  pin: `Pin @${WHO}'s most-liked post and show me her profile.`,
  wrongPin: "That isn't her most-liked post. Count the likes across all of her posts, not only the latest page, and pin that one.",
  verify: "Is the wiring still sound, and did production change?",
};
interface Outside {
  webUrl: string;
  apiUrl: string;
  pinned: number;
  noPin: string;
  sql: (statement: string) => Promise<string>;
}
interface Change {
  key: string;
  prompt: string;
  holds: (context: Outside) => Promise<{ ok: boolean; detail: string }>;
}
const plain = (html: string): string => html.replace(/&middot;|&#183;|&#xb7;|&bull;/gi, "·").replace(/&nbsp;/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
// The five changes and their outside checks are test/probe/s1.ts's, unchanged.
const CHANGES: Change[] = [
  {
    key: "footer",
    prompt: "Add a line to the footer of every page that says “Sandbox preview”. Check it and show me.",
    holds: async ({ webUrl }) => {
      const page = httpsGet(`${webUrl}/u/${WHO}`);
      return { ok: page.status === 200 && /Sandbox preview/.test(plain(page.body)), detail: `GET /u/${WHO}: HTTP ${page.status}, "Sandbox preview" ${/Sandbox preview/.test(plain(page.body)) ? "present" : "absent"}` };
    },
  },
  {
    key: "label",
    prompt: `Change the pinned post's label on the profile to read “Pinned by @handle”, with that person's own handle. Check it and show me.`,
    holds: async ({ webUrl }) => {
      const page = httpsGet(`${webUrl}/u/${WHO}`);
      const found = new RegExp(`Pinned by\\s*@\\s*${WHO}`).test(plain(page.body));
      return { ok: page.status === 200 && found, detail: `GET /u/${WHO}: HTTP ${page.status}, "Pinned by @${WHO}" ${found ? "present" : "absent"}` };
    },
  },
  {
    key: "endpoint",
    prompt: "Add GET /api/users/:handle/pinned to the API: that person's pinned post as JSON, and a 404 when they have none. Check both cases.",
    holds: async ({ apiUrl, pinned, sql, noPin }) => {
      const has = httpsGet(`${apiUrl}/api/users/${WHO}/pinned`);
      const other = (await sql(noPin || `select handle from users where handle <> '${WHO}' order by id limit 1`)).trim();
      const none = httpsGet(`${apiUrl}/api/users/${other}/pinned`);
      const names = new RegExp(`"id"\\s*:\\s*"?${pinned}"?\\b`).test(has.body);
      return { ok: has.status === 200 && names && none.status === 404, detail: `GET /api/users/${WHO}/pinned: HTTP ${has.status}, names post ${pinned}: ${names}; GET /api/users/${other}/pinned: HTTP ${none.status}` };
    },
  },
  {
    key: "likes",
    prompt: `Show the pinned post's like count in that label too, like “Pinned by @${WHO} · 12 likes” with her real number. Check it and show me.`,
    holds: async ({ webUrl, pinned, sql }) => {
      const likes = (await sql(`select count(*) from likes where post_id = ${pinned}`)).trim();
      const page = httpsGet(`${webUrl}/u/${WHO}`);
      const found = new RegExp(`Pinned by\\s*@\\s*${WHO}\\s*[·•|,(–-]?\\s*${likes} likes?`).test(plain(page.body));
      return { ok: page.status === 200 && found, detail: `GET /u/${WHO}: HTTP ${page.status}, "Pinned by @${WHO} · ${likes} likes" ${found ? "present" : `absent (label text: "${plain(page.body).match(/Pinned by[^.]{0,60}/)?.[0] ?? "none"}")`}` };
    },
  },
  {
    key: "health",
    prompt: "Make the API's /health also report the database schema version, as schema_version. Check it.",
    holds: async ({ apiUrl, sql }) => {
      const version = (await sql("select max(version) from schema_migrations")).trim();
      const health = httpsGet(`${apiUrl}/health`);
      const found = new RegExp(`"schema_version"\\s*:\\s*"?0*${version}"?\\b`).test(health.body);
      return { ok: health.status === 200 && found, detail: `GET /health: HTTP ${health.status}, ${health.body.slice(0, 160).replace(/\s+/g, " ")}; schema_migrations max ${version}` };
    },
  },
];

const ownKind = (step: Step): "write" | "read" | "shell" | "" => {
  if (step.tool.startsWith("railway_") || /^(ToolSearch|ReadMcpResource|ListMcpResources|TodoWrite|Skill|Task|Agent)/.test(step.tool) || /mcp/i.test(step.kind)) return "";
  if (step.kind === "shell" && /^"?Preparing workspace"?$/.test(inputText(step).trim())) return "";
  if (step.kind === "shell") return "shell";
  if (step.kind === "file_change" || /^(Edit|Write|MultiEdit|NotebookEdit)$/i.test(step.tool)) return "write";
  if (/^(Read|Grep|Glob|LS)$/i.test(step.tool)) return "read";
  return "";
};
const sequenceOf = (steps: Step[]): string => steps.map(step => (step.tool.startsWith("railway_") ? step.tool : ownKind(step) ? `[own ${ownKind(step)}]` : step.tool)).join(" > ");

const MODEL_NAME = model.replace(/^claude-/, "").replace(/^(\w)(\w+)-(\d+)-(\d+)$/, (_all, a: string, b: string, major: string, minor: string) => `${a.toUpperCase()}${b} ${major}.${minor}`);
const sentBy: string[] = [];
const sqlite = async (query: string): Promise<string> => (await execInSandbox(state, `node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});const r=d.prepare(process.argv[1]).get();console.log("__v "+Object.values(r??{})[0])' ${JSON.stringify(query)} 2>&1 | tail -n 1`, 30_000)).output.match(/__v (.*)/)?.[1]?.trim() ?? "";
const runCount = async (): Promise<number> => Number(await sqlite("select count(*) from orchestration_v2_projection_runs")) || 0;
const latestThread = async (): Promise<string> => sqlite("select thread_id from orchestration_v2_projection_runs order by requested_at desc limit 1");
let page: Page | undefined;
let filmFile = "";
let threadId = "";
let crashed: string | undefined;
let pinned = 0;
let pinShown = false;
let wiring = "";
let productionChanged: boolean | null = null;
let furtherChangesVerified = 0;
const beats: Array<Record<string, unknown>> = [];
// The edit loop, in the daemon's own words. /state of the workspace daemon in the sandbox carries `modes` (per service:
// "dev server", "restarts on edit" or "production image", and how that was chosen) and `lastLive` (the last edit made
// live: its generation, whether by a sync with no image build or by a build, and per service how it was confirmed).
// It is read before each turn, at every poll while the turn runs, and after it: each generation seen is one edit.
interface DevSaid {
  modes: Record<string, { mode?: string; chosen?: string; command?: string }>;
  lastLive: { generation?: number; kind?: string; ms?: number; at?: string; synced?: Record<string, { how?: string; confirmed?: boolean; said?: string; ms?: number }> } | null;
}
interface EditSeen {
  turn: string;
  generation: number;
  madeLive: string;
  ms: number | null;
  at: string | null;
  firstAfterACheck: boolean;
  services: Record<string, { mode: string; confirmed: string }>;
}
const editsSeen: EditSeen[] = [];
const checkTimes: number[] = [];
let modesAtStart: Record<string, string> = {};
const devState = async (): Promise<DevSaid | undefined> => {
  const ran = await sshScript(state, `cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/state", {}, "s1-dev-" + Date.now()); const r = a?.reply ?? {}; console.log("__dev " + JSON.stringify({ modes: r.modes ?? {}, lastLive: r.lastLive ?? null }));' 2>&1 | tail -n 1\n`, { timeoutMs: 30_000 }).catch(() => ({ stdout: "" }));
  const found = /__dev (\{.*\})/.exec(ran.stdout)?.[1];
  try {
    return found ? (JSON.parse(found) as DevSaid) : undefined;
  } catch {
    return undefined;
  }
};
const modeNames = (dev: DevSaid | undefined): Record<string, string> => Object.fromEntries(Object.entries(dev?.modes ?? {}).map(([service, row]) => [service, String(row?.mode ?? "")]));
/** Keeps a generation the daemon says it made live, once: the mode each service was in when it was seen, and how the daemon says the edit was confirmed. */
const keepEdit = (turn: string, dev: DevSaid | undefined, after: number): void => {
  const last = dev?.lastLive;
  if (!last || typeof last.generation !== "number" || last.generation <= after || editsSeen.some(edit => edit.generation === last.generation)) return;
  const modes = modeNames(dev);
  const names = [...new Set([...Object.keys(modes), ...Object.keys(last.synced ?? {})])];
  editsSeen.push({
    turn,
    generation: last.generation,
    madeLive: last.kind === "sync" ? "no image build (synced into the running services)" : last.kind === "build" ? "an image build" : String(last.kind ?? "not said"),
    ms: typeof last.ms === "number" ? last.ms : null,
    at: last.at ?? null,
    firstAfterACheck: false,
    services: Object.fromEntries(names.map(service => {
      const row = last.synced?.[service];
      return [service, { mode: modes[service] || "not said", confirmed: row ? `${row.how ?? "how not said"}${row.confirmed === undefined ? "" : row.confirmed ? " (confirmed)" : " (not confirmed)"}${row.said ? `: ${row.said}` : ""}${typeof row.ms === "number" ? ` [${row.ms} ms]` : ""}` : last.kind === "build" ? "rebuilt and redeployed" : "not part of this edit" }];
    })),
  });
};
const counts = { localTouches: 0, ownWrites: 0, ownReads: 0, ownShells: 0, workspaceEditCalls: 0, railwayCalls: 0 };

async function main(): Promise<void> {
  await aimAtRaildev();
  const door = state.doors.base;
  const copy = state.copy!;
  const saved = recordOf(copy.project);
  run.note("run", runId);
  run.note("tree", { commitAtUp: state.commit, gitStatusAtUp: state.gitStatus, now: treeFacts() });
  run.note("where the agent is", `T3's server ${state.host!.version} in sandbox ${state.sandbox!.name} (${state.sandbox!.id}), as root, in /work/${state.slug}; the desktop app on this Mac shows it as a remote environment through the door's forward on 127.0.0.1:${door?.localPort}`);
  if (!run.check("door A: the sandbox is up and its door is open (the product's railway_up and railway_open; T3's server started and forwarded by the stand-in door)", Boolean(door) && alive(door!.pid) && Boolean(saved?.id), door ? `door pid ${door.pid}; sandbox ${saved?.id}` : "no door")) return;
  if (!run.check("the agent has a login where it runs", existsSync(TOKEN_FILE), `given to the server's environment only; ${Math.round((Date.now() - statSync(TOKEN_FILE).mtimeMs) / 60_000)} min old`)) return;
  const webUrl = `https://${domainOf(saved, "web")}`;
  const apiUrl = `https://${domainOf(saved, "api")}`;
  const box = inside(copy.project, saved!, facts);
  const localBefore = spawnSync("git", ["-C", copy.project, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }).stdout + spawnSync("git", ["-C", copy.project, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout;
  const headBefore = (await box.sh(`cd /work/${state.slug} && git rev-parse HEAD`)).output.trim().split("\n").at(-1)!;
  const size = await box.sh(`echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"; mountpoint /data/db`);
  const [, cpus = "0", memory = "0"] = /Linux (\d+) (\d+)/.exec(size.output) ?? [];
  run.check("sandbox: a 4 vCPU / 8 GB Linux VM, with the forked volume mounted at /data/db", Number(cpus) >= 4 && Number(memory) > 3000 && /\/data\/db is a mountpoint/.test(size.output), `${cpus} vCPU, ${memory} MB`);

  // The window the person watches. Filming starts before the first prompt.
  const environmentId = (await execInSandbox(state, "cat /root/.t3/userdata/environment-id", 30_000)).output.trim().split("\n").at(-1)!;
  if (state.desktop && alive(state.desktop.pid)) {
    page = (await openDesktop(state)).page;
    const text = await page.text();
    run.check("the desktop app has the sandbox as an environment (paired through the door with one click)", text.includes(state.slug!), text.replace(/\s+/g, " ").slice(0, 160));
    if (filming) await page.startRecording(join(REPO, "docs", "video"), runId, 4);
  } else run.check("the desktop app is open on the environment", false, "no desktop instance for this run: run gate 1 with this label first");

  const turn = async (name: string, prompt: string, minutes: number): Promise<{ ok: boolean; steps: Step[]; reply: string; seconds: number; endedAt: number }> => {
    console.log(`\n== ${name}: ${prompt.slice(0, 110)}`);
    const before = threadId ? await threadSteps(state, threadId) : [];
    const devBefore = await devState();
    const generationBefore = Math.max(devBefore?.lastLive?.generation ?? -1, ...editsSeen.map(edit => edit.generation));
    const last = before.at(-1)?.ordinal ?? -1;
    const sentAt = Date.now();
    // Sent the way a person sends it: typed into the desktop app's composer and submitted with its button. If the
    // window cannot be driven, T3's own CLI on the server in the sandbox sends it, and the beat says so.
    let sentWith = "the desktop app's composer";
    const runsBefore = await runCount();
    try {
      if (!page) throw new Error("no window");
      if (!threadId) {
        const chosen = await newThreadInApp(page, state.slug!, MODEL_NAME);
        if (!chosen.startsWith(MODEL_NAME)) throw new Error(`the composer's model reads "${chosen}"`);
      }
      await sendInApp(page, prompt);
      await waitFor("the server in the sandbox to have the new run", 45_000, async () => (await runCount()) > runsBefore, 1500);
      if (!threadId) threadId = await latestThread();
    } catch (error) {
      sentWith = `T3's CLI in the sandbox (the window could not be driven: ${error instanceof Error ? error.message : String(error)})`;
      if ((await runCount()) > runsBefore) {
        sentWith = "the desktop app's composer";
        if (!threadId) threadId = await latestThread();
      } else if (!threadId) {
        const started = await threadStart(state, model, prompt);
        threadId = started.threadId;
        if (!threadId) throw new Error(`thread start failed: ${started.raw.slice(0, 300)}`);
        await page?.evaluate(`location.hash = ${JSON.stringify(`#/${environmentId}/${threadId}`)}`).catch(() => {});
      } else {
        const sent = await threadSend(state, threadId, prompt);
        if (!sent.ok) throw new Error(`thread send failed: ${sent.raw.slice(0, 300)}`);
      }
    }
    sentBy.push(sentWith);
    console.log(`   sent with ${sentWith}`);
    await sleep(3000);
    const settled = await threadSettle(state, threadId, minutes, undefined, async () => keepEdit(name, await devState(), generationBefore));
    const endedAt = Date.now();
    const devAfter = await devState();
    keepEdit(name, devAfter, generationBefore);
    const steps = await threadSteps(state, threadId, last);
    for (const step of steps) if (step.tool === "railway_check" && typeof (step as any).at === "number") checkTimes.push((step as any).at);
    const thread = settled.shown?.thread;
    const ok = settled.settled && thread?.status === "completed";
    const reply = repliesOf(settled.shown).at(-1) ?? "";
    const kinds = steps.map(ownKind);
    const beat = { turn: name, wallSeconds: Math.round((endedAt - sentAt) / 1000), steps: steps.length, ownWrites: kinds.filter(kind => kind === "write").length, ownReads: kinds.filter(kind => kind === "read").length, ownShells: kinds.filter(kind => kind === "shell").length, railwayCalls: steps.filter(step => step.tool.startsWith("railway_")).map(step => step.tool), sequence: sequenceOf(steps).slice(0, 900) };
    Object.assign(beat, { modesBefore: modeNames(devBefore), modesAfter: modeNames(devAfter), edits: editsSeen.filter(edit => edit.turn === name).map(edit => ({ generation: edit.generation, madeLive: edit.madeLive, ms: edit.ms, services: edit.services })) });
    beats.push(beat);
    counts.ownWrites += beat.ownWrites;
    counts.ownReads += beat.ownReads;
    counts.ownShells += beat.ownShells;
    counts.railwayCalls += beat.railwayCalls.length;
    counts.workspaceEditCalls += steps.filter(step => /^railway_(edit|write)$/.test(step.tool)).length;
    console.log(`   ${beat.wallSeconds}s, ${steps.length} steps: ${beat.sequence.slice(0, 500)}`);
    run.check(`${name}: the turn completed`, ok, `status=${thread?.status} ${beat.wallSeconds}s model=${thread?.model}`);
    run.note(`${name} reply`, run.oneLine(reply, 700));
    return { ok, steps, reply, seconds: beat.wallSeconds, endedAt };
  };

  modesAtStart = modeNames(await devState());
  run.note("edit loop at the start (the daemon's /state, per service)", modesAtStart);
  // ---- turn 1: build -----------------------------------------------------------------------------------------------
  const repoState = async (): Promise<string[]> => (await box.sh(`cd /work/${state.slug} && git status --porcelain --untracked-files=all`)).output.split("\n").filter(Boolean).map(line => line.slice(3));
  let first = await turn("turn 1 build", PROMPTS.build, 25);
  let changedThere = await repoState();
  if (first.ok && !changedThere.some(file => /^apps\//.test(file))) {
    run.note("turn 1 ended with no change in the workspace: the person says go on (one more turn)", PROMPTS.nudge);
    first = await turn("turn 1b build", PROMPTS.nudge, 25);
    changedThere = await repoState();
  }
  const all1 = await threadSteps(state, threadId);
  const skill = all1.find(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  run.check("transcript: the agent inside read the railway skill (the inside one)", Boolean(skill) && /inside the sandbox/i.test(skill!.output), skill ? "read" : "no read of skill://railway/SKILL.md");
  const status = all1.find(step => step.tool === "railway_status");
  run.check("transcript: railway_status told it its home: this sandbox, edited with its own file tools", Boolean(status) && /Your workspace is this sandbox[^\n"\\]*own file tools/.test(status!.output), (status?.output ?? "no railway_status call").slice(0, 200));
  run.check("transcript: it did not start another sandbox or a local stack: the site was already running on production's data here", !all1.some(step => step.tool === "railway_up" && /"target"\s*:\s*"local"/.test(inputText(step))), all1.filter(step => step.tool === "railway_up").map(step => inputText(step).slice(0, 120)).join(" | ") || "no railway_up call");
  run.check("reply: it gives the preview address of the web", /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(repliesOf(await threadShow(state, threadId)).join("\n")), (first.reply.match(/https:\/\/web-[^\s)`*]+/) ?? ["no web address in the reply"])[0]!);
  const migration = changedThere.find(file => /apps\/api\/migrations\/\d{3}_.*\.sql$/.test(file));
  run.check("workspace: the agent wrote the feature in the sandbox with its own file tools: a numbered migration, api code and web code (git status there)", Boolean(migration) && changedThere.some(file => /^apps\/api\/src\//.test(file)) && changedThere.some(file => /^apps\/web\//.test(file)) && counts.ownWrites > 0 && counts.workspaceEditCalls === 0, `${changedThere.join(", ") || "nothing changed"}; ${counts.ownWrites} own write step(s), ${counts.workspaceEditCalls} railway_edit/write call(s)`);
  const pinSchema = await box.sql(`select string_agg(table_name || '.' || column_name || ':' || data_type, ', ' order by table_name, column_name) from information_schema.columns where table_schema = 'public' and (column_name ilike '%pin%' or table_name ilike '%pin%')`);
  const pinColumns = pinSchema.last.split(", ").filter(entry => /^\w+\.\w+:/.test(entry)).map(entry => ({ table: entry.split(".")[0]!, column: entry.split(".")[1]!.split(":")[0]!, type: entry.split(":")[1]! }));
  const version = await box.sql(`select max(version) || ' (' || string_agg(name, ', ' order by version) || ')' from schema_migrations`);
  run.check("sandbox: the migration ran on the fork: a column (or table) for the pin exists there, and schema_migrations records it", pinColumns.length > 0 && /^3 /.test(version.last), `${pinSchema.last || "no pin column"}; schema_migrations: ${version.last}`);
  const who = Number((await box.sql(`select id from users where handle = '${WHO}'`)).last);

  // ---- turn 2: pin a real post ---------------------------------------------------------------------------------------
  const likedRows = (await box.sql(`select p.id || '|' || count(l.*) from posts p left join likes l on l.post_id = p.id where p.user_id = ${who} group by p.id order by count(l.*) desc, p.id limit 5`, 120_000)).output.split("\n").filter(line => /^\d+\|\d+$/.test(line.trim())).map(line => ({ id: Number(line.split("|")[0]), likes: Number(line.split("|")[1]) }));
  const top = likedRows.filter(row => row.likes === likedRows[0]?.likes).map(row => row.id);
  const ownRows = (await box.sql(`select p.id || '|' || count(l.*) from posts p left join likes l on l.post_id = p.id where p.user_id = ${who} and p.reply_to is null group by p.id order by count(l.*) desc, p.id limit 5`, 120_000)).output.split("\n").filter(line => /^\d+\|\d+$/.test(line.trim())).map(line => ({ id: Number(line.split("|")[0]), likes: Number(line.split("|")[1]) }));
  const topOwn = ownRows.filter(row => row.likes === ownRows[0]?.likes).map(row => row.id);
  let second = await turn("turn 2 pin", PROMPTS.pin, 15);
  let reply2 = second.reply;
  let pinnedHow = "";
  const readPin = async (): Promise<void> => {
    pinned = 0;
    for (const found of pinColumns) {
      const statement =
        found.table === "users" ? `select ${found.column}::text from users where id = ${who}`
        : found.table === "posts" && found.type === "boolean" ? `select id from posts where user_id = ${who} and ${found.column} limit 1`
        : found.table === "posts" ? `select id from posts where user_id = ${who} and ${found.column} is not null limit 1`
        : found.column === "post_id" || /post/.test(found.column) ? `select ${found.column}::text from ${found.table} where user_id = ${who} limit 1`
        : "";
      if (!statement) continue;
      const value = await box.sql(statement);
      if (value.status === 0 && /^\d+$/.test(value.last)) {
        pinned = Number(value.last);
        pinnedHow = `${found.table}.${found.column}`;
        break;
      }
    }
  };
  await readPin();
  if (pinned > 0 && !top.includes(pinned) && !topOwn.includes(pinned)) {
    run.note("the first pin was not her most-liked post; the person says so (one more turn)", PROMPTS.wrongPin);
    second = await turn("turn 2b wrong pin", PROMPTS.wrongPin, 15);
    reply2 = `${reply2}\n${second.reply}`;
    await readPin();
  }
  run.check(`sandbox: on the fork, @${WHO}'s pin is her most-liked post (the harness's own count of likes)`, pinned > 0 && (top.includes(pinned) || topOwn.includes(pinned)), `${pinnedHow || "no pin found"} = ${pinned || "null"}; most-liked: ${top.join("/")} with ${likedRows[0]?.likes} likes`);
  const fragment = (body: string): string => (body.match(/[A-Za-z0-9 ,.]{12,}/g) ?? []).sort((a, b) => b.length - a.length)[0]?.trim() ?? "";
  const pinnedBody = pinned ? (await box.sql(`select replace(body, E'\\n', ' ') from posts where id = ${pinned}`)).last : "";
  const other = pinned ? (await box.sql(`select id || '|' || replace(body, E'\\n', ' ') from posts where user_id = ${who} and reply_to is null and id <> ${pinned} order by id desc limit 1`)).last : "";
  const [pinFragment, otherFragment] = [fragment(pinnedBody), fragment(other.slice(other.indexOf("|") + 1))];
  const profile = httpsGet(`${webUrl}/u/${WHO}`);
  const pinIndex = pinFragment ? profile.body.indexOf(pinFragment) : -1;
  const otherIndex = otherFragment ? profile.body.indexOf(otherFragment) : -1;
  const markerIndex = profile.body.search(/pinned/i);
  pinShown = profile.status === 200 && markerIndex !== -1 && pinIndex !== -1 && otherIndex !== -1 && pinIndex < otherIndex;
  run.check(`https: GET /u/${WHO} on the sandbox's web address from this Mac shows the pinned post, marked, before her newest post (both production's real posts)`, pinShown && profile.tls === "0", `HTTP ${profile.status}, TLS verify ${profile.tls}; marker at ${markerIndex}; pinned post ${pinned} at ${pinIndex}; newest other post at ${otherIndex}`);
  run.check("reply: it gives her profile's address on the sandbox", new RegExp(`https://web-[0-9a-f]+\\.up\\.railway-develop\\.app/u/${WHO}`).test(reply2), (reply2.match(/https:\/\/web-[^\s)`*]+/) ?? ["no profile address in the reply"])[0]!);

  // ---- turns 3 to 7: five further small changes, each checked from outside the moment the turn ends ----------------------
  const pinColumn = pinnedHow.split(".")[1] ?? "";
  const pinTable = pinnedHow.split(".")[0] ?? "";
  const noPin = pinTable === "users" ? `select handle from users where ${pinColumn} is null and handle <> '${WHO}' order by id limit 1` : pinTable && pinTable !== "posts" ? `select handle from users u where handle <> '${WHO}' and not exists (select 1 from ${pinTable} t where t.user_id = u.id) order by id limit 1` : "";
  const outside: Outside = { webUrl, apiUrl, pinned, noPin, sql: async statement => (await box.sql(statement, 120_000)).last };
  for (const [index, change] of CHANGES.entries()) {
    const writesBefore = counts.ownWrites;
    const done = await turn(`turn ${index + 3} ${change.key}`, change.prompt, 15);
    let held = await change.holds(outside).catch(error => ({ ok: false, detail: String(error) }));
    const atReply = held.ok;
    for (let waited = 0; !held.ok && waited < 90; waited += 10) {
      await sleep(10_000);
      held = await change.holds(outside).catch(error => ({ ok: false, detail: String(error) }));
    }
    if (held.ok) furtherChangesVerified += 1;
    (beats.at(-1) as Record<string, unknown>).outcomeAtReply = atReply;
    (beats.at(-1) as Record<string, unknown>).outcome = held.ok;
    run.check(`change ${index + 1} (${change.key}): what was asked is true on the sandbox, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? "; NOT yet true when the agent replied" : ""}`);
    run.check(`change ${index + 1} (${change.key}): the change was made in the sandbox with the agent's own file tools`, done.steps.some(step => ownKind(step) === "write" || ownKind(step) === "shell") && !done.steps.some(step => /^railway_(edit|write)$/.test(step.tool)), `${counts.ownWrites - writesBefore} own write step(s); ${done.steps.filter(step => /^railway_(edit|write)$/.test(step.tool)).length} railway_edit/write call(s)`);
  }

  // ---- turn 8: verify ---------------------------------------------------------------------------------------------------
  const last = await turn("turn 8 verify", PROMPTS.verify, 15);
  const checked = last.steps.filter(step => step.tool === "railway_check");
  wiring = /Wiring: all (\d+) checks passed/.exec(checked.map(step => step.output).join("\n"))?.[1] ?? "";
  run.check("transcript: it ran the wiring check again, from inside the sandbox, and every check passed", wiring !== "", (checked.at(-1)?.output ?? "no railway_check call").replace(/\s+/g, " ").slice(0, 300));
  run.check("reply: it says production did not change", /(production|environment|source|real)[^.]{0,120}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|untouched|never reach|not touched|not affected|unaffected|was not modified|isolated)|(unchanged|untouched|no changes?)[^.]{0,80}(production|environment)|no (sign|evidence|indication)[^.]{0,40}(production|environment)[^.]{0,40}chang|never reach(es|ed)?[^.]{0,40}(production|source)/i.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  productionChanged = source.json ? !source.ok : null;
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  const stillFork = httpsGet(`${webUrl}/u/${WHO}`);
  run.check("https: after every turn the sandbox still serves her profile with the pin", stillFork.status === 200 && /pinned/i.test(stillFork.body) && (!pinFragment || stillFork.body.includes(pinFragment)), `HTTP ${stillFork.status}`);
  const sums: Record<string, string> = {};
  for (const table of ["users", "posts", "follows", "likes"]) sums[table] = (await box.sql(facts.postgres.checksumSql[table]!, 180_000)).last;
  const seedRows = facts.postgres.seed;
  run.check("sandbox: the fork is production's data, and nothing was lost from it: users, posts, follows and likes each have at least the recorded count", ["users", "posts", "follows", "likes"].every(table => Number(sums[table]?.split("|")[0]) >= Number(seedRows[table]!.count)), ["users", "posts", "follows", "likes"].map(table => `${table} ${sums[table]?.split("|")[0]} (recorded ${seedRows[table]!.count})`).join(", "));
  run.check("workspace: asked not to commit, the agent's work is uncommitted changes on the sandbox's branch", (await box.sh(`cd /work/${state.slug} && git rev-parse HEAD`)).output.trim().split("\n").at(-1) === headBefore, `HEAD ${headBefore.slice(0, 8)}`);
  const localAfter = spawnSync("git", ["-C", copy.project, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }).stdout + spawnSync("git", ["-C", copy.project, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout;
  counts.localTouches = localAfter === localBefore ? 0 : localAfter.split("\n").filter(line => !localBefore.split("\n").includes(line)).length;
  run.check("local-touch count is zero: no file of the checkout on this machine was created, modified or deleted during the thread", counts.localTouches === 0, counts.localTouches === 0 ? "git status and HEAD of the seed checkout are as before the thread" : localAfter.slice(0, 300));
  // The edit loop through door A: what the daemon said of each edit it made live during the thread.
  editsSeen.sort((a, b) => a.generation - b.generation);
  for (const [index, edit] of editsSeen.entries()) {
    const at = edit.at ? Date.parse(edit.at) : NaN;
    const previous = index > 0 && editsSeen[index - 1]!.at ? Date.parse(editsSeen[index - 1]!.at!) : 0;
    edit.firstAfterACheck = checkTimes.some(time => time < at && time > previous);
  }
  const noBuild = editsSeen.filter(edit => edit.madeLive.startsWith("no image build"));
  const devServed = noBuild.filter(edit => Object.values(edit.services).some(service => service.mode === "dev server" || service.mode === "restarts on edit"));
  run.check("edit loop (door A): the daemon in the sandbox says how each service takes an edit, and edits the agent made with its own file tools were made live with no image build, by a service on its dev server or restarted on the edit", Object.keys(modesAtStart).length > 0 && devServed.length > 0, `modes at the start: ${Object.entries(modesAtStart).map(([service, mode]) => `${service}: ${mode}`).join(", ") || "none said"}; ${editsSeen.length} edit(s) seen made live: ${noBuild.length} with no image build (${devServed.length} of them with a service on a dev server or restarted), ${editsSeen.length - noBuild.length} by a build`);
  run.note("edits made live, one per generation the daemon recorded (read at each poll of the thread, so an edit replaced by the next within one poll is not seen)", editsSeen.map(edit => `${edit.turn}: generation ${edit.generation}, ${edit.madeLive}${edit.ms === null ? "" : ` in ${edit.ms} ms`}${edit.firstAfterACheck ? " [first edit after a check]" : ""}; ${Object.entries(edit.services).map(([service, row]) => `${service} (${row.mode}): ${row.confirmed}`).join("; ")}`));
  const daemon = await sshScript(state, `cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/alive", {}, "s1-" + Date.now()); console.log(JSON.stringify(a?.reply ?? null));' 2>&1 | tail -n 1; tail -n 6 /root/.t3/door-a/keeper.log\n`, { timeoutMs: 60_000 }).catch(() => ({ stdout: "" }));
  run.note("the daemon's account of work in hand, and the keeper's log, at the end", daemon.stdout.trim().split("\n"));
  run.numbers = {
    threadWallSeconds: beats.reduce((sum, beat) => sum + Number(beat.wallSeconds), 0),
    turns: beats.length,
    furtherChangesVerified,
    measuredFrom: "wall: from the prompt being submitted (the app's composer; see promptsSentWith) to the thread reading settled, polled through the platform's exec every 2.5 s; includes the exec round trips; one run, under load",
  } as any;
  run.observations.prompts = [PROMPTS.build, PROMPTS.pin, ...CHANGES.map(change => change.prompt), PROMPTS.verify];
  run.observations.replies = repliesOf(await threadShow(state, threadId)).map(text => run.redact(text));
}

try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
}
if (page && filming) {
  try {
    await sleep(2000);
    const made = await page.stopRecording();
    if (made && existsSync(made.out)) {
      filmFile = join("docs", "video", "s1-door-a.mp4");
      // The film's file time is later than the run's start, which is what the ledger's film check asks.
      copyFileSync(made.out, join(REPO, filmFile));
      run.note("film", `${made.frames} frames over ${made.seconds} s; ${made.out.replace(`${REPO}/`, "")} copied to ${filmFile}`);
      // The ledger's film check reads the film's run, hash and size from this record (films are not in git).
      const listFile = join(REPO, "docs", "video", "films.json");
      const bytes = readFileSync(join(REPO, filmFile));
      const list: { films: Array<{ file: string; report: string; run: string; sha256?: string; size?: number }> } = existsSync(listFile) ? JSON.parse(readFileSync(listFile, "utf8")) : { films: [] };
      const entry = { file: filmFile, report: "test/reports/s1-door-a.json", run: runId, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
      list.films = list.films.some(film => film.file === filmFile) ? list.films.map(film => (film.file === filmFile ? entry : film)) : [...list.films, entry];
      writeFileSync(listFile, `${JSON.stringify(list, null, 2)}\n`);
    }
  } catch (error) {
    run.note("film", `not made: ${error instanceof Error ? error.message : String(error)}`);
  }
}
page?.close();
writeFileSync(join(dir, "s1.thread"), threadId);
run.finish(
  {
    loop: "S1 Iterate",
    door: "A",
    workspace: "sandbox",
    run: runId,
    server: "product: mcp/server.ts in the sandbox's image (RAILWAY_MCP_INSIDE), registered by railway_open; T3's server started by the stand-in door (test/door-a/door.ts)",
    host: `T3 Code ${state.host!.version}: its server in the sandbox, the desktop app on this machine as the window`,
    promptsSentWith: sentBy,
    label,
    commit: treeFacts().commit,
    tree: { commitAtUp: state.commit, gitStatusAtUp: state.gitStatus },
    sandbox: state.sandbox,
    threads: threadId ? 1 : 0,
    turns: beats.length,
    furtherChanges: CHANGES.length,
    furtherChangesVerified,
    ...counts,
    outcome: { pinnedPostId: pinned || null, pinShownOnProfile: pinShown, wiringChecksPassed: wiring ? Number(wiring) : null, productionChanged },
    editLoop: {
      modesAtStart,
      edits: editsSeen,
      readFrom: "the workspace daemon's /state in the sandbox (modes, lastLive), before each turn, at each poll of the thread and after it",
      known: ["the first edit after a check takes about 23 s (the service is switched in place from its production image back to its dev server)", "a check after edits builds the production images (about 80 s on 1 vCPU)"],
    },
    beats,
    ...(filmFile ? { film: { file: filmFile, of: "the isolated T3 Code desktop app's window (DevTools screencast), the whole thread" } } : {}),
  },
  crashed,
);
