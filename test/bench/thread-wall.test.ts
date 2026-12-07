import assert from "node:assert/strict";
import { test } from "node:test";
import { threadWall } from "./thread-wall.ts";

test("a loop harness's timings are summed, leaving out bring-ups, walls, sums and teardowns", () => {
  const got = threadWall({ timings: { turn1Seconds: 445, turn2Seconds: 18, sandboxBringUpSeconds: 60, harnessWallSeconds: 700, turnsSumSeconds: 463, sandboxGoneSeconds: 9, turns: 2 } });
  assert.deepEqual(got.seconds, { turn1Seconds: 445, turn2Seconds: 18 });
  assert.equal(got.wallSeconds, 463);
  assert.match(got.from, /timings/);
});

test("the no-IaC harness's report keeps no timings: its turn's seconds are read from the check that says them", () => {
  // The check is the one in test/reports/no-iac-t3.json of 2026-12-07 (S8's real-thread round carried threadWallSeconds 0).
  const got = threadWall({ threads: 1, checks: [{ name: "a first check", ok: true, detail: "3 frames" }, { name: "the turn completed (`t3 thread show`)", ok: true, detail: "status=completed pending=0 50s model=claude-sonnet-5-5" }] });
  assert.deepEqual(got.seconds, { turn1Seconds: 50 });
  assert.equal(got.wallSeconds, 50);
  assert.match(got.from, /turn completed/);
});

test("no timings and no turn's seconds: the wall is null, never 0", () => {
  assert.equal(threadWall({ checks: [{ name: "the turn completed (`t3 thread show`)", ok: false, detail: "status=running" }] }).wallSeconds, null);
  assert.equal(threadWall(undefined).wallSeconds, null);
  assert.equal(threadWall({ timings: {} }).wallSeconds, null);
  assert.match(threadWall(undefined).from, /not said/);
});
