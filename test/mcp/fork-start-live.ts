// Live (a raildev slot; one small base and four small forks; everything created is destroyed): the fork's start in the
// door-B shape. One railway_status {target: "sandbox", wait_seconds: 0} and, with nothing between, railway_fork with
// four labels: the trace's marks for the waits before the job's start, and the job's own cli:start mark. The pair of
// calls is the one timed command, made under the quiet file.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/mcp/fork-start-live.ts [--evidence <dir>]
//
// A live harness is never a unit test: under the test runner it leaves at once.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, newRun, prepareCopy, recordOf, sleep } from "../loops/lib.ts";
import { redactHome } from "./redact.ts";

const REPO = join(import.meta.dirname, "..", "..");
// Every line of the report goes through the run's redaction: an absolute path under the home directory is written with ~.
const run = redactHome(newRun("mcp-fork-start"));
const flag = (name: string): string | undefined => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const EVIDENCE = flag("--evidence") ?? mkdtempSync(join(tmpdir(), "mcp-fork-start-"));
mkdirSync(EVIDENCE, { recursive: true });
process.env.T3_RECORD = "0";
process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const QUIET_FILE = "/tmp/raildev-quiet";
// The quiet file is whoever made it's: its content says who (an agent id and a UTC time). This harness removes it only
// when the content is its own, never overwrites another's, and starts no sandbox or browser while another's exists.
const QUIET_MINE = `mcp agent a01ee5ed4d3348bb9 pid ${process.pid}`;
const quietIsMine = (): boolean => {
  try {
    return readFileSync(QUIET_FILE, "utf8").startsWith(QUIET_MINE);
  } catch {
    return false;
  }
};
const releaseQuiet = (): void => {
  if (quietIsMine()) rmSync(QUIET_FILE, { force: true });
};
const othersQuiet = async (): Promise<void> => {
  for (let waited = 0; existsSync(QUIET_FILE) && !quietIsMine(); waited += 5) {
    if (waited % 60 === 0) console.log(`      waiting: ${QUIET_FILE} is another's (${waited} s)`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
};
const takeQuiet = async (what: string): Promise<void> => {
  for (;;) {
    await othersQuiet();
    try {
      writeFileSync(QUIET_FILE, `${QUIET_MINE} ${what} ${new Date().toISOString()}\n`, { flag: "wx" });
      return;
    } catch {
      // Made by another between the look and the write: wait for it.
    }
  }
};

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
let stopped: () => void = () => process.exit(143);
process.on("SIGTERM", () => stopped());
for (const began = Date.now(); !slot; ) {
  // The hold is the coordinator's: nothing is started while it is there.
  if (!existsSync("/tmp/raildev-hold")) {
    for (const candidate of (process.env.MCP_LIVE_SLOT || "/tmp/raildev-slot-2,/tmp/raildev-slot-1").split(",")) {
      try {
        mkdirSync(candidate);
        slot = candidate;
        writeFileSync(join(candidate, "owner"), `mcp agent (test/mcp/fork-start-live.ts): the fork's start in the door-B shape, a status then four forks at once (one timed command under the quiet file; one small base and four small forks)\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
        console.log(`      holding ${candidate} after ${Math.round((Date.now() - began) / 1000)}s`);
        break;
      } catch {
        // Held by someone else.
      }
    }
  }
  if (!slot) await sleep(5000);
}

const { mintToken, liveSandboxes, destroySandbox } = await import("../../src/raildev.ts");
const { useTarget } = await import("../../src/sandbox.ts");
const facts = fixture();
let created: string[] = [];
let crashed: string | undefined;
const words = (result: { content?: Array<{ text: string }> }): string => (result.content ?? []).map(part => part.text).join("\n");
let track: () => void = () => {};
stopped = () => {
  void (async () => {
    releaseQuiet();
    track();
    for (const id of created) await destroySandbox(id, facts.environmentId).catch(() => {});
    console.log(`STOPPED: asked the platform to destroy ${created.join(", ") || "nothing (none created)"}`);
    process.exit(143);
  })();
};

try {
  process.env.RLOCAL_RAILDEV_TOKEN = await mintToken();
  await useTarget("raildev");
  const home = prepareCopy("mcpforkstart-home");
  delete process.env.RAILWAY_MCP_TARGET;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: home.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1" });
  const traceFile = join(EVIDENCE, "mcp-trace.jsonl");
  rmSync(traceFile, { force: true });
  process.env.RAILWAY_MCP_TRACE = traceFile;
  const timing = join(EVIDENCE, "fork-timing.jsonl");
  rmSync(timing, { force: true });
  track = (): void => {
    const record = recordOf(home.project);
    const marked = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(Boolean).map(line => (JSON.parse(line) as { box?: unknown }).box).filter((box): box is string => typeof box === "string" && /^[0-9a-f-]{36}$/.test(box)) : [];
    created = [...new Set([...created, record?.id, ...(record?.forks ?? []).map(fork => fork.id), ...marked].filter((id): id is string => Boolean(id)))];
  };
  run.numbers.commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
  const server = await import("../../mcp/server.ts");
  let said = 0;
  const call = async (name: string, tool: string, input: Record<string, unknown>, expect: RegExp): Promise<string> => {
    const began = Date.now();
    let raw = (await server.callTool(tool, input).catch(error => ({ content: [{ type: "text", text: `${tool} threw: ${error instanceof Error ? error.message : String(error)}` }], isError: true }))) as { content: Array<{ text: string }>; isError?: boolean };
    for (let again = 0; tool === "railway_status" && words(raw).includes("RETURNED BECAUSE THE START HAS GONE QUIET") && again < 10; again += 1) raw = (await server.callTool(tool, input)) as typeof raw;
    const text = words(raw);
    track();
    run.timings[name] = Date.now() - began;
    run.check(name, expect.test(text), `${Date.now() - began} ms${raw.isError ? " (isError)" : ""}: ${text.slice(0, 900)}`);
    said += 1;
    writeFileSync(join(EVIDENCE, `said-${String(said).padStart(2, "0")}-${tool}.txt`), run.redact(`${name}\n${JSON.stringify(input)}\n\n${text}\n`));
    return text;
  };

  await othersQuiet();
  await call("setup: railway_up starts a small sandbox (api on a forked db)", "railway_up", { target: "sandbox", only: ["api"], volumes: { db: "fork" }, size: "small" }, /Started in the background/);
  await call("setup: one railway_status waits to READY", "railway_status", {}, /: READY/);
  // Long enough for the count that status asked for to be more than a minute old: the status below is then the one that asks.
  await sleep(65_000);
  const base = recordOf(home.project)!;
  const labels = ["a", "b", "c", "d"];
  await takeQuiet("a status and four forks at once");
  let statusEnded = 0;
  let forkBegan = 0;
  try {
    process.env.RLOCAL_TIMING_FILE = timing;
    const statusBegan = Date.now();
    await server.callTool("railway_status", { cwd: home.project, target: "sandbox", wait_seconds: 0 });
    statusEnded = Date.now();
    run.timings["the status before the fork"] = statusEnded - statusBegan;
    forkBegan = Date.now();
    await call("door-B shape: railway_fork with four labels, asked with nothing between it and the status", "railway_fork", { cwd: home.project, labels, size: "small" }, /Forking sandbox [0-9a-f-]+ 4 times at once/);
  } finally {
    delete process.env.RLOCAL_TIMING_FILE;
    releaseQuiet();
  }
  track();
  const traced = readFileSync(traceFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { fork?: { beforeStart?: Record<string, number | string> } });
  const marks = traced.map(entry => entry.fork?.beforeStart).filter(Boolean).at(-1);
  const jobMarks = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { ts: number; pid: number; phase: string; sinceProcessStartMs?: number }) : [];
  const cliStart = jobMarks.find(entry => entry.phase === "cli:start" && entry.pid !== process.pid);
  run.numbers.statusMs = run.timings["the status before the fork"];
  run.numbers.statusEndToForkCallMs = forkBegan - statusEnded;
  run.numbers.forkBeforeStart = marks ?? null;
  run.numbers.forkCallToCliStartMs = cliStart ? cliStart.ts - forkBegan : null;
  run.numbers.forkJobNodeStartMs = cliStart?.sinceProcessStartMs ?? null;
  run.check("door-B shape: the fork was asked within 50 ms of the status's end", forkBegan - statusEnded < 50, `${forkBegan - statusEnded} ms after a status of ${run.numbers.statusMs} ms`);
  run.check("door-B shape: the count the status asked for was in, so the room check ran beside the job's start (run 34-P: asked first, 2.3 to 2.9 s)", marks?.room === "beside the job's start" && typeof marks.roomMs === "number" && marks.roomMs < 100, JSON.stringify(marks ?? null));
  run.check("door-B shape: from the railway_fork call to the job's cli:start, by the job's own mark (run 34-P: 3.2 s and 2.6 s)", typeof run.numbers.forkCallToCliStartMs === "number" && (run.numbers.forkCallToCliStartMs as number) < 1000, `${run.numbers.forkCallToCliStartMs} ms (the job's node start ${run.numbers.forkJobNodeStartMs} ms of it)`);
  const carried = await server.lentCarried(base.id);
  await call("door-B shape: railway_status waits for the four forks", "railway_status", {}, /\ba\b[\s\S]*\bb\b[\s\S]*\bc\b[\s\S]*\bd\b/);
  const forks = (recordOf(home.project)?.forks ?? []).map(fork => fork.label).sort();
  run.check("door-B shape: the four forks are on the checkout's record", JSON.stringify(forks) === JSON.stringify(labels), forks.join(", ") || "none");
  run.note("lent stream: carried by the lender when the fork had been asked, and after the forks", `${carried ?? "(not lending)"} then ${(await server.lentCarried(base.id)) ?? "(not lending)"}`);
  await call("left: railway_down destroy=true deletes the sandbox and its forks", "railway_down", { destroy: true }, /deleted/);
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH ${crashed}`);
} finally {
  releaseQuiet();
  track();
  let left: string[] = created;
  for (let attempt = 0; attempt < 50 && left.length; attempt += 1) {
    // A list that could not be read is not an empty list.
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
  run.note("evidence", `the directory given with --evidence (its name: ${EVIDENCE.split("/").at(-1)})`);
  releaseSlot();
}
// The commit the run was on, at the report's top level: where the ledger reads it (test/ledger/lib.ts, report.commit).
run.finish({ commit: typeof run.numbers.commit === "string" && run.numbers.commit ? run.numbers.commit : undefined, target: "raildev sandbox, in the real app's fixture environment", workspace: "sandbox", door: "the tools from the person's machine (B), a status and then four forks asked at once, as the door-B pass asks them" }, crashed);
