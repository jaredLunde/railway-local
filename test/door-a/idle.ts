// Door A, lifetime: a small fork with a SHORT idle timeout (6 minutes, so one linger is 3), used for three things the
// long-lived gate sandbox cannot show:
//
//   fork     make it (the product's railway_fork, in process, with the short timeout) and wait until it is READY
//   think    a turn is started there; while it runs the agent process is stopped (SIGSTOP: no CPU time, no file
//            change, no command: what a long think looks like to the daemon), the laptop side (its door) is gone,
//            and nothing touches the sandbox for three lingers. It must still be there; continued, the turn completes.
//   idleout  after the turn, with nothing asked of it, it must idle out (the keeper let go); how long that took
//   resume   railway_up resume=<name> from a fresh checkout; what of ~/.t3 (the threads) is on the resumed disk
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/idle.ts <stage> --label gate
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareCopy, recordOf } from "../loops/lib.ts";
import { aimAtRaildev, alive, evidenceDir, execInSandbox, killPid, loadState, option, quote, repliesOf, saveState, sleep, sshScript, threadSettle, threadShow, threadStart, threadSteps, treeFacts, redact, inputText } from "./lib.ts";

process.env.T3_RECORD = "0";
const stage = process.argv[2] ?? "";
const label = option("--label", "gate");
const forkLabel = option("--fork", "idle-1");
const idleMinutes = Number(option("--idle", "6"));
const model = option("--model", "claude-sonnet-5-5");
const state = loadState(label);
const dir = evidenceDir(state);
const factsFile = join(dir, option("--facts", "idle.json"));
const facts: Record<string, any> = existsSync(factsFile) ? JSON.parse(readFileSync(factsFile, "utf8")) : {};
const checks: Array<{ name: string; result: "PASS" | "FAIL"; detail: string }> = [];
const check = (name: string, ok: boolean, given = ""): boolean => {
  const detail = redact(given);
  checks.push({ name, result: ok ? "PASS" : "FAIL", detail: detail.slice(0, 1600) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ::  ${detail.replace(/\s+/g, " ").slice(0, 400)}`);
  return ok;
};
const say = (text: string): void => console.log(`[${new Date().toISOString().slice(11, 19)}Z] ${text}`);
const finish = (): never => {
  facts[stage] = { ...(facts[stage] ?? {}), at: new Date().toISOString(), tree: treeFacts(), checks };
  writeFileSync(factsFile, `${JSON.stringify(facts, null, 2)}\n`);
  const failed = checks.filter(entry => entry.result === "FAIL").length;
  console.log(`\n${failed ? "FAIL" : "PASS"}  idle ${stage}: ${checks.length - failed}/${checks.length}`);
  process.exit(failed ? 1 : 0);
};
const words = (result: any): string => (result.content ?? []).map((part: any) => part.text).join("\n");
await aimAtRaildev();
const { liveSandboxes, listCaptures } = await import("../../src/raildev.ts");
const listed = async (id: string): Promise<string> => ((await liveSandboxes(state.environmentId!)).find(sandbox => sandbox.id === id)?.status ?? "gone");
const serverEnv = (cwd: string, trace: string): void => void Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: state.projectId, RLOCAL_RAILWAY_ENVIRONMENT: state.environmentId, RAILWAY_MCP_CWD: cwd, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: String(idleMinutes), RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1", RAILWAY_MCP_TRACE: trace });
const alivePoll = `cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/alive", {}, "idle-" + Date.now()); console.log("__alive " + JSON.stringify(a?.reply ?? null));' 2>&1 | tail -n 1`;

if (stage === "fork") {
  serverEnv(state.copy!.project, join(dir, "idle-fork.mcp-trace.jsonl"));
  const server = await import("../../mcp/server.ts");
  // The fork is taken while a turn is in flight in its source, so its disk carries a run T3 believes is running.
  const asked = Date.now();
  const mid = await threadStart(state, model, 'Run this one command in your shell, in the foreground (not in the background), and wait for it to end: node -e "setTimeout(() => {}, 90000)"  Then reply with the single word: done');
  await sleep(20_000);
  // On a loaded host the turn can still be queued ("waiting") at 20 s: the fork is taken only once T3 shows it
  // running (read every 5 s, at most 60 s more), and the check below is on what was read last before the fork.
  let midShown = await threadShow(state, mid.threadId);
  for (let attempt = 0; attempt < 12 && midShown?.thread?.status !== "running"; attempt += 1) {
    await sleep(5_000);
    midShown = await threadShow(state, mid.threadId);
  }
  check("a turn is in flight in the source when the fork is taken", Boolean(mid.threadId) && midShown?.thread?.status === "running", `thread ${mid.threadId}: ${midShown?.thread?.status}`);
  const began = Date.now();
  const forked = words(await server.callTool("railway_fork", { label: forkLabel, count: 1, size: "small" }));
  say(forked.split("\n")[0]!.slice(0, 300));
  let ready = false;
  let status = "";
  for (let attempt = 0; attempt < 8 && !ready; attempt += 1) {
    status = words(await server.callTool("railway_status", { fork: forkLabel }));
    const record = recordOf(state.copy!.project);
    for (const fork of record?.forks ?? []) if (!state.created.includes(fork.id)) state.created.push(fork.id);
    saveState(state);
    ready = /: READY/.test(status);
  }
  const fork = (recordOf(state.copy!.project)?.forks ?? []).find(entry => entry.label === forkLabel);
  check(`a small fork with a ${idleMinutes}-minute idle timeout is READY`, ready && Boolean(fork?.id), `${fork?.id} ${status.split("\n").slice(0, 2).join(" | ").slice(0, 300)}`);
  const seed = await execInSandbox(state, "cat /work/.rlocal/seed.json | head -c 600", 60_000, fork!.id);
  const live = (await liveSandboxes(state.environmentId!)).find(sandbox => sandbox.id === fork!.id) as any;
  check("the fork's own record of its idle timeout is the short one (what the daemon's linger is derived from)", new RegExp(`"idleTimeoutMinutes":\\s*${idleMinutes}\\b`).test(seed.output), seed.output.replace(/\s+/g, " ").slice(0, 300));
  const midAfter = await threadSettle(state, mid.threadId, 5);
  console.log(`INFO  the source's own turn went on and ended :: ${midAfter.shown?.thread?.status}`);
  facts.fork = { midTurn: { threadId: mid.threadId, requestedAt: new Date(asked).toISOString(), sourceEnded: midAfter.shown?.thread?.status }, id: fork!.id, name: live?.name ?? `${state.sandbox!.name}-${forkLabel}`, label: forkLabel, idleMinutes, readySeconds: Math.round((Date.now() - began) / 1000) };
  finish();
}

// adopt: a fork the AGENT made from inside (so it was taken mid-turn, the asking turn), read BEFORE anything opens it.
if (stage === "adopt") {
  const record = recordOf(state.copy!.project);
  const made = (record?.forks ?? []).find(entry => entry.label === forkLabel) ?? (await liveSandboxes(state.environmentId!)).filter(sandbox => sandbox.sourceSandboxId === state.sandbox!.id).map(sandbox => ({ id: sandbox.id, label: forkLabel })).at(-1);
  if (!check("the fork the agent made from inside is on record", Boolean(made?.id), JSON.stringify(made ?? null))) finish();
  if (!state.created.includes(made!.id)) state.created.push(made!.id);
  saveState(state);
  const live = (await liveSandboxes(state.environmentId!)).find(sandbox => sandbox.id === made!.id) as any;
  const carried = await execInSandbox(state, `${alivePoll}; W=/work/${state.slug}/.railway/local/workspace; echo "__keep $(cat $W/keep.json 2>/dev/null)"; echo "__host $(cat $W/host.json 2>/dev/null) alive: $(P=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid)}catch{console.log("")}' $W/host.json); [ -n "$P" ] && kill -0 $P 2>/dev/null && echo "yes: $(tr '\\0' ' ' < /proc/$P/cmdline | cut -c1-60)" || echo no)"; echo "__runs $(ls $W/runs 2>/dev/null | tr '\n' ' ')"; echo "__session $(ls -la /work/.rlocal 2>/dev/null | awk '{print $NF}' | tr '\n' ' ')"; echo "__keeper $(cat /root/.t3/door-a/keeper.pid 2>/dev/null) running: $(ps -eo args | grep -c '[k]eeper.mjs')"; echo "__env $(cat /root/.t3/userdata/environment-id 2>/dev/null)"; echo "__opened $(cat /root/.t3/rlocal-opened-for 2>/dev/null)"; echo "__settings $(cat /root/.t3/userdata/settings.json 2>/dev/null | tr -d '\n ')"; echo "__t3 $(ps -eo args | grep -c '[t]3 ')"; echo "__inflight $(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare("select status,requested_at from orchestration_v2_projection_runs where completed_at is null").all()))' 2>&1 | tail -n 1)"; echo "__home $(node -e 'try{console.log(JSON.parse(require("fs").readFileSync("/root/.claude.json","utf8")).mcpServers["railway-dev"].env.RAILWAY_MCP_INSIDE)}catch{console.log("")}')"`, 90_000, made!.id);
  writeFileSync(join(dir, `fork-carried.${forkLabel}.txt`), carried.output);
  console.log(carried.output.trim());
  const said = (name: string): string => new RegExp(`^__${name} ?(.*)$`, "m").exec(carried.output)?.[1]?.trim() ?? "";
  const baseEnvironmentId = (await execInSandbox(state, "cat /root/.t3/userdata/environment-id", 30_000)).output.trim().split("\n").at(-1);
  check("as forked from inside, the fork's T3 state holds a run in flight: the turn that asked for the fork", /"status":"running"/.test(said("inflight")), said("inflight"));
  check("as forked, it carries the base's host identity and no host's server runs in it", said("env") === baseEnvironmentId && said("t3") === "0", `environment-id ${said("env")} (base ${baseEnvironmentId}); t3 processes ${said("t3")}; opened-for mark "${said("opened")}"`);
  facts.fork = { baseEnvironmentId, id: made!.id, name: live?.name ?? `${state.sandbox!.name}-${forkLabel}`, label: forkLabel, madeFromInside: true, carried: { alive: said("alive"), keep: said("keep"), host: said("host"), runs: said("runs"), keeper: said("keeper"), settings: said("settings"), home: said("home") } };
  finish();
}

// ---- the stages for a daemon that settles a copy, counts a turn in flight and asks for its session itself (dea8f64) ----

/** What the Mac is doing: said beside every time, because the machine is shared and loaded. */
const os = await import("node:os");
const load = (): string => `load ${os.loadavg().map(value => value.toFixed(1)).join(" ")}`;
const W = `/work/${state.slug}/.railway/local`;
// alive.pid is two lines since 0ed584c (the session's pid, then the sandbox it belongs to): the pid is the first.
const askDaemon = (route: string, pick: string): string => `(cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "${route}", {}, "idle-" + Date.now()); const r = a?.reply ?? {}; console.log(JSON.stringify(${pick}));' 2>&1 | tail -n 1)`;
const T3DB = (sql: string, ...params: string[]): string => `node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");try{const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare(${JSON.stringify(sql)}).all(...${JSON.stringify(params)})))}catch(e){console.log("unreadable: "+e.message)}' 2>&1 | tail -n 1`;
/** One reading of everything a copy's settle and a session concern, with no request to the daemon unless asked. */
const diskRead = (withDaemon: boolean): string => [
  `echo "__at $(date -u +%FT%TZ)"`,
  `echo "__mark $(cat ${W}/workspace/settled-for 2>/dev/null)"`,
  `echo "__settled $(cat ${W}/workspace/settled.json 2>/dev/null | tr -d '\n')"`,
  `echo "__keep $(cat ${W}/workspace/keep.json 2>/dev/null)"`,
  `echo "__hostfile $(cat ${W}/workspace/host.json 2>/dev/null)"`,
  `echo "__session pid file: $(head -n 1 ${W}/alive.pid 2>/dev/null || echo none); running: $(P=$(head -n 1 ${W}/alive.pid 2>/dev/null); [ -n "$P" ] && kill -0 $P 2>/dev/null && echo yes || echo no); ended: $(cat ${W}/alive.ended.json 2>/dev/null | tr -d '\n' || true)"`,
  `echo "__env $(cat /root/.t3/userdata/environment-id 2>/dev/null)"`,
  `echo "__settings $(cat /root/.t3/userdata/settings.json 2>/dev/null | tr -d '\n ')"`,
  `echo "__t3 $(ps -eo args | grep -c '[t]3 serve')"`,
  `echo "__claude $(ps -eo args | grep -c '[c]laude --output-format')"`,
  `echo "__keeper $(ps -eo args | grep -c '[k]eeper.mjs')"`,
  `echo "__runs $(${T3DB("select status,requested_at,completed_at from orchestration_v2_projection_runs order by requested_at")})"`,
  `echo "__notices $(${T3DB("select substr(turn_item_id,-44) id, updated_at from orchestration_v2_projection_turn_items where turn_item_id like ? or turn_item_id like ?", "%server-recovery%", "%restart-continuation%")})"`,
  `echo "__home $(node -e 'try{console.log(JSON.parse(require("fs").readFileSync("/root/.claude.json","utf8")).mcpServers["railway-dev"].env.RAILWAY_MCP_INSIDE)}catch{console.log("")}')"`,
  `echo "__seed $(cat /work/.rlocal/seed.json 2>/dev/null | tr -d '\n' | cut -c1-300)"`,
  ...(withDaemon ? [`echo "__state $( ${askDaemon("/state", "{ carried: r.carried ?? null, clients: r.clients ?? null, sessionAsks: r.sessionAsks ?? null, alive: r.alive ?? null }")})"`, `echo "__host $( ${askDaemon("/host", "r.host ?? null")})"`] : []),
].join("; ");
const saidIn = (output: string) => (name: string): string => new RegExp(`^__${name} ?(.*)$`, "m").exec(output)?.[1]?.trim() ?? "";

// inside-fork: the agent, at home in the base, is asked for a fork. The fork is therefore taken mid-turn (the asking
// turn). Before it is taken the base's T3 settings get a per-project "continue" override set to true, so that the
// settle has both the server's setting and an override to deal with. Run with the base's door open.
if (stage === "inside-fork") {
  const { liveSandboxes: live } = await import("../../src/raildev.ts");
  const before = new Set((await live(state.environmentId!)).map(sandbox => sandbox.id));
  const prompt = `Make one small fork of this sandbox called ${forkLabel} and wait until it is ready. Then run this in your own shell here and show me exactly what it printed: curl -s http://api.localhost/health . Last, in one sentence: which sandbox is your workspace now, this one or the fork?`;
  const started = await threadStart(state, model, prompt);
  if (!check("the asking turn is started on the base's own server", Boolean(started.threadId), started.raw.slice(0, 200))) finish();
  const projectId = /"projectId":"([^"]+)"/.exec(started.raw)?.[1] ?? "";
  const wrote = await sshScript(state, `S=/root/.t3/userdata/settings.json; cp -p $S /root/.t3/door-a/settings.base-before 2>/dev/null; echo "__before $(cat $S 2>/dev/null | tr -d '\\n ')"; node -e 'const fs=require("fs");const f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};j.projectSettingsOverrides={...(j.projectSettingsOverrides||{}),[process.argv[2]]:{...((j.projectSettingsOverrides||{})[process.argv[2]]||{}),continueThreadsAfterServerUpdate:true}};fs.writeFileSync(f,JSON.stringify(j,null,2)+"\\n")' $S ${quote(projectId)}; echo "__after $(cat $S | tr -d '\\n ')"\n`, { timeoutMs: 30_000 });
  writeFileSync(join(dir, `inside-fork.${forkLabel}.base-settings.txt`), wrote.stdout);
  check("the base's T3 settings carry a per-project override that says continue (written before the fork is taken)", Boolean(projectId) && new RegExp(`"${projectId}":\\{"continueThreadsAfterServerUpdate":true`).test(saidIn(wrote.stdout)("after")), `project ${projectId}; ${saidIn(wrote.stdout)("after").slice(0, 300)}`);
  const settled = await threadSettle(state, started.threadId, 25);
  const steps = await threadSteps(state, started.threadId);
  const made = (await live(state.environmentId!)).filter(sandbox => !before.has(sandbox.id) && sandbox.sourceSandboxId === state.sandbox!.id);
  for (const each of made) if (!state.created.includes(each.id)) state.created.push(each.id);
  saveState(state);
  const reply = (repliesOf(settled.shown).at(-1) ?? "").replace(/\s+/g, " ");
  check("the turn completed and the platform lists one new fork of the base", settled.settled && settled.shown?.thread?.status === "completed" && made.length === 1, `${settled.seconds} s (${load()}); status ${settled.shown?.thread?.status}; forks: ${made.map(each => `${each.id} ${(each as any).name ?? ""} ${each.status}`).join(", ") || "none"}; steps: ${steps.map(step => step.tool).join(" > ").slice(0, 500)}`);
  const forkStatus = steps.find(step => step.tool === "railway_status" && /fork/.test(inputText(step)));
  check("railway_status {fork} from inside says the workspace is still the sandbox the agent is in, and that what follows is ANOTHER sandbox", Boolean(forkStatus) && /Your workspace is still the sandbox you are in/.test(forkStatus!.output) && /ANOTHER sandbox/.test(forkStatus!.output), (forkStatus?.output ?? "no railway_status {fork} step").replace(/\\n/g, " | ").slice(0, 420));
  const curl = steps.find(step => /api\.localhost\/health/.test(inputText(step)));
  check("from the agent's own shell, http://api.localhost/health answers (the router's loopback name)", Boolean(curl) && /"?ok"?|status|health|\{/.test(curl!.output) && !/Could not resolve|Connection refused|exit code [1-9]/i.test(curl!.output), (curl?.output ?? "no such command in the thread").replace(/\s+/g, " ").slice(0, 300));
  check("the agent says its workspace is this sandbox, not the fork", /this (one|sandbox)|still|launchpad-[0-9a-f]{4}\b(?!-)/i.test(reply.slice(-400)), reply.slice(-400));
  writeFileSync(join(dir, `inside-fork.${forkLabel}.reply.txt`), `${redact(repliesOf(settled.shown).at(-1) ?? "")}\n`);
  const baseEnvironmentId = (await execInSandbox(state, "cat /root/.t3/userdata/environment-id", 30_000)).output.trim().split("\n").at(-1);
  facts.fork = { id: made[0]?.id, name: (made[0] as any)?.name ?? `${state.sandbox!.name}-${forkLabel}`, label: forkLabel, madeFromInside: true, baseEnvironmentId, projectId, askingThread: started.threadId };
  finish();
}
const fork = facts.fork as { id: string; name: string; label: string };
if (!fork?.id) {
  console.log("no fork on record: run the fork or inside-fork stage first");
  process.exit(2);
}

// carried: the fork as the product left it (READY: its daemon has settled the copy), read BEFORE any door opens it.
if (stage === "carried") {
  const read = await execInSandbox(state, diskRead(true), 90_000, fork.id);
  writeFileSync(join(dir, `fork-carried.${fork.label}.txt`), redact(read.output));
  console.log(redact(read.output).trim());
  const said = saidIn(read.output);
  const settled = (() => { try { return JSON.parse(said("settled")); } catch { return undefined; } })();
  check("the daemon's mark names this fork, and its record says the disk came from the base", said("mark") === fork.id && settled?.copy === true && settled?.from === state.sandbox!.id, `settled-for ${said("mark")}; settled.json from ${settled?.from} cleared: ${(settled?.cleared ?? []).join("; ").slice(0, 500)}`);
  check("no host's server runs on the fork, and the carried host identity is gone (T3 will mint one)", said("t3") === "0" && said("env") === "", `t3 serve processes ${said("t3")}; environment-id "${said("env")}" (the base's: ${facts.fork.baseEnvironmentId})`);
  const settings = said("settings");
  const stripped = settings.replace(/"projectSettingsOverrides":\{.*\}\}/, "");
  check("T3's leave to continue turns is off on the fork: the server's setting AND the per-project override", /"continueThreadsAfterServerUpdate":false/.test(stripped) && !/"continueThreadsAfterServerUpdate":true/.test(settings), settings.slice(0, 400));
  check("T3's own state still holds the run that was in flight when the disk was copied (it is T3's recovery that ends it, when its server starts)", /"status":"running"[^}]*"completed_at":null/.test(said("runs")), said("runs").slice(-400));
  check("no hold and no host registration were carried", said("keep") === "" && said("hostfile") === "", `keep.json "${said("keep")}"; host.json "${said("hostfile")}"`);
  console.log(`INFO  the daemon's /state on the fork, before any door :: ${said("state").slice(0, 900)}`);
  console.log(`INFO  the carried MCP registration's home :: ${said("home")} (the fork is ${fork.id})`);
  facts.carried = { mark: said("mark"), settled, settings, state: said("state"), session: said("session"), home: said("home") };
  finish();
}

// settled2: after the fork's door was opened with --no-settle --no-keeper --register none (the stand-in only starts
// T3's server): what the daemon's settle and T3's own recovery did between them.
if (stage === "settled2") {
  const door = JSON.parse(readFileSync(join(dir, `door-${fork.label}.json`), "utf8"));
  check("the door did not judge or settle anything itself and started no keeper", /not judged by the door/.test(door.host.carried ?? "") && /off/.test(door.host.keeper ?? ""), `carried: ${door.host.carried}; keeper: ${door.host.keeper}; registered: ${door.host.registered}`);
  await sleep(Number(option("--after", "75")) * 1000);
  const read = await execInSandbox(state, diskRead(true), 90_000, fork.id);
  writeFileSync(join(dir, `fork-open.${fork.label}.settled.txt`), redact(read.output));
  console.log(redact(read.output).trim());
  const said = saidIn(read.output);
  const runs = (() => { try { return JSON.parse(said("runs")) as Array<{ status: string; requested_at: string; completed_at: string | null }>; } catch { return []; } })();
  const cancelled = runs.filter(run => run.status === "cancelled").at(-1);
  check("T3's recovery ended the carried run, and NO run was started after it", runs.length > 0 && runs.every(run => run.completed_at !== null) && Boolean(cancelled) && !runs.some(run => run.requested_at > cancelled!.requested_at), said("runs").slice(-500));
  check("T3 wrote its 'Server restarted' notice and no restart-continuation", /server-recovery/.test(said("notices")) && !/restart-continuation/.test(said("notices")), said("notices").slice(0, 400));
  check("no agent process was started on the fork (no model call), and no keeper runs", said("claude") === "0" && said("keeper") === "0", `claude ${said("claude")}; keeper ${said("keeper")}`);
  check("the fork has a host identity of its own", said("env") !== "" && said("env") !== facts.fork.baseEnvironmentId, `environment-id ${said("env")} (the base's: ${facts.fork.baseEnvironmentId})`);
  const settings = said("settings");
  check("T3's settings are back as the base had them: the per-project override says continue again, the server's setting is not forced off", new RegExp(`"${facts.fork.projectId}":\\{"continueThreadsAfterServerUpdate":true`).test(settings) && !/"continueThreadsAfterServerUpdate":false/.test(settings), settings.slice(0, 400));
  const stateSaid = said("state");
  check("the daemon's own record says who put them back", /"restored":\[[^\]]*"by":"(recovery|bound)"/.test(stateSaid), stateSaid.slice(0, 700));
  check("the daemon registered the host's server by itself (nobody called /host)", /"pid":\d+/.test(said("host")), `${said("host")}; the door's own registration: ${door.host.registered}`);
  const shown = facts.fork.askingThread ? await threadShow(state, facts.fork.askingThread, fork.id) : undefined;
  check("the carried threads are listed and readable on the fork", Boolean(shown?.thread) && (shown?.messages?.length ?? 0) > 0, `the asking thread there: status ${shown?.thread?.status}, ${shown?.messages?.length} message(s)`);
  facts.settled2 = { environmentId: said("env"), state: stateSaid, settings };
  finish();
}

// think2: gate 6c with no keeper. A quiet stretch with the door attached until the counted session has ended by
// linger; then a turn (the daemon sees it in T3's own state, asks its attached client for a session, the client
// starts one); the agent is stopped mid-turn, the door is killed, and nothing touches the sandbox for the wait.
if (stage === "think2") {
  const door = state.doors[fork.label];
  if (!check("the fork's door is open (the product's relay attached; no keeper)", Boolean(door) && alive(door!.pid), door ? `pid ${door.pid}` : "none")) finish();
  // 1. Quiet until the session has ended. Reading a file through the platform's exec asks the daemon nothing.
  let ended = "";
  const quietBegan = Date.now();
  while (!ended && Date.now() - quietBegan < (idleMinutes / 2 + 4) * 60_000) {
    await sleep(30_000);
    const read = await execInSandbox(state, `echo "__ended $(cat ${W}/alive.ended.json 2>/dev/null | tr -d '\\n')"; echo "__pid $(head -n 1 ${W}/alive.pid 2>/dev/null)"`, 30_000, fork.id);
    ended = saidIn(read.output)("pid") === "" ? saidIn(read.output)("ended") : "";
  }
  if (!check("left quiet with the door attached, the counted session ended by itself after one linger", /no work in hand/.test(ended), `${ended || "it did not end"}; waited ${Math.round((Date.now() - quietBegan) / 1000)} s (${load()})`)) finish();
  // 2. A turn; the daemon's ask; the session again.
  const nonce = `think${Date.now().toString(36)}`;
  const started = await threadStart(state, model, `Run this one command in your shell, in the foreground (not in the background), and wait for it to end: node -e "setTimeout(() => {}, 40000)"  When it has finished, create the file THINK.md at the top of the repository containing exactly the line: ${nonce}`, fork.id);
  if (!check("a turn is started on the fork's own server", Boolean(started.threadId), started.raw.slice(0, 200))) finish();
  const turnAt = Date.now();
  facts.think = { threadId: started.threadId, nonce };
  let stopped = "";
  for (let attempt = 0; attempt < 40 && !stopped; attempt += 1) {
    await sleep(3000);
    const ran = await sshScript(state, `S=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)'); C=$(pgrep -P $S -f 'claude --output-format' | head -1); if [ -n "$C" ] && pgrep -f 'setTimeout.*40000' >/dev/null; then kill -STOP $C && echo "__stopped $C $(awk '{print $3}' /proc/$C/stat) at $(date -u +%T)"; fi\n`, { sandboxId: fork.id, timeoutMs: 30_000 });
    stopped = /^__stopped (.*)$/m.exec(ran.stdout)?.[1] ?? "";
  }
  if (!check("mid-turn, while its shell command runs, the agent's process is stopped (SIGSTOP): a think the daemon cannot see in CPU or files", /^\d+ T /.test(stopped), stopped || "the agent's sleep was never seen")) finish();
  // The session must be back BEFORE the door goes: wait for it (the daemon asks at most every 30 s), reading the file only.
  let back = "";
  for (let attempt = 0; attempt < 16 && !/running: yes/.test(back); attempt += 1) {
    await sleep(5000);
    back = saidIn((await execInSandbox(state, `echo "__session pid file: $(head -n 1 ${W}/alive.pid 2>/dev/null || echo none); running: $(P=$(head -n 1 ${W}/alive.pid 2>/dev/null); [ -n "$P" ] && kill -0 $P 2>/dev/null && echo yes || echo no)"`, 30_000, fork.id)).output)("session");
  }
  const doorLog = existsSync(door!.log) ? readFileSync(door!.log, "utf8") : "";
  const before = await execInSandbox(state, `echo "__state $( ${askDaemon("/state", "{ clients: r.clients ?? null, sessionAsks: r.sessionAsks ?? null, alive: r.alive ?? null }")})"`, 60_000, fork.id);
  writeFileSync(join(dir, `think2.${fork.label}.before-door-killed.txt`), redact(`${back}\n${before.output}\n`));
  check("with a turn in flight and no session, the daemon asked its attached client and the session runs again: nobody else started it", /running: yes/.test(back) && /"asked":[1-9]/.test(before.output), `${back}; ${saidIn(before.output)("state").slice(0, 600)}; ${Math.round((Date.now() - turnAt) / 1000)} s after the turn began (${load()})`);
  const stoppedAt = Date.now();
  const doorPid = door!.pid;
  killPid(doorPid, "SIGTERM");
  await sleep(2000);
  check("the laptop side is gone: the fork's door process has exited", !alive(doorPid), `pid ${doorPid}; its log's last line: ${doorLog.trim().split("\n").at(-1)?.slice(0, 160) ?? ""}`);
  const waitMinutes = Number(option("--wait", String(Math.ceil(idleMinutes * 1.5))));
  const seen: string[] = [];
  for (let minute = 1; minute <= waitMinutes; minute += 1) {
    await sleep(60_000);
    const status = await listed(fork.id).catch(() => "list failed");
    seen.push(`${minute}m ${status}`);
    say(`untouched for ${minute} min: ${status} (${load()})`);
  }
  const still = await listed(fork.id);
  check(`after ${waitMinutes} minutes untouched (idle timeout ${idleMinutes} min, linger ${idleMinutes / 2} min), agent stopped mid-turn, no laptop, no keeper: the sandbox is still there`, still === "RUNNING", seen.join(", "));
  // Read only now, at the end of the wait: the first thing asked of the sandbox since the door went.
  const after = await execInSandbox(state, `${diskRead(true)}; echo "__alive $( ${askDaemon("/alive", "r")})"; C=$(pgrep -f 'claude --output-format' | head -1); echo "__proc $C $(awk '{print $3}' /proc/$C/stat 2>/dev/null)"; kill -CONT $C 2>/dev/null; echo "__continued $C at $(date -u +%T)"`, 90_000, fork.id).catch(error => ({ status: 1, output: String(error) }));
  writeFileSync(join(dir, `think2.${fork.label}.after-wait.txt`), redact(after.output));
  const said = saidIn(after.output);
  check("what held it: the counted session still running, on the daemon's own count of a turn in flight (no hold, no keeper)", /running: yes/.test(said("session")) && /"work":\[[^\]]*\S/.test(said("alive")) && said("keep") === "" && said("keeper") === "0", `${said("session")}; /alive ${said("alive").slice(0, 300)}; keep.json "${said("keep")}"; keeper processes ${said("keeper")}`);
  check("the daemon's own count of attached clients at the end of the wait is zero", /"clients":0\b/.test(said("state")) || /"clients":\[\]/.test(said("state")), `${said("state").slice(0, 500)}; idle timeout in force: ${/"idleTimeoutMinutes":\s*([0-9.]+)/.exec(said("seed"))?.[1] ?? "?"} min; during the wait this harness read only the platform's list of sandboxes`);
  const settledTurn = await threadSettle(state, started.threadId, 6, fork.id);
  const file = await execInSandbox(state, `cat /work/${state.slug}/THINK.md 2>&1 | head -2`, 60_000, fork.id);
  check("continued, the turn completed and did its work", settledTurn.settled && settledTurn.shown?.thread?.status === "completed" && file.output.includes(nonce), `status ${settledTurn.shown?.thread?.status}; THINK.md: ${file.output.trim().slice(0, 80)}`);
  facts.think = { ...facts.think, stoppedSeconds: Math.round((Date.now() - stoppedAt) / 1000), seen, reply: (repliesOf(settledTurn.shown).at(-1) ?? "").slice(0, 300), settledAt: new Date().toISOString() };
  finish();
}


if (stage === "settled") {
  // The fork was taken while a turn was in flight in its source; its door has been opened (the host script settles the carried state).
  const facts5 = JSON.parse(readFileSync(join(dir, `door-${fork.label}.json`), "utf8"));
  console.log(`INFO  the host script said :: carried: ${facts5.host.carried} | settled: ${facts5.host.settled}`);
  check("the opener saw the carried state: T3's state with its identity removed by railway_open, and a run in flight", /^yes/.test(facts5.host.carried ?? "") && /runs in flight in the carried state: [1-9]/.test(facts5.host.carried ?? ""), facts5.host.carried ?? "");
  const openedText = readFileSync(join(dir, `door-${fork.label}.railway_open.txt`), "utf8");
  console.log(`INFO  railway_open on the fork said :: ${openedText.split("\n").filter(line => /carried|environment id|NOT DONE/i.test(line)).join(" | ").slice(0, 700)}`);
  check("railway_open on the fork, called before T3's server was started, says it removed the carried environment id (no NOT DONE for it)", /carried/i.test(openedText) && !/NOT DONE[^\n]*carried environment id/i.test(openedText), openedText.split("\n").filter(line => /carried|environment id/i.test(line)).join(" | ").slice(0, 500));
  await sleep(45_000);
  const read = await sshScript(state, `echo "__runs $(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare("select status,requested_at,completed_at from orchestration_v2_projection_runs order by requested_at").all()))' | tail -n 1)"; echo "__notices $(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare("select type,updated_at,substr(turn_item_id,-40) id from orchestration_v2_projection_turn_items where turn_item_id like ? or turn_item_id like ?").all("%server-recovery%","%restart-continuation%")))' | tail -n 1)"; echo "__claude $(ps -eo etimes,args | grep -c '[c]laude --output-format')"; echo "__env $(cat /root/.t3/userdata/environment-id)"; echo "__mark $(cat /root/.t3/rlocal-opened-for)"; echo "__settings $(cat /root/.t3/userdata/settings.json 2>/dev/null | tr -d '\n ')"; tail -n 3 /root/.t3/door-a/keeper.log\n`, { sandboxId: fork.id, timeoutMs: 60_000 });
  const said = (name: string): string => new RegExp(`^__${name} ?(.*)$`, "m").exec(read.stdout)?.[1]?.trim() ?? "";
  writeFileSync(join(dir, "fork-open.settled.txt"), read.stdout);
  const runs = JSON.parse(said("runs") || "[]") as Array<{ status: string; requested_at: string; completed_at: string | null }>;
  const forkedAt = facts.fork.midTurn?.requestedAt ?? "";
  check("a minute after T3's server started on the fork: the carried in-flight run is cancelled, and NO run was started after it", runs.length > 0 && runs.every(run => run.completed_at !== null) && runs.some(run => run.status === "cancelled") && !runs.some(run => run.requested_at > (runs.find(entry => entry.status === "cancelled")?.requested_at ?? "")), said("runs"));
  check("T3 wrote its own 'Server restarted' notice and no restart-continuation", /server-recovery/.test(said("notices")) && !/restart-continuation/.test(said("notices")), said("notices"));
  check("no agent process was started on the fork (no model call)", said("claude") === "0", `claude processes: ${said("claude")}; keeper: ${read.stdout.split("\n").filter(line => /idle|holding/.test(line)).at(-1) ?? ""}`);
  check("the fork has an identity of its own, marked as minted for it, and T3's setting is back as it was", said("env") !== "" && said("env") !== facts.fork.baseEnvironmentId && said("mark") === fork.id && !/continueThreadsAfterServerUpdate/.test(said("settings")), `environment-id ${said("env")} (the base's: ${facts.fork.baseEnvironmentId}); railway_open's mark /root/.t3/rlocal-opened-for "${said("mark")}"; settings ${said("settings")}`);
  const gate2 = readFileSync(join(dir, "gate-2.thread"), "utf8").trim();
  const shown = await threadShow(state, gate2, fork.id);
  check("the carried threads are still listed and readable on the fork", shown?.thread?.status === "completed" && repliesOf(shown).length > 0, `gate 2's thread: status ${shown?.thread?.status}, ${repliesOf(shown).length} assistant message(s)`);
  if (facts.fork.midTurn?.threadId) {
    const cut = await threadShow(state, facts.fork.midTurn.threadId, fork.id);
    console.log(`INFO  the thread that was mid-turn, on the fork :: status ${cut?.thread?.status}; activeRunId ${cut?.thread?.activeRunId}; messages ${cut?.messages?.length}`);
    facts.settledThread = { status: cut?.thread?.status, activeRunId: cut?.thread?.activeRunId ?? null, forkedAt };
  }
  finish();
}

if (stage === "pair" || stage === "resumed-app") {
  const { confirmBackend, deliverLink, environmentsText, openDesktop } = await import("./desktop.ts");
  const { appLink, createPairing, pairUrl } = await import("./lib.ts");
  const opened = await openDesktop(state);
  const page = opened.page;
  if (stage === "pair") {
    const door = state.doors[fork.label]!;
    const hostname = (await execInSandbox(state, "hostname", 30_000, fork.id)).output.trim().split("\n").at(-1)!;
    deliverLink(state, readFileSync(door.linkFile, "utf8").trim());
    const asked = await confirmBackend(page, `http://127.0.0.1:${door.localPort}`, state.slug!);
    await sleep(6000);
    const environments = await environmentsText(page);
    check("the fork, opened with an identity of its own, is added to the app as another environment with one click", /Add the backend at/.test(asked.question) && environments.includes(hostname), `${asked.question}; ${hostname} listed: ${environments.includes(hostname)}`);
    facts.pair = { hostname, localPort: door.localPort, environmentId: JSON.parse(readFileSync(join(dir, `door-${fork.label}.json`), "utf8")).host.environmentId };
  } else {
    const hostname = (await execInSandbox(state, "hostname", 30_000, facts.resume.id)).output.trim().split("\n").at(-1)!;
    const began = Date.now();
    let text = "";
    const label = facts.pair.hostname as string;
    const connected = async (): Promise<boolean> => {
      text = await environmentsText(page);
      const at = text.indexOf(label) === -1 ? text.indexOf(hostname) : text.indexOf(label);
      return at !== -1 && !/Reconnecting|Retry|Offline/.test(text.slice(at + label.length, at + label.length + 40));
    };
    const { waitFor } = await import("./cdp.ts");
    // What shortens T3's backoff? In order: nothing (20 s), the window being focused and told it is online, then the
    // app's own retry control on the Connections page.
    const how: string[] = [];
    let back = await waitFor("by itself in 20 s", 20_000, connected, 4000).then(() => true, () => false);
    how.push(`left alone 20 s: ${back ? "connected" : "still reconnecting"}`);
    if (!back) {
      await page.send("Page.bringToFront").catch(() => {});
      await page.evaluate(`(window.dispatchEvent(new Event('focus')), window.dispatchEvent(new Event('online')), document.dispatchEvent(new Event('visibilitychange')), true)`);
      back = await waitFor("after focus", 15_000, connected, 3000).then(() => true, () => false);
      how.push(`window focused and told it is online, 15 s: ${back ? "connected" : "still reconnecting"}`);
    }
    if (!back) {
      await page.evaluate(`location.hash = '#/settings/connections'`);
      await sleep(2000);
      const controls = await page.evaluate<string[]>(`[...document.querySelectorAll('button,[role=button]')].filter(e => e.getBoundingClientRect().width > 0).map(e => ((e.getAttribute('aria-label') || '') + '|' + (e.innerText || '').trim()).slice(0, 60)).filter(t => /retry|reconnect/i.test(t))`);
      const spot = await page.evaluate<{ x: number; y: number } | undefined>(`(() => { for (const e of document.querySelectorAll('button,[role=button]')) { const t = (e.getAttribute('aria-label') || '') + ' ' + (e.innerText || ''); const b = e.getBoundingClientRect(); if (/retry connection|^\\s*reconnect|retry/i.test(t) && b.width > 0) return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; } return undefined; })()`);
      await page.screenshot(join(dir, "idle-resumed-retry.png")).catch(() => {});
      if (spot) await page.click(spot.x, spot.y);
      await page.evaluate("history.back()");
      back = spot ? await waitFor("after the retry control", 30_000, connected, 3000).then(() => true, () => false) : false;
      how.push(`the app's own retry control (${controls.join(", ") || "none found on the Connections page"}): ${spot ? (back ? "connected" : "still reconnecting after 30 s") : "not clicked"}`);
    }
    if (!back) {
      back = await waitFor("by itself, T3's backoff", 420_000, connected, 5000).then(() => true, () => false);
      how.push(`left to T3's backoff: ${back ? `connected ${Math.round((Date.now() - began) / 1000)} s after this check began` : "not connected in 7 min"}`);
    }
    console.log(`INFO  what shortened the wait :: ${how.join(" | ")}`);
    facts.reconnectHow = how;
    console.log(`INFO  Settings > Connections :: ${text.slice(0, 700)}`);
    console.log(`INFO  hostnames :: before the idle-out ${facts.pair.hostname}; resumed ${hostname}`);
    check("with no new link and no click, the app reconnects to the RESUMED sandbox as the environment it had saved (same environment-id on the captured disk, the door on the same local port)", back && facts.resume.environmentId === facts.pair.environmentId, `environment-id before ${facts.pair.environmentId}, on the resumed disk ${facts.resume.environmentId}; ${Math.round((Date.now() - began) / 1000)} s`);
    await page.evaluate(`location.hash = ${JSON.stringify(`#/${facts.resume.environmentId}/${facts.think.threadId}`)}`);
    await sleep(6000);
    const window = (await page.text()).replace(/\s+/g, " ");
    await page.screenshot(join(dir, "idle-resumed-app.png")).catch(() => {});
    check("the app shows the thread from before the idle-out, served from the resumed disk", window.includes("THINK.md"), window.slice(0, 300));
  }
  page.close();
  finish();
}

if (stage === "restart") {
  // A second, plain restart of T3's server on the fork with no run in flight and the setting restored: nothing starts.
  const before = await sshScript(state, `RPID=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)'); echo "__settings $(cat /root/.t3/userdata/settings.json 2>/dev/null | tr -d '\n ')"; echo "__env $(cat /root/.t3/userdata/environment-id)"; echo "__runs $(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(d.prepare("select count(*) c from orchestration_v2_projection_runs").get().c)' | tail -n 1)"; kill $RPID; for i in $(seq 1 40); do kill -0 $RPID 2>/dev/null || break; sleep 0.5; done; echo "__stopped $(kill -0 $RPID 2>/dev/null && echo no || echo yes)"\n`, { sandboxId: fork.id, timeoutMs: 90_000 });
  const was = (name: string): string => new RegExp(`^__${name} ?(.*)$`, "m").exec(before.stdout)?.[1]?.trim() ?? "";
  const { startHost } = await import("./lib.ts");
  const host = await startHost(state, { sandboxId: fork.id, register: "none" });
  await sleep(40_000);
  const after = await sshScript(state, `echo "__env $(cat /root/.t3/userdata/environment-id)"; echo "__runs $(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(d.prepare("select count(*) c from orchestration_v2_projection_runs").get().c)' | tail -n 1)"; echo "__claude $(ps -eo args | grep -c '[c]laude --output-format')"; echo "__settings $(cat /root/.t3/userdata/settings.json 2>/dev/null | tr -d '\n ')"\n`, { sandboxId: fork.id, timeoutMs: 60_000 });
  const now = (name: string): string => new RegExp(`^__${name} ?(.*)$`, "m").exec(after.stdout)?.[1]?.trim() ?? "";
  check("before the restart the setting was back as it was (T3's own continuation is on again)", !/"continueThreadsAfterServerUpdate":false/.test(was("settings").replace(/"projectSettingsOverrides":\{.*?\}\}/, "")) || /"continueThreadsAfterServerUpdate":true/.test(was("settings")), was("settings"));
  check("a second, plain restart of T3's server on the fork (no run in flight) starts nothing: same runs, no agent process, same identity, not treated as carried", host.ok && /^no/.test(host.carried) && now("runs") === was("runs") && now("claude") === "0" && now("env") === was("env"), `server ${host.server}; carried: ${host.carried}; runs ${was("runs")} -> ${now("runs")}; claude processes ${now("claude")}; environment-id ${now("env")}`);
  finish();
}

if (stage === "think") {
  const door = state.doors[fork.label];
  check("the fork's door is open (railway_open, T3's server, the keeper)", Boolean(door) && alive(door!.pid), door ? `pid ${door.pid}` : "none");
  const nonce = `think${Date.now().toString(36)}`;
  const started = await threadStart(state, model, `Run this one command in your shell, in the foreground (not in the background), and wait for it to end: node -e "setTimeout(() => {}, 40000)"  When it has finished, create the file THINK.md at the top of the repository containing exactly the line: ${nonce}`, fork.id);
  if (!check("a turn is started on the fork's own server", Boolean(started.threadId), started.raw.slice(0, 200))) finish();
  facts.think = { threadId: started.threadId, nonce };
  // Wait for the agent's sleep to be running, then stop the agent's process: from here it burns nothing.
  let stopped = "";
  for (let attempt = 0; attempt < 40 && !stopped; attempt += 1) {
    await sleep(3000);
    const ran = await sshScript(state, `S=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)'); C=$(pgrep -P $S -f 'claude --output-format' | head -1); if [ -n "$C" ] && pgrep -f 'setTimeout.*40000' >/dev/null; then kill -STOP $C && echo "__stopped $C $(awk '{print $3}' /proc/$C/stat) at $(date -u +%T)"; fi\n`, { sandboxId: fork.id, timeoutMs: 30_000 });
    stopped = /^__stopped (.*)$/m.exec(ran.stdout)?.[1] ?? "";
  }
  if (!check("mid-turn, while its shell command runs, the agent's process is stopped (SIGSTOP): a think the daemon cannot see", /^\d+ T /.test(stopped), stopped || "the agent's sleep was never seen")) finish();
  const stoppedAt = Date.now();
  const doorPid = door!.pid;
  killPid(doorPid, "SIGTERM");
  await sleep(2000);
  check("the laptop side is gone: the fork's door process has exited", !alive(doorPid), `pid ${doorPid}`);
  // Three lingers and more than the whole idle timeout, with nothing asked of the sandbox: only the platform's list is read.
  const waitMinutes = Number(option("--wait", String(Math.ceil(idleMinutes * 1.5))));
  const seen: string[] = [];
  for (let minute = 1; minute <= waitMinutes; minute += 1) {
    await sleep(60_000);
    const status = await listed(fork.id).catch(() => "list failed");
    seen.push(`${minute}m ${status}`);
    say(`untouched for ${minute} min: ${status}`);
  }
  const still = await listed(fork.id);
  check(`after ${waitMinutes} minutes untouched (idle timeout ${idleMinutes} min, linger ${idleMinutes / 2} min), agent stopped mid-turn and no laptop: the sandbox is still there`, still === "RUNNING", seen.join(", "));
  const after = await sshScript(state, `tail -n 4 /root/.t3/door-a/keeper.log; echo "__keep $(cat /work/${state.slug}/.railway/local/workspace/keep.json 2>/dev/null)"; ${alivePoll}; echo "__idle $(node -e 'console.log(JSON.parse(require("fs").readFileSync("/work/.rlocal/seed.json","utf8")).idleTimeoutMinutes)') minutes (the fork's seed record)"; cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/state", {}, "idle-" + Date.now()); console.log("__clients " + a?.reply?.clients + " attached; session " + JSON.stringify(a?.reply?.alive?.session ?? null));' 2>&1 | tail -n 1; C=$(pgrep -f 'claude --output-format' | head -1); echo "__state $(awk '{print $3}' /proc/$C/stat)"; kill -CONT $C; echo "__continued $C"\n`, { sandboxId: fork.id, timeoutMs: 60_000 }).catch(error => ({ stdout: String(error) }));
  check("what held it: the keeper inside, renewing an explicit hold because T3's own state had a run in flight", /holding: 1 run\(s\) in flight/.test(after.stdout) && /kept until/.test(after.stdout), after.stdout.replace(/\s+/g, " ").slice(0, 700));
  check("the daemon's own count of attached clients at the end of the wait is zero (read after the wait, on the request that ended it)", /__clients 0 attached/.test(after.stdout), `${/^__clients .*$/m.exec(after.stdout)?.[0] ?? "not read"}; ${/^__idle .*$/m.exec(after.stdout)?.[0] ?? ""}; during the wait this harness ran nothing in the sandbox: it read only the platform's list of sandboxes`);
  const settled = await threadSettle(state, started.threadId, 6, fork.id);
  const file = await execInSandbox(state, `cat /work/${state.slug}/THINK.md 2>&1 | head -2`, 60_000, fork.id);
  check("continued, the turn completed and did its work", settled.settled && settled.shown?.thread?.status === "completed" && file.output.includes(nonce), `status ${settled.shown?.thread?.status}; THINK.md: ${file.output.trim().slice(0, 80)}`);
  facts.think = { ...facts.think, stoppedSeconds: Math.round((Date.now() - stoppedAt) / 1000), seen, reply: (repliesOf(settled.shown).at(-1) ?? "").slice(0, 300), settledAt: new Date().toISOString() };
  finish();
}

// pair2: the fork's door is open; the isolated app is given its link and one click adds it (the lock is held by the caller).
if (stage === "pair2") {
  const { confirmBackend, deliverLink, environmentsText, openDesktop } = await import("./desktop.ts");
  const door = state.doors[fork.label]!;
  const opened = await openDesktop(state);
  const page = opened.page;
  const hostname = (await execInSandbox(state, "hostname", 30_000, fork.id)).output.trim().split("\n").at(-1)!;
  deliverLink(state, readFileSync(door.linkFile, "utf8").trim());
  const asked = await confirmBackend(page, `http://127.0.0.1:${door.localPort}`, state.slug!);
  await sleep(6000);
  const environments = await environmentsText(page);
  writeFileSync(join(dir, `app.${fork.label}.paired.txt`), redact(environments));
  check("the fork is added to the app as an environment with one click", /Add the backend at/.test(asked.question) && asked.connected && (environments.includes(hostname) || environments.includes(String(door.localPort))), `${asked.question}; connected ${asked.connected}; Connections lists it: by hostname ${environments.includes(hostname)}, by port ${environments.includes(String(door.localPort))}`);
  facts.pair = { hostname, localPort: door.localPort, environmentId: JSON.parse(readFileSync(join(dir, `door-${fork.label}.json`), "utf8")).host.environmentId, environments: environments.slice(0, 900) };
  page.close();
  finish();
}

// resume2: railway_up resume=<name> from a fresh checkout, then the disk as the product left it, before any door.
if (stage === "resume2") {
  const copy = facts.resume?.copy ?? prepareCopy(`door-a-${label}-resume`);
  facts.resume = { copy };
  writeFileSync(factsFile, `${JSON.stringify(facts, null, 2)}\n`);
  serverEnv(copy.project, join(dir, "idle-resume.mcp-trace.jsonl"));
  process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES = "60";
  const server = await import("../../mcp/server.ts");
  const began = Date.now();
  const up = words(await server.callTool("railway_up", { target: "sandbox", resume: fork.name }));
  say(up.split("\n")[0]!.slice(0, 400));
  let status = "";
  let ready = false;
  for (let attempt = 0; attempt < 8 && !ready; attempt += 1) {
    status = words(await server.callTool("railway_status", {}));
    const record = recordOf(copy.project);
    if (record?.id && !state.created.includes(record.id)) state.created.push(record.id);
    saveState(state);
    ready = /: READY/.test(status);
  }
  const record = recordOf(copy.project);
  writeFileSync(join(dir, "resume.status.txt"), redact(`${up}\n----\n${status}\n`));
  check(`railway_up resume="${fork.name}" from a fresh checkout brings a sandbox up`, ready && Boolean(record?.id), `${record?.id} (${record?.name}) in ${Math.round((Date.now() - began) / 1000)} s (${load()}); ${status.split("\n").slice(0, 3).join(" | ").slice(0, 500)}`);
  if (!record?.id) finish();
  const read = await execInSandbox(state, `${diskRead(true)}; echo "__think $(cat /work/${state.slug}/THINK.md 2>/dev/null)"; echo "__git $(cd /work/${state.slug} && git status --porcelain | tr '\n' ' ')"; echo "__versions $(ls /root/.t3/runtime/versions 2>/dev/null | tr '\n' ' ')"; echo "__threads $(${T3DB("select thread_id, status from orchestration_v2_projection_runs order by requested_at")})"`, 90_000, record.id);
  writeFileSync(join(dir, "resume.disk.txt"), redact(read.output));
  console.log(redact(read.output).trim());
  const said = saidIn(read.output);
  const settled = (() => { try { return JSON.parse(said("settled")); } catch { return undefined; } })();
  check("the resumed disk has the workspace as the turn left it: the uncommitted file the stopped-then-continued turn wrote", said("think") === facts.think?.nonce, `THINK.md "${said("think")}"; git status: ${said("git")}`);
  check("the daemon treated the resume as a copy: marked for the new sandbox, from the one that idled out, and the host's identity cleared (a resume gets a new one)", said("mark") === record.id && settled?.copy === true && settled?.from === fork.id && said("env") === "", `settled-for ${said("mark")}; from ${settled?.from}; cleared: ${(settled?.cleared ?? []).join("; ").slice(0, 400)}; environment-id "${said("env")}" (before: ${facts.pair?.environmentId ?? facts.settled2?.environmentId})`);
  check("the resumed disk has T3's home: its installed server and the threads with their runs", said("versions") !== "" && said("threads").includes(facts.think?.threadId ?? "\u0000"), `runtime ${said("versions")}; runs ${said("threads").slice(0, 400)}`);
  facts.resume = { copy, id: record.id, name: record.name, seconds: Math.round((Date.now() - began) / 1000), status: status.slice(0, 1500), stateBeforeDoor: said("state").slice(0, 900) };
  finish();
}

// resumed-app2: the resumed sandbox's door is open on the SAME local port the idled-out fork's door had. What the
// person sees: the old entry, the new link, the carried threads under the new environment, removing the old entry.
if (stage === "resumed-app2") {
  const { confirmBackend, deliverLink, environmentsText, openDesktop } = await import("./desktop.ts");
  const door = state.doors.resumed!;
  const page = (await openDesktop(state)).page;
  const settle = async (name: string): Promise<string> => {
    const text = await environmentsText(page);
    writeFileSync(join(dir, `app.resumed.${name}.txt`), redact(text));
    await page.screenshot(join(dir, `app.resumed.${name}.png`)).catch(() => {});
    return text;
  };
  const hostRead = await execInSandbox(state, `echo "__hostfile $(cat ${W}/workspace/host.json 2>/dev/null)"; echo "__env $(cat /root/.t3/userdata/environment-id 2>/dev/null)"; hostname`, 30_000, facts.resume.id);
  const newEnvironment = saidIn(hostRead.output)("env");
  const hostname = hostRead.output.trim().split("\n").at(-1)!;
  check("the daemon registered the host's server on the resumed sandbox by itself (the door called neither /host nor railway_open after the server was up)", /"pid":\d+/.test(saidIn(hostRead.output)("hostfile")), saidIn(hostRead.output)("hostfile"));
  check("the resumed sandbox has a NEW host identity", newEnvironment !== "" && newEnvironment !== facts.pair.environmentId, `before the idle-out ${facts.pair.environmentId}; resumed ${newEnvironment}`);
  await sleep(20_000);
  const before = await settle("1-old-entry-same-port");
  console.log(`INFO  Settings > Connections, door reopened on the old port ${door.localPort}, before any link :: ${before.replace(/\n/g, " | ").slice(0, 700)}`);
  const window1 = (await page.text()).replace(/\s+/g, " ");
  const oldSays = /different T3 Code install[^.]*\.[^.]*\./.exec(`${before} ${window1}`)?.[0] ?? (/Reconnecting[^|\n]{0,80}/.exec(before)?.[0] ?? "");
  check("the app does NOT take the resumed sandbox for the environment it had saved: the old entry is not connected", !new RegExp(`${facts.pair.hostname}\\s*\\n\\s*Connected`).test(before) || /different T3 Code install|Reconnecting|Offline|Retry/i.test(before), `what the old entry shows: ${oldSays || before.replace(/\n/g, " | ").slice(0, 300)}`);
  deliverLink(state, readFileSync(door.linkFile, "utf8").trim());
  const asked = await confirmBackend(page, `http://127.0.0.1:${door.localPort}`, state.slug!).catch(error => ({ question: String(error), buttons: [] as string[], askedMs: -1, connectedMs: -1, connected: false, welcomed: false }));
  await sleep(8000);
  const after = await settle("2-after-new-link");
  console.log(`INFO  after the new link and one click :: ${after.replace(/\n/g, " | ").slice(0, 700)}`);
  check("given the resumed sandbox's link, one click adds it as a NEW environment", /Add the backend at/.test(asked.question) && (after.includes(hostname) || after !== before), `${asked.question}; buttons ${JSON.stringify(asked.buttons)}; hostname ${hostname} listed: ${after.includes(hostname)}`);
  await page.evaluate(`location.hash = ${JSON.stringify(`#/${newEnvironment}/${facts.think.threadId}`)}`);
  await sleep(7000);
  const thread = (await page.text()).replace(/\s+/g, " ");
  await page.screenshot(join(dir, "app.resumed.3-carried-thread.png")).catch(() => {});
  check("under the new environment the app shows the thread from before the idle-out, served from the resumed disk", thread.includes("THINK.md"), thread.slice(0, 300));
  // Can the dead entry be removed? The controls the Connections page offers, then the one that removes.
  await page.evaluate(`location.hash = '#/settings/connections'`);
  await sleep(2500);
  const controls = await page.evaluate<string[]>(`[...document.querySelectorAll('button,[role=button],[role=menuitem]')].filter(e => e.getBoundingClientRect().width > 0).map(e => ((e.getAttribute('aria-label') || '') + '|' + (e.innerText || '').trim()).slice(0, 70)).filter(t => t !== '|')`);
  writeFileSync(join(dir, "app.resumed.4-controls.txt"), redact(controls.join("\n")));
  console.log(`INFO  controls on the Connections page :: ${controls.join(" ; ").slice(0, 900)}`);
  facts.resumedApp = { oldSays, newEnvironment, hostname, controls: controls.slice(0, 80) };
  await page.evaluate("history.back()");
  page.close();
  finish();
}

if (stage === "idleout") {
  // Nothing is asked of the sandbox from here: only the platform's list is read.
  const began = Date.parse(facts.think?.settledAt ?? new Date().toISOString());
  const limit = Number(option("--limit", "25"));
  let status = await listed(fork.id);
  const seen: string[] = [];
  while (status !== "gone" && Date.now() - began < limit * 60_000) {
    await sleep(30_000);
    status = await listed(fork.id).catch(() => "list failed");
    if (seen.at(-1)?.split(" ")[1] !== status) seen.push(`${Math.round((Date.now() - began) / 1000)}s ${status}`);
    if (status !== "RUNNING") say(`${Math.round((Date.now() - began) / 1000)} s after the turn: ${status}`);
  }
  check(`with the turn over and nothing asked of it, the sandbox idled out (idle timeout ${idleMinutes} min): the keeper's hold was let go`, status === "gone", `${seen.join(", ")}; ${Math.round((Date.now() - began) / 1000)} s after the turn settled (upper bound: polled every 30 s)`);
  const captures = (await listCaptures(state.environmentId!)).filter((capture: any) => JSON.stringify(capture).includes(fork.id));
  check("it left its teardown capture", captures.length > 0, JSON.stringify(captures).slice(0, 300));
  facts.idleout = { goneSeconds: Math.round((Date.now() - began) / 1000), seen };
  finish();
}

if (stage === "resume") {
  const copy = facts.resume?.copy ?? prepareCopy(`door-a-${label}-resume`);
  facts.resume = { copy };
  writeFileSync(factsFile, `${JSON.stringify(facts, null, 2)}\n`);
  serverEnv(copy.project, join(dir, "idle-resume.mcp-trace.jsonl"));
  process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES = "60";
  const server = await import("../../mcp/server.ts");
  const began = Date.now();
  const up = words(await server.callTool("railway_up", { target: "sandbox", resume: fork.name }));
  say(up.split("\n")[0]!.slice(0, 400));
  let status = "";
  let ready = false;
  for (let attempt = 0; attempt < 8 && !ready; attempt += 1) {
    status = words(await server.callTool("railway_status", {}));
    const record = recordOf(copy.project);
    if (record?.id && !state.created.includes(record.id)) state.created.push(record.id);
    saveState(state);
    ready = /: READY/.test(status);
  }
  const record = recordOf(copy.project);
  check(`railway_up resume="${fork.name}" from a fresh checkout brings a sandbox up`, ready && Boolean(record?.id), `${record?.id} (${record?.name}) in ${Math.round((Date.now() - began) / 1000)} s; ${status.split("\n").slice(0, 3).join(" | ").slice(0, 500)}`);
  if (!record?.id) finish();
  const said = status.split("\n").filter(line => /resum|capture|carr/i.test(line)).join(" | ");
  console.log(`INFO  what the status says of the resume :: ${said.slice(0, 600)}`);
  const disk = await execInSandbox(state, `echo "__env $(cat /root/.t3/userdata/environment-id 2>/dev/null)"; echo "__runtime $(ls /root/.t3/runtime/versions 2>/dev/null | tr '\\n' ' ')"; echo "__think $(cat /work/${state.slug}/THINK.md 2>/dev/null)"; echo "__git $(cd /work/${state.slug} && git status --porcelain | tr '\\n' ' ')"; echo "__runs $(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");try{const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare("select thread_id,status from orchestration_v2_projection_runs").all()))}catch(e){console.log("unreadable: "+e.message)}' 2>&1 | tail -n 1)"; echo "__server $(ps -eo pid,args | grep '[t]3 serve --host' | awk '{print $1}' | tr '\\n' ' ')"; echo "__claude $(ls /root/.claude/projects 2>/dev/null | tr '\\n' ' ')"`, 90_000, record.id);
  const read = (name: string): string => new RegExp(`^__${name} ?(.*)$`, "m").exec(disk.output)?.[1]?.trim() ?? "";
  check("the resumed disk has the workspace as the turn left it: the uncommitted file the stopped-then-continued turn wrote", read("think") === facts.think?.nonce, `THINK.md "${read("think")}"; git status: ${read("git")}`);
  check("the resumed disk has T3's home: its installed server, its identity, and the threads with their runs", read("env") !== "" && read("runtime") !== "" && read("runs").includes(facts.think?.threadId ?? "\u0000"), `environment-id ${read("env")}; runtime ${read("runtime")}; runs ${read("runs").slice(0, 300)}; server running: "${read("server")}"`);
  facts.resume = { copy, id: record.id, name: record.name, seconds: Math.round((Date.now() - began) / 1000), said, environmentId: read("env"), claudeProjects: read("claude"), status: status.slice(0, 1500) };
  finish();
}

if (stage === "resumed-thread") {
  // The resumed sandbox's door must be open (door.ts --sandbox <id> --name resumed): T3's server started on the resumed disk.
  const id = facts.resume?.id as string;
  const shown = await threadShow(state, facts.think.threadId, id);
  const replies = repliesOf(shown);
  check("T3's server on the resumed disk shows the thread from before the idle-out, with its reply", shown?.thread?.status === "completed" && replies.length > 0, `status ${shown?.thread?.status}; ${replies.length} assistant message(s); last: ${(replies.at(-1) ?? "").replace(/\s+/g, " ").slice(0, 160)}`);
  const sent = await (await import("./lib.ts")).threadSend(state, facts.think.threadId, "In one sentence: what did you do in this thread before now, and is THINK.md still there?", id);
  const settled = sent.ok ? await threadSettle(state, facts.think.threadId, 5, id) : undefined;
  const reply = (repliesOf(settled?.shown).at(-1) ?? "").replace(/\s+/g, " ");
  check("a new turn in that thread, after the resume, completes and the agent still has the thread's context", Boolean(settled?.settled) && settled?.shown?.thread?.status === "completed" && /THINK\.md/.test(reply), `${sent.raw.slice(0, 80)} => ${reply.slice(0, 300)}`);
  finish();
}

console.log(`unknown stage "${stage}"`);
process.exit(2);
