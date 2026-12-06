// Live, functional (a raildev slot; small sandboxes; everything created is destroyed): the MCP tools' own three
// claims about sandboxes that are not "this checkout's own":
//
//   1. Any sandbox by name or id: a second checkout with no record of anything lists the environment's sandboxes in
//      one railway_status call and then reads, edits, runs and checks in one of them by name.
//   2. railway_open prepares the sandbox for an agent inside it (one exec), and says what is the person's step.
//   3. The tools from inside a sandbox (ledger G13, design W21): this same MCP server, started INSIDE the base
//      sandbox, makes forks, reads, edits and runs in a fork and keeps one, through the relay to the client attached on
//      this machine; with that client detached the fork tools say so and the home tools still work.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/mcp/inside-live.ts
//
// The relay's carrier is the daemon's POST /up and the client's Connection.serve (docs/speed/mcp.md 8.10).
// A live harness is never a unit test: `node --test` with no file names runs every file under test/, this one included (it happened). Under the test runner it leaves at once.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fixture, newRun, prepareCopy, recordOf, sleep } from "../loops/lib.ts";
import { redactHome } from "./redact.ts";

const REPO = join(import.meta.dirname, "..", "..");
// Every line of the report goes through the run's redaction: an absolute path under the home directory is written with ~.
const run = redactHome(newRun("tools-from-inside"));
process.env.T3_RECORD = "0";
process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");

let slot: string | undefined;
function releaseSlot(): void {
  if (!slot) return;
  rmSync(join(slot, "owner"), { force: true });
  try {
    rmdirSync(slot);
  } catch {}
  slot = undefined;
}
process.on("exit", releaseSlot);
process.on("SIGTERM", () => stopped());
let stopped: () => void = () => process.exit(143);
let track: () => void = () => {};
for (const began = Date.now(); !slot; ) {
  // Functional runs go beside a real thread; only a timing run (or a lock nobody has signed yet) is waited for (docs/DIRECTIVES.md).
  const exclusive = existsSync("/tmp/t3-harness.lock") && (!existsSync("/tmp/t3-harness.lock/owner") || readFileSync("/tmp/t3-harness.lock/owner", "utf8").split("\n")[0]!.trim() === "timing");
  if (!exclusive) {
    for (const candidate of process.env.MCP_LIVE_SLOT ? process.env.MCP_LIVE_SLOT.split(",") : ["/tmp/raildev-slot-1", "/tmp/raildev-slot-2"]) {
      try {
        mkdirSync(candidate);
        slot = candidate;
        writeFileSync(join(candidate, "owner"), `mcp agent (test/mcp/inside-live.ts): any sandbox by name, railway_open's prepare, the tools from inside (functional; one small sandbox and two small forks)\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
        console.log(`      holding ${candidate} after ${Math.round((Date.now() - began) / 1000)}s`);
        break;
      } catch {
        // Held by someone else.
      }
    }
  }
  if (!slot) await sleep(5000);
}

const { mintToken, liveSandboxes, destroySandbox, listTemplates } = await import("../../src/raildev.ts");
const { useTarget } = await import("../../src/sandbox.ts");
const facts = fixture();
let created: string[] = [];
let crashed: string | undefined;
const numbers: Record<string, unknown> = {};
/** MCP_LIVE_FULL=1 runs every leg; without it only the legs for what changed since the last full run (run 9, 63 of 63). */
const FULL = process.env.MCP_LIVE_FULL === "1";
// Stopped from outside: what this run created is still destroyed, by id, before it leaves.
stopped = () => {
  void (async () => {
    // A bring-up in flight has a sandbox before any call has returned its record: read the record again now.
    track();
    for (const id of created) await destroySandbox(id, facts.environmentId).catch(() => {});
    console.log(`STOPPED: asked the platform to destroy ${created.join(", ") || "nothing (none created)"}`);
    process.exit(143);
  })();
};
/**
 * The hash of the api's index file as the agent holds it: what the last railway_read of it printed, or the last edit's
 * result. Every edit below passes it back (decision edit-hash-from-the-caller); nothing else supplies one.
 */
let held = "";
const hold = (text: string): string => {
  const found = [...text.matchAll(/apps\/api\/src\/index\.ts \((?:[^)\n]*?, )?hash ([0-9a-f]{16})\)/g)].at(-1)?.[1];
  if (found) held = found;
  return text;
};
const words = (result: { content?: Array<{ text: string }> }): string => (result.content ?? []).map(part => part.text).join("\n");

try {
  process.env.RLOCAL_RAILDEV_TOKEN = await mintToken();
  await useTarget("raildev");
  const home = prepareCopy("mcp2-home");
  const other = prepareCopy("mcp2-other");
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: home.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1" });
  const traceFile = join(home.project, "..", "mcp-trace.jsonl");
  process.env.RAILWAY_MCP_TRACE = traceFile;
  const server = await import("../../mcp/server.ts");
  const remote = await import("../../mcp/remote.ts");
  // A third checkout, for the leg that needs two checkouts with a sandbox and a save each (whose save is whose).
  const third = prepareCopy("mcp2-third");
  track = (): void => {
    for (const project of [home.project, third.project]) {
      const record = recordOf(project);
      created = [...new Set([...created, record?.id, ...(record?.forks ?? []).map(fork => fork.id)].filter((id): id is string => Boolean(id)))];
    }
  };
  // Beside every time: this machine's load when the call returned, and the newest reading of the sandbox's own CPU
  // pressure and steal (one small exec, at most every 45 s, so the readings do not become the load they measure).
  const { loadavg } = await import("node:os");
  const { execIn } = await import("../../src/sandbox.ts");
  numbers.commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
  const beside: Record<string, { load1: number; sandbox?: { at: string; pressure: string; stealPercent: number | null } }> = {};
  numbers.beside = beside;
  let sampled: { at: number; said: { at: string; pressure: string; stealPercent: number | null }; steal: number; total: number } | undefined;
  const sample = async (): Promise<void> => {
    const record = recordOf(home.project);
    if (!record?.id || (sampled && Date.now() - sampled.at < 45_000)) return;
    const ran = await execIn(home.project, record, "head -1 /proc/pressure/cpu; grep '^cpu ' /proc/stat", { timeoutMs: 15_000 }).catch(() => undefined);
    const pressure = /avg10=\S+ avg60=\S+ avg300=\S+/.exec(ran?.output ?? "")?.[0];
    const stat = /^cpu\s+(.*)$/m.exec(ran?.output ?? "")?.[1]?.trim().split(/\s+/).map(Number);
    if (!pressure || !stat) return;
    const total = stat.reduce((sum, value) => sum + value, 0);
    const steal = stat[7] ?? 0;
    const stealPercent = sampled && total > sampled.total ? Math.round(((steal - sampled.steal) / (total - sampled.total)) * 1000) / 10 : null;
    sampled = { at: Date.now(), said: { at: new Date().toISOString(), pressure, stealPercent }, steal, total };
  };
  // A step that fails: what the sandbox is, kept before anything is destroyed (the record, its daemon's /state as the by-name status prints it, docker ps -a).
  const quietReturns: Record<string, number> = {};
  numbers.quietReturns = quietReturns;
  const lateListings: Record<string, { firstMs: number; said: string }> = {};
  numbers.lateListings = lateListings;
  const evidence: Record<string, unknown> = {};
  numbers.evidence = evidence;
  const keep = async (name: string): Promise<void> => {
    const record = recordOf(home.project);
    if (!record?.id) return;
    const ps = await execIn(home.project, record, "docker ps -a --format '{{.Names}}|{{.Status}}' 2>&1 | head -40", { timeoutMs: 30_000 }).catch(error => ({ status: -1, output: String(error) }));
    const state = words((await server.callTool("railway_status", { sandbox: record.id, wait_seconds: 0 }).catch(error => ({ content: [{ text: String(error) }] }))) as { content: Array<{ text: string }> });
    evidence[name] = { at: new Date().toISOString(), record: { id: record.id, name: record.name, forks: (record.forks ?? []).map(fork => ({ id: fork.id, label: fork.label })) }, state: run.redact(state).slice(0, 2000), ps: run.redact(ps.output).slice(0, 3000) };
  };
  const call = async (name: string, tool: string, input: Record<string, unknown>, expect: RegExp): Promise<string> => {
    const began = Date.now();
    let said = words((await server.callTool(tool, input)) as { content: Array<{ text: string }> });
    // A waiting status may come back because the start has gone quiet (it says so, and that calling again keeps waiting): an agent calls again, and so does this. Counted.
    for (let again = 0; tool === "railway_status" && said.includes("RETURNED BECAUSE THE START HAS GONE QUIET") && again < 10; again += 1) {
      quietReturns[name] = (quietReturns[name] ?? 0) + 1;
      console.log(`      quiet return ${quietReturns[name]} of "${name.slice(0, 60)}": ${run.oneLine(said.slice(said.indexOf("RETURNED BECAUSE")), 400)}`);
      said = words((await server.callTool(tool, input)) as { content: Array<{ text: string }> });
    }
    // A listing given its bounded time may come back with the platform's list only (it says so, and that asking again reads the rest): an agent asks again, and so does this, once. Counted.
    if (tool === "railway_status" && /was not read, because asking them took more than|were not listed: asking took more than/.test(said) && !expect.test(said)) {
      lateListings[name] = { firstMs: Date.now() - began, said: run.oneLine(said.slice(-420), 420) };
      console.log(`      late listing of "${name.slice(0, 60)}": asked again`);
      said = words((await server.callTool(tool, input)) as { content: Array<{ text: string }> });
    }
    track();
    run.timings[name] = Date.now() - began;
    await sample().catch(() => {});
    beside[name] = { load1: Math.round(loadavg()[0]! * 10) / 10, ...(sampled ? { sandbox: sampled.said } : {}) };
    const ok = expect.test(said);
    run.check(name, ok, `${Date.now() - began} ms (load ${beside[name]!.load1}${sampled ? `; sandbox cpu ${sampled.said.pressure}, steal ${sampled.said.stealPercent ?? "n/a"} %` : ""}): ${ok && said.length > 900 ? `${said.slice(0, 300)}\n… (${said.length - 900} characters left out) …\n${said.slice(-600)}` : said.slice(0, 1500)}`);
    if (!ok && Object.keys(evidence).length < 6) await keep(name).catch(() => {});
    return said;
  };

  // ---- a sandbox, started from the first checkout ---------------------------------------------------------------------
  // Nothing is started while a quiet file exists: it is another agent's timed run (this harness never makes or removes one).
  for (let waited = 0; existsSync("/tmp/raildev-quiet"); waited += 5) {
    if (waited % 60 === 0) console.log(`      waiting: /tmp/raildev-quiet exists (${waited} s)`);
    await sleep(5000);
  }
  await call("setup: railway_up starts a small sandbox on the workspace path (api on a forked db)", "railway_up", { target: "sandbox", only: ["api"], volumes: { db: "fork" }, size: "small" }, /Started in the background/);
  await call("setup: one railway_status waits to READY and begins with the home line", "railway_status", {}, /^Your workspace is sandbox [^\n]*\n[^\n]*: READY/);
  const base = recordOf(home.project)!;
  const name = base.name ?? "";
  run.check("setup: the sandbox has a name from the platform, and its workspace is a repository on a branch of that name", Boolean(name), `id ${base.id}, name ${name || "(none)"}`);
  const source = readFileSync(join(home.project, "apps/api/src/index.ts"), "utf8");
  const anchor = source.split("\n").find(line => line.trim().length > 12 && source.split(line).length === 2)!;
  const nonce = `mcp2${Date.now()}`;

  // ---- 1. any sandbox by name or id, from a checkout that has no record of it -----------------------------------------
  const there = { cwd: other.project };
  if (FULL) {
  run.check("any sandbox: the second checkout has no record of any sandbox", recordOf(other.project) === undefined, other.project);
  const listing = await call("any sandbox: railway_status with no local record lists the environment's sandboxes with name, branch, generation and what each is doing", "railway_status", { ...there, wait_seconds: 0 }, new RegExp(`sandbox(es)? (is|are) running in this environment:[\\s\\S]*${name} \\(${base.id.slice(0, 8)}\\)[^\\n]*branch ${name}, generation \\d+`));
  run.note("the listing", listing.slice(listing.indexOf("running in this environment") - 12));
  // The listing's bound (run 3, run 4): if the first answer was the platform's list only, it said so and what to do; the answer checked above is then the second.
  const lateFirst = lateListings["any sandbox: railway_status with no local record lists the environment's sandboxes with name, branch, generation and what each is doing"];
  run.check("listing bound: a listing that ran out of its bounded time gave the platform's list and said what was not read (or the listing answered within its bound)", !lateFirst || /This is the platform's list only: what each sandbox is doing \(branch, generation\) was not read, because asking them took more than \d+ s\. railway_status again/.test(lateFirst.said), lateFirst ? `first answer at ${lateFirst.firstMs} ms: ${lateFirst.said}` : `answered within its bound: ${run.timings["any sandbox: railway_status with no local record lists the environment's sandboxes with name, branch, generation and what each is doing"]} ms`);
  await call("any sandbox: railway_status sandbox=<name> from that checkout describes it: not home there, branch, generation, addresses", "railway_status", { ...there, sandbox: name }, new RegExp(`(^|\\n)Sandbox ${name} \\(${base.id.slice(0, 8)}\\) is not your home[\\s\\S]*In sandbox ${name} \\(${base.id.slice(0, 8)}\\), branch ${name}, generation \\d+[\\s\\S]*Changes: branch ${name} at [0-9a-f]{8}`));
  await call("any sandbox: from the first checkout the same call says it is home", "railway_status", { sandbox: base.id.slice(0, 8) }, /is your home workspace/);
  hold(await call("any sandbox: railway_read by name from the second checkout", "railway_read", { ...there, sandbox: name, paths: ["apps/api/src/index.ts"] }, new RegExp(`^In sandbox ${name} \\(${base.id.slice(0, 8)}\\), branch ${name}[\\s\\S]*--- apps/api/src/index\\.ts`)));
  await call("any sandbox: railway_edit by id prefix from the second checkout", "railway_edit", { ...there, sandbox: base.id.slice(0, 8), path: "apps/api/src/index.ts", old: anchor, new: `${anchor} // ${nonce}`, hash: held }, /Changed 1 file in the sandbox[\s\S]*That is generation \d+/);
  await call("any sandbox: railway_run by name sees that edit, on its generation", "railway_run", { ...there, sandbox: name, where: "workspace", command: `grep -c ${nonce} apps/api/src/index.ts` }, /exit 0, on generation \d+\.\n1/);
  // Hand-over between doors on one sandbox: a NATIVE write in the sandbox (what an agent or a person inside does with
  // their own tools) between this thread's read and its edit. (One server process has one memory of what it read, so
  // the "other thread" here is the other door itself, not the second checkout above.)
  hold(await call("hand-over: the thread on this machine reads the file", "railway_read", { paths: ["apps/api/src/index.ts"] }, new RegExp(nonce)));
  const native = await remote.shellIn(remote.siteFor({ cwd: home.project } as never), remote.boxOf(remote.siteFor({ cwd: home.project } as never))!, `cd /work/launchpad && sed -i 's|// ${nonce}|// ${nonce}-native|' apps/api/src/index.ts && grep -c '${nonce}-native' apps/api/src/index.ts`, 60_000);
  run.check("hand-over: a native write is made inside the sandbox, as through door A", /^1$/m.test(native.output), native.output.trim().slice(-200));
  await call("hand-over: door B's edit from what it read before the native write is refused, never merged over it", "railway_edit", { path: "apps/api/src/index.ts", old: anchor, new: `${anchor} // overwritten`, hash: held }, /Nothing was changed[\s\S]*the file is not what the hash names[\s\S]*may ALREADY BE APPLIED[\s\S]*railway_read reads the file and gives its hash/);
  await call("hand-over: door B reads door A's change on its next read (nothing lost, same sandbox)", "railway_search", { pattern: `${nonce}-native`, globs: ["apps/api/src/**"] }, /1 match/);
  const checkedByName = await call("any sandbox: railway_check by name runs in the sandbox's own daemon and names the generation", "railway_check", { ...there, sandbox: name }, /The check below ran on generation \d+\.\nWiring: (all \d+ checks passed|\d+ of \d+ checks FAILED)/);
  // The slice is the api alone, and the platform lists an address for every service of the project: the ones left out are named in one line, never requested, never a failure (door A S6).
  run.check("check by name: a service left out of the sandbox's slice is listed as not in this sandbox, and its address is not requested or failed", /\nNot in this sandbox \(left out of its slice by design, so (its address was|their addresses were) not requested and (is|are) no failure\): [^\n]*\bweb\b[^\n]*\./.test(checkedByName) && !/A PAGE A PERSON WOULD OPEN FAILS/.test(checkedByName) && !/\n\s+(\d{3}|NO ANSWER) web https:/.test(checkedByName), checkedByName.split("\n").filter(line => /Not in this sandbox|NOT counted|Pages requested|A PAGE/.test(line)).join(" | ").slice(0, 600) || checkedByName.slice(-400));
  await call("any sandbox: a name nobody has is refused with what is running", "railway_read", { ...there, sandbox: "no-such-box", paths: ["a"] }, new RegExp(`No running sandbox is named "no-such-box"[\\s\\S]*${name}`));
  }
  // sandbox= on the tools that are not the six (docs/speed/mcp.md 8.1): reads reach any sandbox; tools that act through a checkout's record refuse one it does not hold.
  await call("sandbox= on logs: from the checkout with no record, the api's log of a sandbox it did not start", "railway_logs", { ...there, sandbox: name, service: "api", lines: 20 }, new RegExp(`^In sandbox ${name} \\(${base.id.slice(0, 8)}\\), branch [^\\n]*the lines below are from the containers running generation \\d+[^\\n]*\\n--- \\S+ \\(running\\) ---`));
  if (FULL) {
  await call("sandbox= on env: from the checkout with no record, the api's variables, secrets masked", "railway_env", { ...there, sandbox: name, service: "api" }, new RegExp(`^api in sandbox ${name} \\(${base.id.slice(0, 8)}\\): \\d+ variables \\(secret values masked`));
  await call("sandbox= on show: from the checkout with no record, the sandbox described", "railway_show", { ...there, sandbox: name }, new RegExp(`(^|\\n)Sandbox ${name} \\(${base.id.slice(0, 8)}\\) is not your home`));
  await call("sandbox= on fork: a sandbox this checkout did not start is refused, with the way in, and nothing is made", "railway_fork", { ...there, sandbox: name, count: 1 }, new RegExp(`(^|\\n)Sandbox ${name} \\(${base.id.slice(0, 8)}\\) is running, but it was not started from this directory[\\s\\S]*resume="${name}"[\\s\\S]*Nothing was changed\\.$`));
  await call("sandbox= on save and down: the same refusal", "railway_down", { ...there, sandbox: name, destroy: true }, /was not started from this directory[\s\S]*Nothing was changed\.$/);
  await call("sandbox= on logs: from the checkout that started it, its own name is its home", "railway_logs", { sandbox: name, service: "api", lines: 5 }, /--- \S+ \(running\) ---/);
  run.check("sandbox= on fork/down refused: the sandbox is still there and no fork was recorded", (recordOf(home.project)?.forks ?? []).length === 0 && recordOf(other.project) === undefined, "no fork in the first checkout's record; still no record in the second");
  }

  // The indentation-shift edit (8.9): old is the file's own two lines, each two spaces deeper than the file has them.
  const fresh = hold(await call("shift: the file as it is now", "railway_read", { paths: ["apps/api/src/index.ts"] }, /--- apps\/api\/src\/index\.ts \(\d+ lines, hash [0-9a-f]{16}\) ---/)).split("\n");
  const at = fresh.findIndex((line, index) => index > 2 && /^\s{2,}\S/.test(line) && /^\s{2,}\S/.test(fresh[index + 1] ?? "") && fresh.filter((other, place) => other.trim() === line.trim() && (fresh[place + 1] ?? "").trim() === fresh[index + 1]!.trim()).length === 1 && line.trim().length > 14);
  const pair = [fresh[at]!, fresh[at + 1]!];
  const shifted = await call("shift: an edit whose old is indented two spaces deeper than the file, in one place, is applied to the file's own text and says so", "railway_edit", { path: "apps/api/src/index.ts", old: pair.map(line => `  ${line}`).join("\n"), new: [`  ${pair[0]} // ${nonce}-shift`, `  ${pair[1]}`].join("\n"), hash: held }, /Changed 1 file in the sandbox[\s\S]*old was indented 2 spaces deeper than the file; new was shifted by the same/);
  hold(shifted);
  // Returned while the edit's generation is building (door B S3 run 2): each result ENDS with which generation the addresses still answer.
  const BUILDING = /\nGeneration \d+ is building[;:][^\n]*Ask through railway_run \(it waits for the build\) or wait with railway_status, then look\. Any answer's X-Rlocal-Generation header \(curl -i\) says which generation gave it\.$/;
  const lastLine = (text: string): string => text.trimEnd().split("\n").at(-1)!.slice(0, 500);
  run.check("building line: the edit's result ends with which generation the addresses still answer, and how to ask for the new one", BUILDING.test(shifted.trimEnd()), lastLine(shifted));
  const upDuring = await call("building line: railway_up called while that generation is building says the same at its end", "railway_up", {}, /Started in the background|already/);
  run.check("building line: railway_up's result ends with it (or the generation was live by the time the daemon was asked)", BUILDING.test(upDuring.trimEnd()) || !/is building[;:]/.test(upDuring), lastLine(upDuring));
  run.note("building line: per service on railway_up, when the daemon says (/state.services, 2259fd3)", /is building; \S+ is at \d+/.test(upDuring) ? lastLine(upDuring) : "no per-service line: the daemon in this sandbox gave no services, or the generation was live already");
  const statusDuring = await call("building line: one waiting railway_status waits for that build too, and says the generation is live (it never says READY of the generation before while the new one builds)", "railway_status", {}, /Generation \d+ is live now \(this call waited for its build\): the addresses answer it\.$|^(?![\s\S]*is building[;:])[\s\S]*: READY/);
  run.note("building line: what the waiting status ended with", lastLine(statusDuring));
  run.check("after: the edit's result shows the edited region as the file now stands, with its line numbers (the daemon's reply, no second read)", /As the file now stands[^\n]*\n--- apps\/api\/src\/index\.ts, lines \d+-\d+ ---\n\d+: /.test(shifted), shifted.split("\n").filter(line => /^--- |^\d+: /.test(line)).slice(0, 4).join(" | ").slice(0, 300) || "(no region)");
  run.check("local copy: the result of an edit made from the checkout that holds the file says the copy on this machine is now old", /\nOn this machine apps\/api\/src\/index\.ts is now OLD: the copy here is the code as it was when the sandbox was created/.test(shifted), shifted.split("\n").find(line => line.startsWith("On this machine")) ?? "(no such line)");
  await call("local copy: railway_status from that checkout lists the files that are old on this machine", "railway_status", { wait_seconds: 0 }, /changed in the sandbox since, so on this machine (it is|they are) OLD: [^\n]*apps\/api\/src\/index\.ts/);
  await call("shift: the file holds the new line at the file's own indentation", "railway_run", { where: "workspace", command: `grep -n -- '${nonce}-shift' apps/api/src/index.ts | cut -c1-200` }, new RegExp(`exit 0, on generation \\d+\\.\\n\\d+:${pair[0]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} // ${nonce}-shift`));

  // ---- logs behind the barrier (S3/S5): read at once after an edit, the lines are the edit's generation's, and it says so ----
  const logsEdit = await call("logs: an edit to the api, and nothing waited for", "railway_edit", { path: "apps/api/src/index.ts", old: `// ${nonce}-shift`, new: `// ${nonce}-shift logs`, hash: held }, /Changed 1 file in the sandbox: apps\/api\/src\/index\.ts \(hash [0-9a-f]{16}\)[\s\S]*That is generation \d+/);
  hold(logsEdit);
  const editGeneration = Number(/That is generation (\d+)/.exec(logsEdit)?.[1]);
  const logged = await call("logs: railway_logs called at once passes the barrier and names the generation its lines belong to", "railway_logs", { service: "api", lines: 5 }, /^In sandbox [^\n]*generation (\d+) \(live\)\. Every edit saved before this call was built and started first: the lines below are from the containers running generation \1 [^\n]*\n--- \S+ \(running\) ---/);
  run.check("logs: that generation is the edit's (the old build's lines were not read as the new one's)", Number(/running generation (\d+)/.exec(logged)?.[1]) === editGeneration && editGeneration > 0, `edit made generation ${editGeneration}; logs say ${/running generation (\d+)/.exec(logged)?.[1] ?? "(none)"}`);

  // ---- try two ways in one call (S2/S9): railway_sweep with an edit per candidate, each in its own fork, rows by generation ----
  // A fork is a copy of the base, so the hash the base's last edit printed is the file's hash in each fork.
  const ways = { "way-a": { edits: [{ path: "apps/api/src/index.ts", old: `// ${nonce}-shift logs`, new: `// ${nonce}-way-a`, hash: held }] }, "way-b": { edits: [{ path: "apps/api/src/index.ts", old: `// ${nonce}-shift logs`, new: `// ${nonce}-way-b`, hash: held }] } };
  const swept = await call("sweep: two candidates, each an edit, in one call: the forks are made, each is edited and built, the command runs, and each row names its generation and its edit", "railway_sweep", { service: "api", candidates: ways, command: "true" }, /PASS +way-a +fork (\S+) +on generation \d+ \(its edit: apps\/api\/src\/index\.ts\)[\s\S]*PASS +way-b +fork (\S+) +on generation \d+ \(its edit: apps\/api\/src\/index\.ts\)/);
  const forkA = /way-a +fork (\S+)/.exec(swept)?.[1] ?? "sweep-1";
  const forkB = /way-b +fork (\S+)/.exec(swept)?.[1] ?? "sweep-2";
  run.check("sweep: each row's generation is one past the base's (the fork's own edit, built before its command)", [...swept.matchAll(/on generation (\d+) \(its edit/g)].every(match => Number(match[1]) === editGeneration + 1), [...swept.matchAll(/on generation (\d+) \(its edit/g)].map(match => match[1]).join(", ") + ` against the base's ${editGeneration}`);
  await call("sweep: way-a's fork holds way-a's edit", "railway_search", { fork: forkA, pattern: `${nonce}-way-` }, new RegExp(`1 match for[\\s\\S]*${nonce}-way-a`));
  await call("sweep: way-b's fork holds way-b's edit and not way-a's", "railway_search", { fork: forkB, pattern: `${nonce}-way-` }, new RegExp(`1 match for[\\s\\S]*${nonce}-way-b`));
  await call("sweep: the base has neither", "railway_search", { fork: "base", pattern: `${nonce}-way-` }, /No match for/);
  // ---- the end of a fork says where its work is (S1) ----
  const gone = await call("left: railway_down fork=<the fork> deletes it and says which branch of the person's repository holds its work", "railway_down", { fork: forkA }, /fork \S+ deleted[\s\S]*The work is in your repository as the branch rlocal-[0-9a-f]{8}\/\S+ \(fork /);
  const leftBranch = /as the branch (rlocal-[0-9a-f]{8}\/\S+) \(fork/.exec(gone)?.[1] ?? "";
  run.check("left: that branch is in the checkout, and the fork's uncommitted edit is in the snapshot ref the result names beside it (read with git)", Boolean(leftBranch) && gone.includes(leftBranch.replace(/^rlocal-([0-9a-f]{8})\//, "refs/rlocal/$1/wip/")) && spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/${leftBranch}`], { cwd: home.project }).status === 0 && spawnSync("git", ["grep", "-c", `${nonce}-way-a`, leftBranch.replace(/^rlocal-([0-9a-f]{8})\//, "refs/rlocal/$1/wip/"), "--", "apps/api/src/index.ts"], { cwd: home.project, encoding: "utf8" }).status === 0, leftBranch || "(no branch named)");
  await call("left: the other fork is deleted too (room for what follows)", "railway_down", { fork: forkB }, /fork \S+ deleted/);

  // railway_check on home with pages (8.9): the per-probe check, then the pages a person would open, requested from this machine.
  // ---- production against the verified commit (S4): the checkout gets a remote that holds what production runs ----
  const origin = join(home.project, "..", "origin.git");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  spawnSync("git", ["remote", "add", "origin", origin], { cwd: home.project });
  spawnSync("git", ["push", "-q", "-u", "origin", "main"], { cwd: home.project });
  await call("pages: railway_check requests the named page and the service's root at the preview address, and a 404 is listed, not failed", "railway_check", { pages: ["/api/status", "api:/no-such-page"] }, /Pages requested as a browser would \(none answered 5xx\):[\s\S]*200 api https:\/\/\S+\/api\/status[\s\S]*404 api https:\/\/\S+\/no-such-page/);
  await call("production: after the passing check, railway_status says production is behind what was verified, and how to ship", "railway_status", { wait_seconds: 0 }, /PRODUCTION IS BEHIND what was verified: railway_check passed on generation \d+ with \d+ uncommitted changes? on top of commit [0-9a-f]{8}, and origin\/main \(as this repository last fetched it, at [0-9a-f]{8}\) does not have (that change|those changes)/);

  if (FULL) {
  // ---- railway_save (door A S7 run 1): whichever way the save ends, the result says whether it is listed and ends with what to tell the person ----
  const saveName = `mcp-live-${nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
  const savedSaid = await call("save: railway_save's result ends with what to tell the person, and says whether a save by that name is listed now", "railway_save", { name: saveName }, /(A save named "[^"]+" IS listed now|No save named "[^"]+" is listed now|could not be read)[\s\S]*Tell the person: (saved|not saved)[^\n]*$/);
  const toldSaved = /Tell the person: saved/.test(savedSaid);
  const listedAfter = await listTemplates(facts.environmentId).then(list => list.some(entry => entry.name === saveName), () => undefined);
  run.check("save: what the result tells the person agrees with the platform's list read afterwards (saved and listed, or not saved and not listed)", listedAfter === undefined ? false : toldSaved === listedAfter || (!toldSaved && /in progress/.test(savedSaid)), `told: ${savedSaid.trimEnd().split("\n").at(-1)!.slice(-300)}; listed afterwards: ${listedAfter}`);
  if (listedAfter !== false) await call("save: the template is deleted again", "railway_down", { template: saveName }, /deleted|there is no saved template/);
  const leftOver = await listTemplates(facts.environmentId).then(list => list.some(entry => entry.name === saveName), () => undefined);
  run.check("save: no template of this run is left on the platform", leftOver === false, `listed: ${leftOver}`);

  // ---- whose save is whose, and whose sandbox (door B S7 run 3): two checkouts, a sandbox and a save each, one environment ----
  const mine = { cwd: third.project };
  const saveA = `whose-a-${nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
  const saveB = `whose-b-${nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
  await call("whose: the first checkout saves its sandbox, and the result says it is on this checkout's record as its own", "railway_save", { name: saveA }, /saved as template "[^"]+"[\s\S]*It is on this checkout's record as its own \(saved from THIS checkout's sandbox /);
  await call("whose: a third checkout starts its own small sandbox in the same environment", "railway_up", { ...mine, target: "sandbox", only: ["api"], volumes: { db: "fork" }, size: "small" }, /Started in the background/);
  track();
  await call("whose: the third checkout's sandbox is READY", "railway_status", { ...mine }, /: READY/);
  track();
  const thirdBox = recordOf(third.project);
  const thirdName = thirdBox?.name ?? thirdBox?.id.slice(0, 8) ?? "";
  // Started while the first checkout's save existed: the start says which saves it passed by, and that they are not this checkout's.
  await call("whose: the third checkout saves its sandbox under a near-identical name", "railway_save", { ...mine, name: saveB }, /saved as template "[^"]+"[\s\S]*on this checkout's record as its own/);
  const notOurs = (asked: string) => new RegExp(`^${asked}( \\([0-9a-f]{8}\\))? was made from another checkout or machine, not by this one`);
  await call("not ours: railway_status by name, from the first checkout, of the third checkout's sandbox says first that it is not this checkout's", "railway_status", { sandbox: thirdName }, notOurs(thirdName));
  await call("not ours: and from the third checkout, of the first checkout's sandbox, the same", "railway_status", { ...mine, sandbox: name }, notOurs(name));
  await call("ours: railway_status by name of its own sandbox does not say so", "railway_status", { ...mine, sandbox: thirdName }, new RegExp(`^(?![\\s\\S]*was made from another checkout)[\\s\\S]*${thirdName}`));
  await call("whose: the third checkout destroys its sandbox (its save stays)", "railway_down", { ...mine, destroy: true }, /deleted/);
  const comeBack = await call("whose: railway_status in the third checkout, its sandbox gone, LEADS with its own save and how to come back", "railway_status", { ...mine, wait_seconds: 0 }, new RegExp(`^YOUR WORK WAS SAVED as "${saveB}" at [^\\n]* from this checkout's sandbox ${thirdName}[^\\n]*come back to it with railway_up target="sandbox" template="${saveB}"`));
  run.check("whose: its own save is listed first as saved from THIS checkout's sandbox, by name", new RegExp(`Saved by THIS checkout[^\\n]*\\n  "${saveB}": saved from THIS checkout's sandbox ${thirdName} at `).test(comeBack), comeBack.split("\n").find(line => line.includes(`"${saveB}"`) && line.includes("THIS checkout's sandbox"))?.slice(0, 400) ?? "(no such line)");
  run.check("whose: the first checkout's save is listed as another checkout's or machine's, after it", new RegExp(`NOT this checkout's[^\\n]*\\n(  [^\\n]*\\n)*  "${saveA}": saved from another checkout or machine`).test(comeBack) && comeBack.indexOf(`"${saveB}": saved from THIS`) < comeBack.indexOf(`"${saveA}": saved from another`), comeBack.split("\n").find(line => line.includes(`"${saveA}":`))?.slice(0, 400) ?? "(no such line)");
  run.check("whose: the way back names this checkout's own save and never the other's", comeBack.includes(`To come back to this checkout's work: railway_up target="sandbox" template="${saveB}" (its newest own save)`) && !comeBack.includes(`template="${saveA}"`), comeBack.split("\n").find(line => line.startsWith("To come back"))?.slice(0, 300) ?? "(no such line)");
  const planned = await call("whose: railway_plan in the third checkout lists the same, its own first", "railway_plan", { ...mine, target: "sandbox", only: ["api"] }, new RegExp(`Saved by THIS checkout[\\s\\S]*"${saveB}": saved from THIS checkout's sandbox[\\s\\S]*"${saveA}": saved from another checkout or machine`));
  run.note("whose: the plan's lines", planned.split("\n").filter(line => /Saved by THIS|NOT this checkout|saved from/.test(line)).join(" | ").slice(0, 1200));
  await call("whose: the first checkout's save is deleted", "railway_down", { template: saveA }, /deleted|there is no saved template/);
  await call("whose: the third checkout's save is deleted", "railway_down", { ...mine, template: saveB }, /deleted|there is no saved template/);
  const whoseLeft = await listTemplates(facts.environmentId).then(list => list.filter(entry => entry.name === saveA || entry.name === saveB).map(entry => entry.name), () => undefined);
  run.check("whose: neither save of this leg is left on the platform", whoseLeft !== undefined && whoseLeft.length === 0, `listed: ${whoseLeft === undefined ? "(could not be read)" : whoseLeft.join(", ") || "none"}`);
  }
  run.check("any sandbox: nothing was written in either checkout by any of it", !readFileSync(join(home.project, "apps/api/src/index.ts"), "utf8").includes(nonce) && !readFileSync(join(other.project, "apps/api/src/index.ts"), "utf8").includes(nonce) && recordOf(other.project) === undefined, "the nonce is in neither local file; the second checkout still has no sandbox record");

  // ---- 2. railway_open: what the tool does itself ------------------------------------------------------------------------
  const opened = await call("open: railway_open prepares the sandbox in one exec and reports each stage, the SSH target and the person's steps", "railway_open", { note: `The person asked to pin posts. An edit marked ${nonce} is in apps/api/src/index.ts.` }, new RegExp(`is prepared to be opened as a remote environment[\\s\\S]*done  login shell[\\s\\S]*user sbx:${facts.environmentId}:${base.id}`));
  run.check("open: this MCP server starts inside the sandbox (its dependency installed there)", /done {2}the railway tools for the agent inside: this server starts there/.test(opened), opened.split("\n").find(line => line.includes("railway tools for the agent inside")) ?? "");
  run.check("open: registered with the agent CLI in the sandbox", /done {2}registered with Claude Code in the sandbox/.test(opened), opened.split("\n").find(line => line.includes("egistered")) ?? "");
  run.check("open: the hand-over note is written", /done {2}the hand-over note is at/.test(opened), "");
  if (FULL) {
  await call("open: a second railway_open finds everything in place (idempotent)", "railway_open", { note: `The person asked to pin posts. An edit marked ${nonce} is in apps/api/src/index.ts.` }, /are already first in \/root\/\.profile[\s\S]*its dependency was already installed/);
  await call("open: railway_open by name from the checkout with no record prepares the same sandbox (its workspace found from the sandbox itself)", "railway_open", { ...there, sandbox: name }, new RegExp(`is prepared to be opened as a remote environment[\\s\\S]*its dependency was already installed[\\s\\S]*Open the folder /work/launchpad there`));
  }
  // ---- resume, case 1 (S7): the checkout with no record carries on in the sandbox by its name; status says which case; open after it ----
  await call("resume: railway_up resume=<name> from the checkout with no record starts the client's resume", "railway_up", { ...there, target: "sandbox", resume: name, only: ["api"] }, new RegExp(`carrying on in "${name}"`));
  await call("resume: railway_status there says it was RESUMED and which case applied (still running: the same sandbox), and it is home now", "railway_status", { ...there }, new RegExp(`^Your workspace is sandbox ${name}[\\s\\S]*This sandbox was RESUMED, it was still running \\(case 1 of 3\\): this checkout now points at the same sandbox`));
  run.check("resume: that checkout's record is the same sandbox (nothing new was made)", recordOf(other.project)?.id === base.id, `${recordOf(other.project)?.id ?? "(no record)"} against ${base.id}`);
  await call("resume: the workspace is as it was (the other thread's edits are still there)", "railway_search", { ...there, pattern: `${nonce}-shift logs` }, /1 match for/);
  await call("resume: railway_open after the resume, naming nothing, prepares that sandbox", "railway_open", { ...there }, new RegExp(`(^|\\n)Sandbox ${name} \\(${base.id.slice(0, 8)}\\) is prepared to be opened`));
  if (FULL) {
  // What the agent CLI in the sandbox itself says of the registration (the flags of `claude mcp add-json` are checked against the CLI that is there).
  const cli = await remote.shellIn(remote.siteFor({ cwd: home.project } as never), remote.boxOf(remote.siteFor({ cwd: home.project } as never), "base")!, `echo "__version $(claude --version 2>&1 | head -n 1)"; echo "__help"; claude mcp add-json --help 2>&1 | head -n 30; echo "__get"; claude mcp get railway-dev 2>&1 | head -n 30; echo "__config"; node -e 'const c=JSON.parse(require("fs").readFileSync(process.env.HOME+"/.claude.json","utf8")).mcpServers?.["railway-dev"];console.log(JSON.stringify(c?{command:c.command,args:c.args,env:Object.keys(c.env||{}).sort(),cwdEnv:c.env?.RAILWAY_MCP_CWD,inside:c.env?.RAILWAY_MCP_INSIDE}:null))' 2>&1; echo __cli_done`, 120_000);
  run.note("open: the claude CLI in the sandbox (version, add-json help, mcp get)", cli.output.slice(0, 3000));
  run.check("open: the claude CLI in the sandbox accepts `mcp add-json --scope user <name> <json>` (its own help says so)", /__help[\s\S]*add-json[\s\S]*(-s, --scope|--scope)[\s\S]*__get/.test(cli.output), (/__version (.*)/.exec(cli.output)?.[1] ?? "no version").slice(0, 120));
  run.check("open: the CLI's own user configuration holds railway-dev as this server, at home in this sandbox", new RegExp(`"command":"node"[^\\n]*/opt/rlocal/mcp/server\\.ts[^\\n]*"cwdEnv":"/work/launchpad","inside":"${base.id}"`).test(cli.output), (/__config\n(.*)/.exec(cli.output)?.[1] ?? "").slice(0, 400));
  }
  run.check("open: with no host's server running in the sandbox, the result says nothing was registered with the daemon for the sandbox's lifetime, and what to do", /NOT DONE  the host's server is not running in the sandbox yet[^\n]*Call railway_open again once the environment has been added/.test(opened), opened.split("\n").find(line => line.includes("host's server is")) ?? "(no such line)");
  if (FULL) {
  // The home floor (a554e1b): a small sandbox with a host's server registered is said to be too small, in the daemon's
  // words. No host is installed here, so a STAND-IN stands for its server: a sleeping process whose pid is in the
  // host's own runtime file, which is what railway_open reads to register a host with the daemon. Removed afterwards.
  await call("home floor: a stand-in for a host's server is started in the sandbox (a sleeping process named in the host's runtime file)", "railway_run", { where: "workspace", command: "mkdir -p /root/.t3/userdata && (nohup setsid sleep 1200 >/dev/null 2>&1 & echo \"{\\\"pid\\\":$!}\" > /root/.t3/userdata/server-runtime.json) && cat /root/.t3/userdata/server-runtime.json" }, /exit 0[\s\S]*"pid":\d+/);
  const FLOOR = /TOO SMALL TO BE AN AGENT'S HOME: this small sandbox has [\d,]+ MB and an agent lives in it;[^\n]*a home needs a medium sandbox \(2 vCPU \/ 4 GB\) or larger/;
  let floored = await call("home floor: railway_open with a host registered on a small sandbox", "railway_open", { note: "home floor" }, /is prepared to be opened as a remote environment/);
  // The daemon judges the size once a host is registered; its answer can follow the registration by a few seconds.
  if (!FLOOR.test(floored)) {
    await sleep(16_000);
    floored = await call("home floor: railway_status after the registration", "railway_status", { wait_seconds: 0 }, /./);
  }
  run.check("home floor: with a host registered, a small sandbox is said to be too small to be an agent's home, in the daemon's words (medium or larger), first in the result", FLOOR.test(floored), floored.split("\n").find(line => /TOO SMALL|home needs/.test(line))?.slice(0, 500) ?? floored.slice(0, 400));
  await call("home floor: the stand-in is stopped and its runtime file removed", "railway_run", { where: "workspace", command: "kill $(sed -n 's/.*\"pid\":\\([0-9]*\\).*/\\1/p' /root/.t3/userdata/server-runtime.json) 2>/dev/null; rm -f /root/.t3/userdata/server-runtime.json; echo removed" }, /exit 0[\s\S]*removed/);
  }
  numbers.openFirstMs = run.timings["open: railway_open prepares the sandbox in one exec and reports each stage, the SSH target and the person's steps"];
  numbers.openAgainMs = run.timings["open: a second railway_open finds everything in place (idempotent)"];

  if (FULL) {
  // ---- 3. the tools from inside --------------------------------------------------------------------------------------------
  const relay = server.relayOf(base.id);
  const attached = relay ? await Promise.race([relay.attached, sleep(60_000).then(() => false)]) : false;
  run.check("tools from inside: this machine's server is the client attached to the sandbox's relay", attached === true, `relay ${relay ? "serving" : "never started"}`);
  const site = remote.siteFor({ cwd: home.project } as never);
  /** Runs tool calls through the MCP server started INSIDE the base sandbox, in one exec; one result per step. */
  const insideCalls = async (steps: Array<[string, string, Record<string, unknown>]>, seconds: number): Promise<Record<string, { ms: number; isError: boolean; text: string }>> => {
    const script = `const server = await import("/opt/rlocal/mcp/server.ts"); console.log("__env " + JSON.stringify({ sandbox: process.env.RAILWAY_SANDBOX_ID ?? null })); const skill = async () => ({ content: (await server.createServer()._requestHandlers.get("resources/read")({ method: "resources/read", params: { uri: "skill://railway/SKILL.md" } }, {})).contents }); for (const [name, tool, args] of JSON.parse(process.env.STEPS)) { const t = Date.now(); const r = tool === "__skill" ? await skill() : await server.callTool(tool, args); console.log("__step " + JSON.stringify({ name, ms: Date.now() - t, isError: r.isError === true, text: r.content.map(c => c.text).join("\\n") })); } process.exit(0);`;
    const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
    const command = `cd /work/${site.slug} && printf '%s' ${quote(script)} > /tmp/mcp2-inside.mjs && STEPS=${quote(JSON.stringify(steps))} RAILWAY_MCP_WORKSPACE=1 RAILWAY_MCP_INSIDE=${base.id} RAILWAY_MCP_SANDBOX_NAME=${quote(name)} RAILWAY_MCP_SKILL=1 RAILWAY_MCP_CWD=/work/${site.slug} node --experimental-strip-types --disable-warning=ExperimentalWarning /tmp/mcp2-inside.mjs 2>&1`;
    // Always the BASE: after a keep, a call that names no sandbox follows home to the kept fork, and this server is the base's.
    const ran = await remote.shellIn(site, remote.boxOf(site, "base")!, command, seconds * 1000);
    track();
    const out: Record<string, { ms: number; isError: boolean; text: string }> = {};
    for (const line of ran.output.split("\n")) {
      if (line.startsWith("__env ")) run.note("inside: RAILWAY_SANDBOX_ID in the exec's environment", line.slice(6));
      if (line.startsWith("__step ")) {
        const step = JSON.parse(line.slice(7)) as { name: string; ms: number; isError: boolean; text: string };
        out[step.name] = step;
      }
    }
    if (Object.keys(out).length < steps.length) run.note("inside: the exec's own output (steps missing)", ran.output.slice(-1500));
    return out;
  };
  const expectInside = (results: Record<string, { ms: number; isError: boolean; text: string }>, step: string, checkName: string, expect: RegExp): void => {
    const got = results[step];
    run.timings[checkName] = got?.ms ?? -1;
    run.check(checkName, Boolean(got) && expect.test(got!.text), got ? `${got.ms} ms: ${got.text.slice(0, expect.test(got.text) ? 300 : 1500)}` : "the step did not run");
  };
  // The hash the agent inside holds for its edit in a fork: the base's file as it is now, which the fork copies.
  hold(await call("tools from inside: the base's file as it is now (a fork starts with this hash)", "railway_read", { fork: "base", paths: ["apps/api/src/index.ts"] }, /hash [0-9a-f]{16}\)/));
  const labels = ["in-1", "in-2"];
  const first = await insideCalls(
    [
      ["skill", "__skill", {}],
      ["status", "railway_status", { wait_seconds: 0 }],
      ["home-read", "railway_read", { paths: ["apps/api/src/index.ts"] }],
      ["home-read-2", "railway_read", { paths: ["apps/api/src/index.ts"] }],
      ["home-read-3", "railway_read", { paths: ["apps/api/src/index.ts"] }],
      ["look", "railway_ship", { look: true }],
      ["fork", "railway_fork", { labels, size: "small" }],
      ["wait", "railway_status", {}],
      ["fork-read", "railway_read", { fork: "in-1", paths: ["apps/api/src/index.ts"] }],
      ["fork-read-2", "railway_read", { fork: "in-1", paths: ["apps/api/src/index.ts"] }],
      ["fork-read-3", "railway_read", { fork: "in-1", paths: ["apps/api/src/index.ts"] }],
      ["fork-read-4", "railway_read", { fork: "in-1", paths: ["apps/api/src/index.ts"] }],
      ["fork-search", "railway_search", { fork: "in-1", pattern: nonce, globs: ["apps/api/src/**"] }],
      ["fork-edit", "railway_edit", { fork: "in-1", path: "apps/api/src/index.ts", old: `// ${nonce}-native`, new: `// ${nonce}-fork`, hash: held }],
      ["fork-run", "railway_run", { fork: "in-1", where: "workspace", command: `grep -c ${nonce}-fork apps/api/src/index.ts` }],
      ["other-fork-read", "railway_search", { fork: "in-2", pattern: `${nonce}-fork` }],
      ["home-after", "railway_search", { pattern: `${nonce}-fork` }],
      ["keep", "railway_down", { keep: "in-1" }],
    ],
    1500,
  );
  expectInside(first, "skill", "tools from inside: the skill this server serves in the sandbox teaches the inside method", /You are running inside the sandbox\. This directory\s+is the workspace[\s\S]*with your\s+own file tools and shell[\s\S]*naming it/);
  run.check("tools from inside: the inside skill does not tell the agent its own files are not the workspace", Boolean(first.skill) && !/Files on this machine\s+are not the workspace/.test(first.skill!.text), `${Buffer.byteLength(first.skill?.text ?? "")} bytes`);
  expectInside(first, "status", "tools from inside: railway_status says home is this sandbox, edited with the agent's own file tools, and shows the hand-over note", /(^|\n)Your workspace is this sandbox[^\n]*edit it with your own file tools[\s\S]*# Hand-over: sandbox/);
  expectInside(first, "home-read", "tools from inside: a read on home is answered by the local daemon (no round trip to the person's machine)", new RegExp(`^In sandbox [^\\n]*generation \\d+[\\s\\S]*${nonce}`));
  // The read-only look at production, asked from inside (f1edae3): the request is made by the person's machine, and nothing is shipped.
  expectInside(first, "look", "look from inside: railway_ship look=true is answered by the person's machine, which asks production's addresses read-only (or says none is known), and ships nothing", /^Production, asked from the person's machine at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC \(GET, read only\): [\s\S]*Nothing was shipped or changed: this was a look\.|^Nothing was asked and nothing was shipped: no public address of production is known to this tool/);
  run.note("look from inside: the whole result", first.look?.text ?? "(the step did not run)");
  expectInside(first, "fork", "fork created from inside: railway_fork called in the base sandbox makes the forks through the attached client", /Forking sandbox [0-9a-f-]+ 2 times at once/);
  expectInside(first, "wait", "tools from inside: railway_status waits for the forks and lists them", /in-1[\s\S]*in-2/);
  expectInside(first, "fork-read", "read in a fork from inside: railway_read fork=in-1 returns the fork's file, naming the fork", new RegExp(`^In sandbox [^\\n]*fork in-1[^\\n]*\\n[\\s\\S]*${nonce}`));
  expectInside(first, "fork-edit", "edit in a fork from inside: railway_edit fork=in-1 changes the fork and gives its generation", /Changed 1 file in the sandbox[\s\S]*That is generation \d+/);
  expectInside(first, "fork-run", "run in a fork from inside: railway_run fork=in-1 runs there and sees the edit, on its generation", /exit 0, on generation \d+\.\n1/);
  expectInside(first, "other-fork-read", "tools from inside: the other fork does not have that edit (a fork is its own workspace)", /No match for/);
  expectInside(first, "home-after", "tools from inside: home does not have the fork's edit either", /No match for/);
  expectInside(first, "keep", "keep one from inside: railway_down keep=in-1 keeps that fork, deletes the other, and says the agent is still running in the base, which did not move", /Kept in-1\. in-1 is where the work continues[\s\S]*You are still running in [^\n]*: that did not move/);
  run.note("keep one from inside: the whole result", first.keep?.text ?? "");
  run.check("keep one: the deleted fork's work is said to be in the repository as its branch, and it is (read with git in the checkout)", /Their work is in your repository as branches: rlocal-[0-9a-f]{8}\/\S+-in-2\./.test(first.keep?.text ?? "") && /refs\/remotes\/rlocal-[0-9a-f]{8}\/\S+-in-2/.test(spawnSync("git", ["for-each-ref", "refs/remotes"], { cwd: home.project, encoding: "utf8" }).stdout), spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/remotes"], { cwd: home.project, encoding: "utf8" }).stdout.trim().replaceAll("\n", " ").slice(0, 300));
  for (const step of ["fork-read-2", "fork-read-3", "fork-read-4"]) expectInside(first, step, `read in a fork from inside, again (${step}): the stream to the fork is open`, /^In sandbox [^\n]*fork in-1/);
  expectInside(first, "fork-search", "search in a fork from inside", /^In sandbox [^\n]*fork in-1[^\n]*\n\d+ match/);
  // The same calls as the client on this machine timed them (its trace): the difference is the relay's own cost, both ways.
  const traced = existsSync(traceFile) ? readFileSync(traceFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { tool?: string; ms?: number; arguments?: { fork?: string; paths?: unknown; pattern?: string }; relayed?: boolean }) : [];
  const clientMs = (tool: string, fork: string): number[] => traced.filter(entry => entry.tool === tool && entry.arguments?.fork === fork && typeof entry.ms === "number").map(entry => entry.ms!);
  Object.assign(run.numbers, numbers, {
    insideToHomeMs: Object.fromEntries(["home-read", "home-read-2", "home-read-3", "home-after"].map(step => [step, first[step]?.ms ?? null])),
    insideToForkMs: Object.fromEntries(["fork-read", "fork-read-2", "fork-read-3", "fork-read-4", "fork-search", "fork-edit", "fork-run", "other-fork-read", "keep"].map(step => [step, first[step]?.ms ?? null])),
    sameCallsOnTheClientMs: { "railway_read fork=in-1": clientMs("railway_read", "in-1"), "railway_search fork=in-1": clientMs("railway_search", "in-1"), "railway_edit fork=in-1": clientMs("railway_edit", "in-1"), "railway_search fork=in-2": clientMs("railway_search", "in-2") },
    answeredByRelay: relay?.answered() ?? 0,
  });

  // With the client detached: the fork tools say so, home still works (design 6.3's table; W21). The same server in
  // the same sandbox whose relayed calls were answered a moment ago; stopping closes the held connection.
  relay?.stop();
  await sleep(3000);
  const state = await remote.shellIn(site, remote.boxOf(site, "base")!, `cd /work/${site.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/state", {}, "harness-" + Date.now()); console.log("__clients " + JSON.stringify(a?.reply?.clients ?? null));' 2>&1 | tail -n 3`, 60_000);
  run.note("detached: the base daemon's own count of attached clients after the relay was stopped", state.output.trim().slice(-200));
  const second = await insideCalls(
    [
      ["fork-read", "railway_read", { fork: "in-1", paths: ["apps/api/src/index.ts"] }],
      ["fork", "railway_fork", { count: 1 }],
      ["home-read", "railway_read", { paths: ["apps/api/src/index.ts"] }],
      ["status", "railway_status", { wait_seconds: 0 }],
    ],
    300,
  );
  expectInside(second, "fork-read", "tools from inside: with no client attached, a fork tool says so in the design's words", /^railway_read: No client is attached on your machine; this needs it\. Your work here is safe on this sandbox's disk and is not yet in your repository\.$/);
  expectInside(second, "fork", "tools from inside: with no client attached, railway_fork says the same and makes nothing", /^railway_fork: No client is attached on your machine/);
  expectInside(second, "home-read", "tools from inside: with no client attached, home tools still work", /--- apps\/api\/src\/index\.ts/);
  expectInside(second, "status", "tools from inside: with no client attached, railway_status answers for home and says forks are not shown", /^Your workspace is this sandbox[\s\S]*Forks and other sandboxes are not shown here: No client is attached/);
  }

  // ---- 4. the end of the session, and resume when the sandbox is gone (S1, S7 cases 2 and 3) ----------------------------------
  const ended = await call("left: railway_down destroy=true deletes the sandbox and says which branch of the person's repository holds its work", "railway_down", { destroy: true }, /deleted[\s\S]*The work is in your repository as (the branch|branches) rlocal-[0-9a-f]{8}\/\S+/);
  const endBranch = /as (?:the branch|branches) (rlocal-[0-9a-f]{8}\/[^\s:,]+)/.exec(ended)?.[1] ?? "";
  run.check("left: that branch is in the checkout, and the session's last uncommitted edit is in the snapshot ref the result names beside it (read with git)", Boolean(endBranch) && ended.includes(endBranch.replace(/^rlocal-([0-9a-f]{8})\//, "refs/rlocal/$1/wip/")) && spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/${endBranch}`], { cwd: home.project }).status === 0 && spawnSync("git", ["grep", "-c", `${nonce}-shift logs`, endBranch.replace(/^rlocal-([0-9a-f]{8})\//, "refs/rlocal/$1/wip/"), "--", "apps/api/src/index.ts"], { cwd: home.project, encoding: "utf8" }).status === 0, `${endBranch || "(no branch named)"}; refs: ${spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/remotes", "refs/rlocal"], { cwd: home.project, encoding: "utf8" }).stdout.trim().replaceAll("\n", " ").slice(0, 400)}`);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const listed = await liveSandboxes(facts.environmentId).catch(() => undefined);
    if (listed && !listed.some(sandbox => created.includes(sandbox.id))) break;
    await sleep(4000);
  }
  await call("resume when gone: railway_up resume=<name> from the checkout whose sandbox was destroyed starts the client's resume", "railway_up", { target: "sandbox", resume: name, only: ["api"] }, new RegExp(`carrying on in "${name}"`));
  const back = await call("resume when gone: one railway_status waits to READY and says it was RESUMED, from the captured disk (case 2) or from the exported branch (case 3), and what became of the data", "railway_status", {}, /: READY[\s\S]*This sandbox was RESUMED, from the (disk the platform held \(case 2 of 3\)|branch it had exported into this repository \(case 3 of 3\))[^\n]*(Its data is gone|Its data is the data saved with it)/);
  run.note("resume when gone: the line", back.split("\n").find(line => line.includes("RESUMED")) ?? back.slice(0, 1500));
  numbers.resumedCase = /case (\d) of 3/.exec(back)?.[1] ?? null;
  run.check("resume when gone: a new sandbox is recorded for the checkout", Boolean(recordOf(home.project)?.id) && recordOf(home.project)!.id !== base.id, `${recordOf(home.project)?.id ?? "(none)"} (the first was ${base.id})`);
  await call("resume when gone: the code is back, the uncommitted edit included", "railway_search", { pattern: `${nonce}-shift logs` }, /1 match for/);
  await call("resume when gone: railway_open after it prepares the new sandbox", "railway_open", {}, /is prepared to be opened as a remote environment/);
  Object.assign(run.numbers, numbers);
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH ${crashed}`);
} finally {
  // Everything this run created is destroyed by id, and checked gone.
  let left: string[] = created;
  for (let attempt = 0; attempt < 50 && left.length; attempt += 1) {
    // A list that could not be read is not an empty list: nothing is called gone on the strength of a failed request.
    const listed = await liveSandboxes(facts.environmentId).catch(() => undefined);
    if (!listed) {
      await sleep(4000);
      continue;
    }
    const live = new Set(listed.map(sandbox => sandbox.id));
    left = created.filter(id => live.has(id));
    if (!left.length) break;
    if (attempt % 5 === 0) for (const id of left) await destroySandbox(id, facts.environmentId).catch(() => {});
    await sleep(4000);
  }
  run.check("cleanup: every sandbox this run created is gone from the platform's list", left.length === 0, left.length ? `still listed: ${left.join(", ")}` : `${created.length} destroyed by id`);
  Object.assign(run.numbers, numbers);
  releaseSlot();
}
// The commit the run was on, at the report's top level: where the ledger reads it (test/ledger/lib.ts, report.commit).
run.finish({ commit: typeof numbers.commit === "string" && numbers.commit ? numbers.commit : undefined, target: "raildev sandbox, in the real app's fixture environment", workspace: "sandbox", door: "the tools: B from two checkouts, and the same server inside the base sandbox", carrier: "POST /up on the sandbox's daemon, up the stream the attached client holds, answered by Connection.serve" }, crashed);
