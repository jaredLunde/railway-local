// The production set beside the dev servers (decision checks-run-beside-the-dev-servers), live on raildev, on the smallest sandbox.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/harness/beside-live.ts
//
// One small sandbox of a copy of launchpad (its api and what that needs, or with BESIDE_LIVE_ONLY=all the whole app) against the fixture's environment, then one small fork of
// it. The bring-up and the fork go through the tools (railway_up, railway_status, railway_fork, railway_down), as an
// agent's do; edits, checks and /state are asked of the daemon itself, on the connection the tools use, so that what
// is recorded is the daemon's own reply (generation, modes, promotion, check) and not a tool's description of it.
//
// What it records, in order: three source edits (api, web, worker) and how each went live; a check (its time, the
// promotion's own split, what the set shared); the same check again (from the record); the first edit after the check
// and the next, with the dev containers' ids before and after; a check asked while an edit lands (the superseded
// answer) and the check after it; a manifest edit (it forces a build) while the set is up, then a check; one fork
// (the seal's steps, ready time, the fork's modes, two edits, a check, the pre-deploy record on the copy, and
// `rlocal down --volumes` there); then the destroy. Every time is a wall time on this machine unless it is named as
// the daemon's. Writes test/reports/beside-live.json with a top-level `commit`. Destroys by id what it made.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const REPO = join(import.meta.dirname, "..", "..");

const { enterLive } = await import("./live.ts");
const room = await enterLive("daemon agent 2 (test/harness/beside-live.ts): the production set beside the dev servers; one small sandbox and one small fork", { slots: [Number(process.env.BESIDE_LIVE_SLOT) || 3] });

const { fixture, prepareCopy, recordOf, inside, verifySourceRetried, httpsGetAsync, sleep } = await import("../loops/lib.ts");
const { destroySandbox, liveSandboxes, mintToken } = await import("../../src/raildev.ts");
const { targetOf, useTarget } = await import("../../src/sandbox.ts");
const { channelTo } = await import("../../src/connection.ts");

type Json = Record<string, any>;
const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const numbers: Json = {};
const raw: Json = {};
const failures: string[] = [];
const check = (name: string, ok: boolean, detail = ""): boolean => {
  checks.push({ name, ok, detail: detail.slice(0, 2000) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail.replace(/\s+/g, " ").slice(0, 500)}`);
  return ok;
};
const note = (name: string, value: unknown): void => {
  raw[name] = value;
  console.log(`INFO  ${name}  ${JSON.stringify(value).slice(0, 700)}`);
};
const seconds = (ms: number): number => Math.round(ms / 10) / 100;

const startedAt = new Date().toISOString();
const commit = (spawnSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout ?? "").trim();
const dirty = (spawnSync("git", ["-C", REPO, "status", "--porcelain", "--", "src", "bin", "mcp"], { encoding: "utf8" }).stdout ?? "").trim();
const facts = fixture();
let created: string[] = [];
let copy: ReturnType<typeof prepareCopy> | undefined;
let token = "";
const redact = (text: string): string => (token ? text.replaceAll(token, "<token>") : text);

/** What the checkout's record names is this run's: read after every tool call, and once more before the destroy (a start still in hand has written it). */
function track(): void {
  if (!copy) return;
  const record = recordOf(copy.project);
  created = [...new Set([...created, record?.id, ...(record?.forks ?? []).map(fork => fork.id)].filter((id): id is string => Boolean(id)))];
}

/** By id, exactly what this run made; asked again while the platform still lists one. */
async function destroyAll(): Promise<string[]> {
  track();
  let left = [...created];
  for (const deadline = Date.now() + 10 * 60_000; left.length && Date.now() < deadline; ) {
    const live = await liveSandboxes(facts.environmentId).then(list => new Set(list.map(sandbox => sandbox.id)), () => undefined);
    if (live) left = left.filter(id => live.has(id));
    for (const id of left) await destroySandbox(id, facts.environmentId).catch(() => {});
    if (left.length) await sleep(10_000);
  }
  return left;
}
room.onStop = async () => {
  await destroyAll();
};

// The slice: BESIDE_LIVE_ONLY=api (the default: the shortest run that shows the set) or BESIDE_LIVE_ONLY=all (the whole app).
const ONLY = (process.env.BESIDE_LIVE_ONLY ?? "api") === "all" ? undefined : (process.env.BESIDE_LIVE_ONLY ?? "api").split(",");
const UP_MINUTES = Number(process.env.BESIDE_LIVE_UP_MINUTES) || 12;
const PROJECT = "launchpad";
const DEV = PROJECT;
const SET = `${PROJECT}-v`;
const API_ANCHOR = "return json({ ok, ...checks, replica }";
const apiLine = (value: string): string => `return json({ ok, ...checks, replica, bench: "${value}" }`;

/** One sandbox (the base or the fork) as this harness talks to it. */
function box(id: string, domains: Record<string, string> | undefined) {
  const target = targetOf({ id, environment: facts.environmentId }, PROJECT);
  const channel = channelTo(target);
  const shell = inside(copy!.project, { id, domains } as never, facts);
  const ask = async (route: string, body: Json = {}, timeoutMs = 60_000): Promise<Json> => (await channel.request(route, body, { timeoutMs })) as Json;
  const hashOf = async (path: string): Promise<string> => String(((await ask("/read", { files: [{ path }] })).files as Array<{ hash?: string }>)[0]?.hash ?? "");
  const apiUrl = `https://${(domains?.api ?? "").split("@")[0]}/health`;
  let apiValue = "";
  return {
    id,
    ask,
    sh: shell.sh,
    state: () => ask("/state"),
    /** Every container of the two projects: id, name, project, image, state. */
    async containers(): Promise<Array<{ id: string; name: string; project: string; image: string; state: string }>> {
      const out = await shell.sh(`docker ps -a --no-trunc --format '{{.ID}}|{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Image}}|{{.State}}'`);
      return out.output.split("\n").map(line => line.trim().split("|")).filter(parts => parts.length === 5 && (parts[2] === DEV || parts[2] === SET)).map(([id, name, project, image, state]) => ({ id: id!.slice(0, 12), name: name!, project: project!, image: image!, state: state! }));
    },
    /** One replace, waited for: the wall time of the request, the daemon's own word for how it went live, and (api only) the first new answer through the public domain. */
    async edit(what: "api" | "web" | "worker" | "manifest", value: string): Promise<Json> {
      const path = what === "api" ? "apps/api/src/index.ts" : what === "web" ? "apps/web/server.js" : what === "worker" ? "apps/worker/main.py" : "apps/api/package.json";
      const hash = await hashOf(path);
      const text = String(((await ask("/read", { files: [{ path }] })).files as Array<{ content?: string; text?: string }>)[0]?.content ?? "");
      let operation: Json;
      // The line as the file has it now: a fork's file is the base's as it lay at the seal.
      if (what === "api") operation = { op: "replace", path, old: /return json\(\{ ok, \.\.\.checks, replica(, bench: "[^"]*")? \}/.exec(text)?.[0] ?? (apiValue ? apiLine(apiValue) : API_ANCHOR), new: apiLine(value), hash };
      else if (what === "web") {
        const was = /\/\/ -{20,} plumbing( \S+)?/.exec(text)?.[0] ?? "// ------------------------------------------------------------ plumbing";
        operation = { op: "replace", path, old: was, new: `// ------------------------------------------------------------ plumbing ${value}`, hash };
      } else if (what === "worker") {
        const was = /MAX_TIMELINE = 800  # posts kept per cached timeline( \S+)?/.exec(text)?.[0] ?? "MAX_TIMELINE = 800  # posts kept per cached timeline";
        operation = { op: "replace", path, old: was, new: `MAX_TIMELINE = 800  # posts kept per cached timeline ${value}`, hash };
      } else {
        const was = /"private": true,(\n  "description": "[^"]*",)?/.exec(text)?.[0] ?? '"private": true,';
        operation = { op: "replace", path, old: was, new: `"private": true,\n  "description": "${value}",`, hash };
      }
      const began = Date.now();
      const seen = what === "api" ? firstAnswer(apiUrl, value, began, 180) : undefined;
      const reply = await ask("/edit", { operations: [operation], wait: true }, 60_000);
      const replyMs = Date.now() - began;
      if (what === "api" && reply.ok) apiValue = value;
      const answered = seen ? await seen : undefined;
      return {
        what,
        ok: reply.ok === true,
        generation: reply.generation,
        replyMs,
        ...(answered ? { publicMs: answered.ms, publicSeen: answered.seen } : {}),
        ...(reply.modes ? { modes: reply.modes } : {}),
        ...(reply.lastLive ? { lastLive: reply.lastLive } : {}),
        ...(reply.building ? { building: true } : {}),
        ...(reply.rebuilds ? { rebuilds: reply.rebuilds } : {}),
        ...(reply.timedOut ? { timedOut: true } : {}),
        ...(reply.buildFailed ? { buildFailed: reply.buildFailed } : {}),
        ...(reply.refused ? { refused: reply.refused } : {}),
        // Everything else the reply said (a hold it waited behind, what it is waiting for), as the daemon gave it.
        said: Object.fromEntries(Object.entries(reply).filter(([key]) => !["where", "ok", "generation", "hashes", "after", "modes", "lastLive", "rebuilds", "refused", "seen"].includes(key)).map(([key, value]) => [key, JSON.stringify(value).slice(0, 400)])),
        // No word of how it went live: what the reply did hold, so that the reason can be read afterwards.
        ...(reply.ok && !reply.lastLive ? { replyKeys: Object.keys(reply), doing: (await ask("/state").then(state => ({ lock: state.lock, building: state.building, doing: state.doing, builds: state.builds, production: state.production }), () => null)) } : {}),
      };
    },
    /** A check asked of the daemon: the wall time, the promotion as the daemon gave it, the check's counts and what it said of the set. */
    async check(timeoutSec = 900): Promise<Json> {
      const began = Date.now();
      const reply = await ask("/run", { check: true, in: { workspace: true }, timeoutSec }, (timeoutSec + 60) * 1000);
      const promotion = reply.promotion as Json | undefined;
      const answer = reply.check as Json | undefined;
      return {
        ms: Date.now() - began,
        ranOn: reply.ranOn,
        ...(promotion ? { promotion: { ok: promotion.ok, ms: promotion.ms, generation: promotion.generation, ...(promotion.superseded ? { superseded: true } : {}), ...(promotion.service ? { service: promotion.service } : {}), ...(promotion.lines ? { lines: promotion.lines } : {}), ...(promotion.services ? { services: promotion.services } : {}), ...(promotion.set ? { set: promotion.set } : {}) } } : {}),
        ...(answer ? { passed: answer.passed, failed: answer.failed, ...(answer.failures ? { failures: answer.failures } : {}), ...(answer.fromRecord ? { fromRecord: true } : {}), ...(answer.production ? { production: answer.production } : {}) } : { noCheck: true }),
      };
    },
  };
}

/** Polls a public URL until its body holds `value`: ms from `began` to the first answer that does. */
async function firstAnswer(url: string, value: string, began: number, limitSec: number): Promise<{ ms: number; seen: boolean }> {
  while (Date.now() - began < limitSec * 1000) {
    const got = await httpsGetAsync(url, 5);
    if (got.status === 200 && got.body.includes(`"${value}"`)) return { ms: Date.now() - began, seen: true };
    await sleep(150);
  }
  return { ms: Date.now() - began, seen: false };
}

/** Each service's mode and nothing else of /state's `modes` (its image's tag moves with every build). */
const modeOf = (modes: unknown): string => JSON.stringify(Object.entries((modes ?? {}) as Record<string, { mode?: string }>).map(([name, each]) => [name, each.mode]).sort());
const idsOf = (rows: Array<{ id: string; name: string; project: string }>, project: string): Record<string, string> => Object.fromEntries(rows.filter(row => row.project === project).map(row => [row.name, row.id]));
const same = (a: Record<string, string>, b: Record<string, string>): boolean => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

let failed: string | undefined;
try {
  const before = await verifySourceRetried();
  if (!before.ok) throw new Error(`the fixture is not as recorded before anything was done: ${before.detail}`);
  token = await mintToken();
  process.env.RLOCAL_RAILDEV_TOKEN = token;
  await useTarget("raildev");
  copy = prepareCopy("beside-live");
  delete process.env.RAILWAY_MCP_TARGET;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: copy.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0" });
  const server = await import("../../mcp/server.ts");
  const words = (result: { content?: Array<{ text?: string }> }): string => (result.content ?? []).map(part => part.text ?? "").join("\n");
  const tool = async (name: string, input: Json): Promise<{ text: string; isError: boolean; ms: number }> => {
    const began = Date.now();
    let result = (await server.callTool(name, input).catch(error => ({ content: [{ type: "text", text: `${name} threw: ${error instanceof Error ? error.message : String(error)}` }], isError: true }))) as { content: Array<{ text: string }>; isError?: boolean };
    for (let again = 0; name === "railway_status" && words(result).includes("RETURNED BECAUSE THE START HAS GONE QUIET") && again < 10; again += 1) result = (await server.callTool(name, input)) as typeof result;
    track();
    return { text: redact(words(result)), isError: result.isError === true, ms: Date.now() - began };
  };

  // ---- 1. bring-up: the whole app in one small sandbox --------------------------------------------------------------
  await room.quiet();
  const upBegan = Date.now();
  const up = await tool("railway_up", { target: "sandbox", size: "small", ...(ONLY ? { only: ONLY } : {}) });
  check("railway_up starts a small sandbox", /Started in the background/.test(up.text), `${up.ms} ms: ${up.text.slice(0, 300)}`);
  // Bounded: a start that says nothing more is given up at UP_MINUTES, with its reason kept below, not waited on.
  const upBy = Date.now() + UP_MINUTES * 60_000;
  const statusBy = (by: number): Promise<{ text: string; isError: boolean; ms: number }> => Promise.race([tool("railway_status", {}), sleep(Math.max(1000, by - Date.now())).then(() => ({ text: `(no answer from railway_status by the harness's own bound of ${UP_MINUTES} minutes)`, isError: true, ms: 0 }))]);
  let status = await statusBy(upBy);
  while (Date.now() < upBy && !/: READY/.test(status.text) && !/FAILED/.test(status.text)) status = await statusBy(upBy);
  numbers.bringUpMs = Date.now() - upBegan;
  if (!check("railway_status waits to READY", /: READY/.test(status.text), `${seconds(numbers.bringUpMs)} s: ${status.text.slice(0, 600)}`)) {
    // Why, before anything is destroyed: the status in full, what runs inside, and (only into BESIDE_LIVE_EVIDENCE, a
    // directory outside the repository, when it is set) the end of the tools' own job logs.
    note("bring-up failed: railway_status in full", status.text.slice(0, 8000));
    const jobs = join(copy.project, ".railway", "local", "mcp");
    if (existsSync(jobs)) for (const name of readdirSync(jobs).filter(each => /\.(log|out|txt)$/.test(each))) if (process.env.BESIDE_LIVE_EVIDENCE) writeFileSync(join(process.env.BESIDE_LIVE_EVIDENCE, `bring-up-failed-${name}`), redact(readFileSync(join(jobs, name), "utf8")).slice(-40_000));
    const broken = recordOf(copy.project);
    if (broken?.id) {
      const within = box(broken.id, broken.domains);
      note("bring-up failed: containers", await within.containers().catch(error => String(error)));
      note("bring-up failed: the daemon's state", await within.state().then(state => ({ generation: state.where?.generation, modes: state.modes, production: state.production, builds: state.builds, bringUpFailed: state.bringUpFailed, notReady: state.notReady, startFailed: state.startFailed }), error => String(error)));
      note("bring-up failed: memory and load", (await within.sh("free -m | head -3; uptime; docker ps -a --format '{{.Names}} {{.Status}}' | head -30").catch(() => ({ output: "" }))).output.slice(0, 3000));
    }
    throw new Error("the sandbox did not come up");
  }
  const saved = recordOf(copy.project)!;
  const base = box(saved.id, saved.domains);
  const machine = await base.sh("nproc; awk '/MemTotal/ {print $2}' /proc/meminfo");
  numbers.vcpus = Number(machine.output.trim().split("\n")[0]);
  numbers.memoryKb = Number(machine.output.trim().split("\n")[1]);
  check("the sandbox is the smallest size", numbers.vcpus <= 2, `nproc ${numbers.vcpus}; ${Math.round(numbers.memoryKb / 1024)} MB`);
  const state0 = await base.state();
  note("base: modes at ready", state0.modes);
  note("base: production at ready", state0.production);
  const rows0 = await base.containers();
  note("base: containers at ready", rows0);
  check("at ready no production set is up", !rows0.some(row => row.project === SET) && !state0.production?.set, `${rows0.filter(row => row.project === SET).length} containers of ${SET}`);

  // One daemon, by ps, before anything is asked of it and again at the end of the base's part.
  // The daemon is `rlocal-daemon up --serve --durable`, the child of its session `rlocal-session up --serve --durable`
  // (two lines by design): the daemon's own lines are what is counted.
  const daemons = async (): Promise<number> => Number((await base.sh("ps -eo args | grep -c '^[r]local-daemon '")).output.trim().split("\n").pop());
  numbers.daemonsAtReady = await daemons();
  check("one daemon runs in the sandbox at ready", numbers.daemonsAtReady === 1, `${numbers.daemonsAtReady} by ps`);
  // Memory through the whole sitting: MemAvailable once a second, kept in the sandbox, read at the end.
  await base.sh("(setsid nohup sh -c 'while true; do awk \"/MemAvailable/ {print \\$2}\" /proc/meminfo >> /tmp/beside-mem.log; sleep 1; done' >/dev/null 2>&1 &) ; sleep 0.2; echo started");
  // The automatic template's save follows a verified bring-up (a capture under a hold, or a seal). What /state says of
  // it is watched from ready on, each change with its time: the first edit is asked DURING it when it is seen within
  // 45 s, and the second AFTER it has ended, so that an edit held behind the save is told apart from a slow edit.
  const readyAt = Date.now();
  const timeline: Array<{ ms: number; lock: string; hold: string | null; sealing: boolean; saved: unknown }> = [];
  let watching = true;
  const saveOf = (state: Json): { lock: string; hold: string | null; sealing: boolean; saved: unknown } => ({ lock: String(state.lock), hold: state.hold ? String(state.hold.by ?? "held") : null, sealing: Boolean(state.sealing), saved: state.hold ? { until: state.hold.until } : null });
  const inSave = (seen: { lock: string; hold: string | null; sealing: boolean }): boolean => seen.lock !== "open" || seen.hold !== null || seen.sealing;
  const watcher = (async () => {
    while (watching) {
      const seen = await base.state().then(saveOf, () => undefined);
      const last = timeline.at(-1);
      if (seen && (!last || last.lock !== seen.lock || last.hold !== seen.hold || last.sealing !== seen.sealing)) timeline.push({ ms: Date.now() - readyAt, ...seen });
      await sleep(400);
    }
  })();
  while (Date.now() - readyAt < 45_000 && !timeline.some(inSave)) await sleep(200);
  const saveSeenBeforeEdit = timeline.some(inSave);
  const stateOpen = await base.state();
  check("at the first edit the services are on what they were on at ready (no mode changed by the save)", modeOf(stateOpen.modes) === modeOf(state0.modes), modeOf(stateOpen.modes));

  // ---- 2. three source edits ------------------------------------------------------------------------------------------
  const edits: Json[] = [];
  for (const [what, value] of (ONLY ? [["api", "e1"], ["api", "e2"], ["api", "e3"]] : [["api", "e1"], ["web", "e2"], ["worker", "e3"]]) as Array<["api" | "web" | "worker", string]>) {
    // The second and third are asked once the save is over (open, no hold, for 3 s), or 200 s after ready at the latest.
    if (edits.length === 1) {
      for (let quietSince = 0; Date.now() - readyAt < 200_000; ) {
        const last = timeline.at(-1);
        if (last && !inSave(last)) {
          quietSince ||= Date.now();
          if (Date.now() - quietSince > 3000 && (timeline.some(inSave) || Date.now() - readyAt > 100_000)) break;
        } else quietSince = 0;
        await sleep(300);
      }
    }
    const askedAtMs = Date.now() - readyAt;
    const done: Json = { ...(await base.edit(what, value)), askedAtMs, duringSave: Boolean(timeline.at(-1) && inSave(timeline.at(-1)!)) };
    // An edit answered with no word of how it went live: the daemon's /wait for its generation says it, and how long it was held.
    if (done.ok && !done.lastLive && done.generation) {
      const began = Date.now();
      const waited = await base.ask("/wait", { needs: done.generation, timeoutSec: 300 }, 330_000).catch(error => ({ error: String(error).slice(0, 200) }) as Json);
      done.waited = { ms: Date.now() - began, heldMs: waited.heldMs ?? null, buildFailed: waited.buildFailed ?? null, timedOut: waited.timedOut ?? null, lastLive: waited.lastLive ?? null, error: waited.error ?? null };
    }
    edits.push(done);
    check(`edit ${edits.length} (${what}) is applied and made live`, done.ok && !done.buildFailed && !done.timedOut && (what !== "api" || done.publicSeen === true), JSON.stringify(done));
  }
  numbers.edits = edits;
  watching = false;
  await watcher;
  numbers.save = { seenBeforeTheFirstEdit: saveSeenBeforeEdit, timeline };
  note("base: what /state said of the automatic save, from ready (ms)", timeline);
  note("base: what the daemon says was saved", (await base.ask("/saved").catch(error => ({ error: String(error).slice(0, 200) }))) as Json);
  // The client's own lines about the template, from the start job's log (no values are printed there by rlocal).
  const jobLogs = join(copy.project, ".railway", "local", "mcp");
  note("client: the start job's lines about the template", existsSync(jobLogs) ? readdirSync(jobLogs).filter(name => name.endsWith(".log")).flatMap(name => redact(readFileSync(join(jobLogs, name), "utf8")).split("\n").filter(line => /template|saved|capture|checkpoint/i.test(line)).map(line => line.trim().slice(0, 300))).slice(-12) : []);
  const rows1 = await base.containers();
  const dev1 = idsOf(rows1, DEV);

  // ---- 3. a check, and the same check again ----------------------------------------------------------------------------
  await room.quiet();
  const check1 = await base.check();
  numbers.check1 = check1;
  check("check 1: the production image is started beside the dev servers and every probe passes", check1.promotion?.ok === true && check1.failed === 0 && check1.passed > 0, JSON.stringify(check1).slice(0, 1800));
  const rows2 = await base.containers();
  note("base: containers after check 1", rows2);
  const state2 = await base.state();
  note("base: production after check 1", state2.production);
  note("base: verified after check 1", state2.verified);
  check("check 1: the set's containers are up beside the dev project's", rows2.some(row => row.project === SET && row.state === "running") && Boolean(state2.production?.set), `${rows2.filter(row => row.project === SET).map(row => `${row.name} ${row.state}`).join(", ")}`);
  check("check 1: no dev container was replaced or stopped (ids as before, all running)", same(dev1, idsOf(rows2, DEV)) && rows2.filter(row => row.project === DEV && rows1.find(was => was.id === row.id)?.state === "running").every(row => row.state === "running"), JSON.stringify({ before: dev1, after: idsOf(rows2, DEV) }));
  check("check 1: the modes are what they were", modeOf(state2.modes) === modeOf(state0.modes), modeOf(state2.modes));
  const check2 = await base.check();
  numbers.check2 = check2;
  check("check 2 (asked again, nothing changed): answered from the record", check2.fromRecord === true && check2.failed === 0, JSON.stringify(check2).slice(0, 600));

  // ---- 4. the first edit after the check, and the next ------------------------------------------------------------------
  const after1 = await base.edit("api", "e4");
  numbers.firstEditAfterCheck = after1;
  check("the first edit after a check is made live by the dev server", after1.ok && after1.publicSeen === true && !after1.building, JSON.stringify(after1));
  const after2 = await base.edit("api", "e5");
  numbers.nextEditAfterCheck = after2;
  check("the next edit is made live by the dev server", after2.ok && after2.publicSeen === true, JSON.stringify(after2));
  const rows3 = await base.containers();
  check("the dev containers' ids are unchanged across the check and the edits after it", same(dev1, idsOf(rows3, DEV)), JSON.stringify({ before: dev1, after: idsOf(rows3, DEV) }));
  // The set of the old generation is taken down after the edit's own sync: how long until none of it is left.
  const goneBegan = Date.now();
  let rows4 = rows3;
  while (rows4.some(row => row.project === SET) && Date.now() - goneBegan < 120_000) {
    await sleep(2000);
    rows4 = await base.containers();
  }
  numbers.setGoneAfterEditsMs = Date.now() - goneBegan;
  const state4 = await base.state();
  check("the set of the older generation is taken down after the edit", !rows4.some(row => row.project === SET) && !state4.production?.set, `${seconds(numbers.setGoneAfterEditsMs)} s after the second edit's answer (2 s polls); setsEnded ${state4.production?.setsEnded}`);

  // Twice more: a check of the edited tree (it builds), then the first edit after it.
  const rounds: Json[] = [];
  for (const value of ["r1", "r2"]) {
    await room.quiet();
    const checked = await base.check();
    const again = await base.check();
    const edited = await base.edit("api", value);
    rounds.push({ check: checked, askedAgain: { ms: again.ms, fromRecord: again.fromRecord === true, failed: again.failed }, firstEditAfter: edited });
    check(`round ${rounds.length + 1}: the same check asked again is answered from the record`, again.fromRecord === true && again.failed === 0, `${again.ms} ms`);
    check(`round ${rounds.length + 1}: a check after an edit passes, and the first edit after it is made live by the dev server`, checked.promotion?.ok === true && checked.failed === 0 && edited.ok && edited.publicSeen === true && !edited.building, JSON.stringify({ checkMs: checked.ms, promotionMs: checked.promotion?.ms, edit: edited }).slice(0, 1500));
  }
  numbers.checkThenEditRounds = rounds;
  const how = (done: Json): string => String(Object.values(((done.lastLive ?? done.waited?.lastLive)?.synced ?? {}) as Record<string, { how?: string }>)[0]?.how ?? (done.building ? "a build" : "not said"));
  numbers.firstEditsAfterBringUp = edits.map(each => ({ how: how(each), askedAtMs: each.askedAtMs, duringSave: each.duringSave, replyMs: each.replyMs, publicMs: each.publicMs, daemonMs: (each.lastLive ?? each.waited?.lastLive)?.ms, heldMs: each.waited?.heldMs ?? undefined, said: each.said }));
  numbers.firstEditsAfterACheck = [after1, ...rounds.map(each => each.firstEditAfter)].map(each => ({ how: how(each), replyMs: each.replyMs, publicMs: each.publicMs, daemonMs: each.lastLive?.ms }));
  check("the first edit after bring-up (the automatic template on) is a reload, not a build", how(edits[0]!) === "reload seen", JSON.stringify(numbers.firstEditsAfterBringUp).slice(0, 1800));
  check("the first edit asked after the automatic save has ended is a reload answered in the edit's own reply", how(edits[1]!) === "reload seen" && Boolean(edits[1]!.lastLive), JSON.stringify((numbers.firstEditsAfterBringUp as Json[])[1]).slice(0, 900));
  check("each first edit after a check is a reload, not a build", (numbers.firstEditsAfterACheck as Json[]).every(each => each.how === "reload seen"), JSON.stringify(numbers.firstEditsAfterACheck));

  // ---- 5. a check asked while an edit lands --------------------------------------------------------------------------------
  await room.quiet();
  const raceBegan = Date.now();
  const racing = base.check().catch(error => ({ threw: error instanceof Error ? error.message : String(error) }) as Json);
  // The check has to be in its promotion (the build, then the set's start: 10 s and more) when the edit lands.
  await sleep(3000);
  const inHand = (await base.state()).production as Json | undefined;
  const editAt = Date.now();
  const during = await base.edit("api", "e6");
  const raced = await racing;
  numbers.superseded = { checkAskedToEditMs: editAt - raceBegan, setAlreadyUp: Boolean(inHand?.set), edit: during, check: raced, answerAfterEditMs: Date.now() - editAt, checkMs: raced.ms };
  check("a check whose build an edit overtakes answers that it was superseded, and verifies nothing", raced.promotion?.superseded === true && raced.failed === 1 && /superseded by an edit/.test(JSON.stringify(raced.failures ?? raced.promotion?.lines ?? [])), JSON.stringify(numbers.superseded).slice(0, 1500));
  check("the edit that landed during the check was made live by the dev server", during.ok && during.publicSeen === true, JSON.stringify(during));
  const check3 = await base.check();
  numbers.checkAfterEdits = check3;
  check("check 3 (after edits to one service): passes on the new generation", check3.promotion?.ok === true && check3.failed === 0 && check3.passed > 0, JSON.stringify(check3).slice(0, 1800));

  // ---- 6. a manifest edit while the set is up, then a check ------------------------------------------------------------------
  const rows5 = await base.containers();
  const imagesBefore = await base.sh(`docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep -i '${PROJECT}' | sort`);
  const manifest = await base.edit("manifest", "beside-live");
  const waitBegan = Date.now();
  const waited = manifest.generation ? await base.ask("/wait", { needs: manifest.generation, timeoutSec: 900 }, 960_000) : {};
  numbers.manifestEdit = { edit: manifest, waitMs: Date.now() - waitBegan, buildFailed: waited.buildFailed ?? null, timedOut: waited.timedOut ?? null, lastLive: waited.lastLive ?? null, setWasUp: rows5.some(row => row.project === SET) };
  check("a manifest edit while the set is up is built and applied", manifest.ok && !waited.buildFailed && !waited.timedOut, JSON.stringify(numbers.manifestEdit).slice(0, 1500));
  const rows6 = await base.containers();
  note("base: containers after the manifest edit", rows6);
  const check4 = await base.check();
  numbers.checkAfterManifest = check4;
  check("check 4 (after the manifest edit): passes", check4.promotion?.ok === true && check4.failed === 0 && check4.passed > 0, JSON.stringify(check4).slice(0, 1800));
  const imagesAfter = await base.sh(`docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep -i '${PROJECT}' | sort`);
  note("base: images before the manifest edit", imagesBefore.output.trim().split("\n"));
  note("base: images after it and its check", imagesAfter.output.trim().split("\n"));
  const state6 = await base.state();
  note("base: production after check 4", state6.production);
  note("base: loop after check 4", state6.loop);
  const rows7 = await base.containers();
  const setImages = rows7.filter(row => row.project === SET).map(row => `${row.name} ${row.image} ${row.state}`);
  check("after check 4 every container of the set runs, on an image that still exists", setImages.length > 0 && rows7.filter(row => row.project === SET).every(row => row.state === "running" || /predeploy|pre-deploy|trending/.test(row.name)), setImages.join("; "));

  const memory = await base.sh("sort -n /tmp/beside-mem.log | head -1; wc -l < /tmp/beside-mem.log; awk '/MemTotal/ {print $2}' /proc/meminfo; (dmesg 2>/dev/null || journalctl -k --no-pager 2>/dev/null) | grep -ciE 'out of memory|oom-kill|killed process'; docker inspect --format '{{.Name}} {{.State.OOMKilled}}' $(docker ps -aq) 2>/dev/null | grep -c true");
  const [lowKb, samples, totalKb, kernelOom, dockerOom] = memory.output.trim().split("\n").map(Number);
  numbers.memory = { lowestAvailableMb: Math.round((lowKb ?? 0) / 1024), samples, totalMb: Math.round((totalKb ?? 0) / 1024), kernelOomLines: kernelOom, containersOomKilled: dockerOom };
  check("nothing was killed for memory with the set up beside the dev servers", kernelOom === 0 && dockerOom === 0 && (samples ?? 0) > 30, JSON.stringify(numbers.memory));
  numbers.daemonsAtEnd = await daemons();
  check("one daemon runs in the sandbox after all of it", numbers.daemonsAtEnd === 1, `${numbers.daemonsAtEnd} by ps`);

  // ---- 7. one small fork ---------------------------------------------------------------------------------------------------
  await room.quiet();
  const timing = join(copy.temp, "fork-timing.jsonl");
  process.env.RLOCAL_TIMING_FILE = timing;
  const forkBegan = Date.now();
  const forked = await tool("railway_fork", { labels: ["f-1"], size: "small" });
  check("railway_fork starts one small fork", /Forking sandbox/.test(forked.text), `${forked.ms} ms: ${forked.text.slice(0, 300)}`);
  const forkBy = Date.now() + UP_MINUTES * 60_000;
  let forkStatus = await statusBy(forkBy);
  while (Date.now() < forkBy && !/f-1[^\n]*READY/.test(forkStatus.text) && !/f-1[^\n]*(FAILED|did not come up)/.test(forkStatus.text)) forkStatus = await statusBy(forkBy);
  delete process.env.RLOCAL_TIMING_FILE;
  numbers.forkReadyMs = Date.now() - forkBegan;
  const forkRecord = recordOf(copy.project)?.forks?.find(each => each.label === "f-1") as { id: string; domains?: Record<string, string> } | undefined;
  check("the fork comes up", Boolean(forkRecord?.id) && /f-1[^\n]*READY/.test(forkStatus.text), `${seconds(numbers.forkReadyMs)} s: ${forkStatus.text.slice(0, 900)}`);
  const marks = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(line => /seal/.test(line)).map(line => { try { return JSON.parse(line) as Json; } catch { return { line: line.slice(0, 300) }; } }) : [];
  note("fork: the seal's marks", marks);
  const sealSteps = JSON.stringify(marks);
  check("the seal took the production set down and promoted nothing", /production set beside the dev servers taken down/.test(sealSteps) && !/promot|production image/.test(sealSteps.replace(/production set beside the dev servers taken down/g, "")), sealSteps.slice(0, 1200));
  const rows8 = await base.containers();
  const state8 = await base.state();
  check("after the fork the base has no production set, and its dev containers are the same and running", !rows8.some(row => row.project === SET) && !state8.production?.set && same(idsOf(rows7, DEV), idsOf(rows8, DEV)) && rows8.filter(row => row.project === DEV && rows7.find(was => was.id === row.id)?.state === "running").every(row => row.state === "running"), JSON.stringify({ set: rows8.filter(row => row.project === SET).length, states: rows8.map(row => `${row.name} ${row.state}`) }));
  const baseAfterFork = await base.edit("api", "e7");
  numbers.baseEditAfterFork = baseAfterFork;
  check("the base takes an edit after the fork, by its dev server", baseAfterFork.ok && baseAfterFork.publicSeen === true, JSON.stringify(baseAfterFork));

  if (forkRecord?.id) {
    const fork = box(forkRecord.id, forkRecord.domains ?? {});
    const forkState = await fork.state();
    note("fork: modes", forkState.modes);
    note("fork: production", forkState.production);
    const forkRows = await fork.containers();
    note("fork: containers", forkRows);
    check("the fork's services are in dev mode, as the base's are", modeOf(forkState.modes) === modeOf(state0.modes) && !forkRows.some(row => row.project === SET), modeOf(forkState.modes));
    const predeployBefore = await fork.sh(`cat /work/${PROJECT}/.railway/local/beside/predeploy.json 2>/dev/null || echo ABSENT`);
    note("fork: the pre-deploy record on the copy, before its check", predeployBefore.output.trim().slice(0, 1500));
    const forkEdit1 = await fork.edit("api", "f1");
    numbers.firstEditInFork = forkEdit1;
    check("the first edit in the fork is made live by its dev server", forkEdit1.ok && !forkEdit1.building && !forkEdit1.timedOut && (!forkRecord.domains?.api || forkEdit1.publicSeen === true), JSON.stringify(forkEdit1));
    const forkEdit2 = await fork.edit("api", "f2");
    numbers.nextEditInFork = forkEdit2;
    check("the next edit in the fork is made live by its dev server", forkEdit2.ok && !forkEdit2.timedOut, JSON.stringify(forkEdit2));
    const forkDev = idsOf(await fork.containers(), DEV);
    const forkCheck = await fork.check();
    numbers.checkInFork = forkCheck;
    check("a check in the fork builds, starts its own set and passes", forkCheck.promotion?.ok === true && forkCheck.failed === 0 && forkCheck.passed > 0, JSON.stringify(forkCheck).slice(0, 1800));
    const forkRows2 = await fork.containers();
    check("the fork's check left its dev containers as they were", same(forkDev, idsOf(forkRows2, DEV)), JSON.stringify({ before: forkDev, after: idsOf(forkRows2, DEV) }));
    const predeployAfter = await fork.sh(`cat /work/${PROJECT}/.railway/local/beside/predeploy.json 2>/dev/null || echo ABSENT`);
    note("fork: the pre-deploy record on the copy, after its check", predeployAfter.output.trim().slice(0, 1500));
    note("fork: what its check's set said of the pre-deploy step", forkCheck.promotion?.set?.preDeploy ?? null);
    check("the base's pre-deploy record came with the copy", !/ABSENT/.test(predeployBefore.output), predeployBefore.output.trim().slice(0, 300));
    // `rlocal down --volumes` in the fork, with its set up: nothing of either project may be left.
    const downBegan = Date.now();
    const down = await fork.sh(`cd /work/${PROJECT} && RLOCAL_WORKSPACE=1 NO_COLOR=1 /opt/rlocal/bin/rlocal down --volumes 2>&1 | tail -n 12`, 240_000);
    numbers.forkDownMs = Date.now() - downBegan;
    const left = await fork.sh(`for p in ${DEV} ${SET}; do docker ps -aq --filter label=com.docker.compose.project=$p | sed "s/^/container $p /"; docker network ls -q --filter label=com.docker.compose.project=$p | sed "s/^/network $p /"; docker volume ls -q --filter label=com.docker.compose.project=$p | sed "s/^/volume $p /"; done; echo "dangling $(docker volume ls -q --filter dangling=true | wc -l)"`);
    note("fork: rlocal down --volumes said", redact(down.output).trim().split("\n").slice(-12));
    check("rlocal down --volumes in the fork leaves no container, network or volume of either project", down.status === 0 && !/^(container|network|volume) /m.test(left.output), `exit ${down.status}, ${seconds(numbers.forkDownMs)} s; left: ${left.output.trim().replace(/\n/g, "; ")}`);
  }
} catch (error) {
  failed = redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
  check("the run reached its end", false, failed.split("\n").slice(0, 3).join(" | "));
} finally {
  const left = await destroyAll();
  check("cleanup: every sandbox this run made is gone from the platform's list", left.length === 0, `${created.length} made (${created.map(id => id.slice(0, 8)).join(", ")})${left.length ? `; STILL LIVE: ${left.join(", ")}` : ", none left"}`);
  const after = await verifySourceRetried();
  check("cleanup: the fixture is untouched", after.ok, after.detail);
  if (copy) {
    // A start or a fork job of this run's own that is still waiting (its sandbox is gone now) is ended, by the pid its own record names.
    const jobs = join(copy.project, ".railway", "local", "mcp");
    for (const name of existsSync(jobs) ? readdirSync(jobs).filter(each => /^sandbox-.*\.json$/.test(each)) : []) {
      try {
        const pid = Number((JSON.parse(readFileSync(join(jobs, name), "utf8")) as { pid?: number }).pid);
        if (pid > 1) process.kill(pid, "SIGTERM");
      } catch {
        // Ended already, or not a job's record.
      }
    }
    rmSync(copy.temp, { recursive: true, force: true, maxRetries: 3 });
  }
  for (const each of checks) if (!each.ok) failures.push(`${each.name}: ${each.detail.slice(0, 600)}`);
  const passed = checks.filter(each => each.ok).length;
  mkdirSync(join(REPO, "test", "reports"), { recursive: true });
  const report = {
    suite: "beside-live",
    what: "The production set beside the dev servers, on one small raildev sandbox and one small fork of it (its size and slice are in `numbers`). Times are wall times on the machine that ran the harness, in ms, unless named as the daemon's; an edit's publicMs is from the request to the first new answer through the sandbox's public domain (150 ms polls).",
    commit,
    ...(dirty ? { uncommitted: dirty.split("\n") } : {}),
    startedAt,
    finishedAt: new Date().toISOString(),
    passed,
    failed: checks.length - passed,
    total: checks.length,
    switchInPlace: { what: "the same steps when a check switched modes in place, on 1 vCPU (the coordinator's figures)", firstEditAfterCheckS: 23.3, firstEditInForkS: 29.4, checkAfterEditsS: 91.6, ofWhichBuildingS: 81.4, repeatedCheckS: 0.4 },
    sandboxes: created,
    slice: ONLY ?? "the whole app",
    numbers,
    raw,
    failures,
    checks,
  };
  writeFileSync(join(REPO, "test", "reports", "beside-live.json"), `${redact(JSON.stringify(report, null, 1))}\n`);
  console.log(`\n${passed === checks.length ? "PASS" : "FAIL"}  ${passed}/${checks.length} checks passed  (report: test/reports/beside-live.json)`);
  room.release();
  process.exit(passed === checks.length ? 0 : 1);
}
