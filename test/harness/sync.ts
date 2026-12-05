import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Project, REPO, Report, seconds, until } from "./lib.ts";

// The running environment follows the working tree by itself.
//
// Local suite (`syncSuite`): the toy demo comes up once with `rlocal up`, and
// from then on this file only edits files and looks: no further command
// applies anything. Sandbox suite (`syncRaildevSuite`): the same, with the
// working tree here and the stack inside a raildev sandbox, asserted over the
// sandbox's HTTPS domain from this machine and by exec inside.
//
//   node test/harness/sync.ts                     -> test/reports/sync.json
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node test/harness/sync.ts --target raildev
//                                                 -> test/reports/sync-raildev.json
//   node test/run.ts --suite sync                 (the local suite, in the house runner)
//
// Every latency below is measured from the moment the file is written here.

interface Follow {
  pid: number;
  state: string;
  applies: number;
  unchanged: number;
  watching: string[];
  alive?: boolean;
  stoppedBecause?: string;
  lastGoodAt?: string;
  last?: { at: string; ok: boolean; ms: number; what: string; files: string[]; error?: string; summary?: string; applied?: { kind: string; added: string[]; removed: string[]; rebuilt: string[]; restarted: string[] }; sync?: { sent: number; removed: number; bytes: number; ms: number } };
}

interface Event {
  stage: string;
  service?: string;
  run: string;
  skipped?: boolean;
  cached?: boolean;
  restamped?: string;
  ok?: boolean;
  ms?: number;
}

export const timings: Record<string, number | string> = {};
const took = (name: string, ms: number): string => {
  timings[name] = Math.round(ms);
  return seconds(ms);
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Follower processes whose project root is `dir` (their options travel base64-encoded in argv). */
function followersOf(dir: string): number[] {
  const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
  const found: number[] = [];
  for (const line of ps.split("\n")) {
    const match = /^\s*(\d+)\s.*watch\.ts --follow (\S+)/.exec(line);
    if (!match) continue;
    try {
      if ((JSON.parse(Buffer.from(match[2]!, "base64").toString()) as { root: string }).root === dir) found.push(Number(match[1]));
    } catch {}
  }
  return found;
}

const edit = (file: string, change: (text: string) => string): void => {
  const before = readFileSync(file, "utf8");
  const after = change(before);
  if (after === before) throw new Error(`the edit to ${file} changed nothing: the fixture is not what this suite expects`);
  writeFileSync(file, after);
};

export async function syncSuite(report: Report): Promise<void> {
  const instance = `sync${process.pid.toString(36)}`;
  const project = new Project("demo", instance, join(REPO, "demo"));
  project.follow = true;
  const iac = project.path(".railway", "railway.ts");
  const followFile = project.path(".railway", "local", "follow.json");
  const follow = (): Follow | undefined => {
    try {
      return JSON.parse(readFileSync(followFile, "utf8")) as Follow;
    } catch {
      return undefined;
    }
  };
  const events = (): Event[] => {
    try {
      return readFileSync(project.path(".railway", "local", "events.ndjson"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Event);
    } catch {
      return [];
    }
  };
  const ids = () => Object.fromEntries(Object.entries(project.containers(false)).map(([name, row]) => [name.replace(`${project.slug()}-`, ""), row.id]));
  const same = (before: Record<string, string>, after: Record<string, string>, names: string[]) => names.every(name => before[name] && before[name] === after[name]);
  const envOf = (container: string) => spawnSync("docker", ["exec", `${project.slug()}-${container}`, "env"], { encoding: "utf8" }).stdout ?? "";
  const health = async () => (await project.http("api", "/health").catch(() => ({ status: 0, text: "" }))) as { status: number; text: string };
  const migrations = async (): Promise<number> => (await project.http("api", "/api/status").catch(() => ({ json: undefined }))).json?.migrations?.runs ?? -1;
  const buildLog = project.path(".railway", "local", "build", "api.log");
  /** Waits for the follower to have finished its `count`-th apply. */
  const applied = (count: number, timeoutMs = 240_000) => until(follow, status => Boolean(status && status.applies >= count && status.state === "watching"), timeoutMs, 100);
  const UNRELATED = ["db-1", "cache-1", "railway-storage-1", "railway-router-1"];

  try {
    report.suite("sync: rlocal up leaves the project followed");
    const first = project.cli("up", "--without", "worker,hello,heartbeat");
    if (!report.check("rlocal up exits 0 (web, api, db, cache, uploads)", first.status === 0, took("local.firstUp", first.ms))) {
      console.log(first.out.split("\n").slice(-25).join("\n"));
      return;
    }
    report.check("up says it is now following, with no flag given", /Following the project: an edit to the IaC file or a service's source is applied as you save/.test(first.out), "last line of up");
    const started = await until(follow, status => status?.state === "watching", 15_000, 100);
    report.check("a follower process is running, detached from the command that started it", Boolean(started && alive(started.pid)), `pid ${started?.pid}, watching ${started?.watching.join(", ")}`);
    report.check("it watches the IaC directory and each service's source, nothing else", JSON.stringify(started?.watching) === JSON.stringify([".railway", "apps/api", "apps/web", "apps/worker"]), started?.watching.join(", "));
    const again = project.cli("up");
    report.check("a second up leaves that one follower in place: exactly one per project", again.status === 0 && /Still following/.test(again.out) && followersOf(project.dir).length === 1 && follow()?.pid === started?.pid, `${followersOf(project.dir).length} follower process(es), ${took("local.noChangeUp", again.ms)} for an up with nothing to do`);
    report.check("that up built nothing: the services' build inputs are unchanged", /api\s+railpack\s+no change, not rebuilt/.test(again.out) && /web\s+railpack\s+no change, not rebuilt/.test(again.out), "api, web: no change, not rebuilt");
    let applies = follow()!.applies;

    // ---- (a) a variable ----------------------------------------------------------
    report.suite("sync (a): a variable added in the IaC file");
    let before = ids();
    const logBefore = statSync(buildLog).mtimeMs;
    const runsBefore = await migrations();
    let at = performance.now();
    edit(iac, text => text.replace("PAYMENTS_API_KEY: preserve(),", 'PAYMENTS_API_KEY: preserve(),\n      SYNC_PROBE: "one",'));
    const has = await until(() => envOf("api-1"), env => /^SYNC_PROBE=one$/m.test(env), 120_000, 150);
    const variableMs = performance.now() - at;
    report.check("the api has the variable, with no command run", /^SYNC_PROBE=one$/m.test(has), `SYNC_PROBE=one in the api's environment ${took("local.variable.visible", variableMs)} after the save`);
    let status = await applied((applies += 1));
    timings["local.variable.applied"] = status?.last?.ms ?? -1;
    let run = events();
    const built = run.find(event => event.stage === "built" && event.service === "api");
    report.check("no build ran: the event says so, and there is no building stage", Boolean(built?.skipped) && !run.some(event => event.stage === "building"), `built api skipped=${built?.skipped}; stages: ${[...new Set(run.map(event => event.stage))].join(" ")}`);
    report.check("the build log was not touched", statSync(buildLog).mtimeMs === logBefore, "build/api.log has the modification time it had");
    report.check("the follower classified it: variables only, api restarted without a rebuild", status?.last?.ok === true && status.last.applied?.kind === "variables" && JSON.stringify(status.last.applied.restarted) === '["api"]' && status.last.applied.rebuilt.length === 0, `${status?.last?.summary} (${seconds(status?.last?.ms ?? 0)} from first event to done)`);
    report.check("far below the 43 s the same edit took before (a rebuild)", variableMs < 20_000, `${seconds(variableMs)} now; 43.4 s measured before the fix on this machine today`);
    let after = ids();
    report.check("db, cache, bucket storage and router are the same containers", same(before, after, UNRELATED), UNRELATED.map(name => `${name} ${after[name]}`).join(", "));
    report.check("web was not touched either", same(before, after, ["web-1"]), `web-1 ${after["web-1"]}`);
    report.check("the api's containers were replaced (a new deployment), both replicas", before["api-1"] !== after["api-1"] && before["api-2"] !== after["api-2"] && /^SYNC_PROBE=one$/m.test(envOf("api-2")), "api-1, api-2");
    const runsAfter = await until(migrations, runs => runs > runsBefore, 10_000);
    report.check("its pre-deploy command ran again, as Railway does for a new deployment", runsAfter === runsBefore + 1, `migration runs ${runsBefore} -> ${runsAfter}`);

    // ---- settings: start command, replicas -------------------------------------------
    report.suite("sync: a start command and a replica count");
    before = ids();
    at = performance.now();
    edit(iac, text => text.replace('start: "bun run src/index.ts"', 'start: "bun run ./src/index.ts"'));
    status = await applied((applies += 1));
    run = events();
    const stamped = run.find(event => event.stage === "built" && event.service === "api");
    const command = spawnSync("docker", ["inspect", `${project.slug()}-api-1`, "--format", "{{json .Config.Cmd}}"], { encoding: "utf8" }).stdout.trim();
    report.check("a new start command restarts the api on the layers it had: no build", status?.last?.ok === true && Boolean(stamped?.skipped) && stamped?.restamped === "start command" && !run.some(event => event.stage === "building") && command.includes("./src/index.ts") && statSync(buildLog).mtimeMs === logBefore, `${command} after ${took("local.startCommand.applied", status?.last?.ms ?? 0)}`);
    after = ids();
    report.check("nothing else was touched", same(before, after, [...UNRELATED, "web-1"]) && (await health()).status === 200, "db, cache, storage, router, web unchanged; /health 200");

    before = ids();
    const runsBeforeScale = await migrations();
    edit(iac, text => text.replace('replicas: { "us-west2": 2, "europe-west4": 1 },', "replicas: 1,"));
    status = await applied((applies += 1));
    run = events();
    after = ids();
    const runsAfterScale = await until(migrations, runs => runs > runsBeforeScale, 10_000);
    report.check("a new replica count is applied with no build", status?.last?.ok === true && status.last.applied?.kind === "settings" && !run.some(event => event.stage === "building") && Boolean(after["api-1"]) && !after["api-2"] && statSync(buildLog).mtimeMs === logBefore, `${status?.last?.summary}; one api container; ${took("local.replicas.applied", status?.last?.ms ?? 0)}`);
    report.check("it is a new deployment of the api (Railway redeploys for it, Compose replaces the container): pre-deploy ran once", runsAfterScale === runsBeforeScale + 1 && after["api-1"] !== before["api-1"], `migration runs ${runsBeforeScale} -> ${runsAfterScale}`);
    report.check("nothing else was touched", same(before, after, [...UNRELATED, "web-1"]), "db, cache, storage, router, web unchanged");

    // ---- (b) source ------------------------------------------------------------------
    report.suite("sync (b): a line of the api's source");
    before = ids();
    at = performance.now();
    edit(project.path("apps", "api", "src", "index.ts"), text => text.replace('return new Response("ok");', 'return new Response("ok v2");'));
    const served = await until(health, response => response.text === "ok v2", 300_000, 150);
    const sourceMs = performance.now() - at;
    report.check("the new response is served, with no command run", served.text === "ok v2", `GET /health -> "${served.text}" ${took("local.source.visible", sourceMs)} after the save`);
    status = await applied((applies += 1));
    timings["local.source.applied"] = status?.last?.ms ?? -1;
    run = events();
    const apiBuilt = run.find(event => event.stage === "built" && event.service === "api");
    const webBuilt = run.find(event => event.stage === "built" && event.service === "web");
    timings["local.source.build"] = apiBuilt?.ms ?? -1;
    report.check("only the api was rebuilt: web's build was skipped", Boolean(apiBuilt && !apiBuilt.skipped && !apiBuilt.cached) && Boolean(webBuilt?.skipped) && JSON.stringify(run.filter(event => event.stage === "building").map(event => event.service)) === '["api"]', `api built in ${seconds(apiBuilt?.ms ?? 0)}, web skipped`);
    report.check("the follower classified it: source, api rebuilt", status?.last?.applied?.kind === "source" && JSON.stringify(status.last.applied.rebuilt) === '["api"]', `${status?.last?.what} -> ${status?.last?.summary}`);
    after = ids();
    report.check("db, cache, storage, router and web are the same containers", same(before, after, [...UNRELATED, "web-1"]) && before["api-1"] !== after["api-1"], "only api-1 was replaced");
    timings["local.source.beyondBuild"] = Math.round(sourceMs - (apiBuilt?.ms ?? 0));

    // ---- (c) structure -------------------------------------------------------------------
    report.suite("sync (c): a service added to the IaC file, then removed");
    before = ids();
    at = performance.now();
    edit(iac, text => text.replace('import { bucket,', 'import { image, bucket,').replace("  return project(", '  const extra = service("extra", { source: image("busybox:1.36"), start: "sleep 3600" });\n\n  return project(').replace("resources: [web,", "resources: [extra, web,"));
    const appeared = await until(ids, rows => Boolean(rows["extra-1"]), 180_000, 150);
    report.check("the new service is running, with no command run", Boolean(appeared["extra-1"]), `extra-1 ${appeared["extra-1"]} ${took("local.add.visible", performance.now() - at)} after the save`);
    status = await applied((applies += 1));
    after = ids();
    report.check("the follower classified it: structure, extra added; nothing rebuilt or replaced", status?.last?.applied?.kind === "structure" && JSON.stringify(status.last.applied.added) === '["extra"]' && same(before, after, [...UNRELATED, "web-1", "api-1"]) && !events().some(event => event.stage === "building"), `${status?.last?.summary}`);
    at = performance.now();
    edit(iac, text => text.replace('  const extra = service("extra", { source: image("busybox:1.36"), start: "sleep 3600" });\n\n', "").replace("resources: [extra, web,", "resources: [web,"));
    const gone = await until(ids, rows => !rows["extra-1"], 120_000, 150);
    report.check("removed from the file, it is gone", !gone["extra-1"], `${took("local.remove.visible", performance.now() - at)} after the save`);
    status = await applied((applies += 1));
    after = ids();
    report.check("the follower classified it: structure, extra removed; the others untouched", status?.last?.applied?.kind === "structure" && JSON.stringify(status.last.applied.removed) === '["extra"]' && same(before, after, [...UNRELATED, "web-1", "api-1"]), `${status?.last?.summary}`);

    // ---- (d) a file that does not evaluate -----------------------------------------------
    report.suite("sync (d): a syntax error in the IaC file");
    before = ids();
    const good = readFileSync(iac, "utf8");
    at = performance.now();
    writeFileSync(iac, `${good}\n}}} this is not typescript\n`);
    status = await applied((applies += 1), 60_000);
    report.check("the failure is reported, with the evaluator's own error", status?.last?.ok === false && /Could not evaluate .*railway\.ts/.test(status.last.error ?? ""), `${(status?.last?.error ?? "").split("\n").slice(0, 2).join(" | ").slice(0, 150)} (${took("local.syntaxError.reported", status?.last?.ms ?? 0)})`);
    after = ids();
    report.check("the last good version is still serving, in the same containers", (await health()).text === "ok v2" && same(before, after, [...UNRELATED, "web-1", "api-1"]), 'GET /health -> "ok v2"; no container replaced');
    report.check("the follower is still running", Boolean(status && alive(status.pid) && follow()?.state === "watching"), `pid ${status?.pid}`);
    const told = project.cli("status");
    report.check("rlocal status says the change failed and what is still serving", /Last change FAILED .*Could not evaluate/.test(told.out) && /Still serving the last good version/.test(told.out), told.out.split("\n").filter(line => /FAILED|Still serving/.test(line)).map(line => line.trim().slice(0, 90)).join(" | "));
    at = performance.now();
    writeFileSync(iac, good.replace('SYNC_PROBE: "one"', 'SYNC_PROBE: "two"'));
    const recovered = await until(() => envOf("api-1"), env => /^SYNC_PROBE=two$/m.test(env), 120_000, 150);
    status = await applied((applies += 1));
    report.check("fixed, it recovers: the next save is applied", /^SYNC_PROBE=two$/m.test(recovered) && status?.last?.ok === true, `SYNC_PROBE=two ${took("local.recover.visible", performance.now() - at)} after the fix`);

    // ---- (e) a burst ---------------------------------------------------------------------
    report.suite("sync (e): a burst of twenty saves");
    at = performance.now();
    for (let save = 1; save <= 20; save += 1) {
      writeFileSync(iac, readFileSync(iac, "utf8").replace(/SYNC_PROBE: "[^"]*"/, `SYNC_PROBE: "burst-${save}"`));
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const burst = await until(() => envOf("api-1"), env => /^SYNC_PROBE=burst-20$/m.test(env), 120_000, 150);
    status = await applied(applies + 1);
    // Give a second, wrong, apply the time to show itself.
    await new Promise(resolve => setTimeout(resolve, 3000));
    const final = follow();
    report.check("twenty saves were one apply, of the last content", /^SYNC_PROBE=burst-20$/m.test(burst) && final?.applies === applies + 1 && final.state === "watching", `applies ${applies} -> ${final?.applies}; SYNC_PROBE=burst-20 ${took("local.burst.visible", performance.now() - at)} after the first save`);
    applies = final?.applies ?? applies;
    const idle = follow()!;
    writeFileSync(iac, readFileSync(iac, "utf8"));
    writeFileSync(project.path("README.md"), "not part of any service\n");
    await new Promise(resolve => setTimeout(resolve, 2500));
    report.check("a save that changes nothing, and a file no service is made from, apply nothing", follow()?.applies === applies && (follow()?.unchanged ?? 0) > idle.unchanged, `applies still ${applies}; bursts with nothing to apply ${idle.unchanged} -> ${follow()?.unchanged}`);

    // ---- (f) status and down ---------------------------------------------------------------
    report.suite("sync (f): status says following; down stops it");
    const text = project.cli("status");
    report.check("rlocal status says it is following, and what it applied last", /Following \.railway, apps\/api, apps\/web, apps\/worker into this machine/.test(text.out) && /Last change applied .* -> api restarted, no rebuild/.test(text.out), text.out.split("\n").filter(line => /Following|Last change/.test(line)).map(line => line.trim()).join(" | "));
    const json = JSON.parse(project.cli("status", "--json").out) as { following: Follow | null };
    report.check("status --json carries the same", json.following?.alive === true && json.following.applies === applies && json.following.last?.ok === true, `following.alive, applies ${json.following?.applies}`);
    const pid = follow()!.pid;
    const down = project.cli("down");
    const stopped = await until(() => alive(pid), running => !running, 5000, 100);
    report.check("rlocal down stops the follower", down.status === 0 && !stopped && follow()?.state === "stopped" && follow()?.stoppedBecause === "rlocal down", `pid ${pid} gone; recorded: ${follow()?.stoppedBecause}`);
    report.check("no follower process is left for this project", followersOf(project.dir).length === 0, `${followersOf(project.dir).length} process(es)`);
    writeFileSync(iac, readFileSync(iac, "utf8").replace(/SYNC_PROBE: "[^"]*"/, 'SYNC_PROBE: "after-down"'));
    await new Promise(resolve => setTimeout(resolve, 2500));
    report.check("an edit after down starts nothing", Object.keys(project.containers(false)).length === 0, "0 containers running");
    const quiet = project.cli("up", "--no-watch", "--without", "worker,hello,heartbeat");
    report.check("up --no-watch brings it back without a follower", quiet.status === 0 && !/Following/.test(quiet.out) && followersOf(project.dir).length === 0 && /^SYNC_PROBE=after-down$/m.test(envOf("api-1")), `exit ${quiet.status}, 0 followers`);
    report.check("timings", true, JSON.stringify(Object.fromEntries(Object.entries(timings).filter(([name]) => name.startsWith("local.")))));
  } finally {
    // What the follower itself wrote, kept beside the report.
    try {
      writeFileSync(join(REPO, "test", "reports", "sync-follow.log"), readFileSync(project.path(".railway", "local", "follow.log"), "utf8"));
    } catch {}
    project.destroy();
    for (const pid of followersOf(project.dir)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}

// ---- the same, into a raildev sandbox ---------------------------------------------------

interface Saved {
  id: string;
  project: string;
  environment: string;
  domains: Record<string, string>;
  ledger?: string;
  size?: { cpu: number; memoryMb: number };
}

const curl = (args: string[]): Promise<string> => new Promise(resolve => execFile("curl", ["-s", "-m", "8", ...args], { encoding: "utf8" }, (_error, stdout) => resolve(stdout ?? "")));

export async function syncRaildevSuite(report: Report): Promise<void> {
  report.suite("sync, raildev: prerequisites");
  if (!process.env.RLOCAL_RAILDEV_TOKEN) {
    const root = process.env.RLOCAL_RAILDEV_ROOT;
    if (!root) {
      report.check("a raildev token is available", false, "set RLOCAL_RAILDEV_ROOT to the monorepo checkout, or RLOCAL_RAILDEV_TOKEN");
      return;
    }
    const minted = spawnSync("raildev", ["token", "--expires", "2h"], { cwd: root, encoding: "utf8" });
    const token = minted.stdout?.trim() ?? "";
    if (!report.check("raildev token mints a token for the dev user", minted.status === 0 && /^\S+$/.test(token), minted.status === 0 ? "held in memory, expires in 2h" : (minted.stderr ?? "").trim().split("\n").slice(-1)[0])) return;
    process.env.RLOCAL_RAILDEV_TOKEN = token;
  }
  process.env.RLOCAL_SANDBOX_TARGET = "raildev";
  const secret = process.env.RLOCAL_RAILDEV_TOKEN;
  const project = new Project("demo", `syncrd${process.pid.toString(36)}`, join(REPO, "demo"));
  project.follow = true;
  const log = join(REPO, "test", "reports", "sync-raildev.log");
  writeFileSync(log, "");
  const run = (...args: string[]) => {
    const ran = project.cli("sandbox", ...args);
    ran.out = ran.out.replaceAll(secret, "<token>");
    writeFileSync(log, `\n$ rlocal sandbox ${args.join(" ")}   (exit ${ran.status}, ${seconds(ran.ms)})\n${ran.out}`, { flag: "a" });
    return ran;
  };
  const sh = (command: string) => run("sh", command);
  const savedFile = project.path(".railway", "local", "sandbox.raildev.json");
  const saved = () => JSON.parse(readFileSync(savedFile, "utf8")) as Saved;
  const followFile = project.path(".railway", "local", "follow.sandbox-raildev.json");
  const follow = (): Follow | undefined => {
    try {
      return JSON.parse(readFileSync(followFile, "utf8")) as Follow;
    } catch {
      return undefined;
    }
  };
  const applied = (count: number, timeoutMs = 600_000) => until(follow, status => Boolean(status && status.applies >= count && status.state === "watching"), timeoutMs, 100);
  const iac = project.path(".railway", "railway.ts");
  let ledgerPath: string | undefined;

  try {
    report.suite("sync, raildev: rlocal sandbox up leaves the sandbox following this working tree");
    // A secret file in the working tree, to prove it never travels with a change.
    writeFileSync(project.path("apps", "api", ".env"), "NEVER_SHIPPED=by-the-follower\n");
    const up = run("up", "--idle-minutes", "60", "--only", "api");
    if (existsSync(savedFile)) ledgerPath = saved().ledger;
    if (!report.check("rlocal sandbox up exits 0 (api, db, cache, uploads)", up.status === 0, `${took("raildev.firstUp", up.ms)}; output in test/reports/sync-raildev.log`)) {
      console.log(up.out.split("\n").slice(-25).join("\n"));
      return;
    }
    const { domains, size } = saved();
    report.check("the sandbox is the size asked for", (size?.cpu ?? 0) >= 4, `${size?.cpu} vCPU / ${Math.round((size?.memoryMb ?? 0) / 1024)} GB`);
    report.check("up says the working tree is now followed into the sandbox", /Following the working tree: an edit here is synced into the sandbox and applied there/.test(up.out), "last line of sandbox up");
    const started = await until(follow, status => status?.state === "watching", 60_000, 200);
    report.check("a follower runs on this machine, outside the sandbox", Boolean(started && alive(started.pid)) && followersOf(project.dir).length === 1, `pid ${started?.pid}, watching ${started?.watching.join(", ")}`);
    const api = domains.api!.split("@")[0]!;
    const canvas = domains.canvas!.split("@")[0]!;
    const outside = async () => curl([`https://${api}/health`]);
    const feed = async (): Promise<{ phase?: string; overall?: string; services?: Array<{ name: string; state: string; build?: { state: string; stage?: string } }> }> => {
      try {
        return JSON.parse(await curl([`https://${canvas}/_rlocal/state.json`]));
      } catch {
        return {};
      }
    };
    report.check("the api answers on its HTTPS domain from this machine", (await until(outside, text => text === "ok", 60_000, 500)) === "ok", `https://${api}/health -> ok`);
    report.check("the state feed is served on the canvas domain", (await feed()).phase === "up", `https://${canvas}/_rlocal/state.json phase up`);
    // Inside the sandbox the project runs without an instance name: its containers are launchpad-<service>-<n>.
    const slug = "launchpad";
    const inside = (command: string) => sh(command).out.trim();
    const containerIds = () => Object.fromEntries(inside(`docker ps --format '{{.Names}} {{.ID}}'`).split("\n").filter(line => line.startsWith(slug)).map(line => line.replace(`${slug}-`, "").split(" ") as [string, string]));
    // Watches the feed from here, over HTTPS, the whole time: what a panel beside the agent would have drawn.
    const seen: string[] = [];
    let watchingFeed = true;
    const feedLoop = (async () => {
      while (watchingFeed) {
        const doc = await feed();
        const service = doc.services?.find(candidate => candidate.name === "api");
        const mark = `${doc.phase ?? "?"}/${service?.state ?? "?"}${service?.build ? `/build:${service.build.state}` : ""}`;
        if (doc.phase && seen[seen.length - 1] !== mark) seen.push(mark);
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    })();
    let applies = follow()!.applies;

    // ---- (a) a variable ----------------------------------------------------------
    report.suite("sync, raildev (a): a variable added in the IaC file, outside");
    const before = containerIds();
    const logBefore = inside(`stat -c %Y .railway/local/build/api.log`).split("\n").pop();
    seen.length = 0;
    let at = performance.now();
    edit(iac, text => text.replace("PAYMENTS_API_KEY: preserve(),", 'PAYMENTS_API_KEY: preserve(),\n      SYNC_PROBE: "one",'));
    let status = await applied((applies += 1));
    const variableMs = performance.now() - at;
    timings["raildev.variable.applied"] = status?.last?.ms ?? -1;
    timings["raildev.variable.synced"] = status?.last?.sync?.ms ?? -1;
    report.check("the follower sent one file and applied it in the sandbox, in one exec", status?.last?.ok === true && status.last.sync?.sent === 1 && status.last.sync.removed === 0, `${status?.last?.sync?.sent} file, ${status?.last?.sync?.bytes} bytes, in the sandbox after ${seconds(status?.last?.sync?.ms ?? 0)}; applied ${took("raildev.variable.total", variableMs)} after the save`);
    report.check("classified as variables only: api restarted, nothing rebuilt", status?.last?.applied?.kind === "variables" && JSON.stringify(status.last.applied.restarted) === '["api"]' && status.last.applied.rebuilt.length === 0, `${status?.last?.summary}`);
    const env = inside(`docker exec ${slug}-api-1 env | grep -c '^SYNC_PROBE=one$'`);
    report.check("inside the sandbox, the api has the variable", env.split("\n").pop() === "1", "SYNC_PROBE=one in the api container, read by exec");
    const builtEvent = inside(`grep '"stage":"built"' .railway/local/events.ndjson | grep '"service":"api"' | tail -1`);
    report.check("inside the sandbox, no build ran: skipped event, no building stage, build log untouched", /"skipped":true/.test(builtEvent) && inside(`grep -c '"stage":"building"' .railway/local/events.ndjson`).split("\n").pop() === "0" && inside(`stat -c %Y .railway/local/build/api.log`).split("\n").pop() === logBefore, "events.ndjson and build/api.log, read by exec");
    const after = containerIds();
    report.check("db, cache, storage and router are the same containers", ["db-1", "cache-1", "railway-storage-1", "railway-router-1"].every(name => before[name] && before[name] === after[name]) && before["api-1"] !== after["api-1"], Object.entries(after).map(([name, id]) => `${name} ${id}`).join(", "));
    report.check("the api still answers on its HTTPS domain", (await until(outside, text => text === "ok", 30_000, 500)) === "ok", `https://${api}/health -> ok`);
    // The feed is refreshed every 2.5 s inside the sandbox and read every 0.4 s here: give the last state time to arrive.
    const settled = () => until(() => seen[seen.length - 1] ?? "", mark => mark.startsWith("up/"), 20_000, 200);
    await settled();
    report.check("the feed showed the restart over HTTPS while it happened", seen.some(mark => mark.startsWith("starting/")) && seen[seen.length - 1]!.startsWith("up/"), seen.join(" -> "));
    report.check("an IaC variable edit is applied within seconds", variableMs < 30_000, `${seconds(variableMs)} from save to applied`);

    // ---- (b) source ------------------------------------------------------------------
    report.suite("sync, raildev (b): a line of the api's source, outside");
    seen.length = 0;
    at = performance.now();
    edit(project.path("apps", "api", "src", "index.ts"), text => text.replace('return new Response("ok");', 'return new Response("ok v2");'));
    const served = await until(outside, text => text === "ok v2", 900_000, 400);
    const sourceMs = performance.now() - at;
    report.check("the new response is served on the sandbox's HTTPS domain, with no command run", served === "ok v2", `https://${api}/health -> "${served}" ${took("raildev.source.visible", sourceMs)} after the save`);
    status = await applied((applies += 1));
    timings["raildev.source.applied"] = status?.last?.ms ?? -1;
    timings["raildev.source.synced"] = status?.last?.sync?.ms ?? -1;
    const buildMs = Number(/"ms":(\d+)/.exec(inside(`grep '"stage":"built"' .railway/local/events.ndjson | grep '"service":"api"' | tail -1`))?.[1] ?? -1);
    timings["raildev.source.build"] = buildMs;
    timings["raildev.source.beyondBuild"] = Math.round(sourceMs - buildMs);
    report.check("classified as source: api rebuilt, one file sent", status?.last?.ok === true && status.last.applied?.kind === "source" && JSON.stringify(status.last.applied.rebuilt) === '["api"]' && status.last.sync?.sent === 1, `${status?.last?.summary}; the build itself took ${seconds(buildMs)}, everything else ${seconds(sourceMs - buildMs)}`);
    const insideHealth = inside(`curl -s -m 10 -H 'Host: ${api}' http://127.0.0.1:${domains.api!.split("@")[1]}/health`);
    report.check("inside the sandbox, through its router, the same", insideHealth.split("\n").pop() === "ok v2", `"${insideHealth.split("\n").pop()}"`);
    await settled();
    report.check("the feed showed the build stages over HTTPS while it happened: building, starting, up", seen.some(mark => /^building\/.*build:building/.test(mark)) && seen.some(mark => mark.startsWith("starting/")) && seen[seen.length - 1]!.startsWith("up/"), seen.join(" -> "));
    const secretInside = inside(`ls -a apps/api | grep -c '^\\.env$'; cat apps/api/.env 2>/dev/null | wc -c`);
    report.check("the follower's sync did not send the secret file beside the source it sent", (status?.last?.files ?? []).every(file => !file.endsWith(".env")), `sent: ${status?.last?.files.join(", ")} (apps/api/.env in the sandbox: ${secretInside.split("\n").join(" / ")}, from sandbox up's first whole-tree upload)`);

    // ---- (d) a file that does not evaluate -----------------------------------------------
    report.suite("sync, raildev (d): a syntax error in the IaC file, outside");
    const good = readFileSync(iac, "utf8");
    at = performance.now();
    writeFileSync(iac, `${good}\n}}} this is not typescript\n`);
    status = await applied((applies += 1), 120_000);
    report.check("the failure comes back from the sandbox, with the evaluator's own error", status?.last?.ok === false && /Could not evaluate/.test(status.last.error ?? ""), `${(status?.last?.error ?? "").split("\n").slice(0, 2).join(" | ").slice(0, 140)} (${took("raildev.syntaxError.reported", performance.now() - at)})`);
    report.check("the last good version is still serving on the HTTPS domain", (await outside()) === "ok v2", `https://${api}/health -> "ok v2"`);
    report.check("the follower is still running", Boolean(status && alive(status.pid)), `pid ${status?.pid}`);
    const told = run("status");
    report.check("rlocal sandbox status says the change failed and what is still serving", /Last change FAILED/.test(told.out) && /Still serving the last good version/.test(told.out), told.out.split("\n").filter(line => /Following|FAILED|Still serving/.test(line)).map(line => line.trim().slice(0, 80)).join(" | "));
    at = performance.now();
    writeFileSync(iac, good.replace('SYNC_PROBE: "one"', 'SYNC_PROBE: "two"'));
    status = await applied((applies += 1));
    const recovered = inside(`docker exec ${slug}-api-1 env | grep -c '^SYNC_PROBE=two$'`);
    report.check("fixed, it recovers: the next save is applied in the sandbox", status?.last?.ok === true && recovered.split("\n").pop() === "1", `SYNC_PROBE=two ${took("raildev.recover.applied", performance.now() - at)} after the fix`);
    report.check("a deleted file is deleted in the sandbox too", await (async () => {
      writeFileSync(project.path("apps", "api", "src", "scratch.ts"), "export const scratch = 1;\n");
      await applied((applies += 1));
      const there = inside(`ls apps/api/src | grep -c '^scratch.ts$'`).split("\n").pop() === "1";
      rmSync(project.path("apps", "api", "src", "scratch.ts"));
      const removed = await applied((applies += 1));
      return there && removed?.last?.sync?.removed === 1 && inside(`ls apps/api/src | grep -c '^scratch.ts$'`).split("\n").pop() === "0";
    })(), "apps/api/src/scratch.ts: created, synced, deleted, gone");
    watchingFeed = false;
    await feedLoop;
    report.check("timings", true, JSON.stringify(Object.fromEntries(Object.entries(timings).filter(([name]) => name.startsWith("raildev.")))));
  } finally {
    report.suite("sync, raildev: cleanup");
    const pid = follow()?.pid;
    try {
      writeFileSync(join(REPO, "test", "reports", "sync-raildev-follow.log"), readFileSync(project.path(".railway", "local", "follow.sandbox-raildev.log"), "utf8").replaceAll(secret, "<token>"));
    } catch {}
    if (existsSync(savedFile)) {
      const destroyed = run("destroy");
      report.check("rlocal sandbox destroy exits 0", destroyed.status === 0, destroyed.out.trim().split("\n").pop());
      report.check("destroy stopped the follower: no process is left", (!pid || !alive(pid)) && followersOf(project.dir).length === 0, `pid ${pid} gone; recorded: ${follow()?.stoppedBecause}`);
      const entry = ledgerPath ? (JSON.parse(readFileSync(ledgerPath, "utf8")) as { status: string }) : undefined;
      report.check("the ledger records the sandbox and its project as cleaned up", entry?.status === "cleaned", `${entry?.status}: ${ledgerPath}`);
      if (entry?.status === "cleaned") rmSync(project.dir, { recursive: true, force: true });
    } else {
      report.check("nothing was created, so nothing to clean up", true, "no sandbox.raildev.json");
    }
    for (const left of followersOf(project.dir)) {
      try {
        process.kill(left, "SIGKILL");
      } catch {}
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const raildev = process.argv.includes("--target") && process.argv[process.argv.indexOf("--target") + 1] === "raildev";
  const name = raildev ? "sync-raildev" : "sync";
  const report = new Report(name);
  try {
    await (raildev ? syncRaildevSuite(report) : syncSuite(report));
  } catch (error) {
    report.check("suite ran to the end", false, error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 3).join(" | ") : String(error));
  }
  const file = join(REPO, "test", "reports", `${name}.json`);
  report.write(file);
  // The measured latencies, in milliseconds, beside the checks.
  writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), timingsMs: timings }, null, 2)}\n`);
  const failed = report.failed;
  console.log(`\n${failed.length ? `${failed.length} of ${report.checks.length} checks FAILED` : `${report.checks.length} of ${report.checks.length} checks passed`}  (test/reports/${name}.json)`);
  for (const check of failed) console.log(`  ✗ ${check.suite}: ${check.name}  ${check.detail}`);
  process.exit(failed.length ? 1 : 0);
}
