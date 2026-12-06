import assert from "node:assert/strict";
import { test } from "node:test";
import { NoSuchSandbox, describeRows, doingWords, goneWords, lineage, lineageWords, pick } from "../../mcp/sandboxes.ts";
import type { Listed, Row } from "../../mcp/sandboxes.ts";

// Any sandbox of the environment by name or id: the pure half (which sandbox a name means, lineage, the words).

const BASE: Listed = { id: "1f2e3d4c-0000-4000-8000-000000000001", name: "launchpad-da73", status: "RUNNING" };
const F1: Listed = { id: "1f2e9999-0000-4000-8000-000000000002", name: "launchpad-da73-try-1", sourceSandboxId: BASE.id, status: "RUNNING" };
const F2: Listed = { id: "7a000000-0000-4000-8000-000000000003", name: null, sourceSandboxId: F1.id, status: "RUNNING" };
const OTHER: Listed = { id: "9b000000-0000-4000-8000-000000000004", name: "teammate-box", status: "RUNNING" };
const ORPHAN: Listed = { id: "c0000000-0000-4000-8000-000000000005", name: "kept-one", sourceSandboxId: "dead0000-0000-4000-8000-00000000dead", status: "RUNNING" };
const LIVE = [BASE, F1, F2, OTHER, ORPHAN];

test("any sandbox by name or id: a name, a whole id or an unambiguous start of an id picks one live sandbox of the environment, whoever started it", () => {
  assert.equal(pick("teammate-box", LIVE), OTHER);
  assert.equal(pick(F2.id, LIVE), F2);
  assert.equal(pick("7a00", LIVE), F2);
  assert.equal(pick(" launchpad-da73 ", LIVE), BASE);
  // A name wins over an id that happens to start the same way, and an exact name is never treated as a prefix.
  assert.equal(pick("launchpad-da73-try-1", LIVE), F1);
});

test("any sandbox by name or id: a start that fits several ids is refused with the candidates, and an unknown name lists what is running", () => {
  assert.throws(() => pick("1f2e", LIVE), (error: Error) => error instanceof NoSuchSandbox && /start of 2 sandbox ids/.test(error.message) && error.message.includes("launchpad-da73 (1f2e3d4c)") && error.message.includes("launchpad-da73-try-1 (1f2e9999)"));
  assert.throws(() => pick("nope", LIVE), (error: Error) => error instanceof NoSuchSandbox && /No running sandbox is named "nope"/.test(error.message) && error.message.includes("teammate-box (9b000000)"));
  assert.throws(() => pick("nope", []), /No sandbox is running in this environment/);
  assert.throws(() => pick("  ", LIVE), /needs a name or an id/);
  // Too short to be an id prefix, and not a name: not guessed.
  assert.throws(() => pick("1f2", LIVE), NoSuchSandbox);
});

test("lineage is sourceSandboxId followed among the live sandboxes: a fork of a fork names the whole line, and a source that is gone is said to be gone", () => {
  assert.deepEqual(lineage(LIVE, F2.id).map(sandbox => sandbox.id), [BASE.id, F1.id, F2.id]);
  assert.equal(lineageWords(LIVE, BASE), "");
  assert.equal(lineageWords(LIVE, F1), "fork of launchpad-da73 (1f2e3d4c)");
  assert.equal(lineageWords(LIVE, F2), "fork of launchpad-da73-try-1 (1f2e9999), in the line launchpad-da73 (1f2e3d4c) -> launchpad-da73-try-1 (1f2e9999)");
  assert.equal(lineageWords(LIVE, ORPHAN), "fork of dead0000 (gone)");
  // A cycle in what the platform returned cannot hang the walk.
  const loop: Listed[] = [{ id: "a", sourceSandboxId: "b", status: "RUNNING" }, { id: "b", sourceSandboxId: "a", status: "RUNNING" }];
  assert.equal(lineage(loop, "a").length, 2);
});

test("what a sandbox is doing is only what was read: the platform's status, or its daemon's branch, generation, build and lock", () => {
  const where = { branch: "launchpad-da73", generation: 4, applied: 4 };
  assert.equal(doingWords({ status: "RUNNING", doing: { where, lock: "open" } }), "branch launchpad-da73, generation 4, live");
  assert.equal(doingWords({ status: "RUNNING", doing: { where: { ...where, generation: 5 }, lock: "open" } }), "branch launchpad-da73, generation 5 is building; 4 is live");
  assert.equal(doingWords({ status: "RUNNING", doing: { where: { ...where, generation: 5, failed: { generation: 5, service: "api" } }, lock: "open" } }), "branch launchpad-da73, generation 5 FAILED to build (api); generation 4 is what runs");
  // A failure of an older generation that a newer one has replaced is not the news.
  assert.equal(doingWords({ status: "RUNNING", doing: { where: { ...where, generation: 6, applied: 6, failed: { generation: 5 } }, lock: "open" } }), "branch launchpad-da73, generation 6, live");
  assert.match(doingWords({ status: "RUNNING", doing: { where, lock: "preparing", step: { n: 2, what: "install the isolation guard" } } }), /not ready yet: step 2 \(install the isolation guard\)/);
  assert.match(doingWords({ status: "RUNNING", doing: { where, lock: "failed", step: { n: 4, what: "git status", reason: "not a repository" } } }), /FAILED to become ready at step 4 \(git status: not a repository\); it can only be destroyed/);
  assert.match(doingWords({ status: "RUNNING", doing: { where, lock: "sealed" } }), /sealed for a fork or a save/);
  assert.match(doingWords({ status: "RUNNING", doing: { where: { ...where, branch: "" }, lock: "open" } }), /no branch \(it holds no git repository/);
  assert.match(doingWords({ status: "RUNNING", doing: { error: "No reply to /state (x) in 12 s.\nmore" } }), /^its workspace daemon did not answer \(No reply to \/state \(x\) in 12 s\.\)$/);
  assert.match(doingWords({ status: "CREATING", doing: {} }), /^creating \(the platform's word; it was not asked anything\)$/);
});

test("railway_status with no local record: the environment's sandboxes are listed with name, lineage, branch, generation and what each is doing, forks under their source, and how to reach one", () => {
  const rows: Row[] = [
    { ...F2, doing: { where: { branch: "launchpad-da73-7a000000", generation: 2, applied: 1 }, lock: "open" } },
    { ...OTHER, doing: { error: "the relay exited 76" } },
    { ...BASE, label: "base", home: true, doing: { where: { branch: "launchpad-da73", generation: 9, applied: 9 }, lock: "open" } },
    { ...F1, label: "try-1", doing: { where: { branch: "launchpad-da73-try-1", generation: 3, applied: 3 }, lock: "sealed" } },
    { ...ORPHAN, doing: { where: { branch: "kept-one", generation: 1, applied: 1 }, lock: "open" } },
  ];
  const text = describeRows(rows);
  const lines = text.split("\n");
  assert.equal(lines[0], "5 sandboxes are running in this environment:");
  // Roots in the order given, each followed by its forks, indented by depth.
  assert.equal(lines[1], "  teammate-box (9b000000): its workspace daemon did not answer (the relay exited 76)");
  assert.equal(lines[2], "  launchpad-da73 (1f2e3d4c) [your home; started from this checkout]: branch launchpad-da73, generation 9, live");
  assert.equal(lines[3], '    launchpad-da73-try-1 (1f2e9999) [fork "try-1" of this checkout]: fork of launchpad-da73 (1f2e3d4c); branch launchpad-da73-try-1, generation 3, live, sealed for a fork or a save; reads are served, edits and runs wait');
  assert.match(lines[4]!, /^ {6}7a000000: fork of launchpad-da73-try-1 \(1f2e9999\), in the line launchpad-da73 \(1f2e3d4c\) -> launchpad-da73-try-1 \(1f2e9999\); branch launchpad-da73-7a000000, generation 2 is building; 1 is live$/);
  assert.equal(lines[5], "  kept-one (c0000000): fork of dead0000 (gone); branch kept-one, generation 1, live");
  // The way in names a sandbox that is not home, by its name.
  assert.match(lines[6]!, /sandbox="teammate-box" on railway_read/);
  assert.match(lines[6]!, /nothing has to be on this machine/);
  assert.doesNotMatch(lines[6]!, /attached on the person's machine/);
  assert.match(describeRows(rows, { inside: true }), /From inside a sandbox those calls travel through the client attached on the person's machine\./);
  assert.equal(describeRows([]), "No sandbox is running in this environment.");
});

test("resume from the tools' side: a sandbox that is gone is said to be gone, by id or by name, with the capture the platform holds of it, and its data is never promised back", () => {
  const captures = [
    { key: "pinned-posts", createdAt: "2026-12-05T10:00:00Z", sourceSandboxId: "other", sourceSandboxName: "someone-else", volumeMountPaths: ["/data"] },
    { key: `teardown.${BASE.id}`, createdAt: "2026-12-05T22:41:07Z", expiresAt: "2026-12-12T22:41:07Z", sourceSandboxId: BASE.id, sourceSandboxName: BASE.name, teardownPrepare: "timed_out", volumeMountPaths: [] },
  ];
  const byId = goneWords({ id: BASE.id }, captures);
  assert.match(byId, /^Sandbox 1f2e3d4c is not running any more/);
  assert.match(byId, new RegExp(`captured before the teardown at 2026-12-05 22:41 UTC as "teardown\\.${BASE.id}", kept until 2026-12-12 22:41 UTC`));
  assert.match(byId, /its last snapshot step before the teardown was timed out: uncommitted files are on the disk as files/);
  assert.match(byId, /Its data is gone with it: a sandbox started again gets a fresh fork/);
  // By name alone, from a machine that never knew its id.
  assert.match(goneWords({ name: BASE.name }, captures), /^Sandbox launchpad-da73 is not running any more.*captured before the teardown/);
  // A save made with data says so, and does not say the data is gone.
  const saved = goneWords({ name: "someone-else" }, captures);
  assert.match(saved, /Its disk was saved at 2026-12-05 10:00 UTC as "pinned-posts"/);
  assert.match(saved, /That disk was saved with its data\./);
  assert.doesNotMatch(saved, /data is gone/);
  // S7: the person saved it with its data, then it idled out (a newer teardown capture, disk only). The save is named, and which call brings the data back.
  const both = goneWords({ id: BASE.id, name: BASE.name }, [...captures, { key: "handles-work", createdAt: "2026-12-05T18:00:00Z", sourceSandboxId: BASE.id, sourceSandboxName: BASE.name, volumeMountPaths: ["/data/db"] }]);
  assert.match(both, /captured before the teardown at 2026-12-05 22:41 UTC/);
  assert.match(both, /Its data is gone with it[^\n]* A save of it WITH its data exists \("handles-work", 2026-12-05 18:00 UTC\): railway_up target="sandbox" template="handles-work" brings the data back as it was saved; resume= does not/);
  assert.doesNotMatch(byId, /A save of it WITH its data/, "no such save: nothing is offered");
  assert.doesNotMatch(saved, /A save of it WITH its data/, "the newest disk is that save: it is already said");
  const without = goneWords({ id: BASE.id, name: BASE.name }, [captures[0]!]);
  assert.match(without, /No capture of its disk is listed/);
  assert.match(without, /Its data is gone with it/);
  // Two sandboxes that shared a name: the newest is shown and said to be one of several.
  assert.match(goneWords({ name: BASE.name }, [...captures, { key: "teardown.older", createdAt: "2026-12-01T00:00:00Z", sourceSandboxId: "older", sourceSandboxName: BASE.name, volumeMountPaths: [] }]), /2 disks of sandboxes of that name are held; this is the newest\./);
});

test("any sandbox: where its workspace is comes from the sandbox itself, once; this checkout's own are where it put them; no record falls back to the caller's project", async () => {
  const { projectDirOf, setLocate } = await import("../../mcp/sandboxes.ts");
  const asked: string[] = [];
  setLocate(async (_environment, id) => {
    asked.push(id);
    if (id === "old-way") throw new Error("does not say where its workspace is");
    return "/work/another-project";
  });
  try {
    assert.equal(await projectDirOf("env", "theirs"), "/work/another-project");
    assert.equal(await projectDirOf("env", "theirs", undefined, "/work/mine"), "/work/another-project");
    assert.deepEqual(asked, ["theirs"], "asked of the sandbox once, then kept");
    assert.equal(await projectDirOf("env", "mine", "/work/mine"), "/work/mine");
    assert.deepEqual(asked, ["theirs"], "this checkout's own sandbox is not asked");
    await assert.rejects(projectDirOf("env", "old-way"), /does not say where/);
    assert.equal(await projectDirOf("env", "old-way", undefined, "/work/mine"), "/work/mine");
    // A failure is not kept: it is asked again.
    assert.equal(asked.filter(id => id === "old-way").length, 2);
  } finally {
    setLocate(undefined);
  }
});

test("any sandbox: sandbox= on the other tools maps to this checkout's base or fork, reads reach any sandbox, and a tool that acts through the record refuses one it does not hold, with the way in", async () => {
  const { aimOf, namedArguments } = await import("../../mcp/sandboxes.ts");
  const saved = { id: "base-id", forks: [{ id: "fork-id", label: "try-1" }] };
  assert.deepEqual(aimOf({ id: "base-id" }, saved), { kind: "base" });
  assert.deepEqual(aimOf({ id: "fork-id" }, saved), { kind: "fork", label: "try-1" });
  assert.deepEqual(aimOf({ id: "x" }, saved), { kind: "other" });
  assert.deepEqual(aimOf({ id: "x" }, undefined), { kind: "other" });
  const box = { id: "12345678-aaaa", name: "web-ab12" };
  assert.deepEqual(namedArguments("railway_logs", { sandbox: "web-ab12", service: "api" }, box, { kind: "base" }), { args: { service: "api", fork: "base" } });
  assert.deepEqual(namedArguments("railway_down", { sandbox: "web-ab12" }, box, { kind: "fork", label: "try-1" }), { args: { fork: "try-1" } });
  assert.deepEqual(namedArguments("railway_down", { sandbox: "web-ab12", destroy: true }, box, { kind: "base" }), { args: { destroy: true } });
  assert.deepEqual(namedArguments("railway_fork", { sandbox: "web-ab12", count: 2 }, box, { kind: "base" }), { args: { count: 2 } });
  assert.deepEqual(namedArguments("railway_save", { sandbox: "web-ab12", name: "t" }, box, { kind: "base" }), { args: { name: "t", fork: "base" } });
  assert.deepEqual(namedArguments("railway_save", { sandbox: "web-ab12", name: "t" }, box, { kind: "fork", label: "try-1" }), { args: { name: "t", fork: "try-1" } });
  for (const tool of ["railway_fork", "railway_sweep"]) assert.match((namedArguments(tool, { sandbox: "x" }, box, { kind: "fork", label: "try-1" }) as { refusal: string }).refusal, /works from the base[\s\S]*Nothing was changed/);
  for (const tool of ["railway_logs", "railway_env", "railway_show"]) assert.deepEqual(namedArguments(tool, { sandbox: "x" }, box, { kind: "other" }), { other: true });
  for (const tool of ["railway_save", "railway_fork", "railway_sweep", "railway_down"]) {
    const refusal = (namedArguments(tool, { sandbox: "x" }, box, { kind: "other" }) as { refusal: string }).refusal;
    assert.match(refusal, /Sandbox web-ab12 \(12345678\) is running, but it was not started from this directory/);
    assert.match(refusal, /railway_up target="sandbox" resume="web-ab12"/);
    assert.match(refusal, /Nothing was changed\.$/);
  }
  assert.match((namedArguments("railway_logs", { sandbox: "x", fork: "a" }, box, { kind: "base" }) as { refusal: string }).refusal, /not both/);
});
