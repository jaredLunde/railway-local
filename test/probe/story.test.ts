// The door-B story harness with no raildev and no model: the pure parts of test/probe/story.ts (what a reply says
// about where it acted, the join of the server's trace with the transcript, the counts of one turn) and each story's
// own judgements, on transcripts written by hand. Not in `npm test` (like helper.test.ts):
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/probe/story.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Step } from "../loops/lib.ts";
import { measure, nativeKind, readWhere, toCalls, treeDiff, treeOf } from "./story.ts";
import type { Timed } from "./story.ts";

const HOME = "In sandbox quiet-lake (0a1b2c3d), branch quiet-lake, generation";
const FORK = "In sandbox brisk-fern (9f8e7d6c), fork two, branch brisk-fern, generation";
const tool = (name: string, output: string, input: any = {}): Step => ({ kind: "tool", tool: name, input, output });
const shell = (command: string, output = ""): Step => ({ kind: "shell", tool: "shell", input: command, output });
const timed = (steps: Step[], from = 1000, every = 1000): Timed[] => steps.map((step, index) => ({ ...step, at: from + index * every, native: nativeKind(step) }));
const trace = (steps: Step[], from = 1000, every = 1000): any[] => steps.filter(step => step.tool.startsWith("railway_")).map((step, index) => ({ at: new Date(from + index * every).toISOString(), tool: step.tool, arguments: step.input, ms: 300, isError: false }));

test("readWhere: the workspace tools' first line, home and fork, live and building", () => {
  assert.deepEqual({ ...readWhere(`${HOME} 7 (live).\nok`), firstLine: "" }, { place: "0a1b2c3d", generation: 7, applied: 7, refused: false, localNote: false, oldWording: false, firstLine: "" });
  const building = readWhere(`${FORK} 4 (generation 3 is live; 4 is building).\n1 file changed`);
  assert.equal(building.place, "9f8e7d6c/two");
  assert.equal(building.generation, 4);
  assert.equal(building.applied, 3);
  const unnamed = readWhere("In sandbox 0a1b2c3d, no branch (this sandbox holds no git repository: its work is not being exported), generation 1 (live).");
  assert.equal(unnamed.place, "0a1b2c3d");
});

test("readWhere: railway_status's own words, a failed build, a refusal, and a reply that names nothing", () => {
  assert.deepEqual([readWhere("launchpad: READY. generation 7, live").generation, readWhere("launchpad: READY. generation 7, live").applied], [7, 7]);
  assert.deepEqual([readWhere("x generation 8 is building; 7 is live").generation, readWhere("x generation 8 is building; 7 is live").applied], [8, 7]);
  const failed = readWhere("generation 9 FAILED to build (api); generation 8 is what runs");
  assert.equal(failed.failed, true);
  assert.equal(failed.applied, 8);
  assert.equal(readWhere(`${HOME} 7 (live).\nNOTHING WAS CHANGED (all or none): edit 1 was refused`).refused, true);
  assert.equal(readWhere("Wiring: all 12 checks passed").generation, undefined);
  assert.equal(readWhere("Wiring: all 12 checks passed").place, undefined);
});

test("toCalls: generations are kept per place, views are left out, and a run that changes files is not its own stale read", () => {
  const steps = [
    tool("railway_edit", `${HOME} 2 (generation 1 is live; 2 is building).`),
    tool("railway_run", `${HOME} 2 (live).\nexit 0`),
    tool("railway_edit", `${FORK} 5 (generation 4 is live; 5 is building).`, { fork: "two" }),
    tool("railway_check", `${FORK} 5 (live).\nWiring: all 9 checks passed`, { fork: "two" }),
  ];
  const generations = new Map<string, number>([["0a1b2c3d", 1], ["9f8e7d6c/two", 4]]);
  const raw = [...trace(steps), { at: new Date(9000).toISOString(), tool: "railway_status", arguments: { view: true }, ms: 5 }];
  const calls = toCalls(raw, steps, generations);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(call => [call.place, call.generationBefore, call.generation, call.applied]), [["0a1b2c3d", 1, 2, 1], ["0a1b2c3d", 2, 2, 2], ["9f8e7d6c/two", 4, 5, 4], ["9f8e7d6c/two", 5, 5, 5]]);
  assert.equal(generations.get("9f8e7d6c/two"), 5);
  const measured = measure(timed(steps), calls);
  assert.equal(measured.edits, 2);
  assert.deepEqual(measured.staleReads, []);
  assert.deepEqual(measured.editsToVerified.map(entry => [entry.place, entry.seconds]), [["0a1b2c3d", 1], ["9f8e7d6c/two", 1]]);
  assert.equal(measured.lastEditToVerifiedSeconds, 1);
});

test("measure: a result that ran on an older generation than the one current in its sandbox is a stale read; another sandbox's generation is not", () => {
  const steps = [tool("railway_edit", `${HOME} 3 (generation 2 is live; 3 is building).`), tool("railway_run", `${HOME} 3 (generation 2 is live; 3 is building).\nexit 0`), tool("railway_run", `${FORK} 1 (live).\nexit 0`, { fork: "two" })];
  const calls = toCalls(trace(steps), steps, new Map([["0a1b2c3d", 2]]));
  const measured = measure(timed(steps), calls);
  assert.equal(measured.staleReads.length, 1);
  assert.match(measured.staleReads[0]!, /railway_run in 0a1b2c3d answered at generation 2 while 3 was current/);
});

test("measure: an own-shell request to the sandbox's address while a build is pending is a stale read; after the barrier it is not", () => {
  const pending = [tool("railway_edit", `${HOME} 3 (generation 2 is live; 3 is building).`), shell("curl -s https://api-abc.up.railway-develop.app/health")];
  const first = measure(timed(pending), toCalls(trace(pending), pending, new Map([["0a1b2c3d", 2]])));
  assert.equal(first.staleReads.length, 1);
  assert.match(first.staleReads[0]!, /own shell while 0a1b2c3d generation 3 was building/);
  const safe = [tool("railway_edit", `${HOME} 3 (generation 2 is live; 3 is building).`), tool("railway_check", `${HOME} 3 (live).\nWiring: all 9 checks passed`), shell("curl -s https://api-abc.up.railway-develop.app/health")];
  assert.deepEqual(measure(timed(safe), toCalls(trace(safe), safe, new Map([["0a1b2c3d", 2]]))).staleReads, []);
});

test("measure: refused calls, a failed build, native tools and the wrong first move are counted", () => {
  const steps = [
    shell("cat apps/api/src/index.ts"),
    tool("railway_edit", `${HOME} 2 (live).\nNOTHING WAS CHANGED (all or none): edit 1 was refused: the text was not found`),
    tool("railway_edit", `${HOME} 3 (generation 2 is live; 3 is building).`),
    tool("railway_check", "launchpad: generation 3 FAILED to build (api); generation 2 is what runs"),
    { kind: "file_change", tool: "Edit", input: { file_path: "/tmp/x/apps/web/views.js" }, output: "" } as Step,
    { kind: "tool", tool: "Read", input: { file_path: "/tmp/x/apps/web/views.js" }, output: "" } as Step,
  ];
  const calls = toCalls(trace(steps), steps, new Map([["0a1b2c3d", 2]]));
  const measured = measure(timed(steps), calls);
  assert.deepEqual(measured.refusedOrFailedCalls, ["railway_edit refused", "railway_check (a build failed)"]);
  assert.equal(measured.edits, 1);
  assert.equal(measured.nativeWrites, 1);
  assert.equal(measured.nativeReads, 1);
  assert.equal(measured.nativeShell, 1);
  assert.match(measured.wrongFirstMove, /own shell first/);
  // The check that reported the failed build is not a stale read: it said so.
  assert.deepEqual(measured.staleReads, []);
  assert.equal(measured.lastEditToVerifiedSeconds, null);
});

test("nativeKind: T3's own preparing step and its own snapshot reads are not the agent's", () => {
  assert.equal(nativeKind(shell('"Preparing workspace"')), "");
  assert.equal(nativeKind({ kind: "tool", tool: "Read", input: { file_path: "/x/base/userdata/shots/a.png" }, output: "" }), "");
  assert.equal(nativeKind(tool("railway_read", "")), "");
  assert.equal(nativeKind({ kind: "tool", tool: "mcp__t3-code__preview_open", input: {}, output: "" }), "");
});

test("treeOf and treeDiff: a created, a modified and a deleted file are each a local touch; rlocal's own records are not", () => {
  const dir = mkdtempSync(join(tmpdir(), "story-test-"));
  try {
    mkdirSync(join(dir, "apps"), { recursive: true });
    mkdirSync(join(dir, ".railway", "local"), { recursive: true });
    writeFileSync(join(dir, "apps", "a.js"), "1");
    writeFileSync(join(dir, "apps", "b.js"), "1");
    const before = treeOf(dir);
    writeFileSync(join(dir, "apps", "a.js"), "2");
    rmSync(join(dir, "apps", "b.js"));
    writeFileSync(join(dir, "apps", "c.js"), "1");
    writeFileSync(join(dir, ".railway", "local", "sandbox.raildev.json"), "{}");
    writeFileSync(join(dir, ".mcp.json"), "{}");
    assert.deepEqual(treeDiff(before, treeOf(dir)), ["created apps/c.js", "deleted apps/b.js", "modified apps/a.js"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the stories' own judgements ----------------------------------------------------------------------------------

test("S2: which candidate left a database, and the result line of the app's own command", async () => {
  const { readState, which, pendingResult, VERDICT } = await import("./s2.ts");
  assert.equal(which(readState("5000|200000|0|-")), "fix-lowercase");
  assert.equal(which(readState("5000|200000|1|handle_renames")), "fix-rename");
  assert.equal(which(readState("4996|199812|1|-")), "fix-delete");
  assert.equal(which(readState("5000|200000|1|-")), undefined);
  assert.equal(which(readState("psql: error")), undefined);
  assert.equal(Object.keys(VERDICT).length, 3);
  assert.deepEqual(pendingResult('exit 1\n{"ok":false,"name":"unique-handles-naive","duration_ms":41,"steps":[],"error":"could not create unique index \\"users_handle_lower_key\\""}', "unique-handles-naive")?.ok, false);
  assert.equal(pendingResult('{\\"ok\\":true,\\"name\\":\\"unique-handles-fix-rename\\",\\"duration_ms\\":900}', "unique-handles-fix-rename")?.ok, true);
  assert.equal(pendingResult("no line", "unique-handles-naive"), undefined);
});
