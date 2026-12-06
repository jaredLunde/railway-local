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
import { aimAtRaildev, alive, evidenceDir, execInSandbox, killPid, loadState, option, quote, repliesOf, saveState, sleep, sshScript, threadSettle, threadShow, threadStart, treeFacts, redact } from "./lib.ts";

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
  const mid = await threadStart(state, model, 'Run "sleep 90" in your shell, then reply with the single word: done');
  await sleep(20_000);
  const midShown = await threadShow(state, mid.threadId);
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
  facts.fork = { midTurn: { threadId: mid.threadId, requestedAt: new Date(began - 20_000).toISOString(), sourceEnded: midAfter.shown?.thread?.status }, id: fork!.id, name: live?.name ?? `${state.sandbox!.name}-${forkLabel}`, label: forkLabel, idleMinutes, readySeconds: Math.round((Date.now() - began) / 1000) };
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

const fork = facts.fork as { id: string; name: string; label: string };
if (!fork?.id) {
  console.log("no fork on record: run the fork stage first");
  process.exit(2);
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
  const started = await threadStart(state, model, `Run "sleep 40" in your shell. When it has finished, create the file THINK.md at the top of the repository containing exactly the line: ${nonce}`, fork.id);
  if (!check("a turn is started on the fork's own server", Boolean(started.threadId), started.raw.slice(0, 200))) finish();
  facts.think = { threadId: started.threadId, nonce };
  // Wait for the agent's sleep to be running, then stop the agent's process: from here it burns nothing.
  let stopped = "";
  for (let attempt = 0; attempt < 40 && !stopped; attempt += 1) {
    await sleep(3000);
    const ran = await sshScript(state, `S=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)'); C=$(pgrep -P $S -f 'claude --output-format' | head -1); if [ -n "$C" ] && pgrep -f '^sleep 40' >/dev/null; then kill -STOP $C && echo "__stopped $C $(awk '{print $3}' /proc/$C/stat) at $(date -u +%T)"; fi\n`, { sandboxId: fork.id, timeoutMs: 30_000 });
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
