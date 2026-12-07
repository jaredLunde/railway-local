// Storyboard S7, "Start from where we left off", at the API level (no LLM), with
// storyboard S6, "Review a teammate's change", staged on the sandbox it leaves.
//
// An author brings the real app (a copy of launchpad/, its own git repository)
// up in a raildev sandbox on a fork of production's database, applies the
// handle migration there (a schema change that only means something on real
// rows) and leaves a marker row. That sandbox, which took minutes to get
// right, is saved as a named template and destroyed. Then two sandboxes are
// started from the template at once: one from the author's own checkout ("the
// next day": no flags, the checkout remembers where the template lives) and one
// from a teammate's checkout (another copy of the repository).
//
// Asserted from outside: each new sandbox holds the migration and the marker,
// not what was written after the save; each has its own fork (writes diverge);
// nothing was rebuilt (the builder's own words, and the same image ids); the
// dev loop and the state feed work again (an edit made in the author's
// sandbox, where the workspace is, with the MCP's workspace tools reaches the
// running services with no command run); deleting the template leaves the
// sandboxes started from it alone; time to ready against the cold bring-up;
// production's rows unchanged. Then the review story (test/harness/review.ts)
// is run against the author's sandbox, which now carries an edit.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/harness/template.ts [--keep] [--no-review]
//
// Creates at most three sandboxes at a time and one template, and removes all of
// them. Never writes to the fixture project.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDuration } from "../../mcp/model.ts";
import { deleteTemplate, destroySandbox, listTemplates, liveSandboxes, readSandbox } from "../../src/raildev.ts";
import { execIn } from "../../src/sandbox.ts";
import { stopFollowing } from "../../src/watch.ts";
import { REPO, cleanup, dirty, domainOf, feedOf, httpsGet, inside, newRun, prepareCopy, recordOf, sleep, stage, verifySourceRetried } from "../loops/lib.ts";
import type { Copy, Stage } from "../loops/lib.ts";
import { review } from "./review.ts";

const run = newRun("template");
const RLOCAL = join(REPO, "bin", "rlocal");
const LOGS = join(REPO, "test", ".tmp", "template");
const NAME = `handles-fixed-${Date.now().toString(36).slice(-5)}`;
const SLICE = "web,api";
const MIGRATION = "unique-handles-fix-rename";
/** One of the four accounts the migration renames on production's rows (tracker K2), and the handle it had. */
const RENAMED = { id: 4211, was: "Little_Willow" };

interface Ran {
  status: number;
  output: string;
  seconds: number;
}
function cli(cwd: string, args: string[], name: string, timeoutMs = 25 * 60_000): Promise<Ran> {
  mkdirSync(LOGS, { recursive: true });
  const began = Date.now();
  return new Promise(resolve => {
    const child = spawn(RLOCAL, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "" }).filter(([name]) => name !== "FORCE_COLOR")) });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("close", code => {
      clearTimeout(timer);
      writeFileSync(join(LOGS, `${name}.log`), run.redact(output));
      resolve({ status: code ?? 1, output, seconds: Math.round((Date.now() - began) / 100) / 10 });
    });
  });
}

/** The numbers a bring-up prints about itself. */
function timesOf(ran: Ran): { wallSeconds: number; sandboxSeconds: number | null; readySeconds: number | null; rebuilt: string[]; notRebuilt: string[]; synced: string } {
  const seconds = (text: string | undefined) => (text ? Math.round((parseDuration(text.trim()) ?? 0) / 100) / 10 : null);
  const lines = ran.output.split("\n");
  const build = lines.filter(line => /^\s+[✓✗]\s+\S+\s+railpack\b/.test(line));
  return {
    wallSeconds: ran.seconds,
    sandboxSeconds: seconds(/running in \S+ after ([^,]+),/.exec(ran.output)?.[1]),
    readySeconds: seconds(/^Ready in (\S+)/m.exec(ran.output)?.[1]),
    rebuilt: build.filter(line => !/not rebuilt/.test(line)).map(line => line.trim().split(/\s+/)[1]!),
    notRebuilt: build.filter(line => /no change, not rebuilt/.test(line)).map(line => line.trim().split(/\s+/)[1]!),
    synced: /synced rlocal \((.*?)\) and the project \((.*?)\)/.exec(ran.output)?.slice(1, 3).join(" / ") ?? "",
  };
}

/** The change the author is working on: a renamed account's profile says what it was called. Two files, one per service. */
const CHANGE: Array<{ path: string; old: string; new: string }> = [
  {
    path: "apps/api/src/index.ts",
    old: "    is_viewer: viewer?.id === Number(user.id),\n  };\n}",
    new: "    is_viewer: viewer?.id === Number(user.id),\n    // Set by the handle migration for an account that had to give its handle up.\n    renamed_from: await renamedFrom(Number(user.id)),\n  };\n}\n\n/** The handle this account had before the handle migration renamed it, if it did. */\nasync function renamedFrom(id: number): Promise<string | null> {\n  try {\n    const [row] = await q(`select old_handle from handle_renames where user_id = $1`, [id]);\n    return row ? String(row.old_handle) : null;\n  } catch {\n    // Before the migration there is no such table.\n    return null;\n  }\n}",
  },
  {
    path: "apps/web/views.js",
    old: '${user.follows_viewer ? ` <span class="chip">Follows you</span>` : ""}</p>',
    new: '${user.follows_viewer ? ` <span class="chip">Follows you</span>` : ""}${user.renamed_from ? ` <span class="chip" data-renamed-from>Was @${esc(user.renamed_from)}</span>` : ""}</p>',
  },
];

/**
 * Makes the change where the workspace is: in the author's sandbox, with the MCP server's own workspace tools
 * (railway_read for the file's hash, then railway_edit), this process being the server as test/bench/boards.ts is.
 * Nothing is written in the checkout. Returns the files edited and what each edit's result said.
 */
async function applyChange(project: string): Promise<{ files: string[]; ok: boolean; said: string[] }> {
  Object.assign(process.env, { RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1", RLOCAL_SANDBOX_TARGET: "raildev" });
  const server = await import("../../mcp/server.ts");
  const call = (name: string, input: Record<string, unknown>) => server.callTool(name, { cwd: project, ...input }) as Promise<{ isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: any }>;
  const said: string[] = [];
  let ok = true;
  for (const change of CHANGE) {
    if (!readFileSync(join(project, change.path), "utf8").includes(change.old)) throw new Error(`launchpad's ${change.path} no longer has the text this harness edits`);
    const read = await call("railway_read", { path: change.path });
    const hash: string | undefined = read.structuredContent?.files?.[0]?.hash;
    const edited = await call("railway_edit", { path: change.path, old: change.old, new: change.new, ...(hash ? { hash } : {}) });
    ok &&= !edited.isError && edited.structuredContent?.ok === true;
    said.push(`${change.path}: ${run.oneLine(edited.content?.[0]?.text ?? "no words", 300)}`);
  }
  return { files: CHANGE.map(change => change.path), ok, said };
}

let staged: Stage | undefined;
let mate: Copy | undefined;
const created: string[] = [];
let templateSaved = false;

async function main(): Promise<void> {
  staged = await stage(run, "template");
  if (!staged) return;
  const { copy, facts } = staged;
  const author = copy.project;
  const environmentVolume = facts.volumes.find(entry => entry.service === "db")!.volumeInstanceId;
  const where = ["--target", "raildev"];
  const here = ["--railway-project", facts.projectId, "--railway-environment", facts.environmentId];
  // Every statement sent through here is safe to send twice: the helper asks again when the API was away.
  const sql = (project: string) => inside(project, recordOf(project)!, facts).sql;
  const stateSql = `select (select count(*) from users) || '|' || (select count(*) from handle_renames) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || (select handle from users where id = ${RENAMED.id}) || '|' || (select string_agg(id::text, ',' order by id) from harness_marker)`;

  // ---- 1. the cold bring-up: what "minutes to get right" is ---------------------------------------
  // --no-auto-template: this step is the bring-up from nothing (an automatic template of an earlier run with the same
  // build inputs would start it with its images already built, and there would be no cold time to compare with).
  const cold = await cli(author, ["sandbox", "up", ...where, ...here, "--volume", "db=fork", "--only", SLICE, "--no-watch", "--no-auto-template"], "1-cold-up");
  const original = recordOf(author);
  if (original?.id) created.push(original.id);
  const coldTimes = timesOf(cold);
  if (!run.check("cold: the slice (web, api) comes up in a new sandbox on a fork of production's db, built there from the working tree", cold.status === 0 && Boolean(original?.volumes?.db) && coldTimes.rebuilt.length >= 2, `exit ${cold.status}; sandbox ${original?.id?.slice(0, 8)} ${original?.size?.cpu} vCPU; built ${coldTimes.rebuilt.join(", ")}; sandbox running after ${coldTimes.sandboxSeconds}s, rlocal up Ready in ${coldTimes.readySeconds}s, ${coldTimes.wallSeconds}s in all${cold.status ? `; ${run.oneLine(cold.output.slice(-300))}` : ""}`)) return;
  run.timings.coldWallSeconds = coldTimes.wallSeconds;

  // ---- 2. the work worth keeping: a migration on real rows, and a marker --------------------------
  const box = { id: original!.id, project: facts.projectId, environment: facts.environmentId, domains: original!.domains };
  const migrated = await execIn(author, box, `c=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | head -1); docker exec "$c" bun run src/migrate.ts --pending ${MIGRATION} --json 2>&1 | tail -1`, { timeoutMs: 300_000 });
  const verdict = /\{.*\}/.exec(migrated.output)?.[0] ?? migrated.output.trim().slice(-200);
  run.check(`work: the pending migration ${MIGRATION} is applied on the fork's real rows (a schema change: a table and a unique index)`, /"ok":\s*true/.test(verdict), run.oneLine(verdict, 200));
  const marked = await sql(author)(`create table if not exists harness_marker (id int primary key, note text not null, at timestamptz not null default now()); insert into harness_marker values (1, 'written before the save') on conflict do nothing; ${stateSql}`);
  const expected = `${facts.postgres.seed.users!.count}|4|1|${RENAMED.was.toLowerCase()}_2|1`;
  run.check("work: the fork now holds the migration's result and a marker row (users | renames | index | a renamed handle | marker ids)", marked.last === expected, `${marked.last} (expected ${expected})`);
  const images = async (project: string) => (await inside(project, recordOf(project)!, facts).sh(`docker ps --format '{{.Names}} {{.Image}}' | grep -E -- '-(api|web)-1 ' | while read n i; do echo "$n $(docker image inspect -f '{{.Id}}' "$i" | cut -c8-19)"; done | sort | tr '\\n' ' '`)).output.trim();
  const builtImages = await images(author);
  run.note("the images built in the original sandbox (container, image id)", builtImages);

  // ---- 3. save it ----------------------------------------------------------------------------------
  const refusedEarly = await cli(author, ["sandbox", "save", ...where, "two words"], "3-save-bad-name");
  run.check("save: a name that cannot be typed is refused before anything is asked of the platform", refusedEarly.status !== 0 && /cannot name a template/.test(refusedEarly.output), run.oneLine(refusedEarly.output, 160));
  const saved = await cli(author, ["sandbox", "save", ...where, NAME], "3-save");
  templateSaved = saved.status === 0;
  const savedIn = /saved from sandbox \S+ in ([^:]+):/.exec(saved.output)?.[1];
  if (!run.check("save: `rlocal sandbox save <name>` saves the running sandbox as a template: its disk and a fork of its volume", saved.status === 0 && /a fork of its volume \(\/data\/db\)/.test(saved.output), `exit ${saved.status}; the platform took ${savedIn}; ${saved.seconds}s in all; ${run.oneLine(saved.output.split("\n").find(line => /template/.test(line)) ?? saved.output.slice(-200), 200)}`)) return;
  run.timings.saveSeconds = (parseDuration(savedIn ?? "") ?? 0) / 1000;
  const listed = await listTemplates(facts.environmentId);
  const mine = listed.find(entry => entry.name === NAME);
  run.check("save: the platform lists it in the environment, with the volume it holds", Boolean(mine) && mine!.volumeMountPaths.join() === "/data/db", `${listed.length} template(s): ${listed.map(entry => `${entry.name} [${entry.volumeMountPaths.join(",")}]`).join("; ")}`);
  const listing = await cli(author, ["sandbox", "templates", ...where], "3-templates");
  run.check("save: `rlocal sandbox templates` names it with the slice and the data it carries", listing.status === 0 && new RegExp(`${NAME}\\s+saved .* UTC\\s+slice web, api, with its own copy of the data of db`).test(listing.output), run.oneLine(listing.output.split("\n").find(line => line.includes(NAME)) ?? listing.output, 200));
  const stillUp = httpsGet(`https://${domainOf(original, "api")}/health`);
  run.check("save: the sandbox it was saved from keeps running", stillUp.status === 200, `GET /health → ${stillUp.status}`);
  // Written after the save: must not be in anything started from the template.
  const after = await sql(author)(`insert into harness_marker values (2, 'written after the save') on conflict do nothing; select string_agg(id::text, ',' order by id) from harness_marker`);
  run.check("save: a row written in the original after the save (it must not be in the template)", after.last === "1,2", after.last);

  // ---- 4. the original goes away -------------------------------------------------------------------
  const destroyed = await cli(author, ["sandbox", "destroy", ...where], "4-destroy");
  let gone = false;
  for (let attempt = 0; attempt < 40 && !gone; attempt += 1) {
    gone = !(await liveSandboxes(facts.environmentId).catch(() => [{ id: original!.id }])).some(sandbox => sandbox.id === original!.id);
    if (!gone) await sleep(3000);
  }
  run.check("destroy: the original sandbox is destroyed, and the template is still listed", destroyed.status === 0 && gone && (await listTemplates(facts.environmentId)).some(entry => entry.name === NAME) && !recordOf(author)?.id, `exit ${destroyed.status}; live: ${!gone}; record: ${recordOf(author)?.id ?? "none"}`);

  // ---- 5. refusals that cost nothing ---------------------------------------------------------------
  mate = prepareCopy("template-mate");
  const noSuch = await cli(mate.project, ["sandbox", "up", ...where, ...here, "--from-template", `${NAME}-nope`, "--no-watch"], "5-no-such-template");
  run.check("start: a template that does not exist is refused in words that name the ones that do, and no sandbox is left behind", noSuch.status !== 0 && new RegExp(`No template named "${NAME}-nope".*Saved there: .*${NAME}`).test(noSuch.output) && !recordOf(mate.project)?.id, run.oneLine(noSuch.output.split("\n").filter(line => /template/i.test(line)).join(" "), 240));
  const both = await cli(mate.project, ["sandbox", "up", ...where, ...here, "--from-template", NAME, "--volume", "db=fork", "--no-watch"], "5-template-and-volume");
  run.check("start: --volume together with --from-template is refused (the template brings its data)", both.status !== 0 && /brings the data it was saved with/.test(both.output) && !recordOf(mate.project)?.id, run.oneLine(both.output, 200));

  // ---- 6. two sandboxes from the template, at once -------------------------------------------------
  // The author's checkout names nothing but the template; the teammate's names the environment, as for any sandbox there.
  const began = Date.now();
  const [mineUp, mateUp] = await Promise.all([
    cli(author, ["sandbox", "up", ...where, "--from-template", NAME], "6-from-template-author"),
    cli(mate.project, ["sandbox", "up", ...where, ...here, "--from-template", NAME, "--no-watch"], "6-from-template-mate"),
  ]);
  const a = recordOf(author);
  const b = recordOf(mate.project);
  for (const record of [a, b]) if (record?.id) created.push(record.id);
  const aTimes = timesOf(mineUp);
  const bTimes = timesOf(mateUp);
  run.timings.fromTemplateAuthorWallSeconds = aTimes.wallSeconds;
  run.timings.fromTemplateMateWallSeconds = bTimes.wallSeconds;
  run.timings.bothFromTemplateSeconds = Math.round((Date.now() - began) / 100) / 10;
  const startedOk = run.check("start: two sandboxes start from the template at once: the author's checkout by the template's name alone, a teammate's by naming the environment", mineUp.status === 0 && mateUp.status === 0 && Boolean(a?.id && b?.id) && a!.id !== b!.id && a!.template === NAME && b!.template === NAME, `author exit ${mineUp.status} (${a?.id?.slice(0, 8)}, ${a?.size?.cpu} vCPU), teammate exit ${mateUp.status} (${b?.id?.slice(0, 8)}, ${b?.size?.cpu} vCPU)${mineUp.status ? `; author: ${run.oneLine(mineUp.output.slice(-300))}` : ""}${mateUp.status ? `; teammate: ${run.oneLine(mateUp.output.slice(-300))}` : ""}`);
  if (!startedOk) return;
  // How much of its CPU each new machine was really given while it started: the dev stacker is shared, and a starved
  // machine starts slowly whatever it was started from. Recorded so the timing below can be read for what it is.
  const starved = async (project: string) => {
    const ran = await inside(project, recordOf(project)!, facts).sh(`a=$(head -1 /proc/stat); sleep 4; b=$(head -1 /proc/stat); echo "$a"; echo "$b"; head -1 /proc/pressure/cpu; uptime | sed 's/.*load average: //'; free -m | awk 'NR==2 {print $2}'`, 60_000);
    const [first, second, pressure, load, memory] = ran.output.trim().split("\n");
    const fields = (line?: string) => (line ?? "").trim().split(/\s+/).slice(1).map(Number);
    const delta = fields(second).map((value, index) => value - (fields(first)[index] ?? 0));
    const total = delta.reduce((sum, value) => sum + value, 0) || 1;
    return `steal ${Math.round(((delta[7] ?? 0) / total) * 100)}%, idle ${Math.round(((delta[3] ?? 0) / total) * 100)}% over 4 s; pressure ${/avg10=([\d.]+)/.exec(pressure ?? "")?.[1] ?? "?"}%; load ${load ?? "?"}; ${memory ?? "?"} MB`;
  };
  run.note("cpu the two new sandboxes were given just after they started (author, teammate)", [await starved(author).catch(() => "not read"), await starved(mate.project).catch(() => "not read")]);
  for (const [who, ran, times] of [["author", mineUp, aTimes], ["teammate", mateUp, bTimes]] as const) {
    run.check(`start (${who}): rlocal says it started from the template, on its own fork of the template's data`, new RegExp(`started from template ${NAME} \\(saved .* from sandbox ${original!.id.slice(0, 8)}\\)`).test(ran.output) && /volume db forked from the template's copy of the data, mounted at \/data\/db/.test(ran.output), run.oneLine(ran.output.split("\n").filter(line => /template/.test(line)).join(" ‖ "), 300));
    run.check(`start (${who}): nothing was rebuilt: the builder says "no change, not rebuilt" for web and api`, times.rebuilt.length === 0 && times.notRebuilt.sort().join() === "api,web", `not rebuilt: ${times.notRebuilt.join(", ") || "none"}; rebuilt: ${times.rebuilt.join(", ") || "none"}`);
    // The sandbox holds the workspace (decision workspace-is-the-only-path): a start from a template sends no tree; the workspace is the template's own repository.
    const holds = ran.output.split("\n").find(line => /workspace \S+ is this sandbox's own repository/.test(line)) ?? "";
    run.check(`start (${who}): no tree is sent from this machine: the workspace is the sandbox's own repository, as the template held it`, holds !== "" && /nothing from this machine overwrites it/.test(holds) && !/whole tree/.test(ran.output), run.oneLine(holds || "no such line", 200));
  }
  run.numbers = {
    cold: coldTimes,
    saveSeconds: run.timings.saveSeconds,
    fromTemplateAuthor: aTimes,
    fromTemplateTeammate: bTimes,
    speedupWall: aTimes.wallSeconds ? Math.round((coldTimes.wallSeconds / Math.max(aTimes.wallSeconds, bTimes.wallSeconds)) * 10) / 10 : null,
    measured: "wall seconds of each `rlocal sandbox up` command from this Mac (token already minted); sandboxSeconds is create-to-RUNNING, readySeconds is rlocal up's own `Ready in` inside the sandbox; the two template starts ran at the same time",
  };
  run.check("time: each start from the template is ready in less than half the cold bring-up's time", Math.max(aTimes.wallSeconds, bTimes.wallSeconds) < coldTimes.wallSeconds / 2, `cold ${coldTimes.wallSeconds}s (sandbox ${coldTimes.sandboxSeconds}s + up ${coldTimes.readySeconds}s); from the template ${aTimes.wallSeconds}s and ${bTimes.wallSeconds}s (sandbox ${aTimes.sandboxSeconds}s / ${bTimes.sandboxSeconds}s, up ${aTimes.readySeconds}s / ${bTimes.readySeconds}s)`);

  // ---- 7. what each one holds ----------------------------------------------------------------------
  const want = `${facts.postgres.seed.users!.count}|4|1|${RENAMED.was.toLowerCase()}_2|1`;
  for (const [who, project, record] of [["author", author, a!], ["teammate", mate.project, b!]] as const) {
    const state = await sql(project)(stateSql);
    run.check(`data (${who}): the migration and the marker are there, the row written after the save is not`, state.last === want, `${state.last} (expected ${want})`);
    const now = await images(project);
    run.check(`images (${who}): web and api run the very images built in the original sandbox (same image ids)`, now !== "" && now === builtImages, now);
    const health = httpsGet(`https://${domainOf(record, "api")}/health`);
    const page = httpsGet(`https://${domainOf(record, "web")}/u/${RENAMED.was.toLowerCase()}_2`);
    run.check(`healthy (${who}): the api and the web answer over the sandbox's own HTTPS addresses, and the web shows the renamed account`, health.status === 200 && /"ok":true/.test(health.body) && page.status === 200 && page.body.includes(`@${RENAMED.was.toLowerCase()}_2`), `api /health ${health.status} ${health.body.slice(0, 50)}; web /u/${RENAMED.was.toLowerCase()}_2 ${page.status}`);
    const feed = await feedOf(record);
    const states = (feed?.services ?? []).filter((service: any) => !service.off).map((service: any) => `${service.name}=${service.state}`).join(" ");
    run.check(`feed (${who}): the sandbox's state feed answers over HTTPS and says ready`, feed?.overall === "ready" && /api=\S+/.test(states), `overall ${feed?.overall}; ${states}`);
  }
  const [factsA, factsB] = await Promise.all([readSandbox(a!.id, facts.environmentId), readSandbox(b!.id, facts.environmentId)]);
  const va = factsA?.volumes[0];
  const vb = factsB?.volumes[0];
  run.check("forks: each sandbox holds its own fork, both taken from the template's copy and not from production's volume", Boolean(va && vb) && va!.volumeInstanceId !== vb!.volumeInstanceId && va!.sourceVolumeInstanceId === vb!.sourceVolumeInstanceId && va!.sourceVolumeInstanceId !== environmentVolume, `author fork ${va?.volumeInstanceId.slice(0, 8)} ← ${va?.sourceVolumeInstanceId.slice(0, 8)}; teammate fork ${vb?.volumeInstanceId.slice(0, 8)} ← ${vb?.sourceVolumeInstanceId.slice(0, 8)}; production's volume ${environmentVolume.slice(0, 8)}`);
  const wroteA = await sql(author)(`insert into harness_marker values (10, 'only in the author''s') on conflict do nothing; select string_agg(id::text, ',' order by id) from harness_marker`);
  const wroteB = await sql(mate.project)(`insert into harness_marker values (20, 'only in the teammate''s') on conflict do nothing; delete from handle_renames where user_id = ${RENAMED.id}; select string_agg(id::text, ',' order by id) || '|' || (select count(*) from handle_renames) from harness_marker`);
  const againA = await sql(author)(`select string_agg(id::text, ',' order by id) || '|' || (select count(*) from handle_renames) from harness_marker`);
  run.check("forks: writes diverge: a row and a delete in one are not in the other", wroteA.last === "1,10" && wroteB.last === "1,20|3" && againA.last === "1,10|4", `author ${againA.last}; teammate ${wroteB.last}`);

  // ---- 8. the loop works again: the dev loop, check ----------------------------------------------------
  const check = await cli(author, ["sandbox", "exec", ...where, "check", "--json"], "8-check");
  let checks: Array<{ ok: boolean }> = [];
  try {
    checks = JSON.parse(check.output.slice(check.output.indexOf("["), check.output.lastIndexOf("]") + 1));
  } catch {
    // Reported below.
  }
  run.check("loop (author): rlocal's own wiring check passes inside the sandbox started from the template", checks.length > 0 && checks.every(entry => entry.ok), `${checks.filter(entry => entry.ok).length}/${checks.length} passed`);
  // The sandbox holds the workspace (decision workspace-is-the-only-path): nothing follows the checkout, the daemon in the sandbox watches the workspace.
  run.check("loop (author): the start says the sandbox holds the workspace, not that it follows the checkout", !/Following the working tree/.test(mineUp.output), run.oneLine(mineUp.output.split("\n").find(line => /ollowing|workspace/i.test(line)) ?? "no such line", 160));
  const profile = `https://${domainOf(a, "web")}/u/${RENAMED.was.toLowerCase()}_2`;
  const beforeEdit = httpsGet(profile);
  const editedAt = Date.now();
  const change = await applyChange(author);
  const files = change.files;
  run.check("loop (author): the two edits are made in the sandbox's workspace with railway_read and railway_edit, and both are taken", change.ok, change.said.join(" | "));
  let appliedAfter = 0;
  for (let attempt = 0; attempt < 120 && !appliedAfter; attempt += 1) {
    await sleep(2500);
    if (httpsGet(profile, 10).body.includes(`Was @${RENAMED.was}`)) appliedAfter = Math.round((Date.now() - editedAt) / 100) / 10;
  }
  run.timings.editToLiveSeconds = appliedAfter;
  run.check(`loop (author): an edit made in the sandbox's workspace (${files.join(", ")}) reaches the running services with no command run: the renamed account's profile says what it was called`, !beforeEdit.body.includes("Was @") && appliedAfter > 0, appliedAfter ? `"Was @${RENAMED.was}" on ${profile.replace(/^https:\/\//, "")} ${appliedAfter}s after the files were written, with no command` : "not seen in 300 s");
  const mateProfile = httpsGet(`https://${domainOf(b, "web")}/u/${RENAMED.was.toLowerCase()}_2`);
  run.check("loop: the teammate's sandbox, from the same template, does not have the author's edit", mateProfile.status === 200 && !mateProfile.body.includes("Was @"), `HTTP ${mateProfile.status}`);
  // Let the edit settle, so the feed and the panel show it.
  let feedA: any;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    feedA = await feedOf(a);
    if (feedA?.overall === "ready" && (feedA?.changes?.files ?? 0) >= 2) break;
    await sleep(3000);
  }
  run.check("feed (author): after the edit the feed says ready again and carries the two changed files", feedA?.overall === "ready" && feedA?.changes?.files === 2, `overall ${feedA?.overall}; changes ${JSON.stringify(feedA?.changes ?? null).slice(0, 160)}`);

  // ---- 9. S6: a reviewer opens the panel for the author's sandbox ----------------------------------
  if (!process.argv.includes("--no-review")) {
    // The wiring check, run again on the code that is running now, is what the panel's checks show.
    await cli(author, ["sandbox", "exec", ...where, "check"], "9-check-after-edit");
    await review({ facts, project: author, sandbox: a!, other: b!, files, profilePath: `/u/${RENAMED.was.toLowerCase()}_2`, expectText: `Was @${RENAMED.was}`, template: NAME, framingAllowed: true }).catch(error => run.note("review harness crashed", String(error instanceof Error ? error.stack : error).slice(0, 600)));
  }

  // ---- 10. the template can go; what was started from it stays --------------------------------------
  const removed = await cli(author, ["sandbox", "templates", ...where, "--delete", NAME], "10-delete-template");
  templateSaved = !(removed.status === 0);
  await sleep(15_000);
  const afterDelete = await sql(author)(stateSql);
  const healthAfter = httpsGet(`https://${domainOf(a, "api")}/health`);
  run.check("delete: the template is deleted, and a sandbox started from it keeps its data and keeps answering", removed.status === 0 && !(await listTemplates(facts.environmentId)).some(entry => entry.name === NAME) && afterDelete.last === `${facts.postgres.seed.users!.count}|4|1|${RENAMED.was.toLowerCase()}_2|1,10` && healthAfter.status === 200, `exit ${removed.status}; ${afterDelete.last}; /health ${healthAfter.status}`);

  const source = await verifySourceRetried();
  run.check("production: the fixture's rows are what was recorded (counts and checksums), after a migration, two forks' writes and a template", source.ok, source.detail);
  run.check("working tree: the author's checkout is untouched (the edit was made in the sandbox's workspace)", dirty(author).length === 0, dirty(author).join(", ") || "clean");
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  if (staged && !run.keep) {
    if (templateSaved) await deleteTemplate(staged.facts.environmentId, NAME).catch(() => {});
    if (mate) {
      try {
        stopFollowing(join(mate.project, ".railway", "local"), { target: "raildev" } as never);
      } catch {
        // No follower.
      }
    }
    const left = await listTemplates(staged.facts.environmentId).catch(() => undefined);
    run.check("cleanup: no template of this run is left in the environment", left !== undefined && !left.some(entry => entry.name === NAME), left ? `${left.length} template(s) there` : "could not list");
  }
  await cleanup(run, staged, undefined, created);
  if (mate && !run.keep) rmSync(mate.temp, { recursive: true, force: true, maxRetries: 3 });
  // Belt and braces: anything this run created that the API still lists.
  if (staged && !run.keep) for (const id of created) await destroySandbox(id, staged.facts.environmentId).catch(() => {});
}
run.finish({ loop: "S7 Template (API level, no LLM), then S6 Review staged on its sandbox", template: NAME, slice: SLICE }, crashed);
