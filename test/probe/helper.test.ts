// The probe helper's own behaviour, on this machine, with the apply replaced by a command the test
// controls. Fast and deterministic; not part of `npm test` (the helper is a prototype in test/):
//
//   node --experimental-strip-types --test test/probe/helper.test.ts
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const HELPER = join(import.meta.dirname, "helper.cjs");
let temp = "";
let root = "";
let child: ChildProcess;
let next = 0;
const waiting = new Map<string, (reply: any) => void>();
const events: any[] = [];

function call(request: Record<string, unknown>): Promise<any> {
  const id = `t${++next}`;
  return new Promise(resolve => {
    waiting.set(id, resolve);
    child.stdin!.write(`${JSON.stringify({ ...request, id })}\n`);
  });
}

before(async () => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "probe-helper-")));
  root = join(temp, "work", "app");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(root, "src", "b.txt"), "alpha\nbeta\nbeta\n");
  writeFileSync(join(root, ".gitignore"), "ignored/\n");
  const git = (...args: string[]) => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "rlocal/test");
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
  // The apply: slow enough to be seen building, failing when the tree holds a file named `broken`, and counting its runs.
  const apply = `sleep 0.4; echo run >> ${join(temp, "applies")}; if [ -e broken ]; then echo "build error: broken"; exit 3; fi; echo "  @applied {}"`;
  child = spawn(process.execPath, [HELPER, root, "sbx-test", "/nowhere"], { env: { ...process.env, PROBE_APPLY: apply, PROBE_STATE_DIR: join(temp, "state") }, stdio: ["pipe", "pipe", "inherit"] });
  let buffer = "";
  const ready = new Promise<void>(resolve => {
    child.stdout!.on("data", chunk => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        if (message.event) {
          events.push(message);
          if (message.event === "ready") resolve();
        } else waiting.get(message.id)?.(message);
      }
    });
  });
  await ready;
  await call({ op: "hello" });
});

after(() => {
  child.stdin!.end();
  rmSync(temp, { recursive: true, force: true });
});

test("every reply names the sandbox, the branch and the generation", async () => {
  const reply = await call({ op: "read", files: [{ path: "src/a.txt" }, { path: "src/missing.txt" }, { path: "src/b.txt", start: 2, end: 2 }, { path: "../../outside" }] });
  assert.equal(reply.sandbox, "sbx-test");
  assert.equal(reply.branch, "rlocal/test");
  assert.equal(reply.generation, 1);
  assert.equal(reply.files[0].content, "one\ntwo\nthree\n");
  assert.match(reply.files[0].hash, /^[0-9a-f]{12}$/);
  assert.equal(reply.files[1].error, "missing");
  assert.equal(reply.files[2].content, "beta");
  assert.match(reply.files[3].error, /outside the workspace/);
});

test("an edit across files is all or none, and a refusal names the operation", async () => {
  const refused = await call({ op: "edit", operations: [{ op: "replace", path: "src/a.txt", old: "two", new: "TWO" }, { op: "replace", path: "src/b.txt", old: "beta", new: "B" }] });
  assert.equal(refused.refused.index, 1);
  assert.match(refused.refused.why, /occurs 2 times/);
  assert.equal(readFileSync(join(root, "src", "a.txt"), "utf8"), "one\ntwo\nthree\n", "the first operation was not applied");
  assert.equal(refused.generation, 1, "a refused edit is not a generation");
  const near = await call({ op: "edit", nearest: true, operations: [{ op: "replace", path: "src/a.txt", old: "  two  \nthree and more", new: "x" }] });
  assert.deepEqual(near.refused.nearest, { from: 1, lines: ["one", "two", "three", ""] }, "a refusal can show the file's nearest text");
  const stale = await call({ op: "edit", operations: [{ op: "replace", path: "src/a.txt", old: "two", new: "TWO", hash: "000000000000" }] });
  assert.match(stale.refused.why, /stale hash/);
  assert.match(stale.refused.currentHash, /^[0-9a-f]{12}$/);
});

test("an edit is one generation, its build follows, and the barrier waits for it", async () => {
  const edited = await call({ op: "edit", operations: [{ op: "replace", path: "src/a.txt", old: "two", new: "TWO" }, { op: "write", path: "src/new/c.txt", content: "new\n" }, { op: "rename", path: "src/b.txt", to: "src/d.txt" }] });
  assert.equal(edited.produced, 2);
  assert.equal(edited.generation, 2);
  assert.equal(edited.applied, 1, "the reply to the edit does not wait for the build");
  assert.equal(edited.building, 2);
  assert.equal(readFileSync(join(root, "src", "a.txt"), "utf8"), "one\nTWO\nthree\n");
  assert.ok(existsSync(join(root, "src", "new", "c.txt")) && existsSync(join(root, "src", "d.txt")) && !existsSync(join(root, "src", "b.txt")));
  const ran = await call({ op: "run", command: "cat src/a.txt", where: "workspace" });
  assert.equal(ran.ranOn, 2, "the run waited for generation 2");
  assert.equal(ran.applied, 2);
  assert.equal(ran.exit, 0);
  assert.match(ran.output, /TWO/);
  assert.ok(ran.barrier.waitedMs >= 100);
});

test("edits in a row coalesce: the last build is of the last generation, in fewer builds than edits", async () => {
  const before = readFileSync(join(temp, "applies"), "utf8").split("\n").filter(Boolean).length;
  for (let index = 0; index < 6; index += 1) await call({ op: "edit", operations: [{ op: "write", path: "src/a.txt", content: `v${index}\n` }] });
  const waited = await call({ op: "wait" });
  assert.equal(waited.generation, 8);
  assert.equal(waited.applied, 8);
  const builds = readFileSync(join(temp, "applies"), "utf8").split("\n").filter(Boolean).length - before;
  assert.ok(builds >= 1 && builds < 6, `${builds} builds for 6 edits`);
});

test("a command that writes a file reports a new generation; one that does not, does not", async () => {
  const quiet = await call({ op: "run", command: "mkdir -p ignored && echo x > ignored/y && git status --porcelain", where: "workspace" });
  assert.equal(quiet.produced, undefined, "an ignored file is not a change");
  const wrote = await call({ op: "run", command: "echo made > src/made.txt", where: "workspace" });
  assert.equal(wrote.produced, 9);
  assert.equal((await call({ op: "wait" })).applied, 9);
});

test("a failed build is returned as the failure, never as an older result", async () => {
  const broke = await call({ op: "edit", operations: [{ op: "write", path: "broken", content: "x" }] });
  const ran = await call({ op: "run", command: "echo should-not-run", where: "workspace" });
  assert.match(ran.notRun, /failed to build/);
  assert.equal(ran.barrier.failed.generation, broke.produced);
  assert.match(ran.barrier.failed.tail, /build error: broken/);
  assert.equal(ran.applied, broke.produced - 1);
  const fixed = await call({ op: "run", command: "echo ok", where: "workspace", operations: [{ op: "delete", path: "broken" }] });
  assert.equal(fixed.exit, 0);
  assert.equal(fixed.ranOn, fixed.generation, "an edit carried by the run is applied before the command");
  assert.equal(fixed.failed, null);
});

test("search returns matches with context; list returns entries", async () => {
  const found = await call({ op: "search", pattern: "made", context: 0 });
  assert.match(found.text, /src\/made\.txt:1:made/);
  const listed = await call({ op: "list", path: "src", depth: 2 });
  assert.ok(listed.entries.some((entry: any) => entry.path === "src/new/c.txt"));
  assert.ok(events.some(event => event.event === "applied") && events.some(event => event.event === "failed"));
});
