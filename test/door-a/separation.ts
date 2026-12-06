// Gate 6c, the separating run (docs/speed/door-a.md 3.2, "Limit"): the earlier run stopped the agent while its shell
// command ran, so the daemon's count of work listed the turn in flight AND the stopped agent's shell children; it
// showed the turn-in-flight line present, not that it alone holds a sandbox. Here, on a home whose idle timeout is
// short, the agent's process is stopped the moment it exists, BEFORE it has run any shell; the door is killed; and
// nothing is asked of the sandbox for one and a half idle timeouts. What must hold: the sandbox is still there, the
// counted session still runs, and the daemon's own list of work names the turn in flight in T3 and no command.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/separation.ts --label s7 --idle 12
import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { aimAtRaildev, alive, evidenceDir, execInSandbox, killPid, loadState, option, redact, repliesOf, sleep, sshScript, threadSettle, threadStart, treeFacts } from "./lib.ts";

process.env.T3_RECORD = "0";
const label = option("--label", "s7");
const idleMinutes = Number(option("--idle", "12"));
const model = option("--model", "claude-sonnet-5-5");
const state = loadState(label);
const dir = evidenceDir(state);
const id = state.sandbox!.id;
const checks: Array<{ name: string; result: "PASS" | "FAIL"; detail: string }> = [];
const parts: string[] = [];
const load = (): string => `load ${loadavg().map(value => value.toFixed(1)).join(" ")}`;
const say = (text: string): void => console.log(`[${new Date().toISOString().slice(11, 19)}Z] ${text}`);
const check = (name: string, ok: boolean, given = ""): boolean => {
  const detail = redact(given);
  checks.push({ name, result: ok ? "PASS" : "FAIL", detail: detail.slice(0, 1800) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ::  ${detail.replace(/\s+/g, " ").slice(0, 500)}`);
  return ok;
};
const facts: Record<string, unknown> = { sandbox: id, size: state.sandbox!.size, idleMinutesAsked: idleMinutes, tree: treeFacts(), startedAt: new Date().toISOString() };
const finish = (): never => {
  const failed = checks.filter(entry => entry.result === "FAIL").length;
  writeFileSync(join(dir, "separation.json"), `${JSON.stringify({ ...facts, endedAt: new Date().toISOString(), passed: checks.length - failed, total: checks.length, checks }, null, 2)}\n`);
  writeFileSync(join(dir, "separation.txt"), `${redact(parts.join("\n\n"))}\n`);
  console.log(`\n${failed ? "FAIL" : "PASS"}  separation: ${checks.length - failed}/${checks.length}`);
  process.exit(failed ? 1 : 0);
};
await aimAtRaildev();
const { liveSandboxes } = await import("../../src/raildev.ts");
const listed = async (): Promise<string> => ((await liveSandboxes(state.environmentId!)).find(sandbox => sandbox.id === id)?.status ?? "gone");
const W = `/work/${state.slug}/.railway/local`;
const askDaemon = (route: string, pick: string): string => `(cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "${route}", {}, "sep-" + Date.now()); const r = a?.reply ?? {}; console.log(JSON.stringify(${pick}));' 2>&1 | tail -n 1)`;
const said = (output: string) => (name: string): string => new RegExp(`^__${name}(?: (.*))?$`, "m").exec(output)?.[1]?.trim() ?? "";
const session = `echo "__session pid file: $(cat ${W}/alive.pid 2>/dev/null || echo none); running: $(P=$(cat ${W}/alive.pid 2>/dev/null); [ -n "$P" ] && kill -0 $P 2>/dev/null && echo yes || echo no); ended: $(cat ${W}/alive.ended.json 2>/dev/null | tr -d '\\n' || true)"`;
// The agent's process tree, by name and state only (no arguments beyond the program's first word, no environment).
const tree = (pid: string): string => `echo "__tree $(for p in ${pid} $(pgrep -P ${pid} 2>/dev/null) ; do printf '%s:%s:%s ' "$p" "$(awk '{print $3}' /proc/$p/stat 2>/dev/null)" "$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null | cut -d' ' -f1 | xargs -r basename 2>/dev/null)"; done)"; echo "__shells $(ps -eo ppid,stat,comm | awk -v p=${pid} '$1==p && ($3=="bash"||$3=="sh"||$3=="zsh"||$3=="dash")' | wc -l)"; echo "__defunct $(ps -eo stat | grep -c '^Z')"`;

const door = state.doors.base;
if (!check("the home's door is open (the product's relay attached; no keeper)", Boolean(door) && alive(door!.pid), door ? `pid ${door.pid}, 127.0.0.1:${door.localPort}; ${load()}` : "none")) finish();
const seed = await execInSandbox(state, `echo "__seed $(cat /work/.rlocal/seed.json 2>/dev/null | tr -d '\\n' | grep -o '"idleTimeoutMinutes":[ 0-9.]*')"; echo "__keeper $(ps -eo args | grep -c '[k]eeper.mjs')"; echo "__keep $(cat ${W}/workspace/keep.json 2>/dev/null)"; echo "__prior $(S=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)'); echo "server $S; agents: $(pgrep -P $S -f 'claude --output-format' | tr '\\n' ' ')")"; ${session}`, 60_000);
parts.push("## before the turn", seed.output);
const idleInForce = Number(/"idleTimeoutMinutes":\s*([0-9.]+)/.exec(said(seed.output)("seed"))?.[1] ?? NaN);
check("the home's idle timeout is short enough to wait past, and nothing else holds it (no keeper, no hold file)", idleInForce > 0 && idleInForce <= idleMinutes && said(seed.output)("keeper") === "0" && said(seed.output)("keep") === "", `idle timeout in force ${idleInForce} min (linger ${idleInForce / 2} min); keeper processes ${said(seed.output)("keeper")}; keep.json "${said(seed.output)("keep")}"; ${said(seed.output)("session")}`);
if (!(idleInForce > 0 && idleInForce <= idleMinutes)) finish();
const prior = (/agents: ([0-9 ]*)/.exec(said(seed.output)("prior"))?.[1] ?? "").trim().split(/\s+/).filter(Boolean);

// The turn, and the stop: a loop in the sandbox that stops the agent's process the moment a new one exists.
const nonce = `sep${Date.now().toString(36)}`;
const watcher = sshScript(state, `S=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)'); i=0; while [ $i -lt 600 ]; do for C in $(pgrep -P $S -f 'claude --output-format'); do case " ${prior.join(" ")} " in *" $C "*) ;; *) kill -STOP $C && echo "__stopped $C $(awk '{print $3}' /proc/$C/stat) at $(date -u +%T.%3N), $(( $(date +%s%3N) - $(stat -c %Y /proc/$C)000 )) ms after it began"; ${tree("$C")}; exit 0 ;; esac; done; sleep 0.1; i=$((i+1)); done; echo "__stopped none"\n`, { timeoutMs: 120_000 });
await sleep(1500);
const started = await threadStart(state, model, `Create the file THINK.md at the top of the repository containing exactly the line: ${nonce}. Use your file writing tool, not the shell.`);
const turnAt = Date.now();
if (!check("a turn is started on the home's own server", Boolean(started.threadId), started.raw.slice(0, 200))) finish();
const watched = await watcher;
parts.push("## the stop", watched.stdout);
const stopped = said(watched.stdout)("stopped");
const agentPid = /^(\d+) T /.exec(stopped)?.[1] ?? "";
check("the agent's process is stopped (SIGSTOP) the moment it exists, before it has run any shell: it has no shell child", Boolean(agentPid) && said(watched.stdout)("shells") === "0", `${stopped || "the agent's process was never seen"}; its tree (pid:state:program): ${said(watched.stdout)("tree")}; shell children ${said(watched.stdout)("shells")}; defunct processes in the sandbox ${said(watched.stdout)("defunct")}`);
if (!agentPid) finish();
facts.thread = started.threadId;

// The daemon must have seen the turn before the door goes (it reads T3's state at most every 30 s).
let seen = "";
for (let attempt = 0; attempt < 14 && !/turn is in flight/.test(seen); attempt += 1) {
  await sleep(5000);
  seen = (await execInSandbox(state, `echo "__alive $( ${askDaemon("/alive", "r")})"; echo "__state $( ${askDaemon("/state", "{ clients: r.clients ?? null, sessionAsks: r.sessionAsks ?? null }")})"; ${session}`, 60_000)).output;
}
parts.push("## before the door is killed", seen);
check("with the door still attached, the daemon's own list of work names the turn in flight in T3", /turn is in flight/.test(said(seen)("alive")), `${said(seen)("alive").slice(0, 500)}; ${said(seen)("state").slice(0, 200)}; ${said(seen)("session")}; ${Math.round((Date.now() - turnAt) / 1000)} s after the turn began (${load()})`);
const doorPid = door!.pid;
killPid(doorPid, "SIGTERM");
await sleep(2500);
const stoppedAt = Date.now();
check("the laptop side is gone: the home's door process has exited", !alive(doorPid), `pid ${doorPid}`);

const waitMinutes = Number(option("--wait", String(Math.ceil(idleInForce * 1.5))));
const minutes: string[] = [];
for (let minute = 1; minute <= waitMinutes; minute += 1) {
  await sleep(60_000);
  const status = await listed().catch(() => "list failed");
  minutes.push(`${minute}m ${status}`);
  say(`untouched for ${minute} min: ${status} (${load()})`);
}
const still = await listed().catch(() => "list failed");
check(`after ${waitMinutes} minutes untouched (idle timeout ${idleInForce} min, linger ${idleInForce / 2} min), the agent stopped before any shell, no laptop, no keeper: the sandbox is still there`, still === "RUNNING", minutes.join(", "));
// Read only now: the first thing asked of the sandbox since the door went.
const after = await execInSandbox(state, `echo "__at $(date -u +%FT%TZ)"; ${session}; echo "__keeper $(ps -eo args | grep -c '[k]eeper.mjs')"; echo "__keep $(cat ${W}/workspace/keep.json 2>/dev/null)"; echo "__alive $( ${askDaemon("/alive", "r")})"; echo "__state $( ${askDaemon("/state", "{ clients: r.clients ?? null, sessionAsks: r.sessionAsks ?? null }")})"; ${tree(agentPid)}; kill -CONT ${agentPid} 2>/dev/null; echo "__continued ${agentPid} at $(date -u +%T)"`, 90_000).catch(error => ({ status: 1, output: String(error) }));
parts.push("## after the wait (the first request since the door went)", after.output);
const end = said(after.output);
const work = end("alive");
check("what held it: the counted session still running, with no hold and no keeper", /running: yes/.test(end("session")) && end("keep") === "" && end("keeper") === "0", `${end("session")}; keep.json "${end("keep")}"; keeper processes ${end("keeper")}`);
check("the separation: the daemon's list of work names the turn in flight in T3 and NO command (the stopped agent has no shell child and nothing defunct is counted)", /turn is in flight/.test(work) && !/commands? (is|are) running/.test(work), `/alive: ${work.slice(0, 700)}; the agent's tree at the end (pid:state:program): ${end("tree")}; shell children ${end("shells")}; defunct ${end("defunct")}`);
check("the daemon's own count of attached clients at the end of the wait is zero", /"clients":0\b/.test(end("state")) || /"clients":\[\]/.test(end("state")), end("state").slice(0, 400));
const settled = await threadSettle(state, started.threadId, 8);
const file = await execInSandbox(state, `cat /work/${state.slug}/THINK.md 2>&1 | head -2; rm -f /work/${state.slug}/THINK.md`, 60_000);
check("continued, the turn completed and did its work (with no door: nothing it needed was on the laptop)", settled.settled && settled.shown?.thread?.status === "completed" && file.output.includes(nonce), `status ${settled.shown?.thread?.status}; THINK.md: ${file.output.trim().slice(0, 80)}; reply: ${(repliesOf(settled.shown).at(-1) ?? "").replace(/\s+/g, " ").slice(0, 160)}`);
Object.assign(facts, { stoppedSeconds: Math.round((Date.now() - stoppedAt) / 1000), minutes, idleInForce, loadAtEnd: loadavg().map(value => Number(value.toFixed(1))) });
finish();
