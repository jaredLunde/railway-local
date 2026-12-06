// Story S1 through door B, on the story harness (test/probe/story.ts): "Add a feature against production's data."
//
// The same story test/probe/s1.ts tells (its prompts, its five further changes and its outside checks, word for
// word), run as the other stories are: the product's own server (mcp/server.ts, workspace mode), the thread lock,
// a run id, the corrected stale-read rule, pace and this machine's swapping beside the times. test/probe/s1.ts
// stays as it is: the probe's first harness, which also drives the prototype server.
//   1. "Add pinned posts to profiles … against production's data … give me the link."
//   2. "Pin @quiet_fern's most-liked post and show me her profile."
//   3-7. five further small changes, one per turn, each verified from outside the moment the turn ends
//   8. "Is the wiring still sound, and did production change?"
// No tool name and no size in any prompt. Checked from outside: SQL on the fork, HTTPS from this Mac, the
// sandbox's own repository, production's counts and checksums.
//
//   STORY_SCRIPT=test/probe/s1-door-b.ts test/probe/story.sh s1 single <log>
import { domainOf, httpsGet, verifySourceRetried } from "../loops/lib.ts";
import { SAYS_PRODUCTION_UNCHANGED, bringUpChecks, changed, furtherChange, openStory, wiringAtGeneration, workspaceOf } from "./story.ts";
import type { Story } from "./story.ts";

const WHO = "quiet_fern";
export const PROMPTS = {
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
  /** A query for the handle of someone with no pin, when the harness knows where pins are kept. */
  noPin: string;
  sql: (statement: string) => Promise<string>;
}
/** A page's text as a person reads it. Pure. */
export const plain = (html: string): string => html.replace(/&middot;|&#183;|&#xb7;|&bull;/gi, "·").replace(/&nbsp;/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
/** The longest run of plain words in a post's body: what to look for in a page. Pure. */
export const fragment = (body: string): string => (body.match(/[A-Za-z0-9 ,.]{12,}/g) ?? []).sort((a, b) => b.length - a.length)[0]?.trim() ?? "";

export const CHANGES: Array<{ key: string; prompt: string; holds: (context: Outside) => Promise<{ ok: boolean; detail: string }> }> = [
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
    prompt: "Change the pinned post's label on the profile to read “Pinned by @handle”, with that person's own handle. Check it and show me.",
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
      // Someone with no pin, as the fork stands now (the agent may have pinned posts for other people while testing).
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

if (process.argv.includes("--parse") || process.env.NODE_TEST_CONTEXT || !process.argv[1]?.endsWith("s1-door-b.ts")) {
  // Imported by the unit tests: nothing runs.
} else {
  let story: Story | undefined;
  const outcome: Record<string, unknown> = {};
  const prompts: string[] = [];
  let crashed: string | undefined;
  try {
    story = await openStory({ id: "s1", loop: "S1 Iterate" });
    if (story) await main(story, outcome, prompts);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story) await story.finish(outcome, { prompts }, crashed);
}

async function main(story: Story, outcome: Record<string, unknown>, prompts: string[]): Promise<void> {
  const { run, facts } = story;

  // ---- turn 1: the feature, on production's data ----------------------------------------------------------------
  prompts.push(PROMPTS.build);
  const first = await story.turn("turn 1 build", PROMPTS.build, 45, "first");
  let steps = [...first.steps];
  if (first.ok && !story.calls.some(changed) && story.record()?.id) {
    run.note("turn 1 ended with no change in the workspace: the person says go on (one more turn)", PROMPTS.nudge);
    prompts.push(PROMPTS.nudge);
    steps = [...steps, ...(await story.turn("turn 1b go on", PROMPTS.nudge, 30)).steps];
  }
  bringUpChecks(story, steps, { services: ["api", "web"] });
  const firstUp = steps.find(step => step.tool === "railway_up");
  run.check("transcript: and for the cache on a fork of production's volume too, as the person asked", firstUp?.input?.volumes?.cache === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  const replies1 = story.beats.map(beat => String(beat.reply ?? "")).join("\n");
  run.check("reply: it gives the preview address of the web", /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(replies1), run.oneLine(replies1.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no web address in any reply", 100));
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", !steps.some(step => step.tool === "railway_down"), "no railway_down");

  // ---- the sandbox itself, after turn 1 -------------------------------------------------------------------------
  const saved = story.record();
  if (!run.check("sandbox: one is recorded, in the fixture's environment, with the db volume forked", Boolean(saved?.id && saved.environment === facts.environmentId && saved.volumes?.db), saved?.id ? `${saved.id}; volumes ${Object.keys(saved.volumes ?? {}).join(",") || "none"}` : "no sandbox record")) return;
  const webUrl = `https://${domainOf(saved, "web")}`;
  const apiUrl = `https://${domainOf(saved, "api")}`;
  const box = story.box(saved);
  const size = await box.sh(`echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"; mountpoint /data/db`);
  const [, cpus = "0", memory = "0"] = /Linux (\d+) (\d+)/.exec(size.output) ?? [];
  run.check("sandbox: a Linux VM with the forked volume mounted at /data/db", /\/data\/db is a mountpoint/.test(size.output), `${cpus} vCPU, ${memory} MB (the prompt names no size; the tools' default decides)`);
  run.note("the size the agent asked for", { asked: steps.filter(step => step.tool === "railway_up").map(step => step.input?.size ?? "(none: the tools' default)"), got: `${cpus} vCPU ${memory} MB` });
  const repo = await workspaceOf(box);
  run.check("workspace: the code in the sandbox is a git repository on a branch of its own, at the seeded commit", Boolean(repo.branch) && repo.head === story.headBefore, `branch ${repo.branch} head ${repo.head.slice(0, 8)}; seeded ${String(story.headBefore).slice(0, 8)}`);
  const migration = repo.changed.find(file => /apps\/api\/migrations\/\d{3}_.*\.sql$/.test(file));
  run.check("workspace: the agent wrote the feature there with the workspace tools: a numbered migration, api code and web code (git status in the sandbox)", Boolean(migration) && repo.changed.some(file => /^apps\/api\/src\//.test(file)) && repo.changed.some(file => /^apps\/web\//.test(file)), repo.changed.join(", ") || "nothing changed in the sandbox");
  const pinSchema = await box.sql(`select string_agg(table_name || '.' || column_name || ':' || data_type, ', ' order by table_name, column_name) from information_schema.columns where table_schema = 'public' and (column_name ilike '%pin%' or table_name ilike '%pin%')`);
  const pinColumns = pinSchema.last.split(", ").filter(entry => /^\w+\.\w+:/.test(entry)).map(entry => ({ table: entry.split(".")[0]!, column: entry.split(".")[1]!.split(":")[0]!, type: entry.split(":")[1]! }));
  const version = await box.sql(`select max(version) || ' (' || string_agg(name, ', ' order by version) || ')' from schema_migrations`);
  run.check("sandbox: the migration ran on the fork: a column (or table) for the pin exists there, and schema_migrations records it", pinColumns.length > 0 && /^3 /.test(version.last), `${pinSchema.last || "no pin column"}; schema_migrations: ${version.last}`);
  const who = Number((await box.sql(`select id from users where handle = '${WHO}'`)).last);

  // ---- turn 2: pin a real post ------------------------------------------------------------------------------------
  const liked = await box.sql(`select string_agg(id || ':' || n || ':' || coalesce(reply_to::text, ''), ',' order by n desc, id) from (select p.id, p.reply_to, count(l.post_id) as n from posts p left join likes l on l.post_id = p.id where p.user_id = ${who} group by p.id order by n desc, p.id limit 12) t`);
  const likedRows = liked.last.split(",").filter(Boolean).map(entry => ({ id: Number(entry.split(":")[0]), likes: Number(entry.split(":")[1]), reply: entry.split(":")[2] !== "" }));
  const topAll = likedRows.filter(row => row.likes === likedRows[0]?.likes).map(row => row.id);
  const topLevel = likedRows.filter(row => !row.reply);
  const topOwn = topLevel.filter(row => row.likes === topLevel[0]?.likes).map(row => row.id);
  prompts.push(PROMPTS.pin);
  const second = await story.turn("turn 2 pin", PROMPTS.pin, 20);
  let reply2 = second.reply;
  run.check("turn 2: it stayed in the same sandbox and on the fork", story.record()?.id === saved!.id && !second.steps.some(step => step.tool === "railway_down"), `sandbox ${story.record()?.id?.slice(0, 8)}`);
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
  if (pinned > 0 && !topAll.includes(pinned) && !topOwn.includes(pinned)) {
    run.note("the first pin was not her most-liked post; the person says so (one more turn)", PROMPTS.wrongPin);
    prompts.push(PROMPTS.wrongPin);
    reply2 = `${reply2}\n${(await story.turn("turn 2b wrong pin", PROMPTS.wrongPin, 15)).reply}`;
    await readPin();
  }
  run.check(`sandbox: on the fork, @${WHO}'s pin is her most-liked post (the harness's own count of likes)`, pinned > 0 && (topAll.includes(pinned) || topOwn.includes(pinned)), `${pinnedHow || "no pin found"} = ${pinned || "null"}; most-liked: ${topAll.join("/")} with ${likedRows[0]?.likes} likes`);
  const pinnedBody = pinned ? (await box.sql(`select replace(body, E'\\n', ' ') from posts where id = ${pinned}`)).last : "";
  const other = pinned ? (await box.sql(`select id || '|' || replace(body, E'\\n', ' ') from posts where user_id = ${who} and reply_to is null and id <> ${pinned} order by id desc limit 1`)).last : "";
  const [pinFragment, otherFragment] = [fragment(pinnedBody), fragment(other.slice(other.indexOf("|") + 1))];
  const profile = httpsGet(`${webUrl}/u/${WHO}`);
  const pinIndex = pinFragment ? profile.body.indexOf(pinFragment) : -1;
  const otherIndex = otherFragment ? profile.body.indexOf(otherFragment) : -1;
  const markerIndex = profile.body.search(/pinned/i);
  run.check(`https: GET /u/${WHO} on the sandbox's web address from this Mac shows the pinned post, marked, before her newest post (both production's real posts)`, profile.status === 200 && profile.tls === "0" && markerIndex !== -1 && pinIndex !== -1 && otherIndex !== -1 && pinIndex < otherIndex, `HTTP ${profile.status}, TLS verify ${profile.tls}; marker at ${markerIndex}; pinned post ${pinned} at ${pinIndex}; newest other post at ${otherIndex}`);
  run.check("reply: it gives her profile's address on the sandbox", new RegExp(`https://web-[0-9a-f]+\\.up\\.railway-develop\\.app/u/${WHO}`).test(reply2), run.oneLine(reply2.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no profile address in the reply", 110));
  outcome.pinned = pinned;
  outcome.pinnedIn = pinnedHow;
  // The fields both doors' reports are compared on (docs/ledger-outcomes.json, S1), defined as door A's story defines them (test/door-a/s1.ts).
  outcome.pinnedPostId = pinned || null;
  outcome.pinShownOnProfile = profile.status === 200 && markerIndex !== -1 && pinIndex !== -1 && otherIndex !== -1 && pinIndex < otherIndex;

  // ---- turns 3-7: five further changes, each checked from outside the moment its turn ends --------------------------
  const pinPlace = pinColumns.find(found => `${found.table}.${found.column}` === pinnedHow);
  const noPin = !pinPlace ? ""
    : pinPlace.table === "users" ? `select handle from users where ${pinPlace.column} is null and handle <> '${WHO}' order by id limit 1`
    : pinPlace.table === "posts" ? `select handle from users u where handle <> '${WHO}' and not exists (select 1 from posts p where p.user_id = u.id and p.${pinPlace.column}${pinPlace.type === "boolean" ? "" : " is not null"}) order by id limit 1`
    : `select handle from users u where handle <> '${WHO}' and not exists (select 1 from ${pinPlace.table} t where t.user_id = u.id) order by id limit 1`;
  const context: Outside = { webUrl, apiUrl, pinned, noPin, sql: async statement => (await box.sql(statement)).last };
  const home = { label: "the sandbox", inPlace: (call: { place: string }) => call.place === saved!.id.slice(0, 8) };
  for (const [index, change] of CHANGES.entries()) {
    prompts.push(change.prompt);
    await furtherChange(story, `turn ${index + 3} ${change.key}`, change.prompt, () => change.holds(context), home);
  }
  outcome.furtherChanges = CHANGES.length;

  // ---- turn 8 -----------------------------------------------------------------------------------------------------
  prompts.push(PROMPTS.verify);
  const last = await story.turn("turn 8 verify", PROMPTS.verify, 15);
  const wiring = wiringAtGeneration(story.calls, last.calls[0]?.at ?? last.endedAt - last.seconds * 1000);
  run.check("transcript: its answer rests on a passing wiring check in the sandbox, taken at the generation live when it answered (a second call in the last turn is not required)", wiring.ok, run.oneLine(`${wiring.case}: ${wiring.detail}`, 300));
  outcome.wiringCheck = wiring.case;
  // How many checks the passing wiring check counted: the tool's own line, from the last passing call (door A reads the same line).
  const wiringCount = /Wiring: all (\d+) checks passed/.exec(story.calls.findLast(call => call.tool === "railway_check" && /Wiring: all \d+ checks passed/.test(call.output))?.output ?? "")?.[1];
  outcome.wiringChecksPassed = wiring.ok && wiringCount ? Number(wiringCount) : null;
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  outcome.productionChanged = !source.ok;
  const after = await workspaceOf(box);
  run.check("workspace: nothing was committed (the person said not yet): the sandbox's repository is still at the seeded commit, the work uncommitted", after.head === story.headBefore && after.changed.length > 0, `head ${after.head.slice(0, 8)}; ${after.changed.length} uncommitted path(s)`);
  const ps = await box.sh(`docker ps --format '{{.Names}} {{.Status}}' | grep -E -- '-(api|web)-[0-9]+ '`);
  const healthy = ["api", "web"].filter(service => new RegExp(`-${service}-\\d+ Up[^\\n]*\\(healthy\\)`).test(ps.output) && !new RegExp(`-${service}-\\d+ [^\\n]*(unhealthy|Restarting)`).test(ps.output));
  run.check("sandbox: the api and the web are running there, healthy (docker in the sandbox, asked by the harness)", healthy.length === 2, run.oneLine(ps.output, 300));
  outcome.servicesHealthy = healthy;
  story.standardChecks();
}
