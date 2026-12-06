// Live, functional and untimed (a raildev slot; one small base and one small fork; everything created is destroyed):
// railway_down fork=<the base> is refused before anything is touched. The platform's own list of sandboxes, not the
// checkout's record, is read before and after each call.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/mcp/down-base-live.ts [--evidence <dir>]
//
// Nothing is started while /tmp/raildev-quiet exists (a timed run of someone else's is in flight).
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
const run = redactHome(newRun("mcp-down-base"));
const flag = (name: string): string | undefined => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const EVIDENCE = flag("--evidence") ?? mkdtempSync(join(tmpdir(), "mcp-down-base-"));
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
    for (const candidate of [process.env.MCP_LIVE_SLOT || "/tmp/raildev-slot-3"]) {
      try {
        mkdirSync(candidate);
        slot = candidate;
        writeFileSync(join(candidate, "owner"), `mcp agent (test/mcp/down-base-live.ts): railway_down on the base named as a fork (functional, untimed; one small base and one small fork)\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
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
  const home = prepareCopy("mcpdown-home");
  delete process.env.RAILWAY_MCP_TARGET;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: home.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1" });
  process.env.RAILWAY_MCP_TRACE = join(EVIDENCE, "mcp-trace.jsonl");
  track = (): void => {
    const record = recordOf(home.project);
    created = [...new Set([...created, record?.id, ...(record?.forks ?? []).map(fork => fork.id)].filter((id): id is string => Boolean(id)))];
  };
  run.numbers.commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
  const server = await import("../../mcp/server.ts");
  const quiet = othersQuiet;
  let said = 0;
  const call = async (name: string, tool: string, input: Record<string, unknown>, expect: RegExp): Promise<{ text: string; isError: boolean }> => {
    const began = Date.now();
    let raw = (await server.callTool(tool, input).catch(error => ({ content: [{ type: "text", text: `${tool} threw: ${error instanceof Error ? error.message : String(error)}` }], isError: true }))) as { content: Array<{ text: string }>; isError?: boolean };
    for (let again = 0; tool === "railway_status" && words(raw).includes("RETURNED BECAUSE THE START HAS GONE QUIET") && again < 10; again += 1) raw = (await server.callTool(tool, input)) as typeof raw;
    const text = words(raw);
    track();
    run.timings[name] = Date.now() - began;
    run.check(name, expect.test(text), `${Date.now() - began} ms${raw.isError ? " (isError)" : ""}: ${text.slice(0, 1400)}`);
    said += 1;
    writeFileSync(join(EVIDENCE, `said-${String(said).padStart(2, "0")}-${tool}.txt`), run.redact(`${name}\n${JSON.stringify(input)}\n\n${text}\n`));
    return { text, isError: raw.isError === true };
  };
  /** Which of this run's sandboxes the PLATFORM lists now. Undefined when its list could not be read. */
  const listedNow = async (): Promise<string[] | undefined> => {
    const listed = await liveSandboxes(facts.environmentId).catch(() => undefined);
    return listed ? created.filter(id => listed.some(sandbox => sandbox.id === id)).sort() : undefined;
  };
  const lists: Record<string, string[] | null> = {};
  run.numbers.platformLists = lists;

  await quiet();
  await call("setup: railway_up starts a small sandbox (api on a forked db)", "railway_up", { target: "sandbox", only: ["api"], volumes: { db: "fork" }, size: "small" }, /Started in the background/);
  await call("setup: one railway_status waits to READY", "railway_status", {}, /: READY/);
  await quiet();
  await call("setup: one small fork", "railway_fork", { labels: ["f-1"], size: "small" }, /Forking sandbox/);
  await call("setup: railway_status waits for it", "railway_status", {}, /f-1/);
  const record = recordOf(home.project)!;
  const base = record.id;
  const fork = record.forks?.find(each => each.label === "f-1")?.id ?? "";
  const both = [base, fork].sort();
  const before = await listedNow();
  lists.before = before ?? null;
  run.check("before: the platform lists the base and the fork", JSON.stringify(before) === JSON.stringify(both) && Boolean(fork), `base ${base}, fork f-1 ${fork || "(not on record)"}; listed: ${before?.join(", ") ?? "(the list could not be read)"}`);

  const REFUSED = /Nothing was deleted or stopped\. fork="[^"]+" names the base sandbox, and the base is not a fork: railway_down fork=<label> deletes one fork \(f-1\) and leaves the base\. To delete the base sandbox itself, call railway_down destroy=true with no fork \(that deletes its fork too: f-1\)\./;
  for (const [how, input] of [["fork=\"base\"", { fork: "base" }], ["fork=\"base\" destroy=true", { fork: "base", destroy: true }], ["fork=<the base's id> destroy=true", { fork: base, destroy: true }]] as Array<[string, Record<string, unknown>]>) {
    const answer = await call(`railway_down ${how} is refused, in words that say nothing was deleted and what deletes what`, "railway_down", input, REFUSED);
    run.check(`railway_down ${how}: the result is an error result`, answer.isError, String(answer.isError));
    await sleep(20_000);
    const after = await listedNow();
    lists[`after ${how}`] = after ?? null;
    run.check(`railway_down ${how}: 20 s later the platform still lists the base and the fork, and the checkout's record still has both`, JSON.stringify(after) === JSON.stringify(both) && recordOf(home.project)?.id === base && recordOf(home.project)?.forks?.some(each => each.id === fork) === true, `listed: ${after?.join(", ") ?? "(the list could not be read)"}; record: ${recordOf(home.project)?.id ?? "(none)"} with forks ${(recordOf(home.project)?.forks ?? []).map(each => each.label).join(", ") || "none"}`);
  }
  await call("after the refusals the base still answers: railway_run in the base", "railway_run", { fork: "base", where: "workspace", command: "echo still-here" }, /exit 0[\s\S]*still-here/);

  // What fork= is for: one fork, and the base stays.
  await call("railway_down fork=\"f-1\" deletes that fork and says the base is untouched", "railway_down", { fork: "f-1" }, /fork f-1 deleted[\s\S]*The base sandbox and the other forks are untouched/);
  let afterFork = await listedNow();
  for (let waited = 0; waited < 180_000 && afterFork?.includes(fork); waited += 5000) {
    await sleep(5000);
    afterFork = await listedNow();
  }
  lists["after fork=f-1"] = afterFork ?? null;
  run.check("railway_down fork=\"f-1\": the platform lists the base and no longer the fork", JSON.stringify(afterFork) === JSON.stringify([base]), `listed: ${afterFork?.join(", ") ?? "(the list could not be read)"}`);
  // And what destroys the base: destroy=true with no fork.
  await call("railway_down destroy=true with no fork deletes the base", "railway_down", { destroy: true }, /sandbox [0-9a-f-]{36} deleted/);
  let afterAll = await listedNow();
  for (let waited = 0; waited < 180_000 && afterAll?.length; waited += 5000) {
    await sleep(5000);
    afterAll = await listedNow();
  }
  lists["after destroy=true"] = afterAll ?? null;
  run.check("railway_down destroy=true: the platform lists neither", afterAll !== undefined && afterAll.length === 0, `listed: ${afterAll?.join(", ") ?? "(the list could not be read)"}`);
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
run.finish({ commit: typeof run.numbers.commit === "string" && run.numbers.commit ? run.numbers.commit : undefined, target: "raildev sandbox, in the real app's fixture environment", workspace: "sandbox", door: "the tools from the person's machine (B), with the platform's own list of sandboxes read before and after each call" }, crashed);
