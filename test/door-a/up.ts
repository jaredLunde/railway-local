// Door A, stage 1: a sandbox on the workspace path, brought up the way a door-B thread would bring it up (the
// product's own railway_up and railway_status, called in process: no model), in a copy of launchpad/ against the
// real app's fixture on raildev. Leaves the sandbox running and the run's state in test/door-a/runs/<label>/state.json.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/up.ts --label gate [--size medium] [--only api,web] [--volumes db,cache] [--stage s5] [--no-slot]
//
// Takes one functional slot for the life of the sandbox (released by down.ts).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, prepareCopy, recordOf } from "../loops/lib.ts";
import { aimAtRaildev, flag, loadState, localT3Version, option, saveState, takeSlot, treeFacts } from "./lib.ts";
import type { DoorState } from "./lib.ts";

process.env.T3_RECORD = "0";
const label = option("--label", "gate");
const size = option("--size", "medium");
const only = option("--only", "api,web").split(",").filter(Boolean);
const volumes = Object.fromEntries(option("--volumes", "db,cache").split(",").filter(Boolean).map(name => [name, "fork"]));
const began = Date.now();
const say = (text: string): void => console.log(`[${((Date.now() - began) / 1000).toFixed(0).padStart(4)}s] ${text}`);

// --again: the same run, the same checkout, a NEW sandbox (the first is gone: a night in a story). --template <name>
// starts it from a save, as a person coming back would ask (railway_up template=<name>): the slice and the data
// are the save's.
const again = flag("--again");
const template = option("--template", "");
const dir = again ? loadState(label).dir : realpathSync(mkdtempSync(join(tmpdir(), `door-a-${label}-`)));
// --fixture ship: the ship copy's project (story S4), and no other: the facts are the ship fixture's own file.
const ship = option("--fixture", "") === "ship";
const facts = ship ? (JSON.parse(readFileSync((await import("../fixtures/raildev-ship.ts")).FACTS, "utf8")) as ReturnType<typeof fixture>) : fixture();
if (ship && facts.projectId !== (await import("../probe/s4.ts")).SHIP_COPY_PROJECT) throw new Error(`the ship fixture names project ${facts.projectId}, which is not the ship copy; refusing to run`);
const state: DoorState = again ? loadState(label) : { label, dir, startedAt: new Date().toISOString(), ...treeFacts(), projectId: facts.projectId, environmentId: facts.environmentId, slug: "launchpad", created: [], ...(ship ? { fixture: "ship" as const } : {}), doors: {}, host: { version: localT3Version(), remotePort: 3773 }, held: {} };
mkdirSync(dir, { recursive: true });
if (!flag("--no-slot") && !again) {
  state.held!.slot = await takeSlot(`run ${label}: one ${size} sandbox for door A's gating runs (T3's server and an agent inside it), at most one small fork`);
  say(`holding ${state.held!.slot}`);
}
saveState(state);

await aimAtRaildev();
const copy = again ? state.copy! : prepareCopy(`door-a-${label}`);
// A story whose starting code is not launchpad's as committed stages it in the copy first (door B's story does the
// same in its own copy): the sandbox's repository then starts at that commit.
const stage = option("--stage", "");
if (stage) {
  const { STAGES } = await import("./stages.ts");
  if (!STAGES[stage]) throw new Error(`no stage "${stage}"`);
  say(`staged in the copy: ${STAGES[stage](copy)}`);
}
state.copy = copy;
saveState(state);
Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: copy.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: option("--idle", "90"), RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1", RAILWAY_MCP_TRACE: copy.trace });
const server = await import("../../mcp/server.ts");
const words = (result: any): string => (result.content ?? []).map((part: any) => part.text).join("\n");
const track = (): void => {
  const record = recordOf(copy.project);
  if (record?.id && !state.created.includes(record.id)) {
    state.created.push(record.id);
    saveState(state);
  }
};
const tracker = setInterval(track, 3000);

let ok = false;
try {
  const up = words(await server.callTool("railway_up", template ? { target: "sandbox", template, size } : { target: "sandbox", only, volumes, size }));
  say(`railway_up${template ? ` template=${template}` : ""}: ${up.split("\n").slice(0, template ? 4 : 1).join(" | ").slice(0, template ? 900 : 200)}`);
  track();
  for (let attempt = 0; attempt < 8 && !ok; attempt += 1) {
    const status = words(await server.callTool("railway_status", {}));
    track();
    say(`railway_status: ${status.split("\n").slice(0, 2).join(" | ").slice(0, 400)}`);
    ok = /: READY/.test(status);
    if (/FAILED|could not|error/i.test(status.split("\n").slice(0, 3).join(" ")) && !ok) say(status.slice(0, 1500));
  }
  const record = recordOf(copy.project);
  if (record?.id) {
    state.sandbox = { id: record.id, name: record.name ?? "", size };
    saveState(state);
  }
  say(ok ? `READY: sandbox ${record?.name} (${record?.id}); domains ${JSON.stringify(record?.domains ?? {})}` : "NOT READY");
} catch (error) {
  say(`CRASH ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
} finally {
  clearInterval(tracker);
  track();
}
console.log(JSON.stringify({ ok, label, seconds: Math.round((Date.now() - began) / 1000), sandbox: state.sandbox, created: state.created, state: join("test/door-a/runs", label, "state.json") }));
// The in-process server holds a stream to the sandbox; this stage is done.
process.exit(ok ? 0 : 1);
