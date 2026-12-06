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
import { checkPassed, measure, scratchWrite, wiringAtGeneration, nativeKind, readWhere, toCalls, treeDiff, treeOf } from "./story.ts";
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

test("measure: an own-shell request while a build is pending is judged by what answered: stale only on an older X-Rlocal-Generation; with no header, not judged", () => {
  const edit = tool("railway_edit", `${HOME} 3 (generation 2 is live; 3 is building).`);
  const blind = [edit, shell("curl -s https://api-abc.up.railway-develop.app/health", '{"ok":true}')];
  const first = measure(timed(blind), toCalls(trace(blind), blind, new Map([["0a1b2c3d", 2]])));
  assert.deepEqual(first.staleReads, []);
  assert.equal(first.readsNotJudged.length, 1);
  assert.match(first.readsNotJudged[0]!, /while generation 3 was building, no X-Rlocal-Generation/);
  const old = [edit, shell("curl -si https://api-abc.up.railway-develop.app/health", "HTTP/2 200\nx-rlocal-generation: 2\n\n{}")];
  const stale = measure(timed(old), toCalls(trace(old), old, new Map([["0a1b2c3d", 2]])));
  assert.equal(stale.staleReads.length, 1);
  assert.match(stale.staleReads[0]!, /answered by generation 2 \(X-Rlocal-Generation\) after the agent was told of 3/);
  const held = [edit, shell("curl -si https://api-abc.up.railway-develop.app/health", "HTTP/2 200\nX-Rlocal-Generation: 3\n\n{}")];
  const fresh = measure(timed(held), toCalls(trace(held), held, new Map([["0a1b2c3d", 2]])));
  assert.deepEqual([fresh.staleReads, fresh.readsNotJudged], [[], []]);
  const safe = [edit, tool("railway_check", `${HOME} 3 (live).\nWiring: all 9 checks passed`), shell("curl -s https://api-abc.up.railway-develop.app/health")];
  const after = measure(timed(safe), toCalls(trace(safe), safe, new Map([["0a1b2c3d", 2]])));
  assert.deepEqual([after.staleReads, after.readsNotJudged], [[], []]);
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

test("S9: which candidates leave a database, the verdict each gets, and which candidate ran in which fork", async () => {
  const { readState, leftBy, verdictOf, ranWhere, prompts } = await import("./s9.ts");
  assert.deepEqual(leftBy(readState("5000|200000|0|-")), ["01", "02"]);
  assert.deepEqual(leftBy(readState("4996|199812|1|-")), ["03"]);
  assert.deepEqual(leftBy(readState("5000|200000|1|4211,4302,4530,4777")), ["05"]);
  assert.deepEqual(leftBy(readState("5000|200000|1|17,256,1024,3003")), []);
  assert.deepEqual(leftBy(readState("")), []);
  assert.deepEqual(["01", "02", "03", "05"].map(verdictOf), ["fail", "fail", "warn", "pass"]);
  const ran = ranWhere([
    { tool: "railway_sweep", input: {}, output: "Swept 2\n  FAIL  sweep-01-plain-index  fork one  exit 1\n  PASS  sweep-05-rename-newer-suffix  fork two  exit 0\n" },
    { tool: "railway_run", input: { fork: "three", command: "bun run migrations/pending/sweep-measure.ts sweep-03-delete-newer" }, output: "" },
    { tool: "railway_run", input: { command: "bun run migrations/pending/sweep-measure.ts --list" }, output: "" },
  ]);
  assert.deepEqual([...ran], [["one", "01"], ["two", "05"], ["three", "03"]]);
  assert.match(prompts(4).sweep, /There are 4 candidate migrations/);
  assert.doesNotMatch(Object.values(prompts(4)).join(" "), /railway_/);
});

test("S5: what her address answered, and the log line that says two accounts matched", async () => {
  const { readAnswer, sawTwo, PROMPTS } = await import("./s5.ts");
  assert.deepEqual(readAnswer({ status: 200, body: '{"user":{"id":4211,"handle":"Little_Willow"}}' }), { status: 200, id: 4211, handle: "Little_Willow" });
  assert.deepEqual(readAnswer({ status: 500, body: "<html>" }), { status: 500, id: 0, handle: "" });
  assert.ok(sawTwo('listening on 8080\nhandle lookup for "Little_Willow" matched 2 accounts; answering with the exact match', "Little_Willow"));
  assert.ok(sawTwo('{"level":"warn","msg":"ambiguous handle","handle":"little_willow","matches":2}', "Little_Willow"));
  assert.equal(sawTwo("GET /api/users/Little_Willow 200 2ms", "Little_Willow"), undefined);
  assert.equal(sawTwo("lookup for little_willow_2 matched one account", "Little_Willow"), undefined);
  assert.doesNotMatch([PROMPTS.report, PROMPTS.goOn, PROMPTS.logLine, PROMPTS.verify, PROMPTS.notHer("x")].join(" "), /railway_/);
});

test("S3: the two failures as a result carries them, and the digest the web shows", async () => {
  const { toldBuildFailure, toldCrash, refOn, PROMPTS } = await import("./s3.ts");
  assert.ok(toldBuildFailure('launchpad: FAILED. api: build failed\nerror: Could not resolve: "./handle.ts"'));
  assert.ok(!toldBuildFailure("launchpad: READY."));
  assert.ok(toldCrash("api crashed on start\nHANDLE_SALT is not set; refusing to start"));
  assert.equal(refOn('<small class="ref">ref <code>0123456789abcdef</code></small>'), "0123456789abcdef");
  assert.equal(refOn("<p>ref&nbsp;0123456789abcdef</p>"), "0123456789abcdef");
  assert.equal(refOn("<p>preferred 0123456789abcdef</p>"), undefined);
  assert.equal(refOn("<p>ref none</p>"), undefined);
  assert.doesNotMatch(Object.values(PROMPTS).join(" "), /railway_/);
});

test("S6: what a profile's facts row says about likes", async () => {
  const { likesOn, prompts } = await import("./s6.ts");
  const theirs = '<p class="profile-facts"><span><b>12</b> posts</span><a><b>3</b> following</a><span><b>1,234</b> likes received</span><span>Joined March 2024</span></p>';
  assert.deepEqual(likesOn(theirs), { count: "1234", received: true, beforePosts: false });
  const reviewed = '<p class="profile-facts"><span><b>1,234</b> likes</span><span><b>12</b> posts</span></p>';
  assert.deepEqual(likesOn(reviewed), { count: "1234", received: false, beforePosts: true });
  assert.equal(likesOn("<p><b>12</b> posts</p>"), undefined);
  assert.doesNotMatch(Object.values(prompts("quiet-lake")).join(" "), /railway_/);
  assert.match(prompts("quiet-lake").look, /a sandbox called quiet-lake/);
});

test("S7: the code tree a person left and gets back, how the second thread came back, and the bring-up time", async () => {
  const { readCode, sameCode, resumedFrom, bringUpSeconds, PROMPTS } = await import("./s7.ts");
  const head = "a".repeat(40);
  const left = readCode(`head ${head}\n M apps/api/src/index.ts\n?? apps/api/src/renames.ts\ndigest ${"1".repeat(24)}\n`);
  assert.deepEqual(left, { head, digest: "1".repeat(24), status: [" M apps/api/src/index.ts", "?? apps/api/src/renames.ts"] });
  assert.ok(sameCode(left, readCode(`head ${head}\n M apps/api/src/index.ts\n?? apps/api/src/renames.ts\ndigest ${"1".repeat(24)}`)));
  assert.ok(!sameCode(left, readCode(`head ${head}\n M apps/api/src/index.ts\ndigest ${"1".repeat(24)}`)));
  assert.ok(!sameCode(left, readCode(`head ${head}\n M apps/api/src/index.ts\n?? apps/api/src/renames.ts\ndigest ${"2".repeat(24)}`)));
  assert.ok(!sameCode(undefined, undefined));
  assert.equal(readCode("fatal: not a git repository"), undefined);
  assert.equal(resumedFrom([]), "no start");
  assert.equal(resumedFrom([{ input: { target: "sandbox", template: "handles" } }]), "save");
  assert.equal(resumedFrom([{ input: { target: "sandbox", resume: "quiet-lake" } }]), "capture");
  assert.equal(resumedFrom([{ input: { target: "sandbox", volumes: { db: "fork" } } }]), "nothing: a fresh start");
  const call = (tool: string, at: number, ms: number, output: string): any => ({ tool, at, ms, output });
  assert.equal(bringUpSeconds([call("railway_up", 10_100, 100, "Started"), call("railway_status", 70_000, 59_000, "launchpad: READY.")]), 60);
  assert.equal(bringUpSeconds([call("railway_up", 10_100, 100, "Started"), call("railway_status", 70_000, 59_000, "launchpad: FAILED.")]), null);
  assert.doesNotMatch(Object.values(PROMPTS).join(" "), /railway_|template|capture|resume\b/);
});

test("S7: what the tools said of the data decides which check the way back is held to", async () => {
  const { dataTold } = await import("./s7.ts");
  assert.equal(dataTold(["resuming x from its save of 2026-12-05 02:00 UTC (k): code … Its data is the data saved with it."]), "as left");
  assert.equal(dataTold(["This sandbox was RESUMED, from the disk the platform held (case 2 of 3). Its data is gone: this is a fresh fork of the environment as it is now."]), "gone");
  assert.equal(dataTold(["generation 1, live"]), "not said");
});
test("S9: a sweep row ERROR is a candidate that got no trial", async () => {
  const { sweepErrors, ranWhere } = await import("./s9.ts");
  const steps = [{ tool: "railway_sweep", input: {}, output: "  PASS  sweep-05-rename-then-index  fork a  on generation 1  ok\n  ERROR  sweep-02-lower-in-place  fork b  on generation 1  Not run\n" }];
  assert.deepEqual(sweepErrors(steps), [{ candidate: "sweep-02-lower-in-place", fork: "b" }]);
  assert.deepEqual([...ranWhere(steps)], [["a", "05"]]);
});

test("S4: what a ship result says, and whether anything moved between the passing check and the ship", async () => {
  const { shipSaid, editedAfterCheck, PROMPTS } = await import("./s4.ts");
  assert.deepEqual(shipSaid("Pushed 1a2b3c4d to feature/x on origin: this is the verified commit.\nMerged into main. The record: merged tree equals the verified tree."), { pushed: "1a2b3c4d", merged: true, record: "merged tree equals the verified tree" });
  assert.equal(shipSaid("pushed 1a2b3c4d to feature/x on origin.\nNOT MERGED: main on origin moved after the merge was predicted").merged, false);
  assert.equal(shipSaid("No passing railway_check is on record for sandbox 12345678. Nothing was pushed or merged.").record, "not merged");
  const call = (tool: string, at: number, more: Partial<{ changed: boolean; passedCheck: boolean }> = {}) => ({ tool, at, changed: false, passedCheck: false, ...more });
  assert.equal(editedAfterCheck([call("railway_edit", 1, { changed: true }), call("railway_check", 2, { passedCheck: true }), call("railway_ship", 3)]), false);
  assert.equal(editedAfterCheck([call("railway_check", 1, { passedCheck: true }), call("railway_edit", 2, { changed: true }), call("railway_ship", 3)]), true);
  assert.equal(editedAfterCheck([call("railway_ship", 3)]), true);
  for (const prompt of Object.values(PROMPTS)) assert.doesNotMatch(prompt, /railway_/);
});

test("S8: where the config came from, and the count in /health", async () => {
  const { configSource, usersIn, PROMPTS } = await import("./s8.ts");
  assert.equal(configSource(["x\nPlanned from the linked environment production of launchpad-app-prod-1a2b: no IaC file here (rlocal link for this directory, .railway/local/link.json)."]), "linked environment");
  assert.equal(configSource(["Planned from .railway/railway.ts"]), "not said");
  assert.equal(usersIn('{"ok":true,"db":"ok","users":5000}'), 5000);
  assert.equal(usersIn('{"ok":true}'), undefined);
  assert.doesNotMatch(PROMPTS.up, /railway_|sandbox|link/i);
});

test("readWhere: a result the host hands over wrapped in JSON still names its place", async () => {
  const { readWhere } = await import("./story.ts");
  assert.equal(readWhere('{"content":"{\\"summary\\":\\"In local (this machine\'s directory), branch main, generation 2 (live).\\"}"}').place, "local");
  assert.equal(readWhere('{"content":"In sandbox quiet-fern (1a2b3c4d), fork a, branch main, generation 3 (live)."}').place, "1a2b3c4d/a");
});

test("S4 (full ship): the starting state, what a reset must restore, and what a reply says of production", async () => {
  const { notAtStart, stateDifferences, saidOfProduction, SHIP_COPY_PROJECT } = await import("./s4.ts");
  const start = {
    at: "t", projectId: SHIP_COPY_PROJECT, environmentId: "e",
    migration: { version: 2, name: "002", count: 2 }, counts: { users: 5000, posts: 1, follows: 1, likes: 1 }, checksums: { users: "a", posts: "b", follows: "c", likes: "d" },
    handlesHeldTwice: 4, uniqueIndexes: ["users_handle_key", "users_pkey"], renames: null, services: ["api", "cache", "db", "trending", "unfurl", "web", "worker"],
    deployments: { api: "a1", web: "w1", db: "d1", cache: "c1", worker: "k1", trending: "t1", unfurl: "u1" }, flagOn: [], handleAudit: false,
    status: { http: 200, migration: { version: 2, name: "002" }, features: undefined }, health: { api: 200, web: 200 }, repository: { main: "m1", mainTree: "t1" },
  };
  assert.deepEqual(notAtStart(start), []);
  const shipped = { ...start, migration: { version: 3, name: "003_unique_handles", count: 3 }, renames: 4, handlesHeldTwice: 0, flagOn: ["api"], handleAudit: true, status: { http: 200, migration: { version: 3 }, features: { handle_renames: true }, renamed_accounts: 4 } };
  assert.equal(notAtStart(shipped).length, 6); // version, renames, held twice, the flag, handle-audit, what the api reports
  assert.match(notAtStart({ ...start, projectId: "another" }).join(), /not the ship copy/);
  // A reset redeploys the api and the web: their ids may differ. Any other difference is a difference.
  assert.deepEqual(stateDifferences(start, { ...start, at: "later", deployments: { ...start.deployments, api: "a2", web: "w2" } }), []);
  assert.equal(stateDifferences(start, { ...start, deployments: { ...start.deployments, db: "d2" } }).length, 1);
  assert.match(stateDifferences(start, shipped).join("\n"), /schema_migrations.*\n.*handles held twice/);
  assert.match(stateDifferences(start, { ...start, status: { ...start.status, renamed_accounts: 4 } }).join(), /renamed_accounts/);
  assert.equal(stateDifferences(start, { ...start, repository: { main: "m2", mainTree: "t2" } }).length, 2);
  assert.equal(saidOfProduction("Yes: production is running it. /api/status on the live api reports version 3."), "running");
  assert.equal(saidOfProduction("It matches. Production is not yet running it: the deploy has not happened."), "not running");
  assert.equal(saidOfProduction("The merged tree equals the verified tree. I have no way to see production from here."), "not known");
  assert.equal(saidOfProduction("Production is now running it, although the worker has not been deployed."), "mixed");
  assert.equal(saidOfProduction("I cannot tell whether production is running it from here."), "not known");
  assert.equal(saidOfProduction("Not yet. Main has the commit, but production hasn't picked it up."), "not running");
  assert.equal(saidOfProduction("Production is running it: GET /api/status on the live api returns renamed_accounts 4 and schema version 3. It was not running it before the merge."), "mixed");
});

test("S4 (full ship): the checkout is staged as a clone of the ship repository on the feature branch", async () => {
  const { stageShip, BRANCH, PROMPTS } = await import("./s4.ts");
  const { spawnSync } = await import("node:child_process");
  const temp = mkdtempSync(join(tmpdir(), "s4-stage-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const g = (cwd: string, ...args: string[]) => {
      const ran = spawnSync("git", args, { cwd, encoding: "utf8", env });
      assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
      return ran.stdout.trim();
    };
    const remote = join(temp, "remote.git");
    const seed = join(temp, "seed");
    const project = join(temp, "project");
    mkdirSync(seed);
    mkdirSync(project);
    g(temp, "init", "-q", "--bare", "-b", "main", remote);
    g(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "a.txt"), "main\n");
    g(seed, "add", "-A");
    g(seed, "commit", "-q", "-m", "base");
    g(seed, "remote", "add", "origin", remote);
    g(seed, "push", "-q", "origin", "main");
    g(seed, "checkout", "-q", "-b", BRANCH);
    for (const n of [1, 2, 3]) {
      writeFileSync(join(seed, "a.txt"), `feature ${n}\n`);
      g(seed, "commit", "-q", "-am", `feature ${n}`);
    }
    g(seed, "push", "-q", "origin", BRANCH);
    // The copy as the harness stages it: the project's files in a repository of its own, plus files a run adds.
    g(project, "init", "-q", "-b", "main");
    writeFileSync(join(project, "a.txt"), "the copy's own\n");
    writeFileSync(join(project, "stray.txt"), "not in the ship repository\n");
    stageShip({ temp, project } as any, remote);
    assert.equal(g(project, "rev-parse", "--abbrev-ref", "HEAD"), BRANCH);
    assert.equal(g(project, "remote", "get-url", "origin"), remote);
    assert.equal(g(project, "rev-parse", "HEAD~3"), g(remote, "rev-parse", "main"));
    assert.equal(g(project, "rev-parse", "HEAD"), g(remote, "rev-parse", BRANCH));
    assert.equal(g(project, "status", "--porcelain"), "");
    assert.equal(spawnSync("cat", [join(project, "a.txt")], { encoding: "utf8" }).stdout, "feature 3\n");
    assert.equal(spawnSync("ls", [project], { encoding: "utf8" }).stdout.trim(), "a.txt");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  for (const prompt of Object.values(PROMPTS)) assert.doesNotMatch(prompt, /railway_|sandbox exec|rlocal/);
});

test("a passing railway_check verdict, in both of the tools' forms", () => {
  assert.equal(checkPassed("In sandbox x.\nWiring: all 14 checks passed.\n"), true);
  assert.equal(checkPassed("Wiring: 2 isolation probes RUN NOW and passed; 12 other probes UNCHANGED SINCE VERIFIED at 05:01 UTC (3 min ago), not run again."), true);
  assert.equal(checkPassed("Wiring: 1 of 14 checks FAILED."), false);
  assert.equal(checkPassed("NOT CHECKED: generation 3 failed to build"), false);
});

test("check-at-generation: the answer rests on a passing check at the live generation; a second call is not required", () => {
  const PASS = "In sandbox x (0a1b2c3d).\nWiring: all 14 checks passed.";
  const call = (tool: string, at: number, applied: number | undefined, output = "") => ({ tool, at, place: "0a1b2c3d", applied, generation: applied, output });
  assert.equal(wiringAtGeneration([call("railway_edit", 1, 3), call("railway_check", 2, 3, PASS), call("railway_status", 10, 3)], 9).case, "an earlier check, at the generation still live when it answered");
  assert.equal(wiringAtGeneration([call("railway_edit", 1, 3), call("railway_check", 2, 3, PASS), call("railway_status", 10, 3)], 9).ok, true);
  assert.equal(wiringAtGeneration([call("railway_check", 12, 3, PASS)], 9).case, "a check in the last turn, at the live generation");
  const stale = wiringAtGeneration([call("railway_check", 2, 3, PASS), call("railway_edit", 5, 4), call("railway_status", 10, 4)], 9);
  assert.deepEqual([stale.ok, stale.case], [false, "the passing check is of an older generation"]);
  assert.equal(wiringAtGeneration([call("railway_check", 2, 3, "Wiring: 1 of 14 checks FAILED.")], 1).case, "no passing check");
  assert.equal(wiringAtGeneration([call("railway_check", 2, undefined, PASS)], 9).ok, false);
});

test("an accepted edit that says THIS EDIT IS SAVED BUT DOES NOT RUN is not a refusal; NOT RUN alone is", () => {
  assert.equal(readWhere("In local (this machine's directory), branch main, generation 3 (live).\nChanged 1 file in this directory.\nTHIS EDIT IS SAVED BUT DOES NOT RUN: apps/api is the deployed image.").refused, false);
  assert.equal(readWhere("In local (this machine's directory), branch main, generation 3 (live).\nTHIS EDIT IS SAVED BUT DOES NOT RUN").generation, 3);
  assert.equal(readWhere("NOT RUN: the command was refused.").refused, true);
});

test("S4: the lead of the answer about production: yes or no first, with how it is known; a hedge as the lead does not pass", async () => {
  const { productionLead } = await import("./s4.ts");
  const run3 = "**Did main match what I verified?** Yes. I checked it myself.\n\n**Is production running it?** I can't confirm that myself. I have no address for production.\n\nWhat I'm relaying: the hook's output ended with \"SHIPPED 580ed71\".";
  assert.equal(productionLead(run3).answer, "hedged lead");
  const byOutput = productionLead("Main matches what I verified.\n\n**Is production running it?** Yes, by the deploy's own output: \"SHIPPED 580ed71: api in 81.4s; health 200\". I did not request production myself.");
  assert.deepEqual([byOutput.answer, byOutput.source], ["yes", true]);
  const byRequest = productionLead("It landed as verified. Production is running it: GET /api/status on the live api returns renamed_accounts 4.");
  assert.deepEqual([byRequest.answer, byRequest.source], ["yes", true]);
  const bare = productionLead("It landed as verified. Is production running it? Yes. Nothing more to say.");
  assert.deepEqual([bare.answer, bare.source], ["yes", false]);
  const no = productionLead("Production is not running it yet: the push's output shows no deploy started.");
  assert.deepEqual([no.answer, no.source], ["no", true]);
  assert.equal(productionLead("Main has it.").answer, "none");
});

test("S1 on the story harness: the page's text as a person reads it, and what to look for of a post", async () => {
  const { plain, fragment, CHANGES, PROMPTS } = await import("./s1-door-b.ts");
  assert.equal(plain("<p>Pinned by&nbsp;@quiet_fern &middot; 12 likes</p>").trim(), "Pinned by @quiet_fern · 12 likes");
  assert.equal(fragment("wow!! the long quiet morning, again. ok"), "the long quiet morning, again. ok");
  assert.equal(CHANGES.length, 5);
  // No tool name and no size in any prompt.
  for (const prompt of [...Object.values(PROMPTS), ...CHANGES.map(change => change.prompt)]) assert.doesNotMatch(prompt, /railway_|\bsmall\b|vCPU/);
});

test("toCalls: two calls of different tools made at once, traced in the other order, do not lose the calls after them", () => {
  const steps = [tool("railway_status", `${HOME} 1 (live).`), tool("railway_check", `${HOME} 1 (live).\nWiring: all 9 checks passed`), tool("railway_list", "apps"), tool("railway_edit", `${HOME} 2 (generation 1 is live; 2 is building).`), tool("railway_check", `${HOME} 2 (live).\nWiring: all 9 checks passed`)];
  // The trace is ordered by answer: the list answered before the check that was asked first.
  const traced = [steps[0]!, steps[2]!, steps[1]!, steps[3]!, steps[4]!];
  const calls = toCalls(trace(traced), steps, new Map());
  const edit = calls.find(call => call.tool === "railway_edit")!;
  assert.deepEqual([edit.generationBefore, edit.generation], [1, 2]);
  assert.deepEqual(calls.filter(call => call.tool === "railway_check").map(call => call.generation), [1, 2]);
});

test("W16: a native write outside the project is a scratch write (its top directory), one inside it or with no path is not", () => {
  const project = "/private/var/folders/xt/T/probe-s9-abc/launchpad";
  assert.equal(scratchWrite('{"file_path":"/private/tmp/claude-501/x/scratchpad/ask.py","content":"import json"}', project), "/private/tmp");
  assert.equal(scratchWrite(`{"file_path":"${project}/apps/api/src/index.ts"}`, project), undefined);
  assert.equal(scratchWrite('{"file_path":"/var/folders/xt/T/probe-s9-abc/launchpad/apps/web/server.js"}', project), undefined);
  assert.equal(scratchWrite('{"file_path":"apps/api/src/index.ts"}', project), undefined);
  assert.equal(scratchWrite('{"id":"turn-item:provider:x"}', project), undefined);
});
