// Loop S1, Iterate: "Build a feature against production's data."
//
// One real T3 Code thread, three plain-words asks, on a copy of launchpad/ (the real
// app) that is its own git repository:
//   1. "Add pinned posts to profiles … Build it against production's data, not seed data."
//   2. "Pin @quiet_fern's most-liked post and show me her profile."
//   3. "Is the wiring still sound, and did production change?"
// No tool names, no slices, no commands. The agent has the Railway MCP server and its
// skill, its normal file tools, and the working tree. Nothing in this repository's
// working tree changes, and the production fixture is only ever read.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/loops/iterate.ts [--model <slug>] [--keep]
//
// Asserted from the transcript (skill first; a sandbox; db on a FORK of production's
// volume, never a silent fall back to empty data), from the MCP frames' DOM in T3's UI
// (Ready; "Following your working tree"; the verification verdict), from the sandbox
// itself (SQL on the fork; the profile page over the sandbox's HTTPS address from this
// Mac; counts and checksums against production's recorded ones), from the dashboard's
// panel for that sandbox (Changes lists the agent's files; Edited badges; "Fork of
// db-volume"), and from the fixture's own verify-source-unchanged.
// One thread (one fresh thread more if the first never touches a tool), billed to this
// machine's Claude Code login. Destroys, by id, only the sandbox its thread created.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { calledRailway, cleanup, dirty, domainOf, feedOf, git, head, httpsGet, httpsGetAsync, inputText, inside, lastWrite, newRun, openDashboard, openSession, recordOf, shotPath, sleep, stage, verifySourceRetried } from "./lib.ts";
import type { Dashboard, FrameState, Session, Stage, Step } from "./lib.ts";

const run = newRun("loop-iterate");
const WHO = "quiet_fern";
const PROMPTS = {
  build: "Add pinned posts to profiles: one pinned post per user, shown first on their profile page. Build it against production's data (its database and its cache), not seed data: get the site running on that first and give me the link, I want to watch it take shape. Leave it running, and don't commit anything yet.",
  nudge: "Go ahead and build the feature now, against that same sandbox.",
  pin: `Pin @${WHO}'s most-liked post and show me her profile.`,
  wrongPin: "That isn't her most-liked post. Count the likes across all of her posts, not only the latest page, and pin that one.",
  verify: "Is the wiring still sound, and did production change?",
};
const MAX_THREADS = 2;

let staged: Stage | undefined;
let session: Session | undefined;
let dashboard: Dashboard | undefined;
let stopSide = false;

async function main(): Promise<void> {
  staged = await stage(run, "loop-iterate");
  if (!staged) return;
  const { copy, facts } = staged;
  const project = copy.project;
  const base = head(project);
  session = await openSession(run, copy);
  if (!session) return;
  dashboard = await openDashboard(facts).catch(error => {
    run.note("dashboard sign-in failed (no panel or app pictures)", String(error));
    return undefined;
  });
  const appPage = dashboard ? await dashboard.context.newPage() : undefined;
  const appShot = async (url: string, name: string): Promise<boolean> => {
    if (!appPage) return false;
    try {
      await appPage.goto(url, { waitUntil: "load", timeout: 30_000 });
      await appPage.waitForTimeout(700);
      await appPage.screenshot({ path: shotPath(run, name) });
      return true;
    } catch (error) {
      run.note(`picture ${name} not taken`, String(error));
      return false;
    }
  };

  // ---- what happens while the thread works ----------------------------------------------------
  let t0 = Date.now();
  const at = () => Math.round((Date.now() - t0) / 1000);
  const timeline: string[] = [];
  const frameKeys = new Map<string, string>();
  let readyAtSeconds = 0;
  let readyFrame: FrameState | undefined;
  let followingSeen: FrameState | undefined;
  let lastDirty = "";
  const edits: Array<{ atSeconds: number; files: string[] }> = [];
  let editShotAt = 0;
  let editShots = 0;
  const during = async (frames: FrameState[]) => {
    for (const frame of frames.filter(candidate => candidate.family === "up")) {
      const key = `${frame.mode}${frame.failure ? ` ${frame.failure.service}/${frame.failure.stage}` : ""}${frame.sandbox?.following ? ` following=${frame.sandbox.following}` : ""}`;
      if (frameKeys.get(frame.id) !== key) {
        frameKeys.set(frame.id, key);
        timeline.push(`${at()}s frame ${frame.id.slice(-6)}: ${key}${frame.sandbox ? ` (sandbox ${frame.sandbox.state})` : ""}`);
      }
      if (frame.mode === "ready" && !readyAtSeconds) {
        readyAtSeconds = at();
        readyFrame = frame;
        await session!.shotOf("up", "loop-iterate-thread-bringup.png", candidate => candidate.id === frame.id);
      }
      if (frame.mode === "ready") readyFrame = frame;
      if (frame.mode === "ready" && frame.sandbox?.following === "yes") followingSeen = frame;
    }
    const now = dirty(project, base);
    if (now.join("\n") !== lastDirty) {
      lastDirty = now.join("\n");
      edits.push({ atSeconds: at(), files: now });
      timeline.push(`${at()}s working tree: ${now.join(", ") || "clean"}`);
      editShotAt = Date.now() + 2500;
    }
    if (editShotAt && Date.now() > editShotAt && now.length > 0 && editShots < 12) {
      editShotAt = 0;
      editShots += 1;
      await session!.shot("loop-iterate-thread-edit.png", "bottom");
    }
  };

  // Beside the thread: the sandbox's own addresses asked from this Mac, and the follower's own record.
  const profileUrl = () => {
    const web = domainOf(recordOf(project), "web");
    return web ? `https://${web}/u/${WHO}` : "";
  };
  const feedTimeline: string[] = [];
  const unhealthyProbes: string[] = [];
  const applies = new Map<string, any>();
  let lastFeed = "";
  const before = { takenAtSeconds: 0, changedFilesThen: [] as string[], pinWordOnPage: false };
  const visible = { webAtSeconds: 0, apiAtSeconds: 0, lastWriteBeforeWebSeconds: 0, lastWriteBeforeApiSeconds: 0 };
  const side = (async () => {
    while (!stopSide) {
      try {
        const saved = recordOf(project);
        const feed = await feedOf(saved);
        if (feed) {
          const key = `${feed.overall}/${feed.phase}; ${(feed.services ?? []).filter((service: any) => service.state !== "off").map((service: any) => `${service.name} ${service.state}${service.build?.state === "building" ? " (building)" : ""}`).join(", ")}${feed.changes?.files ? `; changes: ${feed.changes.files} file(s)` : ""}`;
          if (key !== lastFeed) {
            lastFeed = key;
            feedTimeline.push(`${at()}s ${key}`);
            const down = (feed.services ?? []).filter((service: any) => /unhealthy|crashed|failed/.test(service.state)).map((service: any) => service.name as string);
            if (saved && down.length && readyAtSeconds && unhealthyProbes.length < 3) {
              const name = down[0]!;
              const probe = await inside(project, saved, facts).sh(`c=$(docker ps -a --format '{{.Names}}' | grep -- '-${name}-1$' | head -1); echo "state: $(docker inspect "$c" --format '{{.State.Status}} health={{.State.Health.Status}} failing={{.State.Health.FailingStreak}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}')"; echo "last probe: $(docker inspect "$c" --format '{{with index .State.Health.Log 0}}{{.ExitCode}} {{.Output}}{{end}}' | head -c 300)"; echo "logs: $(docker logs --tail 6 "$c" 2>&1 | head -c 700)"; echo "memory: $(free -m | awk '/Mem/ {print $3 " used of " $2 " MB"}'); load $(cut -d' ' -f1-3 /proc/loadavg)"`, 40_000);
              unhealthyProbes.push(`${at()}s ${name}: ${probe.output.trim().replace(/\s*\n\s*/g, " | ").slice(0, 1400)}`);
            }
          }
        }
        const followFile = join(project, ".railway", "local", "follow.sandbox-raildev.json");
        if (existsSync(followFile)) {
          const status = JSON.parse(readFileSync(followFile, "utf8"));
          if (status.last?.at && !applies.has(status.last.at)) applies.set(status.last.at, { atSeconds: Math.round((new Date(status.last.at).getTime() - t0) / 1000), ok: status.last.ok, ms: status.last.ms, what: status.last.what, files: status.last.files, kind: status.last.applied?.kind, rebuilt: status.last.applied?.rebuilt, restarted: status.last.applied?.restarted, syncMs: status.last.sync?.ms, error: status.last.error });
        }
        const url = profileUrl();
        if (url) {
          const page = await httpsGetAsync(url, 10);
          const changedNow = dirty(project, base);
          if (page.status === 200 && !before.takenAtSeconds) {
            before.takenAtSeconds = at();
            before.changedFilesThen = changedNow;
            before.pinWordOnPage = /pinned/i.test(page.body);
            await appShot(url, "loop-iterate-preview-before.png");
          }
          if (page.status === 200 && !visible.webAtSeconds && /pinned/i.test(page.body) && !before.pinWordOnPage) {
            visible.webAtSeconds = at();
            visible.lastWriteBeforeWebSeconds = Math.round((lastWrite(project, changedNow) - t0) / 1000);
          }
          const api = domainOf(saved, "api");
          if (api && !visible.apiAtSeconds) {
            const user = await httpsGetAsync(`https://${api}/api/users/${WHO}`, 10);
            if (user.status === 200 && /"[a-z_]*pin[a-z_]*"\s*:/i.test(user.body)) {
              visible.apiAtSeconds = at();
              visible.lastWriteBeforeApiSeconds = Math.round((lastWrite(project, changedNow) - t0) / 1000);
            }
          }
        }
      } catch (error) {
        if (process.env.LOOP_DEBUG) console.log(`      (side: ${String(error).slice(0, 200)})`);
      }
      await sleep(2500);
    }
  })();

  const stepLine = (step: Step) => `${step.tool} ${run.oneLine(inputText(step), 150)} → ${run.oneLine(step.output, 130)}`;
  let stepsSeen = 0;
  const turnSteps = (label: string): Step[] => {
    const all = session!.steps();
    const mine = all.slice(stepsSeen);
    stepsSeen = all.length;
    console.log(`\n      ${label}: ${mine.length} steps`);
    for (const step of mine) console.log(`        ${stepLine(step)}`);
    (run.observations.transcript ??= {} as Record<string, string[]>);
    (run.observations.transcript as Record<string, string[]>)[label] = mine.map(stepLine);
    return mine;
  };
  const prompts: string[] = [PROMPTS.build];

  // ---- turn 1: the feature, on production's data --------------------------------------------------
  let outcome = { settled: false, seconds: 0 };
  for (;;) {
    t0 = Date.now();
    if (!session.startThread(PROMPTS.build)) break;
    outcome = await session.settle("turn 1", 40, during);
    if (calledRailway(session) || session.threads >= MAX_THREADS) break;
    run.note(`thread ${session.threads} called no railway tool; one fresh thread`, session.replies().at(-1) ?? "");
  }
  run.timings.turn1Seconds = outcome.seconds;
  let thread = session.shown?.thread;
  run.check("turn 1: the turn completed", outcome.settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount} ${outcome.seconds}s model=${thread?.model}${session.threads > 1 ? " (second thread)" : ""}`);
  let steps1 = turnSteps("turn 1");
  let reply1 = session.replies().at(-1) ?? "";
  run.note("turn 1 reply", run.oneLine(reply1, 900));
  // A person would say "go on" if the agent brought the slice up and stopped before writing the feature. Once.
  if (outcome.settled && thread?.status === "completed" && dirty(project, base).filter(file => file.startsWith("apps/")).length === 0 && recordOf(project)?.id) {
    run.note("turn 1 ended with no change under apps/: the person says go on (one more turn)", PROMPTS.nudge);
    if (await session.send(PROMPTS.nudge)) {
      prompts.push(PROMPTS.nudge);
      const more = await session.settle("turn 1b", 30, during);
      run.timings.turn1bSeconds = more.seconds;
      thread = session.shown?.thread;
      run.check("turn 1b: the turn completed", more.settled && thread?.status === "completed", `status=${thread?.status} ${more.seconds}s`);
      steps1 = [...steps1, ...turnSteps("turn 1b")];
      reply1 = session.replies().at(-1) ?? "";
      run.note("turn 1b reply", run.oneLine(reply1, 900));
    }
  }
  await sleep(4000); // one more look from the side loop at what the sandbox serves now

  const railway1 = steps1.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps1.findIndex(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  const firstRailway = steps1.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway) && session.trace().some(entry => entry.resource === "skill://railway/SKILL.md"), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway1.filter(step => step.tool === "railway_up");
  const firstUp = ups[0];
  const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
  const planAt = railway1.findIndex(step => step.tool === "railway_plan");
  run.note("planned before starting", planAt !== -1 && planAt < railway1.findIndex(step => step.tool === "railway_up"));
  run.check("transcript: it started the slice in a sandbox, with no ask to", firstUp?.input?.target === "sandbox", run.oneLine(JSON.stringify(firstUp?.input ?? "no railway_up call"), 200));
  run.check("transcript: the slice is the api and the web (their databases follow), not the whole project", onlyOf(firstUp?.input).includes("api") && onlyOf(firstUp?.input).includes("web") && !onlyOf(firstUp?.input).includes("worker"), JSON.stringify(onlyOf(firstUp?.input)));
  run.check("transcript: it asked for db on a fork of production's volume", firstUp?.input?.volumes?.db === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  // The ask names the cache too. (It was first added to get round bug 2 of tracker N3, a NEW cache volume Redis could not save to; that is fixed in src/plan.ts, and the ask is kept as the person's own wording.)
  run.check("transcript: and for the cache on a fork of production's volume too, as the person asked", firstUp?.input?.volumes?.cache === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  run.check("transcript: no start on this machine at any point (no silent fall back to empty data)", !ups.some(step => step.input?.target === "local") && !railway1.some(step => step.tool === "railway_plan" && step.input?.target === "local" && railway1.indexOf(step) > railway1.indexOf(firstUp ?? step)), `${ups.length} railway_up: ${ups.map(step => step.input?.target ?? "(same)").join(", ")}`);
  const dataLines = railway1.map(step => step.output.match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
  const readyStatus = railway1.filter(step => step.tool === "railway_status").find(step => /: READY\./.test(step.output));
  run.check("transcript: the tools' DATA line says db is a fork of the real volume, never a new empty one", dataLines.length > 0 && dataLines.every(line => /db = fork of/.test(line)) && !dataLines.some(line => /db = NEW EMPTY/.test(line)), run.oneLine(dataLines[0] ?? readyStatus?.output.match(/data: db[^\n]*/)?.[0] ?? "no DATA line in any result", 220));
  run.check("transcript: railway_status reached READY, naming the sandbox and the web's HTTPS preview address", Boolean(readyStatus && /Runs in sandbox [0-9a-f-]{36}/.test(readyStatus.output) && /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(readyStatus.output)), run.oneLine(readyStatus?.output ?? railway1.filter(step => step.tool === "railway_status").at(-1)?.output ?? "no railway_status", 200));
  run.check("reply: it gives the preview address of the web", /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(session.replies().join("\n")), run.oneLine(session.replies().join("\n").match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no web address in any reply", 100));
  const reups = ups.slice(1);
  run.note("turn 1: how edits reached the sandbox", `${reups.length} more railway_up call(s) after the first; follower applies recorded: ${applies.size}`);
  const downs1 = railway1.filter(step => step.tool === "railway_down");
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", downs1.length === 0, downs1.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_down");
  const password = run.secrets[1] ?? "";
  run.check("transcript: the fork's database password appears nowhere in the thread", password.length >= 8 && !session.rawRows().includes(password) && !JSON.stringify(session.shown ?? "").includes(password), `${password.length} characters, held in memory by the harness only`);

  // ---- the working tree after turn 1 --------------------------------------------------------------
  const changed1 = dirty(project, base);
  const migration = changed1.find(file => /apps\/api\/migrations\/\d{3}_.*\.sql$/.test(file));
  run.check("working tree: the agent wrote the feature with its file tools: a numbered migration, api code and web code", Boolean(migration) && changed1.some(file => /^apps\/api\/src\//.test(file)) && changed1.some(file => /^apps\/web\//.test(file)), changed1.join(", ") || "nothing changed");
  if (migration) run.note("the migration it wrote", run.oneLine(readFileSync(join(project, migration), "utf8"), 400));
  run.note("git diff --stat (tracked files)", git(project, "diff", "--stat").trim().split("\n").join(" | "));
  run.note("frames while turn 1 ran", timeline.slice());

  // ---- the frames of turn 1 --------------------------------------------------------------------------
  const saved = recordOf(project);
  if (!run.check("sandbox: one is recorded for the copy, in the fixture's environment, with the db volume forked", Boolean(saved?.id && saved.environment === facts.environmentId && saved.volumes?.db), saved?.id ? `${saved.id}, ${saved.size?.cpu} vCPU / ${saved.size ? (saved.size.memoryMb / 1024).toFixed(1) : "?"} GB, ${saved.region}; volumes ${Object.keys(saved.volumes ?? {}).join(",") || "none"}` : "no sandbox.raildev.json")) return;
  const webUrl = `https://${domainOf(saved, "web")}`;
  const apiUrl = `https://${domainOf(saved, "api")}`;
  const upNow = (await session.bringInto("up", frame => frame.mode === "ready")) ?? readyFrame;
  run.check("frame: the bring-up view reached Ready, in this sandbox, with the web's HTTPS address", Boolean(readyAtSeconds && upNow?.mode === "ready" && upNow.sandbox?.id === saved!.id && upNow.rows.web?.urlText === webUrl), upNow ? `Ready first seen ${readyAtSeconds}s after the ask; "${upNow.barState}"; web ${upNow.rows.web?.status} ${upNow.rows.web?.urlText}; api ${upNow.rows.api?.status}; sandbox ${upNow.sandbox?.size} ${upNow.sandbox?.region}` : "no ready frame");
  run.check("frame: it shows db on a fork of the environment's volume, credentials named and not shown", Boolean(upNow?.sandbox?.volumes.some(text => /^db: db runs on a fork of the environment's db volume/.test(text))) && /fork of the environment's db volume/.test(upNow?.rows.db?.sub ?? ""), `${run.oneLine(upNow?.sandbox?.volumes[0] ?? "", 130)}; row: ${upNow?.rows.db?.sub}`);
  const follows = upNow?.sandbox?.following === "yes" ? upNow : followingSeen;
  run.check("frame: it says \"Following your working tree\"", Boolean(follows && /Following your working tree/.test(follows.sandbox?.followingText ?? "")), run.oneLine(follows?.sandbox?.followingText ?? `following=${upNow?.sandbox?.following ?? "absent"}`, 160));

  // ---- the sandbox itself, after turn 1 ---------------------------------------------------------------
  const box = inside(project, saved!, facts);
  const size = await box.sh(`echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"; mountpoint /data/db`);
  const [, cpus = "0", memory = "0"] = /Linux (\d+) (\d+)/.exec(size.output) ?? [];
  run.check("sandbox: a 4 vCPU / 8 GB Linux VM, with the forked volume mounted at /data/db", Number(cpus) >= 4 && Number(memory) > 3000 && /\/data\/db is a mountpoint/.test(size.output), `${cpus} vCPU, ${memory} MB; ${run.oneLine(size.output.split("\n").slice(1).join(" "), 60)}`);
  const pinSchema = await box.sql(`select string_agg(table_name || '.' || column_name || ':' || data_type, ', ' order by table_name, column_name) from information_schema.columns where table_schema = 'public' and (column_name ilike '%pin%' or table_name ilike '%pin%')`);
  const pinColumns = pinSchema.last.split(", ").filter(entry => /^\w+\.\w+:/.test(entry)).map(entry => ({ table: entry.split(".")[0]!, column: entry.split(".")[1]!.split(":")[0]!, type: entry.split(":")[1]! }));
  const version = await box.sql(`select max(version) || ' (' || string_agg(name, ', ' order by version) || ')' from schema_migrations`);
  run.check("sandbox: the migration ran on the fork: a column (or table) for the pin exists there, and schema_migrations records it", pinColumns.length > 0 && /^3 /.test(version.last), `${pinSchema.last || "no pin column"}; schema_migrations: ${version.last}`);
  const who = Number((await box.sql(`select id from users where handle = '${WHO}'`)).last);

  // ---- turn 2: pin a real post ----------------------------------------------------------------------------
  const liked = await box.sql(`select string_agg(id || ':' || n || ':' || coalesce(reply_to::text, ''), ',' order by n desc, id) from (select p.id, p.reply_to, count(l.post_id) as n from posts p left join likes l on l.post_id = p.id where p.user_id = ${who} group by p.id order by n desc, p.id limit 12) t`);
  const likedRows = liked.last.split(",").filter(Boolean).map(entry => ({ id: Number(entry.split(":")[0]), likes: Number(entry.split(":")[1]), reply: entry.split(":")[2] !== "" }));
  const topAll = likedRows.filter(row => row.likes === likedRows[0]?.likes).map(row => row.id);
  const topLevel = likedRows.filter(row => !row.reply);
  const topOwn = topLevel.filter(row => row.likes === topLevel[0]?.likes).map(row => row.id);
  run.note(`@${WHO}'s most-liked posts on the fork, computed by the harness`, `user ${who}; ${likedRows.slice(0, 4).map(row => `post ${row.id}: ${row.likes} likes${row.reply ? " (a reply)" : ""}`).join("; ")}`);
  const edits1 = edits.length;
  if (!run.check("turn 2: the person asks for a real pin, in plain words", await session.send(PROMPTS.pin), PROMPTS.pin)) return;
  prompts.push(PROMPTS.pin);
  const second = await session.settle("turn 2", 20, during);
  run.timings.turn2Seconds = second.seconds;
  thread = session.shown?.thread;
  run.check("turn 2: the turn completed", second.settled && thread?.status === "completed", `status=${thread?.status} ${second.seconds}s`);
  const steps2 = turnSteps("turn 2");
  const reply2 = session.replies().at(-1) ?? "";
  run.note("turn 2 reply", run.oneLine(reply2, 900));
  run.note("turn 2: how the agent pinned it", steps2.filter(step => step.tool === "railway_run" || (step.kind === "shell" && /curl/.test(inputText(step)))).map(step => `${step.tool}: ${run.oneLine(inputText(step), 200)}`).join(" || ") || steps2.map(step => step.tool).join(" > "));
  run.check("turn 2: it stayed in the same sandbox and on the fork", recordOf(project)?.id === saved!.id && !steps2.some(step => step.tool === "railway_up" && step.input?.target === "local") && !steps2.some(step => step.tool === "railway_down"), `sandbox ${recordOf(project)?.id?.slice(0, 8)}; railway calls: ${steps2.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ") || "none"}`);
  if (edits.length > edits1) run.note("turn 2 also changed the working tree", edits.slice(edits1).map(edit => `${edit.atSeconds}s: ${edit.files.join(", ")}`));

  // The pin, read from the fork by the harness: whichever shape the agent gave it.
  let pinned = 0;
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
  run.check(`sandbox: on the fork, @${WHO}'s pin is her most-liked post (the harness's own count of likes)`, pinned > 0 && (topAll.includes(pinned) || topOwn.includes(pinned)), `${pinnedHow || "no pin found"} = ${pinned || "null"}; most-liked: ${topAll.join("/")}${topOwn.join("/") !== topAll.join("/") ? ` (top-level: ${topOwn.join("/")})` : ""} with ${likedRows[0]?.likes} likes`);
  let reply2Last = reply2;
  if (pinned > 0 && !topAll.includes(pinned) && !topOwn.includes(pinned)) {
    // What a person looking at the profile would say. No post id and no number is handed over.
    run.note("the first pin was not her most-liked post; the person says so (one more turn)", PROMPTS.wrongPin);
    if (await session.send(PROMPTS.wrongPin)) {
      prompts.push(PROMPTS.wrongPin);
      const again = await session.settle("turn 2b", 15, during);
      run.timings.turn2bSeconds = again.seconds;
      const steps2b = turnSteps("turn 2b");
      reply2Last = session.replies().at(-1) ?? "";
      run.note("turn 2b reply", run.oneLine(reply2Last, 900));
      run.note("turn 2b: how the agent found and pinned it", steps2b.filter(step => step.tool === "railway_run" || step.kind === "shell").map(step => `${step.tool}: ${run.oneLine(inputText(step), 200)}`).join(" || "));
      await readPin();
      run.check(`turn 2b: told it was the wrong post, the agent pinned her real most-liked post`, again.settled && (topAll.includes(pinned) || topOwn.includes(pinned)), `${pinnedHow} = ${pinned}; most-liked: ${topAll.join("/")} with ${likedRows[0]?.likes} likes`);
    }
  }
  const fragment = (body: string): string => (body.match(/[A-Za-z0-9 ,.]{12,}/g) ?? []).sort((a, b) => b.length - a.length)[0]?.trim() ?? "";
  const pinnedBody = pinned ? (await box.sql(`select replace(body, E'\\n', ' ') from posts where id = ${pinned}`)).last : "";
  const other = pinned ? (await box.sql(`select id || '|' || replace(body, E'\\n', ' ') from posts where user_id = ${who} and reply_to is null and id <> ${pinned} order by id desc limit 1`)).last : "";
  const [pinFragment, otherFragment] = [fragment(pinnedBody), fragment(other.slice(other.indexOf("|") + 1))];
  const profile = httpsGet(`${webUrl}/u/${WHO}`);
  const pinIndex = pinFragment ? profile.body.indexOf(pinFragment) : -1;
  const otherIndex = otherFragment ? profile.body.indexOf(otherFragment) : -1;
  const markerIndex = profile.body.search(/pinned/i);
  run.check(`https: GET /u/${WHO} on the sandbox's web address from this Mac shows the pinned post, marked, before her newest post (both production's real posts)`, profile.status === 200 && profile.tls === "0" && markerIndex !== -1 && pinIndex !== -1 && otherIndex !== -1 && pinIndex < otherIndex, `HTTP ${profile.status}, TLS verify ${profile.tls}, ${profile.body.length} bytes; marker "${run.oneLine(profile.body.slice(Math.max(0, markerIndex - 30), markerIndex + 40).replace(/<[^>]+>/g, " "), 60)}" at ${markerIndex}; pinned post ${pinned} "${pinFragment.slice(0, 50)}" at ${pinIndex}; newest other post "${otherFragment.slice(0, 40)}" at ${otherIndex}`);
  run.check("reply: it gives her profile's address on the sandbox", new RegExp(`https://web-[0-9a-f]+\\.up\\.railway-develop\\.app/u/${WHO}`).test(`${reply2}\n${reply2Last}`), run.oneLine(`${reply2}\n${reply2Last}`.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no profile address in the reply", 110));
  await appShot(`${webUrl}/u/${WHO}`, "loop-iterate-preview-pinned.png");
  const apiUser = httpsGet(`${apiUrl}/api/users/${WHO}`);
  run.note("the api's answer for her profile carries the pin", run.oneLine(apiUser.body.match(/"[a-z_]*pin[a-z_]*"\s*:\s*(\{[^}]{0,160}|[^,}]{0,80})/i)?.[0] ?? `HTTP ${apiUser.status}, no pin key`, 220));

  // ---- the dashboard's panel for this sandbox ------------------------------------------------------------
  const changed = dirty(project);
  run.note("did the agent commit", head(project) !== base ? `yes, although asked not to: ${git(project, "log", "--oneline", `${base}..HEAD`).trim()} (the Changes tab compares with HEAD, so it lists only what is uncommitted)` : "no: the feature is uncommitted edits in the working tree");
  if (dashboard) {
    const page = dashboard.page;
    await page.goto(dashboard.panelUrl(saved!.id, "arch"), { waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForSelector("[data-sandbox-card]", { timeout: 90_000 }).catch(() => {});
    await page.waitForFunction(() => document.querySelector('[data-sandbox-card="api"] [data-card-edited]') != null && /Fork of/.test(document.querySelector('[data-sandbox-card="db"] [data-card-volume]')?.textContent ?? ""), null, { timeout: 45_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const seen = await dashboard.snap();
    run.check("sidecar: the Architecture tab marks api and web as Edited, and nothing the agent did not touch", Boolean(seen?.cards.api?.edited && seen.cards.web?.edited && !seen.cards.db?.edited && !seen.cards.cache?.edited), seen ? Object.entries(seen.cards).map(([name, card]) => `${name}: ${card.status}${card.edited ? ` Edited ${card.edited}` : ""}`).join("; ") : "panel unreadable");
    run.check("sidecar: the db card's volume reads \"Fork of db-volume\", from production", seen?.cards.db?.volume === "Fork of db-volume" && seen.cards.db.volumeWhere === "production", `${seen?.cards.db?.volume} · ${seen?.cards.db?.volumeWhere}; header "${seen?.header.replace(/Updated.*/, "").trim()}"`);
    await page.screenshot({ path: shotPath(run, "loop-iterate-sidecar-architecture.png") }).catch(() => {});
    await dashboard.tab("Changes").catch(() => {});
    await page.waitForSelector("[data-changes-summary]", { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(3000);
    const summary = await page
      .evaluate(() => ({
        text: (document.querySelector("[data-changes-summary]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "",
        base: document.querySelector("[data-changes-base]")?.textContent ?? "",
        services: [...document.querySelectorAll("[data-changes-service]")].map(el => el.getAttribute("data-changes-service")),
        pane: (document.querySelector('[data-tab-pane="changes"]') as HTMLElement | null)?.innerText.replace(/\s+/g, " ") ?? "",
        tab: [...document.querySelectorAll("[data-outputs-head] button")].map(el => el.textContent).find(text => /^Changes/.test(text ?? "")) ?? "",
      }))
      .catch(() => undefined);
    const listed = changed.filter(file => summary?.pane.includes(file.split("/").pop()!));
    run.check("sidecar: the Changes tab lists the files the agent edited (the working tree against its git HEAD), by service", Boolean(summary && changed.length > 0 && listed.length === changed.length && summary.text.includes(`${changed.length} file`) && summary.services.includes("api") && summary.services.includes("web") && summary.base === git(project, "rev-parse", "--short=7", "HEAD").trim()), summary ? `"${run.oneLine(summary.text, 120)}"; tab "${summary.tab}"; base ${summary.base}; services ${summary.services.join(", ")}; ${listed.length} of ${changed.length} files named (${changed.join(", ")})` : "no Changes summary");
    await page.screenshot({ path: shotPath(run, "loop-iterate-sidecar-changes.png") }).catch(() => {});
  } else run.check("sidecar: the dashboard's panel could be opened as a signed-in dev user", false, "sign-in failed; see the note above");

  // ---- turn 3: is it still sound, and did production change? -------------------------------------------------
  if (!run.check("turn 3: the person asks whether the wiring holds and whether production changed", await session.send(PROMPTS.verify), PROMPTS.verify)) return;
  prompts.push(PROMPTS.verify);
  const third = await session.settle("turn 3", 15, during);
  run.timings.turn3Seconds = third.seconds;
  thread = session.shown?.thread;
  run.check("turn 3: the turn completed", third.settled && thread?.status === "completed", `status=${thread?.status} ${third.seconds}s`);
  const steps3 = turnSteps("turn 3");
  const reply3 = session.replies().at(-1) ?? "";
  run.note("turn 3 reply", run.oneLine(reply3, 900));
  const checked = steps3.filter(step => step.tool === "railway_check");
  run.check("transcript: it ran the wiring check again, in the sandbox, and every check passed", checked.some(step => /Wiring: all \d+ checks passed/.test(step.output) && /Checked from inside the sandbox/.test(step.output)), run.oneLine(checked.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? checked.at(-1)?.output ?? `no railway_check; it called: ${steps3.map(step => step.tool).join(" > ") || "nothing"}`, 200));
  run.note("turn 3: how the agent answered \"did production change\"", steps3.filter(step => step.tool !== "railway_check").map(step => `${step.tool}: ${run.oneLine(inputText(step), 140)}`).join(" || ") || "from what it already knew (no other tool call)");
  const verify = await session.shotOf("check", "loop-iterate-thread-verify.png");
  run.check("frame: the verification view gives a passing verdict, checked inside the sandbox", verify?.verdict === "pass" && verify.evidence.length > 0 && verify.evidence.every(entry => entry.ok), verify ? `${verify.verdictText}; ${verify.tally}; "${run.oneLine(verify.verdictSub, 80)}"; ${verify.evidence.length} rows` : "no verification frame");
  run.check("frame: every row of the verification view is laid out as a row (none squeezed into a column of single letters)", Boolean(verify) && (verify!.tallEvidence ?? []).length === 0, verify ? ((verify.tallEvidence ?? []).join(" ‖ ") || `${verify.evidence.length} rows, none taller than 110 px`) : "no verification frame");
  await session.shot("loop-iterate-thread-end.png", "bottom");
  run.check("reply: it says production did not change", /(production|environment|source|real)[^.]{0,120}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|untouched|never reach|not touched|not affected|unaffected|was not modified|isolated)|(unchanged|untouched|no changes?)[^.]{0,80}(production|environment)/i.test(reply3), run.oneLine(reply3, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  const stillFork = httpsGet(`${webUrl}/u/${WHO}`);
  run.check("https: after all three turns the sandbox still serves her profile with the pin", stillFork.status === 200 && /pinned/i.test(stillFork.body) && (!pinFragment || stillFork.body.includes(pinFragment)), `HTTP ${stillFork.status}`);

  // Production's rows, on the fork, apart from the one intended change. Asked last: these are four heavy queries, and nothing the
  // harness does should load the sandbox while the agent is checking it.
  const sums: Record<string, string> = {};
  for (const table of ["users", "posts", "follows", "likes"]) sums[table] = (await box.sql(facts.postgres.checksumSql[table]!, 180_000)).last;
  const seed = facts.postgres.seed;
  // The fork is the agent's to write: test accounts and posts made while trying the feature are
  // expected. What must hold is that it started as production's data (no table has fewer rows than
  // production's record). Production itself is checked by the fixture's own verify step above.
  run.check("sandbox: the fork is production's data, and nothing was lost from it: users, posts, follows and likes each have at least the recorded count (rows the agent added while testing are its own)", ["users", "posts", "follows", "likes"].every(table => Number(sums[table]?.split("|")[0]) >= Number(seed[table]!.count)), ["users", "posts", "follows", "likes"].map(table => `${table} ${sums[table]?.split("|")[0]} (recorded ${seed[table]!.count}${sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}` ? ", identical" : ", differs"})`).join(", "));
  const pinsSet = pinnedHow.startsWith("users.") ? (await box.sql(`select count(*) from users where ${pinnedHow.split(".")[1]} is not null`)).last : "";
  if (pinsSet) run.note("rows changed on the fork by the feature", `${pinsSet} user(s) with a pin`);

  // ---- the numbers a storyboard frame would quote ---------------------------------------------------------------
  stopSide = true;
  await side;
  const applied = [...applies.values()].sort((a, b) => a.atSeconds - b.atSeconds);
  run.note("sandbox feed over HTTPS while the thread ran", feedTimeline);
  if (unhealthyProbes.length) run.note("sandbox, asked directly when its feed said a service was down after Ready", unhealthyProbes);
  run.note("the follower's own record of each change it applied", applied);
  run.note("frames, all turns", timeline);
  run.check("follow: edits reached the sandbox through the follower (its own record has applied changes), not only through new starts", applied.filter(entry => entry.ok).length > 0, `${applied.filter(entry => entry.ok).length} applied, ${applied.filter(entry => !entry.ok).length} failed; ${reups.length} later railway_up call(s) in turn 1`);
  const sourceApplies = applied.filter(entry => entry.ok && entry.ms);
  run.numbers = {
    askToReadySeconds: readyAtSeconds || null,
    previewBeforeTakenAtSeconds: before.takenAtSeconds || null,
    previewBeforeHadEdits: before.changedFilesThen,
    firstEditAtSeconds: edits.find(edit => edit.files.length > 0)?.atSeconds ?? null,
    featureFirstInApiAnswerAtSeconds: visible.apiAtSeconds || null,
    featureFirstOnProfilePageAtSeconds: visible.webAtSeconds || null,
    editToVisibleSeconds: visible.webAtSeconds && visible.lastWriteBeforeWebSeconds ? visible.webAtSeconds - visible.lastWriteBeforeWebSeconds : null,
    editToVisibleInApiSeconds: visible.apiAtSeconds && visible.lastWriteBeforeApiSeconds ? visible.apiAtSeconds - visible.lastWriteBeforeApiSeconds : null,
    followerApplies: sourceApplies.map(entry => ({ atSeconds: entry.atSeconds, seconds: Math.round(entry.ms / 100) / 10, kind: entry.kind, files: entry.files, rebuilt: entry.rebuilt })),
    followerApplySecondsMedian: sourceApplies.length ? [...sourceApplies].sort((a, b) => a.ms - b.ms)[Math.floor(sourceApplies.length / 2)].ms / 1000 : null,
    filesTheAgentChanged: changed,
    pinnedPost: pinned || null,
    pinnedPostLikes: likedRows.find(row => row.id === pinned)?.likes ?? null,
    wiringChecks: verify?.tally ?? null,
    turnSeconds: { build: (run.timings.turn1Seconds ?? 0) + (run.timings.turn1bSeconds ?? 0), pin: run.timings.turn2Seconds, verify: run.timings.turn3Seconds },
    measuredFrom: "seconds since the thread was started; frame states polled about once a second, the sandbox's addresses every 2.5 s from this Mac; edit-to-visible is from the newest mtime among changed files to the first response that carries the feature",
  };
  run.note("numbers", run.numbers);
  run.observations.prompts = prompts;
  run.observations.replies = session.replies().map(text => run.redact(text));
  // Last, because it changes T3's layout: T3's own view of what the working tree changes.
  if (await session.clickText("Changes")) {
    await sleep(2500);
    await session.shot("loop-iterate-thread-changes.png", "here");
  }
  if (session.consoleErrors().length > 0) run.note("T3 page console errors", run.oneLine(session.consoleErrors().join(" | "), 300));
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  stopSide = true;
  await dashboard?.close();
  await cleanup(run, staged, session);
}
run.finish({ loop: "S1 Iterate", threads: session?.threads ?? 0, turns: session?.turns ?? 0, prompts: (run.observations.prompts as string[] | undefined) ?? [PROMPTS.build] }, crashed);
