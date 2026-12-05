// The workspace core's first pieces (docs/design/workspace.md): the watcher and generation, the flush barrier, and
// edit as compare-and-replace. Test names carry the invariant they prove (W2, W8).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { READ_LIMIT, Workspace, applyEdit, hashOf, insidePath, readFiles, workspaceDigest, workspaceFiles } from "../src/workspace.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function scratch(): { root: string; state: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-workspace-")));
  const root = join(base, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "node_modules\ndist\n");
  for (let index = 0; index < 20; index += 1) writeFileSync(join(root, "src", `f${index}.ts`), `export const v${index} = 0;\n`);
  return { root, state: join(base, "state") };
}
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("W2 (a): a flush right after a change answers with a generation that counts the change, every time (the sentinel's ordering)", async () => {
  const { root, state } = scratch();
  const workspace = new Workspace({ root, stateDir: state, quietMs: 20 }).start();
  try {
    await workspace.flush();
    for (let round = 0; round < 150; round += 1) {
      const before = workspace.generation;
      writeFileSync(join(root, "src", `f${round % 20}.ts`), `export const v = ${round + 1};\n`);
      const after = await workspace.flush();
      assert.equal(after, before + 1, `round ${round}: the change written just before the flush is in its generation`);
    }
  } finally {
    workspace.close();
  }
});

test("W2 (f): a flush raises no generation, writes nothing into the repository, and what it writes is in no digest", async () => {
  const { root, state } = scratch();
  const workspace = new Workspace({ root, stateDir: state, quietMs: 20 }).start();
  try {
    const first = await workspace.flush();
    const digest = workspaceDigest(root);
    const files = workspaceFiles(root);
    for (let round = 0; round < 20; round += 1) assert.equal(await workspace.flush(), first);
    assert.equal(workspaceDigest(root), digest);
    assert.deepEqual(workspaceFiles(root), files);
    assert.ok(!state.startsWith(root), "the flush directory is outside the repository");
    assert.deepEqual(readdirSync(join(state, "flush")), [], "a sentinel is removed once it has been seen");
  } finally {
    workspace.close();
  }
});

test("W2: one generation per change of content, whoever made it: a save by rename, a git checkout, a burst; none for a rewrite of the same bytes, a commit, or a build's output", async () => {
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  git(root, "checkout", "-q", "-b", "other");
  for (let index = 0; index < 20; index += 1) writeFileSync(join(root, "src", `f${index}.ts`), `export const v${index} = 1;\n`);
  git(root, "commit", "-q", "-am", "two");
  git(root, "checkout", "-q", "main");
  const seen: number[] = [];
  const workspace = new Workspace({ root, stateDir: state, quietMs: 40, onGeneration: generation => seen.push(generation) }).start();
  try {
    const raised = async (act: () => void | Promise<void>): Promise<number> => {
      const before = await workspace.flush();
      await act();
      const after = await workspace.flush();
      await sleep(120);
      assert.equal(workspace.generation, after, "nothing arrives after the barrier has answered");
      return after - before;
    };
    assert.equal(await raised(() => writeFileSync(join(root, "src", "f0.ts"), "export const v0 = 10;\n")), 1, "a plain write");
    assert.equal(await raised(() => {
      writeFileSync(join(root, "src", ".f1.ts.swp"), "export const v1 = 11;\n");
      execFileSync("mv", [join(root, "src", ".f1.ts.swp"), join(root, "src", "f1.ts")]);
    }), 1, "an editor's save: a temporary file renamed over the file");
    assert.equal(await raised(() => writeFileSync(join(root, "src", "f0.ts"), "export const v0 = 10;\n")), 0, "the same bytes written again");
    assert.equal(await raised(() => {
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "edits");
    }), 0, "a commit changes .git, not the workspace");
    assert.equal(await raised(() => void git(root, "checkout", "-q", "other")), 1, "a checkout of a branch that differs in every file");
    // The files were replaced by git: a watcher that had gone deaf to them would miss this (Node's recursive watch on Linux does).
    assert.equal(await raised(() => writeFileSync(join(root, "src", "f2.ts"), "export const v2 = 99;\n")), 1, "an edit to a file git just replaced");
    assert.equal(await raised(() => {
      mkdirSync(join(root, "dist"), { recursive: true });
      mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
      for (let index = 0; index < 60; index += 1) writeFileSync(join(root, index % 2 ? "dist" : "node_modules/dep", `o${index}.js`), "x");
    }), 0, "a build writing into ignored directories");
    assert.equal(await raised(() => {
      mkdirSync(join(root, "src", "deep", "er"), { recursive: true });
      writeFileSync(join(root, "src", "deep", "er", "new.ts"), "export {};\n");
    }), 1, "a new directory with a file in it");
    assert.equal(await raised(() => writeFileSync(join(root, "src", "deep", "er", "new.ts"), "export const later = 1;\n")), 1, "an edit inside a directory that appeared after the watcher started");
    // A burst is defined by time: writes with no quiet period between them. (Writes further apart than the quiet period
    // are two generations, and both are right.)
    assert.equal(await raised(() => {
      for (let index = 0; index < 20; index += 1) writeFileSync(join(root, "src", `f${index}.ts`), `export const burst = ${index};\n`);
    }), 1, "twenty files written one after another are one burst");
    assert.deepEqual(seen, seen.slice().sort((a, b) => a - b), "the generation only goes up");
  } finally {
    workspace.close();
  }
  // It is on disk: the process that replaces this one carries on from it, and counts a change made while nobody watched.
  const kept = JSON.parse(readFileSync(join(state, "workspace.json"), "utf8")) as { generation: number };
  assert.equal(kept.generation, workspace.generation);
  const again = new Workspace({ root, stateDir: state, quietMs: 20 }).start();
  assert.equal(again.generation, kept.generation, "nothing changed while nobody watched: the same generation");
  again.close();
  writeFileSync(join(root, "src", "f3.ts"), "export const offline = true;\n");
  const third = new Workspace({ root, stateDir: state, quietMs: 20 }).start();
  assert.equal(third.generation, kept.generation + 1, "a change made while nobody watched is one generation");
  third.close();
});

test("W8: a stale edit is refused, never merged; several operations are all or none; no reader sees half a file", () => {
  const { root } = scratch();
  const file = (path: string) => readFileSync(join(root, path), "utf8");
  const base = hashOf(file("src/f0.ts"));

  // Two callers with the same base hash: one succeeds, the other is refused with the hash that is there now.
  const first = applyEdit(root, [{ op: "write", path: "src/f0.ts", content: "first\n", hash: base }]);
  assert.deepEqual(first, { ok: true, hashes: { "src/f0.ts": hashOf("first\n") } });
  const second = applyEdit(root, [{ op: "write", path: "src/f0.ts", content: "second\n", hash: base }]);
  assert.deepEqual(second, { ok: false, refused: { index: 0, path: "src/f0.ts", reason: "stale", currentHash: hashOf("first\n") } });
  assert.equal(file("src/f0.ts"), "first\n");

  // A native write between the read and the edit: refused.
  const seen = hashOf(file("src/f1.ts"));
  writeFileSync(join(root, "src", "f1.ts"), "someone else was here\n");
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/f1.ts", old: "v1 = 0", new: "v1 = 5", hash: seen }]).refused?.reason, "stale");
  // A whole-file write over a file the caller never read: refused, the file is as it was.
  assert.equal(applyEdit(root, [{ op: "write", path: "src/f2.ts", content: "clobber\n" }]).refused?.reason, "stale");
  assert.equal(file("src/f2.ts"), "export const v2 = 0;\n");
  // A file the caller never read: an exact-string replace must match exactly once.
  assert.deepEqual(applyEdit(root, [{ op: "replace", path: "src/f2.ts", old: "nowhere", new: "x" }]).refused, { index: 0, path: "src/f2.ts", reason: "no-match", currentHash: hashOf(file("src/f2.ts")) });
  writeFileSync(join(root, "src", "twice.ts"), "a\na\n");
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/twice.ts", old: "a", new: "b" }]).refused?.matches, 2);
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/twice.ts", old: "a", new: "b", all: true }]).ok, true);
  assert.equal(file("src/twice.ts"), "b\nb\n");
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/f2.ts", old: "v2 = 0", new: "v2 = $& $1 7" }]).ok, true);
  assert.equal(file("src/f2.ts"), "export const v2 = $& $1 7;\n", "the replacement is text, not a pattern");

  // All or none: the third operation fails, so the first two are not applied either.
  const before = [file("src/f3.ts"), file("src/f4.ts")];
  const mixed = applyEdit(root, [
    { op: "replace", path: "src/f3.ts", old: "v3 = 0", new: "v3 = 1" },
    { op: "write", path: "src/brand-new.ts", content: "export {};\n" },
    { op: "delete", path: "src/f4.ts", hash: "0000000000000000" },
  ]);
  assert.equal(mixed.refused?.index, 2);
  assert.deepEqual([file("src/f3.ts"), file("src/f4.ts")], before);
  assert.equal(existsSync(join(root, "src", "brand-new.ts")), false);
  assert.deepEqual(readdirSync(join(root, "src")).filter(name => name.includes(".rlocal-edit-")), [], "no temporary file is left behind");

  // Several files in one request; a later operation sees an earlier one's result.
  const many = applyEdit(root, [
    { op: "write", path: "src/made.ts", content: "one\n" },
    { op: "replace", path: "src/made.ts", old: "one", new: "two" },
    { op: "rename", path: "src/f5.ts", to: "src/renamed/f5.ts", hash: hashOf(file("src/f5.ts")) },
    { op: "delete", path: "src/f6.ts", hash: hashOf(file("src/f6.ts")) },
  ]);
  assert.deepEqual(many.hashes, { "src/made.ts": hashOf("two\n"), "src/f5.ts": null, "src/renamed/f5.ts": hashOf("export const v5 = 0;\n"), "src/f6.ts": null });
  assert.equal(file("src/made.ts"), "two\n");
  assert.equal(existsSync(join(root, "src", "f5.ts")) || existsSync(join(root, "src", "f6.ts")), false);

  // Named cases. CRLF line endings are bytes like any other and survive an edit elsewhere in the file.
  writeFileSync(join(root, "src", "crlf.txt"), "one\r\ntwo\r\nthree\r\n");
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/crlf.txt", old: "two", new: "2" }]).ok, true);
  assert.equal(file("src/crlf.txt"), "one\r\n2\r\nthree\r\n");
  // Modes: an executable stays executable through an edit and through a rename.
  writeFileSync(join(root, "src", "run.sh"), "#!/bin/sh\necho one\n");
  chmodSync(join(root, "src", "run.sh"), 0o755);
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/run.sh", old: "one", new: "two" }, { op: "rename", path: "src/run.sh", to: "src/go.sh" }]).ok, true);
  assert.equal(statSync(join(root, "src", "go.sh")).mode & 0o777, 0o755);
  // A deleted file: an edit of it is "missing", with or without the hash the caller last saw.
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/f6.ts", old: "a", new: "b" }]).refused?.reason, "missing");
  assert.equal(applyEdit(root, [{ op: "write", path: "src/f6.ts", content: "back\n", hash: "1111111111111111" }]).refused?.reason, "missing");
  // A rename onto a file that exists is refused; one that only changes the case is a rename.
  assert.equal(applyEdit(root, [{ op: "rename", path: "src/f7.ts", to: "src/f8.ts" }]).refused?.reason, "exists");
  assert.equal(applyEdit(root, [{ op: "rename", path: "src/f7.ts", to: "src/F7.ts" }]).ok, true);
  assert.ok(readdirSync(join(root, "src")).includes("F7.ts") && !readdirSync(join(root, "src")).includes("f7.ts"));
  // Outside the workspace, by any spelling, and through a symbolic link that leaves it; and never into .git.
  const outside = join(root, "..", "outside.txt");
  writeFileSync(outside, "not yours\n");
  symlinkSync(join(root, ".."), join(root, "up"));
  symlinkSync(outside, join(root, "src", "link.txt"));
  for (const path of ["../outside.txt", "/etc/passwd", "src/../../outside.txt", "up/outside.txt", "src/link.txt", ".git/config", ""]) {
    assert.equal(applyEdit(root, [{ op: "write", path, content: "x" }]).refused?.reason, "outside", path);
    assert.equal(insidePath(path) === undefined || path.startsWith("up/") || path === "src/link.txt", true);
  }
  assert.equal(readFileSync(outside, "utf8"), "not yours\n");
  // A binary file is not opened for an exact-string edit; a file over the cap is not either.
  writeFileSync(join(root, "src", "blob.bin"), Buffer.from([1, 2, 0, 3]));
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/blob.bin", old: "\u0001", new: "x" }]).refused?.reason, "binary");
  writeFileSync(join(root, "src", "huge.txt"), "a".repeat(READ_LIMIT * 16 + 1));
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/huge.txt", old: "a", new: "b" }]).refused?.reason, "too-large");
});

test("W8: a reader in a loop never sees half a file while edits land", async () => {
  const { root } = scratch();
  const path = join(root, "src", "big.txt");
  const body = (round: number) => `${String(round).padStart(6, "0")}\n`.repeat(20_000);
  writeFileSync(path, body(0));
  let reading = true;
  let torn = 0;
  let reads = 0;
  const reader = (async () => {
    while (reading) {
      const text = readFileSync(path, "utf8");
      reads += 1;
      const lines = text.split("\n");
      if (lines.length !== 20_001 || new Set(lines.slice(0, -1)).size !== 1) torn += 1;
      await new Promise(resolve => setImmediate(resolve));
    }
  })();
  let hash = hashOf(body(0));
  for (let round = 1; round <= 200; round += 1) {
    const result = applyEdit(root, [{ op: "write", path: "src/big.txt", content: body(round), hash }]);
    assert.equal(result.ok, true);
    hash = result.hashes!["src/big.txt"]!;
    if (round % 10 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  reading = false;
  await reader;
  assert.ok(reads > 5, `the reader ran (${reads} reads)`);
  assert.equal(torn, 0, "every read was one whole version");
});

test("read gives the hash an edit is checked against (the whole file's, even for a range), and says why not otherwise", () => {
  const { root } = scratch();
  writeFileSync(join(root, "src", "lines.txt"), "one\ntwo\nthree\nfour\n");
  writeFileSync(join(root, "src", "blob.bin"), Buffer.from([0, 1, 2]));
  const [whole, range, missing, binary, directory, outside] = readFiles(root, [{ path: "src/lines.txt" }, { path: "src/lines.txt", from: 2, to: 3 }, { path: "src/nope.txt" }, { path: "src/blob.bin" }, { path: "src" }, { path: "../x" }]);
  assert.deepEqual(whole, { path: "src/lines.txt", content: "one\ntwo\nthree\nfour\n", hash: hashOf("one\ntwo\nthree\nfour\n"), lines: { from: 1, to: 4, total: 4 } });
  assert.deepEqual(range, { path: "src/lines.txt", content: "two\nthree", hash: whole!.hash, lines: { from: 2, to: 3, total: 4 } });
  assert.deepEqual([missing!.error, binary!.error, directory!.error, outside!.error], ["missing", "binary", "directory", "outside"]);
  assert.match(hashOf("x"), /^[0-9a-f]{16}$/);
  // A read then an edit with that hash goes through; the files of the workspace leave out what .gitignore does.
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/lines.txt", old: "two", new: "2", hash: whole!.hash }]).ok, true);
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(root, "node_modules", "dep", "index.js"), "x");
  assert.ok(!workspaceFiles(root).some(path => path.startsWith("node_modules")) && workspaceFiles(root).includes("src/lines.txt"));
});
