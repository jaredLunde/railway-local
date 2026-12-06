import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { KINDS, LEDGER_MD, LOCK, embeddedRun, evaluate, filmRecorded, git, loadLedger, lockHistoryIds, lockIds, readOnlyProblem, render, retired, statusFrom, validate } from "./ledger/lib.ts";

// Keeps the ledger honest under `npm test`.
//
// Rows being red is not a failure here: most are, and that is the truth. What fails is the file lying:
// docs/LEDGER.md differing from what the generator writes, a row shown verified whose checks do not pass now,
// a row removed, or a check that could change something.
//
// This runs the cheap checks only (files, greps, reports, the scoreboard, the decisions file). Tests and commands are
// not re-run here; `npm run ledger` runs them.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/ledger.test.ts

const ledger = loadLedger();
const markdown = existsSync(LEDGER_MD) ? readFileSync(LEDGER_MD, "utf8") : "";
const run = embeddedRun(markdown);
const AGAIN = "run `npm run ledger` and commit docs/LEDGER.md";

test("docs/ledger.json is well formed: known check kinds and keys, read-only commands, no hand-written status", () => {
  assert.deepEqual(validate(ledger), []);
});

test("nothing waits on the owner: there is no owner check and no waiting status, and a row that cannot be checked is never green", () => {
  assert.equal(KINDS["manual-owner"], undefined);
  for (const row of ledger.rows) assert.ok(!row.checks.some(check => check.kind === "manual-owner" || "unlessOwnerDecision" in check), `row ${row.id} depends on the owner`);
  assert.ok(!/waiting on owner/i.test(render(ledger, run!)), "the generated file still has a waiting-on-owner status");
  for (const row of ledger.rows) if (row.checks.some(check => check.kind === "not-checkable")) assert.notEqual(run?.rows[row.id]?.status, "verified", `row ${row.id} cannot be checked and is shown verified`);
});

test("a withdrawn or superseded row stays, says why, runs nothing and is never shown verified", async () => {
  const section = ledger.sections[0]!.id;
  const probe = { ...ledger, rows: [{ id: "Z1", section, statement: "probe", checks: [{ kind: "command", run: "test -e package.json" }], withdrawn: { on: "2026-12-05", by: "directive 0", why: "probe" } }] };
  assert.deepEqual(validate(probe), []);
  assert.deepEqual((await evaluate(probe, { fast: false }))["Z1"], { status: "withdrawn", checks: [] });
  assert.ok(validate({ ...probe, rows: [{ ...probe.rows[0]!, withdrawn: { on: "", by: "", why: "" } }] }).length > 0, "a withdrawal with no date, directive and reason is refused");
  for (const row of ledger.rows) if (retired(row)) assert.ok(["superseded", "withdrawn"].includes(run?.rows[row.id]?.status ?? ""), `row ${row.id} is retired and is shown as ${run?.rows[row.id]?.status}`);
});

test("a command check can only look: anything that writes, deletes, chains or substitutes is refused", () => {
  for (const command of ["rm -rf test/reports", "git commit -m x", "git status > out", "git status; rm x", "test -e x && rm x", "git log $(rm x)", "git status & rm x", "pgrep node | xargs kill", "git diff --output=x", 'git log "x"; rm y'])
    assert.ok(readOnlyProblem(command), `should be refused: ${command}`);
  for (const command of ["git --no-optional-locks status --porcelain", "test ! -e /tmp/x.lock", "pgrep -fl '[t]est/(bench|loops)/|x;y'", "git -C $HOME/Code/monorepo status --porcelain"]) assert.equal(readOnlyProblem(command), undefined, command);
});

test("a row's status comes from its checks alone: one failure is failing, a check not re-run is never verified", () => {
  const pass = { result: "pass" as const, why: "" };
  assert.equal(statusFrom([pass, pass]), "verified");
  assert.equal(statusFrom([pass, { result: "fail", why: "" }, { result: "uncheckable", why: "" }]), "failing");
  assert.equal(statusFrom([pass, { result: "skipped", why: "" }]), "not re-run");
  assert.equal(statusFrom([{ result: "uncheckable", why: "" }]), "not checkable");
  assert.equal(statusFrom([]), "failing");
});

test("docs/LEDGER.md is exactly what the generator writes from docs/ledger.json and the run it records", () => {
  assert.ok(run, `docs/LEDGER.md carries no recorded run: ${AGAIN}`);
  // The recorded run must be about these rows and these checks.
  for (const row of ledger.rows) {
    if (retired(row)) continue;
    const recorded = run.rows[row.id];
    assert.ok(recorded, `row ${row.id} is in docs/ledger.json but was never run: ${AGAIN}`);
    assert.equal(recorded.checks.length, row.checks.length, `row ${row.id} has ${row.checks.length} check(s) in docs/ledger.json and ${recorded.checks.length} result(s) in docs/LEDGER.md: ${AGAIN}`);
    assert.equal(recorded.status, statusFrom(recorded.checks), `row ${row.id}: the recorded status "${recorded.status}" is not what its recorded check results give`);
    assert.notEqual(recorded.status, "not re-run", `row ${row.id}: docs/LEDGER.md was written from a run that skipped checks`);
  }
  for (const id of Object.keys(run.rows)) assert.ok(ledger.rows.some(row => row.id === id), `docs/LEDGER.md has results for a row ${id} that docs/ledger.json does not have`);
  const expected = render(ledger, run);
  if (expected !== markdown) {
    const want = expected.split("\n");
    const have = markdown.split("\n");
    const index = want.findIndex((line, at) => line !== have[at]);
    assert.fail(`docs/LEDGER.md was edited by hand, or docs/ledger.json changed since it was generated (${AGAIN}).\nFirst difference at line ${index + 1}:\n  generator: ${(want[index] ?? "(end of file)").slice(0, 220)}\n  file:      ${(have[index] ?? "(end of file)").slice(0, 220)}`);
  }
});

test("the run docs/LEDGER.md records was made on HEAD or one of its ancestors", () => {
  assert.ok(run, AGAIN);
  assert.equal(git(["merge-base", "--is-ancestor", run.commit, "HEAD"]).status, 0, `docs/LEDGER.md says it was run at commit ${run.commit}, which is not HEAD or an ancestor of it: ${AGAIN}`);
});

test("no row is shown verified in docs/LEDGER.md while one of its checks fails now (cheap checks; tests and commands are not re-run here)", async () => {
  assert.ok(run, AGAIN);
  const shown = ledger.rows.filter(row => !retired(row) && run.rows[row.id]?.status === "verified").map(row => row.id);
  const now = await evaluate(ledger, { fast: true, only: shown });
  const lying: string[] = [];
  for (const id of shown) {
    const row = ledger.rows.find(item => item.id === id)!;
    now[id]!.checks.forEach((check, index) => {
      if (check.result === "fail") lying.push(`${id} is shown verified, but ${id}.${index + 1} ${row.checks[index]!.kind} fails now: ${check.why}`);
    });
  }
  assert.deepEqual(lying, [], `${AGAIN}`);
});

test("no row was ever removed: every id the lock holds, now or in any commit, is still in docs/ledger.json", () => {
  assert.ok(existsSync(LOCK), "docs/ledger.rows.lock is missing");
  const ids = new Set(ledger.rows.map(row => row.id));
  const locked = lockIds(readFileSync(LOCK, "utf8"));
  const everLocked = [...new Set([...locked, ...lockHistoryIds()])];
  assert.deepEqual(everLocked.filter(id => !ids.has(id)), [], "rows removed from docs/ledger.json; a row is never removed, mark it supersededBy another row");
  assert.deepEqual(lockHistoryIds().filter(id => !locked.includes(id)), [], "ids removed from docs/ledger.rows.lock; lines are only added");
  assert.deepEqual([...ids].filter(id => !locked.includes(id)), [], `rows not yet in docs/ledger.rows.lock: ${AGAIN}`);
});

test("only the cheap kinds run here, and the ones that do not are never counted as green", async () => {
  assert.deepEqual(Object.entries(KINDS).filter(([, kind]) => !kind.fast).map(([name]) => name).sort(), ["command", "test-passes"]);
  const probe = { ...ledger, rows: [{ id: "Z1", section: ledger.sections[0]!.id, statement: "probe", checks: [{ kind: "command", run: "test -e package.json" }, { kind: "test-passes", file: "test/plan.test.ts" }] }] };
  const result = (await evaluate(probe, { fast: true }))["Z1"]!;
  assert.deepEqual(result.checks.map(check => check.result), ["skipped", "skipped"]);
  assert.equal(result.status, "not re-run");
});

test("a film is verified by its committed record, since films are not in git: absent it still counts and says so with the recorded hash; present it must be the recorded bytes", () => {
  const sha = "65207e3a".padEnd(64, "0");
  const entry = { run: "s1-door-a-20261206T052423Z", sha256: sha, size: 23877624 };
  const absent = filmRecorded("docs/video/s1-door-a.mp4", "docs/video/films.json", entry, undefined);
  assert.equal(absent.ok, true);
  assert.match(absent.line, /film not in this checkout; recorded hash 65207e3a/);
  const same = filmRecorded("docs/video/s1-door-a.mp4", "docs/video/films.json", entry, { size: 23877624, sha256: () => sha });
  assert.equal(same.ok, true);
  assert.match(same.line, /hash 65207e3a as recorded/);
  // A film present with other bytes fails, by size first (the hash is not asked for) and by hash.
  const otherSize = filmRecorded("f.mp4", "docs/video/films.json", entry, { size: 1, sha256: () => assert.fail("not hashed when the size differs") });
  assert.equal(otherSize.ok, false);
  const otherHash = filmRecorded("f.mp4", "docs/video/films.json", entry, { size: 23877624, sha256: () => "ab".repeat(32) });
  assert.equal(otherHash.ok, false);
  assert.match(otherHash.line, /has hash abababab; .* records 65207e3a: not the film that was recorded/);
  // An entry without a hash or a size verifies nothing, present or not.
  assert.equal(filmRecorded("f.mp4", "docs/video/films.json", { run: "r", size: 5 }, undefined).ok, false);
  assert.equal(filmRecorded("f.mp4", "docs/video/films.json", { run: "r", sha256: sha }, undefined).ok, false);
  assert.equal(filmRecorded("f.mp4", "docs/video/films.json", { run: "r", sha256: "short", size: 5 }, { size: 5, sha256: () => "short" }).ok, false);
  // The films stay out of git.
  assert.match(readFileSync(new URL("../.gitignore", import.meta.url), "utf8"), /^docs\/video\/\*\.mp4$/m);
});

test("strays: the newest automatic template of a slice is rlocal's by design; an older one of the same slice and every other name is a stray", async () => {
  const { AUTOMATIC, strayTemplatesOf } = await import("./ledger/strays-rule.ts");
  assert.match("auto-launchpad-279b653c-ce7c64c0", AUTOMATIC, "today's two-hash name");
  assert.doesNotMatch("auto-launchpad-279b653cce7c64c0", AUTOMATIC, "the earlier one-hash name is asked for by no start");
  assert.doesNotMatch("harness-named-mxbxzmn7", AUTOMATIC);
  const at = (name: string, createdAt: string) => ({ name, createdAt });
  // The only template of its slice is kept; so is each slice's own.
  assert.deepEqual([...strayTemplatesOf([at("auto-launchpad-1268b2c0-173cc421", "2026-12-06T13:03:57Z"), at("auto-launchpad-0bc31f11-173cc421", "2026-12-06T12:32:22Z")])], []);
  // Two of one slice: the older is the stray, whatever the order listed.
  const two = [at("auto-launchpad-279b653c-173cc421", "2026-12-06T13:24:08Z"), at("auto-launchpad-279b653c-ce7c64c0", "2026-12-06T14:55:51Z")];
  assert.deepEqual([...strayTemplatesOf(two)], ["auto-launchpad-279b653c-173cc421"]);
  assert.deepEqual([...strayTemplatesOf([...two].reverse())], ["auto-launchpad-279b653c-173cc421"]);
  // Every other name is a stray: a named save, a teardown capture, a save never checked, a built recipe.
  const others = ["harness-named-mxbxzmn7", "teardown.12ed95b8-a804-49f7-badb-d7307ea7b2d7", "unchecked.a7064aa7.mxby0alc", "ab".repeat(32)];
  assert.deepEqual([...strayTemplatesOf([...others.map(name => at(name, "2026-12-06T10:00:00Z")), two[1]!])].sort(), [...others].sort());
  assert.deepEqual([...strayTemplatesOf([])], []);
});
