// The n-way tools, driven the way an agent drives them, with no model in the loop.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/parallel/mcp.ts [--n 3] [--size small] [--keep]
//
// Calls the MCP server's own tool handlers (mcp/server.ts `callTool`) against the production fixture on raildev, the way
// an agent outside the sandbox does (door B): railway_up in a sandbox on a fork of production's db, railway_fork ×n at
// once, a railway_up sent to a fork WHILE the fork job is still bringing it up (the wrong-data bug of tracker O3 run 5:
// it must attach, not start a second bring-up), railway_up into a settled fork (its Postgres must still be on the fork),
// a change of code made IN one fork with railway_write (it must be in that fork's repository and in no other sandbox,
// and not on this machine), railway_sweep with a measurement, railway_down keep.
//
// The sandbox is the workspace: the project is seeded into the base once, from a copy of launchpad/ that is its own git
// repository with one commit; nothing on this machine is edited after that and nothing is uploaded again. Each fork
// carries the workspace (the base's repository as it stood, on its own branch).
//
// Everything the tools say is checked against the sandboxes themselves (psql, docker inspect and git, asked through
// the API by this harness) and against the fixture. Destroys by id exactly what it created.
// Holds one functional slot for the whole run (test/harness/live.ts): 1 base, n+1 small forks made by railway_fork,
// and 2 more the sweeps make themselves (one for the candidate that has no unused fork, one for the last call), so slot 1 or 2.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { IMAGE_PROVENANCE, enterLive, provenanceOf, repoCommit } from "../harness/live.ts";
import { SANDBOX_SIZES } from "../../src/sandbox.ts";
import { head, prepareCopy } from "../loops/lib.ts";
import { REPO, REPORTS, adopt, destroy, exec, fixture, liveBoxes, ready, stackerFacts, verifySourceUnchanged } from "./lib.ts";

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? fallback) : fallback);
const N = Number(option("--n", "3"));
// Functional runs use small sandboxes (docs/DIRECTIVES.md, "Running on raildev"); --size is for a run the coordinator has made room for.
const size = option("--size", "small");
const keep = args.includes("--keep");
const startedAt = new Date();
const RUN = `mcp-${startedAt.toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
const ORDER = ["01", "03", "07", "02", "08", "10", "04", "05", "11", "09", "06", "12"];
const PENDING = join(REPO, "launchpad", "apps", "api", "migrations", "pending");
const ALL = readdirSync(PENDING).filter(name => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(name)).sort().map(name => name.replace(/\.sql$/, ""));
const CANDIDATES = ORDER.map(prefix => ALL.find(name => name.startsWith(`sweep-${prefix}-`))!).slice(0, N).sort();
/** One candidate more than the forks railway_fork leaves unused (the n named try-…): the sweep has to make a fork for it. */
const SWEPT = ORDER.map(prefix => ALL.find(name => name.startsWith(`sweep-${prefix}-`))!).slice(0, N + 1).sort();
/** What the API-level sweep found (parallel-sweep.json): the verdict each candidate must get on production's rows. */
const EXPECT: Record<string, "pass" | "warn" | "fail"> = { "01": "fail", "02": "fail", "03": "warn", "04": "warn", "05": "pass", "06": "pass", "07": "pass", "08": "warn", "09": "fail", "10": "pass", "11": "pass", "12": "pass" };
const MEASURE = `psql -U postgres -d railway -X -Atc "select 'users ' || count(*) from users union all select 'posts ' || count(*) || ' ' || md5(string_agg(id::text, ',' order by id)) from posts union all select 'follows ' || count(*) from follows union all select 'likes ' || count(*) from likes"`;

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const timings: Record<string, number> = {};
const observations: Record<string, unknown> = {};
let beat = "setup";
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name: `${beat}: ${name}`, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${beat}: ${name}${detail ? `  (${detail.replace(/\s+/g, " ").slice(0, 360)})` : ""}`);
  return ok;
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let project = "";
let temp = "";
let ENV = "";
const created: string[] = [];
type Result = { content: Array<{ text: string }>; structuredContent?: any; isError?: boolean };
let call: (name: string, input?: Record<string, unknown>) => Promise<Result>;
const words = (result: Result): string => result.content[0]?.text ?? "";
const record = (): { id: string; forks?: Array<{ id: string; label: string; kept?: boolean; requested?: { cpu: number; memoryGB: number } }>; requested?: { cpu: number; memoryGB: number } } | undefined => {
  try {
    return JSON.parse(readFileSync(join(project, ".railway", "local", "sandbox.raildev.json"), "utf8"));
  } catch {
    return undefined;
  }
};
const track = () => {
  const now = record();
  for (const id of [now?.id, ...(now?.forks ?? []).map(fork => fork.id)]) if (id && !created.includes(id)) created.push(id);
  if (created.length && ENV) adopt(created, ENV, "mcp", RUN);
};
/** The workspace in a sandbox, asked through the API (not through the server): its repository's commit and whether a path is there. */
async function workspaceOf(id: string, path: string): Promise<{ head: string; branch: string; has: boolean; untracked: string[] }> {
  const ran = await exec(id, ENV, `cd /work/launchpad && echo "head=$(git rev-parse HEAD)" && echo "branch=$(git rev-parse --abbrev-ref HEAD)" && (test -e ${JSON.stringify(path)} && echo has=yes || echo has=no) && git status --porcelain --untracked-files=all | sed 's/^/status=/'`, { idempotent: true, timeoutSec: 60 }).catch(() => undefined);
  const out = ran?.stdout ?? "";
  return { head: /^head=(\S+)/m.exec(out)?.[1] ?? "", branch: /^branch=(\S+)/m.exec(out)?.[1] ?? "", has: /^has=yes/m.test(out), untracked: [...out.matchAll(/^status=(.*)$/gm)].map(match => match[1]!.slice(3)) };
}
/** What the db container in a sandbox mounts and holds, asked through the API: nothing of the server's is trusted here. */
async function truth(id: string): Promise<{ mount: string; mountpoint: boolean; users: number; index: boolean }> {
  const ran = await exec(id, ENV, `c=$(docker ps --format '{{.Names}}' | grep -- '-db-1$' | head -1); docker inspect --format '{{range .Mounts}}{{.Type}}:{{.Source}} {{end}}' "$c"; mountpoint -q /data/db && echo MP; docker exec "$c" psql -U postgres -d railway -X -Atc "select count(*) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') from users"`, { idempotent: true, timeoutSec: 90 }).catch(() => undefined);
  const lines = (ran?.stdout ?? "").trim().split("\n");
  const [users, index] = (lines.at(-1) ?? "").split("|");
  return { mount: lines[0]?.trim() ?? "", mountpoint: lines.includes("MP"), users: Number(users), index: index === "1" };
}
async function until(what: string, minutes: number, input: Record<string, unknown>, done: (result: Result) => boolean): Promise<{ result: Result; seconds: number }> {
  const began = Date.now();
  for (;;) {
    const result = await call("railway_status", { ...input, wait_seconds: 15 });
    track();
    if (done(result)) return { result, seconds: Math.round((Date.now() - began) / 1000) };
    if (Date.now() - began > minutes * 60_000) throw new Error(`${what} did not happen in ${minutes} min; last status: ${words(result).slice(0, 600)}`);
    // A blip of the platform is not the end: the tool says so, and is asked again.
    if (result.isError) await sleep(5000);
  }
}

// The room: one functional slot for the whole run; nothing is started while another's quiet file exists.
const room = await enterLive(`mcp-tools agent (test/parallel/mcp.ts): the n-way tools with no model, functional and untimed; 1 ${size} base and ${N + 3} small forks (${N + 1} by railway_fork, 2 made by the sweeps)`);
room.onStop = async () => {
  track();
  if (!keep) await Promise.all(created.map(id => destroy(id, ENV).catch(() => undefined)));
  console.log(`STOPPED: asked the platform to destroy ${keep ? "nothing (--keep)" : created.join(", ") || "nothing (none created)"}`);
};

async function main(): Promise<void> {
  const fx = fixture();
  ENV = fx.environmentId;
  await ready();
  const before = verifySourceUnchanged();
  if (!check("production holds exactly the recorded rows before anything", before.ok, before.detail)) return;
  const capacity = await stackerFacts();
  observations.stackerBefore = capacity;
  if (!check(`the stacker has room for ${N + 1} sandboxes with 8 GB left for the others`, capacity.ok && capacity.memAvailableMB - (N + 1) * 1024 >= 8192, `${capacity.memAvailableMB} MB available, ${capacity.vms} VMs`)) return;

  // The seed: a copy of launchpad/ that is its own git repository with one commit (a start from anything else is refused:
  // decision no-workspace-means-refused). It is read once, when the base is made, and never written by this run.
  const copy = prepareCopy("parallel-mcp");
  temp = copy.temp;
  project = copy.project;
  const seededHead = head(project);
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: fx.projectId, RLOCAL_RAILWAY_ENVIRONMENT: ENV, RAILWAY_MCP_CWD: project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0" });
  delete process.env.RLOCAL_INSTANCE;
  delete process.env.RAILWAY_MCP_TARGET;
  const server = await import("../../mcp/server.ts");
  call = (name, input = {}) => server.callTool(name, input) as Promise<Result>;

  // ---- the base ---------------------------------------------------------------------------
  beat = "base";
  await room.quiet();
  const began = Date.now();
  const up = await call("railway_up", { target: "sandbox", only: ["api"], volumes: { db: "fork" }, size });
  check(`railway_up target=sandbox volumes={db: fork} size=${size} starts`, !up.isError && /Started in the background/.test(words(up)), words(up).split("\n")[0]);
  const based = await until("the base to be READY", 25, {}, result => /^[^\n]*: (READY|FAILED)\b/m.test(words(result)));
  timings.baseReadySeconds = Math.round((Date.now() - began) / 1000);
  track();
  const base = record();
  if (!check("the base reports READY", /^[^\n]*: READY\b/m.test(words(based.result)) && Boolean(base?.id), `${timings.baseReadySeconds} s; ${/^[^\n]*: (READY|FAILED)[^\n]*/m.exec(words(based.result))?.[0] ?? words(based.result).split("\n")[0]}`)) return;
  // The sizes are the product's own (src/sandbox.ts): small is 2 vCPU / 2 GB, and small and medium differ only in memory.
  const want = (SANDBOX_SIZES as Record<string, { cpu: number; memoryGB: number }>)[size];
  check(`the sandbox was created at the size asked for (${size}: ${want?.cpu} vCPU / ${want?.memoryGB} GB)`, Boolean(want) && base!.requested?.cpu === want!.cpu && base!.requested?.memoryGB === want!.memoryGB, JSON.stringify(base!.requested));
  const dataLine = /DATA: [^\n]*/.exec(words(based.result))?.[0] ?? "";
  const baseTruth = await truth(base!.id);
  check("its DATA line says db is a fork of the environment's volume, CHECKED in the sandbox; and it is (bind from /data/db, a mountpoint, 5,000 users)", /db = fork of the environment's db volume \([^\n]*real rows[^\n]*; checked in the sandbox/.test(dataLine) && /bind:\/data\/db/.test(baseTruth.mount) && baseTruth.mountpoint && baseTruth.users === 5000, `${dataLine.slice(0, 260)} | actual: ${JSON.stringify(baseTruth)}`);
  // The workspace: the status begins with where the agent's code is, the base holds the seeded commit in its own
  // repository, and the status says how each service takes an edit (never as a verdict).
  check("the READY status begins with the one instruction about the agent's home: the workspace is the sandbox, edited with the workspace tools", /^Your workspace is sandbox [^\n]*workspace tools/m.test(words(based.result)), (words(based.result).match(/^Your workspace is[^\n]*/m)?.[0] ?? words(based.result).split("\n")[0] ?? "").slice(0, 200));
  const baseRepo = await workspaceOf(base!.id, "apps/api/src/index.ts");
  check("independently (git in the base): the workspace there is a repository at the commit the copy was seeded from", baseRepo.head === seededHead && baseRepo.has, `branch ${baseRepo.branch} at ${baseRepo.head.slice(0, 8)} (seeded ${seededHead.slice(0, 8)}); uncommitted: ${baseRepo.untracked.join(", ") || "none"}`);
  const modes: Record<string, { mode?: string }> = based.result.structuredContent?.modes ?? {};
  check("the status says how the api takes an edit (dev server, restarts on edit or production image), under a heading that says it is not a check", ["dev server", "restarts on edit", "production image"].includes(String(modes.api?.mode)) && /How each service takes an edit \(this is not a check/.test(words(based.result)), Object.entries(modes).map(([name, row]) => `${name}: ${row.mode}`).join("; ") || "no modes in the result");
  observations.devModes = modes;
  // Shake-out: was each service's running image built from this run's code? (Recorded, not asserted.)
  const provenance = provenanceOf((await exec(base!.id, ENV, IMAGE_PROVENANCE, { timeoutSec: 120 }).catch(() => ({ stdout: "" }))).stdout ?? "", startedAt, (base as { template?: string }).template);
  observations.imageProvenance = provenance;
  console.log(`INFO  base: started from template: ${provenance.template}; images created before this run began: ${provenance.builtBeforeTheRun.join(", ") || "none"}; code differing from the workspace: ${provenance.differentCode.join(" | ") || "none"}\n${[...provenance.containers, ...provenance.code].map(line => `        ${line}`).join("\n")}`);
  const long = await call("railway_run", { service: "db", command: `psql -U postgres -d railway -X -Atc "select repeat('x', 1700) || 'END'"` });
  check("railway_run returns a 1.7 KB line whole, and begins with where it ran (the sandbox, its branch, the live generation)", /x{1700}END/.test(words(long)) && /^In sandbox [^\n]*, branch \S+, generation \d+ \(live\)\./.test(words(long)) && /^exit 0, on generation \d+/m.test(words(long)), words(long).split("\n").slice(0, 2).join(" | "));

  // ---- n forks at once --------------------------------------------------------------------
  beat = "fan-out";
  await room.quiet();
  const forkBegan = Date.now();
  const forked = await call("railway_fork", { count: N, label: "try", size: "small" });
  check(`railway_fork count=${N} size=small is accepted in one call and says what it costs`, !forked.isError && new RegExp(`Forking sandbox \\S+ ${N === 1 ? "once" : `${N} times at once`}`).test(words(forked)) && /Capacity: /.test(words(forked)), words(forked).split("\n").slice(0, 3).join(" | "));
  check("it says each fork is a fork of the workspace, code and data together", /each fork is a fork of the workspace, code and data together/.test(words(forked)), (words(forked).match(/each fork is[^.]*\./)?.[0] ?? "").slice(0, 260));
  observations.forkLead = words(forked).split("\n").slice(0, 4);
  const tree0 = forked.structuredContent?.forkTree?.forks ?? [];
  check(`the fork tree lists all ${N} at once, each forking`, tree0.length === N && tree0.every((fork: any) => fork.state === "forking" || fork.state === "starting"), tree0.map((fork: any) => `${fork.label}=${fork.state}`).join(" "));
  // The race of run 5: a railway_up into a fork while the fork job is still bringing it up.
  let raced: Result | undefined;
  let racedAt = "";
  for (let attempt = 0; attempt < 240 && !raced; attempt += 1) {
    await sleep(500);
    track();
    const made = record()?.forks?.find(fork => fork.label === "try-1");
    if (!made) continue;
    raced = await call("railway_up", { fork: "try-1", only: ["api"] });
    racedAt = `${Math.round((Date.now() - forkBegan) / 1000)} s after the fork call`;
  }
  check("a railway_up sent to a fork while railway_fork is still bringing it up does NOT start a second bring-up: it attaches and says so", Boolean(raced) && /still being brought up by railway_fork.*this call did not start another/.test(words(raced!)) && !existsSync(join(project, ".railway", "local", "mcp", "sandbox-up-try-1.json")), `${racedAt}: ${words(raced ?? { content: [] }).split("\n")[0]}`);
  // A command sent to that fork meanwhile goes to the fork's own daemon. What it must never do is answer from another
  // sandbox: it is either not run (an error result that says why) or run in try-1, and says so in its first line.
  const midRun = await call("railway_run", { fork: "try-1", service: "db", command: "true", timeout_seconds: 60 });
  check("railway_run in that fork meanwhile is either not run (an error result) or run in that fork and no other", midRun.isError === true || /^In sandbox [^\n]*, fork try-1,/.test(words(midRun)), words(midRun).slice(0, 200));
  observations.runWhileForkStarts = words(midRun).split("\n").slice(0, 3);
  const midStatus = await call("railway_status", { fork: "try-1", wait_seconds: 0 });
  check("railway_status for that fork says STARTING, never STOPPED", /^[^\n]*: STARTING\b/m.test(words(midStatus)) && !/^[^\n]*: STOPPED\b/m.test(words(midStatus)), words(midStatus).split("\n")[0]);
  await room.quiet();
  // One fork job at a time for a checkout: the second call waits for the forks the first is still making, then adds its own.
  const again = await call("railway_fork", { count: 1, label: "late" });
  check("a second railway_fork while the first is in flight adds a fork instead of being refused, and says the earlier ones exist too", !again.isError && /Forking sandbox \S+ once/.test(words(again)) && /already being made; these are added|this call waited for \d+ forks? an earlier call was still making/.test(words(again)), words(again).split("\n").filter(line => /Forking sandbox|waited for|already being made/.test(line)).join(" | ").slice(0, 300));
  const settled = await until("every fork to be up", 25, {}, result => !/^FORKS: /m.test(words(result)) && (result.structuredContent?.forks ?? []).length >= N + 1 && (result.structuredContent?.forks ?? []).every((fork: any) => fork.state === "ready" || fork.state === "failed"));
  timings.forksReadySeconds = Math.round((Date.now() - forkBegan) / 1000);
  track();
  const forks = record()?.forks ?? [];
  // Shake-out: the same record of images and code on each fork (recorded, not asserted).
  const forkProvenance: Record<string, ReturnType<typeof provenanceOf>> = {};
  for (const fork of forks) forkProvenance[fork.label] = provenanceOf((await exec(fork.id, ENV, IMAGE_PROVENANCE, { timeoutSec: 120 }).catch(() => ({ stdout: "" }))).stdout ?? "", startedAt, (base as { template?: string }).template);
  observations.imageProvenanceForks = forkProvenance;
  for (const [label, each] of Object.entries(forkProvenance)) console.log(`INFO  fork ${label}: images created before this run began: ${each.builtBeforeTheRun.join(", ") || "none"}; code differing from the workspace: ${each.differentCode.join(" | ") || "none"}; ${each.containers.length} container(s), ${each.code.length} file(s) compared`);
  const listed: Array<{ label: string; state: string }> = settled.result.structuredContent?.forks ?? [];
  check(`all ${N + 1} forks are READY`, listed.length === N + 1 && listed.every(fork => fork.state === "ready"), `${timings.forksReadySeconds} s after the first fork call; ${listed.map(fork => `${fork.label}=${fork.state}`).join(" ")}`);
  const live = await liveBoxes(ENV);
  check(`the API lists the base and its ${N + 1} forks RUNNING, each fork naming the base as its source`, forks.length === N + 1 && forks.every(fork => live.some(box => box.id === fork.id && box.status === "RUNNING" && box.sourceSandboxId === base!.id)), forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", "));
  check(`the forks asked for small were asked of the platform as small (${SANDBOX_SIZES.small.cpu} vCPU / ${SANDBOX_SIZES.small.memoryGB} GB)`, forks.filter(fork => fork.label.startsWith("try")).every(fork => fork.requested?.cpu === SANDBOX_SIZES.small.cpu && fork.requested?.memoryGB === SANDBOX_SIZES.small.memoryGB), forks.map(fork => `${fork.label}:${fork.requested?.cpu ?? "?"}/${fork.requested?.memoryGB ?? "?"}`).join(" "));
  const truths = await Promise.all(forks.map(fork => truth(fork.id)));
  check("independently: every fork's Postgres is on its own fork of the data (bind from /data/db, a mountpoint, 5,000 users), the raced one included", truths.every(entry => /bind:\/data\/db/.test(entry.mount) && entry.mountpoint && entry.users === 5000), forks.map((fork, index) => `${fork.label}:${truths[index]!.users}${/bind:\/data\/db/.test(truths[index]!.mount) ? "" : " NOT-BIND"}`).join(" "));
  const forkRepos = await Promise.all(forks.map(fork => workspaceOf(fork.id, "apps/api/src/index.ts")));
  check("independently (git in each fork): every fork carries the workspace, a repository at the seeded commit", forkRepos.every(repo => repo.head === seededHead && repo.has), forks.map((fork, index) => `${fork.label}: ${forkRepos[index]!.branch} at ${forkRepos[index]!.head.slice(0, 8)}`).join("; "));
  observations.stackerAtPeak = await stackerFacts();

  // ---- a railway_up into a settled fork keeps it on the data -----------------------------
  beat = "re-up";
  await room.quiet();
  const reup = await call("railway_up", { fork: "late", only: ["api"] });
  check("railway_up into a settled fork starts", !reup.isError && /Started in the background/.test(words(reup)), words(reup).split("\n")[0]);
  const reupDone = await until("the fork's start to finish", 20, { fork: "late" }, result => /^[^\n]*: (READY|FAILED)\b/m.test(words(result)));
  const late = forks.find(fork => fork.label === "late")!;
  const lateTruth = await truth(late.id);
  const upLog = readdirSync(join(project, ".railway", "local", "mcp")).filter(name => /^sandbox-up-late-.*\.log$/.test(name)).map(name => readFileSync(join(project, ".railway", "local", "mcp", name), "utf8")).join("\n");
  check("afterwards its Postgres is STILL on the fork with production's rows, and the plan inside did not move db's volume", /^[^\n]*: READY\b/m.test(words(reupDone.result)) && /bind:\/data\/db/.test(lateTruth.mount) && lateTruth.users === 5000 && !/~ db .*volumes/.test(upLog), `${JSON.stringify(lateTruth)}; status data line: ${(/DATA: [^\n]*/.exec(words(reupDone.result))?.[0] ?? "none").slice(0, 120)}`);
  const lateRun = await call("railway_run", { fork: "late", service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from users"` });
  check("railway_run there counts 5,000 users and says in its first line that it ran in fork late", /^5000\s*$/m.test(words(lateRun)) && /^In sandbox [^\n]*, fork late,/.test(words(lateRun)), words(lateRun).replace(/\s+/g, " ").slice(0, 220));

  // ---- a change of code in one fork, through the workspace tools ---------------------------
  beat = "fork code";
  const NOTE = "PARALLEL-MCP.txt";
  const wrote = await call("railway_write", { fork: "late", path: NOTE, content: `written in fork late by ${RUN}\n` });
  check("railway_write fork=late changes that fork's workspace and says where and which generation", !wrote.isError && /^In sandbox [^\n]*, fork late,/.test(words(wrote)) && new RegExp(`Changed 1 file in the sandbox: ${NOTE.replace(".", "\\.")}[^\\n]*That is generation \\d+`).test(words(wrote)), words(wrote).split("\n").slice(0, 2).join(" | ").slice(0, 300));
  const [inLate, inBase, inOther] = await Promise.all([workspaceOf(late.id, NOTE), workspaceOf(base!.id, NOTE), workspaceOf(forks.find(fork => fork.label === "try-1")!.id, NOTE)]);
  check("independently (in the sandboxes): the file is in fork late's workspace, uncommitted, and in neither the base nor another fork", inLate.has && inLate.untracked.includes(NOTE) && !inBase.has && !inOther.has, `late: ${inLate.has ? "there" : "ABSENT"} (${inLate.untracked.join(", ") || "nothing uncommitted"}); base: ${inBase.has ? "THERE" : "absent"}; try-1: ${inOther.has ? "THERE" : "absent"}`);
  check("nothing was written on this machine: the copy the base was seeded from has no such file and no change", !existsSync(join(project, NOTE)) && head(project) === seededHead, `${project.split("/").slice(-2).join("/")} at ${head(project).slice(0, 8)}`);
  const back = await call("railway_read", { fork: "late", path: NOTE });
  check("railway_read fork=late reads it back from the fork", !back.isError && new RegExp(`written in fork late by ${RUN}`).test(words(back)), words(back).split("\n").slice(0, 3).join(" | ").slice(0, 220));
  // The fork tree's line about code is read from each sandbox's own repository (one bounded request each); a line is
  // left out when a daemon did not answer in time, so the status is asked again, a few times at most.
  let codeLines: Array<{ label: string; differs: string[] }> = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const seen = await call("railway_status", { wait_seconds: 0 });
    // A status that draws no frame hands the lean result: the forks are its `forks` rows (the full canvas's `forkTree` when a frame is drawn).
    codeLines = (seen.structuredContent?.forkTree?.forks ?? seen.structuredContent?.forks ?? []).map((fork: any) => ({ label: fork.label, differs: fork.differs ?? [] }));
    if (codeLines.some(fork => fork.label === "late" && fork.differs.some(text => /uncommitted file/.test(text))) && codeLines.some(fork => fork.label !== "late" && fork.differs.includes("same code as base"))) break;
    await sleep(3000);
  }
  check("the fork tree says, from the sandboxes' own repositories, that late has 1 uncommitted file and another fork is the same code as base", codeLines.some(fork => fork.label === "late" && fork.differs.some(text => /1 uncommitted file here/.test(text))) && codeLines.some(fork => fork.label !== "late" && fork.differs.includes("same code as base")), codeLines.map(fork => `${fork.label}: ${fork.differs[0] ?? "(nothing said)"}`).join("; ").slice(0, 360));

  // ---- the sweep --------------------------------------------------------------------------
  beat = "sweep";
  // A sweep is no longer refused for want of forks (it was, until the server learnt to make them: mcp/server.ts, "Too
  // few unused forks: the missing ones are made by this call"). So the sweep is sent with one candidate more than the
  // unused forks, and must say which forks it reused, which it made, and which it would not reuse and why.
  const sweepBegan = Date.now();
  const swept = await call("railway_sweep", { service: "api", candidates: SWEPT, command: "bun run migrations/pending/sweep-measure.ts {candidate}", measure: MEASURE, measure_service: "db" });
  timings.sweepSeconds = Math.round((Date.now() - sweepBegan) / 1000);
  console.log(words(swept).split("\n").map(line => `      ${line}`).join("\n"));
  const rows: Array<{ fork: string; candidate: string; verdict: string; label: string; note: string; exitCode?: number }> = swept.structuredContent?.sweep?.rows ?? [];
  observations.sweep = rows;
  const M = SWEPT.length;
  check(`railway_sweep ran ${M} candidates, one per fork, never in the base`, !swept.isError && rows.length === M && new Set(rows.map(row => row.fork)).size === M && rows.every(row => row.fork !== "base"), rows.map(row => `${row.candidate.slice(6, 8)}@${row.fork}`).join(" "));
  // Before it, the unused forks were the n named try-…; late's code had moved (the write above), so it is not one.
  const forksSaid = words(swept).split("\n").filter(line => /^(Forks: |Not reused: )/.test(line)).join(" | ");
  const reusedSaid = [...(forksSaid.split(" | ")[0] ?? "").matchAll(/(\S+) reused(?=[,.])/g)].map(match => match[1]!);
  const madeSaid = [...forksSaid.matchAll(/(\S+) made by this call/g)].map(match => match[1]!);
  check(`with one candidate more than the unused forks, the sweep says which forks it reused (the ${N} unused ones), makes exactly the 1 that was missing and says so, and names late as not reused, with why`, reusedSaid.length === N && reusedSaid.every(label => /^try-\d+$/.test(label)) && madeSaid.length === 1 && !madeSaid.includes("late") && /\b1 made: one per candidate that had no unused fork/.test(forksSaid) && /Not reused: late \(its code is at generation \d+, the base's at \d+: changed since the fork was made\)/.test(forksSaid) && rows.every(row => reusedSaid.includes(row.fork) || madeSaid.includes(row.fork)), forksSaid.slice(0, 420) || words(swept).slice(0, 200));
  check("every candidate got the verdict the API-level sweep measured (fail on the real rows / green but data changed or not acceptable / pass)", rows.length === M && rows.every(row => row.verdict === EXPECT[row.candidate.slice(6, 8)]), rows.map(row => `${row.candidate.slice(6, 8)}:${row.verdict}(${EXPECT[row.candidate.slice(6, 8)]})`).join(" "));
  const lossy = rows.find(row => row.candidate.includes("-03-"));
  if (lossy) check("the candidate that goes green and deletes accounts is caught by the measurement, with both numbers", lossy.label === "Changed data" && /users 5000 → 4996/.test(lossy.note), lossy.note);
  const failedRow = rows.find(row => row.verdict === "fail");
  if (failedRow) check("a failing candidate's row quotes the database's own error", /duplicat|could not create unique index|contains expressions/i.test(failedRow.note), failedRow.note);
  const treeAfter: Array<{ label: string; id: string; result?: { candidate: string; verdict: string } }> = swept.structuredContent?.forkTree?.forks ?? [];
  check("the fork tree the view draws carries each fork's candidate and verdict", rows.every(row => treeAfter.some(fork => fork.label === row.fork && fork.result?.candidate === row.candidate && fork.result.verdict === row.verdict)), treeAfter.map(fork => `${fork.label}:${fork.result?.verdict ?? "-"}`).join(" "));
  // The forks a sweep made are not in this harness's own list: every fork is taken from the result's fork tree.
  const everyFork = treeAfter.map(fork => ({ label: fork.label, id: fork.id }));
  check("the sweep's fork tree names, with its sandbox, every fork a candidate ran in", rows.every(row => everyFork.some(fork => fork.label === row.fork && Boolean(fork.id))), everyFork.map(fork => `${fork.label} ${String(fork.id).slice(0, 8)}`).join(", "));
  const after = await Promise.all(rows.map(row => truth(everyFork.find(fork => fork.label === row.fork)?.id ?? "")));
  check("independently (psql in each fork): a failed candidate left 5,000 users and no index; the deleting ones 4,996; a pass 5,000 with the index", rows.every((row, index) => (row.verdict === "fail" ? after[index]!.users === 5000 && !after[index]!.index : /-0[34]-/.test(row.candidate) ? after[index]!.users === 4996 : after[index]!.users === 5000 && after[index]!.index)), rows.map((row, index) => `${row.candidate.slice(6, 8)}:${after[index]!.users}${after[index]!.index ? "+idx" : ""}`).join(" "));
  const baseAfter = await truth(base!.id);
  check("independently: the base still holds production's rows, no index", baseAfter.users === 5000 && !baseAfter.index, JSON.stringify(baseAfter));
  const reuse = await call("railway_sweep", { service: "api", candidates: [CANDIDATES[0]!], command: "bun run migrations/pending/sweep-measure.ts {candidate}" });
  check("a fork that ran a candidate is not handed another one", !reuse.isError ? (reuse.structuredContent?.sweep?.rows ?? []).every((row: any) => !rows.some(used => used.fork === row.fork)) : /ready and unused/.test(words(reuse)), words(reuse).split("\n")[0]!.slice(0, 200));

  // ---- keep one ---------------------------------------------------------------------------
  beat = "keep";
  // The last call above may have made a fork of its own: the forks to see gone are the record's, with the tree's.
  const known = [...everyFork, ...(record()?.forks ?? []).map(fork => ({ label: fork.label, id: fork.id }))].filter((fork, index, all) => all.findIndex(other => other.id === fork.id) === index);
  const winner = rows.find(row => row.verdict === "pass") ?? rows[0]!;
  const keptBegan = Date.now();
  const kept = await call("railway_down", { keep: winner.fork });
  timings.keepCallSeconds = Math.round((Date.now() - keptBegan) / 1000);
  check("railway_down keep=<fork> answers in one call without waiting for the platform", !kept.isError && new RegExp(`^Kept ${winner.fork} \\(it ran ${winner.candidate}\\)`, "m").test(words(kept)) && timings.keepCallSeconds < 60, `${timings.keepCallSeconds} s: ${words(kept).slice(0, 220)}`);
  const convergeBegan = Date.now();
  let liveNow = await liveBoxes(ENV);
  while (known.filter(fork => liveNow.some(box => box.id === fork.id)).length > 1 && Date.now() - convergeBegan < 12 * 60_000) {
    await sleep(4000);
    liveNow = await liveBoxes(ENV).catch(() => liveNow);
  }
  timings.othersGoneSeconds = Math.round((Date.now() - convergeBegan) / 1000);
  const left = known.filter(fork => liveNow.some(box => box.id === fork.id));
  check("independently: exactly the kept fork and the base are still live", left.length === 1 && left[0]!.label === winner.fork && liveNow.some(box => box.id === base!.id), `live forks: ${left.map(fork => fork.label).join(", ") || "none"}; the others were gone ${timings.othersGoneSeconds} s after the call`);
  const status = await call("railway_status", { wait_seconds: 0 });
  const finalForks: Array<{ label: string; state: string; kept?: boolean; ran?: string }> = status.structuredContent?.forks ?? [];
  check("status afterwards: the kept fork is marked kept and ready; the deleted ones stay in the comparison as gone, with what they ran", finalForks.some(fork => fork.label === winner.fork && fork.kept === true && fork.state === "ready") && rows.filter(row => row.fork !== winner.fork).every(row => finalForks.some(fork => fork.label === row.fork && fork.state === "gone" && fork.ran === row.candidate)), finalForks.map(fork => `${fork.label}=${fork.state}${fork.kept ? "(kept)" : ""}`).join(" "));
  const keptTruth = await truth(left[0]?.id ?? "");
  check("the kept fork still answers, in the state its candidate left", keptTruth.users === 5000 && keptTruth.index === (winner.verdict === "pass"), JSON.stringify(keptTruth));

  beat = "fixture";
  const source = verifySourceUnchanged();
  check("production's counts and checksums are exactly what they were", source.ok, source.detail);
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH  ${beat}: ${crashed.replace(/\s+/g, " ").slice(0, 600)}`);
} finally {
  beat = "cleanup";
  track();
  // Stop any job the server left running, then destroy by id what this run created.
  const mcp = project ? join(project, ".railway", "local", "mcp") : "";
  if (mcp && existsSync(mcp)) {
    for (const name of readdirSync(mcp).filter(name => /^sandbox-.*\.json$/.test(name))) {
      try {
        process.kill(-JSON.parse(readFileSync(join(mcp, name), "utf8")).pid, "SIGTERM");
      } catch {
        // Finished already.
      }
    }
  }
  if (keep) console.log(`      kept: ${created.join(", ")}; project ${project}`);
  else {
    const outcomes = await Promise.all(created.map(id => destroy(id, ENV).catch(error => ({ id, gone: false, forksLeft: -1, ms: 0, error: String(error) }))));
    check("every sandbox this run created is destroyed, by id", outcomes.every(outcome => outcome.gone), `${created.length}: ${created.map(id => id.slice(0, 8)).join(", ") || "none"}`);
    if (ENV) {
      const source = verifySourceUnchanged();
      check("the fixture's source data is unchanged after cleanup", source.ok, source.detail);
    }
    if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
  room.release();
}
const failed = checks.filter(entry => !entry.ok);
writeFileSync(join(REPORTS, "parallel-mcp.json"), `${JSON.stringify({ suite: "parallel-mcp", commit: repoCommit(REPO), level: "mcp tools, no model", door: "the tools from the person's machine (B)", workspace: "sandbox", run: RUN, startedAt: startedAt.toISOString(), durationMs: Date.now() - startedAt.getTime(), result: failed.length === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed.length, total: checks.length, ...(crashed ? { crashed: crashed.slice(0, 600) } : {}), n: N, baseSize: size, candidates: CANDIDATES, timings, observations, sandboxes: created, checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: entry.detail })) }, null, 2)}\n`);
console.log(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round((Date.now() - startedAt.getTime()) / 1000)}s\nreport: test/reports/parallel-mcp.json`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
