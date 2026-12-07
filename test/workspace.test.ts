// The workspace core's first pieces (docs/design/workspace.md): the watcher and generation, the flush barrier, and
// edit as compare-and-replace. Test names carry the invariant they prove (W2, W8).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { READ_LIMIT, Workspace, applyEdit, hashOf, insidePath, readFiles, workspaceDigest, workspaceFiles } from "../src/workspace.ts";
import { scratchDir } from "./temp.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The hash of a file as it is now: what a caller that has just read it sends with an edit. Undefined when it is not there. */
const sha = (root: string, path: string): string | undefined => {
  try {
    return hashOf(readFileSync(join(root, path)));
  } catch {
    return undefined;
  }
};
function scratch(): { root: string; state: string } {
  const base = realpathSync(scratchDir("rlocal-workspace-"));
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
  assert.deepEqual(first, { ok: true, hashes: { "src/f0.ts": hashOf("first\n") }, after: [{ path: "src/f0.ts", from: 1, to: 1, text: "first" }] });
  const second = applyEdit(root, [{ op: "write", path: "src/f0.ts", content: "second\n", hash: base }]);
  assert.deepEqual({ ...second, refused: { ...second.refused, message: undefined } }, { ok: false, refused: { index: 0, path: "src/f0.ts", reason: "stale", message: undefined } });
  assert.equal(file("src/f0.ts"), "first\n");

  // A native write between the read and the edit: refused.
  const seen = hashOf(file("src/f1.ts"));
  writeFileSync(join(root, "src", "f1.ts"), "someone else was here\n");
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/f1.ts", old: "v1 = 0", new: "v1 = 5", hash: seen }]).refused?.reason, "stale");
  // A whole-file write over a file the caller never read: refused, the file is as it was.
  assert.equal(applyEdit(root, [{ op: "write", path: "src/f2.ts", content: "clobber\n" }]).refused?.reason, "stale");
  assert.equal(file("src/f2.ts"), "export const v2 = 0;\n");
  // An exact-string replace must match exactly once.
  assert.deepEqual(applyEdit(root, [{ op: "replace", path: "src/f2.ts", hash: sha(root, "src/f2.ts"), old: "nowhere", new: "x" }]).refused, { index: 0, path: "src/f2.ts", reason: "no-match", message: "Nothing was changed (all or none): operation 1 of 1 (src/f2.ts) was refused: old was not found in the file, and nothing in the file resembles it. It must match exactly, whitespace included: check the path, or search for the text.", currentHash: hashOf(file("src/f2.ts")) });
  writeFileSync(join(root, "src", "twice.ts"), "a\na\n");
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/twice.ts", hash: sha(root, "src/twice.ts"), old: "a", new: "b" }]).refused?.matches, 2);
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/twice.ts", hash: sha(root, "src/twice.ts"), old: "a", new: "b", all: true }]).ok, true);
  assert.equal(file("src/twice.ts"), "b\nb\n");
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/f2.ts", hash: sha(root, "src/f2.ts"), old: "v2 = 0", new: "v2 = $& $1 7" }]).ok, true);
  assert.equal(file("src/f2.ts"), "export const v2 = $& $1 7;\n", "the replacement is text, not a pattern");

  // All or none: the third operation fails, so the first two are not applied either.
  const before = [file("src/f3.ts"), file("src/f4.ts")];
  const mixed = applyEdit(root, [
    { op: "replace", path: "src/f3.ts", hash: sha(root, "src/f3.ts"), old: "v3 = 0", new: "v3 = 1" },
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
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/crlf.txt", hash: sha(root, "src/crlf.txt"), old: "two", new: "2" }]).ok, true);
  assert.equal(file("src/crlf.txt"), "one\r\n2\r\nthree\r\n");
  // Modes: an executable stays executable through an edit and through a rename.
  writeFileSync(join(root, "src", "run.sh"), "#!/bin/sh\necho one\n");
  chmodSync(join(root, "src", "run.sh"), 0o755);
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/run.sh", hash: sha(root, "src/run.sh"), old: "one", new: "two" }, { op: "rename", path: "src/run.sh", hash: sha(root, "src/run.sh"), to: "src/go.sh" }]).ok, true);
  assert.equal(statSync(join(root, "src", "go.sh")).mode & 0o777, 0o755);
  // A deleted file: an edit of it is "missing", with or without the hash the caller last saw.
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/f6.ts", hash: sha(root, "src/f6.ts"), old: "a", new: "b" }]).refused?.reason, "missing");
  assert.equal(applyEdit(root, [{ op: "write", path: "src/f6.ts", content: "back\n", hash: "1111111111111111" }]).refused?.reason, "missing");
  // A rename onto a file that exists is refused; one that only changes the case is a rename.
  assert.equal(applyEdit(root, [{ op: "rename", path: "src/f7.ts", hash: sha(root, "src/f7.ts"), to: "src/f8.ts" }]).refused?.reason, "exists");
  assert.equal(applyEdit(root, [{ op: "rename", path: "src/f7.ts", hash: sha(root, "src/f7.ts"), to: "src/F7.ts" }]).ok, true);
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
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/blob.bin", hash: sha(root, "src/blob.bin"), old: "\u0001", new: "x" }]).refused?.reason, "binary");
  writeFileSync(join(root, "src", "huge.txt"), "a".repeat(READ_LIMIT * 16 + 1));
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/huge.txt", hash: sha(root, "src/huge.txt"), old: "a", new: "b" }]).refused?.reason, "too-large");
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

// ---- the request side: builds, applied, the barrier, the routes ----------------------------------------------------

async function core(options: { buildMs?: number; fail?: () => boolean; serviceRunning?: (service: string) => Promise<{ running: boolean; container?: string; why?: string } | undefined>; runner?: (where: { workspace?: boolean; service?: string; container?: string }) => { argv: string[] } | { error: string } } = {}) {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  const built: string[] = [];
  const made = new WorkspaceCore({
    root,
    stateDir: state,
    quietMs: 20,
    build: async () => {
      // What a build is of: the tree as it was when the build started.
      const of = readFileSync(join(root, "src", "f0.ts"), "utf8");
      await sleep(options.buildMs ?? 60);
      built.push(of);
      return options.fail?.() ? { ok: false, service: "api", lines: ["npm error 404", "ERROR: failed to build"] } : { ok: true };
    },
    rebuilds: paths => (paths.some(path => path.startsWith("src/")) ? ["api"] : []),
    ...(options.serviceRunning ? { serviceRunning: options.serviceRunning } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
  }).start();
  return { root, state, built, core: made };
}

test("W2 (a), with builds slowed: a run right after a change runs on a generation that is at least the change's, every time", async () => {
  const { root, core: daemon } = await core({ buildMs: 15 });
  try {
    for (let round = 1; round <= 40; round += 1) {
      writeFileSync(join(root, "src", "f0.ts"), `export const round = ${round};\n`);
      const changed = daemon.workspace.generation;
      const { reply } = await daemon.handle("/run", { command: "cat src/f0.ts", in: { workspace: true } });
      const ran = reply as { ranOn: number; output: string; where: { generation: number; applied: number } };
      assert.ok(ran.ranOn > changed - 0 && ran.ranOn >= ran.where.generation - 0, `round ${round}`);
      assert.equal(ran.output, `export const round = ${round};\n`);
      assert.ok(ran.where.applied >= ran.ranOn, "every result states its generation");
    }
  } finally {
    daemon.close();
  }
});

test("W2 (b): ten changes in a row: the last build is of the tenth, and fewer than ten builds complete", async () => {
  const { root, built, core: daemon } = await core({ buildMs: 120 });
  try {
    await daemon.barrier();
    const before = daemon.builds;
    for (let change = 1; change <= 10; change += 1) {
      writeFileSync(join(root, "src", "f0.ts"), `export const change = ${change};\n`);
      await sleep(35);
    }
    const passed = await daemon.barrier();
    assert.equal(passed.applied, daemon.workspace.generation);
    assert.equal(built.at(-1), "export const change = 10;\n", "the last build is of the tenth change");
    assert.ok(daemon.builds - before < 10, `${daemon.builds - before} builds for ten changes`);
    assert.ok(daemon.builds - before >= 1);
  } finally {
    daemon.close();
  }
});

test("W2 (c): a run that writes a file reports a new generation; one that does not, does not", async () => {
  const { core: daemon } = await core();
  try {
    const quiet = (await daemon.handle("/run", { command: "true" })).reply as { ranOn: number; changedTo?: number; exitCode: number };
    assert.deepEqual([quiet.exitCode, quiet.changedTo], [0, undefined]);
    const wrote = (await daemon.handle("/run", { command: "echo made > src/made-by-run.txt" })).reply as { ranOn: number; changedTo?: number };
    assert.equal(wrote.changedTo, wrote.ranOn + 1);
    const ignored = (await daemon.handle("/run", { command: "mkdir -p node_modules/x && echo x > node_modules/x/i.js" })).reply as { changedTo?: number };
    assert.equal(ignored.changedTo, undefined, "a command that writes only ignored files changed nothing of the workspace");
  } finally {
    daemon.close();
  }
});

test("W2 (d): two callers at once both get an answer from a generation that holds both their changes' predecessors, and neither an older one", async () => {
  const { root, core: daemon } = await core({ buildMs: 80 });
  try {
    writeFileSync(join(root, "src", "f0.ts"), "export const who = 'first';\n");
    const first = daemon.handle("/run", { command: "cat src/f0.ts" });
    await sleep(10);
    writeFileSync(join(root, "src", "f0.ts"), "export const who = 'second';\n");
    const second = daemon.handle("/run", { command: "cat src/f0.ts" });
    const [a, b] = (await Promise.all([first, second])).map(answer => answer.reply as { ranOn: number; output: string; where: { applied: number } });
    assert.ok(b!.ranOn >= a!.ranOn);
    assert.equal(b!.output, "export const who = 'second';\n", "the caller who asked after the second change runs on it");
    assert.ok(a!.ranOn >= 1 && a!.where.applied >= a!.ranOn);
  } finally {
    daemon.close();
  }
});

test("W2 (e): a failed build returns the failure, and a command still runs beside it, said first to have run on what was running before; a check, and a command in a service that is not running, are refused; the next change is built and clears it", async () => {
  let failing = false;
  // api has two replicas, both stopped; worker has two and the first is stopped; db has one, running.
  const ranIn: Array<string | undefined> = [];
  const { root, core: daemon } = await core({
    fail: () => failing,
    serviceRunning: async service => (service === "api" ? { running: false, why: "p-api-1 is exited, exit 1; p-api-2 is exited, exit 0" } : service === "worker" ? { running: true, container: "p-worker-2" } : service === "db" ? { running: true, container: "p-db-1" } : undefined),
    runner: where => (ranIn.push(where.container), { argv: ["sh", "-c"] }),
  });
  try {
    await daemon.barrier();
    const good = daemon.applied;
    failing = true;
    writeFileSync(join(root, "src", "f0.ts"), "this does not build\n");
    // A check of a generation that failed: refused, nothing run (there is nothing to check).
    const { reply } = await daemon.handle("/run", { command: "echo this must not run", check: true });
    const answer = reply as { buildFailed?: { generation: number; service?: string; lines: string[] }; exitCode?: number; output: string; where: { applied: number; generation: number; failed?: { generation: number; service?: string } } };
    assert.deepEqual([answer.exitCode, answer.output], [undefined, ""], "nothing ran for a check");
    // A command runs all the same (ruled on the debug loop: a failed migration must not stop `psql`): in the
    // workspace, and in a service that is running. The reply carries the failure and the line that leads it.
    type Beside = { exitCode?: number; output: string; ranOn?: number; buildFailed?: { generation: number }; ranBesideFailure?: { generation: number; service?: string; lines: string[]; said: string }; notRunning?: { service: string; said: string } };
    const ran = (await daemon.handle("/run", { command: "echo ran beside" })).reply as Beside;
    assert.deepEqual([ran.exitCode, ran.output, ran.ranOn, ran.buildFailed], [0, "ran beside\n", good, undefined]);
    assert.deepEqual(ran.ranBesideFailure, { generation: answer.where.generation, service: "api", lines: ["npm error 404", "ERROR: failed to build"], said: `Generation ${answer.where.generation} failed in api: this command ran against what was running before the failed edit (generation ${good}).` });
    // In a service that is running: run in the container that is running, which for a service with replicas need
    // not be the first (found live: api's first replica was stopped, its second ran, and the command was refused).
    const inDb = (await daemon.handle("/run", { command: "echo in db", in: { service: "db" } })).reply as Beside;
    const inWorker = (await daemon.handle("/run", { command: "echo in worker", in: { service: "worker" } })).reply as Beside;
    assert.deepEqual([inDb.notRunning, inDb.exitCode, inDb.output, inWorker.exitCode, inWorker.output, ranIn.slice(-2)], [undefined, 0, "in db\n", 0, "in worker\n", ["p-db-1", "p-worker-2"]]);
    // In a service none of whose containers is running: refused, with why, and with what starts them (run live:
    // an edit to the service's files restarted both stopped replicas in 8.6 s, and so did an edit that was built).
    const inApi = (await daemon.handle("/run", { command: "true", in: { service: "api" } })).reply as Beside;
    assert.deepEqual([inApi.exitCode, inApi.output, inApi.buildFailed?.generation], [undefined, "", answer.where.generation]);
    assert.deepEqual(inApi.notRunning, { service: "api", said: `Nothing was run: no container of api is running (p-api-1 is exited, exit 1; p-api-2 is exited, exit 0), and generation ${answer.where.generation} failed in api. Its containers are started by the next edit to the service's own files (its dev server does not answer, so they are restarted) or by the next apply (rlocal up, or an edit that is built). Its last output is in its logs. A command in a service that is running, or in the workspace, still runs.` });
    assert.equal(answer.where.applied, good, "applied stays at the last generation that built");
    assert.deepEqual(answer.where.failed, { generation: answer.where.generation, service: "api" });
    // A read is not a core result about running code: it still answers, and says the generation failed.
    const read = (await daemon.handle("/read", { files: [{ path: "src/f0.ts" }] })).reply as { where: { failed?: unknown }; files: Array<{ content: string }> };
    assert.equal(read.files[0]!.content, "this does not build\n");
    assert.ok(read.where.failed);
    failing = false;
    writeFileSync(join(root, "src", "f0.ts"), "export const fixed = true;\n");
    const fixed = (await daemon.handle("/run", { command: "cat src/f0.ts" })).reply as { output: string; where: { failed?: unknown; applied: number; generation: number } };
    assert.deepEqual([fixed.output, fixed.where.failed, fixed.where.applied], ["export const fixed = true;\n", undefined, fixed.where.generation]);
    // With no failure on record the same holds: refused only when no container of the service runs, and said without one.
    const still = (await daemon.handle("/run", { command: "true", in: { service: "api" } })).reply as { output: string; exitCode?: number; buildFailed?: unknown; notRunning?: { said: string } };
    assert.deepEqual([still.exitCode, still.buildFailed], [undefined, undefined]);
    assert.match(still.notRunning!.said, /^Nothing was run: no container of api is running \(p-api-1 is exited, exit 1; p-api-2 is exited, exit 0\)\. Its containers are started by the next edit/);
  } finally {
    daemon.close();
  }
});

test("the daemon's routes: an edit is one generation, returned in its reply; a refused edit runs nothing; a request asked twice by id is done once", async () => {
  const { root, state, core: daemon } = await core();
  try {
    const read = (await daemon.handle("/read", { files: [{ path: "src/f1.ts" }] })).reply as { where: { generation: number }; files: Array<{ hash: string }> };
    const edited = (await daemon.handle("/edit", { operations: [{ op: "replace", path: "src/f1.ts", old: "v1 = 0", new: "v1 = 1", hash: read.files[0]!.hash }, { op: "write", path: "src/new.ts", content: "export {};\n" }] }, "req-1")).reply as { ok: boolean; generation: number; rebuilds: string[]; hashes: Record<string, string> };
    assert.deepEqual([edited.ok, edited.generation, edited.rebuilds], [true, read.where.generation + 1, ["api"]]);
    // The same request id again (the connection dropped before the reply arrived): the stored reply, and nothing done twice.
    const again = (await daemon.handle("/edit", { operations: [{ op: "replace", path: "src/f1.ts", old: "v1 = 0", new: "v1 = 1", hash: read.files[0]!.hash }] }, "req-1")).reply as { ok: boolean; generation: number };
    assert.deepEqual([again.ok, again.generation], [true, edited.generation]);
    assert.equal(daemon.workspace.generation, edited.generation);
    // A stale edit carried by a run: refused, and the command does not run.
    const refused = (await daemon.handle("/run", { command: "echo ran > src/ran.txt", edit: { operations: [{ op: "write", path: "src/f1.ts", content: "clobber\n", hash: read.files[0]!.hash }] } })).reply as { edit: { ok: boolean; refused: { reason: string } }; exitCode?: number };
    assert.deepEqual([refused.edit.ok, refused.edit.refused.reason, refused.exitCode, existsSync(join(root, "src", "ran.txt"))], [false, "stale", undefined, false]);
    // An edit and a command in one request: the command runs on the generation of the edit.
    const both = (await daemon.handle("/run", { command: "cat src/f2.ts", edit: { operations: [{ op: "replace", path: "src/f2.ts", hash: sha(root, "src/f2.ts"), old: "v2 = 0", new: "v2 = 2" }] } })).reply as { output: string; ranOn: number; edit: { generation: number } };
    assert.deepEqual([both.output, both.ranOn >= both.edit.generation], ["export const v2 = 2;\n", true]);
    // once: recorded, and reported instead of run again.
    const once = (await daemon.handle("/run", { command: "echo x >> counter.txt; cat counter.txt", once: "migrate-1" })).reply as { output: string; recorded?: boolean };
    const twice = (await daemon.handle("/run", { command: "echo x >> counter.txt; cat counter.txt", once: "migrate-1" })).reply as { output: string; recorded?: boolean };
    assert.deepEqual([once.output, once.recorded, twice.output, twice.recorded, readFileSync(join(root, "counter.txt"), "utf8")], ["x\n", undefined, "x\n", true, "x\n"]);
    // list and search see the workspace, not what it ignores.
    const listed = (await daemon.handle("/list", { path: "src" })).reply as { entries: Array<{ path: string; type: string }> };
    assert.ok(listed.entries.some(entry => entry.path === "src/new.ts" && entry.type === "file"));
    const globbed = (await daemon.handle("/list", { glob: "src/**/*.ts" })).reply as { entries: Array<{ path: string }> };
    assert.ok(globbed.entries.length >= 20 && globbed.entries.every(entry => entry.path.endsWith(".ts")));
    const found = (await daemon.handle("/search", { pattern: "v2 = 2", context: 1, max: 5 })).reply as { matches: Array<{ path: string; line: number; text: string }> };
    assert.deepEqual(found.matches.map(match => [match.path, match.line]), [["src/f2.ts", 1]]);
    assert.equal((await daemon.handle("/nope", {})).status, 404);
  } finally {
    daemon.close();
  }
  // applied is on disk: the process that replaces this one does not start from nothing.
  const kept = JSON.parse(readFileSync(join(state, "applied.json"), "utf8")) as { applied: number };
  assert.equal(kept.applied, daemon.applied);
});

test("W22: a request from inside the machine never gets the previous build's answer without being told: held until its generation is applied, or refused in words", async () => {
  let failing = false;
  const { root, core: daemon } = await core({ buildMs: 150, fail: () => failing });
  try {
    await daemon.barrier();
    // Nothing pending: passes at once, with the generation that is live.
    const idle = await daemon.hold("api");
    assert.deepEqual([idle.status, idle.headers["X-Rlocal-Generation"], idle.headers["X-Rlocal-Pending"]], [200, String(daemon.applied), undefined]);

    // Edit natively, ask at once with the build slowed: held, then passed with the edit's generation.
    writeFileSync(join(root, "src", "f0.ts"), "export const held = 1;\n");
    const began = Date.now();
    const held = await daemon.hold("api");
    assert.equal(held.status, 200);
    assert.ok(Date.now() - began >= 100, "it waited for the build");
    assert.equal(held.headers["X-Rlocal-Generation"], String(daemon.workspace.generation), "the response carries the generation of the edit");

    // X-Rlocal-Wait: 0 gets the 503 at once, naming the generation; and a service the pending generation does not rebuild is not held.
    writeFileSync(join(root, "src", "f0.ts"), "export const held = 2;\n");
    const at = Date.now();
    const noWait = await daemon.hold("api", { wait: false });
    assert.deepEqual([noWait.status, noWait.headers["Retry-After"], Date.now() - at < 120], [503, "2", true]);
    assert.match(noWait.body, /^rlocal: generation \d+ is still building \((building|queued)\); this is not your service answering\n$/);
    assert.equal(noWait.headers["X-Rlocal-Pending"], String(daemon.workspace.generation));
    await daemon.barrier();
    writeFileSync(join(root, "README.md"), "docs only\n");
    const other = Date.now();
    const untouched = await daemon.hold("api");
    assert.deepEqual([untouched.status, Date.now() - other < 120], [200, true]);
    assert.equal(untouched.headers["X-Rlocal-Pending"], String(daemon.workspace.generation), "passed, and told a newer generation is on its way");
    await daemon.barrier();

    // The build made to exceed the bound: 503 naming the generation and that it is still building.
    writeFileSync(join(root, "src", "f0.ts"), "export const held = 3;\n");
    const late = await daemon.hold("api", { boundMs: 30 });
    assert.equal(late.status, 503);
    assert.match(late.body, /^rlocal: generation \d+ is still building \(building\) after 0 s; this is not your service answering\n$/);
    await daemon.barrier();

    // A failing build: 503 with the failure, never the old build's answer.
    failing = true;
    writeFileSync(join(root, "src", "f0.ts"), "this does not build\n");
    const broken = await daemon.hold("api");
    assert.equal(broken.status, 503);
    assert.match(broken.body, /^rlocal: generation \d+ failed to build: npm error 404 \| ERROR: failed to build; this is not your service answering\n$/);
  } finally {
    daemon.close();
  }
});

test("W22: the router asks the daemon before a local route's service, in a route block in the one order that works; a public route asks only for clients that are not browsers; the old path is untouched", async () => {
  const { caddyfile } = await import("../src/compose.ts");
  const { evaluate } = await import("../src/evaluate.ts");
  const { planLocal } = await import("../src/plan.ts");
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  const plan = planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 8080, hostPort: (_key: string, internal: number) => internal, secret: (key: string) => `secret-for-${key}`, overrides: {}, resolveRepo: (repo: string) => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2 });
  const without = caddyfile(plan);
  assert.ok(!without.includes("forward_auth") && !without.includes("X-Rlocal"), "no hold on the old path");
  const held = caddyfile(plan, undefined, 41234);
  const local = plan.router.routes.filter(route => !route.external);
  assert.ok(local.length > 0);
  for (const route of local) {
    const site = held.slice(held.indexOf(`http://${route.host}:${route.listen} {`));
    const block = site.slice(0, site.indexOf("\n}\n"));
    const order = ["route {", "request_header -X-Rlocal-Generation", "forward_auth host.docker.internal:41234 {", `uri /hold?service=${route.upstream}`, "copy_headers X-Rlocal-Generation", "reverse_proxy {", "header_down X-Rlocal-Generation {http.request.header.X-Rlocal-Generation}"].map(text => block.indexOf(text));
    assert.ok(order.every(index => index >= 0), `${route.host}: every directive is there`);
    assert.deepEqual(order, order.slice().sort((a, b) => a - b), `${route.host}: strip the caller's header, ask the daemon, then proxy`);
  }
  // A site a public address forwards to is never held: a person's preview sees what runs.
  const external = caddyfile({ ...plan, router: { ...plan.router, routes: plan.router.routes.map(route => ({ ...route, external: true })) } }, undefined, 41234);
  for (const route of plan.router.routes) {
    const site = external.slice(external.indexOf(`http://${route.host}:${route.listen} {`));
    const body = site.slice(0, site.indexOf("\n}\n"));
    // Held for every client but a browser and rlocal's own feed (docs/decisions.md "public-hold"; behaviour: the "public-hold (real Caddy)" test).
    assert.ok(body.includes(`forward_auth @rlocalHeld host.docker.internal:41234 {`) && body.includes("not header_regexp User-Agent ^Mozilla/") && body.includes("not header User-Agent rlocal-feed"), `${route.host}: the public site holds only clients that are not browsers`);
    // It says the generation from files beside the Caddyfile (the service's own, and what is pending), for a browser without asking the daemon.
    assert.ok(site.slice(0, site.indexOf("\n}\n")).includes(`header X-Rlocal-Generation {file./etc/caddy/gen/s-${route.upstream}}`) && site.slice(0, site.indexOf("\n}\n")).includes("header @rlocalPending X-Rlocal-Pending {file./etc/caddy/gen/pending}"), `${route.host}: generation headers on the public site`);
    // ...and the same service has a held site on the router's loopback port, for the machine's own shell.
    const local = external.slice(external.indexOf(`http://${route.upstream}.localhost:${plan.router.port} {`));
    assert.ok(external.includes(`http://${route.upstream}.localhost:${plan.router.port} {`) && local.slice(0, local.indexOf("\n}\n")).includes(`uri /hold?service=${route.upstream}`), `${route.upstream}: held at its local name`);
  }
});

test("ready is never reported before the daemon answers: up waits for a request to be answered, and its source says ready only after", async () => {
  const { SERVER_FILE, socketPath, waitForServer } = await import("../src/apply-client.ts");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");
  const base = realpathSync(scratchDir("rlocal-ready-"));
  const stateDir = join(base, ".railway", "local");
  mkdirSync(stateDir, { recursive: true });
  // No daemon: not ready, and the wait says so instead of passing.
  assert.equal(await waitForServer(stateDir, 150, 20), false);
  // Announced (the record is written when the process is spawned) but not listening yet: still not ready.
  const socket = socketPath(stateDir);
  rmSync(socket, { force: true });
  writeFileSync(join(stateDir, SERVER_FILE), JSON.stringify({ pid: process.pid, socket, stamp: "x", startedAt: new Date().toISOString(), args: [], instance: "" }));
  assert.equal(await waitForServer(stateDir, 150, 20), false);
  // It starts listening a moment later: the wait ends then, not before.
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ where: {}, entries: [] }));
    });
  });
  const began = Date.now();
  setTimeout(() => server.listen(socket), 200);
  try {
    assert.equal(await waitForServer(stateDir, 5000, 20), true);
    assert.ok(Date.now() - began >= 180, "it did not pass before the daemon listened");
  } finally {
    server.close();
  }
  // In `apply`, the wait comes after the last wave and before every line that says ready or live.
  const source = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const apply = source.slice(source.indexOf("async function apply("), source.indexOf("interface WatchResult"));
  const wait = apply.indexOf("await waitForServer(state.dir");
  assert.ok(wait > 0);
  for (const later of ["heading(`Ready in", "live in ${duration(", "watching.appliedLine("]) assert.ok(wait < apply.indexOf(later), `the daemon answers before ${later}`);
  assert.ok(apply.indexOf("up:wave-end") < wait);
});

test("W3 (daemon's half): the snapshot is a commit at refs/rlocal/wip/<branch> that holds the work in progress, and taking it touches neither the index, the tree, nor any hook or configuration", async () => {
  const { snapshot, WIP_PREFIX } = await import("../src/workspace.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  // A hook that would leave a mark if anything ran it, and a staged change the snapshot must not disturb.
  writeFileSync(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\ntouch \"$(git rev-parse --show-toplevel)/HOOK-RAN\"\n");
  chmodSync(join(root, ".git", "hooks", "pre-commit"), 0o755);
  writeFileSync(join(root, ".git", "hooks", "post-commit"), "#!/bin/sh\ntouch \"$(git rev-parse --show-toplevel)/HOOK-RAN\"\n");
  chmodSync(join(root, ".git", "hooks", "post-commit"), 0o755);
  const clean = snapshot(root, { stateDir: state });
  assert.deepEqual([clean.branch, clean.commit, clean.branches], ["main", undefined, ["main"]], "nothing in progress: no snapshot");

  writeFileSync(join(root, "src", "f0.ts"), "export const wip = 1;\n");
  git(root, "add", "src/f0.ts");
  writeFileSync(join(root, "src", "f1.ts"), "export const unstaged = 1;\n");
  writeFileSync(join(root, "src", "untracked.ts"), "export const fresh = 1;\n");
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(root, "node_modules", "dep", "i.js"), "ignored");
  const index = readFileSync(join(root, ".git", "index"));
  const config = readFileSync(join(root, ".git", "config"));
  const status = git(root, "status", "--porcelain");
  const taken = snapshot(root, { stateDir: state, generation: 7 });
  assert.equal(taken.ref, `${WIP_PREFIX}main`);
  assert.equal(git(root, "rev-parse", `${WIP_PREFIX}main`).trim(), taken.commit);
  assert.equal(git(root, "rev-parse", `${taken.commit}^`).trim(), git(root, "rev-parse", "HEAD").trim(), "its parent is HEAD");
  const files = git(root, "ls-tree", "-r", "--name-only", taken.commit!).split("\n");
  assert.ok(files.includes("src/untracked.ts") && !files.some(path => path.startsWith("node_modules")), "untracked files are in; ignored ones are not");
  assert.equal(git(root, "show", `${taken.commit}:src/f0.ts`), "export const wip = 1;\n");
  assert.equal(git(root, "show", `${taken.commit}:src/f1.ts`), "export const unstaged = 1;\n");
  assert.match(git(root, "log", "-1", "--format=%an <%ae> %s", taken.commit!), /^rlocal <rlocal@localhost> rlocal: work in progress on main \(generation 7\)/);
  // Nothing of the user's moved: index, configuration, status, and no hook ran.
  assert.ok(readFileSync(join(root, ".git", "index")).equals(index), "the index is byte-identical");
  assert.ok(readFileSync(join(root, ".git", "config")).equals(config));
  assert.equal(git(root, "status", "--porcelain"), status);
  assert.equal(existsSync(join(root, "HOOK-RAN")), false, "no hook ran");
  assert.ok(!git(root, "branch", "-a").includes("rlocal"), "no branch listing shows it");
  // The same tree again is the same snapshot; a commit of all of it leaves nothing in progress.
  assert.equal(snapshot(root, { stateDir: state }).commit, taken.commit);
  git(root, "add", "-A");
  git(root, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "two");
  assert.equal(snapshot(root, { stateDir: state }).commit, undefined);
  assert.equal(git(root, "for-each-ref", WIP_PREFIX).trim(), "");
});

test("W3 (daemon's half): branches named wip, wip/main, old, foo.1 and rlocal/x are all snapshotted; a snapshot whose branch is gone is dropped before the new one is written", async () => {
  const { snapshot, WIP_PREFIX } = await import("../src/workspace.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const wipOn = (branch: string, create = true) => {
    git(root, "checkout", "-q", ...(create ? ["-b", branch] : [branch]));
    writeFileSync(join(root, "src", "f0.ts"), `export const on = ${JSON.stringify(branch)};\n`);
    const taken = snapshot(root, { stateDir: state });
    assert.equal(taken.ref, `${WIP_PREFIX}${branch}`, branch);
    assert.equal(git(root, "show", `${taken.commit}:src/f0.ts`), `export const on = ${JSON.stringify(branch)};\n`);
    git(root, "checkout", "-q", "--", "src/f0.ts");
    git(root, "checkout", "-q", "main");
    return taken;
  };
  for (const branch of ["wip/main", "old", "foo.1", "rlocal/x"]) wipOn(branch);
  // main's own snapshot sits beside the snapshot of a branch called wip/main.
  writeFileSync(join(root, "src", "f1.ts"), "export const main = true;\n");
  assert.equal(snapshot(root, { stateDir: state }).ref, `${WIP_PREFIX}main`);
  assert.deepEqual(git(root, "for-each-ref", "--format=%(refname)", WIP_PREFIX).trim().split("\n").sort(), ["foo.1", "main", "old", "rlocal/x", "wip/main"].map(name => `${WIP_PREFIX}${name}`));
  git(root, "checkout", "-q", "--", "src/f1.ts");

  // wip/main is deleted and a branch wip is created: its snapshot can only be written once wip/main's is out of the way.
  git(root, "branch", "-q", "-D", "wip/main");
  const replaced = wipOn("wip");
  assert.deepEqual(replaced.dropped, [`${WIP_PREFIX}wip/main`], "the vanished branch's snapshot was dropped");
  assert.ok(replaced.commit, "and the new branch's snapshot written, in that order");
  // A rename the other way round, and a branch deleted with nothing in its place.
  git(root, "branch", "-q", "-m", "wip", "wip/again");
  git(root, "branch", "-q", "-D", "old");
  const after = wipOn("wip/again", false);
  assert.deepEqual(after.dropped.sort(), [`${WIP_PREFIX}old`, `${WIP_PREFIX}wip`]);
  assert.deepEqual(after.branches.sort(), ["foo.1", "main", "rlocal/x", "wip/again"]);
  // A detached HEAD has no branch to snapshot under: nothing is written, nothing breaks.
  git(root, "checkout", "-q", "--detach");
  assert.deepEqual([snapshot(root, { stateDir: state }).branch, snapshot(root, { stateDir: state }).commit], ["", undefined]);
});

test("W5: an untracked secret-named file is in no snapshot, and is named", async () => {
  const { snapshot } = await import("../src/workspace.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const secret = "sk_live_THIS_MUST_NOT_BE_IN_ANY_OBJECT";
  writeFileSync(join(root, ".env"), `KEY=${secret}\n`);
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, "config", "server.pem"), `-----BEGIN PRIVATE KEY-----\n${secret}\n`);
  writeFileSync(join(root, "src", "ordinary.ts"), "export {};\n");
  const taken = snapshot(root, { stateDir: state });
  assert.deepEqual(taken.leftOut, [".env", "config/server.pem"], "both are named");
  const files = git(root, "ls-tree", "-r", "--name-only", taken.commit!).split("\n");
  assert.ok(files.includes("src/ordinary.ts") && !files.includes(".env") && !files.includes("config/server.pem"));
  // No object the snapshot reaches holds the value.
  for (const object of git(root, "rev-list", "--objects", taken.commit!).split("\n").map(line => line.split(" ")[0]!).filter(Boolean)) {
    assert.ok(!execFileSync("git", ["-C", root, "cat-file", "-p", object], { encoding: "latin1", maxBuffer: 64 * 1024 * 1024 }).includes(secret), `object ${object}`);
  }
  // A secret-named file the user chose to track is the user's decision and stays in (it is in HEAD already).
  assert.ok(existsSync(join(root, ".env")), "the file itself is left where it is");
});

test("W3 (daemon's half): the daemon snapshots every generation by itself, and /snapshot answers with the snapshot of the tree as it is", async () => {
  const { WIP_PREFIX } = await import("../src/workspace.ts");
  const { root, core: daemon } = await core();
  try {
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "one");
    writeFileSync(join(root, "src", "f0.ts"), "export const wip = 1;\n");
    await daemon.workspace.flush();
    // Taken beside the daemon (git runs off its event loop): there within moments, not within the same turn.
    for (let tries = 0; tries < 100 && daemon.lastSnapshot?.generation !== daemon.workspace.generation; tries += 1) await sleep(30);
    assert.equal(git(root, "show", `${WIP_PREFIX}main:src/f0.ts`), "export const wip = 1;\n", "taken without anyone asking");
    assert.equal(daemon.lastSnapshot?.generation, daemon.workspace.generation);
    writeFileSync(join(root, "src", "f0.ts"), "export const wip = 2;\n");
    const { reply } = await daemon.handle("/snapshot", {});
    const taken = reply as { ref: string; commit: string; branches: string[]; generation: number; where: { generation: number } };
    assert.deepEqual([taken.ref, taken.branches, taken.generation], [`${WIP_PREFIX}main`, ["main"], taken.where.generation]);
    assert.equal(git(root, "show", `${taken.commit}:src/f0.ts`), "export const wip = 2;\n", "a write made just before the request is in it");
    assert.equal(git(root, "status", "--porcelain").trim(), "M src/f0.ts", "the working tree and index are the user's");
  } finally {
    daemon.close();
  }
});

// ---- the lock, seal, and the ready procedure ---------------------------------------------------------------------

async function sealable(overrides: Record<string, unknown> = {}) {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const did: string[] = [];
  const options = {
    root,
    stateDir: state,
    quietMs: 20,
    sandbox: { id: "aaaaaaaa-1111-2222-3333-444444444444" },
    build: async () => (did.push("build"), { ok: true }),
    stopServices: async () => (did.push("stop"), { ok: true }),
    startServices: async () => (did.push("start"), { ok: true }),
    removeContainers: async () => (did.push("remove"), { ok: true }),
    installGuard: async () => (did.push("guard"), { ok: true }),
    ...overrides,
  };
  return { root, state, did, options, make: (more: Record<string, unknown> = {}) => new WorkspaceCore({ ...options, ...more } as never).start() };
}

test("the hold over a capture (/hold, /release): it waits for the build in hand, then nothing is built until it lifts; an edit is answered at once and its generation starts at the lift; a /run that needs it waits and says so; it lifts by itself; refused when not open", async () => {
  let release: (() => void) | undefined;
  let hold = true;
  let built = 0;
  const { root, make } = await sealable({ build: () => ((built += 1), hold ? new Promise<{ ok: boolean }>(resolve => (release = () => resolve({ ok: true }))) : Promise.resolve({ ok: true })) });
  const daemon = make();
  const state = () => daemon.state() as { hold?: { until: string; by: string; forMs: number; queued: boolean }; builds: { started: number; building?: number } };
  try {
    // A build in hand: the hold is not given while it runs, and what it waits for is said.
    writeFileSync(join(root, "src", "f0.ts"), "export const edited = 1;\n");
    for (let tries = 0; !release && tries < 200; tries += 1) await sleep(20);
    assert.ok(release, "the build began");
    const refused = await daemon.handle("/hold", { waitSec: 0.2 });
    assert.equal(refused.status, 409);
    assert.equal((refused.reply as { held: boolean }).held, false);
    assert.match((refused.reply as { waitingFor: string[] }).waitingFor[0]!, /^generation \d+ is being built and applied$/);
    assert.equal(state().hold, undefined);
    // Asked again with time to wait: given as soon as the build ends.
    const asking = daemon.handle("/hold", { waitSec: 10, forSec: 60, by: "an automatic save" });
    await sleep(60);
    hold = false;
    release!();
    const taken = await asking;
    assert.equal(taken.status, 200);
    const reply = taken.reply as { held: boolean; until: string; forMs: number; generation: number; applied: number };
    assert.equal(reply.held, true);
    assert.equal(reply.forMs, 60_000);
    assert.equal(reply.applied, reply.generation, "what runs is the tree as it is");
    assert.equal(state().hold!.by, "an automatic save");
    assert.equal(state().hold!.queued, false);
    // Held: an edit is accepted and answered at once, and nothing is built for it.
    const before = built;
    const started = Date.now();
    const edit = await daemon.handle("/edit", { operations: [{ op: "write", path: "src/held.ts", content: "export const held = 1;\n" }] });
    assert.equal(edit.status, 200);
    assert.equal((edit.reply as { ok: boolean }).ok, true);
    assert.ok(Date.now() - started < 2000);
    await sleep(200);
    assert.equal(built, before, "no build starts under the hold");
    assert.equal(state().hold!.queued, true);
    assert.equal(state().builds.building, undefined);
    // A /run that needs nothing built would run; one that needs the queued generation waits behind the hold.
    const running = daemon.handle("/run", { command: "echo ran", timeoutSec: 20 });
    await sleep(300);
    assert.equal(built, before);
    // Asked again by its holder, with no time to wait, an edit's generation queued behind it: granted (found live:
    // it was answered held:false, the queued generation counted as work in hand), its time counted from now, the
    // hold's start as it was; still nothing is built.
    const untilBefore = state().hold!.until;
    await sleep(20);
    const again = await daemon.handle("/hold", { waitSec: 0, forSec: 60, by: "an automatic save" });
    assert.equal(again.status, 200);
    assert.deepEqual([(again.reply as { held: boolean }).held, (again.reply as { renewed?: boolean }).renewed, (again.reply as { queued?: boolean }).queued], [true, true, true]);
    assert.ok(Date.parse(state().hold!.until) > Date.parse(untilBefore), "its minute is counted anew");
    assert.equal(built, before);
    const lifted = (await daemon.handle("/release", {})).reply as { released: boolean; queued: boolean; heldMs: number };
    assert.deepEqual([lifted.released, lifted.queued], [true, true]);
    const ran = (await running).reply as { output: string; waitedBehindHold?: { ms: number; why: string } };
    assert.match(ran.output, /ran/);
    assert.ok(ran.waitedBehindHold && ran.waitedBehindHold.ms >= 200, "the answer says the hold lengthened it");
    assert.ok(lifted.heldMs >= 500, "one hold, counted from its first taking");
    assert.equal(built, before + 1, "the generations that waited are one build");
    assert.equal(state().hold, undefined);
    assert.deepEqual((await daemon.handle("/release", {})).reply.released, false);
    // It lifts by itself.
    const short = await daemon.takeHold({ forMs: 1000 });
    assert.equal(short.held, true);
    for (let tries = 0; state().hold && tries < 100; tries += 1) await sleep(30);
    assert.equal(state().hold, undefined);
    assert.match(String((daemon.release() as { note?: string }).note), /lifted by itself/);
    // Not open: refused, nothing held.
    assert.equal((await daemon.seal()).ok, true);
    const sealed = await daemon.handle("/hold", { waitSec: 0 });
    assert.equal(sealed.status, 409);
    assert.deepEqual((sealed.reply as { waitingFor: string[] }).waitingFor, ["the workspace is sealed, not open"]);
  } finally {
    hold = false;
    release?.();
    daemon.release();
    daemon.close();
  }
});

test("an unseal's start is finished by somebody: one that fails is said in /state (startFailed) and tried again by itself; a failure on record does not keep an unseal or a new daemon from making the start", async () => {
  const { START_AGAIN_MS } = await import("../src/workspace-server.ts");
  assert.deepEqual(START_AGAIN_MS, [10_000, 60_000]);
  let starts = 0;
  let fail = true;
  const { state, make } = await sealable({
    restartServices: async () => ((starts += 1), fail ? { ok: false, lines: ["launchpad is not running here any more: not applying the change."] } : { ok: true }),
  });
  const daemon = make();
  const said = () => daemon.state() as { down?: boolean; startFailed?: { generation: number; tries: number; lines: string[]; againInMs?: number } };
  try {
    await daemon.barrier(daemon.workspace.generation, 5000);
    assert.equal((await daemon.seal()).ok, true);
    // The caller does not wait (a fork's unseal): its answer says pending, and the daemon owns the end.
    const lifted = await daemon.unseal({ wait: false });
    assert.deepEqual(lifted.started, { ok: false, pending: true });
    for (let tries = 0; !said().startFailed && tries < 100; tries += 1) await sleep(20);
    assert.equal(starts, 1);
    assert.equal(said().down, true);
    assert.deepEqual([said().startFailed!.tries, said().startFailed!.againInMs, said().startFailed!.lines], [1, 10_000, ["launchpad is not running here any more: not applying the change."]]);
    // The public hold says the same in words meanwhile.
    assert.match((await daemon.hold("api", { boundMs: 50 })).body, /failed to build: launchpad is not running here any more/);
    // The retry (its timer is asked for here rather than waited ten seconds for): the start is made again and succeeds.
    fail = false;
    (daemon as unknown as { startTimer: { _onTimeout(): void } }).startTimer._onTimeout();
    for (let tries = 0; said().down && tries < 100; tries += 1) await sleep(20);
    assert.equal(starts, 2);
    assert.equal(said().down, undefined);
    assert.equal(said().startFailed, undefined, "said only while it is down");
    // A failure on record from a build before the seal: the unseal's start is made all the same.
    daemon.settle(daemon.workspace.generation, { ok: false, lines: ["an earlier failure"] });
    assert.equal((await daemon.seal()).ok, true);
    const again = await daemon.unseal({ wait: true });
    assert.equal(again.started?.ok, true);
    assert.equal(starts, 3);
    // A new daemon on a disk whose lock says open and down, with a failed start on record: it makes the start.
    fail = true;
    assert.equal((await daemon.seal()).ok, true);
    await daemon.unseal({ wait: true });
    assert.equal(said().down, true);
    daemon.close();
    fail = false;
    const before = starts;
    const successor = make();
    try {
      for (let tries = 0; (successor.state() as { down?: boolean }).down && tries < 150; tries += 1) await sleep(20);
      assert.equal((successor.state() as { down?: boolean }).down, undefined, "the successor finished the start");
      assert.equal(starts, before + 1);
    } finally {
      successor.close();
    }
  } finally {
    daemon.close();
  }
  void state;
});

test("a seal that has to wait says what it waits for, while it waits (/state.sealing) and in its step; it is bounded by its caller, and a wait that runs out reopens with the reason", async () => {
  let release: (() => void) | undefined;
  // The first build is held until the test lets it go; every later one ends at once.
  let hold = true;
  const { root, state, make } = await sealable({ build: () => (hold ? new Promise<{ ok: boolean }>(resolve => (release = () => resolve({ ok: true }))) : Promise.resolve({ ok: true })) });
  const daemon = make();
  try {
    // A build in hand: an edit was just saved and its generation is being built.
    writeFileSync(join(root, "src", "f0.ts"), "export const edited = 1;\n");
    for (let tries = 0; !release && tries < 200; tries += 1) await sleep(20);
    assert.ok(release, "the build began");
    const sealing = daemon.seal();
    await sleep(120);
    const during = daemon.state() as { lock: string; sealing?: { waitingFor: string; forMs: number } };
    assert.equal(during.lock, "sealing");
    assert.match(during.sealing!.waitingFor, /^generation \d+ is being built and applied$/);
    assert.ok(during.sealing!.forMs >= 100);
    hold = false;
    release!();
    const sealed = await sealing;
    assert.equal(sealed.ok, true);
    assert.match(sealed.steps![0]!.step, /^requests in flight and the build in hand \(waited for: generation \d+ is being built and applied\)$/);
    assert.equal((daemon.state() as { sealing?: unknown }).sealing, undefined, "nothing is waited for once it is sealed");
    assert.equal((await daemon.unseal({ wait: false })).ok, true);
    // (The unseal's own build is let through first.)
    const builds = () => (daemon.state() as { alive?: { work?: string[] } }).alive?.work?.some(work => /being built/.test(work));
    for (let tries = 0; tries < 15 || (builds() && tries < 200); tries += 1) await sleep(20);
    assert.ok(!builds());
    // A command running through /run: named as that, and the caller's bound ends the wait with the reason.
    const gate = join(state, "release-run");
    const running = daemon.handle("/run", { command: `while [ ! -f '${gate}' ]; do sleep 0.1; done`, timeoutSec: 30 });
    await sleep(300);
    const gaveUp = (await daemon.handle("/seal", { waitSec: 0.4 }).finally(() => writeFileSync(gate, ""))).reply as { ok: boolean; reason?: string };
    assert.equal(gaveUp.ok, false);
    assert.match(gaveUp.reason ?? "", /^1 command is running through \/run \(a call returns at its own time limit; the command goes on\) did not finish in 0 s: the seal was given up and the workspace is open$/);
    assert.equal(daemon.lock, "open");
    writeFileSync(gate, "");
    await running;
    // Nothing in hand: the step's line is as it always was.
    const plain = await daemon.seal();
    assert.equal(plain.ok, true);
    assert.equal(plain.steps![0]!.step, "requests in flight and the build in hand");
  } finally {
    release?.();
    daemon.close();
  }
});

test("the lock: sealed serves reads and makes an edit or a run wait, then says sealed; closing refuses them at once; what changed meanwhile is listed", async () => {
  const { root, did, make } = await sealable();
  const daemon = make();
  try {
    daemon.sealedWaitMs = 120;
    writeFileSync(join(root, "src", "f0.ts"), "export const wip = 1;\n");
    const sealed = await daemon.seal();
    assert.equal(sealed.ok, true);
    assert.deepEqual([daemon.lock, sealed.manifest?.branch, sealed.manifest?.head, sealed.manifest?.sandboxId], ["sealed", "main", git(root, "rev-parse", "HEAD").trim(), "aaaaaaaa-1111-2222-3333-444444444444"]);
    assert.equal(git(root, "show", "refs/rlocal/wip/main:src/f0.ts"), "export const wip = 1;\n", "the work in progress was committed by the seal");
    assert.ok(did.includes("stop"), "the workload containers were stopped and removed");
    assert.equal((await daemon.handle("/read", { files: [{ path: "src/f0.ts" }] })).status, 200, "reads are served");
    const began = Date.now();
    const edit = await daemon.handle("/edit", { operations: [{ op: "write", path: "src/new.ts", content: "x" }] });
    assert.deepEqual([edit.status, (edit.reply as { error: string }).error, Date.now() - began >= 100], [423, "sealed for fork/save: nothing can be edited or run until it is lifted", true]);
    assert.equal(existsSync(join(root, "src", "new.ts")), false);
    assert.equal((await daemon.handle("/run", { command: "touch src/ran.txt" })).status, 423);
    // Nothing stops a process in the machine writing a file: the watcher keeps counting, and the result lists it.
    writeFileSync(join(root, "src", "f1.ts"), "written while sealed\n");
    await daemon.workspace.flush();
    const lifted = await daemon.unseal();
    assert.deepEqual([lifted.ok, lifted.changedWhileSealed, daemon.lock], [true, ["src/f1.ts"], "open"]);
    assert.ok(did.includes("start"));
    // An edit that was waiting when the seal is lifted goes through.
    await daemon.seal();
    daemon.sealedWaitMs = 5000;
    const waiting = daemon.handle("/edit", { operations: [{ op: "write", path: "src/after.ts", content: "after\n" }] });
    await sleep(60);
    await daemon.unseal();
    assert.equal((await waiting).status, 200);
    assert.equal(readFileSync(join(root, "src", "after.ts"), "utf8"), "after\n");
    // closing: set by destroy, never left.
    assert.equal((await daemon.handle("/close", {})).status, 200);
    const at = Date.now();
    const refused = await daemon.handle("/edit", { operations: [{ op: "write", path: "src/late.ts", content: "x" }] });
    assert.deepEqual([refused.status, Date.now() - at < 100, existsSync(join(root, "src", "late.ts"))], [423, true, false]);
    assert.equal((await daemon.handle("/read", { files: [{ path: "src/f0.ts" }] })).status, 200);
    assert.equal((await daemon.unseal()).ok, false);
  } finally {
    daemon.close();
  }
});

test("seal: a container that will not stop reopens the lock and is named; a request in flight is waited for", async () => {
  const { root, make } = await sealable({ stopServices: async () => ({ ok: false, container: "launchpad-db-1" }) });
  const daemon = make();
  try {
    const refusedSeal = await daemon.seal();
    assert.deepEqual([refusedSeal.ok, refusedSeal.container, daemon.lock], [false, "launchpad-db-1", "open"]);
    assert.match(refusedSeal.reason ?? "", /launchpad-db-1 would not stop/);
    assert.equal((await daemon.handle("/edit", { operations: [{ op: "write", path: "src/x.ts", content: "x" }] })).status, 200, "open again");
  } finally {
    daemon.close();
  }
  const second = await sealable();
  const other = second.make();
  try {
    const running = other.handle("/run", { command: "sleep 0.3; echo done > src/slow.txt" });
    await sleep(80);
    const sealed = await other.seal();
    assert.equal(sealed.ok, true);
    assert.equal(readFileSync(join(second.root, "src", "slow.txt"), "utf8"), "done\n", "the run in flight finished before the seal was taken");
    assert.equal(git(second.root, "show", "refs/rlocal/wip/main:src/slow.txt"), "done\n", "and what it wrote is in the sealed snapshot");
    await running;
  } finally {
    other.close();
  }
  void root;
});

test("W6: a copied disk serves nothing and runs nothing until it is on its own branch behind a verified guard; an impossible step ends in failed", async () => {
  // The original is sealed; "the copy" is the same disk seen by a daemon with another sandbox id.
  const original = await sealable();
  const first = original.make();
  writeFileSync(join(original.root, "src", "f0.ts"), "export const carried = 1;\n");
  writeFileSync(join(original.root, "untracked.txt"), "kept\n");
  await first.seal();
  first.close();
  const copyId = "bbbbbbbb-9999-8888-7777-666666666666";
  const order: string[] = [];
  let variables = false;
  const hooks = {
    sandbox: { id: copyId },
    removeContainers: async () => (order.push("remove"), { ok: true }),
    installGuard: async () => (order.push("guard"), { ok: true }),
    startServices: async () => (order.push("start"), { ok: true }),
    haveVariables: () => variables,
  };

  // Client withheld: the procedure stops at step 8, in `preparing`; no service is started and every request is refused.
  let copy = original.make(hooks);
  let state = await copy.ready({ kind: "fork" });
  assert.deepEqual([state.lock, (state.step as { n: number }).n], ["preparing", 8]);
  assert.deepEqual(order, ["remove", "guard"], "containers removed, then the guard, and nothing started");
  for (const route of ["/read", "/edit", "/run", "/list", "/search", "/snapshot", "/seal"]) {
    const refused = await copy.handle(route, { files: [{ path: "src/f0.ts" }], operations: [], command: "true", pattern: "x" });
    assert.equal(refused.status, 503, `${route} is refused while preparing`);
    assert.match((refused.reply as { error: string }).error, /^not ready: step 8 /);
  }
  // It is on its own branch already, with the modified and the untracked file kept.
  assert.equal(git(original.root, "symbolic-ref", "--short", "HEAD").trim(), "main-bbbbbbbb");
  assert.equal(readFileSync(join(original.root, "src", "f0.ts"), "utf8"), "export const carried = 1;\n");
  assert.equal(readFileSync(join(original.root, "untracked.txt"), "utf8"), "kept\n");
  copy.close();

  // Killed after any step: the next caller (a new daemon on the same disk) completes it. A stale index.lock is no obstacle.
  writeFileSync(join(original.root, ".git", "index.lock"), "");
  variables = true;
  copy = original.make(hooks);
  state = await copy.ready({ kind: "fork" });
  assert.deepEqual([state.lock, state.step, existsSync(join(original.root, ".git", "index.lock"))], ["open", undefined, false]);
  assert.equal(order.at(-1), "start");
  assert.ok(order.lastIndexOf("guard") < order.lastIndexOf("start") && order.lastIndexOf("remove") < order.lastIndexOf("guard"), "remove, then the guard, then start: every time");
  assert.equal(copy.manifest().sandboxId, copyId);
  assert.equal((await copy.handle("/read", { files: [{ path: "src/f0.ts" }] })).status, 200, "served once open");
  // Asked again with the same id: it is the original of itself now; nothing is redone.
  const count = order.length;
  await copy.ready({ kind: "fork" });
  assert.equal(order.length, count);
  copy.close();

  // HEAD moved after the seal: not a failure; reported.
  const moved = await sealable();
  const base = moved.make();
  await base.seal();
  base.close();
  git(moved.root, "commit", "-q", "--allow-empty", "-m", "after the seal");
  const movedCopy = moved.make({ sandbox: { id: copyId } });
  const reported = await movedCopy.ready({ kind: "restore" });
  assert.equal(reported.lock, "open");
  assert.match(String(reported.headMoved), /^HEAD moved after the seal: [0-9a-f]{12} → [0-9a-f]{12}$/);
  assert.equal(git(moved.root, "symbolic-ref", "--short", "HEAD").trim(), "main", "a restore keeps the branch");
  movedCopy.close();

  // The guard cannot be installed: failed, terminal, nothing started, everything refused with the step and the reason.
  const unguarded = await sealable();
  // A copy by its manifest, which names its source (a daemon names its sandbox at its first start on a disk).
  mkdirSync(unguarded.state, { recursive: true });
  writeFileSync(join(unguarded.state, "manifest.json"), JSON.stringify({ sandboxId: "the-source-of-this-disk" }));
  const started: string[] = [];
  const noGuard = unguarded.make({ sandbox: { id: copyId }, installGuard: async () => ({ ok: false, detail: "nft: operation not permitted" }), startServices: async () => (started.push("start"), { ok: true }) });
  const failed = await noGuard.ready({ kind: "fork" });
  assert.deepEqual([failed.lock, (failed.step as { n: number; reason: string }).n, (failed.step as { reason: string }).reason], ["failed", 2, "nft: operation not permitted"]);
  assert.deepEqual(started, []);
  const refused = await noGuard.handle("/run", { command: "true" });
  assert.equal(refused.status, 503);
  assert.match((refused.reply as { error: string }).error, /failed to become ready at step 2 .*nft: operation not permitted\. It can only be destroyed\.$/);
  assert.equal((await noGuard.ready({ kind: "fork" })).lock, "failed", "failed is terminal");
  noGuard.close();

  // A corrupt repository: failed at step 4.
  const corrupt = await sealable();
  writeFileSync(join(corrupt.root, ".git", "HEAD"), "this is not a ref\n");
  mkdirSync(corrupt.state, { recursive: true });
  writeFileSync(join(corrupt.state, "manifest.json"), JSON.stringify({ sandboxId: "the-source-of-this-disk" }));
  const broken = corrupt.make({ sandbox: { id: copyId } });
  const result = await broken.ready({ kind: "fork" });
  assert.deepEqual([result.lock, (result.step as { n: number }).n], ["failed", 4]);
  broken.close();
});

// ---- restart supervision (W12) -------------------------------------------------------------------------------------

test("W12: a service configured never, on-failure with a limit, and always is restarted (or not) accordingly; never after a stop someone asked for", async () => {
  const { restartDecision } = await import("../src/docker.ts");
  const crashed = { code: 3, asked: false };
  assert.equal(restartDecision("no", crashed, 0).restart, false);
  assert.equal(restartDecision("always", crashed, 5).restart, true);
  assert.equal(restartDecision("always", { code: 0, asked: false }, 0).restart, true, "always, whatever the exit code");
  assert.equal(restartDecision("on-failure", crashed, 50).restart, true, "no limit given: it keeps trying");
  assert.equal(restartDecision("on-failure", { code: 0, asked: false }, 0).restart, false, "it exited 0: not a failure");
  assert.deepEqual([0, 1, 2].map(restarts => restartDecision("on-failure:2", crashed, restarts).restart), [true, true, false]);
  assert.match(restartDecision("on-failure:2", crashed, 2).why, /restarted 2 times, its limit/);
  for (const policy of ["always", "on-failure", "on-failure:3"]) assert.equal(restartDecision(policy, { code: 137, asked: true }, 0).restart, false, `${policy}: stopped on purpose`);
  // The wait doubles from 100 ms and stops at a minute.
  assert.deepEqual([0, 1, 2, 3, 20].map(restarts => restartDecision("always", crashed, restarts).afterMs), [100, 200, 400, 800, 60_000]);
});

test("W12: on the workspace path every workload container has Docker's policy `no` and carries its own in a label; the old path is as it was", async () => {
  const { render } = await import("../src/compose.ts");
  const { RESTART_LABEL } = await import("../src/docker.ts");
  const { evaluate } = await import("../src/evaluate.ts");
  const { planLocal } = await import("../src/plan.ts");
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  const plan = planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 8080, hostPort: (_key: string, internal: number) => internal, secret: (key: string) => `secret-for-${key}`, overrides: {}, resolveRepo: (repo: string) => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2 });
  const old = realpathSync(scratchDir("rlocal-compose-"));
  const before = render(plan, old).compose.services;
  assert.ok(Object.values(before).some(service => service.restart && service.restart !== "no"), "the old path leaves restarts to Docker");
  assert.ok(Object.values(before).every(service => !service.labels?.[RESTART_LABEL]));
  const state = realpathSync(scratchDir("rlocal-compose-"));
  writeFileSync(join(state, "hold-port"), "41234\n");
  const after = render(plan, state).compose.services;
  for (const [key, service] of Object.entries(after)) {
    if (key === "railway-router") continue;
    if (before[key]!.restart === undefined) continue;
    assert.equal(service.restart, "no", `${key}: Docker starts it never by itself`);
    assert.equal(service.labels?.[RESTART_LABEL], before[key]!.restart, `${key}: its own policy is carried`);
  }
});

test("W12 (local Docker): the daemon restarts by policy, stops at the limit, leaves a stopped container stopped, starts nothing while not allowed, and reconciles at start", { skip: !existsSync("/var/run/docker.sock") && !process.env.DOCKER_HOST }, async () => {
  const { RestartSupervisor, RESTART_LABEL } = await import("../src/docker.ts");
  const project = `rlocal-w12-${process.pid}`;
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const make = (name: string, policy: string, command: string) => docker("create", "--name", `${project}-${name}`, "--restart", "no", "--label", `com.docker.compose.project=${project}`, "--label", `com.docker.compose.service=${name}`, "--label", `${RESTART_LABEL}=${policy}`, "--entrypoint", "sh", "caddy:2-alpine", "-c", command);
  const starts = (name: string) => Number(docker("inspect", "--format", "{{.State.StartedAt}}|{{.State.Status}}", `${project}-${name}`).length > 0) && docker("events", "--since", "120s", "--until", "0s", "--filter", `container=${project}-${name}`, "--filter", "event=start", "--format", "{{.Action}}").split("\n").filter(Boolean).length;
  let allowed = true;
  let supervisor: InstanceType<typeof RestartSupervisor> | undefined;
  try {
    make("limited", "on-failure:2", "exit 3");
    make("never", "no", "exit 3");
    make("forever", "always", "sleep 1; exit 0");
    make("stopped", "always", "sleep 300");
    make("downed", "on-failure", "test -f /tmp/second || { touch /tmp/second; exit 4; }; sleep 300");
    // One that died while no daemon was there: found and started when the daemon starts.
    docker("start", `${project}-downed`);
    await sleep(1500);
    assert.equal(docker("inspect", "--format", "{{.State.Status}}", `${project}-downed`), "exited", "Docker itself restarts nothing (policy no)");
    supervisor = new RestartSupervisor(project, () => allowed);
    await sleep(500);
    assert.deepEqual(await supervisor.reconcile(), [`${project}-downed`]);
    for (const name of ["limited", "never", "forever", "stopped"]) docker("start", `${project}-${name}`);
    await sleep(6000);
    assert.equal(starts("limited"), 3, "started once, restarted twice, then left at its limit");
    assert.equal(starts("never"), 1);
    assert.ok(starts("forever") >= 3, "always: again and again, exit 0 included");
    assert.equal(docker("inspect", "--format", "{{.State.Status}}", `${project}-downed`), "running");
    // A stop someone asked for is not undone, whatever the policy.
    docker("stop", "-t", "1", `${project}-stopped`);
    await sleep(2500);
    assert.equal(docker("inspect", "--format", "{{.State.Status}}", `${project}-stopped`), "exited");
    assert.equal(starts("stopped"), 1);
    // Not allowed (sealed, preparing): nothing is started, however the policy reads.
    allowed = false;
    const frozen = starts("forever");
    await sleep(4000);
    assert.ok(starts("forever") <= frozen + 1, "at most the restart already under way");
    assert.equal(docker("inspect", "--format", "{{.State.Status}}", `${project}-forever`), "exited");
    assert.ok(supervisor.log.some(entry => entry.did === "left" && /not open/.test(entry.why)));
  } finally {
    supervisor?.close();
    const ids = docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`).split("\n").filter(Boolean);
    if (ids.length) docker("rm", "-f", ...ids);
  }
});

test("W6 (y2): the daemon starts no carried container in a boot whose guard it has not verified, exit 255 included; once verified it does; Docker is awaited throughout", async () => {
  const { RestartSupervisor, WaveRetries } = await import("../src/docker.ts");
  const { guardGate } = await import("../src/isolation.ts");
  type Event = { action: string; id: string; exitCode?: number; at?: number; service: string };
  const queue: Event[] = [];
  let wake: (() => void) | undefined;
  const events = {
    wait: (ms: number) => new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, Math.min(ms, 20)); }),
    drain: () => queue.splice(0) as never,
    close: () => undefined,
  };
  const calls: string[] = [];
  // The disk as a copy of an unsealed source holds it: an app and a database, both exited 255, each with its policy.
  const run = async (args: string[]) => {
    await sleep(5);
    calls.push(args.slice(0, 1).concat(args.at(-1)!).join(" "));
    if (args[0] === "ps") return { status: 0, stdout: "aaa|launchpad-api-1|on-failure|Exited (255) 2 minutes ago\nbbb|launchpad-db-1|always|Exited (255) 2 minutes ago\nccc|launchpad-web-1|on-failure|Exited (0) 2 minutes ago\n", stderr: "" };
    if (args[0] === "inspect") return { status: 0, stdout: args.some(arg => arg.includes("{{.Name}}")) ? "on-failure|/launchpad-api-1\n" : "on-failure\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  // The guard cannot be installed yet (nft answers nothing); later it can. The gate asks again each time until it holds, then never again.
  let verifies = 0;
  let nft = false;
  const gate = guardGate(async () => {
    verifies += 1;
    if (!nft) throw new Error("the guard that keeps it off the environment's services could not be installed (nft: no such table)\nNothing was started.");
    return { state: "on", attached: [], detail: "" };
  });
  const supervisor = new RestartSupervisor("launchpad", gate, { run, events });
  try {
    assert.deepEqual(await supervisor.reconcile(), [], "no guard verified by this daemon: nothing is started");
    assert.ok(!calls.some(call => call.startsWith("start")), "not one docker start");
    assert.deepEqual(supervisor.log.map(entry => [entry.container, entry.did]), [["launchpad-api-1", "left"], ["launchpad-db-1", "left"]]);
    assert.match(supervisor.log[0]!.why, /guard has not been verified in this boot.*could not be installed \(nft: no such table\)/);
    assert.ok(!/Nothing was started/.test(supervisor.log[0]!.why), "one line");
    // /state carries them (`notStarted`): one line a container, its newest reason; gone once it is started.
    const { WorkspaceCore } = await import("../src/workspace-server.ts");
    const stated = new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }), notStarted: () => supervisor.notStarted() });
    const left = () => (stated.state() as { notStarted?: Array<{ container: string; why: string }> }).notStarted;
    assert.deepEqual(left()?.map(row => row.container), ["launchpad-api-1", "launchpad-db-1"]);
    assert.match(left()![0]!.why, /guard has not been verified/);
    // A container that dies while the guard is unverified is left too, by the same word.
    queue.push({ action: "die", id: "aaa", exitCode: 255, service: "api" });
    wake?.();
    for (let tries = 0; supervisor.log.length < 3 && tries < 200; tries += 1) await sleep(10);
    assert.match(supervisor.log[2]!.why, /guard has not been verified/);
    assert.ok(!calls.some(call => call.startsWith("start")));
    assert.equal(verifies, 2);
    // Verified: what the policy says runs is started, and the guard is not asked for again.
    nft = true;
    assert.deepEqual(await supervisor.reconcile(), ["launchpad-api-1", "launchpad-db-1"]);
    assert.deepEqual(calls.filter(call => call.startsWith("start")), ["start aaa", "start bbb"]);
    assert.equal(left(), undefined, "started: nothing is left to say");
    await supervisor.reconcile();
    assert.equal(verifies, 3, "a verification that held is not repeated");
    // A gate that says false (sealed, preparing) or throws starts nothing either.
    const sealed = new RestartSupervisor("launchpad", () => false, { run, events: { ...events, drain: () => [] as never } });
    assert.deepEqual(await sealed.reconcile(), []);
    assert.match(sealed.log[0]!.why, /not open/);
    sealed.close();
    const broken = new RestartSupervisor("launchpad", () => { throw new Error("no"); }, { run, events: { ...events, drain: () => [] as never } });
    assert.deepEqual(await broken.reconcile(), []);
    broken.close();
    // The apply's own retries ask Docker the same awaited way; a container whose policy is being read is not "dead".
    const retries = new WaveRetries(run);
    const asking = retries.died("aaa", 255, 1, 2, 1000);
    assert.equal(retries.has("aaa"), true);
    assert.equal(await asking, true);
    assert.deepEqual(await retries.run(1000 + 100), ["aaa"]);
    // Started again and listed as exited before its `die` event is read (a service that exits at once): still not
    // "dead". The event says which exit it was; at the limit nothing more is owed, and the wave's wait says
    // "keeps crashing" instead of failing it on the listing the moment after it said "still trying".
    assert.equal(retries.has("aaa"), true);
    assert.equal(await retries.died("aaa", 255, 2, 3, 2000), true);
    assert.deepEqual(await retries.run(2000 + 200), ["aaa"]);
    assert.equal(retries.has("aaa"), true);
    assert.equal(await retries.died("aaa", 255, 3, 3, 3000), false);
    assert.equal(retries.has("aaa"), false);
    // An exit that is not a crash (code 0) is reported too: the container is not held as "restarting" for ever.
    assert.equal(await retries.died("bbb", 255, 1, 3, 4000), true);
    assert.deepEqual(await retries.run(4000 + 100), ["bbb"]);
    retries.exited("bbb");
    assert.equal(retries.has("bbb"), false);
  } finally {
    supervisor.close();
  }
});

test("what the guard held is finished by somebody (found live: a container held while the guard could not be installed stayed down under a later daemon whose guard could, and /state said nothing): the supervisor asks again and starts it; a successor daemon takes it as due whatever its exit code; a hold by the lock is the lock's to finish", async () => {
  const { RestartSupervisor } = await import("../src/docker.ts");
  const { guardGate } = await import("../src/isolation.ts");
  type Event = { action: string; id: string; exitCode?: number; at?: number; service: string };
  const queue: Event[] = [];
  const events = { wait: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.min(ms, 15))), drain: () => queue.splice(0) as never, close: () => undefined };
  const starts: string[] = [];
  // The process of api-1 was killed (137, nobody asked Docker to): by its policy it runs.
  const run = async (args: string[]) => {
    if (args[0] === "ps") return { status: 0, stdout: "aaa|launchpad-api-1|on-failure|Exited (137) 1 minute ago\nbbb|launchpad-api-2|on-failure|Exited (137) 3 minutes ago\n", stderr: "" };
    if (args[0] === "inspect") return { status: 0, stdout: "on-failure|/launchpad-api-1\n", stderr: "" };
    if (args[0] === "start") starts.push(args.at(-1)!);
    return { status: 0, stdout: "", stderr: "" };
  };
  const heldFile = join(scratchDir("rlocal-state-"), "workspace", "not-started.json");
  let nft = false;
  const gateOf = () => guardGate(async () => {
    if (!nft) throw new Error("the guard could not be installed (Operation not permitted)");
    return { state: "on", attached: [], detail: "" };
  });
  // (1) The same daemon: held, said, asked again by itself, started when the guard can be verified.
  const first = new RestartSupervisor("launchpad", gateOf(), { run, events, heldFile, owner: "sbx-1", retryMs: 40 });
  try {
    queue.push({ action: "die", id: "aaa", exitCode: 137, service: "api" });
    for (let tries = 0; first.notStarted().length === 0 && tries < 400; tries += 1) await sleep(10);
    assert.deepEqual(first.notStarted().map(row => row.container), ["launchpad-api-1"]);
    assert.match(first.notStarted()[0]!.why, /guard has not been verified in this boot/);
    assert.deepEqual(JSON.parse(readFileSync(heldFile, "utf8")), { owner: "sbx-1", held: ["launchpad-api-1"] });
    await sleep(120);
    assert.deepEqual(starts, [], "still refused: asked again, nothing started");
    nft = true;
    for (let tries = 0; starts.length === 0 && tries < 200; tries += 1) await sleep(10);
    assert.deepEqual(starts, ["aaa"]);
    assert.deepEqual([first.notStarted(), existsSync(heldFile)], [[], false]);
    assert.match(first.log.at(-1)!.why, /held until this machine's guard was verified/);
  } finally {
    first.close();
  }
  // (2) Across daemons: held by one that goes; its successor's reconcile starts it though it exited 137 (which,
  // unseen, reads as "stopped on purpose"), and not api-2, which nobody owed a start.
  await sleep(40);
  nft = false;
  starts.length = 0;
  const second = new RestartSupervisor("launchpad", gateOf(), { run, events, heldFile, owner: "sbx-1", retryMs: 60_000 });
  queue.push({ action: "die", id: "aaa", exitCode: 137, service: "api" });
  for (let tries = 0; !existsSync(heldFile) && tries < 400; tries += 1) await sleep(10);
  second.close();
  assert.ok(existsSync(heldFile));
  nft = true;
  const third = new RestartSupervisor("launchpad", gateOf(), { run, events: { ...events, drain: () => [] as never }, heldFile, owner: "sbx-1" });
  try {
    assert.deepEqual(await third.reconcile(), ["launchpad-api-1"]);
    assert.deepEqual([starts, existsSync(heldFile)], [["aaa"], false]);
  } finally {
    third.close();
  }
  // Down when the daemon started, due by its policy, kept from it by the guard and owed by nobody before: owed now, started when the guard holds.
  nft = false;
  starts.length = 0;
  const always = async (args: string[]) => (args[0] === "ps" ? { status: 0, stdout: "ccc|launchpad-worker-1|always|Exited (1) 1 minute ago\n", stderr: "" } : await run(args));
  const fourth = new RestartSupervisor("launchpad", gateOf(), { run: always, events: { ...events, drain: () => [] as never }, heldFile, owner: "sbx-1", retryMs: 60_000 });
  try {
    assert.deepEqual([await fourth.reconcile(), fourth.notStarted().map(row => row.container)], [[], ["launchpad-worker-1"]]);
    nft = true;
    assert.deepEqual([await fourth.retry(), starts, fourth.notStarted(), existsSync(heldFile)], [["launchpad-worker-1"], ["ccc"], [], false]);
  } finally {
    fourth.close();
  }
  // Another machine's record (a copy of the disk) owes nothing here.
  mkdirSync(dirname(heldFile), { recursive: true });
  writeFileSync(heldFile, JSON.stringify({ owner: "sbx-1", held: ["launchpad-api-1"] }));
  starts.length = 0;
  const copy = new RestartSupervisor("launchpad", gateOf(), { run, events: { ...events, drain: () => [] as never }, heldFile, owner: "sbx-2" });
  assert.deepEqual([await copy.reconcile(), starts], [[], []]);
  copy.close();
  // (3) Held by the lock (sealed, preparing): not owed by the supervisor; the unseal or the ready procedure starts the services.
  const sealed = new RestartSupervisor("launchpad", () => false, { run, events, heldFile: join(scratchDir("rlocal-state-"), "not-started.json"), owner: "sbx-1", retryMs: 30 });
  try {
    queue.push({ action: "die", id: "aaa", exitCode: 255, service: "api" });
    for (let tries = 0; sealed.notStarted().length === 0 && tries < 400; tries += 1) await sleep(10);
    assert.match(sealed.notStarted()[0]!.why, /not open/);
    assert.deepEqual(await sealed.retry(), []);
    // (4) And when somebody else starts it (the unseal, ready, an apply), or removes it, the row goes: found live,
    // a daemon with its lock open still listed five rows "the workspace is not open" from its bring-up.
    queue.push({ action: "start", id: "aaa", service: "api" });
    for (let tries = 0; sealed.notStarted().length !== 0 && tries < 400; tries += 1) await sleep(10);
    assert.deepEqual(sealed.notStarted(), []);
    queue.push({ action: "die", id: "aaa", exitCode: 255, service: "api" });
    for (let tries = 0; sealed.notStarted().length === 0 && tries < 400; tries += 1) await sleep(10);
    queue.push({ action: "destroy", id: "aaa", service: "api" });
    for (let tries = 0; sealed.notStarted().length !== 0 && tries < 400; tries += 1) await sleep(10);
    assert.deepEqual(sealed.notStarted(), []);
  } finally {
    sealed.close();
  }
});

test("the restart code holds no synchronous Docker call (src/docker.ts): a die event cannot stop the daemon answering", () => {
  const source = readFileSync(new URL("../src/docker.ts", import.meta.url), "utf8");
  const from = source.indexOf("export class WaveRetries");
  const to = source.indexOf("close(): void", source.indexOf("export class RestartSupervisor"));
  assert.ok(from > 0 && to > from);
  assert.ok(!/spawnSync|execSync|execFileSync/.test(source.slice(from, to)));
  // And the daemon gives its supervisor the gate: the lock open AND the guard verified by this process.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  // The guard is asked at the daemon's own start, before the core starts; the gate only reads that answer.
  const made = cli.slice(cli.indexOf("const supervisor = new RestartSupervisor("), cli.indexOf("void supervisor.reconcile()"));
  assert.ok(made.includes("new RestartSupervisor(slug, async () => {") && made.includes("await guardNow.gate()") && !made.includes("ensureGuard("));
  const asked = cli.indexOf("const guardNow = guardAtStart(");
  assert.ok(asked > 0 && asked < cli.indexOf("  core.start();") && cli.slice(asked, asked + 300).includes("ensureGuard(resolveAttached("));
  assert.ok(cli.includes("guard: () => guardNow.said()"));
});

test("guard-at-start: the guard is asked once as the record is made, the gate only reads the answer and installs nothing, /state says a guard that could not be installed, and a later install by ready or an apply puts it right", async () => {
  const { guardAtStart } = await import("../src/isolation.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  let asked = 0;
  let nft = false;
  const verify = async () => {
    asked += 1;
    await sleep(20);
    if (!nft) throw new Error("the guard could not be installed (Operation not permitted)\nsecond line");
    return { state: "on" as const, attached: [], detail: "installed and read back" };
  };
  const failing = guardAtStart(verify, { now: () => 1_800_000_000_000 });
  assert.equal(asked, 1, "asked at the start, before anybody asks the gate");
  // The gate waits for the start's asking and reads it; asked again and again it installs nothing.
  assert.match(String(await failing.gate()), /guard has not been verified in this boot, so nothing found on the disk is started \(the guard could not be installed \(Operation not permitted\)\)/);
  nft = true;
  assert.notEqual(await failing.gate(), true);
  assert.equal(asked, 1);
  assert.deepEqual(failing.said(), { verified: false, detail: "the guard could not be installed (Operation not permitted)", at: 1_800_000_000_000, attempts: 1, nextAt: 1_800_000_010_000 });
  // /state says it.
  const core = new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }), guard: () => failing.said() });
  assert.deepEqual(core.state().guard, { verified: false, detail: "the guard could not be installed (Operation not permitted)", at: "2027-01-15T08:00:00.000Z", attempts: 1, nextAt: "2027-01-15T08:00:10.000Z" });
  // Ready's step 2 or an apply installs it: the record is theirs to put right, and the gate reads that.
  assert.equal((await failing.again()).state, "on");
  assert.equal(asked, 2);
  assert.equal(await failing.gate(), true);
  assert.deepEqual(core.state().guard, { verified: true, state: "on", detail: "installed and read back", at: "2027-01-15T08:00:00.000Z", attempts: 2 });
  // A later install that fails is said too, and holds what is found from then on.
  await assert.rejects(failing.again(async () => { throw new Error("nft went away"); }));
  assert.notEqual(await failing.gate(), true);
  failing.close();
  // The daemon asks again by itself: 10 s apart for the first minute, then once a minute.
  const { guardRetryDelay } = await import("../src/isolation.ts");
  assert.deepEqual([0, 10_000, 59_999, 60_000, 600_000].map(guardRetryDelay), [10_000, 10_000, 10_000, 60_000, 60_000]);
  // A guard that fails twice, then holds: nobody applies, nobody asks; the record asks, says its attempts and the
  // last error meanwhile, and the first success releases what was held, once.
  let tries = 0;
  let released = 0;
  const waits: number[] = [];
  const twice = guardAtStart(
    async () => {
      tries += 1;
      if (tries <= 2) throw new Error(`nft said no (${tries})`);
      return { state: "on" as const, attached: [], detail: "installed and read back" };
    },
    { delay: since => (waits.push(since), 25), onVerified: () => void (released += 1) },
  );
  assert.match(String(await twice.gate()), /nft said no \(1\)/);
  assert.deepEqual([twice.said()?.verified, twice.said()?.attempts, released], [false, 1, 0]);
  for (let waited = 0; twice.said()?.attempts !== 2 && waited < 300; waited += 1) await sleep(5);
  assert.deepEqual([twice.said()?.verified, twice.said()?.attempts, twice.said()?.detail, typeof twice.said()?.nextAt, released], [false, 2, "nft said no (2)", "number", 0]);
  for (let waited = 0; !twice.said()?.verified && waited < 300; waited += 1) await sleep(5);
  assert.deepEqual([await twice.gate(), tries, twice.said()?.attempts, twice.said()?.nextAt, released, waits.length], [true, 3, 3, undefined, 1, 2]);
  await sleep(80);
  assert.deepEqual([tries, released], [3, 1], "verified: it asks no more");
  twice.close();
  // And the daemon gives it the release: what the supervisor owes is asked for at once.
  const source = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(source.includes("{ onVerified: () => void restarts?.retry() }"));
  // Verified at the start: open at once, and not on a private network there is nothing to guard.
  const none = guardAtStart(async () => ({ state: "none" as const, attached: [], detail: "not on a Railway private network" }));
  assert.equal(await none.gate(), true);
  assert.equal(none.said()?.state, "none");
  // A daemon given no record says nothing of a guard.
  assert.equal("guard" in new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }) }).state(), false);
});

test("a check's /run answer carries each check's row (group, what was asked of what, pass or fail, what was seen), bounded: the laptop's view is built from the daemon's own check", async () => {
  const { checkRows } = await import("../src/check.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const rows = checkRows([
    { group: "Health", ok: true, subject: "api", what: "answers", target: "http://api:3000/health", detail: "200" },
    { group: "Isolation", ok: false, subject: "this machine", what: "cannot reach", target: "10.0.0.7:5432", detail: "x".repeat(900), extra: "dropped" } as never,
  ]);
  assert.deepEqual(rows[0], { group: "Health", ok: true, subject: "api", what: "answers", target: "http://api:3000/health", detail: "200" });
  assert.deepEqual([rows[1]!.detail.length, "extra" in rows[1]!], [400, false]);
  assert.equal(checkRows(Array.from({ length: 500 }, () => rows[0]!)).length, 400);
  const core = new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }), check: async () => ({ passed: 1, failed: 1, failures: ["Isolation: …"], results: rows }) }).start();
  try {
    const reply = (await core.handle("/run", { check: true })).reply as { check: { passed: number; failed: number; results: typeof rows } };
    assert.deepEqual([reply.check.passed, reply.check.failed, reply.check.results.map(row => `${row.group}:${row.ok}`)], [1, 1, ["Health:true", "Isolation:false"]]);
  } finally {
    core.close();
  }
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes("results: checkRows(results)"));
});

test("a check asked at a generation and tree already recorded as verified answers from the record, and no probe runs; an edit, an apply, a commit, a failed check or again: true makes it a real run", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  let probes = 0;
  let failed = 0;
  const rows = [{ group: "Health", ok: true, subject: "api", what: "answers", target: "http://api:3000/health", detail: "200" }];
  const make = () => new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }), check: async () => ((probes += 1), { passed: 1 - failed, failed, results: rows.map(row => ({ ...row, ok: !failed })) }) }).start();
  type Reply = { ranOn: number; check: { passed: number; failed: number; results: typeof rows; fromRecord?: true; verifiedAt?: string } };
  let daemon = make();
  const ask = async (body: Record<string, unknown> = {}) => (await daemon.handle("/run", { check: true, ...body })).reply as Reply;
  try {
    const first = await ask();
    assert.deepEqual([probes, first.check.fromRecord, first.check.passed], [1, undefined, 1]);
    // The same generation and tree: the record answers, with the recorded rows and when it was verified.
    const second = await ask();
    assert.deepEqual([probes, second.check.fromRecord, second.check.passed, second.check.failed, second.check.results, second.ranOn], [1, true, 1, 0, rows, first.ranOn]);
    assert.equal(second.check.verifiedAt, (daemon.state() as { verified: { at: string } }).verified.at);
    // again: true runs the probes.
    assert.deepEqual([(await ask({ again: true })).check.fromRecord, probes], [undefined, 2]);
    // A command in the same request can change what a probe sees: a real run.
    assert.deepEqual([(await ask({ command: "true" })).check.fromRecord, probes], [undefined, 3]);
    // An edit (a new generation): a real run, and then its record answers.
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 41;\n");
    const edited = await ask();
    assert.deepEqual([edited.check.fromRecord, probes, edited.ranOn > first.ranOn], [undefined, 4, true]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 4]);
    // A commit with no change of files (the generation stands, the commit does not): a real run.
    git(root, "commit", "-q", "--allow-empty", "-m", "two");
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 5]);
    // An apply from outside (the same generation applied again: the containers may be new ones): a real run,
    // and what was verified stays said.
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 5]);
    const generation = await daemon.beginExternal();
    daemon.settle(generation, { ok: true });
    assert.equal((daemon.state() as { verified: { generation: number } }).verified.generation, generation);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 6]);
    // A successor daemon answers from the record on disk.
    daemon.close();
    daemon = make();
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 6]);
    // A check that fails records nothing, so it is never answered from a record; nor is the one after it.
    failed = 1;
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 42;\n");
    assert.deepEqual([(await ask()).check.failed, probes], [1, 7]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 8]);
  } finally {
    daemon.close();
  }
});

test("/state's guard sentence is the kernel's table as read when asked, not what the daemon last installed (decision guard-state-reads-the-table; found live: a client's own apply added and removed an attached host and /state went on saying the old sentence)", async () => {
  const { guardAtStart, readGuard } = await import("../src/isolation.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  // The read: nothing installed, one `nft list`; off a private network nothing is asked at all.
  const ran: string[][] = [];
  const PRIVATE = "nameserver fd12::10\nsearch railway.internal\n";
  const table = (attached: string[]) => `table inet rlocal_guard {\n ip6 daddr fd12::/16 counter reject\n ip daddr 10.128.0.0/9 counter reject\n${attached.map(name => ` ip6 daddr fd12::1 counter accept comment "attached: ${name}"\n`).join("")}}`;
  let held: string[] | undefined = [];
  const run = async (program: string, args: string[]) => (ran.push([program, ...args]), held ? { status: 0, stdout: table(held), stderr: "" } : { status: 1, stdout: "", stderr: "Error: No such file or directory" });
  const first = await readGuard(PRIVATE, run);
  // (The ranges in this made-up table are whatever the real rules name; what is read is judged by guardRead, tested elsewhere.)
  assert.deepEqual(ran, [["nft", "list", "table", "inet", "rlocal_guard"]]);
  assert.ok(first.state === "on" || first.state === "open");
  assert.deepEqual([(await readGuard("nameserver 8.8.8.8\n", run)).state, ran.length], ["none", 1]);

  // In /state: the daemon's own install said "rejected"; another process then let web through, and later took it away.
  const own = guardAtStart(async () => ({ state: "on" as const, attached: [], detail: "new connections to the private network are rejected" }), { now: () => 1_800_000_000_000 });
  await own.gate();
  let reads = 0;
  let now: { state: string; detail: string } | undefined = { state: "on", detail: "new connections to the private network are rejected, except to web" };
  let fails = false;
  const core = new WorkspaceCore({
    root: scratchDir("rlocal-root-"),
    stateDir: scratchDir("rlocal-state-"),
    quietMs: 20,
    build: async () => ({ ok: true }),
    guard: () => own.said(),
    guardTable: async () => {
      reads += 1;
      if (fails) throw new Error("nft went away\nsecond line");
      return now;
    },
  });
  type Said = { verified: boolean; state?: string; detail: string; at: string; attempts?: number; read?: true; installed?: { state?: string; detail: string; at: string }; readFailed?: string };
  const asked = async () => ((await core.handle("/state", {})).reply as { guard: Said }).guard;
  const before = Date.now();
  const one = await asked();
  assert.deepEqual([one.verified, one.state, one.detail, one.read, one.attempts], [true, "on", "new connections to the private network are rejected, except to web", true, 1]);
  assert.deepEqual(one.installed, { state: "on", detail: "new connections to the private network are rejected", at: "2027-01-15T08:00:00.000Z" });
  assert.ok(Date.parse(one.at) >= before && Date.parse(one.at) <= Date.now(), "at is the time of the read");
  // One read serves the askings of a second; after it, the table is read again and says what it holds then.
  await asked();
  assert.equal(reads, 1);
  now = { state: "on", detail: "new connections to the private network are rejected" };
  await sleep(1050);
  const two = await asked();
  assert.deepEqual([reads, two.detail, two.read], [2, "new connections to the private network are rejected", true]);
  // A table with no guard is said as that, while `verified` stays the daemon's own (what its gate reads).
  now = { state: "open", detail: "on the environment's private network with no guard" };
  await sleep(1050);
  const open = await asked();
  assert.deepEqual([open.verified, open.state, open.detail], [true, "open", "on the environment's private network with no guard"]);
  // A read that fails says so and leaves the last own install as the sentence.
  fails = true;
  await sleep(1050);
  const failed = await asked();
  assert.deepEqual([failed.state, failed.detail, failed.at, failed.readFailed, failed.read], ["on", "new connections to the private network are rejected", "2027-01-15T08:00:00.000Z", "nft went away", undefined]);
  // The synchronous state (no read) is the own record, as before; and the daemon gives its core the reader.
  assert.deepEqual(core.state().guard, { verified: true, state: "on", detail: "new connections to the private network are rejected", at: "2027-01-15T08:00:00.000Z", attempts: 1 });
  assert.ok(readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8").includes("guard: () => guardNow.said(), guardTable: () => readGuard()"));
  own.close();
  core.close();
});

test("the daemon's id written into its manifest at its first start: a write that fails is said in /state and tried again at the next settle; and the guard is asked for the plan last applied", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const root = scratchDir("rlocal-root-");
  const state = scratchDir("rlocal-state-");
  // The write's own temporary file cannot be made: a directory stands where it would be.
  const blocked = join(state, `manifest.json.tmp-${process.pid}`);
  mkdirSync(blocked, { recursive: true });
  const core = new WorkspaceCore({ root, stateDir: state, quietMs: 20, autoBuild: false, sandbox: { id: "sbx-first" }, build: async () => ({ ok: true }) }).start();
  try {
    const said = (core.state() as { manifestUnnamed?: string }).manifestUnnamed;
    assert.match(String(said), /this sandbox's id could not be written into its manifest \(.*\): a copy of this disk would name no source; tried again each time a build or an apply ends/);
    assert.equal(existsSync(join(state, "manifest.json")) ? JSON.parse(readFileSync(join(state, "manifest.json"), "utf8")).sandboxId ?? "" : "", "");
    // Still failing at a settle: still said.
    core.settle(await core.beginExternal(), { ok: true });
    assert.ok((core.state() as { manifestUnnamed?: string }).manifestUnnamed);
    // It can be written now: the next settle writes it, and /state says nothing more of it.
    rmSync(blocked, { recursive: true, force: true });
    core.settle(await core.beginExternal(), { ok: false });
    assert.equal(JSON.parse(readFileSync(join(state, "manifest.json"), "utf8")).sandboxId, "sbx-first");
    assert.equal("manifestUnnamed" in core.state(), false);
  } finally {
    core.close();
  }
  // A write that holds says nothing.
  const fine = new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: scratchDir("rlocal-state-"), quietMs: 20, autoBuild: false, sandbox: { id: "sbx-fine" }, build: async () => ({ ok: true }) }).start();
  assert.equal("manifestUnnamed" in fine.state(), false);
  fine.close();
  // The guard's attached hosts are the plan's last applied, in every asking the daemon makes (its start and retry,
  // ready's step 2), and an apply installs it for the plan it applies: never the plan the daemon started with.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.equal(cli.includes("first.plan.attached"), false);
  assert.equal(cli.split("ensureGuard(resolveAttached(Object.fromEntries(current.plan.attached.map(").length - 1, 2);
  const apply = cli.slice(cli.indexOf("async function apply("));
  assert.ok(apply.includes("const guard = await ensureGuard(resolveAttached(Object.fromEntries(plan.attached.map(entry => [entry.name, entry.host])))).then(daemonGuard?.took, daemonGuard?.failed);"));
  assert.ok(cli.indexOf("let current = first;") < cli.indexOf("const guardNow = guardAtStart("));
});

test("verified is the last check's answer (review round 19, c1): a failed check withdraws an earlier pass; the record does not answer after a command ended or a container died, started or restarted; on a copy it is the source's and neither verifies nor answers", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { RestartSupervisor, workloadChangedSince } = await import("../src/docker.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  let probes = 0;
  let failed = 0;
  let changed: string | undefined;
  const make = (id = "sbx-source") =>
    new WorkspaceCore({ root, stateDir: state, quietMs: 20, sandbox: { id }, build: async () => ({ ok: true }), workloadChanged: async () => changed, check: async () => ((probes += 1), failed ? { passed: 0, failed: 1, failures: ["Health: api answers -> http://api:3000/health: connection refused"] } : { passed: 1, failed: 0, results: [] }) }).start();
  type Said = { verified?: { generation: number; head: string }; lastCheckFailed?: { at: string; generation: number; head: string; tree: string; failures?: string[] }; verifiedInSource?: { sandbox: string; at: string; generation: number; head: string; tree: string } };
  type Reply = { check: { failed: number; fromRecord?: true } };
  let daemon = make();
  const ask = async (body: Record<string, unknown> = {}) => (await daemon.handle("/run", { check: true, ...body })).reply as Reply;
  const said = async () => [daemon.state() as Said, (await daemon.handle("/git", {})).reply as Said];
  const head = git(root, "rev-parse", "HEAD").trim();
  const tree = git(root, "rev-parse", "HEAD^{tree}").trim();
  try {
    // (1) Pass, then fail, then ship: nothing was edited, the head and tree are the same, and the pass is withdrawn.
    assert.equal((await ask()).check.failed, 0);
    for (const answer of await said()) assert.deepEqual([answer.verified?.head, "lastCheckFailed" in answer], [head, false]);
    failed = 1;
    assert.equal((await ask({ again: true })).check.failed, 1);
    for (const answer of await said()) {
      assert.equal("verified" in answer, false, "what a ship reads: no verified record");
      assert.deepEqual([answer.lastCheckFailed?.head, answer.lastCheckFailed?.tree, answer.lastCheckFailed?.failures?.length, typeof answer.lastCheckFailed?.at], [head, tree, 1, "string"]);
    }
    assert.equal(daemon.verified(), undefined);
    // A failure is never answered from; the next pass is the record again.
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 3]);
    failed = 0;
    assert.deepEqual([(await ask()).check.failed, probes], [0, 4]);
    for (const answer of await said()) assert.deepEqual([answer.verified?.head, "lastCheckFailed" in answer], [head, false]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 4]);

    // (2) Pass, a container dies (or starts, or is restarted), check: a real run, which says what is so now.
    changed = "launchpad-api-1 ended at 12:00:00";
    failed = 1;
    const afterDeath = await ask();
    assert.deepEqual([afterDeath.check.fromRecord, afterDeath.check.failed, probes], [undefined, 1, 5]);
    changed = undefined;
    failed = 0;
    await ask();
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 6]);
    // A source that cannot say (Docker not answering) is a real run too.
    daemon.close();
    daemon = new WorkspaceCore({
      root,
      stateDir: state,
      quietMs: 20,
      sandbox: { id: "sbx-source" },
      build: async () => ({ ok: true }),
      workloadChanged: async () => {
        throw new Error("docker");
      },
      check: async () => ((probes += 1), { passed: 1, failed: 0 }),
    }).start();
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 7]);
    daemon.close();
    daemon = make();
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 7]);
    // A command that ended since (an earlier request, any door): it can change rows, and neither generation nor tree shows it.
    await daemon.handle("/run", { command: "true", name: "migrate" });
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 8]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 8]);
    // An agent host registered in this sandbox (decision record-repeat-needs-health-and-no-host): its own shell
    // runs what /run never sees, so a repeated check is always a real run; gone, the record answers again.
    daemon.setHost(process.pid, ["claude"]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 9]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 10]);
    rmSync(join(state, "host.json"), { force: true });
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 10]);
    probes -= 2;
    // One still running is the same (it ends by itself in a few seconds).
    await daemon.handle("/run", { command: "sleep 4", name: "long", timeoutSec: 1 });
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 9]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 10]);

    // (3) Pass, copy, ship: the same disk under another sandbox's daemon. The record is its source's.
    daemon.close();
    const record = JSON.parse(readFileSync(join(state, "verified.json"), "utf8")) as { sandbox: string; generation: number; at: string };
    assert.equal(record.sandbox, "sbx-source");
    daemon = make("sbx-copy");
    for (const answer of await said()) {
      assert.deepEqual(["verified" in answer, "lastCheckFailed" in answer], [false, false]);
      assert.deepEqual(answer.verifiedInSource, { sandbox: "sbx-source", at: record.at, generation: record.generation, head, tree });
    }
    assert.equal(daemon.verified(), undefined);
  } finally {
    daemon.close();
  }

  // What the daemon's source of "a container changed" is: the supervisor's events, and Docker's own times.
  type Event = { action: string; id: string; exitCode?: number; service: string };
  const queue: Event[] = [];
  const supervisor = new RestartSupervisor("launchpad", () => true, { run: async () => ({ status: 1, stdout: "", stderr: "" }), events: { wait: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.min(ms, 15))), drain: () => queue.splice(0) as never, close: () => undefined } });
  try {
    const before = Date.now();
    assert.equal(supervisor.changedSince(0), undefined);
    for (const [action, word] of [["die", "died"], ["start", "started"], ["destroy", "was removed"]] as const) {
      queue.push({ action, id: "abcdef0123456789", service: "api" });
      for (let tries = 0; !supervisor.changedSince(before)?.includes(word) && tries < 200; tries += 1) await sleep(10);
      assert.equal(supervisor.changedSince(before), `a container (abcdef012345) ${word}`);
    }
    assert.equal(supervisor.changedSince(Date.now() + 60_000), undefined);
  } finally {
    supervisor.close();
  }
  const at = Date.parse("2026-12-06T12:00:00Z");
  const dockerSays = (lines: string[]) => async (args: string[]) => (args[0] === "ps" ? { status: 0, stdout: "a\nb\n", stderr: "" } : { status: 0, stdout: lines.join("\n"), stderr: "" });
  const never = "0001-01-01T00:00:00Z";
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays([`/launchpad-api-1|running|2026-12-06T11:00:00.5Z|${never}`, "/launchpad-predeploy-1|exited|2026-12-06T11:00:00Z|2026-12-06T11:00:05Z"])), undefined);
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays([`/launchpad-api-1|running|2026-12-06T12:00:07.123Z|${never}`])), "launchpad-api-1 started at 12:00:07");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays(["/launchpad-api-1|exited|2026-12-06T11:00:00Z|2026-12-06T12:03:00Z"])), "launchpad-api-1 ended at 12:03:00");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays(["/launchpad-api-1|restarting|2026-12-06T11:00:00Z|2026-12-06T11:30:00Z"])), "launchpad-api-1 is restarting");
  assert.equal(await workloadChangedSince("launchpad", at, async () => ({ status: 1, stdout: "", stderr: "no" })), "Docker did not answer");
  // Every service healthy NOW: up and unhealthy has not died, and no event or time says so.
  const old = "2026-12-06T11:00:00Z";
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays([`/launchpad-db-1|running|${old}|${never}|healthy|0`, `/launchpad-api-1|running|${old}|${never}|unhealthy|0`])), "launchpad-api-1 is unhealthy now");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays([`/launchpad-api-1|running|${old}|${never}|starting|0`])), "launchpad-api-1 is starting now");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays([`/launchpad-api-1|paused|${old}|${never}|healthy|0`])), "launchpad-api-1 is paused");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays([`/launchpad-api-1|exited|${old}|2026-12-06T11:20:00Z||137`])), "launchpad-api-1 is down (it ended with 137)");
  // Healthy, or with no health check at all, and a one-off that ended with 0: nothing to say.
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays([`/launchpad-db-1|running|${old}|${never}|healthy|0`, `/launchpad-worker-1|running|${old}|${never}||0`, `/launchpad-predeploy-1|exited|${old}|2026-12-06T11:00:05Z||0`])), undefined);
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes("workloadChanged: async (sinceMs, recorded, probed) => restarts?.changedSince(sinceMs) ?? (await workloadChangedSince(slug, sinceMs, undefined, recorded, probed)),"));
  assert.ok(cli.includes("workload: async () => await workloadIds(slug),"));
});

test("the record's limits narrowed (review round 20 e2, e3; decision record-limits-named): a host that was alive since the record, a recorded container gone, no container at all, a record that cannot be written, a check that throws", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { workloadChangedSince, workloadIds } = await import("../src/docker.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  let probes = 0;
  let throws = false;
  let ids = ["aaa", "bbb"];
  const asked: Array<string[] | undefined> = [];
  const make = () =>
    new WorkspaceCore({
      root,
      stateDir: state,
      quietMs: 20,
      sandbox: { id: "sbx-1" },
      build: async () => ({ ok: true }),
      workload: async () => ids,
      // As the daemon's own: Docker's listing against what the record named.
      workloadChanged: async (sinceMs, recorded) => (asked.push(recorded), await workloadChangedSince("launchpad", sinceMs, async args => (args[0] === "ps" ? { status: 0, stdout: ids.join("\n"), stderr: "" } : { status: 0, stdout: ids.map(id => `/launchpad-${id}-1|running|2026-12-06T11:00:00Z|0001-01-01T00:00:00Z|healthy|0`).join("\n"), stderr: "" }), recorded)),
      check: async () => {
        probes += 1;
        if (throws) throw new Error("the probe container could not be made");
        return { passed: 1, failed: 0 };
      },
    }).start();
  type Reply = { check: { failed: number; fromRecord?: true } };
  let daemon = make();
  const ask = async (body: Record<string, unknown> = {}) => (await daemon.handle("/run", { check: true, ...body })).reply as Reply;
  const recordOf = () => JSON.parse(readFileSync(join(state, "verified.json"), "utf8")) as { containers?: string[]; failed?: true; failures?: string[] };
  try {
    await ask();
    assert.deepEqual([recordOf().containers, (await ask()).check.fromRecord, probes, asked.at(-1)], [["aaa", "bbb"], true, 1, ["aaa", "bbb"]]);
    // The record's container ids are not said in /state or /git.
    assert.equal("containers" in (daemon.state() as { verified: object }).verified, false);

    // e2 (1): a host that registered, worked and EXITED since the record: not alive now, alive since.
    const host = spawn("sleep", ["0.3"], { stdio: "ignore" });
    daemon.setHost(host.pid!, ["claude"]);
    await new Promise(resolve => host.on("exit", resolve));
    assert.equal(daemon.host(), undefined, "it is gone");
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 2]);
    // That real run is a record written after the host was last alive: it answers, and a look at the dead
    // registration does not move the time to now.
    assert.equal(daemon.host(), undefined);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 2]);
    // A registration taken away while alive: alive until then.
    daemon.setHost(process.pid, ["claude"]);
    daemon.setHost(0);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 3]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 3]);

    // e2 (3): a container the record named is gone (removed, not replaced: no time is left to say so).
    ids = ["aaa"];
    assert.deepEqual([(await ask()).check.fromRecord, probes, recordOf().containers], [undefined, 4, ["aaa"]]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 4]);
    // No container at all is not "no change".
    ids = [];
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 5]);
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 6]);
    ids = ["aaa", "ccc"];
    await ask();
    assert.deepEqual([(await ask()).check.fromRecord, probes], [true, 7]);
    // A record that named no containers (an older one) is not answered from by a daemon that knows its workload.
    const { containers: _containers, ...older } = JSON.parse(readFileSync(join(state, "verified.json"), "utf8"));
    writeFileSync(join(state, "verified.json"), JSON.stringify(older));
    assert.deepEqual([(await ask()).check.fromRecord, probes], [undefined, 8]);

    // e3: a check that throws leaves no earlier pass standing.
    assert.ok((daemon.state() as { verified?: object }).verified);
    throws = true;
    assert.equal("check" in (((await daemon.handle("/run", { check: true, again: true }).catch(() => ({ reply: {} }))).reply ?? {}) as object), false, "a check that throws answers no check");
    throws = false;
    const after = daemon.state() as { verified?: object; lastCheckFailed?: { failures: string[] } };
    assert.deepEqual(["verified" in after, after.lastCheckFailed?.failures], [false, ["the check could not be run (the probe container could not be made)"]]);
    assert.equal((await ask()).check.failed, 0);
    assert.ok((daemon.state() as { verified?: object }).verified);

    // e3: a failure that cannot be written removes the record, and /state says so.
    const blocked = join(state, `verified.json.tmp-${process.pid}`);
    mkdirSync(blocked, { recursive: true });
    throws = true;
    assert.equal("check" in (((await daemon.handle("/run", { check: true, again: true }).catch(() => ({ reply: {} }))).reply ?? {}) as object), false, "a check that throws answers no check");
    throws = false;
    const lost = daemon.state() as { verified?: object; lastCheckFailed?: object; checkRecordLost?: string };
    assert.deepEqual(["verified" in lost, "lastCheckFailed" in lost, existsSync(join(state, "verified.json"))], [false, false, false]);
    assert.match(String(lost.checkRecordLost), /the last check's answer \(it failed, generation \d+\) could not be written \(.*\); the record before it was removed: nothing is verified until a check is recorded/);
    assert.equal("verified" in ((await daemon.handle("/git", {})).reply as object), false);
    // A pass that cannot be written is no record either, and is never answered from.
    assert.deepEqual([(await ask()).check.failed, (await ask()).check.fromRecord, existsSync(join(state, "verified.json"))], [0, undefined, false]);
    assert.match(String((daemon.state() as { checkRecordLost?: string }).checkRecordLost), /it passed/);
    // Written again: said no more.
    rmSync(blocked, { recursive: true, force: true });
    await ask();
    assert.deepEqual(["checkRecordLost" in daemon.state(), Boolean((daemon.state() as { verified?: object }).verified)], [false, true]);
  } finally {
    daemon.close();
  }
  // Docker's own listing: none at all, one gone, and the ids a record is given.
  const never = "0001-01-01T00:00:00Z";
  const docker = (listed: string[]) => async (args: string[]) => (args[0] === "ps" ? { status: 0, stdout: listed.join("\n"), stderr: "" } : { status: 0, stdout: listed.map(id => `/launchpad-${id}|running|2026-12-06T11:00:00Z|${never}||0`).join("\n"), stderr: "" });
  const at = Date.parse("2026-12-06T12:00:00Z");
  assert.equal(await workloadChangedSince("launchpad", at, docker([])), "no workload container exists");
  assert.equal(await workloadChangedSince("launchpad", at, docker(["bbb"]), ["aaa", "bbb"]), "a container that was there when the check passed is gone (aaa)");
  assert.equal(await workloadChangedSince("launchpad", at, docker(["aaa", "bbb", "ccc"]), ["aaa", "bbb"]), "a container has been made since the check passed (ccc)");
  assert.equal(await workloadChangedSince("launchpad", at, docker(["aaa", "bbb"]), ["aaa", "bbb"]), undefined);
  assert.deepEqual(await workloadIds("launchpad", docker(["bbb", "aaa"])), ["aaa", "bbb"]);
  await assert.rejects(workloadIds("launchpad", async () => ({ status: 1, stdout: "", stderr: "no" })));
});

test("the seal's holders are counted (decision one-manifest-per-take; run 30-D): a seal asked while sealed joins; one holder's unseal never thaws the base under another; the last release thaws; a holder that dies lapses and is said; a capture's hold is not a seal and its release thaws nothing", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const did: string[] = [];
  const options = {
    root,
    stateDir: state,
    quietMs: 20,
    sandbox: { id: "the-base" },
    build: async () => ({ ok: true }),
    sealKind: () => "freeze" as const,
    stopServices: async () => (did.push("stop"), { ok: true }),
    freezeServices: async () => (did.push("freeze"), { ok: true, frozen: ["api-1", "db-1"], durable: ["db: postgres: CHECKPOINT"] }),
    thawServices: async () => (did.push("thaw"), { ok: true, missing: [] as string[] }),
    restartServices: async () => (did.push("restart"), { ok: true }),
  };
  type Holders = Array<{ by: string; token?: string; since: string; until?: string }>;
  type Sealed = { ok: boolean; joined?: true; frozen?: unknown; holders?: Holders; reason?: string; stillSealed?: true; lapsed?: true };
  let daemon = new WorkspaceCore(options).start();
  const post = async (route: string, body: Record<string, unknown> = {}) => (await daemon.handle(route, body)).reply as Sealed & Record<string, unknown>;
  const holders = () => ((daemon.state() as { sealHolders?: Holders }).sealHolders ?? []).map(row => `${row.by}:${row.token ?? ""}`);
  try {
    await daemon.barrier();
    // Run 30-D as it was: the automatic save takes the capture's HOLD. That is not a seal: the lock is open and
    // nothing is frozen or stopped (only builds and applies do not start).
    assert.equal((await post("/hold", { waitSec: 0, forSec: 60, by: "automatic save" })).held, true);
    assert.deepEqual([daemon.lock, did, (daemon.state() as { frozen?: unknown }).frozen], ["open", [], undefined]);
    // A fork seals while the save's hold is held: it does not wait for the hold, and is the seal's one holder.
    const fork = await post("/seal", { token: "fork-1", by: "fork" });
    assert.deepEqual([fork.ok, fork.joined, Boolean(fork.frozen), daemon.lock, did, holders()], [true, undefined, true, "sealed", ["freeze"], ["fork:fork-1"]]);
    // The save releases its hold: the fork's seal stands; nothing is thawed under the fork's copy.
    assert.equal((await post("/release", { by: "automatic save" })).released, true);
    assert.deepEqual([daemon.lock, did], ["sealed", ["freeze"]]);

    // The decision's overlap, with two takes that both seal: the save joins the fork's seal.
    const save = await post("/seal", { token: "save-1", by: "save", kind: "stop" });
    assert.deepEqual([save.ok, save.joined, Boolean(save.frozen), did, holders()], [true, true, true, ["freeze"], ["fork:fork-1", "save:save-1"]], "joined as the seal is (frozen), nothing stopped or frozen again");
    // A second fork joins too, and an asker with no token is one more holder.
    assert.equal((await post("/seal", { token: "fork-2", by: "fork" })).joined, true);
    assert.equal((await post("/seal", {})).joined, true);
    assert.equal(holders().length, 4);
    // The first fork releases: still sealed, said; nothing thawed.
    const first = await post("/unseal", { token: "fork-1" });
    assert.deepEqual([first.ok, first.stillSealed, daemon.lock, did, holders()], [true, true, "sealed", ["freeze"], ["save:save-1", "fork:fork-2", "an asker that named no token:"]]);
    // Asked to lift with a token that holds nothing, or with none after the tokenless holder went: refused, in words.
    assert.equal((await post("/unseal", {})).stillSealed, true);
    const stranger = await post("/unseal", { token: "somebody-else" });
    assert.deepEqual([stranger.ok, daemon.lock], [false, "sealed"]);
    assert.match(String(stranger.reason), /the seal is held by 2 other takes \(save, fork\): it is not this asker's to lift/);
    assert.equal((await post("/unseal", {})).ok, false, "an asker with no token holds nothing now");
    assert.deepEqual([daemon.lock, did], ["sealed", ["freeze"]]);
    // A successor daemon knows the holders (lock.json), and each still lifts its own.
    daemon.close();
    daemon = new WorkspaceCore(options).start();
    assert.deepEqual([daemon.lock, holders()], ["sealed", ["save:save-1", "fork:fork-2"]]);
    assert.equal((await post("/unseal", { token: "save-1" })).stillSealed, true);
    // The last holder releases: thawed, open, no holder said.
    const last = await post("/unseal", { token: "fork-2", wait: true });
    assert.deepEqual([last.ok, last.stillSealed, daemon.lock, did, holders()], [true, undefined, "open", ["freeze", "thaw"], []]);

    // A holder that dies: its time runs out, it is said, and it does not keep the base sealed under the living.
    did.length = 0;
    assert.equal((await post("/seal", { token: "dies", by: "a fork whose client died", forSec: 1 })).ok, true);
    assert.equal((await post("/seal", { token: "lives", by: "save", forSec: 600 })).joined, true);
    for (let tries = 0; holders().length !== 1 && tries < 400; tries += 1) await sleep(10);
    assert.deepEqual([holders(), daemon.lock, did], [["save:lives"], "sealed", ["freeze"]], "lapsed alone: the other holder's seal stands");
    const lapsedSaid = (daemon.state() as { sealLapsed?: Array<{ by: string; token?: string; at: string }> }).sealLapsed;
    assert.deepEqual([lapsedSaid?.length, lapsedSaid?.[0]?.by, lapsedSaid?.[0]?.token], [1, "a fork whose client died", "dies"]);
    // Should it come back after all, it is told its take was not sealed to its end.
    const back = await post("/unseal", { token: "dies" });
    assert.deepEqual([back.ok, back.lapsed, daemon.lock], [false, true, "sealed"]);
    assert.equal((await post("/unseal", { token: "lives", wait: true })).ok, true);
    assert.deepEqual([daemon.lock, did], ["open", ["freeze", "thaw"]]);
    // The LAST holder dying: the base is opened by the daemon itself, as its own unseal would.
    did.length = 0;
    assert.equal((await post("/seal", { token: "alone", by: "a save whose client died", forSec: 1 })).ok, true);
    for (let tries = 0; daemon.lock !== "open" && tries < 400; tries += 1) await sleep(10);
    assert.deepEqual([daemon.lock, did, holders()], ["open", ["freeze", "thaw"], []]);
    // Asked again by its holder, its time counts from now: it does not lapse while it keeps asking.
    did.length = 0;
    await post("/seal", { token: "renews", by: "fork", forSec: 1 });
    await sleep(600);
    assert.equal((await post("/seal", { token: "renews", by: "fork", forSec: 1 })).joined, true);
    await sleep(600);
    assert.deepEqual([daemon.lock, holders()], ["sealed", ["fork:renews"]]);
    // A person's word lifts them all.
    await post("/seal", { token: "other", by: "save" });
    assert.equal((await post("/unseal", { force: true, wait: true })).ok, true);
    assert.deepEqual([daemon.lock, holders()], ["open", []]);
    // As before this for an asker that names no token: sealing again is the same holder, and one unseal lifts it.
    await post("/seal", {});
    await post("/seal", {});
    assert.equal(holders().length, 1);
    assert.equal((await post("/unseal", { wait: true })).ok, true);
    assert.equal(daemon.lock, "open");
  } finally {
    daemon.close();
  }
});

test("a hold renewed by its own holder is accepted under a seal (decision holds-and-seals-apart): save holds, fork seals, save renews, fork unseals, and no build starts until the save releases; a new hold under a seal stays refused", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  let builds = 0;
  const daemon = new WorkspaceCore({ root, stateDir: state, quietMs: 20, sandbox: { id: "the-base" }, build: async () => ((builds += 1), { ok: true }), sealKind: () => "freeze" as const, freezeServices: async () => ({ ok: true, frozen: ["api-1"], durable: [] }), thawServices: async () => ({ ok: true, missing: [] as string[] }) }).start();
  const post = async (route: string, body: Record<string, unknown> = {}) => (await daemon.handle(route, body)).reply as Record<string, unknown>;
  try {
    await daemon.barrier();
    const before = builds;
    assert.equal((await post("/hold", { waitSec: 0, forSec: 60, by: "automatic save" })).held, true);
    // An edit made under the hold queues a generation: it is what must not be built before the save releases.
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 77;\n");
    await daemon.beginExternal();
    assert.equal((await post("/seal", { token: "fork-1", by: "fork" })).ok, true);
    // Somebody else's hold is refused under the seal (one asked with no name is taken as the holder's own).
    const other = await post("/hold", { waitSec: 0, forSec: 60, by: "another save" });
    assert.deepEqual([other.held, other.waitingFor], [false, ["the workspace is sealed, not open"]]);
    // The holder's own renewal: accepted, the same hold.
    const renewed = await post("/hold", { waitSec: 0, forSec: 60, by: "automatic save" });
    assert.deepEqual([renewed.held, renewed.renewed, daemon.lock], [true, true, "sealed"]);
    assert.equal(((daemon.state() as { hold?: { by: string } }).hold ?? {}).by, "automatic save");
    // The fork unseals: open, and the hold still keeps the queued generation from being built.
    assert.equal((await post("/unseal", { token: "fork-1" })).ok, true);
    await sleep(150);
    assert.deepEqual([daemon.lock, builds - before, Boolean((daemon.state() as { hold?: unknown }).hold)], ["open", 0, true]);
    // The save releases: now it is built.
    assert.equal((await post("/release", { by: "automatic save" })).released, true);
    for (let tries = 0; builds === before && tries < 400; tries += 1) await sleep(10);
    assert.equal(builds - before, 1);
    // With no hold in force, a hold asked under a seal is refused as before.
    await daemon.barrier();
    await post("/seal", { token: "fork-2" });
    assert.equal((await post("/hold", { waitSec: 0, by: "automatic save" })).held, false);
    await post("/unseal", { token: "fork-2", wait: true });
  } finally {
    daemon.close();
  }
});

test("a sealing take's manifest is written by the daemon as part of /seal, and its after-check is a daemon request (decision take-steps-in-the-daemon): the client's own shells, the take's own file, timings by part; a client that sends no take is answered as before", async () => {
  const { WorkspaceCore, takeOf } = await import("../src/workspace-server.ts");
  const { runTakeShell, takeChecked, takeWritten } = await import("../src/teardown.ts");
  const { freezeWorkload } = await import("../src/docker.ts");
  const { TAKE_STILL_S, manifestFile, vouchedFor, wholeAfterShell, wholeWriteShell } = await import("../src/sandbox.ts");

  // What a take is: its kind (the manifest's first line), a token (the end of its file's name), and optionally its stores.
  assert.deepEqual(takeOf({ kind: "fork", token: "abc123" }), { take: { kind: "fork", token: "abc123" } });
  assert.deepEqual(takeOf({ kind: "named", token: "0123456789ab", stores: ["/data/db", "/var/lib/docker/volumes"] }).take?.stores, ["/data/db", "/var/lib/docker/volumes"]);
  assert.match(String(takeOf({ kind: "automatic", token: "abc" }).error), /fork or named/);
  for (const token of ["", "../x", "a b", "abc.at", "x".repeat(81)]) assert.match(String(takeOf({ kind: "fork", token }).error), /letters and digits/);
  for (const stores of [["relative"], ["/a'; rm -rf /"], ["/a$(x)"], "/data"]) assert.match(String(takeOf({ kind: "fork", token: "abc", stores }).error), /absolute paths/);

  // The shell is the client's own, told the take's own file and the length of its look for a still disk: the
  // client's parameter (TAKE_STILL_S, 0.2 s, for every sealing take, a freeze and a stop alike), not a patch of its
  // text. Nothing else of the shell differs from the one-second one.
  const file = manifestFile("fork", "abc123");
  const whole = wholeWriteShell("sbx-1", "fork", vouchedFor("app", "fork", ["/data/db"]), 120, file, TAKE_STILL_S);
  const slow = wholeWriteShell("sbx-1", "fork", vouchedFor("app", "fork", ["/data/db"]), 120, file);
  assert.ok(whole.includes("save sbx-1 fork") && whole.includes(`M=${file}`) && whole.split("sleep 0.2; moved=").length === 2);
  assert.deepEqual([TAKE_STILL_S, whole], [0.2, slow.replace("sleep 1; moved=", "sleep 0.2; moved=")]);
  // The mark is touched before the wait and becomes the manifest's `.at`, which the after-check judges by: that
  // order is what makes the shorter wait sound, and it is the client's shell's own.
  assert.ok(whole.indexOf('touch "$M.mark"') < whole.indexOf("sleep 0.2") && whole.indexOf("sleep 0.2") < whole.indexOf('mv "$M.mark" "$M.at"'));
  assert.ok(wholeAfterShell("app", vouchedFor("app", "fork", ["/data/db"]), file).includes('wnew "$t" "$M.at"'));
  // The text patch is gone from the daemon's side.
  assert.ok(!readFileSync(new URL("../src/teardown.ts", import.meta.url), "utf8").includes("shorterStill"));

  // The shell run by the daemon, awaited: what it wrote and what each part took.
  const dir = scratchDir("rlocal-take-");
  const own = join(dir, "template-whole.fork.abc123");
  const wrote = takeWritten(await runTakeShell(`touch '${own}.at'; echo waited_s=0; echo "save sbx-1 fork" > '${own}'; sleep 0.1; echo whole_ms=40`, 5000), own, 0.2);
  assert.deepEqual([wrote.ok, wrote.file, wrote.firstLine, wrote.wholeMs, wrote.stillLookS, wrote.reason], [true, own, "save sbx-1 fork", 40, 0.2, undefined]);
  assert.ok(wrote.totalMs >= 100 && wrote.stillMs === wrote.totalMs - 40);
  const moving = takeWritten(await runTakeShell(`echo "whole=moving /work/app/x"; exit 47`, 5000), join(dir, "none"), 1);
  assert.deepEqual([moving.ok, moving.reason, moving.stillLookS], [false, "the disk was still being written (/work/app/x)", 1]);
  const cut = takeWritten(await runTakeShell("sleep 5", 100), join(dir, "none"), 1);
  assert.deepEqual([cut.ok, cut.reason], [false, "not finished in its time"]);
  assert.match(String(takeWritten(await runTakeShell("echo no; exit 1", 5000), join(dir, "none"), 1).reason), /^exit 1 \(no\)$/);
  // The after-check's verdict is the shell's line, word for word.
  assert.deepEqual(takeChecked({ status: 0, out: "whole=ok\n", ms: 7 }), { ok: true, said: "whole=ok", ms: 7 });
  assert.deepEqual(takeChecked({ status: 48, out: "whole=/work/app/x was written after the disk was synced for the save\n", ms: 9 }), { ok: false, said: "whole=/work/app/x was written after the disk was synced for the save", why: "/work/app/x was written after the disk was synced for the save", ms: 9 });
  assert.equal(takeChecked({ status: 2, out: "sh: no\n", ms: 1 }).ok, false);
  assert.equal(takeChecked({ status: 1, out: "whole=ok\n", ms: 1 }).ok, false, "a pass needs the shell to have ended well");

  // The freeze says what each of its parts took.
  const row = (service: string) => ({ id: `id-${service}`, service, name: `app-${service}-1`, state: "running", health: "", exitCode: 0, root: "/work/app" });
  const frozen = await freezeWorkload("app", "railway-router", service => service === "db", () => false, { rows: async () => [row("api"), row("db")], run: async args => ({ status: 0, stdout: args[0] === "exec" ? "postgres: CHECKPOINT\n" : "", stderr: "" }) });
  assert.deepEqual([frozen.ok, Object.keys(frozen.ms ?? {}).sort()], [true, ["durable", "list", "pauseApps", "pauseStores"]]);

  // The daemon: /seal with a take seals, then writes that take's manifest; the answer carries it and the parts.
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const asked: Array<{ what: string; take: unknown; frozen?: boolean; lock: string }> = [];
  let daemon: InstanceType<typeof WorkspaceCore>;
  const options = {
    root,
    stateDir: state,
    quietMs: 20,
    sandbox: { id: "the-base" },
    build: async () => ({ ok: true }),
    sealKind: () => "freeze" as const,
    freezeServices: async () => ({ ok: true, frozen: ["api-1", "db-1"], durable: ["db: postgres: CHECKPOINT"], ms: { list: 11, pauseApps: 22, durable: 33, pauseStores: 44 } }),
    thawServices: async () => ({ ok: true, missing: [] as string[] }),
    stopServices: async () => ({ ok: true }),
    restartServices: async () => ({ ok: true }),
    writeTake: async (take: { kind: string; token: string }, context: { frozen: boolean }) => {
      asked.push({ what: "write", take, frozen: context.frozen, lock: daemon.lock });
      return take.token === "moving" ? { ok: false, file: `/w/template-whole.fork.${take.token}`, reason: "the disk was still being written (/work/app/x)", totalMs: 120_000, stillLookS: 0.2 } : { ok: true, file: `/w/template-whole.${take.kind === "fork" ? "fork" : "save"}.${take.token}`, firstLine: `save the-base ${take.kind}`, totalMs: 650, stillMs: 210, wholeMs: 440, stillLookS: 0.2 };
    },
    checkTake: async (take: { kind: string; token: string }) => (asked.push({ what: "check", take, lock: daemon.lock }), take.token === "abc123" ? { ok: true, said: "whole=ok", ms: 5 } : { ok: false, said: "whole=/x was written after the disk was synced for the save", why: "/x was written after the disk was synced for the save", ms: 6 }),
  };
  daemon = new WorkspaceCore(options).start();
  const post = async (route: string, body: Record<string, unknown> = {}) => (await daemon.handle(route, body)).reply as Record<string, any>;
  try {
    await daemon.barrier();
    // Not a take: refused before anything is sealed.
    const refused = await post("/seal", { token: "fork-0", take: { kind: "fork", token: "../etc" } });
    assert.deepEqual([refused.ok, daemon.lock, asked.length], [false, "open", 0]);
    assert.match(refused.reason, /letters and digits/);
    // A fork's take: sealed first (the manifest is written under the seal, the workload frozen), then the manifest.
    const fork = await post("/seal", { token: "fork-1", by: "fork", take: { kind: "fork", token: "abc123", stores: ["/data/db"] } });
    assert.deepEqual(asked, [{ what: "write", take: { kind: "fork", token: "abc123", stores: ["/data/db"] }, frozen: true, lock: "sealed" }]);
    assert.deepEqual([fork.ok, fork.take.ok, fork.take.file, fork.take.firstLine, fork.take.stillLookS], [true, true, "/w/template-whole.fork.abc123", "save the-base fork", 0.2]);
    // The seal's parts, for whoever splits its time: the freeze by its Docker calls, the manifest by its wait and its writing.
    // (Beside them the seal's own marks, `parts.seal`: asserted where the request's and the relay's are.)
    assert.deepEqual([fork.parts.freeze, fork.parts.take, Object.keys(fork.parts).sort()], [{ list: 11, pauseApps: 22, durable: 33, pauseStores: 44 }, { stillMs: 210, wholeMs: 440, totalMs: 650 }, ["freeze", "seal", "take"]]);
    assert.match(fork.steps.map((step: { step: string }) => step.step).join("|"), /freeze the workload containers.*\|manifest\|sync\|the take's manifest \(template-whole\.fork\.abc123: still 210 ms, syncs and manifest 440 ms\)$/);
    // A named save in flight beside it joins the seal and writes ITS OWN manifest.
    const save = await post("/seal", { token: "save-1", by: "save", take: { kind: "named", token: "0123456789ab" } });
    assert.deepEqual([save.ok, save.joined, save.take.file, save.take.firstLine, save.parts.take, Object.keys(save.parts).sort()], [true, true, "/w/template-whole.save.0123456789ab", "save the-base named", { stillMs: 210, wholeMs: 440, totalMs: 650 }, ["seal", "take"]]);
    // The after-check of each take is a request, answered under the seal; each names its own take.
    const checked = await post("/take-check", { kind: "fork", token: "abc123", stores: ["/data/db"] });
    assert.deepEqual([checked.ok, checked.said, checked.ms, asked.at(-1)], [true, "whole=ok", 5, { what: "check", take: { kind: "fork", token: "abc123", stores: ["/data/db"] }, lock: "sealed" }]);
    const moved = await post("/take-check", { kind: "named", token: "0123456789ab" });
    assert.deepEqual([moved.ok, moved.said, moved.why], [false, "whole=/x was written after the disk was synced for the save", "/x was written after the disk was synced for the save"]);
    assert.match((await post("/take-check", { kind: "fork", token: "no/pe" })).error, /letters and digits/);
    await post("/unseal", { token: "fork-1" });
    await post("/unseal", { token: "save-1", wait: true });
    // A manifest that could not be written: the seal stands and the answer says so; its asker lifts its hold.
    const still = await post("/seal", { token: "fork-2", take: { kind: "fork", token: "moving" } });
    assert.deepEqual([still.ok, still.take.ok, still.take.reason, daemon.lock], [true, false, "the disk was still being written (/work/app/x)", "sealed"]);
    assert.match(still.steps.at(-1).step, /^the take's manifest \(NOT written: the disk was still being written/);
    await post("/unseal", { token: "fork-2", wait: true });
    // A client that sends no take is answered as before: sealed, no take, no manifest of a take written.
    const before = asked.length;
    const old = await post("/seal", {});
    assert.deepEqual([old.ok, "take" in old, asked.length - before, old.parts.freeze, Object.keys(old.parts).sort()], [true, false, 0, { list: 11, pauseApps: 22, durable: 33, pauseStores: 44 }, ["freeze", "seal"]]);
    await post("/unseal", { wait: true });
  } finally {
    daemon.close();
  }
  // A daemon with no way to write or check a take says so, and its asker runs the shell as before.
  const { root: bareRoot, state: bareState } = scratch();
  git(bareRoot, "init", "-q", "-b", "main");
  git(bareRoot, "add", "-A");
  git(bareRoot, "commit", "-q", "-m", "one");
  const bare = new WorkspaceCore({ root: bareRoot, stateDir: bareState, quietMs: 20, build: async () => ({ ok: true }), stopServices: async () => ({ ok: true }), restartServices: async () => ({ ok: true }) }).start();
  try {
    await bare.barrier();
    const answer = (await bare.handle("/seal", { take: { kind: "fork", token: "abc" } })).reply as Record<string, any>;
    assert.deepEqual([answer.ok, answer.take.ok], [true, false]);
    assert.match(answer.take.reason, /cannot write a take's manifest/);
    assert.match(((await bare.handle("/take-check", { kind: "fork", token: "abc" })).reply as Record<string, any>).error, /cannot check a take/);
  } finally {
    bare.close();
  }
  // And the daemon gives its core the client's own shells, the take's own file, and the shorter look for every sealing take.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const hooks = cli.slice(cli.indexOf("writeTake: async take => {"), cli.indexOf("checkTake: async take =>") + 400);
  assert.ok(hooks.includes('manifestFile(take.kind === "fork" ? "fork" : "save", take.token)') && hooks.includes('wholeWriteShell(process.env.RAILWAY_SANDBOX_ID ?? "", take.kind, vouchedFor(slug, take.kind, take.stores ?? takeStores()), 120, file, TAKE_STILL_S)'));
  assert.ok(hooks.includes("takeWritten(await runTakeShell(whole, 300_000), file, TAKE_STILL_S)") && !hooks.includes("context.frozen"));
  assert.ok(hooks.includes("takeChecked(await runTakeShell(wholeAfterShell(slug, vouchedFor(slug, take.kind, take.stores ?? takeStores()), manifestFile("));
});

test("seal-freeze-3: the freeze is the default seal; RLOCAL_SEAL=stop is the switch back, and the daemon takes its seal from that", async () => {
  const { sealKindOf } = await import("../src/docker.ts");
  assert.deepEqual([sealKindOf({}), sealKindOf({ RLOCAL_SEAL: "" }), sealKindOf({ RLOCAL_SEAL: "freeze" }), sealKindOf({ RLOCAL_SEAL: "stop" }), sealKindOf({ RLOCAL_SEAL: " stop " }), sealKindOf({ RLOCAL_SEAL: "other" })], ["freeze", "freeze", "freeze", "stop", "stop", "freeze"]);
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes("sealKind: () => sealKindOf(process.env),"));
  // One /seal may say its own kind, whatever the daemon's is (the two measured on one base): the reply carries
  // `frozen` exactly when the workload was frozen.
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const did: string[] = [];
  const make = (kind: "stop" | "freeze") =>
    new WorkspaceCore({ root, stateDir: state, quietMs: 20, sandbox: { id: "the-base" }, build: async () => ({ ok: true }), sealKind: () => kind, stopServices: async () => (did.push("stop"), { ok: true }), freezeServices: async () => (did.push("freeze"), { ok: true, frozen: ["api-1"], durable: [] }), thawServices: async () => (did.push("thaw"), { ok: true, missing: [] }), restartServices: async () => (did.push("restart"), { ok: true }) }).start();
  const freezing = make("freeze");
  await freezing.barrier();
  const stopped = (await freezing.handle("/seal", { kind: "stop" })).reply as { ok: boolean; frozen?: unknown; fellBack?: string };
  assert.deepEqual([stopped.ok, "frozen" in stopped, "fellBack" in stopped, did], [true, false, false, ["stop"]]);
  assert.equal((await freezing.unseal({ wait: true })).ok, true);
  // A word that is neither is not a kind: the daemon's own stands.
  const own = (await freezing.handle("/seal", { kind: "pause" })).reply as { ok: boolean; frozen?: unknown };
  assert.deepEqual([own.ok, "frozen" in own, did.at(-1)], [true, true, "freeze"]);
  assert.equal((await freezing.unseal({ wait: true })).ok, true);
  freezing.close();
  const stopping = make("stop");
  await stopping.barrier();
  did.length = 0;
  const frozen = (await stopping.handle("/seal", { kind: "freeze" })).reply as { ok: boolean; frozen?: unknown };
  assert.deepEqual([frozen.ok, "frozen" in frozen, did], [true, true, ["freeze"]]);
  assert.equal((await stopping.unseal({ wait: true })).ok, true);
  stopping.close();
  // The stop stays for a service that keeps files in a volume and is not a store: the daemon gives the freeze that test.
  assert.ok(/service\.kind !== "database" && service\.volumes\.length > 0/.test(cli.slice(cli.indexOf("freezeServices: () =>"), cli.indexOf("thawServices: () =>"))));
});

test("y3 (seal-freeze-2): a service that is not a store and keeps files in a volume makes the freeze fall back to the stop for the whole workload, before anything is paused", async () => {
  const { freezeWorkload } = await import("../src/docker.ts");
  const row = (service: string, state = "running") => ({ id: `id-${service}`, service, name: `launchpad-${service}-1`, state, health: "", exitCode: 0, root: "/work/launchpad" });
  const calls: string[] = [];
  const deps = {
    rows: async () => [row("railway-router"), row("api"), row("uploads"), row("db"), row("worker", "exited")],
    run: async (args: string[]) => (calls.push(args.join(" ").slice(0, 40)), { status: 0, stdout: args[0] === "exec" ? "postgres: CHECKPOINT\n" : "", stderr: "" }),
  };
  const isStore = (service: string) => service === "db";
  // uploads mounts a volume and is no store: nothing is paused, no store is asked anything, and the reason names it.
  const fell = await freezeWorkload("launchpad", "railway-router", isStore, service => service === "uploads", deps);
  assert.deepEqual([fell.ok, fell.frozen, calls], [false, [], []]);
  assert.deepEqual(fell.notDurable, ["uploads keeps files in a volume and is not a store of a known kind: nothing makes its files durable while it runs"]);
  // A service with a volume that is not running is nobody's write in flight: it does not decide.
  const frozen = await freezeWorkload("launchpad", "railway-router", isStore, service => service === "worker", deps);
  assert.deepEqual([frozen.ok, frozen.frozen, frozen.durable], [true, ["launchpad-api-1", "launchpad-uploads-1", "launchpad-db-1"], ["db: postgres: CHECKPOINT"]]);
  assert.deepEqual(calls.map(call => call.split(" ")[0]), ["pause", "exec", "pause"]);
  // The daemon says which services those are from the plan: not a database, with a volume; and the seal's reply and
  // /state carry the reason as for a store that could not be made durable (`sealFellBack`, tested with the freeze).
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes('service.kind !== "database" && service.volumes.length > 0'));
});

test("a run that outlives the call's limit is reported as running, with a name, and read later by that name; it holds no stdin and outlives the daemon", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state, core: daemon } = await core();
  let second: InstanceType<typeof WorkspaceCore> | undefined;
  try {
    // The command ends only when it is released: no clock decides what this test sees, however loaded the machine is.
    const release = join(state, "release-slow-one");
    const first = (await daemon.handle("/run", { command: `echo started; while [ ! -f '${release}' ]; do sleep 0.1; done; echo finished; exit 7`, name: "slow-one", timeoutSec: 1 })).reply as { running?: boolean; name: string; output: string; exitCode?: number; ranOn: number };
    // The call returned at its limit, not at the command's end: the command cannot have ended.
    assert.deepEqual([first.running, first.name, first.exitCode], [true, "slow-one", undefined]);
    // The daemon is replaced while the command runs: the command is not this process's child to lose.
    daemon.close();
    second = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }) }).start();
    let still = (await second.handle("/run", { name: "slow-one" })).reply as { running?: boolean; output: string };
    for (let tries = 0; still.output !== "started\n" && tries < 300; tries += 1) {
      await sleep(100);
      still = (await second.handle("/run", { name: "slow-one" })).reply as typeof still;
    }
    assert.deepEqual([still.running, still.output], [true, "started\n"]);
    writeFileSync(release, "");
    const done = (await second.handle("/run", { name: "slow-one", timeoutSec: 60 })).reply as { running?: boolean; exitCode?: number; output: string; ranOn: number };
    assert.deepEqual([done.running, done.exitCode, done.output, done.ranOn], [undefined, 7, "started\nfinished\n", first.ranOn]);
    // A command reads nothing from stdin: one that tries gets end-of-file, not this process's input.
    const stdin = (await second.handle("/run", { command: "cat; echo eof-seen" })).reply as { output: string; exitCode: number };
    assert.deepEqual([stdin.output, stdin.exitCode], ["eof-seen\n", 0]);
  } finally {
    daemon.close();
    second?.close();
  }
});

test("once: a command already started is never started again: its result if it finished, running if it runs, unknown if the machine lost it", async () => {
  const { root, state, core: daemon } = await core();
  try {
    const first = (await daemon.handle("/run", { command: "echo x >> counter.txt; cat counter.txt", once: "migrate-9" })).reply as { output: string; exitCode: number; recorded?: boolean };
    const again = (await daemon.handle("/run", { command: "echo x >> counter.txt; cat counter.txt", once: "migrate-9" })).reply as { output: string; exitCode: number; recorded?: boolean };
    assert.deepEqual([first.output, first.recorded, again.output, again.exitCode, again.recorded, readFileSync(join(root, "counter.txt"), "utf8")], ["x\n", undefined, "x\n", 0, true, "x\n"]);
    // Started, and the machine went down before it ended: there is a claim, no result and no process.
    const dir = join(state, "runs", "migrate-10");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "out"), "applying 0007_add_column...\n");
    writeFileSync(join(dir, "pid"), "999999");
    const lost = (await daemon.handle("/run", { command: "echo must-not-run >> counter.txt", once: "migrate-10" })).reply as { unknown?: boolean; recorded?: boolean; output: string; exitCode?: number };
    assert.deepEqual([lost.unknown, lost.recorded, lost.exitCode, lost.output], [true, true, undefined, "applying 0007_add_column...\n"]);
    assert.equal(readFileSync(join(root, "counter.txt"), "utf8"), "x\n", "it was not run a second time");
    // Only an explicit rerun starts it again.
    const rerun = (await daemon.handle("/run", { command: "echo y >> counter.txt; cat counter.txt", once: "migrate-10", rerun: true })).reply as { output: string; recorded?: boolean };
    assert.deepEqual([rerun.output, rerun.recorded], ["x\ny\n", undefined]);
  } finally {
    daemon.close();
  }
});

test("W2 (b), with cancellation: a build of an older generation is stopped where it safely can be; the last build is of the last change and nothing is recorded as failed", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  const built: string[] = [];
  const published: Array<[number, number | undefined]> = [];
  const daemon = new WorkspaceCore({
    root,
    stateDir: state,
    quietMs: 20,
    publish: (applied, pending) => published.push([applied, pending]),
    build: ({ signal }) =>
      new Promise(resolve => {
        const of = readFileSync(join(root, "src", "f0.ts"), "utf8");
        // The "image build": it can be stopped. It answers superseded and replaces nothing.
        const timer = setTimeout(() => {
          built.push(of);
          resolve({ ok: true });
        }, 300);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve({ ok: false, superseded: true });
        });
      }),
  }).start();
  try {
    await daemon.barrier();
    const before = built.length;
    for (let change = 1; change <= 10; change += 1) {
      writeFileSync(join(root, "src", "f0.ts"), `export const change = ${change};\n`);
      await sleep(60);
    }
    const passed = await daemon.barrier();
    assert.equal(passed.buildFailed, undefined, "a superseded build is not a failed one");
    assert.equal(passed.applied, daemon.workspace.generation);
    assert.equal(built.at(-1), "export const change = 10;\n");
    assert.ok(daemon.superseded >= 1, `${daemon.superseded} builds were stopped for a newer generation`);
    assert.ok(built.length - before < 10, `${built.length - before} builds ran to the end for ten changes`);
    // The router is told which generation is live and which is pending, and that nothing is pending at the end.
    assert.deepEqual(published.at(-1), [daemon.applied, undefined]);
    assert.ok(published.some(([applied, pending]) => pending !== undefined && pending > applied));
    assert.deepEqual((daemon.state().holds as { stale: number }).stale, 0);
  } finally {
    daemon.close();
  }
});

// ---- requests sent up the held stream (design 6.3) ----

/** A daemon on a real socket with its record, as `serve` in src/cli.ts wires it, and relays started on it as a held stream would start them. */
async function served() {
  const { answerHttp } = await import("../src/workspace-server.ts");
  const { relay, SERVER_FILE } = await import("../src/apply-client.ts");
  const { createServer } = await import("node:http");
  const { PassThrough } = await import("node:stream");
  const made = await core();
  const socket = join(scratchDir("rlocal-up-"), "s.sock");
  const server = createServer((request, response) => answerHttp(made.core, request, response));
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const record = join(made.state, "record");
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, SERVER_FILE), JSON.stringify({ pid: process.pid, socket, stamp: "", startedAt: "", args: [], instance: "" }));
  /** One held stream: what the client reads from it, and how it writes to it or drops it. */
  const stream = async () => {
    const input = new PassThrough();
    const lines: Array<Record<string, unknown>> = [];
    const clients = made.core.state().clients as number;
    const ended = relay(record, input, line => void lines.push(JSON.parse(line) as Record<string, unknown>));
    for (let tries = 0; (made.core.state().clients as number) === clients && tries < 200; tries += 1) await sleep(10);
    const next = async (at: number): Promise<Record<string, unknown>> => {
      for (let tries = 0; lines.length <= at && tries < 500; tries += 1) await sleep(10);
      assert.ok(lines.length > at, "a line came up the stream");
      return lines[at]!;
    };
    return { lines, next, write: (line: unknown) => void input.write(`${JSON.stringify(line)}\n`), drop: () => (input.end(), ended) };
  };
  return { ...made, stream, close: () => (made.core.close(), server.closeAllConnections(), server.close()) };
}

test("the prepare stops the engine last, only behind its switch: after the manifest, said as a step, bounded; without the switch nothing changes", async () => {
  const { teardownPrepare, stopEngine, stopEngineFile, readTeardown } = await import("../src/teardown.ts");
  const { root } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const limits = { snapshot: 5000, containers: 2000, sync: 5000 };
  const removeContainers = () => ({ ok: true, removed: [] });
  // No switch: four steps at most, no engine step, and the stop is never called.
  let called = 0;
  const off = teardownPrepare(root, limits, { removeContainers, sandboxId: "sbx-e", stopEngine: () => ((called += 1), { ok: true, detail: "" }) });
  assert.deepEqual([off.steps.map(each => each.step).includes("engine"), called], [false, 0]);
  // The switch is a file beside the record: the step is last, and what it did is in the record on the disk.
  mkdirSync(dirname(stopEngineFile(root)), { recursive: true });
  writeFileSync(stopEngineFile(root), "");
  const on = teardownPrepare(root, limits, { removeContainers, sandboxId: "sbx-e", stopEngine: left => ((called += 1), { ok: true, detail: `the engine (pid 7) stopped at a TERM in 12 ms; ${left} ms were its` }) });
  assert.deepEqual([on.steps.at(-1)!.step, on.steps.at(-1)!.ok, called], ["engine", true, 1]);
  assert.match(on.steps.at(-1)!.detail, /stopped at a TERM in 12 ms; 8000 ms were its/);
  assert.equal(readTeardown(root)?.steps.at(-1)?.step, "engine");
  // A stop that does not end well, or throws, is said and the prepare still returns; no time left: not begun.
  const stuck = teardownPrepare(root, limits, { removeContainers, sandboxId: "sbx-e", stopEngine: () => ({ ok: false, detail: "the engine (pid 7) was still running after 8 s" }) });
  assert.deepEqual([stuck.steps.at(-1)!.step, stuck.steps.at(-1)!.ok], ["engine", false]);
  const threw = teardownPrepare(root, limits, { removeContainers, sandboxId: "sbx-e", stopEngine: () => { throw new Error("no such process"); } });
  assert.deepEqual([threw.steps.at(-1)!.ok, threw.steps.at(-1)!.detail], [false, "no such process"]);
  const late = teardownPrepare(root, { ...limits, budget: 1500 }, { removeContainers, sandboxId: "sbx-e", stopEngine: () => ((called += 100), { ok: true, detail: "" }) });
  assert.match(late.steps.at(-1)!.detail, /^not begun: /);
  assert.ok(called < 100, "not called with no time left");
  // The stop itself: nothing running is ok; the service manager's stop is believed only when the process is gone; else a TERM, then a bounded wait.
  assert.deepEqual(stopEngine(1000, { pid: () => undefined }), { ok: true, detail: "the engine was not running" });
  let up = true;
  const byService = stopEngine(1000, { pid: () => 7, alive: () => up, run: (command, args) => ((up = false), assert.deepEqual([command, args], ["systemctl", ["stop", "docker.socket", "docker.service"]]), { status: 0 }), kill: () => assert.fail("no TERM when the service stopped it") });
  assert.match(byService.detail, /^the engine \(pid 7\) stopped by its service in \d+ ms$/);
  up = true;
  const killed: number[] = [];
  const byTerm = stopEngine(1000, { pid: () => 7, alive: () => up, run: () => ({ status: 1 }), kill: pid => void killed.push(pid), pause: () => void (up = false) });
  assert.deepEqual([byTerm.ok, killed, /stopped at a TERM/.test(byTerm.detail)], [true, [7], true]);
  const never = stopEngine(250, { pid: () => 7, alive: () => true, run: () => ({ status: 1 }), kill: () => undefined, pause: () => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60) });
  assert.deepEqual([never.ok, /was still running after/.test(never.detail)], [false, true]);
});

test("a copy whose engine directory is damaged fails ready step 1 in the kernel's words and says so by a field; any other failed removal reads as before", async () => {
  const said = 'Error response from daemon: cannot remove container "558a6a729ced": unable to remove filesystem: unlinkat /var/lib/docker/containers/558a/.tmp-config.v2.json3550370826: structure needs cleaning';
  const damaged = await sealable({ removeContainers: async () => ({ ok: false, detail: said }) });
  const daemon = damaged.make();
  try {
    const reply = (await daemon.handle("/ready", { kind: "restore", id: "bbbbbbbb-1111-2222-3333-444444444444", start: false })).reply as { lock: string; step: { n: number; reason: string; damaged?: boolean } };
    assert.deepEqual([reply.lock, reply.step.n, reply.step.damaged], ["failed", 1, true]);
    assert.match(reply.step.reason, /^this disk's filesystem is damaged \(the kernel says "structure needs cleaning"/);
    assert.match(reply.step.reason, /cannot be made ready\. Destroy this sandbox and start again without this capture/);
    assert.ok(reply.step.reason.endsWith(`The engine said: ${said}`), "the engine's own words are kept whole");
    // It stays failed and says the same to whoever asks next: nothing is retried into "ready".
    const again = (await daemon.handle("/state", {})).reply as { lock: string; step: { damaged?: boolean } };
    assert.deepEqual([again.lock, again.step.damaged], ["failed", true]);
    assert.equal((await daemon.handle("/wait", {})).status, 503);
  } finally {
    daemon.close();
  }
  const plain = await sealable({ removeContainers: async () => ({ ok: false, detail: "spawnSync docker ETIMEDOUT" }) });
  const other = plain.make();
  try {
    const reply = (await other.handle("/ready", { kind: "restore", id: "cccccccc-1111-2222-3333-444444444444", start: false })).reply as { lock: string; step: { reason: string; damaged?: boolean } };
    assert.deepEqual([reply.lock, reply.step.reason, "damaged" in reply.step], ["failed", "spawnSync docker ETIMEDOUT", false]);
  } finally {
    other.close();
  }
});

test("the listing of containers asks the engine for five fields and never for sizes, and its rows read as before", async () => {
  const { PS_FORMAT, containerRows } = await import("../src/docker.ts");
  // `Size` in a template (and the whole row, `{{json .}}`, has it) makes the engine walk every container's layer.
  assert.doesNotMatch(PS_FORMAT, /Size|json \.\}\}/);
  assert.deepEqual([...PS_FORMAT.matchAll(/\{\{json \.(\w+)\}\}/g)].map(found => found[1]), ["ID", "Names", "State", "Status", "Labels"]);
  // A line as the engine prints it for that format.
  const line = (id: string, name: string, state: string, status: string, service: string) => JSON.stringify({ ID: id, Names: name, State: state, Status: status, Labels: `com.docker.compose.project=p,com.docker.compose.service=${service},dev.railway.local.root=/w` });
  const rows = containerRows([line("a1", "p-api-1", "running", "Up 2 minutes (unhealthy)", "api"), line("b2", "p-db-1", "paused", "Up 2 minutes (Paused)", "db"), line("c3", "p-api-predeploy-1", "exited", "Exited (3) 1 minute ago", "api-predeploy"), "", "not json"].join("\n"));
  assert.deepEqual(rows, [
    { id: "a1", service: "api", name: "p-api-1", state: "running", health: "unhealthy", exitCode: 0, root: "/w" },
    { id: "b2", service: "db", name: "p-db-1", state: "paused", health: "", exitCode: 0, root: "/w" },
    { id: "c3", service: "api-predeploy", name: "p-api-predeploy-1", state: "exited", health: "", exitCode: 3, root: "/w" },
  ]);
});

test("where a seal's wait goes: the request's marks, the seal's and the relay's are in its parts, and the first request on a stream says when its relay began", async () => {
  const { withPart } = await import("../src/apply-client.ts");
  const { requestBlocks } = await import("../src/workspace-server.ts");
  const { takeWritten } = await import("../src/teardown.ts");
  // The rule, pure: only a reply that splits its own time is given a part; any other is the same object.
  const plain = { lock: "open" };
  assert.equal(withPart(plain, "relay", { n: 1 }), plain);
  assert.equal(withPart("text", "relay", {}), "text");
  assert.deepEqual(withPart({ ok: true, steps: [] }, "request", { a: 1 }), { ok: true, steps: [], parts: { request: { a: 1 } } });
  assert.deepEqual(withPart({ ok: true, parts: { take: { totalMs: 3 } } }, "relay", { n: 2 }), { ok: true, parts: { take: { totalMs: 3 }, relay: { n: 2 } } });
  // The calls that held the loop while a request was here, or just before it was seen to arrive.
  const rows = [{ at: 1000, ms: 300, what: "docker ps", where: "src/docker.ts:1" }, { at: 20_500, ms: 4000, what: "git status", where: "src/workspace.ts:1" }, { at: 21_200, ms: 150, what: "sync", where: "src/workspace-server.ts:1" }, { at: 30_000, ms: 200, what: "docker rm", where: "src/cli.ts:1" }];
  assert.deepEqual(requestBlocks(21_000, 22_000, 10_000, rows).blocks?.map(row => row.what), ["git status", "sync"]);
  assert.deepEqual(requestBlocks(50_000, 51_000, 10_000, rows), {});
  // The take's shell may time its own pieces: each `<name>_ms=` line but `whole_ms` is passed on by its name.
  const dir = scratchDir("rlocal-split-");
  writeFileSync(join(dir, "m"), "save box fork\n");
  writeFileSync(join(dir, "m.at"), "");
  const split = takeWritten({ status: 0, out: "waited_s=0\nsync_first_ms=31\ncount_ms=140\nimages_ms=420\nhash_ms=1800\nsync_last_ms=22\nwhole_ms=2500\n", ms: 2850 }, join(dir, "m"), 0.2);
  assert.deepEqual([split.ok, split.wholeMs, split.stillMs, split.split], [true, 2500, 350, { sync_first: 31, count: 140, images: 420, hash: 1800, sync_last: 22 }]);
  assert.equal("split" in takeWritten({ status: 0, out: "waited_s=0\nwhole_ms=2500\n", ms: 2850 }, join(dir, "m"), 0.2), false, "a shell that times nothing more says nothing more");

  const { stream, close } = await served();
  try {
    const client = await stream();
    const before = Date.now();
    client.write({ id: "seal-marks-1", route: "/seal", body: { token: "t1", by: "a test" } });
    const sealed = await client.next(0);
    const after = Date.now();
    const reply = sealed.reply as { ok: boolean; steps: Array<{ ms: number }>; parts: { request: { arrivedAt: number; readAt: number; answeredAt: number }; seal: { enteredAt: number; sealingWaitMs: number; stepsMs: number; returnedAt: number }; relay: { startedAt: number; relayAt: number; lineAt: number; askedMs: number; wroteAt: number; n: number } } };
    assert.equal(reply.ok, true);
    const { request, seal, relay } = reply.parts;
    // In order, on one clock: the line reached the relay, the request the daemon, the seal was entered and returned, the answer was written and passed on.
    const order = [before, relay.lineAt, request.arrivedAt, request.readAt, seal.enteredAt, seal.returnedAt, request.answeredAt, relay.wroteAt, after];
    assert.deepEqual(order, [...order].sort((a, b) => a - b), JSON.stringify(reply.parts));
    assert.ok(relay.startedAt <= relay.relayAt && relay.relayAt <= relay.lineAt, "the relay's process began before it read");
    // Nothing is awaited in a seal outside its counted steps but the wait for another seal being taken.
    assert.equal(seal.sealingWaitMs, 0);
    assert.equal(seal.stepsMs, reply.steps.reduce((sum, step) => sum + step.ms, 0));
    assert.ok(Math.abs(seal.returnedAt - seal.enteredAt - seal.stepsMs) <= 5, `entered to returned is the steps (${seal.returnedAt - seal.enteredAt} against ${seal.stepsMs})`);
    // The first request this relay answered says so beside the reply; the next does not, and a reply with no parts is left as it is.
    assert.deepEqual([relay.n, (sealed.relay as { n: number }).n], [1, 1]);
    client.write({ id: "seal-marks-2", route: "/state", body: {} });
    const state = await client.next(1);
    assert.deepEqual(["relay" in state, "parts" in (state.reply as object), (state.reply as { lock: string }).lock], [false, false, "sealed"]);
    // A second holder joins: its reply carries the same marks, with no step of its own.
    client.write({ id: "seal-marks-3", route: "/seal", body: { token: "t2", by: "another" } });
    const joined = (await client.next(2)).reply as { joined: boolean; parts: { seal: { stepsMs: number; enteredAt: number; returnedAt: number }; request: object; relay: { n: number } } };
    assert.deepEqual([joined.joined, joined.parts.seal.stepsMs, joined.parts.relay.n, joined.parts.seal.enteredAt <= joined.parts.seal.returnedAt, typeof (joined.parts.request as { arrivedAt: number }).arrivedAt], [true, 0, 3, true, "number"]);
    await client.drop();
  } finally {
    close();
  }
});

test("W21 (daemon's half): a request sent up the held stream is answered by the attached client, and with no client attached the caller is told so at once", async () => {
  const { core: daemon, stream, close } = await served();
  try {
    // Nobody attached: said at once, in plain words, and not kept under the id (it is true only now).
    const began = Date.now();
    const none = await daemon.handle("/up", { route: "/tool", body: { tool: "railway_fork" } }, "up-1");
    assert.deepEqual([none.status, none.reply], [503, { noClient: true, error: "no client attached" }]);
    assert.ok(Date.now() - began < 1000, "nothing waits for a client to appear");
    // A client attaches (its stream runs the relay). The same request, the same id: now it goes up, as one line.
    const client = await stream();
    assert.equal((daemon.state() as { clients: number }).clients, 1);
    const asking = daemon.handle("/up", { route: "/tool", body: { tool: "railway_fork", arguments: { n: 2 } } }, "up-1");
    assert.deepEqual(await client.next(0), { up: "up-1", route: "/tool", body: { tool: "railway_fork", arguments: { n: 2 } } });
    // Its answer comes down the same stream and is the caller's answer, status and reply as they are.
    client.write({ up: "up-1", status: 200, reply: { result: "2 forks" } });
    assert.deepEqual(await asking, { status: 200, reply: { result: "2 forks" } });
    // An ordinary request still goes down the same stream and is answered on it.
    client.write({ id: "r-1", route: "/state", body: {} });
    const down = await client.next(1);
    assert.deepEqual([down.id, down.status, (down.reply as { clients: number }).clients], ["r-1", 200, 1]);
    // Asked again by its id, an answered request is the kept answer: nothing goes up twice.
    assert.deepEqual(await daemon.handle("/up", { route: "/tool", body: {} }, "up-1"), { status: 200, reply: { result: "2 forks" } });
    // Asked again while the first asking is still in flight: one line up, one answer for both.
    const twice = [daemon.handle("/up", { route: "/tool", body: { n: 1 } }, "up-2"), daemon.handle("/up", { route: "/tool", body: { n: 1 } }, "up-2")];
    await client.next(2);
    await sleep(100);
    assert.equal(client.lines.filter(line => line.up === "up-2").length, 1);
    client.write({ up: "up-2", status: 409, reply: { error: "refused there" } });
    assert.deepEqual(await Promise.all(twice), [{ status: 409, reply: { error: "refused there" } }, { status: 409, reply: { error: "refused there" } }]);
    // A client with nobody serving (501) is no client.
    const unserved = daemon.handle("/up", { route: "/tool", body: {} });
    client.write({ up: (await client.next(3)).up, status: 501, reply: { error: "no client on your machine is serving requests from this sandbox" } });
    assert.deepEqual(await unserved, { status: 503, reply: { noClient: true, error: "no client attached" } });
    // The client leaves: nobody is attached again, and a caller is told so at once.
    await client.drop();
    for (let tries = 0; (daemon.state() as { clients: number }).clients && tries < 200; tries += 1) await sleep(10);
    assert.equal((await daemon.handle("/up", { route: "/tool", body: {} })).status, 503);
  } finally {
    close();
  }
});

test("W21 (daemon's half): a stream that drops before the answer: the request goes up again under the same id on the next stream; with no next stream, or no answer, the caller is told the outcome is not known", async () => {
  const { core: daemon, stream, close } = await served();
  try {
    daemon.upWaitMs = { answer: 5000, stream: 400 };
    // Sent up, and the stream drops before the client's answer arrives.
    const first = await stream();
    const asking = daemon.handle("/up", { route: "/tool", body: { tool: "railway_sweep" } }, "up-drop");
    const line = await first.next(0);
    await first.drop();
    // The client reconnects: the SAME line comes up the new stream (the client answers it from what it kept, so the
    // handler there does not run twice), and its answer is the caller's.
    const second = await stream();
    assert.deepEqual(await second.next(0), line);
    second.write({ up: "up-drop", status: 200, reply: { result: "swept" } });
    assert.deepEqual(await asking, { status: 200, reply: { result: "swept" } });
    // Two clients on one sandbox: the one that serves answers; one that does not (501) is passed over.
    const other = await stream();
    const shared = daemon.handle("/up", { route: "/tool", body: {} }, "up-two");
    second.write({ up: (await second.next(1)).up, status: 501, reply: {} });
    assert.equal((await other.next(0)).up, "up-two");
    other.write({ up: "up-two", status: 200, reply: { by: "other" } });
    assert.deepEqual(await shared, { status: 200, reply: { by: "other" } });
    await other.drop();
    // The stream drops and no client comes back: the caller is not left waiting, and is not told "it did not run".
    const lost = daemon.handle("/up", { route: "/tool", body: {} }, "up-lost");
    await second.next(2);
    await second.drop();
    const gone = await lost;
    assert.deepEqual([gone.status, (gone.reply as { gone?: boolean }).gone, /not known/.test((gone.reply as { error: string }).error)], [502, true, true]);
    // That answer is kept: the same id asked again does not send the request up a second time.
    const third = await stream();
    assert.deepEqual(await daemon.handle("/up", { route: "/tool", body: {} }, "up-lost"), gone);
    await sleep(100);
    assert.equal(third.lines.length, 0);
    // A client that never answers: the wait ends, in the same words.
    const silent = await daemon.handle("/up", { route: "/tool", body: {}, timeoutSec: 0.3 });
    assert.deepEqual([silent.status, (silent.reply as { timedOut?: boolean }).timedOut], [504, true]);
    await third.drop();
  } finally {
    close();
  }
});

test("a request asked again by its id while the first asking is still being answered is carried out once (a stream that dropped mid-run)", async () => {
  const { root, core: daemon } = await core();
  try {
    const command = "echo x >> count.txt; sleep 0.4; cat count.txt";
    const [one, two] = await Promise.all([daemon.handle("/run", { command }, "run-twice"), daemon.handle("/run", { command }, "run-twice")]);
    assert.deepEqual([(one.reply as { output: string }).output, two], ["x\n", one]);
    assert.equal(readFileSync(join(root, "count.txt"), "utf8"), "x\n");
    // A refusal that is true only for now is not kept: sealed, the edit waits and is refused; lifted, the same id is carried out.
    daemon.sealedWaitMs = 50;
    await daemon.seal();
    assert.equal((await daemon.handle("/edit", { operations: [{ op: "write", path: "src/late.ts", content: "export {};\n" }] }, "edit-late")).status, 423);
    await daemon.unseal();
    assert.equal(((await daemon.handle("/edit", { operations: [{ op: "write", path: "src/late.ts", content: "export {};\n" }] }, "edit-late")).reply as { ok: boolean }).ok, true);
  } finally {
    daemon.close();
  }
});

test("W21 (both halves): the client's Connection.serve answers what the daemon sends up, over a stream that runs the real relay; a handler that leaves is no client", async () => {
  const { Connection } = await import("../src/connection.ts");
  const { core: daemon, stream, close } = await served();
  const connection = new Connection(async onText => {
    const held = await stream();
    // What the relay writes is what the client's side of the stream reads.
    let read = 0;
    const pump = setInterval(() => {
      while (read < held.lines.length) onText(`${JSON.stringify(held.lines[read++])}\n`);
    }, 5);
    let end: () => void = () => {};
    const ended = new Promise<void>(resolve => (end = resolve));
    return { write: line => held.write(JSON.parse(line)), ended, close: () => (clearInterval(pump), void held.drop().then(end)) };
  });
  try {
    let calls = 0;
    connection.serve(async (route, body) => ({ status: 200, reply: { route, body, call: (calls += 1) } }));
    // The stream opens on the client's first request; from then the daemon has a client.
    assert.equal((await connection.request("/state")).status, 200);
    const answer = await daemon.handle("/up", { route: "/tool", body: { tool: "railway_status" } }, "both-1");
    assert.deepEqual(answer, { status: 200, reply: { route: "/tool", body: { tool: "railway_status" }, call: 1 } });
    // Attached but serving nothing: the daemon says "no client attached", at once.
    connection.serve(undefined);
    assert.deepEqual(await daemon.handle("/up", { route: "/tool", body: {} }), { status: 503, reply: { noClient: true, error: "no client attached" } });
    assert.equal(calls, 1);
  } finally {
    connection.close();
    close();
  }
});

test("/git answers the repository's own facts outside the barrier: branch, commit, base, commits since, uncommitted changes and the diff, while a build is failing or still running, and writes nothing", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  const base = git(root, "rev-parse", "HEAD").trim();
  git(root, "switch", "-q", "-c", "work-1234");
  writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 1;\n");
  git(root, "commit", "-q", "-am", "set v1");
  const head = git(root, "rev-parse", "HEAD").trim();
  let fail = true;
  let building = 0;
  let checks = 0;
  const daemon = new WorkspaceCore({
    root,
    stateDir: state,
    quietMs: 20,
    base: () => base,
    build: async () => {
      building += 1;
      await sleep(fail ? 30 : 600);
      building -= 1;
      return fail ? { ok: false, service: "api", lines: ["ERROR: failed to build"] } : { ok: true };
    },
    check: async () => ({ passed: (checks += 1), failed: 0 }),
  }).start();
  try {
    // An uncommitted change, a new file with a space in its name, a rename: and the build of it fails.
    writeFileSync(join(root, "src", "f2.ts"), "export const v2 = 2;\n");
    writeFileSync(join(root, "src", "new file.ts"), "export {};\n");
    git(root, "mv", "src/f3.ts", "src/f3-moved.ts");
    assert.ok((await daemon.barrier()).buildFailed, "the newest generation failed to build");
    const index = readFileSync(join(root, ".git", "index"));
    const answer = await daemon.handle("/git", { diff: true });
    const facts = answer.reply as { where: { branch: string; failed?: { generation: number } }; branch: string; head: string; tree: string; base: string; commits: string[]; uncommitted: Array<{ code: string; path: string }>; stat: string; diff: string; diffCut?: boolean };
    assert.equal(answer.status, 200);
    assert.ok(facts.where.failed, "it answered while the build is failed: a run would have returned the failure instead");
    assert.deepEqual([facts.branch, facts.head, facts.tree, facts.base], ["work-1234", head, git(root, "rev-parse", "HEAD^{tree}").trim(), base]);
    assert.deepEqual(facts.commits, [`${head.slice(0, 7)} set v1`]);
    assert.deepEqual(facts.uncommitted.map(entry => `${entry.code}|${entry.path}`).sort(), [" M|src/f2.ts", "??|src/new file.ts", "R |src/f3-moved.ts"].sort());
    // The stat and the diff are of the working tree against the base: the commit and the uncommitted edit both.
    assert.match(facts.stat, /src\/f1\.ts/);
    assert.match(facts.diff, /\+export const v1 = 1;[\s\S]*\+export const v2 = 2;/);
    // Narrowed to paths, and cut at a size with the cut said.
    const narrowed = (await daemon.handle("/git", { diff: true, paths: ["src/f2.ts", "../outside"], diffBytes: 1000 })).reply as { diff: string; stat: string };
    assert.ok(/f2\.ts/.test(narrowed.diff) && !/f1\.ts/.test(narrowed.diff) && !/f1\.ts/.test(narrowed.stat));
    writeFileSync(join(root, "src", "big.ts"), `${"// a long line of a big file\n".repeat(400)}`);
    git(root, "add", "-N", "src/big.ts");
    const cut = (await daemon.handle("/git", { diff: true, diffBytes: 1000 })).reply as { diff: string; diffCut?: boolean };
    assert.deepEqual([cut.diff.length, cut.diffCut], [1000, true]);
    git(root, "rm", "-q", "--cached", "src/big.ts");
    // Nothing was written by asking: the index is byte for byte what it was.
    assert.ok(index.equals(readFileSync(join(root, ".git", "index"))));
    // While a build runs, it does not wait for it.
    fail = false;
    writeFileSync(join(root, "src", "big.ts"), "export {};\n");
    await daemon.workspace.flush();
    for (let tries = 0; !building && tries < 100; tries += 1) await sleep(10);
    const during = (await daemon.handle("/git", {})).reply as { where: { generation: number; applied: number } };
    assert.ok(building === 1 && during.where.applied < during.where.generation, "answered while the build was still running");
    // Sealed and closing serve it too (reads go on).
    daemon.closing();
    assert.equal((await daemon.handle("/git", {})).status, 200);
  } finally {
    daemon.close();
  }
  // A directory that is no repository says so, in the same shape.
  const plain = await core();
  try {
    const none = (await plain.core.handle("/git", {})).reply as { branch: string; commits: string[]; error: string };
    assert.deepEqual([none.branch, none.commits, none.error], ["", [], "this workspace holds no git repository"]);
  } finally {
    plain.core.close();
  }
});

test("a check that passes records what it proved (the generation, the commit and tree, and whether the tree was clean), and /state and /git return it after the daemon is replaced", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  let failed = 0;
  const make = () => new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }), check: async () => ({ passed: 3, failed }) }).start();
  let daemon = make();
  try {
    const head = git(root, "rev-parse", "HEAD").trim();
    const clean = (await daemon.handle("/run", { check: true })).reply as { check: { failed: number }; ranOn: number };
    const verified = (daemon.state() as { verified: { generation: number; head: string; tree: string; clean: boolean } }).verified;
    assert.deepEqual([verified.generation, verified.head, verified.tree, verified.clean], [clean.ranOn, head, git(root, "rev-parse", "HEAD^{tree}").trim(), true]);
    // An uncommitted change, checked: the record says the tree proved was not a commit, and names the paths.
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 1;\n");
    await daemon.handle("/run", { check: true });
    const dirty = (daemon.state() as { verified: { generation: number; clean: boolean; uncommitted: string[] } }).verified;
    assert.deepEqual([dirty.generation, dirty.clean, dirty.uncommitted], [verified.generation + 1, false, ["src/f1.ts"]]);
    daemon.close();
    daemon = make();
    assert.equal(((await daemon.handle("/git", {})).reply as { verified: { generation: number } }).verified.generation, dirty.generation);
    // The record's own answer is not carried by /git or /state: it is what a repeated check is answered from.
    assert.equal("check" in ((await daemon.handle("/git", {})).reply as { verified: object }).verified, false);
  } finally {
    daemon.close();
  }
});

// ---- the teardown prepare (design 4.4) ----

test("the teardown prepare, as the platform runs it: the work in progress becomes a commit the capture holds (a secret-named file left out), workload containers are force-removed, the disk is synced, and what was done is recorded", { skip: !existsSync("/var/run/docker.sock") && !process.env.DOCKER_HOST }, async () => {
  const { installTeardownPrepare, readTeardown, teardownFile } = await import("../src/teardown.ts");
  const { root } = scratch();
  git(root, "init", "-q", "-b", "work-1");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 'unsaved work';\n");
  writeFileSync(join(root, "src", "new.ts"), "export {};\n");
  writeFileSync(join(root, ".env"), "TOKEN=never\n");
  // The daemon is hung mid-snapshot, holding its own index's lock: the prepare does not use that index, and does not ask the daemon.
  mkdirSync(join(root, ".railway", "local", "workspace"), { recursive: true });
  writeFileSync(join(root, ".railway", "local", "workspace", "snapshot.index.lock"), "");
  writeFileSync(join(root, ".railway", "local", "workspace", "workspace.json"), JSON.stringify({ generation: 7 }));
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const tag = `rlocal-teardown-${process.pid}`;
  const make = (name: string, kind: string, command: string) => docker("run", "-d", "--name", `${tag}-${name}`, "--label", `dev.railway.local.root=${root}`, "--label", `dev.railway.local.kind=${kind}`, "--entrypoint", "sh", "caddy:2-alpine", "-c", command);
  const file = join(root, "..", "etc", "pre-teardown");
  try {
    // One that ignores its stop signal (removed without waiting), one that already exited, rlocal's router, and another project's.
    make("api", "service", "trap '' TERM; sleep 300");
    make("worker", "service", "exit 3");
    make("router", "router", "sleep 300");
    docker("run", "-d", "--name", `${tag}-other`, "--label", "dev.railway.local.root=/somewhere/else", "--label", "dev.railway.local.kind=service", "--entrypoint", "sleep", "caddy:2-alpine", "300");
    // Installed as the daemon installs it, and run as the platform runs it: the file, by sh, with nothing else.
    assert.equal(installTeardownPrepare(root, file), true);
    assert.equal(statSync(file).mode & 0o111, 0o111);
    const began = Date.now();
    const out = execFileSync("sh", ["-c", file], { encoding: "utf8", cwd: "/", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", RAILWAY_SANDBOX_ID: "sbx-1", ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) } });
    assert.ok(Date.now() - began < 25_000, "inside the platform's 30 s");
    assert.match(out, /^ok snapshot .*\nok containers .*\nok sync /);
    // The work in progress is a commit at the branch's snapshot ref, parent HEAD, without the secret-named file.
    const record = readTeardown(root)!;
    const ref = "refs/rlocal/wip/work-1";
    assert.equal(git(root, "rev-parse", ref).trim(), record.commit);
    assert.equal(git(root, "rev-parse", `${ref}^`).trim(), git(root, "rev-parse", "HEAD").trim());
    assert.equal(git(root, "show", `${ref}:src/f1.ts`), "export const v1 = 'unsaved work';\n");
    assert.deepEqual(git(root, "ls-tree", "-r", "--name-only", ref).split("\n").filter(name => name === ".env" || name === "src/new.ts" || name.startsWith(".railway/")), ["src/new.ts"]);
    // The user's index and tree are as they were.
    assert.deepEqual(git(root, "status", "--porcelain").split("\n").filter(Boolean).sort(), [" M src/f1.ts", "?? .env", "?? .railway/", "?? src/new.ts"]);
    // Workload containers of THIS project are gone, running or not; the router and other projects' are not touched.
    const left = docker("ps", "-a", "--filter", `name=${tag}-`, "--format", "{{.Names}}").split("\n").sort();
    assert.deepEqual(left, [`${tag}-other`, `${tag}-router`]);
    // The record: three steps, each ok, finished, with the sandbox, branch, generation and what was left out.
    assert.deepEqual([record.steps.map(step => `${step.step}:${step.ok}`), Boolean(record.finishedAt), record.sandboxId, record.branch, record.generation, record.leftOut], [["snapshot:true", "containers:true", "sync:true"], true, "sbx-1", "work-1", 7, [".env"]]);
    assert.equal(teardownFile(root), join(root, "..", ".rlocal", "teardown.json"));
    // Installing again changes nothing (a daemon that restarts; a copy of the disk).
    const before = statSync(file).mtimeMs;
    assert.equal(installTeardownPrepare(root, file), true);
    assert.equal(statSync(file).mtimeMs, before);
  } finally {
    try {
      docker("rm", "-f", ...["api", "worker", "router", "other"].map(name => `${tag}-${name}`));
    } catch {}
  }
});

test("the teardown prepare never refuses and never hangs: a step that fails or passes its limit is recorded and the next one still runs", async () => {
  const { teardownPrepare, readTeardown, installTeardownPrepare } = await import("../src/teardown.ts");
  const { root } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  writeFileSync(join(root, "src", "f1.ts"), "changed\n");
  // git hangs, Docker hangs, sync hangs: each is cut at its own limit and the prepare ends.
  const bin = join(root, "..", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["git", "docker", "sync"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\nsleep 30\n");
    chmodSync(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  const began = Date.now();
  let record;
  try {
    process.env.PATH = `${bin}:${path}`;
    record = teardownPrepare(root, { snapshot: 300, containers: 300, sync: 300 });
  } finally {
    process.env.PATH = path;
  }
  assert.ok(Date.now() - began < 5000, `three hung steps ended in ${Date.now() - began} ms`);
  assert.deepEqual(record.steps.map(step => `${step.step}:${step.ok}`), ["snapshot:false", "containers:false", "sync:false"]);
  assert.match(record.steps[0]!.detail, /on the disk as files/);
  // Nothing half-made: no snapshot ref was written by the cut-short snapshot.
  assert.equal(git(root, "for-each-ref", "refs/rlocal").trim(), "");
  assert.deepEqual(readTeardown(root)?.steps.map(step => step.ok), [false, false, false]);
  // Not a repository at all, no Docker: recorded, and the sync still runs.
  const { root: plain } = scratch();
  const empty = join(plain, "..", "empty-bin");
  mkdirSync(empty, { recursive: true });
  let second;
  try {
    process.env.PATH = `${empty}:/usr/bin:/bin`.replace(/[^:]*docker[^:]*:?/gi, "");
    writeFileSync(join(empty, "docker"), "#!/bin/sh\necho 'Cannot connect to the Docker daemon' >&2; exit 1\n");
    chmodSync(join(empty, "docker"), 0o755);
    second = teardownPrepare(plain);
  } finally {
    process.env.PATH = path;
  }
  assert.deepEqual(second.steps.map(step => `${step.step}:${step.ok}`), ["snapshot:false", "containers:false", "sync:true"]);
  assert.match(second.steps[1]!.detail, /Cannot connect/);
  assert.ok(second.finishedAt);
  // A place the file cannot be written (not root, on a laptop): install says so and nothing breaks.
  assert.equal(installTeardownPrepare(root, "/proc/nowhere/pre-teardown"), false);
});

test("the teardown prepare's last step writes the capture's own manifest (one manifest per take); its own earlier one and the old path's are removed first, another take's is left, and a step that is cut or has no time left leaves none (the resume reads a crash image)", async t => {
  const { teardownPrepare, installTeardownPrepare, teardownWholeFile, savedManifestFile, captureManifestFile, captureToken, preTeardownScript, readTeardown } = await import("../src/teardown.ts");
  const { WHOLE_FILE, manifestFile, vouchedFor, wholeWriteShell } = await import("../src/sandbox.ts");
  // The old path is the one file there was; the capture's own is named as the client names a save's and a fork's
  // (the same prefix, the kind, a token of letters and digits): here the sandbox's id, which a resume knows.
  assert.equal(savedManifestFile("/work/app"), WHOLE_FILE);
  assert.equal(captureManifestFile("/work/app", "0899fd71-8772-45d4"), "/work/.rlocal/template-whole.capture.0899fd71877245d4");
  assert.equal(captureManifestFile("/work/app", "0899fd71-8772-45d4"), manifestFile("fork", "0899fd71-8772-45d4").replace(".fork.", ".capture."));
  assert.equal(captureToken(""), "unknown");
  // The shell the daemon installs is the client's own for a manifest, told this take's file.
  const shellFor = wholeWriteShell("sbx-1", "capture", vouchedFor("app", "capture", ["/data/db"]), 10, captureManifestFile("/work/app", "sbx-1"));
  assert.ok(shellFor.includes("save sbx-1 capture") && shellFor.includes("M=/work/.rlocal/template-whole.capture.sbx1"));
  const daemonSource = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(daemonSource.includes('wholeWriteShell(process.env.RAILWAY_SANDBOX_ID, "capture", vouchedFor(slug, "capture", [...mounts, DOCKER_VOLUMES]), 10, own)'));
  process.env.RAILWAY_SANDBOX_ID = "sbx-1";
  t.after(() => void delete process.env.RAILWAY_SANDBOX_ID);
  const { root } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  const manifest = captureManifestFile(root, "sbx-1");
  const oldPath = savedManifestFile(root);
  // A save in flight has its own file on the disk: never this take's to read or remove.
  const savesOwn = `${oldPath}.save.0123456789ab`;
  const limits = { snapshot: 5000, containers: 5000, sync: 5000 };
  const stale = () => {
    mkdirSync(dirname(manifest), { recursive: true });
    writeFileSync(manifest, "save old capture\n");
    writeFileSync(oldPath, "save old automatic\n");
    writeFileSync(savesOwn, "save sbx-1 automatic\n");
  };
  // No shell beside the record (not a sandbox's daemon): three steps, as before; the earlier manifest is still removed.
  stale();
  assert.deepEqual(teardownPrepare(root, limits).steps.map(step => step.step), ["snapshot", "containers", "sync"]);
  assert.deepEqual([existsSync(manifest), existsSync(oldPath), existsSync(savesOwn)], [false, false, true]);
  // The daemon's shell, installed with the platform's file: run last, and its manifest is the capture's.
  const file = join(root, "..", "etc", "pre-teardown");
  assert.equal(installTeardownPrepare(root, file, `echo "save sbx-1 capture" > '${manifest}'; echo waited_s=1; echo whole_ms=3\n`), true);
  assert.ok(existsSync(teardownWholeFile(root)));
  stale();
  const whole = teardownPrepare(root, limits);
  assert.deepEqual(whole.steps.map(step => `${step.step}:${step.ok}`).slice(2), ["sync:true", "whole:true"]);
  assert.match(whole.steps[3]!.detail, /the capture's manifest is written \(waited_s=1, whole_ms=3\)/);
  assert.equal(readFileSync(savesOwn, "utf8"), "save sbx-1 automatic\n", "another take's manifest is left as it is");
  assert.equal(readFileSync(manifest, "utf8"), "save sbx-1 capture\n");
  // Cut inside the step (the disk never still, a find that crawls): no manifest, new or old, and the record says what a resume will read.
  installTeardownPrepare(root, file, `sleep 30; echo late > '${manifest}'\n`);
  stale();
  const began = Date.now();
  const cut = teardownPrepare(root, { ...limits, budget: 2600 + 0 });
  assert.ok(Date.now() - began < 8000);
  assert.equal(cut.steps[3]!.ok, false);
  assert.match(cut.steps[3]!.detail, /^(not finished in [\d.]+ s|not begun: [\d.]+ s were left of the prepare's time); the capture holds no manifest: its resume reads it as a crash image/);
  assert.equal(existsSync(manifest), false);
  assert.deepEqual(readTeardown(root)?.steps.map(step => step.step), ["snapshot", "containers", "sync", "whole"]);
  // No time left at all: not begun, said the same way.
  stale();
  const none = teardownPrepare(root, { ...limits, budget: 1 });
  assert.match(none.steps[3]!.detail, /^not begun: 0 s were left/);
  assert.equal(existsSync(manifest), false);
  // The disk still being written (the shell's exit 47): no manifest, and the reason.
  installTeardownPrepare(root, file, `echo "whole=moving /work/app/x"; exit 47\n`);
  assert.match(teardownPrepare(root, limits).steps[3]!.detail, /the disk was still being written \(whole=moving \/work\/app\/x\)/);
  // A container step that did not end well (found live under the freezing seal: docker timed out on the paused
  // workload): NO manifest is written, new or old, so the capture's resume reads a crash image, never "vouched"
  // beside "the teardown step failed". The shell is not run at all.
  installTeardownPrepare(root, file, `echo "save sbx-1 capture" > '${manifest}'; echo waited_s=1\n`);
  stale();
  const unsound = teardownPrepare(root, limits, { removeContainers: () => ({ ok: false, removed: [], detail: "spawnSync docker ETIMEDOUT (5 of 5 were paused)" }) });
  assert.deepEqual(unsound.steps.map(step => `${step.step}:${step.ok}`), ["snapshot:true", "containers:false", "sync:true", "whole:false"]);
  assert.match(unsound.steps[3]!.detail, /^not written: the containers step did not end well \(spawnSync docker ETIMEDOUT \(5 of 5 were paused\)\), so nothing is vouched for; the capture holds no manifest: its resume reads it as a crash image/);
  assert.equal(existsSync(manifest), false);
  assert.equal(readTeardown(root)?.steps[3]?.ok, false);
  // As the platform runs it: NO RAILWAY_SANDBOX_ID in the environment (found live: the prepare then looked for
  // `template-whole.capture.unknown`, recorded a sound manifest as not written, the platform listed "prepare failed",
  // and its removals aimed at a name nothing has). The id rides in the file the daemon installs.
  delete process.env.RAILWAY_SANDBOX_ID;
  assert.equal(installTeardownPrepare(root, file, `echo "save sbx-1 capture" > '${manifest}'; echo waited_s=1; echo whole_ms=3\n`, "sbx-1"), true);
  assert.ok(readFileSync(file, "utf8").trimEnd().endsWith(` '${root}' 'sbx-1'`), "the id is the file's last word");
  stale();
  const told = teardownPrepare(root, limits, { sandboxId: "sbx-1" });
  assert.deepEqual([told.sandboxId, told.steps.map(step => `${step.step}:${step.ok}`).join(" "), readFileSync(manifest, "utf8")], ["sbx-1", "snapshot:true containers:true sync:true whole:true", "save sbx-1 capture\n"]);
  assert.equal(existsSync(`${oldPath}.capture.unknown`), false);
  // The removals hit the real names: this take's earlier manifest first of all (a shell that writes nothing leaves none) ...
  installTeardownPrepare(root, file, "echo waited_s=1\n", "sbx-1");
  stale();
  writeFileSync(`${manifest}.at`, "");
  const nothing = teardownPrepare(root, limits, { sandboxId: "sbx-1" });
  assert.deepEqual([nothing.steps[3]!.ok, existsSync(manifest), existsSync(`${manifest}.at`), existsSync(oldPath), existsSync(savesOwn)], [false, false, false, false, true]);
  // ... and one left by a shell that wrote it and then did not end well.
  installTeardownPrepare(root, file, `echo "save sbx-1 capture" > '${manifest}'; exit 3\n`, "sbx-1");
  const failedShell = teardownPrepare(root, limits, { sandboxId: "sbx-1" });
  assert.deepEqual([failedShell.steps[3]!.ok, existsSync(manifest)], [false, false]);
  // The file itself, run by sh with nothing of the sandbox in its environment: the record names the sandbox and the manifest is this take's.
  installTeardownPrepare(root, file, `echo "save sbx-1 capture" > '${manifest}'; echo waited_s=1; echo whole_ms=3\n`, "sbx-1");
  const platform = spawnSync("sh", ["-c", file], { encoding: "utf8", cwd: "/", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", RLOCAL_TEARDOWN_LIMITS_MS: "5000,5000,5000", ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) } });
  assert.match(platform.stdout, /ok whole \(\d+ ms\): the capture's manifest is written/);
  assert.deepEqual([platform.status, readTeardown(root)?.sandboxId, readFileSync(manifest, "utf8")], [0, "sbx-1", "save sbx-1 capture\n"]);
  // Without an id anywhere (not a sandbox) the name is the old "unknown", as before.
  assert.ok(!preTeardownScript(root, "").includes("'sbx-1'"));
  process.env.RAILWAY_SANDBOX_ID = "sbx-1";
  // The removal itself: paused containers are killed first, in one call, then everything but the router is force-removed; nothing waits on a paused one.
  const { removeWorkloadContainers } = await import("../src/docker.ts");
  const calls: string[][] = [];
  const listing = "c1|p-api-1|service|paused\nc2|p-db-1|database|paused\nc3|p-web-1|service|running\nc4|p-router-1|router|running\nc5|p-job-1|service|exited\n";
  let listed = 0;
  const done = removeWorkloadContainers("/work/p", 5000, args => (calls.push(args), { status: 0, stdout: args[0] === "ps" ? ((listed += 1) === 1 ? listing : "c4|p-router-1|router|running\n") : "", stderr: "" }));
  assert.deepEqual(done, { ok: true, removed: ["p-api-1", "p-db-1", "p-web-1", "p-job-1"] });
  // (That stub lists the same rows after the removal: see below for what a second listing is for. Here: the order.)
  assert.deepEqual(calls.slice(1, 3), [["kill", "c1", "c2"], ["rm", "--force", "--volumes=false", "c1", "c2", "c3", "c5"]]);
  // "Removed" is what a second listing says. A listing that empties: ok, and none paused means no kill.
  const engine = (listings: string[], rmStatus = 0) => {
    const seen: string[][] = [];
    let asked = 0;
    return { seen, run: (args: string[]) => (seen.push(args), args[0] === "ps" ? { status: 0, stdout: listings[Math.min(asked++, listings.length - 1)]!, stderr: "" } : { status: rmStatus, stdout: "", stderr: "" }) };
  };
  const clean = engine(["c3|p-web-1|service|running\nc4|p-router-1|router|running\n", "c4|p-router-1|router|running\n"]);
  assert.deepEqual(removeWorkloadContainers("/work/p", 5000, clean.run), { ok: true, removed: ["p-web-1"] });
  assert.deepEqual(clean.seen.map(args => args[0]), ["ps", "rm", "ps"]);
  // The scheduler goes first and alone: it starts the cron jobs' containers, and must not while the rest is removed.
  const cron = engine(["c1|p-job-1|service|exited\nc2|p-railway-cron-1|cron-scheduler|running\nc3|p-web-1|service|running\n", ""]);
  assert.deepEqual(removeWorkloadContainers("/work/p", 5000, cron.run).ok, true);
  assert.deepEqual(cron.seen.slice(1, 3), [["rm", "--force", "--volumes=false", "c2"], ["rm", "--force", "--volumes=false", "c1", "c3"]]);
  // A container that appeared while the removal ran (a job started, anything made since the listing) is removed once more, and named.
  const late = engine(["c3|p-web-1|service|running\n", "c9|p-job-1|service|created\n", ""]);
  assert.deepEqual(removeWorkloadContainers("/work/p", 5000, late.run), { ok: true, removed: ["p-web-1", "p-job-1"] });
  assert.deepEqual(late.seen.map(args => args.at(-1)), ['{{.ID}}|{{.Names}}|{{.Label "dev.railway.local.kind"}}|{{.State}}', "c3", '{{.ID}}|{{.Names}}|{{.Label "dev.railway.local.kind"}}|{{.State}}', "c9", '{{.ID}}|{{.Names}}|{{.Label "dev.railway.local.kind"}}|{{.State}}']);
  // One that is still there after two removals: the step did not end well, in words, whatever the commands' exits said. (No manifest is then written: above.)
  const stays = removeWorkloadContainers("/work/p", 5000, engine(["c3|p-web-1|service|running\n", "c3|p-web-1|service|dead\n"]).run);
  assert.deepEqual([stays.ok, stays.detail], [false, "still there after two removals: p-web-1 (dead)"]);
  const stuck = removeWorkloadContainers("/work/p", 5000, args => (args[0] === "ps" ? { status: 0, stdout: listing, stderr: "" } : { status: null, stdout: "", stderr: "", error: new Error("spawnSync docker ETIMEDOUT") }));
  assert.deepEqual([stuck.ok, stuck.detail], [false, "spawnSync docker ETIMEDOUT (2 of 4 were paused)"]);
  // The daemon gives the shell of this sandbox, its project and its stores.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes('wholeWriteShell(process.env.RAILWAY_SANDBOX_ID, "capture", vouchedFor(slug, "capture", [...mounts, DOCKER_VOLUMES]), 10, own)'));
  // A resume reads the capture's own name: the prepare's shell leaves nothing at the old path.
  const installed = cli.slice(cli.indexOf("const own = captureManifestFile(first.evaluated.root"), cli.indexOf("const own = captureManifestFile(first.evaluated.root") + 500);
  assert.ok(installed.includes("10, own)}\\n`);") && !installed.includes("cp -p"));
});

test("seal (local Docker): every workload container of the project is stopped and removed, whatever plan the daemon was started with: the services are asked of Docker, and one the Compose file does not hold is removed too; the router stays", { skip: !existsSync("/var/run/docker.sock") && !process.env.DOCKER_HOST }, async () => {
  const { Compose } = await import("../src/docker.ts");
  const { root } = scratch();
  const project = `rlocal-seal-${process.pid}`;
  const file = join(root, "..", "compose.json");
  const service = (command: string) => ({ image: "caddy:2-alpine", entrypoint: ["sh", "-c", command], stop_grace_period: "2s" });
  // The file holds two replicas of api, a db and the router. (A daemon started before the bring-up plans the whole
  // project: it believed in a `web` too, and `compose rm --stop --force api db web` refuses everything: "no such service".)
  writeFileSync(file, JSON.stringify({ services: { api: { ...service("sleep 300"), deploy: { replicas: 2 }, depends_on: ["db"] }, db: service("trap 'exit 0' TERM; sleep 300 & wait"), router: service("sleep 300") } }));
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const compose = new Compose(project, file);
  try {
    assert.equal(compose.run(["up", "-d", "--wait"]).status, 0);
    // One more of this project that the file does not describe (left by an earlier slice).
    docker("run", "-d", "--name", `${project}-old-1`, "--label", `com.docker.compose.project=${project}`, "--label", "com.docker.compose.service=old", "--entrypoint", "sleep", "caddy:2-alpine", "300");
    assert.deepEqual(compose.ps().map(row => row.service).sort(), ["api", "api", "db", "old", "router"]);
    assert.match(compose.run(["rm", "--stop", "--force", "api", "db", "web"]).stderr, /no such service: web/);
    assert.equal(compose.ps().filter(row => row.state === "running").length, 5, "Compose refused the whole command: nothing was stopped");
    const stopped = compose.removeAllBut("router");
    assert.deepEqual([stopped.ok, stopped.removed.length, compose.ps().map(row => `${row.service}:${row.state}`)], [true, 4, ["router:running"]]);
    // Nothing to stop is not a failure (a second seal; a sealed disk).
    assert.deepEqual(compose.removeAllBut("router"), { ok: true, removed: [] });
  } finally {
    compose.run(["down", "--remove-orphans", "-t", "1"]);
    try {
      docker("rm", "-f", `${project}-old-1`);
    } catch {}
  }
});

test("W3 (daemon's half): a snapshot is taken where rlocal's own state directory is already ignored (a seeded sandbox's info/exclude) and where it is not, and never holds it; a snapshot that cannot be taken is never silent: /snapshot says ok:false with git's reason, /state shows it, and a seal is refused", async () => {
  const { snapshot, WIP_PREFIX } = await import("../src/workspace.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  for (const ignored of [true, false]) {
    const { root } = scratch();
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "first");
    // As in a sandbox: the daemon's state lives inside the workspace, at .railway/local.
    const state = join(root, ".railway", "local", "workspace");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(root, ".railway", "local", "feed-token"), "secret\n");
    if (ignored) writeFileSync(join(root, ".git", "info", "exclude"), ".railway/local/\n");
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 1;\n");
    const taken = snapshot(root, { stateDir: state });
    assert.deepEqual([taken.error, taken.ref, Boolean(taken.commit)], [undefined, `${WIP_PREFIX}main`, true], `with .railway/local ${ignored ? "ignored" : "not ignored"}`);
    assert.equal(git(root, "show", `${taken.ref}:src/f1.ts`), "export const v1 = 1;\n");
    assert.deepEqual(git(root, "ls-tree", "-r", "--name-only", taken.ref!).split("\n").filter(name => name.startsWith(".railway/local")), []);
  }
  // git add fails for another reason (an unreadable file): said, with git's words, wherever a snapshot is asked for.
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  writeFileSync(join(root, "src", "locked.ts"), "export {};\n");
  chmodSync(join(root, "src", "locked.ts"), 0o000);
  const daemon = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }), stopServices: async () => ({ ok: true }) }).start();
  try {
    const answer = (await daemon.handle("/snapshot", {})).reply as { ok: boolean; error?: string; commit?: string };
    assert.deepEqual([answer.ok, answer.commit, /^git add failed: .*(locked\.ts|Permission denied)/.test(answer.error ?? "")], [false, undefined, true], answer.error);
    const said = daemon.state() as { snapshotFailed?: { generation: number; error: string } };
    assert.match(said.snapshotFailed?.error ?? "", /git add failed/);
    assert.equal(git(root, "for-each-ref", "refs/rlocal").trim(), "");
    const sealed = await daemon.seal();
    assert.deepEqual([sealed.ok, /could not be committed \(git add failed/.test(sealed.reason ?? ""), daemon.lock], [false, true, "open"]);
    // Readable again: the next snapshot is taken and the failure is gone from /state.
    chmodSync(join(root, "src", "locked.ts"), 0o644);
    const next = (await daemon.handle("/snapshot", {})).reply as { ok: boolean; commit?: string };
    assert.deepEqual([next.ok, Boolean(next.commit), (daemon.state() as { snapshotFailed?: unknown }).snapshotFailed], [true, true, undefined]);
  } finally {
    chmodSync(join(root, "src", "locked.ts"), 0o644);
    daemon.close();
  }
});

// ---- what the router saw: errors since the live generation, and stale reads (design 4.2, "counted") ----

test("W22 (the router's own log): on the workspace path every route to a service and the router's last site write an access line the daemon can read; real Caddy accepts the file; the old path logs nothing", { skip: !existsSync("/var/run/docker.sock") && !process.env.DOCKER_HOST }, async () => {
  const { caddyfile, parseRouterLog, routerLogName, ROUTER_MARK } = await import("../src/compose.ts");
  const { evaluate } = await import("../src/evaluate.ts");
  const { planLocal } = await import("../src/plan.ts");
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  const plan = planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 8080, hostPort: (_key: string, internal: number) => internal, secret: (key: string) => `secret-for-${key}`, overrides: {}, resolveRepo: (repo: string) => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2 });
  assert.ok(!caddyfile(plan).includes("\tlog "), "no access log on the old path");
  const publicPlan = { ...plan, router: { ...plan.router, routes: plan.router.routes.map(route => ({ ...route, external: true })) } };
  const { root } = scratch();
  for (const [name, text] of [["local", caddyfile(plan, "token", 41234)], ["public", caddyfile(publicPlan, "token", 41234)]] as const) {
    for (const route of plan.router.routes) assert.ok(text.includes(`\tlog ${routerLogName("local", route.upstream)} {`), `${name}: ${route.upstream}'s held site is logged`);
    if (name === "public") for (const route of plan.router.routes) assert.ok(text.includes(`\tlog ${routerLogName("public", route.upstream)} {`), `${route.upstream}'s public site is logged`);
    assert.ok(text.includes(`\tlog ${ROUTER_MARK.logger} {`));
    // The router itself is asked: a file it would refuse stops every sandbox's router.
    const dir = join(root, "..", `caddy-${name}`);
    mkdirSync(join(dir, "gen"), { recursive: true });
    mkdirSync(join(dir, "site"), { recursive: true });
    writeFileSync(join(dir, "Caddyfile"), text);
    let said = "";
    try {
      said = execFileSync("docker", ["run", "--rm", "-v", `${dir}:/etc/caddy:ro`, "caddy:2-alpine", "caddy", "validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      assert.fail(`Caddy refused the ${name} file: ${String((error as { stderr?: string }).stderr ?? error).split("\n").filter(line => /error|Error/.test(line)).slice(0, 3).join(" | ")}`);
    }
    assert.match(said, /Valid configuration/);
  }
  // Lines as Caddy 2.11 really wrote them (a throwaway router, 2026-12-06): a 500 with a query, a mark, and noise.
  const boom = parseRouterLog('{"level":"error","ts":1796516946.278916,"logger":"http.log.access.rlocal_local_api","msg":"handled request","request":{"remote_ip":"192.168.215.1","proto":"HTTP/1.1","method":"GET","host":"api.localhost:8080","uri":"/boom?token=abc","headers":{"Accept":["*/*"]}},"duration":0.001055812,"size":6,"status":500,"resp_headers":{"Content-Type":["text/plain"],"X-Rlocal-Generation":["7"]}}');
  assert.deepEqual(boom, { logger: "rlocal_local_api", arrived: 1796516946278, answered: 1796516946279, method: "GET", path: "/boom", status: 500, generation: 7 });
  const mark = parseRouterLog('{"level":"info","ts":1796516946.3456404,"logger":"http.log.access.rlocal_mark","msg":"handled request","request":{"method":"GET","host":"127.0.0.1","uri":"/_rlocal/mark/7"},"duration":0.00009,"status":404,"resp_headers":{}}');
  assert.deepEqual([mark?.logger, mark?.path], [ROUTER_MARK.logger, `${ROUTER_MARK.path}7`]);
  const refused = parseRouterLog('{"ts":1.5,"logger":"http.log.access.rlocal_local_api","request":{"method":"GET","uri":"/"},"duration":0.5,"status":503,"resp_headers":{"X-Rlocal-Hold":["refused"],"X-Rlocal-Generation":["3"]}}');
  assert.deepEqual([refused?.refused, refused?.status, refused?.arrived], [true, 503, 1000]);
  for (const noise of ["", "not json", '{"level":"info","logger":"http.log.access.other","ts":1}', '{"level":"info","msg":"serving initial configuration"}']) assert.equal(parseRouterLog(noise), undefined);
});

test("seen: /wait and /run say what the router saw answered 5xx since the live generation went live, by service, method, path and status; an error of the version before is not this version's; the hold's own refusal is not the service's", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  // The router's log reaches the daemon a moment after the request was answered: the mark is what makes "seen" complete.
  const late: Array<() => void> = [];
  const daemon: InstanceType<typeof WorkspaceCore> = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }), rebuilds: paths => (paths.some(path => path.startsWith("src/")) ? ["api"] : []), mark: token => void setTimeout(() => (late.splice(0).forEach(deliver => deliver()), daemon.observe({ mark: token })), 30) }).start();
  const request = (status: number, path: string, more: Partial<{ service: string; local: boolean; method: string; generation: number; refused: boolean; at: number }> = {}) => ({ service: "api", local: false, method: "GET", path, status, arrived: more.at ?? Date.now(), answered: more.at ?? Date.now(), ...more });
  type Seen = { seen?: { generation: number; errors: Array<{ service: string; method: string; path: string; status: number; count: number }> } };
  try {
    const clean = (await daemon.handle("/wait", {})).reply as Seen & { applied: number };
    assert.deepEqual(clean.seen, { generation: clean.applied, errors: [] });
    // A person's browser, an agent's curl through the public address, the machine's own shell: all are what was seen.
    daemon.observe(request(500, "/posts"));
    daemon.observe(request(500, "/posts"));
    daemon.observe(request(502, "/posts", { method: "POST", local: true, generation: clean.applied }));
    daemon.observe(request(200, "/health"));
    daemon.observe(request(404, "/nope"));
    daemon.observe(request(503, "/posts", { refused: true, local: true }));
    // One whose log line has not arrived when the reply is being made: the mark waits for it.
    late.push(() => daemon.observe(request(500, "/late", { service: "web" })));
    const ran = (await daemon.handle("/run", { command: "true" })).reply as Seen;
    // Each says when it was last seen; none was before a passing check (none has passed here).
    const said = ran.seen as unknown as { generation: number; errors: Array<Record<string, unknown>> };
    assert.ok(said.errors.every(row => /^\d{4}-\d\d-\d\dT/.test(String(row.lastAt)) && row.beforeLastPass === undefined));
    assert.deepEqual({ generation: said.generation, errors: said.errors.map(({ lastAt: _at, ...row }) => row) }, { generation: clean.applied, errors: [{ service: "api", method: "GET", path: "/posts", status: 500, count: 2 }, { service: "api", method: "POST", path: "/posts", status: 502, count: 1 }, { service: "web", method: "GET", path: "/late", status: 500, count: 1 }] });
    assert.deepEqual((daemon.state() as { router: object }).router, { local: 1, publicHeld: 0, publicUnheld: 5, stale: 0, unheldWhilePending: 0, errors: 4 });
    // A new generation goes live: what the version before answered is not held against it; a line of the old version that arrives late is not either.
    const before = Date.now() - 1;
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 'fixed';\n");
    const fixed = (await daemon.handle("/wait", {})).reply as Seen & { applied: number };
    assert.deepEqual([fixed.applied, fixed.seen], [clean.applied + 1, { generation: clean.applied + 1, errors: [] }]);
    daemon.observe(request(500, "/posts", { at: before - 5000 }));
    daemon.observe(request(500, "/still-broken"));
    assert.deepEqual((((await daemon.handle("/wait", {})).reply as Seen).seen?.errors ?? []).map(({ lastAt: _at, ...row }: Record<string, unknown>) => row), [{ service: "api", method: "GET", path: "/still-broken", status: 500, count: 1 }]);
  } finally {
    daemon.close();
  }
  // With no router log being read (the old path, a test): no `seen` at all, rather than an empty one that reads as "no errors".
  const plain = await core();
  try {
    assert.equal(((await plain.core.handle("/wait", {})).reply as Seen).seen, undefined);
  } finally {
    plain.core.close();
  }
});

test("W22 (counted from the router's log): a request from the machine's own shell that reached a service with a generation older than one raised for that service before it arrived is a stale read; a held request, a public one, another service's and one that arrived first are not", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  const daemon: InstanceType<typeof WorkspaceCore> = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => (await sleep(150), { ok: true }), rebuilds: paths => (paths.some(path => path.startsWith("src/")) ? ["api"] : []), mark: token => daemon.observe({ mark: token }) }).start();
  const local = (generation: number, arrived: number, more: Partial<{ service: string; local: boolean }> = {}) => daemon.observe({ service: "api", local: true, method: "GET", path: "/health", status: 200, arrived, answered: arrived + 5, generation, ...more });
  try {
    const first = daemon.applied;
    const earlier = Date.now();
    await sleep(20);
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 2;\n");
    const raised = await daemon.workspace.flush();
    assert.equal(raised, first + 1);
    await sleep(20);
    const after = Date.now();
    // Arrived before the change was made: the old version is the right answer.
    local(first, earlier);
    // Arrived after it, held, answered by the new version: what the hold does.
    local(raised, after);
    // Public (a person's preview is never held), and another service the change does not rebuild.
    local(first, after, { local: false });
    local(first, after, { service: "web" });
    assert.equal(daemon.router.stale, 0);
    // The one the hold exists to prevent: arrived after the change, answered by the version before.
    local(first, after);
    const said = (daemon.state() as { router: { stale: number; staleSamples: string[]; local: number; publicUnheld: number } }).router;
    assert.deepEqual([said.stale, said.local, said.publicUnheld], [1, 4, 1]);
    assert.match(said.staleSamples[0]!, new RegExp(`GET api/health answered by generation ${first}; generation ${raised} was raised before it arrived`));
    // And the daemon's own hold agrees with itself: a request it holds passes with the new generation.
    const passed = await daemon.hold("api");
    assert.deepEqual([passed.status, passed.headers["X-Rlocal-Generation"], daemon.holds.stale], [200, String(raised), 0]);
    // A refusal says it is the hold's, so the router's log can tell it from the service answering 503.
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 3;\n");
    const refused = await daemon.hold("api", { wait: false });
    assert.deepEqual([refused.status, refused.headers["X-Rlocal-Hold"]], [503, "refused"]);
  } finally {
    daemon.close();
  }
});

test("W12 (an apply's own wait, local Docker): a container of the wave that exits on start is started again by its labelled policy while the wave may still be tried; never one with no label, one that exited 0, or one at the wave's limit", { skip: !existsSync("/var/run/docker.sock") && !process.env.DOCKER_HOST }, async () => {
  const { WaveRetries, RESTART_LABEL } = await import("../src/docker.ts");
  const project = `rlocal-w12w-${process.pid}`;
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const make = (name: string, policy: string | undefined, command: string) => docker("create", "--name", `${project}-${name}`, "--restart", "no", "--label", `com.docker.compose.project=${project}`, ...(policy ? ["--label", `${RESTART_LABEL}=${policy}`] : []), "--entrypoint", "sh", "caddy:2-alpine", "-c", command).slice(0, 12);
  const status = (name: string) => docker("inspect", "--format", "{{.State.Status}}", `${project}-${name}`);
  try {
    const once = make("once", "on-failure", "test -f /tmp/second || { touch /tmp/second; exit 4; }; sleep 300");
    const bare = make("bare", undefined, "exit 4");
    const never = make("never", "no", "exit 4");
    for (const name of ["once", "bare", "never"]) docker("start", `${project}-${name}`);
    await sleep(1500);
    assert.equal(status("once"), "exited", "Docker itself restarts nothing (policy no)");
    const retries = new WaveRetries();
    const now = Date.now();
    assert.equal(await retries.died(bare, 4, 1, 2, now), false, "no label: the old path, Docker's own business");
    assert.equal(await retries.died(never, 4, 1, 2, now), false, "its policy is never");
    assert.equal(await retries.died(once, 0, 1, 2, now), false, "it exited 0");
    assert.equal(await retries.died(once, 4, 2, 2, now), false, "the wave's limit is reached: the wait says it keeps crashing");
    assert.equal(await retries.died(once, 4, 1, 1, now), false, "a re-apply allows no crash at all");
    assert.equal(retries.next(now), Infinity);
    assert.equal(await retries.died(once, 4, 1, 2, now), true);
    assert.ok(retries.has(once) && !retries.has(bare), "while its restart is to come a container is not dead");
    assert.equal(retries.next(now), 100);
    assert.deepEqual(await retries.run(now + 50), [], "not before its time");
    assert.deepEqual(await retries.run(now + 100), [once]);
    // Started again: not "dead" until its next exit is reported (one that exits at once is listed as exited before its event is read).
    assert.equal(retries.has(once), true);
    retries.exited(once);
    assert.equal(retries.has(once), false);
    await sleep(1500);
    assert.equal(status("once"), "running", "started again, and this time it stays up");
    assert.equal(status("bare"), "exited");
    assert.equal(status("never"), "exited");
  } finally {
    for (const name of ["once", "bare", "never"]) spawnSync("docker", ["rm", "--force", `${project}-${name}`], { stdio: "ignore" });
  }
});

test("public-hold (real Caddy): a public address asks the daemon's hold for every client that is not a browser, and for no browser and not rlocal's own feed; a held request is labelled with the generation it waited for; a refusal is the hold's words; X-Rlocal-Wait reaches the hold", { skip: !existsSync("/var/run/docker.sock") && !process.env.DOCKER_HOST }, async () => {
  const { caddyfile, GENERATION_DIR, PUBLIC_UNHELD, serviceGenerationFile } = await import("../src/compose.ts");
  const { evaluate } = await import("../src/evaluate.ts");
  const { planLocal } = await import("../src/plan.ts");
  const { createServer, request: ask } = await import("node:http");
  const listen = (handler: Parameters<typeof createServer>[1]) => new Promise<{ port: number; close: () => void }>(resolve => {
    const server = createServer(handler);
    server.listen(0, "0.0.0.0", () => resolve({ port: (server.address() as { port: number }).port, close: () => server.close() }));
  });
  // The service (answers with its own "version"), and the daemon's hold (answers as told, after the wait it is told).
  const upstream = await listen((_request, response) => response.end("the service answered\n"));
  const asked: Array<{ url: string; wait?: string; agent?: string }> = [];
  let hold = { status: 200, waitMs: 0, generationAfter: "7" };
  const dir = join(scratch().root, "..", "caddy-hold");
  const holder = await listen((request, response) => {
    asked.push({ url: request.url ?? "", ...(request.headers["x-rlocal-wait"] ? { wait: String(request.headers["x-rlocal-wait"]) } : {}), agent: String(request.headers["user-agent"] ?? "") });
    setTimeout(() => {
      // As the daemon does it: the service's generation is published for the router before the held request is let go.
      writeFileSync(join(dir, "gen", labelFile), hold.generationAfter);
      if (hold.status === 200) return void response.writeHead(200, { "X-Rlocal-Generation": hold.generationAfter }).end();
      response.writeHead(503, { "Retry-After": "2", "X-Rlocal-Hold": "refused", "Content-Type": "text/plain; charset=utf-8" }).end("rlocal: generation 8 failed to build: boom; this is not your service answering\n");
    }, hold.waitMs);
  });
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  const plan = planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 8080, hostPort: (_key: string, internal: number) => internal, secret: (key: string) => `secret-for-${key}`, overrides: {}, resolveRepo: (repo: string) => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2 });
  const route = { ...plan.router.routes[0]!, external: true, port: upstream.port };
  const labelFile = serviceGenerationFile(route.upstream);
  const text = caddyfile({ ...plan, router: { ...plan.router, routes: [route] } }, "token", holder.port);
  assert.ok(text.includes(`not header_regexp User-Agent ${PUBLIC_UNHELD.browser}`) && text.includes(`not header User-Agent ${PUBLIC_UNHELD.feed}`));
  mkdirSync(join(dir, "gen"), { recursive: true });
  mkdirSync(join(dir, "site"), { recursive: true });
  assert.equal(GENERATION_DIR, "router/gen");
  // `applied` says 5: the label a public answer carries is the SERVICE's own generation, not the apply's.
  writeFileSync(join(dir, "gen", "applied"), "5");
  writeFileSync(join(dir, "gen", labelFile), "6");
  writeFileSync(join(dir, "gen", "pending"), "7");
  writeFileSync(join(dir, "Caddyfile"), text);
  const name = `rlocal-hold-${process.pid}`;
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    docker("run", "-d", "--name", name, "--add-host", "host.docker.internal:host-gateway", "--add-host", `${route.upstream}:host-gateway`, "-p", `127.0.0.1::${route.listen}`, "-v", `${dir}:/etc/caddy`, "caddy:2-alpine", "caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile");
    const port = Number(docker("port", name, `${route.listen}/tcp`).split("\n")[0]!.split(":").pop());
    const get = (headers: Record<string, string>) => new Promise<{ status: number; generation?: string; pending?: string; hold?: string; daemon?: string; body: string; ms: number }>((resolve, reject) => {
      const began = Date.now();
      const sent = ask({ host: "127.0.0.1", port, path: "/x", headers: { host: `${route.host}:${route.listen}`, ...headers } }, response => {
        let body = "";
        response.on("data", chunk => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, generation: response.headers["x-rlocal-generation"] as string | undefined, pending: response.headers["x-rlocal-pending"] as string | undefined, hold: response.headers["x-rlocal-hold"] as string | undefined, daemon: response.headers["x-rlocal-daemon"] as string | undefined, body, ms: Date.now() - began }));
      });
      sent.on("error", reject);
      sent.end();
    });
    // Until the router answers at all.
    for (let tries = 0; tries < 50; tries += 1) {
      if (await get({ "user-agent": "Mozilla/5.0 (warm-up)" }).then(answer => answer.status === 200, () => false)) break;
      await sleep(200);
    }
    asked.length = 0;
    // A browser: never asks the daemon; the running version, labelled as what is applied and what is pending.
    const browser = await get({ "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", "sec-fetch-mode": "navigate" });
    assert.deepEqual([browser.status, browser.generation, browser.pending, browser.body], [200, "6", "7", "the service answered\n"]);
    const feed = await get({ "user-agent": "rlocal-feed" });
    assert.deepEqual([feed.status, feed.generation], [200, "6"]);
    assert.deepEqual(asked, [], "neither asked the hold");
    // curl, node's fetch (which sends Sec-Fetch-Mode), and a client that names nothing: held, then labelled with the generation waited for.
    hold = { status: 200, waitMs: 700, generationAfter: "7" };
    const curl = await get({ "user-agent": "curl/8.7.1" });
    assert.deepEqual([curl.status, curl.generation, curl.body], [200, "7", "the service answered\n"]);
    assert.ok(curl.ms >= 650, `held for the hold's time (${curl.ms} ms)`);
    hold.waitMs = 0;
    const node = await get({ "user-agent": "node", "sec-fetch-mode": "cors" });
    const bare = await get({});
    assert.deepEqual([node.status, bare.status, asked.length], [200, 200, 3]);
    assert.ok(asked.every(one => one.url === `/hold?service=${route.upstream}&public=1`), JSON.stringify(asked));
    // The caller that will not wait says so to the hold itself; the hold's refusal is what the caller gets.
    hold = { status: 503, waitMs: 0, generationAfter: "7" };
    const refused = await get({ "user-agent": "curl/8.7.1", "x-rlocal-wait": "0" });
    assert.deepEqual([refused.status, refused.hold, refused.body], [503, "refused", "rlocal: generation 8 failed to build: boom; this is not your service answering\n"]);
    assert.equal(asked.at(-1)?.wait, "0");
    // A spoofed generation header from outside is not passed on as the daemon's.
    hold = { status: 200, waitMs: 0, generationAfter: "7" };
    const spoofed = await get({ "user-agent": "Mozilla/5.0", "x-rlocal-generation": "99" });
    assert.equal(spoofed.generation, "7");
    // The daemon gone (starting, being replaced, crashed): the router fails open. The service answers, the answer
    // says the daemon is gone, and no generation is invented. A browser never asked and is as before.
    holder.close();
    await sleep(200);
    const open = await get({ "user-agent": "curl/8.7.1" });
    assert.deepEqual([open.status, open.daemon, open.generation, open.body], [200, "gone", undefined, "the service answered\n"]);
    const person = await get({ "user-agent": "Mozilla/5.0" });
    assert.deepEqual([person.status, person.daemon, person.generation], [200, undefined, "7"]);
    // The SERVICE gone is still the service's own failure, with or without the daemon: never dressed up as "daemon gone" alone.
    upstream.close();
    await sleep(200);
    const down = await get({ "user-agent": "Mozilla/5.0" });
    assert.deepEqual([down.status, down.daemon], [502, undefined]);
  } finally {
    spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
    upstream.close();
    holder.close();
  }
});

test("W17 (the rule, daemon's half): work in hand is a request being answered, a build running or waiting, a run whose process is alive, a seal or a close in progress; a request, a file change and entering a lock state count for a linger after them; asking is not work; the linger is the smaller of ten minutes and half the idle timeout", async () => {
  const { lingerMs, LINGER_MAX_MS } = await import("../src/workspace-server.ts");
  assert.deepEqual([lingerMs(1), lingerMs(5), lingerMs(20), lingerMs(60), lingerMs(), lingerMs(0)], [30_000, 150_000, LINGER_MAX_MS, LINGER_MAX_MS, LINGER_MAX_MS, LINGER_MAX_MS]);
  const { root, state, core: daemon } = await core({ buildMs: 300 });
  const alive = async () => (await daemon.handle("/alive", {})).reply as { work: string[]; idleMs: number; lingerMs: number };
  try {
    for (let tries = 0; tries < 100 && (await alive()).work.length; tries += 1) await sleep(50);
    await sleep(150);
    // Nothing in hand: idle, counted from the last work, and asking does not start the count again.
    const first = await alive();
    assert.deepEqual(first.work, []);
    assert.equal(first.lingerMs, LINGER_MAX_MS);
    await sleep(120);
    const second = await alive();
    assert.ok(second.idleMs >= first.idleMs + 100, `asking is not work (${first.idleMs} then ${second.idleMs})`);
    // A request from a tool: work while answered, and the idle count starts again from its answer.
    await daemon.handle("/read", { files: [{ path: "src/f1.ts" }] });
    const afterRead = await alive();
    assert.ok(afterRead.work.length === 0 && afterRead.idleMs < 100, `a request counts from when it was answered (${afterRead.idleMs})`);
    // A file change by a process in the machine: seen by the watcher; its build is work until it is applied.
    writeFileSync(join(root, "src", "f0.ts"), "export const v0 = 1;\n");
    await sleep(120);
    const building = await alive();
    assert.ok(building.work.some(text => /is being built|waiting to be built/.test(text)), JSON.stringify(building));
    assert.equal(building.idleMs, 0);
    await daemon.barrier(daemon.workspace.generation, 5000);
    const built = await alive();
    assert.deepEqual(built.work, []);
    assert.ok(built.idleMs < 400, `idle is counted from the end of the build (${built.idleMs})`);
    // A named run that outlives its call: work while its process is alive, whoever is or is not attached.
    const release = join(state, "release-alive");
    const started = (await daemon.handle("/run", { command: `while [ ! -f '${release}' ]; do sleep 0.1; done`, name: "long-one", timeoutSec: 1 })).reply as { running?: boolean };
    assert.equal(started.running, true);
    await sleep(300);
    const running = await alive();
    assert.ok(running.work.some(text => text.includes("a run is going (long-one)")), JSON.stringify(running));
    writeFileSync(release, "");
    for (let tries = 0; tries < 50 && (await alive()).work.length; tries += 1) await sleep(100);
    assert.deepEqual((await alive()).work, []);
    // A lock state other than open: someone is in the middle of something with this workspace.
    assert.equal((await daemon.seal()).ok, true);
    const sealedNow = await alive();
    assert.ok(sealedNow.work.length === 0 && sealedNow.idleMs < 200, "sealed: counted from when it was entered, not for ever");
    assert.equal((await daemon.unseal()).ok, true);
    await daemon.barrier(daemon.workspace.generation, 5000);
    assert.deepEqual((await alive()).work, []);
    // The idle timeout the sandbox was created with decides the linger.
    const { WorkspaceCore } = await import("../src/workspace-server.ts");
    const other = scratch();
    const short = new WorkspaceCore({ root: other.root, stateDir: other.state, autoBuild: false, build: async () => ({ ok: true }), idleTimeoutMinutes: () => 4 }).start();
    try {
      assert.equal(((await short.handle("/alive", {})).reply as { lingerMs: number }).lingerMs, 120_000);
    } finally {
      short.close();
    }
  } finally {
    daemon.close();
  }
});

test("W17 (the session): `rlocal alive` stays while the daemon reports work or less than a linger without any, exits after a linger with none, starts a daemon that does not answer again (not more than every 30 s), and gives up on one that has not answered for a linger", async () => {
  const { aliveDecision, aliveSession, seedIdleMinutes } = await import("../src/alive.ts");
  const state = { lastAnswerAt: 0, lastStartAt: 0 };
  assert.deepEqual(aliveDecision(state, { work: ["a run is going (x)"], idleMs: 0, lingerMs: 30_000 }, 1000, 30_000), { state: { lastAnswerAt: 1000, lastStartAt: 0 } });
  assert.equal(aliveDecision(state, { work: [], idleMs: 29_999, lingerMs: 30_000 }, 1000, 30_000).exit, undefined);
  assert.match(aliveDecision(state, { work: [], idleMs: 30_000, lingerMs: 30_000 }, 1000, 30_000).exit ?? "", /no work in hand for 30 s/);
  // The daemon's own linger decides, not the session's guess of it.
  assert.equal(aliveDecision(state, { work: [], idleMs: 40_000, lingerMs: 600_000 }, 1000, 30_000).exit, undefined);
  // No answer: started again, but not twice within 30 s; given up on after a linger.
  assert.deepEqual(aliveDecision({ lastAnswerAt: 0, lastStartAt: 0 }, undefined, 10_000, 120_000), { state: { lastAnswerAt: 0, lastStartAt: 0 } });
  assert.deepEqual(aliveDecision({ lastAnswerAt: 0, lastStartAt: 0 }, undefined, 30_000, 120_000), { startDaemon: true, state: { lastAnswerAt: 0, lastStartAt: 30_000 } });
  assert.match(aliveDecision({ lastAnswerAt: 0, lastStartAt: 100_000 }, undefined, 120_000, 120_000).exit ?? "", /has not answered for 120 s/);
  // The loop, on a clock of its own: work for a while, then idle; the session ends one linger after the last work.
  let clock = 0;
  const asked: number[] = [];
  let starts = 0;
  const why = await aliveSession({
    fallbackLingerMs: 60_000,
    everyMs: 5000,
    now: () => clock,
    sleep: async ms => void (clock += ms),
    startDaemon: () => void (starts += 1),
    ask: async () => {
      asked.push(clock);
      // Not listening yet for 10 s; work in hand until 100 s; then idle, counted by the daemon from 100 s.
      if (clock <= 10_000) return undefined;
      return clock <= 100_000 ? { work: ["generation 2 is being built"], idleMs: 0, lingerMs: 60_000 } : { work: [], idleMs: clock - 100_000, lingerMs: 60_000 };
    },
  });
  assert.match(why, /no work in hand for 60 s/);
  assert.equal(clock, 160_000, "one linger after the last work");
  assert.equal(starts, 1, "the daemon is started once, at the start");
  // The linger's source: the seed's record beside the workspace.
  const { root } = scratch();
  assert.equal(seedIdleMinutes(root), undefined);
  mkdirSync(join(root, "..", ".rlocal"), { recursive: true });
  writeFileSync(join(root, "..", ".rlocal", "seed.json"), JSON.stringify({ kind: "rlocal.seed", idleTimeoutMinutes: 5 }));
  assert.equal(seedIdleMinutes(root), 5);
});

test("W17 (design 4.6's other rows): a failed lock does not hold a sandbox for ever; an explicit keep holds it until its end and no longer than the limit; a command under the registered host's server is work while it runs, an agent process there only while its CPU time advances; a request to a service from the machine's own shell is work, one from a public address is not", async () => {
  const { WorkspaceCore, KEEP_MAX_MINUTES, descendants, psSeconds } = await import("../src/workspace-server.ts");
  assert.deepEqual([psSeconds("00:07"), psSeconds("01:02:03"), psSeconds("2-01:00:00"), psSeconds("0:00.52")], [7, 3723, 176_400, 0.52]);
  assert.deepEqual(descendants([{ pid: 2, parent: 1 }, { pid: 3, parent: 2 }, { pid: 4, parent: 9 }, { pid: 5, parent: 3 }], 2).map(row => row.pid), [3, 5]);
  const { root, state } = scratch();
  const daemon = new WorkspaceCore({ root, stateDir: state, autoBuild: false, build: async () => ({ ok: true }), rebuilds: () => ["api"], idleTimeoutMinutes: () => 1 }).start();
  const alive = async () => (await daemon.handle("/alive", {})).reply as { work: string[]; idleMs: number };
  const { spawn } = await import("node:child_process");
  const children: Array<{ kill: () => void }> = [];
  try {
    await sleep(100);
    assert.deepEqual((await alive()).work, []);
    // An explicit keep: work until it ends; bounded; ended by asking for 0; kept on disk.
    const kept = (await daemon.handle("/keep", { minutes: 100_000 })).reply as { kept: { minutes: number; until: string }; limit: number };
    assert.deepEqual([kept.kept.minutes, kept.limit], [KEEP_MAX_MINUTES, KEEP_MAX_MINUTES]);
    assert.match((await alive()).work.join(), /kept until .* \(asked for 240 min\)/);
    assert.equal(daemon.workInHand(Date.parse(kept.kept.until) + 1).work.length, 0, "it ends by itself");
    assert.deepEqual(((await daemon.handle("/keep", {})).reply as { kept?: unknown }).kept, kept.kept);
    await daemon.handle("/keep", { minutes: 0 });
    assert.deepEqual((await alive()).work, []);
    // The host's server, registered by whoever starts it. What merely exists under it is not work (the rule itself
    // is tested on process tables below): a helper of the server that sleeps holds nothing.
    const server = spawn("sh", ["-c", "sleep 300 & wait"], { stdio: "ignore" });
    children.push(server);
    await sleep(400);
    const registered = (await daemon.handle("/host", { pid: server.pid, providers: ["agent-provider-stand-in"] })).reply as { host?: { pid: number } };
    assert.equal(registered.host?.pid, server.pid);
    assert.deepEqual((await alive()).work, []);
    // The server gone (or never registered): nothing is guessed.
    spawnSync("pkill", ["-P", String(server.pid)]);
    server.kill();
    await sleep(400);
    assert.deepEqual((await alive()).work, []);
    // An agent process under the server: work once it has used two seconds of CPU between lookings, not while it only exists.
    const busy = spawn("sh", ["-c", `"${process.execPath}" -e 'process.title; const until = Date.now() + 4500; while (Date.now() < until) {} setTimeout(() => {}, 60000)' agent-provider-stand-in & wait`], { stdio: "ignore" });
    children.push(busy);
    await sleep(500);
    await daemon.handle("/host", { pid: busy.pid, providers: ["agent-provider-stand-in"] });
    assert.deepEqual((await alive()).work, [], "seen once: nothing to compare with yet");
    await sleep(3000);
    assert.match((await alive()).work.join(), /an agent process under the host's server is working/);
    spawnSync("pkill", ["-P", String(busy.pid)]);
    busy.kill();
    // A request to a service from the machine's own shell is a request from inside; a public one holds nothing alive.
    await sleep(300);
    const before = (await alive()).idleMs;
    await daemon.hold("api", { public: true });
    assert.ok((await alive()).idleMs >= before, "a public request is not work");
    assert.equal(daemon.holds.public, 1);
    await daemon.hold("api");
    assert.ok((await alive()).idleMs >= before, "nor is one the router held for the machine's own shell: a monitor must not keep a sandbox alive");
    // Lock states that do not end by themselves (failed; preparing, waiting for a client; sealed) are work for one
    // linger from when they were entered, and then no longer: an unvisited fork idles out. Sealing and closing end.
    const at = Date.now();
    for (const lock of ["failed", "preparing", "sealed"] as const) {
      daemon.lock = lock;
      const entered = daemon.workInHand(at);
      assert.deepEqual([entered.work, entered.idleMs], [[], 0], `${lock}: entering it is the last work`);
      assert.equal(daemon.workInHand(at + 29_000).idleMs, 29_000, `${lock}: idle is counted from then`);
      daemon.lock = "open";
      daemon.workInHand(at);
    }
    daemon.lock = "sealing";
    assert.deepEqual(daemon.workInHand(at + 60_000).work, ["the workspace is sealing"]);
    daemon.lock = "open";
  } finally {
    for (const child of children) child.kill();
    daemon.close();
  }
});

test("public-hold-3 (per service): one generation rebuilds api and web, and web's start asks api's public address: that request is let go when api is ready, labelled with the generation, while a request for web is still held; the apply succeeds; the router's files say each service's own generation", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  const published: Array<{ applied: number; pending?: number; services: Record<string, number> }> = [];
  const order: string[] = [];
  let daemon: InstanceType<typeof WorkspaceCore>;
  let first = true;
  let plainMs = 0;
  let midway: Record<string, number> | undefined;
  daemon = new WorkspaceCore({
    root,
    stateDir: state,
    quietMs: 20,
    rebuilds: paths => (paths.some(path => path.startsWith("src/")) ? ["api", "web"] : []),
    services: () => ["api", "web"],
    publish: (applied, pending, services) => void published.push({ applied, ...(pending ? { pending } : {}), services: { ...services } }),
    build: async () => {
      if (first) {
        first = false;
        await sleep(plainMs);
        return { ok: true };
      }
      // The apply, as `follow` reports it: api's replicas come up; web starts and, starting, asks api by its public address.
      await sleep(150);
      daemon.serviceReady("api");
      order.push("api ready");
      midway = (daemon.state() as { services?: Record<string, number> }).services;
      const answer = await daemon.hold("api", { public: true });
      order.push(`web's call to api answered ${answer.status} under ${answer.headers["X-Rlocal-Generation"]}`);
      if (answer.status !== 200) return { ok: false, service: "web", lines: ["web could not reach api"] };
      await sleep(300);
      daemon.serviceReady("web");
      order.push("web ready");
      await sleep(150);
      return { ok: true };
    },
  }).start();
  try {
    await daemon.barrier(daemon.workspace.generation, 5000);
    const before = daemon.applied;
    writeFileSync(join(root, "src", "f0.ts"), "export const v0 = 2;\n");
    await sleep(80);
    const forWeb = daemon.hold("web", { public: true }).then(answer => (order.push(`a request for web answered ${answer.status} under ${answer.headers["X-Rlocal-Generation"]}`), answer));
    const forApi = daemon.hold("api").then(answer => (order.push(`a local request for api answered ${answer.status} under ${answer.headers["X-Rlocal-Generation"]}`), answer));
    const waited = await daemon.barrier(daemon.workspace.generation, 10_000);
    await Promise.all([forWeb, forApi]);
    const generation = daemon.workspace.generation;
    assert.equal(waited.applied, generation, "the apply succeeded: nothing waited on its own end");
    assert.ok(generation > before);
    assert.deepEqual(order.filter(line => /ready$/.test(line) || line.startsWith("web's call")), ["api ready", `web's call to api answered 200 under ${generation}`, "web ready"]);
    assert.ok(order.indexOf(`a local request for api answered 200 under ${generation}`) < order.indexOf("web ready"), `api's hold lets go before web is ready: ${order.join(" | ")}`);
    assert.ok(order.indexOf(`a request for web answered 200 under ${generation}`) > order.indexOf("web ready"), `web's does not: ${order.join(" | ")}`);
    // What the router is given: api at the new generation while applied is still the old one, then both.
    assert.ok(published.some(row => row.applied === before && row.services.api === generation && row.services.web === undefined), JSON.stringify(published));
    assert.ok(published.some(row => row.applied === before && row.services.web === generation));
    assert.equal(published.at(-1)!.applied, generation);
    assert.equal(daemon.liveOf("api"), generation);
    // /state says the same, service by service: mid-apply api is at the new generation and web at the one before.
    assert.deepEqual(midway, { api: generation, web: before });
    assert.deepEqual((daemon.state() as { services?: Record<string, number> }).services, { api: generation, web: generation });
    // Nothing pending: a service is said ready only by an apply in hand.
    daemon.serviceReady("api");
    assert.equal(daemon.liveOf("api"), generation);
    // A generation that rebuilds neither: both are at it at once, before anything is applied, and the answer says so.
    writeFileSync(join(root, "README.md"), "notes\n");
    const noted = await daemon.workspace.flush();
    assert.equal(noted, generation + 1);
    assert.deepEqual([daemon.liveOf("api"), daemon.liveOf("web")], [noted, noted]);
    assert.equal((await daemon.hold("api", { public: true })).headers["X-Rlocal-Generation"], String(noted));
    assert.deepEqual(published.at(-1)!.services, { api: noted, web: noted });
    // One that rebuilds them again: their labels stay where they are until each is ready.
    await daemon.barrier(noted, 5000);
    first = true;
    plainMs = 600;
    writeFileSync(join(root, "src", "f1.ts"), "export const v1 = 9;\n");
    const again = await daemon.workspace.flush();
    assert.deepEqual([daemon.liveOf("api"), daemon.liveOf("web")], [noted, noted]);
    await daemon.barrier(again, 5000);
    assert.deepEqual([daemon.liveOf("api"), daemon.liveOf("web")], [again, again]);
  } finally {
    daemon.close();
  }
});

test("public-hold-3 (the counts): the router's log says which public requests were held (not a browser's) and which were not; a stale read is counted among the held, local and public; a browser served the running version while a newer one was pending is counted apart and is no fault; a request passed on with the daemon gone is counted and never judged", async () => {
  const { parseRouterLog, publicHeld } = await import("../src/compose.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  assert.deepEqual([publicHeld("curl/8.7.1"), publicHeld("node"), publicHeld(undefined), publicHeld("Mozilla/5.0 (X11)"), publicHeld("rlocal-feed")], [true, true, true, false, false]);
  const line = (agent: string | undefined, headers: Record<string, string[]>, status = 200) => JSON.stringify({ level: "info", ts: 1000.5, logger: "http.log.access.rlocal_public_api", request: { method: "GET", uri: "/x?y=1", headers: agent ? { "User-Agent": [agent] } : {} }, duration: 0.25, status, resp_headers: headers });
  assert.deepEqual(parseRouterLog(line("curl/8.7.1", { "X-Rlocal-Generation": ["4"] })), { logger: "rlocal_public_api", arrived: 1_000_250, answered: 1_000_500, method: "GET", path: "/x", status: 200, generation: 4, held: true });
  assert.deepEqual(parseRouterLog(line("Mozilla/5.0", { "X-Rlocal-Generation": ["4"], "X-Rlocal-Pending": ["5"] })), { logger: "rlocal_public_api", arrived: 1_000_250, answered: 1_000_500, method: "GET", path: "/x", status: 200, generation: 4, held: false, pending: 5 });
  assert.deepEqual(parseRouterLog(line(undefined, { "X-Rlocal-Daemon": ["gone"] })), { logger: "rlocal_public_api", arrived: 1_000_250, answered: 1_000_500, method: "GET", path: "/x", status: 200, held: true, daemonGone: true });
  const { root, state } = scratch();
  const daemon = new WorkspaceCore({ root, stateDir: state, quietMs: 20, autoBuild: false, build: async () => ({ ok: true }), rebuilds: () => ["api"], mark: () => {} }).start();
  try {
    await sleep(50);
    writeFileSync(join(root, "src", "f0.ts"), "export const v0 = 3;\n");
    const raised = await daemon.workspace.flush();
    const later = Date.now() + 1000;
    const base = { service: "api", method: "GET", path: "/x", status: 200, arrived: later, answered: later + 5 };
    daemon.observe({ ...base, local: true, generation: raised });
    daemon.observe({ ...base, local: false, held: true, generation: raised });
    daemon.observe({ ...base, local: false, held: true, generation: raised - 1 });
    daemon.observe({ ...base, local: false, held: false, generation: raised - 1, pending: raised });
    daemon.observe({ ...base, local: false, held: false, generation: raised });
    daemon.observe({ ...base, local: false, held: true, daemonGone: true });
    const router = (daemon.state() as { router: Record<string, unknown> }).router;
    assert.deepEqual({ local: router.local, publicHeld: router.publicHeld, publicUnheld: router.publicUnheld, stale: router.stale, unheldWhilePending: router.unheldWhilePending, daemonGone: router.daemonGone }, { local: 1, publicHeld: 3, publicUnheld: 2, stale: 1, unheldWhilePending: 1, daemonGone: 1 });
    assert.match((router.staleSamples as string[])[0]!, /answered by generation \d+; generation \d+ was raised before it arrived/);
  } finally {
    daemon.close();
  }
});

test("/edit shows what it did: each write and replace comes back as the edited region with a few lines around it, as the file now stands, at most 40 lines with the rest counted; a later operation of the same request is reflected; a deleted file has none", async () => {
  const { applyEdit, regionAfter, AFTER_LINES, hashOf } = await import("../src/workspace.ts");
  const { root } = scratch();
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  writeFileSync(join(root, "src", "long.ts"), `${lines.join("\n")}\n`);
  // One line replaced in the middle: three lines each side, numbered as in the file.
  const one = applyEdit(root, [{ op: "replace", path: "src/long.ts", hash: sha(root, "src/long.ts"), old: "line 15\n", new: "line fifteen\nand a new one\n" }]);
  assert.deepEqual(one.after, [{ path: "src/long.ts", from: 12, to: 19, text: "line 12\nline 13\nline 14\nline fifteen\nand a new one\nline 16\nline 17\nline 18" }]);
  assert.equal(readFileSync(join(root, "src", "long.ts"), "utf8").split("\n").slice(11, 19).join("\n"), one.after![0]!.text, "it is the file, not the request");
  // At the top and at the end of a file: no context that does not exist.
  const edges = applyEdit(root, [{ op: "replace", path: "src/long.ts", hash: sha(root, "src/long.ts"), old: "line 1\n", new: "first\n" }, { op: "replace", path: "src/long.ts", hash: sha(root, "src/long.ts"), old: "line 30", new: "last" }]);
  assert.deepEqual(edges.after!.map(region => [region.from, region.to]), [[1, 4], [28, 31]]);
  assert.ok(edges.after![1]!.text.endsWith("line 29\nlast"));
  // A whole file written: its first 40 lines, and how many more there are.
  const big = applyEdit(root, [{ op: "write", path: "src/new.ts", content: `${Array.from({ length: 100 }, (_, index) => `n${index + 1}`).join("\n")}\n` }]);
  assert.deepEqual([big.after![0]!.from, big.after![0]!.to, big.after![0]!.cut, big.after![0]!.text.split("\n").length], [1, AFTER_LINES, 60, AFTER_LINES]);
  // Two operations on one file: the first is shown where it is now, after the second moved it down.
  const two = applyEdit(root, [{ op: "replace", path: "src/long.ts", hash: sha(root, "src/long.ts"), old: "line 20", new: "twenty" }, { op: "replace", path: "src/long.ts", hash: sha(root, "src/long.ts"), old: "first\n", new: "first\ninserted a\ninserted b\n" }]);
  assert.deepEqual(two.after!.map(region => [region.from, region.to]), [[20, 26], [1, 6]]);
  assert.ok(two.after![0]!.text.includes("twenty"));
  // Replaced then deleted in one request: nothing to show for it; an edit that is refused shows nothing.
  const gone = applyEdit(root, [{ op: "write", path: "src/tmp.ts", content: "x\n" }, { op: "delete", path: "src/tmp.ts" }]);
  assert.deepEqual([gone.ok, gone.after], [true, undefined]);
  assert.equal(applyEdit(root, [{ op: "replace", path: "src/long.ts", hash: sha(root, "src/long.ts"), old: "not there", new: "y" }]).after, undefined);
  // An empty replacement (a deletion of text): the lines around where it was.
  const cut = applyEdit(root, [{ op: "replace", path: "src/long.ts", old: "line 10\n", new: "", hash: hashOf(readFileSync(join(root, "src", "long.ts"))) }]);
  assert.equal(cut.ok, true);
  assert.ok(cut.after![0]!.text.includes("line 9\nline 11"), JSON.stringify(cut.after));
  assert.deepEqual(regionAfter("a\nb\nc\n", 2, 3), { from: 1, to: 3, text: "a\nb\nc" });
});

test("the daemon says how late its own event loop ran (/state loop): a blocked loop shows as lateness, and whether a build was running then; an HTTP reply carries the daemon's own time", async () => {
  const { WorkspaceCore, answerHttp } = await import("../src/workspace-server.ts");
  const { createServer } = await import("node:http");
  const { root, state } = scratch();
  let release: () => void = () => {};
  const daemon = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: () => new Promise(resolve => (release = () => resolve({ ok: true }))) }).start();
  const server = createServer((request, response) => answerHttp(daemon, request, response)).listen(0, "127.0.0.1");
  try {
    await new Promise(resolve => setTimeout(resolve, 600));
    const quiet = daemon.loopLag();
    assert.ok(quiet.samples >= 1 && quiet.worstMs < 400, JSON.stringify(quiet));
    // A build is running, and something holds the loop for 700 ms: the next sample is that late.
    writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
    await daemon.handle("/read", { path: "src/a.ts" });
    await new Promise(resolve => setTimeout(resolve, 150));
    const until = Date.now() + 700;
    while (Date.now() < until);
    await new Promise(resolve => setTimeout(resolve, 300));
    const held = (daemon.state() as { loop: { worstMs: number; worstWhileBuildingMs: number } }).loop;
    assert.ok(held.worstMs >= 400 && held.worstWhileBuildingMs >= 400, JSON.stringify(held));
    const { port } = server.address() as { port: number };
    const answered = await fetch(`http://127.0.0.1:${port}/state`, { method: "POST", body: "{}" });
    assert.match(answered.headers.get("x-rlocal-ms") ?? "", /^\d+$/);
  } finally {
    release();
    server.close();
    daemon.close();
  }
});

test("W17 (the returning user): in a sandbox the relay's reply line carries session: false while the counted session is not running, and nothing while it runs; no route's reply changes, and outside a sandbox nothing is added", async () => {
  const { relay } = await import("../src/apply-client.ts");
  const { ALIVE_FILE, aliveRunning } = await import("../src/alive.ts");
  const { PassThrough } = await import("node:stream");
  const { state, close } = await served();
  const record = join(state, "record");
  const ask = async (counted: boolean | undefined): Promise<Record<string, unknown>> => {
    const input = new PassThrough();
    const lines: Array<Record<string, unknown>> = [];
    const ended = counted === undefined ? relay(record, input, line => void lines.push(JSON.parse(line) as Record<string, unknown>)) : relay(record, input, line => void lines.push(JSON.parse(line) as Record<string, unknown>), counted);
    input.write(`${JSON.stringify({ id: `r-${Math.random()}`, route: "/read", body: { path: "src/a.ts" } })}\n`);
    input.end();
    await ended;
    return lines.find(line => line.status !== undefined)!;
  };
  try {
    // No session was ever recorded here: not running.
    assert.equal(aliveRunning(record), false);
    const none = await ask(true);
    // (`relay`: the first request a relay answers carries the relay's own marks, beside the reply too.)
    assert.deepEqual([none.status, none.session, Object.keys(none).sort()], [200, false, ["id", "relay", "reply", "session", "status"]]);
    assert.equal((none.reply as { session?: unknown }).session, undefined, "beside the reply, not in it");
    // The session runs (its pid file names a live process): nothing is said.
    writeFileSync(join(record, ALIVE_FILE), `${process.pid}\n`);
    const running = await ask(true);
    assert.deepEqual([running.status, "session" in running], [200, false]);
    // It ended (the pid is of no process): said again.
    const gone = spawnSync("true");
    writeFileSync(join(record, ALIVE_FILE), `${gone.pid}\n`);
    assert.equal((await ask(true)).session, false);
    // Not in a sandbox: there is no counted session, and nothing is added.
    assert.equal("session" in (await ask(false)), false);
    if (!process.env.RAILWAY_SANDBOX_ID) assert.equal("session" in (await ask(undefined)), false);
  } finally {
    close();
  }
});

test("W6 (/ready { start: false }): the procedure ends open without starting a service, says so as skipped and not as a failure, and leaves nothing that holds the sandbox beyond one linger; absent or true starts them as before", async () => {
  const original = await sealable();
  const first = original.make();
  await first.seal();
  first.close();
  const order: string[] = [];
  const hooks = {
    sandbox: { id: "cccccccc-9999-8888-7777-666666666666" },
    idleTimeoutMinutes: () => 10,
    session: () => ({ running: true }),
    removeContainers: async () => (order.push("remove"), { ok: true }),
    installGuard: async () => (order.push("guard"), { ok: true }),
    startServices: async () => (order.push("start"), { ok: true }),
    build: async () => (order.push("build"), { ok: true }),
  };
  const copy = original.make(hooks);
  try {
    const answered = await copy.handle("/ready", { kind: "fork", start: false });
    const reply = answered.reply as { lock: string; step?: unknown; started: { ok: boolean; skipped?: boolean }; steps: Array<{ step: string }> };
    assert.deepEqual([answered.status, reply.lock, reply.step, reply.started], [200, "open", undefined, { ok: false, skipped: true }]);
    assert.deepEqual(order, ["remove", "guard"], "every step before the start ran; nothing was started or built");
    assert.ok(reply.steps.some(row => row.step.startsWith("9. leave the services")), JSON.stringify(reply.steps));
    assert.deepEqual([copy.manifest().sandboxId, copy.manifest().preparing, git(original.root, "symbolic-ref", "--short", "HEAD").trim()], ["cccccccc-9999-8888-7777-666666666666", undefined, "main-cccccccc"]);
    assert.equal((await copy.handle("/read", { files: [{ path: "src/f0.ts" }] })).status, 200, "served once open");
    // Open with nothing in hand: no work now, and after one linger (five minutes here) the session may end.
    const now = Date.now();
    assert.deepEqual(copy.workInHand(now).work, []);
    const later = copy.workInHand(now + 5 * 60_000 + 1000);
    assert.ok(later.work.length === 0 && later.idleMs >= later.lingerMs, JSON.stringify(later));
    assert.equal(order.includes("start") || order.includes("build"), false);
  } finally {
    copy.close();
  }
  // The default: asked without the field on another copy of the same disk, the services are started.
  const again = original.make({ ...hooks, sandbox: { id: "dddddddd-9999-8888-7777-666666666666" } });
  try {
    const reply = (await again.handle("/ready", { kind: "fork" })).reply as { lock: string; started: { ok: boolean; skipped?: boolean } };
    assert.deepEqual([reply.lock, reply.started, order.at(-1)], ["open", { ok: true }, "start"]);
  } finally {
    again.close();
  }
});

test("not ready until the caller's up ends (decision not-ready-until-the-callers-up-ends; found live: a fork's /wait answered 200 'applied' for 54 s while its services were not up): after /ready { start: false } /wait and /run are refused with the reason, the up's word ends it, a failed up is said, services found up end it, one linger makes the daemon start them; start: true is as before", async () => {
  const original = await sealable();
  const first = original.make();
  await first.seal();
  first.close();
  const order: string[] = [];
  let up = false;
  let asked = 0;
  const hooks = (id: string, more: Record<string, unknown> = {}) => ({
    sandbox: { id: `${id}-9999-8888-7777-666666666666` },
    idleTimeoutMinutes: () => 10,
    removeContainers: async () => ({ ok: true }),
    installGuard: async () => ({ ok: true }),
    startServices: async () => (order.push("start"), { ok: true }),
    restartServices: async () => (order.push("restart"), { ok: true }),
    build: async () => (order.push("build"), { ok: true }),
    ...more,
  });
  type State = { lock: string; down?: boolean; awaitingUp?: { since: string }; bringUpFailed?: string; notReady?: string };
  type Refused = { error: string; awaitingUp?: true; bringUpFailed?: string };
  // The window: open for edits, down, and said; /wait and /run are refused at once with the reason, and nothing is started.
  const copy = original.make(hooks("aaaaaaaa"));
  try {
    assert.equal(((await copy.handle("/ready", { kind: "fork", start: false })).reply as State).lock, "open");
    const state = copy.state() as State;
    assert.deepEqual([state.lock, state.down, typeof state.awaitingUp?.since], ["open", true, "string"]);
    assert.match(String(state.notReady), /^not ready: this sandbox's services are being started by its caller's own rlocal up, begun \d+ s ago; nothing is checked or run before that ends$/);
    const began = Date.now();
    const waited = await copy.handle("/wait", {});
    const ran = await copy.handle("/run", { command: "true", check: true });
    assert.ok(Date.now() - began < 1000, "refused, not held");
    assert.deepEqual([waited.status, (waited.reply as Refused).awaitingUp, ran.status], [503, true, 503]);
    assert.match((waited.reply as Refused).error, /being started by its caller's own rlocal up/);
    assert.match((ran.reply as Refused).error, /nothing is checked or run before that ends/);
    assert.equal((await copy.handle("/edit", { operations: [{ op: "write", path: "notes.txt", content: "x" }] })).status, 200, "edits are open");
    await sleep(80);
    assert.deepEqual(order, [], "the daemon starts nothing beside the caller's up, an edit or not");
    // A failed up says so: /state and /wait say the bring-up failed and why, not "waiting".
    assert.deepEqual((await copy.handle("/started", { ok: false, reason: "api did not become healthy in 120 s\nsecond line" })).reply as object & { failed?: string }, { where: (await copy.handle("/state", {})).reply && (copy as unknown as { where(): unknown }).where(), awaited: true, ready: false, failed: "api did not become healthy in 120 s" });
    const failed = copy.state() as State;
    assert.deepEqual([failed.bringUpFailed, failed.awaitingUp, failed.down], ["api did not become healthy in 120 s", undefined, true]);
    const refused = await copy.handle("/wait", {});
    assert.deepEqual([refused.status, (refused.reply as Refused).bringUpFailed], [503, "api did not become healthy in 120 s"]);
    assert.match((refused.reply as Refused).error, /^not ready: the bring-up of this sandbox's services failed \(api did not become healthy in 120 s\)/);
    // The up, run again, ends well and tells: ready, and /wait and /run answer.
    assert.deepEqual(((await copy.handle("/started", { ok: true })).reply as { awaited: boolean; ready?: boolean }).ready, true);
    const now = copy.state() as State;
    assert.deepEqual([now.down, now.awaitingUp, now.bringUpFailed, now.notReady], [undefined, undefined, undefined, undefined]);
    assert.equal((await copy.handle("/wait", {})).status, 200);
    assert.equal((await copy.handle("/run", { command: "true" })).status, 200);
    // Told again when nothing is awaited (any later up of a client): nothing changes.
    assert.equal(((await copy.handle("/started", { ok: false, reason: "x" })).reply as { awaited: boolean }).awaited, false);
    assert.equal((copy.state() as State).bringUpFailed, undefined);
  } finally {
    copy.close();
  }
  // An up that never tells: the services found running with their own probes passed end the wait; the daemon starts none.
  order.length = 0;
  const found = original.make(hooks("bbbbbbbb", { callersUpMs: () => 5000, servicesUp: async () => ((asked += 1), up) }));
  try {
    await found.handle("/ready", { kind: "fork", start: false });
    for (let tries = 0; tries < 40 && asked < 2; tries += 1) await sleep(50);
    assert.ok(asked >= 2 && (found.state() as State).down === true);
    up = true;
    for (let tries = 0; tries < 40 && (found.state() as State).down; tries += 1) await sleep(50);
    assert.deepEqual([(found.state() as State).down, (found.state() as State).awaitingUp, order], [undefined, undefined, []]);
    assert.equal((await found.handle("/wait", {})).status, 200);
  } finally {
    found.close();
  }
  // No word and nothing found for one linger: the daemon starts the services itself, as after a stop seal.
  const lone = original.make(hooks("cccccccc", { callersUpMs: () => 1000, servicesUp: async () => false }));
  try {
    await lone.handle("/ready", { kind: "fork", start: false });
    assert.equal((await lone.handle("/wait", {})).status, 503);
    for (let tries = 0; tries < 60 && order.length === 0; tries += 1) await sleep(50);
    assert.equal((await lone.handle("/wait", {})).status, 200);
    assert.deepEqual([order, (lone.state() as State).down, (lone.state() as State).awaitingUp], [["restart"], undefined, undefined]);
  } finally {
    lone.close();
  }
  // start: true (or absent): the services are started by the procedure and nothing is awaited, as before.
  order.length = 0;
  const started = original.make(hooks("dddddddd"));
  try {
    const reply = (await started.handle("/ready", { kind: "fork" })).reply as State & { started: { ok: boolean } };
    assert.deepEqual([reply.lock, reply.started, reply.awaitingUp, reply.down, order], ["open", { ok: true }, undefined, undefined, ["start"]]);
    assert.equal((await started.handle("/wait", {})).status, 200);
  } finally {
    started.close();
  }
  // The caller's up tells the daemon how it ended, well or not; the daemon's own applies do not.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes("const callers = !served && !flags.serve;"));
  assert.ok(cli.includes('if (callers) await tellStarted(flags.cwd ?? process.cwd(), false, error instanceof Error ? error.message : String(error));'));
  assert.ok(cli.includes('if (callers) await tellStarted(loaded ? loaded.evaluated.root : (flags.cwd ?? process.cwd()), Boolean(loaded),'));
  assert.ok(cli.includes('requestServer(stateDir, "/started", { ok,') && cli.includes("servicesUp: async () => {"));
});

test("W17 (door A's host, the rule on process tables): an idle host with its helpers, the provider's MCP server and watchdog shows no work; a command the agent started counts for at most two hours of its life; a provider's idle tick does not count and sustained CPU does", async () => {
  const { hostWorkOf, processTable, HOST_COMMAND_MAX_SEC, HOST_WORKING_WINDOW_MS } = await import("../src/workspace-server.ts");
  type Row = { pid: number; parent: number; ageSec: number; cpuSec: number; command: string; zombie?: boolean };
  const host = { pid: 100, providers: ["claude"] };
  // As door A found it: the server, its launcher and monitor, a kept provider process with its watchdog and MCP server.
  const idle = (age: number, cpu: Record<number, number> = {}): Row[] => [
    { pid: 1, parent: 0, ageSec: age + 500, cpuSec: 3, command: "/sbin/init" },
    { pid: 100, parent: 1, ageSec: age + 60, cpuSec: 20, command: "node /opt/t3/bin/t3 serve" },
    { pid: 110, parent: 100, ageSec: age + 59, cpuSec: cpu[110] ?? 0, command: "/opt/t3/bin/t3 __process-launcher" },
    { pid: 111, parent: 110, ageSec: age + 58, cpuSec: cpu[111] ?? 1, command: "/opt/t3/bin/t3-resource-monitor" },
    { pid: 200, parent: 100, ageSec: age, cpuSec: cpu[200] ?? 30, command: "claude --output-format stream-json" },
    { pid: 210, parent: 200, ageSec: age - 1, cpuSec: 0, command: "/bin/sh -c read -r _ <&4; kill 200" },
    { pid: 220, parent: 200, ageSec: age - 2, cpuSec: cpu[220] ?? 2, command: "node /opt/rlocal/mcp/server.ts" },
    { pid: 900, parent: 1, ageSec: 5, cpuSec: 9, command: "npm test (not under the host)" },
  ];
  // Idle for an hour, looked at every 15 s: no work at any looking, though every one of them is alive throughout.
  let seen = new Map<number, Array<{ cpu: number; at: number }>>();
  for (let tick = 0; tick < 240; tick += 1) {
    // The provider and the monitor tick one CPU second every two minutes: idle processes do.
    const drift = Math.floor(tick / 8);
    const judged = hostWorkOf(idle(120 + tick * 15, { 200: 30 + drift, 111: 1 + drift, 220: 2 + Math.floor(tick / 40) }), host, seen, tick * 15_000);
    assert.deepEqual(judged.work, [], `idle at ${tick * 15} s`);
    seen = judged.seen;
  }
  // The agent starts a command (a shell and its child, long after the provider began): work, by existing.
  const withCommand = (age: number, commandAge: number): Row[] => [...idle(age), { pid: 300, parent: 200, ageSec: commandAge, cpuSec: 0, command: "/bin/zsh -c npm run dev" }, { pid: 301, parent: 300, ageSec: commandAge, cpuSec: 0, command: "node server.js" }];
  const started = hostWorkOf(withCommand(4000, 3), host, new Map(), 0);
  assert.deepEqual(started.work, ["2 commands are running under the host's server (/bin/zsh -c npm run dev; node server.js)"]);
  // Zombies (exited, not yet reaped by a parent that never waits; found live at the end of a nine-minute think):
  // not commands, and not work by CPU either, whether ps says so by state or only by how it prints the command.
  const zombies: Row[] = [...idle(4000), { pid: 310, parent: 200, ageSec: 30, cpuSec: 0, command: "[bash] <defunct>" }, { pid: 311, parent: 200, ageSec: 30, cpuSec: 50, command: "bash", zombie: true }];
  let withZombies = hostWorkOf(zombies, host, new Map(), 0);
  assert.deepEqual(withZombies.work, []);
  withZombies = hostWorkOf(zombies.map(row => (row.pid === 311 ? { ...row, cpuSec: 60 } : row)), host, withZombies.seen, 30_000);
  assert.deepEqual(withZombies.work, []);
  // The real table says which are zombies (ps's state column); this process is not one.
  assert.equal(processTable().find(row => row.pid === process.pid)?.zombie, undefined);
  // Still there with no CPU used (a dev server waiting): still work; past two hours of its life: no longer.
  assert.equal(hostWorkOf(withCommand(4000 + 3600, 3603), host, started.seen, 3_600_000).work.length, 1);
  assert.deepEqual(hostWorkOf(withCommand(4000 + HOST_COMMAND_MAX_SEC + 10, HOST_COMMAND_MAX_SEC + 13), host, new Map(), 0).work, []);
  // A turn: the provider uses CPU for a while. Not at the first looking (nothing to compare), then yes, then no more.
  let turn = hostWorkOf(idle(600, { 200: 30 }), host, new Map(), 0);
  assert.deepEqual(turn.work, []);
  turn = hostWorkOf(idle(615, { 200: 31 }), host, turn.seen, 15_000);
  assert.deepEqual(turn.work, [], "one second in fifteen: a tick");
  turn = hostWorkOf(idle(630, { 200: 34 }), host, turn.seen, 30_000);
  assert.deepEqual(turn.work, ["an agent process under the host's server is working (claude --output-format stream-json)"]);
  turn = hostWorkOf(idle(630 + 75, { 200: 34 }), host, turn.seen, 30_000 + HOST_WORKING_WINDOW_MS + 15_000);
  assert.deepEqual(turn.work, [], "quiet for a window: not working");
  // A helper that does something (the MCP server serving a tool call) is work while it does, named as a process.
  let helper = hostWorkOf(idle(600), host, new Map(), 0);
  helper = hostWorkOf(idle(610, { 220: 5 }), host, helper.seen, 10_000);
  assert.deepEqual(helper.work, ["a process under the host's server is working (node /opt/rlocal/mcp/server.ts)"]);
  // A short-lived provider probe the server starts: seen once or twice, never two seconds of CPU; not work.
  const probe = hostWorkOf([...idle(700), { pid: 400, parent: 100, ageSec: 1, cpuSec: 0, command: "claude --version" }], host, helper.seen, 100_000 + HOST_WORKING_WINDOW_MS);
  assert.deepEqual(probe.work, []);
  // No provider named at all: nothing under the server is a command; only sustained CPU says work.
  assert.deepEqual(hostWorkOf(withCommand(4000, 3), { pid: 100, providers: [] }, new Map(), 0).work, []);
});

test("/edit says what would have matched: a replace whose old text is not there comes back with the nearest stretch of the file as it is, whether it differs only in whitespace, and the first line that differs; one that matches several times comes back with the line of each; nothing is written", async () => {
  const { applyEdit, nearestTo, occurrenceLines, AFTER_LINES, MATCH_LINES } = await import("../src/workspace.ts");
  const { root } = scratch();
  const body = ["export function total(items: number[]): number {", "  let sum = 0;", "  for (const item of items) {", "    sum += item;", "  }", "  return sum;", "}", "", "export const zero = 0;", "export const one = 1;", "export const two = 0;"];
  const path = join(root, "src", "sum.ts");
  writeFileSync(path, `${body.join("\n")}\n`);
  const before = readFileSync(path, "utf8");
  // Indented two spaces deeper than the file: whitespace only, and the lines to copy are the file's own.
  const deeper = applyEdit(root, [{ op: "replace", path: "src/sum.ts", hash: sha(root, "src/sum.ts"), old: "    for (const item of items) {\n      sum += item;\n    }\n", new: "x" }]);
  assert.deepEqual([deeper.ok, deeper.refused?.reason], [false, "no-match"]);
  assert.deepEqual(deeper.refused?.near, { from: 3, lines: ["  for (const item of items) {", "    sum += item;", "  }"], whitespaceOnly: true, firstDifferentLine: { line: 3, has: "  for (const item of items) {", wanted: "    for (const item of items) {" } });
  // One line really different: not whitespace only; the first different line is named with both texts.
  const wrong = applyEdit(root, [{ op: "replace", path: "src/sum.ts", hash: sha(root, "src/sum.ts"), old: "  let sum = 0;\n  for (const item of list) {\n    sum += item;\n", new: "x" }]);
  assert.deepEqual(wrong.refused?.near, { from: 2, lines: ["  let sum = 0;", "  for (const item of items) {", "    sum += item;"], whitespaceOnly: false, firstDifferentLine: { line: 3, has: "  for (const item of items) {", wanted: "  for (const item of list) {" } });
  // No whole line agrees: the line that shares most of old's words. Nothing resembling it: no `near` at all.
  assert.deepEqual(applyEdit(root, [{ op: "replace", path: "src/sum.ts", hash: sha(root, "src/sum.ts"), old: "export function total(values: number[]) {", new: "x" }]).refused?.near?.from, 1);
  const none = applyEdit(root, [{ op: "replace", path: "src/sum.ts", hash: sha(root, "src/sum.ts"), old: "completely unrelated words here", new: "x" }]);
  assert.deepEqual([none.refused?.reason, none.refused?.near], ["no-match", undefined]);
  // Old runs past the end of the file: the stretch is shorter, and the first difference is where the file stops.
  const past = nearestTo("a\nb\n", "a\nb\n\nc\nd");
  assert.deepEqual([past?.from, past?.whitespaceOnly, past?.firstDifferentLine?.wanted], [1, false, "c"]);
  // A long old text: at most AFTER_LINES lines shown, the rest counted, as an edit's `after` does.
  const long = Array.from({ length: 100 }, (_, index) => `row ${index}`);
  const cut = nearestTo(`${long.join("\n")}\n`, long.map((line, index) => (index === 70 ? "row seventy" : ` ${line}`)).join("\n"));
  assert.deepEqual([cut?.from, cut?.lines.length, cut?.cut, cut?.whitespaceOnly, cut?.firstDifferentLine?.line], [1, AFTER_LINES, 60, false, 1]);
  // Several matches: how many, and the line each is on.
  const many = applyEdit(root, [{ op: "replace", path: "src/sum.ts", hash: sha(root, "src/sum.ts"), old: " = 0;", new: " = 1;" }]);
  assert.deepEqual([many.refused?.reason, many.refused?.matches, many.refused?.matchLines], ["many-matches", 3, [2, 9, 11]]);
  assert.deepEqual(occurrenceLines("aa\naaaa\n", "aa"), [1, 2, 2]);
  writeFileSync(join(root, "src", "rep.ts"), "x\n".repeat(200));
  const lots = applyEdit(root, [{ op: "replace", path: "src/rep.ts", hash: sha(root, "src/rep.ts"), old: "x", new: "y" }]);
  assert.deepEqual([lots.refused?.matches, lots.refused?.matchLines?.length, lots.refused?.matchLines?.at(-1)], [200, MATCH_LINES, MATCH_LINES]);
  // All or none: a refusal in the second operation leaves the first unwritten.
  const both = applyEdit(root, [{ op: "replace", path: "src/sum.ts", hash: sha(root, "src/sum.ts"), old: "export const one = 1;", new: "export const one = 11;" }, { op: "replace", path: "src/sum.ts", hash: sha(root, "src/sum.ts"), old: "nope nope", new: "x" }]);
  assert.equal(both.ok, false);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("an edit of a file no service is made from is counted at once and applied without a build; one of a service's source is built; changes not known (a generation found at start) are built", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "a.txt"), "one\n");
  let builds = 0;
  const options = { root, stateDir: state, quietMs: 20, build: async () => ((builds += 1), { ok: true }), rebuilds: (paths: string[]) => (paths.some(path => path.startsWith("src/")) ? ["api"] : []), affects: (paths: string[]) => paths.some(path => path.startsWith("src/") || path.startsWith(".railway/")) };
  const daemon = new WorkspaceCore(options).start();
  try {
    await daemon.barrier();
    const before = builds;
    // Twenty edits in a row of a file nothing is built from: each is its own generation, applied, with no build.
    let hash = (((await daemon.handle("/read", { files: [{ path: "notes/a.txt" }] })).reply as { files: Array<{ hash: string }> }).files[0]!).hash;
    let last = 0;
    for (let index = 0; index < 20; index += 1) {
      const began = Date.now();
      const reply = (await daemon.handle("/edit", { operations: [{ op: "write", path: "notes/a.txt", content: `edit ${index}\n`, hash }] })).reply as { ok: boolean; generation: number; rebuilds: string[]; hashes: Record<string, string>; steps: Array<{ step: string }>; where: { applied: number } };
      assert.deepEqual([reply.ok, reply.rebuilds, reply.generation > last], [true, [], true]);
      assert.ok(Date.now() - began < 1000, "no wait for a quiet period");
      assert.deepEqual(reply.steps.map(row => row.step), ["check and write the files", "count the change", "which services it rebuilds"]);
      last = reply.generation;
      hash = reply.hashes["notes/a.txt"]!;
    }
    const passed = await daemon.barrier();
    assert.deepEqual([passed.applied, passed.generation, builds - before], [last, last, 0]);
    assert.equal((daemon.state() as { builds: { unbuilt: number } }).builds.unbuilt >= 1, true);
    // A service's source: built.
    const source = (await daemon.handle("/edit", { operations: [{ op: "write", path: "src/new.ts", content: "export const n = 1;\n" }] })).reply as { rebuilds: string[]; generation: number };
    assert.deepEqual(source.rebuilds, ["api"]);
    assert.equal((await daemon.barrier()).applied, source.generation);
    assert.equal(builds - before, 1);
    // Both kinds pending at once: built (the unknown is never assumed away).
    writeFileSync(join(root, "notes", "b.txt"), "x\n");
    writeFileSync(join(root, "src", "new.ts"), "export const n = 2;\n");
    await daemon.barrier();
    assert.equal(builds - before, 2);
  } finally {
    daemon.close();
  }
  // A change made while nobody watched: which paths is not known to the build's bookkeeping; it is built.
  writeFileSync(join(root, "notes", "a.txt"), "while away\n");
  const before = builds;
  const again = new WorkspaceCore(options).start();
  try {
    await again.barrier();
    assert.equal(builds - before, 1);
  } finally {
    again.close();
  }
});

test("unseal answers when the workspace is open and starts the services behind the answer: an edit is taken at once, a run and a request to a service wait for the start as for a pending generation, each service is let go as it comes up, and a failed start is reported as a failed build; wait: true answers with how the start ended", async () => {
  let finish: (outcome: { ok: boolean; lines?: string[] }) => void = () => {};
  const starts: string[] = [];
  const { root, make } = await sealable({
    restartServices: () => (starts.push("restart"), new Promise<{ ok: boolean; lines?: string[] }>(resolve => (finish = resolve))),
    startServices: async () => (starts.push("start"), { ok: true }),
    services: () => ["api", "web"],
    rebuilds: (paths: string[]) => (paths.some(path => path.startsWith("src/")) ? ["api"] : []),
  });
  const daemon = make();
  try {
    await daemon.barrier();
    assert.equal((await daemon.seal()).ok, true);
    const began = Date.now();
    const lifted = await daemon.unseal();
    assert.deepEqual([lifted.ok, lifted.started, lifted.steps!.map(row => row.step)], [true, { ok: false, pending: true }, ["open"]]);
    assert.ok(Date.now() - began < 500, "the answer does not wait for the services");
    assert.deepEqual([daemon.state().lock, starts], ["open", ["restart"]], "the start is the restart on the same data, begun at once");
    assert.match(daemon.workInHand().work.join(), /is being built/, "a start in hand is work");
    // Open for edits now.
    const edited = (await daemon.handle("/edit", { operations: [{ op: "write", path: "notes.txt", content: "while starting\n" }] })).reply as { ok: boolean };
    assert.equal(edited.ok, true);
    // A request to a service is held, not passed to a container that is not there; and refused in words to one that will not wait.
    const refused = await daemon.hold("api", { wait: false });
    assert.equal(refused.status, 503);
    let apiPassed = false;
    let webPassed = false;
    const api = daemon.hold("api", { boundMs: 5000 }).then(answer => ((apiPassed = true), answer));
    const web = daemon.hold("web", { boundMs: 5000 }).then(answer => ((webPassed = true), answer));
    let waited = false;
    const barrier = daemon.barrier().then(passed => ((waited = true), passed));
    await sleep(150);
    assert.deepEqual([apiPassed, webPassed, waited], [false, false, false]);
    // api is up: its requests go; web's and the barrier still wait.
    daemon.serviceReady("api");
    assert.equal((await api).status, 200);
    await sleep(50);
    assert.deepEqual([webPassed, waited], [false, false]);
    finish({ ok: true });
    assert.equal((await web).status, 200);
    assert.equal((await barrier).buildFailed, undefined);
    assert.equal((await daemon.hold("api", { wait: false })).status, 200);

    // A start that fails: said as a failed build, to the barrier and to the hold; not tried again by itself.
    assert.equal((await daemon.seal()).ok, true);
    await daemon.unseal();
    finish({ ok: false, lines: ["db would not start"] });
    const failed = await daemon.barrier();
    assert.deepEqual(failed.buildFailed?.lines, ["db would not start"]);
    assert.match((await daemon.hold("api", { boundMs: 200 })).body, /failed to build: db would not start/);
    assert.equal(starts.filter(name => name === "restart").length, 2);
    // The next change is built, and what it brings up is up.
    writeFileSync(join(root, "src", "f0.ts"), "export const again = 1;\n");
    const next = daemon.barrier();
    for (let tries = 0; tries < 100 && starts.filter(name => name === "restart").length < 3; tries += 1) await sleep(20);
    finish({ ok: true });
    assert.equal((await next).buildFailed, undefined);
    assert.equal((await daemon.hold("api", { wait: false })).status, 200);

    // wait: true: the old shape, for a caller that wants the services before the answer.
    assert.equal((await daemon.seal()).ok, true);
    const slow = daemon.handle("/unseal", { wait: true });
    await sleep(100);
    finish({ ok: true, lines: ["up"] });
    const reply = (await slow).reply as { ok: boolean; started: { ok: boolean; lines?: string[] }; steps: Array<{ step: string }> };
    assert.deepEqual([reply.ok, reply.started, reply.steps.map(row => row.step)], [true, { ok: true, lines: ["up"] }, ["open", "start services"]]);
  } finally {
    finish({ ok: true });
    daemon.close();
  }
});

test("edit-hash-required: every operation on a file that exists must carry the hash the caller read; a replace or rename with none is refused with the current hash, so the same request sent twice cannot apply twice; a new file needs none; operations of one request carry the hash from before it", async () => {
  const { applyEdit, hashOf } = await import("../src/workspace.ts");
  const { root } = scratch();
  const path = join(root, "src", "imports.ts");
  writeFileSync(path, "import a\nexport const x = 1;\n");
  const hash = hashOf(readFileSync(path));
  // The reviewer's case: new contains old. Without a hash it is refused; nothing is written.
  const blind = applyEdit(root, [{ op: "replace", path: "src/imports.ts", old: "import a", new: "import a\nimport b" }]);
  assert.deepEqual([blind.ok, blind.refused?.reason, blind.refused?.hashRequired, "currentHash" in blind.refused!], [false, "stale", true, false]);
  assert.equal(readFileSync(path, "utf8"), "import a\nexport const x = 1;\n");
  // With the hash: applied once; the same request again is stale (the file is no longer what was read), not applied twice.
  const once = applyEdit(root, [{ op: "replace", path: "src/imports.ts", old: "import a", new: "import a\nimport b", hash }]);
  assert.equal(once.ok, true);
  const twice = applyEdit(root, [{ op: "replace", path: "src/imports.ts", old: "import a", new: "import a\nimport b", hash }]);
  assert.deepEqual([twice.ok, { ...twice.refused, message: "" }], [false, { index: 0, path: "src/imports.ts", reason: "stale", message: "" }], "and it is not told the hash: only a read gives one");
  assert.doesNotMatch(twice.refused?.message ?? "", /[0-9a-f]{16}/);
  assert.equal(readFileSync(path, "utf8"), "import a\nimport b\nexport const x = 1;\n");
  // The reply's hash is the next edit's: a chain needs no read in between.
  const chained = applyEdit(root, [{ op: "replace", path: "src/imports.ts", old: "import b", new: "import c", hash: once.hashes!["src/imports.ts"]! }]);
  assert.equal(chained.ok, true);
  const now = chained.hashes!["src/imports.ts"]!;
  assert.equal(now, hashOf(readFileSync(path)));
  // Rename, delete and write over a file that exists: the same rule.
  for (const operation of [{ op: "rename" as const, path: "src/imports.ts", to: "src/moved.ts" }, { op: "delete" as const, path: "src/imports.ts" }, { op: "write" as const, path: "src/imports.ts", content: "gone\n" }]) {
    const refused = applyEdit(root, [operation]);
    assert.deepEqual([refused.ok, refused.refused?.reason, refused.refused?.hashRequired, "currentHash" in refused.refused!], [false, "stale", true, false], operation.op);
  }
  // Several operations on one file in one request: each carries the hash from before the request.
  const several = applyEdit(root, [{ op: "replace", path: "src/imports.ts", old: "import a", new: "import A", hash: now }, { op: "replace", path: "src/imports.ts", old: "import c", new: "import C", hash: now }, { op: "rename", path: "src/imports.ts", to: "src/moved.ts", hash: now }]);
  assert.equal(several.ok, true);
  assert.equal(readFileSync(join(root, "src", "moved.ts"), "utf8"), "import A\nimport C\nexport const x = 1;\n");
  // A file that does not exist: created with no hash; a second create is refused, the file being there now.
  assert.equal(applyEdit(root, [{ op: "write", path: "src/fresh.ts", content: "one\n" }]).ok, true);
  const there = applyEdit(root, [{ op: "write", path: "src/fresh.ts", content: "two\n" }]);
  assert.deepEqual([there.ok, there.refused?.hashRequired], [false, true]);
  assert.equal(readFileSync(join(root, "src", "fresh.ts"), "utf8"), "one\n");
  // Created and edited in one request: the later operation needs no hash (the request made the content).
  assert.equal(applyEdit(root, [{ op: "write", path: "src/both.ts", content: "a b\n" }, { op: "replace", path: "src/both.ts", old: "b", new: "c" }]).ok, true);
});

/** A home shaped like a carried T3 0.1.x: an identity, the source's server record, settings with one override on and one silent, an installed version. */
function carriedT3(version = "0.1.13"): { home: string; userdata: string } {
  const home = scratchDir("rlocal-home-");
  const userdata = join(home, ".t3", "userdata");
  mkdirSync(userdata, { recursive: true });
  writeFileSync(join(userdata, "environment-id"), "env-of-the-source\n");
  writeFileSync(join(userdata, "server-runtime.json"), JSON.stringify({ pid: 4242, serverVersion: version }));
  writeFileSync(join(userdata, "settings.json"), JSON.stringify({ theme: "dark", projectSettingsOverrides: { p1: { continueThreadsAfterServerUpdate: true, model: "x" }, p2: { model: "y" } } }));
  mkdirSync(join(home, ".t3", "runtime", "versions", version), { recursive: true });
  writeFileSync(join(home, ".t3", "runtime", "versions", version, ".install-complete"), `${version}\n`);
  return { home, userdata };
}

test("copy-settle (1, the one step): a disk whose mark names another sandbox is settled before the daemon listens and first in ready, once; the mark is this sandbox's afterwards; an own disk never marked is marked and nothing of it is cleared; /ready's steps and /state say what was cleared", async () => {
  const { T3, MARK_FILE, settleCopy } = await import("../src/hosts.ts");
  const original = await sealable();
  const baseId = "aaaaaaaa-1111-2222-3333-444444444444";
  // The base's own first start under this code: marked, and its hold and host are left alone.
  const first = original.make();
  await first.handle("/keep", { minutes: 200 });
  await first.handle("/host", { pid: process.pid, providers: ["claude"] });
  assert.equal(readFileSync(join(original.state, MARK_FILE), "utf8").trim(), baseId);
  assert.match(first.workInHand().work.join(), /kept until/);
  assert.equal((first.state() as { carried?: unknown }).carried, undefined);
  // A run in flight and a finished one, as the base has them.
  const runs = join(original.state, "runs");
  for (const [name, status] of [["run-flying", undefined], ["run-done", "0\n"]] as const) {
    mkdirSync(join(runs, name), { recursive: true });
    writeFileSync(join(runs, name, "pid"), String(process.pid));
    writeFileSync(join(runs, name, "out"), `${name} said this\n`);
    if (status) writeFileSync(join(runs, name, "status"), status);
  }
  await first.seal();
  first.close();
  // A second start of the base (rlocal upgraded): still its own; nothing cleared.
  const again = original.make();
  assert.equal(existsSync(join(original.state, "keep.json")), true);
  again.close();

  const { home, userdata } = carriedT3();
  const t3: typeof T3 = { ...T3, bases: () => [join(home, ".t3")], server: () => undefined };
  const copyId = "eeeeeeee-9999-8888-7777-666666666666";
  // (a) The copy's daemon starts: settled before start() returns, which is before anything listens.
  const copy = original.make({ sandbox: { id: copyId }, idleTimeoutMinutes: () => 10, session: () => ({ running: true }), carried: { home, hosts: [t3] } });
  try {
    assert.equal(readFileSync(join(original.state, MARK_FILE), "utf8").trim(), copyId);
    assert.deepEqual([existsSync(join(original.state, "keep.json")), existsSync(join(original.state, "host.json")), existsSync(join(userdata, "environment-id")), existsSync(join(userdata, "server-runtime.json"))], [false, false, false, false]);
    assert.deepEqual(JSON.parse(readFileSync(join(userdata, "settings.json"), "utf8")), { theme: "dark", projectSettingsOverrides: { p1: { continueThreadsAfterServerUpdate: false, model: "x" }, p2: { model: "y", continueThreadsAfterServerUpdate: false } }, continueThreadsAfterServerUpdate: false });
    // (b) First in ready, where it finds the disk settled and says what that settle cleared; every numbered step as before.
    const reply = (await copy.handle("/ready", { kind: "fork", start: false })).reply as { lock: string; steps: Array<{ step: string }>; carried: { from: string; cleared: string[]; hosts: Array<{ host: string; version?: string; claimed: boolean }> } };
    assert.equal(reply.lock, "open");
    assert.deepEqual(reply.steps.map(row => row.step.slice(0, 2)), ["se", "1.", "2.", "3.", "4.", "5.", "6.", "7.", "8.", "9."]);
    assert.match(reply.steps[0]!.step, /^settle what the copy carried \(done when the daemon started\): an explicit keep; the registered host; 2 runs of the source marked as its own \(1 in flight there: how it ended is not known here\); the home's live-written state: checked, nothing there \(no \.t3 database, no \.claude\.json, no \.jsonl\); t3: the source's server record \(server-runtime\.json\); t3: its identity \(environment-id\); t3: turns in flight will not continue by themselves \(continueThreadsAfterServerUpdate off server-wide and in 2 project overrides; 3 of them allowed it\); t3: put back when its server has started here and its recovery has run, 60 s after that start at the latest$/);
    // /state: where the disk came from, what was cleared, and the host still settled, with its version, claimed.
    assert.deepEqual([reply.carried.from, reply.carried.cleared.length, reply.carried.hosts], [baseId, 8, [{ host: "t3", base: join(home, ".t3"), version: "0.1.13", claimed: true }]]);
    // (5) No run of the base reads as live here though its pid is a live process of this machine; output readable, marked the base's.
    assert.deepEqual(copy.workInHand().work, []);
    const flying = (copy as unknown as { readRun(name: string): { carried?: string; unknown?: boolean; running?: boolean; output?: string } }).readRun("run-flying");
    assert.deepEqual([flying.carried, flying.unknown, flying.running], [baseId, true, undefined], JSON.stringify(flying));
    assert.match(flying.output ?? "", /run-flying said this/);
    assert.equal(readFileSync(join(runs, "run-done", "carried"), "utf8").trim(), baseId);
    // Once: asked again by anyone, nothing more is cleared (a keep set on the copy since is the copy's own).
    await copy.handle("/keep", { minutes: 5 });
    assert.deepEqual(settleCopy(original.state, copyId, { home, hosts: [t3] }), { copy: false, cleared: [] });
    assert.equal(existsSync(join(original.state, "keep.json")), true);
  } finally {
    copy.close();
  }
});

test("copy-settle (1c, the command): with no daemon running, `rlocal settle` settles a copied disk and is silent and changes nothing when the mark is this sandbox's; it never fails a login", async () => {
  const { settleCommand } = await import("../src/settle.ts");
  const { MARK_FILE } = await import("../src/hosts.ts");
  const project = scratchDir("rlocal-settle-project-");
  const state = join(project, ".railway", "local", "workspace");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, MARK_FILE), "source-sandbox\n");
  writeFileSync(join(state, "keep.json"), "{}");
  writeFileSync(join(project, ".railway", "local", "alive.pid"), "999999\n");
  const done = settleCommand(project, "this-sandbox");
  assert.equal(done.status, 0);
  assert.match(done.line, /^rlocal settle: this disk came from sandbox source-s; cleared: an explicit keep; the source's session pid file/);
  assert.deepEqual([existsSync(join(state, "keep.json")), existsSync(join(project, ".railway", "local", "alive.pid")), readFileSync(join(state, MARK_FILE), "utf8")], [false, false, "this-sandbox\n"]);
  // Again, and from a real process as the guard runs it: nothing printed, nothing changed, exit 0.
  writeFileSync(join(state, "keep.json"), "{}");
  assert.deepEqual(settleCommand(project, "this-sandbox"), { status: 0, line: "" });
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "src", "settle.ts"), project], { encoding: "utf8", env: { ...process.env, RAILWAY_SANDBOX_ID: "this-sandbox" } });
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, "", ""]);
  assert.equal(existsSync(join(state, "keep.json")), true);
  // Not in a sandbox: said, nothing touched. A disk that cannot be settled: said, and still exit 0.
  const noRecord = join(project, "no-seed.json");
  assert.equal(settleCommand(project, undefined, { seedFile: noRecord }).status, 1);
  assert.equal(settleCommand(join(project, "no", "such"), "x").status, 0);
  // The line a login file runs: silent and status 0 when the mark is this sandbox's (no process of ours), when
  // rlocal is not at the path it names, and when it settles; and it does settle a disk marked for another sandbox.
  const { settleShellLine } = await import("../src/settle.ts");
  const source = join(import.meta.dirname, "..", "src", "settle.ts");
  const login = (line: string, id: string | undefined) => spawnSync("sh", ["-c", `${line}; echo "status=$?"`], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: scratchDir("rlocal-login-home-"), ...(id ? { RAILWAY_SANDBOX_ID: id } : {}) } });
  assert.match(settleShellLine("/work/app"), /^\[ "\$\(cat '\/work\/app\/\.railway\/local\/workspace\/settled-for' 2>\/dev\/null\)" = "\$\{RAILWAY_SANDBOX_ID:-unknown\}" \] \|\| \{ \[ -f '\/opt\/rlocal\/src\/settle\.ts' \] && command -v node/);
  for (const [line, id] of [[settleShellLine(project, source), "this-sandbox"], [settleShellLine(project, join(project, "not-installed.ts")), "a-login-sandbox"]] as const) {
    const ran = login(line, id);
    assert.deepEqual([ran.stdout, ran.stderr, readFileSync(join(state, MARK_FILE), "utf8")], ["status=0\n", "", "this-sandbox\n"], line);
  }
  const settledByLogin = login(settleShellLine(project, source), "a-login-sandbox");
  assert.deepEqual([settledByLogin.stdout, settledByLogin.stderr, readFileSync(join(state, MARK_FILE), "utf8"), existsSync(join(state, "keep.json"))], ["status=0\n", "", "a-login-sandbox\n", false]);
  writeFileSync(join(state, MARK_FILE), "this-sandbox\n");
  writeFileSync(join(state, "keep.json"), "{}");
  // long-think-2 (6): a shell with no RAILWAY_SANDBOX_ID: the id is read from the sandbox's own record on the disk.
  const record = join(project, "seed.json");
  writeFileSync(record, JSON.stringify({ sandbox: "a-third-sandbox", branch: "b" }));
  const byRecord = settleCommand(project, undefined, { seedFile: record });
  assert.deepEqual([byRecord.status, /this disk came from sandbox this-san; cleared: an explicit keep/.test(byRecord.line), readFileSync(join(state, MARK_FILE), "utf8")], [0, true, "a-third-sandbox\n"], byRecord.line);
  // A record that still names the source (the client has not rewritten it yet): the mark matches, nothing is done.
  writeFileSync(join(state, "keep.json"), "{}");
  assert.deepEqual([settleCommand(project, undefined, { seedFile: record }), existsSync(join(state, "keep.json"))], [{ status: 0, line: "" }, true]);
});

test("copy-settle (2, 3): the daemon finds a known host's server among the processes and registers it with no /host from anyone; the host's settings are put back, key by key, no sooner than its own minimum after the server is seen, when its recovery has run, or at its own bound whatever it says; a version the table was not written from is settled the same and not claimed; a server already running on the copy is left as it is", async () => {
  const { T3, settleCopy, settledHosts, hostTender, lastSettle, MARK_FILE } = await import("../src/hosts.ts");
  const { home, userdata } = carriedT3();
  const state = scratchDir("rlocal-settle-");
  writeFileSync(join(state, MARK_FILE), "the-source\n");
  let recovered: boolean | undefined = false;
  let serving = false;
  const t3: typeof T3 = { ...T3, bases: () => [join(home, ".t3")], recovered: () => recovered, server: (rows, at) => (serving ? T3.server(rows, at) : undefined) };
  const settled = settleCopy(state, "the-copy", { home, hosts: [t3] });
  assert.equal(settled.copy, true);
  serving = true;
  const registered: Array<{ pid: number; providers: string[] }> = [];
  let now = 1_000_000;
  const tend = hostTender(state, "the-copy", { hosts: [t3], home, now: () => now, register: (pid, providers) => void registered.push({ pid, providers }), registered: () => registered.at(-1)?.pid });
  // No server yet: nothing registered, nothing restored, however long.
  now += 600_000;
  assert.deepEqual(tend([{ pid: 1, command: "/sbin/init" }, { pid: 50, command: "/opt/t3/bin/t3 __process-launcher" }]), { restored: [], waiting: [] });
  assert.deepEqual(registered, []);
  // T3's launcher starts the server: found by its command line (its record is not written yet), registered as /host would.
  const table = [{ pid: 1, command: "/sbin/init" }, { pid: 700, command: `/root/.t3/runtime/versions/0.1.13/bin/t3 serve --host 127.0.0.1 --port 3773 --base-dir ${join(home, ".t3")}` }, { pid: 701, command: "claude --output-format stream-json" }];
  assert.match(tend(table).waiting.join(), /its server started 0 s ago/);
  assert.deepEqual(registered, [{ pid: 700, providers: ["claude", "codex"] }]);
  // Past the minimum, recovery not finished: waits. Finished: the keys go back as they were; the file is otherwise the host's.
  now += T3.restoreAfterMs + 1;
  assert.match(tend(table).waiting.join(), /its startup recovery has not finished/);
  writeFileSync(join(userdata, "settings.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(userdata, "settings.json"), "utf8")), theme: "light" }));
  recovered = true;
  const put = tend(table).restored;
  assert.deepEqual([put.length, /its startup recovery was seen finished \(no run left open\)$/.test(put[0] ?? "")], [1, true], put.join());
  assert.deepEqual(lastSettle(state, "the-copy")?.restored?.map(row => [row.host, row.by]), [["t3", "recovery"]]);
  assert.deepEqual(JSON.parse(readFileSync(join(userdata, "settings.json"), "utf8")), { theme: "light", projectSettingsOverrides: { p1: { continueThreadsAfterServerUpdate: true, model: "x" }, p2: { model: "y" } } });
  assert.deepEqual([settledHosts(state, "the-copy"), registered.length], [[], 1], "registered once, restored once");
  assert.deepEqual(tend(table), { restored: [], waiting: [] });

  // Recovery that cannot be told (no sqlite, no table): restored at the host's bound after its server was seen, not before.
  const second = carriedT3("0.2.0");
  const state2 = scratchDir("rlocal-settle-");
  writeFileSync(join(state2, MARK_FILE), "the-source\n");
  let serving2 = false;
  const unknown: typeof T3 = { ...T3, bases: () => [join(second.home, ".t3")], recovered: () => undefined, server: (rows, at) => (serving2 ? T3.server(rows, at) : undefined) };
  const settled2 = settleCopy(state2, "copy-2", { home: second.home, hosts: [unknown] });
  serving2 = true;
  // An unknown version: settled the same way, said, and not claimed.
  assert.match(settled2.cleared.join("; "), /version 0\.2\.0 is not one this was written from: settled the same way, not claimed/);
  assert.deepEqual(settledHosts(state2, "copy-2").map(row => [row.version, row.claimed]), [["0.2.0", false]]);
  assert.equal(JSON.parse(readFileSync(join(second.userdata, "settings.json"), "utf8")).continueThreadsAfterServerUpdate, false);
  const tend2 = hostTender(state2, "copy-2", { hosts: [unknown], home: second.home, now: () => now, register: () => {}, registered: () => 700 });
  tend2(table);
  now += T3.restoreByMs - 1000;
  assert.match(tend2(table).waiting.join(), /cannot be told/);
  now += 2000;
  // w5: a run the host never closes (or a state that cannot be read) does not hold the restore: the bound ends the wait, and that is what is said.
  const forced = tend2(table).restored;
  assert.match(forced[0] ?? "", /forced at the host's bound of 60 s after its server was seen: whether its recovery had run could not be told$/);
  assert.deepEqual(lastSettle(state2, "copy-2")?.restored?.map(row => row.by), ["bound"]);

  // The server was already running on the copy when the settle first met the disk: nothing is changed under it.
  const third = carriedT3();
  const state3 = scratchDir("rlocal-settle-");
  writeFileSync(join(state3, MARK_FILE), "the-source\n");
  const before = readFileSync(join(third.userdata, "settings.json"), "utf8");
  const live: typeof T3 = { ...T3, bases: () => [join(third.home, ".t3")], server: () => ({ pid: 700 }) };
  const late = settleCopy(state3, "copy-3", { home: third.home, hosts: [live] });
  // Said in words an opener can print, in the settle's own result (and so in /state `carried.unsettled`); nothing is kept to put back.
  const why = "its server was already running on this copy (pid 700) when the disk was first settled here, so nothing of it was changed: it runs with the identity the disk carried, the same as the sandbox this disk came from, and any turn that was in flight there may have continued here";
  assert.deepEqual([late.cleared, late.unsettled, settledHosts(state3, "copy-3")], [["the home's live-written state: checked, nothing there (no .t3 database, no .claude.json, no .jsonl)", `t3: NOT settled: ${why}`], [{ host: "t3", base: join(third.home, ".t3"), why }], []]);
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const told = new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: state3, quietMs: 20, build: async () => ({ ok: true }), sandbox: { id: "copy-3" }, carried: { home: third.home, hosts: [live] } });
  assert.deepEqual([(told.state() as { carried: { unsettled: unknown; claimed: boolean } }).carried.unsettled, (told.state() as { carried: { claimed: boolean } }).carried.claimed], [[{ host: "t3", base: join(third.home, ".t3"), why }], false]);
  assert.deepEqual([readFileSync(join(third.userdata, "settings.json"), "utf8"), existsSync(join(third.userdata, "environment-id"))], [before, true]);
});

test("long-think: a turn in flight in a host whose server runs here is work in hand, read from the host's own state; a completed turn, a server that is gone, and a turn older than the host's bound are not; an idle registered host still shows no work; /keep and /host say when no counted session runs", async () => {
  const { T3, turnsInFlight } = await import("../src/hosts.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { home, userdata } = carriedT3();
  const database = new DatabaseSync(join(userdata, "statev2.sqlite"));
  database.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, requested_at TEXT, completed_at TEXT)");
  const now = Date.parse("2026-12-06T03:00:00.000Z");
  const insert = database.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)");
  insert.run("r1", "thread-1", "2026-12-06T02:10:00.000Z", "2026-12-06T02:12:00.000Z");
  const t3: typeof T3 = { ...T3, bases: () => [join(home, ".t3")] };
  const server = [{ pid: 700, command: `/x/t3 serve --host 127.0.0.1 --port 1 --base-dir ${join(home, ".t3")}` }];
  // Every turn completed: an idle host; nothing.
  assert.deepEqual(turnsInFlight(server, { home, hosts: [t3], now }), []);
  // A turn in flight for fifty minutes, no CPU, no request: work, named.
  insert.run("r2", "thread-2", "2026-12-06T02:10:00.000Z", null);
  assert.deepEqual(turnsInFlight(server, { home, hosts: [t3], now }), ["a turn is in flight in t3 (thread thread-2, since 2026-12-06T02:10:00.000Z; counts as work until 2026-12-06T04:10:00.000Z)"]);
  // The bound is the host's own entry: two hours from the turn's request, the same as a shell command under the host.
  assert.equal(T3.turnMaxMs, 2 * 3600_000);
  assert.equal(turnsInFlight(server, { home, hosts: [t3], now: Date.parse("2026-12-06T04:09:59.000Z") }).length, 1);
  assert.equal(turnsInFlight(server, { home, hosts: [t3], now: Date.parse("2026-12-06T04:10:00.000Z") }).length, 0);
  // The server is gone (its process is not here): its state says "in flight" for ever; not work.
  assert.deepEqual(turnsInFlight([{ pid: 1, command: "/sbin/init" }], { home, hosts: [t3], now }), []);
  // Older than the bound: not work.
  assert.deepEqual(turnsInFlight(server, { home, hosts: [t3], now: now + T3.turnMaxMs }), []);
  // Completed: none again.
  database.exec("UPDATE orchestration_v2_projection_runs SET completed_at = '2026-12-06T03:01:00.000Z' WHERE run_id = 'r2'");
  assert.deepEqual(turnsInFlight(server, { home, hosts: [t3], now }), []);
  // A state that says nothing of when: counted from when it was first seen here, for the bound.
  database.exec("CREATE TABLE other (x)");
  const untimed: typeof T3 = { ...t3, turns: () => [{ id: "t" }] };
  assert.equal(turnsInFlight(server, { home, hosts: [untimed], now }).length, 1);
  assert.equal(turnsInFlight(server, { home, hosts: [untimed], now: now + T3.turnMaxMs - 1 }).length, 1);
  assert.equal(turnsInFlight(server, { home, hosts: [untimed], now: now + T3.turnMaxMs + 1 }).length, 0);
  database.close();

  // In the daemon: with a host registered, the turn is in its work list; and a hold or host with no session says so.
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  let session = false;
  const flying: typeof T3 = { ...t3, server: () => ({ pid: process.pid }), turns: () => [{ id: "thread-9", since: Date.now() - 60_000 }] };
  const daemon = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }), sandbox: { id: "s" }, idleTimeoutMinutes: () => 10, session: () => ({ running: session }), carried: { home, hosts: [flying] } }).start();
  try {
    await daemon.barrier();
    const kept = (await daemon.handle("/keep", { minutes: 5 })).reply as { session?: { running: boolean }; warning?: string; kept?: unknown };
    assert.deepEqual([kept.session, Boolean(kept.kept)], [{ running: false }, true]);
    assert.match(kept.warning ?? "", /No counted session is running in this sandbox, so nothing here can keep it/);
    const hosted = (await daemon.handle("/host", { pid: process.pid, providers: ["claude"] })).reply as { session?: unknown; warning?: string };
    assert.deepEqual(hosted.session, { running: false });
    // And every route that says where it is from says it too, so a caller by any way in learns it; nothing once it runs.
    for (const [route, body] of [["/read", { files: [{ path: "src/a.ts" }] }], ["/list", {}], ["/state", {}], ["/edit", { operations: [{ op: "write", path: "notes.txt", content: "x\n" }] }], ["/run", { command: "true" }], ["/wait", {}]] as const) {
      assert.equal(((await daemon.handle(route, body)).reply as { where: { session?: boolean } }).where.session, false, route);
    }
    session = true;
    assert.equal("warning" in ((await daemon.handle("/keep", { minutes: 0 })).reply as object), false);
    assert.equal("session" in ((await daemon.handle("/read", { files: [{ path: "src/a.ts" }] })).reply as { where: object }).where, false);
    assert.match(daemon.workInHand().work.join("; "), /a turn is in flight in t3 \(thread thread-9, since [^;]+; counts as work until /);
    // The same registered host with no turn: no work.
    flying.turns = () => [];
    assert.deepEqual(daemon.workInHand().work, []);
  } finally {
    daemon.close();
  }
});

test("long-think-2 (2): while a client holds a stream and there is work in hand with no counted session, the daemon asks it up the stream to start the session, at most every 30 s; nothing is said with no work, with a session, or with no client attached; /state says how many clients are attached", async () => {
  const { WorkspaceCore, SESSION_ROUTE, SESSION_ASK_EVERY_MS } = await import("../src/workspace-server.ts");
  const { SESSION_ROUTE: clientsRoute } = await import("../src/connection.ts");
  assert.equal(SESSION_ROUTE, clientsRoute, "the daemon and the client's connection use the same route");
  const { root, state } = scratch();
  let session = false;
  const daemon = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }), sandbox: { id: "s" }, idleTimeoutMinutes: () => 10, session: () => ({ running: session }) }).start();
  try {
    await daemon.barrier();
    let now = Date.now() + 1000;
    // Work in hand (a hold), no session, but nobody attached: nobody to tell.
    daemon.setKeep(30);
    assert.deepEqual([daemon.tellSession(now), (daemon.state() as { clients: number }).clients], [false, 0]);
    const lines: string[] = [];
    const detach = daemon.attach(line => void lines.push(line));
    assert.equal((daemon.state() as { clients: number }).clients, 1);
    assert.equal(daemon.tellSession(now), true);
    const asked = JSON.parse(lines[0]!) as { up: string; route: string; body: { session: boolean; work: string[] } };
    assert.deepEqual([asked.route, asked.body.session, /^kept until /.test(asked.body.work[0] ?? ""), lines[0]!.endsWith("\n")], ["/session", false, true, true]);
    // The client's connection answers it itself; the answer is the daemon's to note.
    assert.equal(daemon.upReply(asked.up, 200, { starting: true }), true);
    assert.deepEqual((daemon.state() as { sessionAsks: { asked: number; clients: number; answers: number[] } }).sessionAsks, { asked: 1, lastAt: new Date(now).toISOString(), clients: 1, answers: [200] });
    // Still true 29 s later: not said again. At 30 s: said again.
    now += SESSION_ASK_EVERY_MS - 1000;
    assert.deepEqual([daemon.tellSession(now), lines.length], [false, 1]);
    now += 1000;
    assert.deepEqual([daemon.tellSession(now), lines.length], [true, 2]);
    // The session runs: nothing. It ended and there is no work (an open workspace, nothing in flight): nothing.
    now += SESSION_ASK_EVERY_MS;
    session = true;
    assert.equal(daemon.tellSession(now), false);
    session = false;
    daemon.setKeep(0);
    assert.deepEqual([daemon.workInHand(now).work, daemon.tellSession(now), lines.length], [[], false, 2]);
    detach();

    // Against the client's own receiver (src/connection.ts): a connection that serves holds a stream; the daemon's
    // line goes up it, the connection starts the session through its gate and answers, and the answer is the daemon's.
    const { Connection } = await import("../src/connection.ts");
    const starts: number[] = [];
    let release: (() => void) | undefined;
    const connection = new Connection(
      async onText => {
        let end!: () => void;
        const ended = new Promise<void>(resolve => (end = resolve));
        release = daemon.attach(onText);
        return {
          write: line => {
            const sent = JSON.parse(line) as { up?: string; status?: number; reply?: unknown };
            if (typeof sent.up === "string") daemon.upReply(sent.up, Number(sent.status), sent.reply);
          },
          ended,
          close: () => (release?.(), end()),
        };
      },
      { startSession: async () => void starts.push(Date.now()), sessionRestartMs: 10 },
    );
    connection.serve(async () => ({ status: 200, reply: {} }));
    for (let tries = 0; tries < 100 && (daemon.state() as { clients: number }).clients === 0; tries += 1) await new Promise(resolve => setTimeout(resolve, 5));
    daemon.setKeep(30);
    now += SESSION_ASK_EVERY_MS;
    assert.equal(daemon.tellSession(now), true);
    for (let tries = 0; tries < 100 && starts.length === 0; tries += 1) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(starts.length, 1, "the client started the session on the daemon's ask");
    assert.deepEqual((daemon.state() as { sessionAsks: { asked: number; answers: number[] } }).sessionAsks.answers, [200]);
    connection.close();
  } finally {
    daemon.close();
  }
});

test("long-think-2 (4, 7) and copy-identity: a resume, a fork and a template start all get a new host identity; a copy with a carried run and turns but no host server running has no work and idles out; a settle that fails leaves the copy failed and /state says nothing is claimed", async () => {
  const { T3, MARK_FILE, settleCopy, turnsInFlight } = await import("../src/hosts.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { aliveDecision } = await import("../src/alive.ts");
  // (3, as decided in "copy-identity") Every copy gets a new host identity, a resume too: the record's `continues` is a fact for people and is read by nothing.
  for (const record of [{ sandbox: "the-copy", continues: "the-gone-sandbox" }, { sandbox: "the-copy" }, undefined]) {
    const carried = carriedT3();
    const disk = scratchDir("rlocal-settle-");
    mkdirSync(join(disk, "p", ".railway", "local", "workspace"), { recursive: true });
    const stateDir = join(disk, "p", ".railway", "local", "workspace");
    writeFileSync(join(stateDir, MARK_FILE), "the-gone-sandbox\n");
    if (record) {
      mkdirSync(join(disk, ".rlocal"));
      writeFileSync(join(disk, ".rlocal", "seed.json"), JSON.stringify(record));
    }
    const t3: typeof T3 = { ...T3, bases: () => [join(carried.home, ".t3")], server: () => undefined };
    const settled = settleCopy(stateDir, "the-copy", { home: carried.home, hosts: [t3] });
    assert.deepEqual([settled.copy, existsSync(join(carried.userdata, "environment-id")), existsSync(join(carried.userdata, "server-runtime.json"))], [true, false, false], JSON.stringify(record));
    assert.equal("continues" in settled, false);
  }

  // (4) A copy that carried a run in flight (its pid is a live process here) and a host whose state says a turn is
  // in flight, with no host server running here: no work, and the session's rule ends it after one linger.
  const { root, state } = scratch();
  mkdirSync(join(state, "runs", "carried-run"), { recursive: true });
  writeFileSync(join(state, "runs", "carried-run", "pid"), String(process.pid));
  writeFileSync(join(state, MARK_FILE), "the-source\n");
  // Made ready already (its manifest names it); what is left of the copy is what the settle clears.
  writeFileSync(join(state, "manifest.json"), JSON.stringify({ sandboxId: "the-copy" }));
  const { home } = carriedT3();
  const down: typeof T3 = { ...T3, bases: () => [join(home, ".t3")], server: () => undefined, turns: () => [{ id: "carried-turn", since: Date.now() - 1000 }] };
  const copy = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }), sandbox: { id: "the-copy" }, idleTimeoutMinutes: () => 10, session: () => ({ running: true }), carried: { home, hosts: [down] } }).start();
  try {
    await copy.barrier();
    // Even with a host registered (some process of this machine), the carried turn is not work: its server is not found running.
    copy.setHost(process.pid, []);
    assert.deepEqual(turnsInFlight([{ pid: process.pid, command: "node" }], { home, hosts: [down] }), []);
    const later = Date.now() + 301_000;
    const answer = copy.workInHand(later);
    assert.deepEqual([answer.work, answer.idleMs >= answer.lingerMs, answer.lingerMs], [[], true, 300_000]);
    assert.match(aliveDecision({ lastAnswerAt: later, lastStartAt: later }, answer, later, 300_000).exit ?? "", /^no work in hand for 30\d s/);
  } finally {
    copy.close();
  }

  // (7) The settle fails on a copy (its host's state cannot be changed): the copy is `failed`, with the reason, and
  // /state says the guarantee is not claimed. Nothing is served.
  const broken = scratch();
  mkdirSync(broken.state, { recursive: true });
  writeFileSync(join(broken.state, MARK_FILE), "the-source\n");
  const failing: typeof T3 = { ...T3, bases: () => [join(home, ".t3")], server: () => undefined, settle: () => { throw new Error("EACCES: settings.json cannot be written"); } };
  const failed = new WorkspaceCore({ root: broken.root, stateDir: broken.state, quietMs: 20, build: async () => ({ ok: true }), sandbox: { id: "the-copy" }, carried: { home, hosts: [failing] } }).start();
  try {
    const said = (await failed.handle("/state", {})).reply as { lock: string; step: { what: string; reason: string }; carried: { failed: string; claimed: boolean } };
    assert.deepEqual([said.lock, said.carried.claimed, readFileSync(join(broken.state, MARK_FILE), "utf8")], ["failed", false, "the-source\n"], JSON.stringify(said));
    assert.match(said.carried.failed, /the settle of what this disk carried failed \(EACCES: settings\.json cannot be written\): what it carried may still act or hold here, and nothing is claimed of this copy/);
    assert.equal((await failed.handle("/edit", { operations: [{ op: "write", path: "x.txt", content: "x" }] })).status, 503);
    assert.equal(((await failed.handle("/ready", { kind: "fork", start: false })).reply as { lock: string }).lock, "failed");
  } finally {
    failed.close();
  }
});

test("long-think-2 (6): every refusal of an edit carries its whole sentence in `message`, worded by the daemon and naming no tool", () => {
  const root = scratchDir("rlocal-refusal-");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "const one = 1;\n  const two = 2;\nconst one = 1;\n");
  writeFileSync(join(root, "src", "b.bin"), Buffer.from([0, 1, 2, 0]));
  const hash = sha(root, "src/a.ts");
  const message = (operations: Parameters<typeof applyEdit>[1]) => applyEdit(root, operations).refused?.message ?? "";
  assert.match(message([{ op: "write", path: "src/a.ts", content: "x" }]), /^Nothing was changed \(all or none\): operation 1 of 1 \(src\/a\.ts\) was refused: it carries no hash, and the file exists\. .* may ALREADY BE APPLIED\. Read the file, look, and send the change with the hash that read gives\.$/);
  assert.match(message([{ op: "write", path: "src/new.ts", content: "x" }, { op: "replace", path: "src/a.ts", old: "two", new: "2", hash: "0000000000000000" }]), /operation 2 of 2 \(src\/a\.ts\) was refused: the file is not what the hash names: .* only a read gives the hash a change needs, and this refusal does not\. The other 1 operation was not applied either: send the whole request again with operation 2 corrected\.$/);
  assert.match(message([{ op: "replace", path: "src/a.ts", old: "    const two = 2;\n", new: "x", hash }]), /old was not found in the file; it must match exactly, whitespace included\. The nearest text is at line 2, exactly as the file has it:\n2:   const two = 2;\nIt differs from old only in whitespace/);
  assert.match(message([{ op: "replace", path: "src/a.ts", old: "nothing like this anywhere zzz", new: "x", hash }]), /nothing in the file resembles it/);
  assert.match(message([{ op: "replace", path: "src/a.ts", old: "const one = 1;", new: "x", hash }]), /old occurs 2 times in the file, at lines 1, 3\. Extend old/);
  assert.match(message([{ op: "replace", path: "src/none.ts", old: "a", new: "b" }]), /there is no such file\.$/);
  assert.match(message([{ op: "rename", path: "src/a.ts", to: "src/b.bin", hash }]), /\(src\/b\.bin\) was refused: a file is already there\.$/);
  assert.match(message([{ op: "write", path: "../out.ts", content: "x" }]), /the path is outside the workspace\.$/);
  assert.match(message([{ op: "replace", path: "src/b.bin", old: "a", new: "b", hash: sha(root, "src/b.bin") }]), /binary/);
  for (const text of [message([{ op: "write", path: "src/a.ts", content: "x" }]), message([{ op: "replace", path: "src/a.ts", old: "zzz", new: "x", hash }])]) assert.doesNotMatch(text, /railway_|rlocal /);
});

test("the lock survives the daemon: replaced while sealed stays sealed; started after a crash while sealed stays sealed, with what changed while sealed; unsealed and replaced before the services are back, they are started again; a seal that was interrupted is undone and said; closing stays closing; a copy of a sealed disk is not sealed by it", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  let starts = 0;
  let finishStart: (() => void) | undefined;
  const options = {
    root,
    stateDir: state,
    quietMs: 20,
    build: async () => ({ ok: true }),
    stopServices: async () => ({ ok: true }),
    restartServices: () => new Promise<{ ok: boolean }>(resolve => ((starts += 1), (finishStart = () => resolve({ ok: true })))),
    sandbox: { id: "the-base" },
  };
  const lockOf = () => (existsSync(join(state, "lock.json")) ? (JSON.parse(readFileSync(join(state, "lock.json"), "utf8")) as { lock: string; down: boolean; sinceSeal: string[] }) : undefined);
  const first = new WorkspaceCore(options).start();
  await first.barrier();
  assert.equal(lockOf(), undefined, "an open workspace keeps no lock file");
  assert.equal((await first.seal()).ok, true);
  // A file written while sealed (a sync from the client does this): noted, on disk too.
  writeFileSync(join(root, "src", "while-sealed.ts"), "export const late = 1;\n");
  await first.workspace.flush();
  assert.deepEqual([lockOf()?.lock, lockOf()?.down, lockOf()?.sinceSeal], ["sealed", true, ["src/while-sealed.ts"]]);

  // (1) Replaced: the successor starts from the same disk while the old one is still there, then the old one goes.
  const second = new WorkspaceCore(options).start();
  first.close();
  second.sealedWaitMs = 30;
  assert.deepEqual([second.lock, (second.state() as { down?: boolean }).down, starts], ["sealed", true, 0]);
  const refused = await second.handle("/edit", { operations: [{ op: "write", path: "src/nope.ts", content: "x" }] });
  assert.deepEqual([refused.status, existsSync(join(root, "src", "nope.ts"))], [423, false]);
  assert.deepEqual((await second.seal()).ok, true, "sealing a sealed workspace is still 'sealed'");

  // (2) Crashed (nothing closed, nothing said): the next daemon is sealed too, and unseal says what changed while sealed.
  const third = new WorkspaceCore(options).start();
  second.close();
  assert.equal(third.lock, "sealed");
  // The returning user's start (only the session and its daemon) on a base left sealed: it SERVES, sealed, and says
  // so; it starts no workload; and being sealed is not work for ever: after one linger with nobody asking, it is idle.
  const said = await third.handle("/state", {});
  assert.deepEqual([said.status, (said.reply as { lock: string; down?: boolean }).lock, (said.reply as { down?: boolean }).down, starts], [200, "sealed", true, 0]);
  assert.equal((await third.handle("/read", { files: [{ path: "src/f0.ts" }] })).status, 200);
  // (Coming up sealed counts like entering the seal: one linger from then; a file written while sealed is no work.)
  const seen = third.workInHand(Date.now());
  const later = third.workInHand(Date.now() + 11 * 60_000);
  assert.deepEqual([seen.work, seen.idleMs < seen.lingerMs, later.work, later.idleMs >= later.lingerMs], [[], true, [], true]);
  const lifted = await third.unseal();
  assert.deepEqual([lifted.ok, lifted.changedWhileSealed, third.lock], [true, ["src/while-sealed.ts"], "open"]);
  for (let tries = 0; tries < 100 && starts === 0; tries += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([starts, lockOf()?.lock, lockOf()?.down], [1, "open", true], "open, and the services not back yet: on disk");

  // (3) Replaced before the services were back: the successor knows they are down and starts them; the barrier waits.
  const fourth = new WorkspaceCore(options).start();
  third.close();
  for (let tries = 0; tries < 100 && starts === 1; tries += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([fourth.lock, starts, (fourth.state() as { down?: boolean }).down], ["open", 2, true]);
  finishStart?.();
  await fourth.barrier();
  assert.deepEqual([(fourth.state() as { down?: boolean }).down, lockOf()], [undefined, undefined], "back up: nothing left for a successor to know");

  // (4) A seal in progress when its daemon goes (its containers half stopped): not sealed, open, services started again, said.
  let hang = true;
  const sealing = new WorkspaceCore({ ...options, stopServices: () => new Promise<{ ok: boolean }>(resolve => { const timer = setInterval(() => { if (!hang) { clearInterval(timer); resolve({ ok: true }); } }, 5); }) }).start();
  fourth.close();
  await sealing.barrier();
  const pending = sealing.seal();
  for (let tries = 0; tries < 200 && lockOf()?.lock !== "sealing"; tries += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(lockOf()?.lock, "sealing");
  const after = new WorkspaceCore(options).start();
  for (let tries = 0; tries < 100 && starts === 2; tries += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([after.lock, starts], ["open", 3]);
  assert.match(String((after.state() as { interrupted?: string }).interrupted), /a seal was in progress when the daemon before this one went: it was not completed/);
  hang = false;
  await pending;
  sealing.close();
  finishStart?.();
  await after.barrier();

  // (5) Closing (the sandbox is being destroyed) stays closing.
  after.closing();
  const last = new WorkspaceCore(options).start();
  after.close();
  assert.equal(last.lock, "closing");
  last.close();

  // (6) A copy of a sealed disk is another sandbox: the lock file does not seal it (the manifest makes it `preparing`).
  const base = await sealable();
  const sealed = base.make();
  await sealed.barrier();
  assert.equal((await sealed.seal()).ok, true);
  sealed.close();
  assert.equal(JSON.parse(readFileSync(join(base.state, "lock.json"), "utf8")).lock, "sealed");
  const copy = base.make({ sandbox: { id: "ffffffff-0000-0000-0000-000000000000" } });
  assert.deepEqual([copy.lock, existsSync(join(base.state, "lock.json"))], ["preparing", true]);
  assert.equal(((await copy.handle("/ready", { kind: "fork", start: false })).reply as { lock: string }).lock, "open");
  // Once open the file is the copy's own: not sealed, and "down" until its caller's up has ended (not-ready-until-the-callers-up-ends).
  const own = JSON.parse(readFileSync(join(base.state, "lock.json"), "utf8")) as { sandbox: string; lock: string; down?: boolean };
  assert.deepEqual([own.sandbox, own.lock, own.down], ["ffffffff-0000-0000-0000-000000000000", "open", true], "the copy, once open, has no lock file of the base's");
  copy.close();
});

test("a pid counts as running only if it exists and is not a zombie: a zombie session is not a running session, a zombie host server is not a registered host", async () => {
  const { pidRuns, aliveRunning, ALIVE_FILE } = await import("../src/alive.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  // A real zombie: a child that exits while its parent (a sleep that never waits for it) lives on.
  const parent = spawn("sh", ["-c", "sleep 0.1 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
  const zombie = Number(await new Promise<string>(resolve => parent.stdout.once("data", chunk => resolve(String(chunk)))));
  try {
    await new Promise(resolve => setTimeout(resolve, 600));
    // It is there for kill(pid, 0), which is why that alone is not enough.
    assert.doesNotThrow(() => process.kill(zombie, 0));
    assert.deepEqual([pidRuns(zombie), pidRuns(parent.pid!), pidRuns(process.pid), pidRuns(0), pidRuns(2 ** 22 + 12345)], [false, true, true, false, false]);
    const dir = scratchDir("rlocal-zombie-");
    writeFileSync(join(dir, ALIVE_FILE), `${zombie}\n`);
    assert.equal(aliveRunning(dir), false);
    writeFileSync(join(dir, ALIVE_FILE), `${process.pid}\n`);
    assert.equal(aliveRunning(dir), true);
    const { root, state } = scratch();
    const daemon = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }) });
    assert.deepEqual([daemon.setHost(zombie, ["claude"]).host, daemon.host(), daemon.setHost(parent.pid!, ["claude"]).host?.pid], [undefined, undefined, parent.pid]);
  } finally {
    parent.kill("SIGKILL");
  }
});

test("the freezing seal (the daemon's default since seal-freeze-3): frozen in place of stopped; edits are refused as under any seal; replaced or crashed while frozen it comes back frozen and its unseal thaws; a container that died while frozen has the services started again; a freeze that does not take is undone and the workspace reopens; without the switch a seal stops as before", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  const did: string[] = [];
  let kind: "stop" | "freeze" = "freeze";
  let freezes = true;
  let missing: string[] = [];
  let notDurable: string[] = [];
  const options = {
    root,
    stateDir: state,
    quietMs: 20,
    sandbox: { id: "the-base" },
    build: async () => ({ ok: true }),
    sealKind: () => kind,
    stopServices: async () => (did.push("stop"), { ok: true }),
    freezeServices: async () => (did.push("freeze"), notDurable.length ? { ok: false, durable: ["db: postgres: CHECKPOINT"], notDurable } : freezes ? { ok: true, frozen: ["api-1", "db-1"], durable: ["db: postgres: CHECKPOINT", "cache: redis: SAVE"] } : { ok: false, container: "api-1", detail: "cannot pause" }),
    thawServices: async () => (did.push("thaw"), { ok: true, missing }),
    restartServices: async () => (did.push("restart"), { ok: true }),
  };
  const lockOf = () => (existsSync(join(state, "lock.json")) ? (JSON.parse(readFileSync(join(state, "lock.json"), "utf8")) as { lock: string; down: boolean; kind?: string; frozen?: boolean }) : undefined);
  const first = new WorkspaceCore(options).start();
  await first.barrier();
  const sealed = await first.seal();
  assert.deepEqual([sealed.ok, sealed.frozen, did], [true, { durable: ["db: postgres: CHECKPOINT", "cache: redis: SAVE"] }, ["freeze"]]);
  assert.match(sealed.steps!.map(row => row.step).join("|"), /freeze the workload containers \(the stores made durable first: db: postgres: CHECKPOINT; cache: redis: SAVE\)/);
  // The lock file says which kind; nothing is "down" (nothing was stopped).
  assert.deepEqual([lockOf()?.lock, lockOf()?.kind, lockOf()?.frozen, lockOf()?.down], ["sealed", "freeze", true, false]);
  // (3) Edits and runs are refused as under any seal.
  first.sealedWaitMs = 30;
  assert.equal((await first.handle("/edit", { operations: [{ op: "write", path: "src/no.ts", content: "x" }] })).status, 423);
  assert.equal((await first.handle("/run", { command: "true" })).status, 423);
  // (4) Replaced, then crashed, while frozen: each successor is sealed and knows it is frozen; nothing is thawed or started by coming up.
  const second = new WorkspaceCore(options).start();
  first.close();
  const third = new WorkspaceCore(options).start();
  second.close();
  assert.deepEqual([third.lock, Boolean((third.state() as { frozen?: unknown }).frozen), (third.state() as { down?: boolean }).down, did], ["sealed", true, undefined, ["freeze"]]);
  // And what the freeze made durable (found live: a successor's list was empty, it was not in the lock file).
  assert.deepEqual((third.state() as { frozen?: { durable: string[] } }).frozen, { durable: ["db: postgres: CHECKPOINT", "cache: redis: SAVE"] });
  // Its unseal thaws, and starts nothing: the containers were never stopped.
  const lifted = await third.unseal({ wait: true });
  assert.deepEqual([lifted.ok, third.lock, did, lockOf()], [true, "open", ["freeze", "thaw"], undefined]);
  assert.match(lifted.steps!.map(row => row.step).join("|"), /^unfreeze the workload containers\|open/);
  // (5) A container that died or was killed while frozen: said, and the services are started again behind the answer.
  assert.equal((await third.seal()).ok, true);
  missing = ["cache-1"];
  const again = await third.unseal({ wait: true });
  assert.match(again.steps![0]!.step, /unfreeze the workload containers \(not running afterwards: cache-1: the services are started again\)/);
  assert.deepEqual(did.slice(-3), ["freeze", "thaw", "restart"]);
  missing = [];
  // A freeze that does not take: thawed again, the workspace is open, the answer names the container.
  freezes = false;
  const refused = await third.seal();
  assert.deepEqual([refused.ok, refused.container, third.lock, did.slice(-2), lockOf()], [false, "api-1", "open", ["freeze", "thaw"], undefined]);
  assert.match(refused.reason ?? "", /api-1 would not freeze \(cannot pause\)/);
  // A store that cannot be made durable (its command failed, or no command is known for it): nothing stays frozen;
  // the workload is thawed and stopped cleanly, the reply and /state say so, and the unseal starts it again.
  freezes = true;
  notDurable = ["cache could not be made durable (NOAUTH Authentication required.)"];
  const fell = await third.seal();
  assert.deepEqual([fell.ok, fell.frozen, did.slice(-3), lockOf()?.down, lockOf()?.frozen], [true, undefined, ["freeze", "thaw", "stop"], true, undefined]);
  assert.match(fell.fellBack ?? "", /^not frozen: cache could not be made durable \(NOAUTH Authentication required\.\)\. The workload was stopped and removed instead/);
  assert.match(String((third.state() as { sealFellBack?: string }).sealFellBack), /^not frozen: cache could not be made durable/);
  notDurable = [];
  assert.equal((await third.unseal({ wait: true })).ok, true);
  assert.equal(did.at(-1), "restart");
  // Without the switch: stopped and removed, as the design says.
  kind = "stop";
  const stopped = await third.seal();
  assert.deepEqual([stopped.ok, stopped.frozen, did.at(-1), lockOf()?.down, lockOf()?.frozen], [true, undefined, "stop", true, undefined]);
  third.close();
});

test("the freezing seal's unseal holds the barrier until Docker's health is back (a probe fails while its container is frozen): edits are open at once, a check waits; health that does not come back has the services started again", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  const did: string[] = [];
  let release: (outcome: { ok: boolean; lines?: string[] }) => void = () => {};
  const core = new WorkspaceCore({
    root,
    stateDir: state,
    quietMs: 20,
    sandbox: { id: "the-base" },
    build: async () => ({ ok: true }),
    sealKind: () => "freeze" as const,
    stopServices: async () => (did.push("stop"), { ok: true }),
    freezeServices: async () => (did.push("freeze"), { ok: true, frozen: ["api-1"], durable: [] }),
    thawServices: async () => (did.push("thaw"), { ok: true, missing: [] }),
    healthBack: () => (did.push("health"), new Promise<{ ok: boolean; lines?: string[] }>(resolve => (release = resolve))),
    restartServices: async () => (did.push("restart"), { ok: true }),
  }).start();
  try {
    await core.barrier();
    assert.equal((await core.seal()).ok, true);
    const lifted = await core.unseal();
    assert.deepEqual([lifted.ok, core.lock, did], [true, "open", ["freeze", "thaw", "health"]]);
    // Open for edits at once; the barrier is held while the health is awaited.
    assert.equal((await core.handle("/edit", { operations: [{ op: "write", path: "notes.txt", content: "x" }] })).status, 200);
    let passed = false;
    const waiting = core.barrier().then(() => (passed = true));
    await sleep(60);
    assert.deepEqual([passed, (core.state() as { down?: boolean }).down], [false, true]);
    release({ ok: true });
    await waiting;
    assert.deepEqual([(core.state() as { down?: boolean }).down, did.includes("restart")], [undefined, false]);
    // Health that does not come back: the services are started again, and the wait's answer says how that ended.
    assert.equal((await core.seal()).ok, true);
    const second = core.unseal({ wait: true });
    for (let tries = 0; tries < 100 && did.at(-1) !== "health"; tries += 1) await sleep(10);
    release({ ok: false, lines: ["not healthy 60 s after the thaw: db-1 (unhealthy)"] });
    const ended = await second;
    assert.deepEqual([ended.started?.ok, did.slice(-4)], [true, ["freeze", "thaw", "health", "restart"]]);
    assert.match(ended.steps!.map(row => row.step).join("|"), /wait for the thawed containers' health/);
  } finally {
    core.close();
  }
});

test("ready after a thaw is the daemon's own probe (decision ready-after-thaw-is-own-probe; measured live: Docker calls a paused container unhealthy, failing streak 0, until its own next probe): /state says Docker's word is behind while it is, and a container probed since the thaw is not a change for the check's record", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { healthBehind, workloadChangedSince } = await import("../src/docker.ts");
  const never = "0001-01-01T00:00:00Z";
  const at = Date.parse("2026-12-06T12:00:00Z");
  const dockerSays = (lines: string[]) => async (args: string[]) => (args[0] === "ps" ? { status: 0, stdout: "a\nb\n", stderr: "" } : { status: 0, stdout: lines.join("\n"), stderr: "" });
  const row = (health: string, streak: string) => [`/launchpad-api-1|running|2026-12-06T11:00:00Z|${never}|${health}|0|${streak}`, `/launchpad-db-1|running|2026-12-06T11:00:00Z|${never}|healthy|0|0`];
  // Unhealthy by Docker's word, no probe failed, and its own probe passed since the thaw: healthy here.
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays(row("unhealthy", "0")), undefined, ["launchpad-api-1"]), undefined);
  // Not probed since the thaw; a failing streak; another word than unhealthy: each is a change, as before.
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays(row("unhealthy", "0"))), "launchpad-api-1 is unhealthy now");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays(row("unhealthy", "0")), undefined, ["launchpad-db-1"]), "launchpad-api-1 is unhealthy now");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays(row("unhealthy", "2")), undefined, ["launchpad-api-1"]), "launchpad-api-1 is unhealthy now");
  assert.equal(await workloadChangedSince("launchpad", at, dockerSays(row("starting", "0")), undefined, ["launchpad-api-1"]), "launchpad-api-1 is starting now");
  // The streak is asked of Docker with the rest.
  let asked: string[] = [];
  await workloadChangedSince("launchpad", at, async args => (args[0] === "inspect" ? ((asked = args), { status: 0, stdout: row("healthy", "0").join("\n"), stderr: "" }) : { status: 0, stdout: "a\n", stderr: "" }));
  assert.ok(asked[2]!.endsWith("|{{if .State.Health}}{{.State.Health.FailingStreak}}{{end}}"));

  // Which of the names Docker does not call healthy now; Docker not answering leaves them all behind.
  const words = async (args: string[]) => ({ status: 0, stdout: "/a-1|running|unhealthy\n/b-1|running|healthy\n/c-1|running|\n/d-1|exited|unhealthy\n/e-1|running|starting\n", stderr: String(args.length) });
  assert.deepEqual(await healthBehind(["a-1", "b-1", "c-1", "d-1", "e-1"], words), ["a-1", "e-1"]);
  assert.deepEqual(await healthBehind(["a-1"], async () => ({ status: 1, stdout: "", stderr: "no" })), ["a-1"]);
  assert.deepEqual(await healthBehind([], async () => { throw new Error("not asked"); }), []);

  // In the daemon: the thaw's own probes passed for api-1 and db-1; Docker's word follows later.
  const { root, state } = scratch();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  let behind = ["launchpad-db-1", "launchpad-api-1"];
  const probedSeen: Array<string[] | undefined> = [];
  const core = new WorkspaceCore({
    root,
    stateDir: state,
    quietMs: 20,
    sandbox: { id: "the-base" },
    build: async () => ({ ok: true }),
    sealKind: () => "freeze" as const,
    stopServices: async () => ({ ok: true }),
    freezeServices: async () => ({ ok: true, frozen: ["launchpad-api-1", "launchpad-db-1"], durable: [] }),
    thawServices: async () => ({ ok: true, missing: [] }),
    healthBack: async () => ({ ok: true, checked: ["launchpad-api-1", "launchpad-db-1"] }),
    restartServices: async () => ({ ok: true }),
    healthBehind: async names => behind.filter(name => names.includes(name)),
    workload: async () => ["id-api", "id-db"],
    workloadChanged: async (_since, _recorded, probed) => (probedSeen.push(probed), undefined),
    check: async () => ({ passed: 1, failed: 0, results: [] }),
  }).start();
  type Health = { ownProbePassedAt: string; dockerPending: string[]; says: string };
  const health = async () => ((await core.handle("/state", {})).reply as { health?: Health }).health;
  try {
    await core.barrier();
    assert.equal(await health(), undefined, "nothing is said when nothing was thawed");
    assert.equal((await core.seal()).ok, true);
    assert.equal((await core.unseal({ wait: true })).ok, true);
    const said = await health();
    assert.deepEqual(said?.dockerPending, ["launchpad-api-1", "launchpad-db-1"]);
    assert.match(String(said?.says), /^own probe passed at \d\d:\d\d:\d\d, Docker's word pending$/);
    assert.equal(said?.says.slice(20, 28), said?.ownProbePassedAt.slice(11, 19));
    // A check passes, and is asked again: the change rule is given the containers probed since the thaw.
    type Checked = { check?: { passed: number; fromRecord?: true } };
    assert.deepEqual(((await core.handle("/run", { check: true })).reply as Checked).check, { passed: 1, failed: 0, results: [] });
    assert.equal(((await core.handle("/run", { check: true })).reply as Checked).check?.fromRecord, true);
    assert.deepEqual(probedSeen.at(-1), ["launchpad-api-1", "launchpad-db-1"]);
    // Docker's word follows for one, then for both: /state says less, then nothing, and the exception is over.
    behind = ["launchpad-db-1"];
    await sleep(1050);
    assert.deepEqual((await health())?.dockerPending, ["launchpad-db-1"]);
    behind = [];
    await sleep(1050);
    assert.equal(await health(), undefined);
    behind = ["launchpad-api-1"];
    await sleep(1050);
    assert.equal(await health(), undefined, "unhealthy later is not the thaw's lag");
    await core.handle("/run", { check: true });
    assert.equal(probedSeen.at(-1), undefined);
  } finally {
    core.close();
  }
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.includes("workloadChangedSince(slug, sinceMs, undefined, recorded, probed)") && cli.includes("healthBehind: names => healthBehind(names)"));
});

test("a request id is never carried out twice across a daemon's restart: an edit or an unnamed run begun by a daemon that died before keeping its reply is answered 'interrupted, not known' when the id is sent again, and is not run again; an answered one leaves no mark; a new id is carried out", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  const options = { root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }) };
  let daemon = new WorkspaceCore(options).start();
  try {
    // Answered normally: the reply is kept, the mark is gone, and the same id gets the same reply.
    const done = await daemon.handle("/edit", { operations: [{ op: "write", path: "src/one.txt", content: "one\n" }] }, "edit-1");
    assert.equal((done.reply as { ok: boolean }).ok, true);
    assert.deepEqual(existsSync(join(state, "began")) ? readdirSync(join(state, "began")) : [], []);
    assert.deepEqual(await daemon.handle("/edit", { operations: [{ op: "write", path: "src/one.txt", content: "one\n" }] }, "edit-1"), done);
    // A run that is being carried out when the daemon dies: its mark is on disk, its reply is not.
    void daemon.handle("/run", { command: "echo ran >> src/ran.txt; sleep 30" }, "run-1");
    for (let tries = 0; tries < 200 && !existsSync(join(root, "src", "ran.txt")); tries += 1) await sleep(20);
    assert.deepEqual(readdirSync(join(state, "began")), ["run-1"]);
  } finally {
    daemon.close();
  }
  spawnSync("pkill", ["-f", "echo ran >> src/ran.txt; sleep 30"]);
  daemon = new WorkspaceCore(options).start();
  try {
    const again = await daemon.handle("/run", { command: "echo ran >> src/ran.txt; sleep 30" }, "run-1");
    assert.deepEqual([again.status, (again.reply as { interrupted: boolean }).interrupted], [409, true]);
    assert.match((again.reply as { error: string }).error, /not known, and it has not been carried out again/);
    await sleep(200);
    assert.equal(readFileSync(join(root, "src", "ran.txt"), "utf8"), "ran\n", "run once, by the daemon that died");
    // Asked a third time: the same; under a new id: carried out.
    assert.equal((await daemon.handle("/run", { command: "true" }, "run-1")).status, 409);
    const fresh = await daemon.handle("/run", { command: "echo fresh" }, "run-2");
    assert.match((fresh.reply as { output: string }).output, /fresh/);
    // A read is simply answered again: it changes nothing.
    assert.equal((await daemon.handle("/read", { files: [{ path: "src/one.txt" }] }, "read-1")).status, 200);
    assert.deepEqual(readdirSync(join(state, "began")), ["run-1"]);
  } finally {
    daemon.close();
  }
});

test("the branch every reply carries is read from the repository's HEAD file and equals what git says: on a branch, on a branch with a slash, detached, after a pack, with no commit yet, and outside a repository", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  const core = new WorkspaceCore({ root, stateDir: state, quietMs: 20, build: async () => ({ ok: true }) }).start();
  const says = () => {
    const ran = spawnSync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
    return ran.status === 0 ? ran.stdout.trim() : "";
  };
  try {
    assert.deepEqual([core.where().branch, says()], ["", ""], "no repository");
    git(root, "init", "-q", "-b", "main");
    assert.deepEqual([core.where().branch, says()], ["", ""], "no commit yet");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "one");
    assert.deepEqual([core.where().branch, says()], ["main", "main"]);
    git(root, "switch", "-q", "-c", "work/one-thing");
    assert.deepEqual([core.where().branch, says()], ["work/one-thing", "work/one-thing"]);
    git(root, "pack-refs", "--all");
    assert.deepEqual([core.where().branch, says()], ["work/one-thing", "work/one-thing"], "the branch's ref is packed");
    git(root, "checkout", "-q", "--detach");
    assert.deepEqual([core.where().branch, says()], ["HEAD", "HEAD"]);
  } finally {
    core.close();
  }
});

test("a daemon's record is believed only if something answers on its socket as that daemon: a copied disk's record (another sandbox's) with a LIVE unrelated pid and a stale socket file is replaced at once and its pid is never signalled; so is one from before this boot; an old-format record is settled by asking; a daemon that answers as itself makes the starter leave; the start is bounded", async () => {
  const { daemonAnswers, recordStale, startDecision } = await import("../src/apply-client.ts");
  const { createServer } = await import("node:http");
  const dir = mkdtempSync(join(tmpdir(), "rl-rec-"));
  const socket = join(dir, "d.sock");
  // The copied disk: the base's record, and the socket's FILE with nothing listening behind it.
  writeFileSync(socket, "");
  const self = { pid: 4242, stamp: "code-1", sandbox: "the-copy", mode: "workspace", args: ["--only", "api"], instance: "" };
  // Its pid is alive on this machine and is some other process (here: this test), which even looks like a daemon.
  const carried = { pid: process.pid, socket, stamp: "code-1", startedAt: new Date().toISOString(), args: ["--only", "api"], instance: "", mode: "workspace", sandbox: "the-base" };
  const asked: string[] = [];
  const said: string[] = [];
  const deps = { alive: () => true, isDaemon: () => true, said: (text: string) => void said.push(text), ask: async (record: { socket: string }) => (asked.push(record.socket), daemonAnswers(record as never, 300)) };
  let began = Date.now();
  const copy = await startDecision(carried, self, deps);
  assert.deepEqual([copy.action, copy.signal, asked.length], ["take", undefined, 0], "taken at once: nothing asked, nothing signalled");
  assert.match(copy.why, /names sandbox the-base, and this is the-copy/);
  assert.match(said[0]!, /replacing a record that is not this machine's/);
  assert.ok(Date.now() - began < 500);
  // Before this boot (the same machine restarted): stale by the boot time, whatever the pid is now.
  assert.match(recordStale({ ...carried, sandbox: "", startedAt: "2026-01-01T00:00:00Z" }, { sandbox: "", bootMs: Date.parse("2026-06-01T00:00:00Z") }) ?? "", /before this machine booted/);
  assert.equal(recordStale({ ...carried, sandbox: "", startedAt: "2026-06-02T00:00:00Z" }, { sandbox: "", bootMs: Date.parse("2026-06-01T00:00:00Z") }), undefined);
  // A record from before records named their sandbox: nothing answers on the stale file, so it is taken over, in a
  // bounded time; the live pid is told to go only if its process is a daemon's, never otherwise.
  const { sandbox: _none, ...old } = carried;
  began = Date.now();
  const unknown = await startDecision(old, self, { ...deps, isDaemon: () => false });
  assert.deepEqual([unknown.action, unknown.signal, unknown.why], ["take", undefined, "nothing answers on the recorded socket"]);
  assert.ok(Date.now() - began < 2500, "asked once, not for ever");
  began = Date.now();
  const hung = await startDecision(old, self, { ...deps, askForMs: 600 });
  assert.deepEqual([hung.action, hung.signal], ["take", process.pid], "a daemon's process that never answers is replaced, and told to go");
  assert.ok(Date.now() - began >= 600 && Date.now() - began < 4000, "asked for the bound, and no longer");
  // A daemon that listens there and answers.
  rmSync(socket, { force: true });
  let identity: Record<string, unknown> = { pid: process.pid, stamp: "code-1", sandbox: "the-copy", startedAt: carried.startedAt };
  const server = createServer((request, response) => {
    request.resume();
    if (request.url !== "/identity") return void response.writeHead(404).end();
    response.writeHead(200).end(JSON.stringify(identity));
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  try {
    const mine = { ...carried, sandbox: "the-copy" };
    assert.equal((await startDecision(mine, self, deps)).action, "leave", "the same daemon, the same code, started the same way");
    // The same daemon from other code, or started with other arguments: replaced, and told to go.
    assert.deepEqual(await startDecision({ ...mine, args: ["--only", "web"] }, self, deps).then(row => [row.action, row.signal]), ["take", process.pid]);
    identity = { ...identity, stamp: "code-0" };
    assert.deepEqual(await startDecision(mine, self, deps).then(row => [row.action, row.signal]), ["take", process.pid]);
    // What answers is another process than the record names (or says it is in another sandbox): not believed; told to go only if the recorded pid is a daemon's.
    identity = { ...identity, stamp: "code-1", pid: 1 };
    assert.deepEqual(await startDecision(mine, self, { ...deps, isDaemon: () => false }).then(row => [row.action, row.signal, row.why]), ["take", undefined, "what answers on the recorded socket is not the recorded daemon"]);
    identity = { ...identity, pid: process.pid, sandbox: "the-base" };
    assert.equal((await startDecision(mine, self, { ...deps, isDaemon: () => false })).action, "take");
    // A daemon from code before this one answers 404 to the question: "other", decided without waiting out the bound.
    began = Date.now();
    assert.equal(await daemonAnswers({ ...mine, socket }, 300).then(() => "answered"), "answered");
    const before = createServer((request, response) => void (request.resume(), response.writeHead(404).end()));
    const socket2 = join(dir, "e.sock");
    await new Promise<void>(resolve => before.listen(socket2, resolve));
    const older = await startDecision({ ...mine, socket: socket2 }, self, deps);
    before.close();
    assert.deepEqual([older.action, older.signal], ["take", process.pid]);
    assert.ok(Date.now() - began < 2000);
    // No record, or the starter's own.
    assert.equal((await startDecision(undefined, self, deps)).action, "take");
    assert.equal((await startDecision({ ...mine, pid: self.pid }, self, deps)).action, "take");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the session's pid file names its sandbox: carried on a copied disk it says nothing here even when a live process has its pid, and the copy settle removes it; this sandbox's own is believed and kept; a file from older code (a pid alone) reads as before", async () => {
  const { ALIVE_FILE, aliveCarried, aliveFileText, aliveRunning, readAlive } = await import("../src/alive.ts");
  const { settleCopy } = await import("../src/hosts.ts");
  const project = mkdtempSync(join(tmpdir(), "rl-alive-"));
  const local = join(project, ".railway", "local");
  const state = join(local, "workspace");
  mkdirSync(state, { recursive: true });
  try {
    // The base's file, on the copy: its pid is alive here (this test's own process).
    writeFileSync(join(local, ALIVE_FILE), aliveFileText(process.pid, "the-base"));
    assert.deepEqual(readAlive(local), { pid: process.pid, sandbox: "the-base" });
    assert.equal(aliveCarried(readAlive(local), "the-copy"), true);
    assert.equal(aliveRunning(local, "the-copy"), false, "another sandbox's session is not this one's, whatever has its pid");
    assert.equal(aliveRunning(local, "the-base"), true);
    // The copy settle removes it, though a process with that pid runs here.
    writeFileSync(join(state, "manifest.json"), JSON.stringify({ sandboxId: "the-base" }));
    const settled = settleCopy(state, "the-copy", { hosts: [] });
    assert.deepEqual([settled.copy, existsSync(join(local, ALIVE_FILE))], [true, false]);
    assert.ok(settled.cleared.includes("the source's session pid file"));
    // This sandbox's own session's file, met by a settle of a copy (the session wrote it before the daemon ran): kept.
    rmSync(join(state, "settled-for"), { force: true });
    writeFileSync(join(local, ALIVE_FILE), aliveFileText(999_999, "the-copy"));
    settleCopy(state, "the-copy", { hosts: [] });
    assert.equal(existsSync(join(local, ALIVE_FILE)), true);
    assert.equal(aliveRunning(local, "the-copy"), false, "its process is gone");
    // Older code: a pid alone. Read as before: running if that process runs.
    writeFileSync(join(local, ALIVE_FILE), `${process.pid}\n`);
    assert.deepEqual([readAlive(local), aliveCarried(readAlive(local), "the-copy"), aliveRunning(local, "the-copy")], [{ pid: process.pid }, false, true]);
    writeFileSync(join(local, ALIVE_FILE), "not a pid\n");
    assert.deepEqual([readAlive(local), aliveRunning(local, "the-copy")], [undefined, false]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("/state carries the machine's facts while a build is in hand, and only then: memory in one line, and the warning said before the build", async () => {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  let held = true;
  const release = (): void => void (held = false);
  const core = new WorkspaceCore({
    root,
    stateDir: state,
    quietMs: 20,
    build: async () => {
      while (held) await sleep(5);
      return { ok: true };
    },
    machine: () => ({ memoryMb: 2259, availableMb: 90, line: "memory 90 MB available of 2,259 MB; no swap", warning: "this sandbox has 2,259 MB and 4 services running; a build here has run the machine out of memory before; a larger size, or stopping services first, avoids it" }),
  }).start();
  try {
    await core.handle("/edit", { operations: [{ op: "write", path: "src/a.ts", content: "a\n" }] });
    for (let tries = 0; tries < 100 && !(core.state() as { builds: { building?: number } }).builds.building; tries += 1) await sleep(10);
    const during = core.state() as { machine?: { line: string; warning?: string; availableMb: number } };
    assert.deepEqual([during.machine?.line, during.machine?.availableMb], ["memory 90 MB available of 2,259 MB; no swap", 90]);
    assert.match(during.machine?.warning ?? "", /^this sandbox has 2,259 MB and 4 services running/);
    release();
    await core.barrier();
    assert.equal((core.state() as { machine?: unknown }).machine, undefined, "no build in hand: not reported");
  } finally {
    release();
    core.close();
  }
});

test("the process table is read from /proc with no child process: parent, age, CPU time, command, zombies and kernel threads as ps says them; a command with spaces and brackets in its name is parsed from the last bracket", async () => {
  const { procTable, descendants } = await import("../src/workspace-server.ts");
  const stat = (pid: number, comm: string, state: string, ppid: number, utime: number, stime: number, start: number) => `${pid} (${comm}) ${state} ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000 100 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`;
  const files: Record<string, string> = {
    "/proc/uptime": "1000.50 900.00\n",
    "/proc/1/stat": stat(1, "init", "S", 0, 50, 50, 0),
    "/proc/1/cmdline": "/sbin/init\0",
    "/proc/200/stat": stat(200, "node", "S", 1, 1234, 266, 90_000),
    "/proc/200/cmdline": "node\0/opt/t3/server.js\0--port\x003773\0",
    "/proc/201/stat": stat(201, "tricky) S 9 (name", "R", 200, 10, 0, 99_000),
    "/proc/201/cmdline": "sh\0-c\0sleep 30\0",
    "/proc/202/stat": stat(202, "sleep", "Z", 200, 0, 0, 99_900),
    "/proc/202/cmdline": "",
    "/proc/2/stat": stat(2, "kthreadd", "S", 0, 0, 0, 0),
    "/proc/2/cmdline": "",
  };
  const read = (path: string): string => {
    if (!(path in files)) throw new Error("ENOENT");
    return files[path]!;
  };
  const table = procTable(read, () => ["1", "2", "200", "201", "202", "self", "meminfo", "303"])!;
  assert.deepEqual(table, [
    { pid: 1, parent: 0, ageSec: 1001, cpuSec: 1, command: "/sbin/init" },
    { pid: 2, parent: 0, ageSec: 1001, cpuSec: 0, command: "[kthreadd]" },
    { pid: 200, parent: 1, ageSec: 101, cpuSec: 15, command: "node /opt/t3/server.js --port 3773" },
    { pid: 201, parent: 200, ageSec: 11, cpuSec: 0, command: "sh -c sleep 30" },
    { pid: 202, parent: 200, ageSec: 2, cpuSec: 0, command: "[sleep] <defunct>", zombie: true },
  ]);
  assert.deepEqual(descendants(table, 200).map(row => row.pid), [201, 202]);
  // No /proc (macOS): undefined, and the caller asks ps.
  assert.equal(procTable(() => { throw new Error("ENOENT"); }, () => []), undefined);
});

test("the counted session and the daemon show different titles in ps, both still found by `up --serve`; a session whose pid file names another session ends at its next look, 15 s at most, without asking the daemon", async () => {
  const { aliveSession, serveRole, serveTitle, lingerMs } = await import("../src/alive.ts");
  const session = serveTitle("session", ["up", "--serve", "--durable"]);
  const daemon = serveTitle("daemon", ["up", "--serve", "--durable"]);
  assert.deepEqual([session, daemon], ["rlocal-session up --serve --durable", "rlocal-daemon up --serve --durable"]);
  assert.deepEqual([serveRole(session), serveRole(`${daemon}\n`), serveRole("node /opt/rlocal/src/cli.ts up --serve --durable")], ["session", "daemon", undefined]);
  for (const title of [session, daemon]) assert.match(title, /\bup\b.*--serve\b/);
  // The file is looked at on every tick, before the daemon is asked; the tick is never longer than 15 s, whatever the linger.
  for (const idleMinutes of [undefined, 30, 240, 1]) {
    const slept: number[] = [];
    let asked = 0;
    let replaced = false;
    const why = await aliveSession({
      fallbackLingerMs: lingerMs(idleMinutes),
      startDaemon: () => {},
      ask: async () => {
        asked += 1;
        // Another session writes its pid while this one is between two looks.
        replaced = true;
        return { work: ["a terminal is open"], idleMs: 0, lingerMs: 600_000 };
      },
      stopped: () => replaced,
      now: () => 0,
      sleep: async ms => void slept.push(ms),
    });
    assert.equal(why, "another session took its place");
    assert.equal(asked, 1, "it was asked once, on the look before the other session came; not on the look that found it");
    assert.equal(slept.length, 2);
    assert.ok(slept.every(ms => ms <= 15_000 && ms >= 1000), `ticks of ${slept.join(", ")} ms`);
  }
});

test("after a thaw the health hold runs each container's own check at once and does not wait for Docker's next tick; a container that is gone, or a check that never passes, is said", async () => {
  const { healthBack } = await import("../src/docker.ts");
  const row = (service: string, health: string, state = "running") => ({ name: `p-${service}-1`, service, state, health, exitCode: 0 }) as never;
  // Docker says unhealthy for the api for as long as it is asked (its tick is 10 s away); the api's own check passes at once.
  const checked: string[] = [];
  const quick = await healthBack("p", "router", 60_000, 1, {
    rows: async () => [row("router", "unhealthy"), row("api", "unhealthy"), row("db", "healthy"), row("worker", ""), row("migrate", "", "exited")],
    check: async name => (checked.push(name), true),
  });
  assert.equal(quick.ok, true);
  assert.deepEqual([checked, quick.checked], [["p-api-1"], ["p-api-1"]], "only what Docker does not call healthy is checked; the router is not the workload's");
  // A check that passes on its third run; one that passed is not run again.
  const runs: Record<string, number> = {};
  const later = await healthBack("p", "router", 60_000, 1, {
    rows: async () => [row("api", "starting"), row("db", "unhealthy")],
    check: async name => ((runs[name] = (runs[name] ?? 0) + 1), name === "p-db-1" || runs[name]! >= 3),
  });
  assert.deepEqual([later.ok, runs], [true, { "p-api-1": 3, "p-db-1": 1 }]);
  // Never passes: not ok, and named. Gone: not ok at once.
  const never = await healthBack("p", "router", 20, 1, { rows: async () => [row("api", "unhealthy")], check: async () => false });
  assert.equal(never.ok, false);
  assert.match(never.lines![0]!, /p-api-1 \(unhealthy\)/);
  const gone = await healthBack("p", "router", 60_000, 1, { rows: async () => [row("api", "", "exited")].map(r => ({ ...(r as object), exitCode: 1 }) as never), check: async () => true });
  assert.deepEqual([gone.ok, gone.lines], [false, ["p-api-1 is exited after the thaw"]]);
});

test("a turn in flight when a save is taken is recorded with the save (a seal, /saved); on a copy the settle says once that it ended on the source and it is never reported as an orphan; a turn the save did not record still is", async () => {
  const { T3, MARK_FILE, TURNS_AT_SAVE, TURNS_ENDED, recordTurnsAtSave, settleCopy, turnsEndedOnSource, turnsWithoutServer } = await import("../src/hosts.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { home, userdata } = carriedT3();
  const database = new DatabaseSync(join(userdata, "statev2.sqlite"));
  database.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, requested_at TEXT, completed_at TEXT)");
  const insert = database.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)");
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  insert.run("r1", "thread-saving", since, null);
  insert.run("r0", "thread-done", since, since);
  const t3: typeof T3 = { ...T3, bases: () => [join(home, ".t3")], server: () => undefined };
  const noServer = [{ pid: 1, command: "/sbin/rlwy-init" }];
  // The source: the agent asks for a save from inside, its own turn in flight. A seal records it; so does /saved.
  const source = await sealable();
  const daemon = source.make({ sandbox: { id: "the-source" }, carried: { home, hosts: [t3] } });
  try {
    assert.equal((await daemon.seal()).ok, true);
    const atSeal = JSON.parse(readFileSync(join(source.state, TURNS_AT_SAVE), "utf8")) as { sandbox: string; turns: Array<{ host: string; id: string; since?: number }> };
    assert.deepEqual([atSeal.sandbox, atSeal.turns], ["the-source", [{ host: "t3", id: "thread-saving", since: Date.parse(since) }]]);
    await daemon.unseal();
    rmSync(join(source.state, TURNS_AT_SAVE));
    assert.equal(daemon.saved().ok, true);
    assert.equal((JSON.parse(readFileSync(join(source.state, TURNS_AT_SAVE), "utf8")) as { turns: unknown[] }).turns.length, 1);
    // On the source itself the turn is its own: with no server it is an orphan there, as before.
    assert.equal((daemon.state() as { orphanedTurns?: string[] }).orphanedTurns?.length, 1);
  } finally {
    daemon.close();
  }
  // The copy (the same disk, another sandbox): the settle says it once, and the record is kept under its own name.
  const settled = settleCopy(source.state, "the-copy", { home, hosts: [t3] });
  assert.equal(settled.copy, true);
  const line = settled.cleared.filter(said => /in flight when the save was taken/.test(said));
  assert.deepEqual(line, [`a turn in flight when the save was taken (t3 thread thread-saving, since ${since}): it ended on the source, not here`]);
  assert.deepEqual([existsSync(join(source.state, TURNS_AT_SAVE)), turnsEndedOnSource(source.state)], [false, [{ host: "t3", id: "thread-saving", since: Date.parse(since) }]]);
  assert.equal(readFileSync(join(source.state, MARK_FILE), "utf8").trim(), "the-copy");
  // Not an orphan here; reported without the record (what the copy said before this).
  assert.deepEqual(turnsWithoutServer(noServer, { home, hosts: [t3], ended: turnsEndedOnSource(source.state) }), []);
  assert.equal(turnsWithoutServer(noServer, { home, hosts: [t3] }).length, 1);
  // A turn the save did not record (begun on the copy, its server gone since) is an orphan, and so is a later turn
  // of the recorded thread: the record is of a turn, by thread and by when it was asked.
  insert.run("r2", "thread-here", new Date(Date.now() - 60_000).toISOString(), null);
  const orphans = turnsWithoutServer(noServer, { home, hosts: [t3], ended: turnsEndedOnSource(source.state) });
  assert.equal(orphans.length, 1);
  assert.match(orphans[0]!, /^t3's state shows a turn in flight \(thread thread-here, /);
  database.prepare("UPDATE orchestration_v2_projection_runs SET completed_at = ? WHERE run_id = 'r2'").run(since);
  insert.run("r3", "thread-saving", new Date(Date.now() - 30_000).toISOString(), null);
  assert.match(turnsWithoutServer(noServer, { home, hosts: [t3], ended: turnsEndedOnSource(source.state) })[0]!, /^t3's state shows 2 turns in flight|thread thread-saving/);
  database.prepare("DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'r3'").run();
  // The copy's daemon: /state has no orphan, and the settle's line is in what it carried.
  const copy = new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: source.state, quietMs: 20, build: async () => ({ ok: true }), sandbox: { id: "the-copy" }, carried: { home, hosts: [t3] } });
  try {
    const state = copy.state() as { orphanedTurns?: string[]; carried?: { cleared: string[] } };
    assert.equal(state.orphanedTurns, undefined);
    assert.ok(state.carried?.cleared.some(said => /ended on the source, not here$/.test(said)));
  } finally {
    copy.close();
  }
  // A save with no turn in flight leaves an empty record, and a copy of it clears an older one's list.
  database.prepare("UPDATE orchestration_v2_projection_runs SET completed_at = ?").run(since);
  assert.deepEqual(recordTurnsAtSave(source.state, "the-copy", { home, hosts: [t3] }), []);
  const next = settleCopy(source.state, "a-third", { home, hosts: [t3] });
  assert.deepEqual([next.cleared.some(said => /in flight when the save/.test(said)), existsSync(join(source.state, TURNS_ENDED))], [false, false]);
  database.close();
});

test("a host agent's registered stdio tool servers are equipment whenever they were started (found live: the railway tool server, started again in a resumed session, read as 'a command is running'); they are read from the agents' own configuration", async () => {
  const { hostWorkOf } = await import("../src/workspace-server.ts");
  const { toolServers } = await import("../src/hosts.ts");
  const home = scratchDir("rlocal-home-");
  const root = scratchDir("rlocal-root-");
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "railway-dev": { type: "stdio", command: "node", args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "/opt/rlocal/mcp/server.ts"], env: { RAILWAY_MCP_INSIDE: "1" } }, remote: { type: "http", url: "https://example.invalid/mcp" } }, projects: { "/work/app": { mcpServers: { notes: { command: "/usr/local/bin/notes-mcp" } } } } }));
  writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { browser: { command: "npx", args: ["-y", "browser-mcp"] } } }));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), 'model = "x"\n\n[mcp_servers.railway-dev]\ncommand = "node"\nargs = ["/opt/rlocal/mcp/server.ts", "--codex"]\n\n[other]\ncommand = "not-a-server"\n');
  const servers = toolServers(home, [root]);
  assert.deepEqual(servers, [
    ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "/opt/rlocal/mcp/server.ts"],
    ["/usr/local/bin/notes-mcp"],
    ["npx", "-y", "browser-mcp"],
    ["node", "/opt/rlocal/mcp/server.ts", "--codex"],
  ]);
  assert.deepEqual(toolServers(scratchDir("rlocal-home-")), [], "nothing configured, nothing thrown");
  type Row = { pid: number; parent: number; ageSec: number; cpuSec: number; command: string };
  // A provider an hour old; its tool servers started again a minute ago (a resumed session), one through npx with a child.
  const table: Row[] = [
    { pid: 100, parent: 1, ageSec: 4000, cpuSec: 20, command: "node /opt/t3/bin/t3 serve" },
    { pid: 200, parent: 100, ageSec: 3600, cpuSec: 30, command: "claude --output-format stream-json" },
    { pid: 220, parent: 200, ageSec: 60, cpuSec: 2, command: "/usr/bin/node --experimental-strip-types --disable-warning=ExperimentalWarning /opt/rlocal/mcp/server.ts" },
    { pid: 230, parent: 200, ageSec: 60, cpuSec: 1, command: "npx -y browser-mcp" },
    { pid: 231, parent: 230, ageSec: 58, cpuSec: 1, command: "node /root/.npm/_npx/1/node_modules/.bin/browser-mcp" },
  ];
  const host = { pid: 100, providers: ["claude"] };
  // Without the registration they read as commands (what was seen); with it, as equipment: no work by existing.
  assert.match(hostWorkOf(table, host, new Map(), 0).work[0]!, /^3 commands are running under the host's server/);
  const first = hostWorkOf(table, { ...host, servers }, new Map(), 0);
  assert.deepEqual(first.work, []);
  // Equipment still counts while it WORKS (CPU), as any other does.
  const busy = hostWorkOf(table.map(row => (row.pid === 220 ? { ...row, cpuSec: 40 } : row)), { ...host, servers }, first.seen, 30_000);
  assert.match(busy.work[0]!, /^a process under the host's server is working/);
  // A command the agent runs is a command still, also one that merely mentions the server's file or has other arguments.
  const withCommands: Row[] = [...table, { pid: 300, parent: 200, ageSec: 5, cpuSec: 0, command: "/bin/bash -c npm test" }, { pid: 301, parent: 300, ageSec: 5, cpuSec: 0, command: "node --test /opt/rlocal/mcp/server.ts" }];
  assert.deepEqual(hostWorkOf(withCommands, { ...host, servers }, new Map(), 0).work, ["2 commands are running under the host's server (/bin/bash -c npm test; node --test /opt/rlocal/mcp/server.ts)"]);
});

test("a turn a host's state shows in flight while its server does not run here is said in /state (nothing carries it out), and not when the server runs, the turn completed or it is older than the host's bound; a home under 4 GB says so while a host is registered", async () => {
  const { T3, turnsWithoutServer } = await import("../src/hosts.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const { home, userdata } = carriedT3();
  const database = new DatabaseSync(join(userdata, "statev2.sqlite"));
  database.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, requested_at TEXT, completed_at TEXT)");
  const insert = database.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)");
  const now = Date.parse("2026-12-06T06:20:00.000Z");
  const t3: typeof T3 = { ...T3, bases: () => [join(home, ".t3")] };
  const server = [{ pid: 700, command: `/x/t3 serve --host 127.0.0.1 --port 1 --base-dir ${join(home, ".t3")}` }];
  const restarted = [{ pid: 1, command: "/sbin/rlwy-init" }, { pid: 116, command: "dockerd" }];
  insert.run("r1", "thread-1", "2026-12-06T05:10:00.000Z", "2026-12-06T05:12:00.000Z");
  assert.deepEqual(turnsWithoutServer(restarted, { home, hosts: [t3], now }), [], "every turn completed");
  insert.run("r2", "thread-2", "2026-12-06T06:10:00.000Z", null);
  const said = turnsWithoutServer(restarted, { home, hosts: [t3], now });
  assert.equal(said.length, 1);
  assert.match(said[0]!, /^t3's state shows a turn in flight \(thread thread-2, since 2026-12-06T06:10:00\.000Z\) and its server is not running on this machine: nothing is carrying it out\./);
  assert.deepEqual(turnsWithoutServer(server, { home, hosts: [t3], now }), [], "the server runs: the turn is work in hand, said by turnsInFlight");
  assert.deepEqual(turnsWithoutServer(restarted, { home, hosts: [t3], now: Date.parse("2026-12-06T06:10:00.000Z") + T3.turnMaxMs }), [], "older than the bound");
  // (This machine's own process table is what the daemon reads, and it may hold a T3 server of someone's: the test's host has none.)
  // The daemon, coming up after such a restart: /state carries it; with no sandbox (a person's own machine) nothing is looked at.
  insert.run("r3", "thread-3", new Date(Date.now() - 10 * 60_000).toISOString(), null);
  const root = scratchDir("rlocal-root-");
  const core = new WorkspaceCore({ root, stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }), sandbox: { id: "home" }, carried: { home, hosts: [{ ...t3, server: () => undefined }] }, homeFit: () => "this sandbox has 2,259 MB and an agent lives in it" }).start();
  try {
    const state = core.state() as { orphanedTurns?: string[]; homeFit?: string };
    assert.equal(state.orphanedTurns?.length, 1);
    assert.match(state.orphanedTurns![0]!, /in flight \(thread thread-/);
    assert.equal(state.homeFit, undefined, "no host is registered: nothing is said of the size");
    core.setHost(process.pid);
    assert.equal((core.state() as { homeFit?: string }).homeFit, "this sandbox has 2,259 MB and an agent lives in it");
  } finally {
    core.close();
  }
  const local = new WorkspaceCore({ root, stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }), carried: { home, hosts: [t3] } }).start();
  try {
    assert.equal("orphanedTurns" in (local.state() as object), false);
  } finally {
    local.close();
  }
  const { homeFitWarning, buildFitWarning } = await import("../src/build.ts");
  assert.equal(homeFitWarning(4096), undefined);
  // By what the sizes report: a medium sandbox reads 4,051 MB and is not too small; a small reads 2,259 and is,
  // and it is told the size it needs by name, never the one it has.
  assert.equal(homeFitWarning(4051, "sandbox"), undefined);
  assert.equal(homeFitWarning(3500, "sandbox"), undefined);
  // A resumed medium read 3,539 MB (found live): not under the floor, which is 3,000.
  assert.equal(homeFitWarning(3539, "sandbox"), undefined);
  assert.equal(homeFitWarning(3000, "sandbox"), undefined);
  assert.match(homeFitWarning(2999, "sandbox")!, /^this small sandbox has 2,999 MB/);
  // The size's name is told by memory (a small and a medium both have 2 vCPUs): the memory in the sandbox's own record
  // when there is one, so a medium that reports little now is still "medium" and is told what it has in megabytes; one
  // with no record is named from what it reports. A record of 1 vCPU is a small made when small was that.
  const { sizeRecord, sandboxSizeOf } = await import("../src/build.ts");
  assert.match(homeFitWarning(2800, "sandbox", { cpu: 2, memoryMb: 4051 })!, /^this medium sandbox has 2,800 MB and an agent lives in it; /);
  assert.deepEqual([sandboxSizeOf(2259, { cpu: 1 }), sandboxSizeOf(3539, { cpu: 2 }), sandboxSizeOf(3539), sandboxSizeOf(2259), sandboxSizeOf(8000, { cpu: 4 }), sandboxSizeOf(8000)], ["small", "medium", "medium", "small", "large", "large"]);
  // Today's small: 2 vCPU, as the guest reported it on raildev (nproc 2, MemTotal 2,259 MB). Not a medium, with or without the record; and it still gets the memory warnings.
  assert.deepEqual([sandboxSizeOf(2259, { cpu: 2, memoryMb: 2259 }), sandboxSizeOf(2259, { cpu: 2 }), sandboxSizeOf(2100, { cpu: 2, memoryMb: 2259 }), sandboxSizeOf(3539, { cpu: 2, memoryMb: 4051 }), sandboxSizeOf(4051, { cpu: 1, memoryMb: 990 })], ["small", "small", "small", "medium", "small"]);
  assert.match(homeFitWarning(2259, "sandbox", { cpu: 2, memoryMb: 2259 })!, /^this small sandbox has 2,259 MB and an agent lives in it; /);
  assert.match(buildFitWarning(2259, 3, "sandbox", false, { cpu: 2, memoryMb: 2259 })!, /^this small sandbox has 2,259 MB and 3 services running; /);
  assert.deepEqual(sizeRecord("/work/launchpad", path => (assert.equal(path, "/work/.rlocal/size.json"), '{"kind":"rlocal.size","cpu":1,"memoryMb":2259}')), { cpu: 1, memoryMb: 2259 });
  assert.equal(sizeRecord("/work/launchpad", () => { throw new Error("no file"); }), undefined);
  assert.equal(sizeRecord("/work/launchpad", () => '{"cpu":2}'), undefined, "not the record");
  assert.match(homeFitWarning(2259, "sandbox")!, /^this small sandbox has 2,259 MB and an agent lives in it; .* a home needs a medium sandbox \(2 vCPU \/ 4 GB\) or larger$/);
  assert.match(homeFitWarning(2259, "machine")!, /^this machine has 2,259 MB .* a home needs about 4 GB of memory or more$/);
  assert.equal(buildFitWarning(4051, 3, "sandbox", true), undefined);
  assert.match(buildFitWarning(2259, 3, "sandbox", true)!, /^this small sandbox has 2,259 MB .*a medium sandbox \(2 vCPU \/ 4 GB\) or larger avoids it$/);
  // Before a build in a home: said whatever the number of services running.
  assert.match(buildFitWarning(2259, 0, "sandbox", true)!, /carries an agent's host and 0 services/);
  assert.equal(buildFitWarning(8192, 5, "sandbox", true), undefined);
  assert.equal(buildFitWarning(2259, 1, "sandbox"), undefined);
});

test("a synchronous child process that holds the daemon's loop for 100 ms or more is named in /state (what and from where), with no value, path or variable of its command line; a quick one is not", async () => {
  const { WorkspaceCore, ownFrame, plainCommand, slowSyncCalls, watchSyncCalls } = await import("../src/workspace-server.ts");
  assert.equal(plainCommand("docker", ["compose", "version"]), "docker compose version");
  assert.equal(plainCommand("/usr/sbin/nft", ["list", "table", "inet", "rlocal_guard"]), "nft list table inet");
  assert.equal(plainCommand("docker", ["exec", "launchpad-cache-1", "redis-cli", "-a", "the-password"]), "docker exec", "nothing after the first word that is not plain");
  assert.equal(plainCommand("git", ["-C", "/work/launchpad", "rev-parse"]), "git");
  assert.equal(plainCommand("/bin/sh -c 'PASSWORD=secret run'", undefined), "sh", "execSync's one string: its first word only");
  assert.equal(ownFrame("Error\n    at wrapper (file:///opt/rlocal/src/workspace-server.ts:1950:11)\n    at guardState (file:///opt/rlocal/src/isolation.ts:188:18)\n    at apply (file:///opt/rlocal/src/cli.ts:1295:17)"), "src/isolation.ts:188");
  assert.equal(ownFrame("Error\n    at wrapper (x)\n    at node:internal/x:1:1"), "");
  watchSyncCalls();
  const { spawnSync } = await import("node:child_process");
  const before = slowSyncCalls().length;
  spawnSync("true", []);
  assert.equal(slowSyncCalls().length, before, "a quick call is not kept");
  spawnSync("sleep", ["0.2"]);
  const kept = slowSyncCalls().find(row => row.what === "sleep");
  assert.ok(kept && kept.ms >= 150 && kept.ms < 5000, JSON.stringify(slowSyncCalls()));
  assert.equal(kept.where, "", "called from a test, not from rlocal's source");
  const core = new WorkspaceCore({ root: scratchDir("rlocal-root-"), stateDir: scratchDir("rlocal-state-"), quietMs: 20, build: async () => ({ ok: true }) }).start();
  try {
    const blocks = (core.state() as { loop: { blocks?: Array<{ what: string; ms: number }> } }).loop.blocks;
    assert.ok(blocks?.some(row => row.what === "sleep"), JSON.stringify(blocks));
  } finally {
    core.close();
  }
});

test("z4 (ready-says-data): whoever makes a copy ready says what its data is, or the disk does; never a constant; once-claims are cleared whenever the data is fresh, whoever called", async () => {
  const { dataFromDisk, dataAtReady, storeHolds, savedAs, startRecord, START_DATA_FILE } = await import("../src/workspace-server.ts");
  const me = "cccccccc-0000-0000-0000-000000000000";
  const store = (service: string, mounted: boolean, holds: "data" | "nothing" | "missing" | "unknown") => ({ service, mounted, holds });
  // The rule, by what a start leaves on the disk.
  // A fork, a named save, a capture resumed with its data: every store holds what was copied.
  assert.equal(dataFromDisk({ sandboxId: me, savedAs: "fork", stores: [store("db", true, "data"), store("cache", false, "data")] }).is, "copy");
  // A start from an automatic template: the stores the disk carried were removed, the mounted volume forked anew.
  assert.deepEqual(dataFromDisk({ sandboxId: me, savedAs: "automatic", stores: [store("db", true, "data"), store("cache", false, "missing")] }), { is: "fresh", why: "cache's store is not on the disk: it starts empty" });
  // An automatic template with only a mounted store and no record of the start (decision ready-data-unknown): the
  // volume was forked anew or is the template's own copy (--template-data), and the disk cannot tell: unknown, not fresh.
  const cannotTell = dataFromDisk({ sandboxId: me, savedAs: "automatic", stores: [store("db", true, "data")] });
  assert.equal(cannotTell.is, "unknown");
  assert.match(cannotTell.why, /automatic template's and no record of this sandbox's start says what db's mounted volume holds/);
  assert.equal(dataFromDisk({ record: { sandbox: me, data: "unknown" }, sandboxId: me, stores: [store("db", true, "data")] }).is, "unknown", "the start's record may say unknown itself");
  assert.deepEqual(dataAtReady({ data: "unknown" }, () => ({ is: "fresh", why: "x" })), { is: "unknown", by: "caller", why: "the caller said so" });
  // An automatic template started on its own data (nothing removed, nothing mounted): a copy.
  assert.equal(dataFromDisk({ sandboxId: me, savedAs: "automatic", stores: [store("db", false, "data")] }).is, "copy");
  // A capture resumed without its data: the mounted volume is new.
  assert.deepEqual(dataFromDisk({ sandboxId: me, savedAs: "capture", stores: [store("db", true, "nothing"), store("cache", false, "data")] }), { is: "fresh", why: "db's mounted volume holds nothing" });
  // A cache that never wrote is as empty on the source: it decides nothing. Nor does a store that cannot be looked at.
  assert.equal(dataFromDisk({ sandboxId: me, savedAs: "fork", stores: [store("db", true, "data"), store("cache", false, "nothing"), store("other", false, "unknown")] }).is, "copy");
  assert.deepEqual(dataFromDisk({ sandboxId: me, stores: [] }), { is: "same", why: "the project has no data store" });
  // The start's own record wins, when it is of this sandbox; another sandbox's (carried by the disk) says nothing.
  assert.equal(dataFromDisk({ record: { sandbox: me, data: "copy" }, sandboxId: me, savedAs: "automatic", stores: [store("db", true, "data")] }).is, "copy");
  assert.equal(dataFromDisk({ record: { sandbox: "aaaaaaaa", data: "copy" }, sandboxId: me, savedAs: "automatic", stores: [store("db", true, "data")] }).is, "unknown");
  assert.equal(dataFromDisk({ record: { sandbox: me, data: "whatever" }, sandboxId: me, stores: [store("db", false, "missing")] }).is, "fresh");
  // The caller's word first; the disk when it gave none.
  const disk = () => ({ is: "fresh" as const, why: "db's store is not on the disk: it starts empty" });
  assert.deepEqual([dataAtReady({ data: "copy" }, disk).is, dataAtReady({ freshData: false }, disk).is, dataAtReady({ freshData: true }, () => undefined).is], ["copy", "copy", "fresh"]);
  assert.deepEqual(dataAtReady({}, disk), { is: "fresh", by: "disk", why: "db's store is not on the disk: it starts empty" });
  assert.equal(dataAtReady({}, () => { throw new Error("unreadable"); }).by, "disk");
  // What the daemon reads: a store's directory, and the kind of save by the save's own manifest.
  const place = scratchDir("rlocal-stores-");
  mkdirSync(join(place, "volumes", "app_db", "_data", "pgdata"), { recursive: true });
  mkdirSync(join(place, "volumes", "app_cache", "_data", "lost+found"), { recursive: true });
  assert.deepEqual(
    [storeHolds(join(place, "volumes", "app_db", "_data"), true), storeHolds(join(place, "volumes", "app_cache", "_data"), true), storeHolds(join(place, "volumes", "app_gone", "_data"), true), storeHolds(join(place, "nowhere", "app_gone", "_data"), true), storeHolds(join(place, "mount"))],
    ["data", "nothing", "missing", "unknown", "missing"],
  );
  writeFileSync(join(place, "whole"), "save aaaaaaaa automatic\ntree 3 /opt/rlocal\n");
  assert.deepEqual([savedAs(join(place, "whole")), savedAs(join(place, "none"))], [{ savedAs: "automatic" }, {}]);
  // One manifest per take: the take's own file beside the old path is what is read, whatever the old path says
  // (the old path is for a save made before a take had its own file).
  const takes = scratchDir("rlocal-takes-");
  const old = join(takes, "template-whole");
  writeFileSync(old, "save aaaaaaaa automatic\n");
  assert.deepEqual(savedAs(old), { savedAs: "automatic" }, "no take's own file: the old path");
  writeFileSync(`${old}.save.0123456789ab`, "save aaaaaaaa named\n");
  writeFileSync(`${old}.save.0123456789ab.at`, "");
  assert.deepEqual(savedAs(old), { savedAs: "named" });
  // A fork's and a capture's are read the same way; of several, the one written last is this copy's.
  writeFileSync(`${old}.fork.abc123`, "save aaaaaaaa fork\n");
  utimesSync(`${old}.save.0123456789ab`, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.deepEqual(savedAs(old), { savedAs: "fork" });
  writeFileSync(`${old}.capture.aaaaaaaa`, "save aaaaaaaa capture\n");
  utimesSync(`${old}.fork.abc123`, new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
  assert.deepEqual(savedAs(old), { savedAs: "capture" });
  // Not a take's file: a mark, a half-written one, another name.
  const others = scratchDir("rlocal-takes-");
  for (const name of ["template-whole.save.abc.at", "template-whole.save.abc.mark", "template-whole.other.abc", "template-whole.save."]) writeFileSync(join(others, name), "save aaaaaaaa named\n");
  assert.deepEqual(savedAs(join(others, "template-whole")), {});
  // No old path at all (the client's shim dropped): the take's own file is enough.
  const alone = scratchDir("rlocal-takes-");
  writeFileSync(join(alone, "template-whole.save.0123456789ab"), "save aaaaaaaa automatic\n");
  assert.deepEqual(savedAs(join(alone, "template-whole")), { savedAs: "automatic" });
  writeFileSync(join(place, START_DATA_FILE), JSON.stringify({ sandbox: me, data: "fresh" }));
  assert.deepEqual([startRecord(place), startRecord(join(place, "none"))], [{ record: { sandbox: me, data: "fresh" } }, {}]);

  // In the procedure: a copy with once-claims on its disk, made ready by a caller that says nothing of the data
  // (`rlocal up`, the last resort). The disk decides, and the claims go exactly when the data is fresh.
  const claims = async (said: Record<string, unknown>, onDisk: "fresh" | "copy" | "unknown") => {
    const base = await sealable();
    const source = (base.options as { sandbox: { id: string } }).sandbox.id;
    mkdirSync(join(base.state, "runs"), { recursive: true });
    writeFileSync(join(base.state, "runs", "migrate.json"), "{}");
    writeFileSync(join(base.state, "manifest.json"), JSON.stringify({ sandboxId: source, branch: "main" }));
    const copy = base.make({ sandbox: { id: me }, dataOnDisk: () => ({ is: onDisk, why: "the test's disk" }) });
    try {
      const made = (await copy.handle("/ready", { kind: "restore", start: false, id: me, ...said })).reply as { lock: string };
      assert.equal(made.lock, "open");
      const manifest = JSON.parse(readFileSync(join(base.state, "manifest.json"), "utf8")) as { data?: { is: string; by: string } };
      const steps = (made as unknown as { steps: Array<{ step: string }> }).steps.map(row => row.step);
      assert.match(steps.find(step => step.startsWith("7."))!, onDisk === "fresh" && !("freshData" in said) && !("data" in said) ? /the data is fresh: once-claims are cleared \(read from the disk: the test's disk\)/ : /the data is (fresh|a copy of the source's|unknown): once-claims (are cleared|stand) \((said by the caller|read from the disk: the test's disk)\)/);
      // After ready too: /state says what the data was taken to be.
      assert.equal((copy.state() as { data?: { is: string } }).data?.is, manifest.data?.is);
      if (manifest.data?.is === "unknown") assert.match(steps.find(step => step.startsWith("7."))!, /the data is unknown: once-claims stand \((said by the caller|read from the disk: the test's disk)\)/);
      return { kept: existsSync(join(base.state, "runs", "migrate.json")), data: `${manifest.data?.is} by ${manifest.data?.by}` };
    } finally {
      copy.close();
    }
  };
  assert.deepEqual(await claims({}, "fresh"), { kept: false, data: "fresh by disk" });
  assert.deepEqual(await claims({}, "copy"), { kept: true, data: "copy by disk" });
  assert.deepEqual(await claims({ freshData: true }, "copy"), { kept: false, data: "fresh by caller" });
  assert.deepEqual(await claims({ freshData: false }, "fresh"), { kept: true, data: "copy by caller" });
  assert.deepEqual(await claims({ data: "fresh" }, "copy"), { kept: false, data: "fresh by caller" });
  // Unknown, from the disk or from the caller: the claims STAND (a once command must not run twice on data it ran on).
  assert.deepEqual(await claims({}, "unknown"), { kept: true, data: "unknown by disk" });
  assert.deepEqual(await claims({ data: "unknown" }, "fresh"), { kept: true, data: "unknown by caller" });
  // b1: a daemon's first start on a disk whose manifest names no sandbox writes its own id, so a later copy of that
  // disk (a teardown capture of a sandbox never saved or sealed) names its source and comes up preparing.
  {
    const never = await sealable();
    const sourceId = (never.options as { sandbox: { id: string } }).sandbox.id;
    rmSync(join(never.state, "manifest.json"), { force: true });
    const first = never.make();
    try {
      assert.equal((first.state() as { lock: string }).lock, "open");
      assert.equal((JSON.parse(readFileSync(join(never.state, "manifest.json"), "utf8")) as { sandboxId?: string }).sandboxId, sourceId);
    } finally {
      first.close();
    }
    const captured = never.make({ sandbox: { id: me } });
    try {
      const state = captured.state() as { lock: string; step?: { what: string } };
      assert.equal(state.lock, "preparing");
      assert.match(state.step!.what, new RegExp(`^this disk is a copy of ${sourceId.slice(0, 8)}: waiting for the ready procedure`));
    } finally {
      captured.close();
    }
    // A disk already another sandbox's by its settle mark, its manifest naming none (written by older code): a copy, preparing; never named as this one's own.
    const old = await sealable();
    rmSync(join(old.state, "manifest.json"), { force: true });
    mkdirSync(old.state, { recursive: true });
    writeFileSync(join(old.state, "settled-for"), "an-older-source\n");
    const unnamed = old.make({ sandbox: { id: me } });
    try {
      const state = unnamed.state() as { lock: string; step?: { what: string } };
      assert.equal(state.lock, "preparing");
      assert.match(state.step!.what, /^this disk is a copy of an-older \(by its settle mark; its manifest named no sandbox\)/);
      assert.equal(existsSync(join(old.state, "manifest.json")), false);
    } finally {
      unnamed.close();
    }
  }
  // The last resort sends no word about the data.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const asked = cli.slice(cli.indexOf("async function readyBeforeUp"), cli.indexOf("// ---- the apply server"));
  assert.ok(asked.includes('"/ready", { kind: "restore", start: false, ...(process.env.RAILWAY_SANDBOX_ID') && !/freshData|data:/.test(asked));
});

test("/saved: the daemon writes this sandbox's id into its own manifest when an unsealed save is about to be taken, so a start from it comes up preparing; a copy that is not ready does not answer it", async () => {
  const base = await sealable();
  const source = (base.options as { sandbox: { id: string } }).sandbox.id;
  const daemon = base.make({});
  try {
    // Never sealed or saved: the daemon named its sandbox at its first start all the same (decision ready-data-unknown).
    assert.equal(JSON.parse(readFileSync(join(base.state, "manifest.json"), "utf8")).sandboxId, source);
    rmSync(join(base.state, "manifest.json"));
    const said = (await daemon.handle("/saved", { kind: "automatic" })).reply as { ok: boolean; sandboxId?: string };
    assert.deepEqual([said.ok, said.sandboxId], [true, source]);
    assert.equal(JSON.parse(readFileSync(join(base.state, "manifest.json"), "utf8")).sandboxId, source);
    assert.equal((daemon.state() as { lock: string }).lock, "open", "the source goes on as it was");
  } finally {
    daemon.close();
  }
  // The disk, copied: its daemon is another sandbox's, and comes up preparing.
  const copy = base.make({ sandbox: { id: "cccccccc-0000-0000-0000-000000000000" } });
  try {
    assert.equal((copy.state() as { lock: string }).lock, "preparing");
    assert.equal((await copy.handle("/saved", { kind: "automatic" })).status, 503);
    assert.equal(JSON.parse(readFileSync(join(base.state, "manifest.json"), "utf8")).sandboxId, source, "its manifest still names its source");
  } finally {
    copy.close();
  }
});

test("the settle checks a home's live-written state on a copy: a damaged SQLite database is set aside and said, .claude.json is replaced by its newest backup that parses, a .jsonl's cut last line is removed; nothing whole is touched", async () => {
  const { checkHome, sqliteIntegrity, trimCutLine, settleCopy } = await import("../src/hosts.ts");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void } };
  const now = new Date("2026-12-06T08:30:00.000Z");
  const makeHome = () => {
    const home = scratchDir("rlocal-home-");
    mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
    mkdirSync(join(home, ".claude", "backups"), { recursive: true });
    mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
    // A database in WAL mode with rows that are only in the -wal: what a copy taken mid-turn holds.
    const state = join(home, ".t3", "userdata", "statev2.sqlite");
    const db = new DatabaseSync(state);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE threads (id TEXT, note TEXT); INSERT INTO threads VALUES ('t1', 'kept');");
    // Copied while open: the main file, its -wal and -shm, as they stand.
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(`${state}${suffix}`)) writeFileSync(`${state}${suffix}.copy`, readFileSync(`${state}${suffix}`));
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${state}${suffix}`, { force: true });
      if (existsSync(`${state}${suffix}.copy`)) renameSync(`${state}${suffix}.copy`, `${state}${suffix}`);
    }
    const owner = new DatabaseSync(join(home, ".t3", "userdata", "server-owner.sqlite"));
    owner.exec("CREATE TABLE owner (id TEXT); INSERT INTO owner VALUES ('me');");
    owner.close();
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: {} }));
    writeFileSync(join(home, ".claude", "projects", "p", "session.jsonl"), '{"n":1}\n{"n":2}\n');
    return { home, state };
  };

  // Whole: nothing is said and nothing is changed; the rows that were only in the -wal are there after the check's recovery.
  const whole = makeHome();
  // Whole: one line that says so (silence can only mean the check did not run).
  assert.deepEqual(checkHome(whole.home, { now }), ["the home's live-written state: checked, whole: .t3/userdata/statev2.sqlite, .t3/userdata/server-owner.sqlite, .claude.json, 1 .jsonl file"]);
  assert.deepEqual(Object.values(sqliteIntegrity([whole.state])), ["ok"]);
  const read = new (process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string) => { prepare(sql: string): { all(): unknown[] }; close(): void } }).DatabaseSync(whole.state);
  assert.deepEqual(read.prepare("SELECT note FROM threads").all().map(row => ({ ...(row as object) })), [{ note: "kept" }]);
  read.close();

  // Damaged: the thread database is not a database any more; the other one is whole and stays.
  const damaged = makeHome();
  rmSync(`${damaged.state}-wal`, { force: true });
  writeFileSync(damaged.state, Buffer.concat([readFileSync(damaged.state).subarray(0, 100), Buffer.alloc(8192, 0x5a)]));
  writeFileSync(`${damaged.state}-wal`, "left by the copy");
  // .claude.json cut mid-write, with two backups: the newest does not parse, the older does.
  writeFileSync(join(damaged.home, ".claude.json"), '{"projects": {"a": ');
  const older = join(damaged.home, ".claude", "backups", ".claude.json.backup.1700000000000");
  const newer = join(damaged.home, ".claude", "backups", ".claude.json.backup.1700000009999");
  writeFileSync(older, JSON.stringify({ projects: { kept: true } }));
  writeFileSync(newer, '{"projects": ');
  const { utimesSync } = await import("node:fs");
  utimesSync(older, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  utimesSync(newer, new Date(1_700_000_009_999), new Date(1_700_000_009_999));
  // A session log cut in its last line; one whose last line is whole but has no newline yet; one that is whole.
  const cut = join(damaged.home, ".claude", "projects", "p", "cut.jsonl");
  const unterminated = join(damaged.home, ".claude", "projects", "p", "unterminated.jsonl");
  writeFileSync(cut, '{"n":1}\n{"n":2}\n{"n":3,"text":"half a li');
  writeFileSync(unterminated, '{"n":1}\n{"n":2}');
  const said = checkHome(damaged.home, { now });
  assert.equal(said.length, 4);
  assert.equal(said[3], "the home's live-written state: checked, whole: .t3/userdata/server-owner.sqlite, 2 .jsonl files");
  assert.match(said[0]!, /^\.t3\/userdata\/statev2\.sqlite failed SQLite's integrity check \(.+\): set aside as \.t3\/userdata\/statev2\.sqlite\.damaged-20261206T083000Z; the host starts clean, and the home's thread history did not come back$/);
  assert.equal(existsSync(damaged.state), false);
  assert.ok(existsSync(`${damaged.state}.damaged-20261206T083000Z`) && !existsSync(`${damaged.state}-wal`) && !existsSync(`${damaged.state}-shm`), "set aside, and no -wal or -shm of it is left for a clean start to find");
  assert.ok(existsSync(join(damaged.home, ".t3", "userdata", "server-owner.sqlite")), "the whole database is left");
  assert.match(said[1]!, /^\.claude\.json did not parse \(cut while it was being written\): the backup \.claude\/backups\/\.claude\.json\.backup\.1700000000000 was put in its place; the damaged file is \.claude\.json\.damaged-20261206T083000Z$/);
  assert.deepEqual(JSON.parse(readFileSync(join(damaged.home, ".claude.json"), "utf8")), { projects: { kept: true } });
  assert.equal(said[2], "1 .jsonl file had a last line cut while it was being written: that line was removed");
  assert.equal(readFileSync(cut, "utf8"), '{"n":1}\n{"n":2}\n');
  assert.equal(readFileSync(unterminated, "utf8"), '{"n":1}\n{"n":2}', "a whole last line with no newline yet is left");
  assert.equal(trimCutLine(cut), false, "done once");
  // Run again: nothing is wrong any more, and it says what it found whole.
  assert.deepEqual(checkHome(damaged.home, { now }), ["the home's live-written state: checked, whole: .t3/userdata/server-owner.sqlite, .claude.json, 3 .jsonl files"]);
  // A home with none of it: said too.
  assert.deepEqual(checkHome(scratchDir("rlocal-home-empty-"), { now }), ["the home's live-written state: checked, nothing there (no .t3 database, no .claude.json, no .jsonl)"]);

  // No backup parses: set aside, said. A host's server already running here: its databases are not touched.
  const bare = makeHome();
  writeFileSync(join(bare.home, ".claude.json"), "{");
  writeFileSync(bare.state, "not a database at all, and longer than a header would be ............................................................");
  const left = checkHome(bare.home, { now, hostRuns: true });
  assert.deepEqual(left, ["the home's databases were not checked: a host's server already runs here", ".claude.json did not parse and no backup of it does: set aside as .claude.json.damaged-20261206T083000Z; the agent CLI starts as new", "the home's live-written state: checked, whole: 1 .jsonl file"]);
  assert.ok(existsSync(bare.state));
  // A check that gets no answer in its time leaves the file and says so.
  assert.match(checkHome(bare.home, { now, limitMs: 1 })[0]!, /^\.t3\/userdata\/statev2\.sqlite could not be checked \(no answer in 0 s, or this machine has neither node:sqlite nor sqlite3\): left as it is$/);
  // By the sqlite3 program alone (a Node with no node:sqlite), where this machine has one: the same two answers.
  const { spawnSync } = await import("node:child_process");
  if (spawnSync("sqlite3", ["-version"]).status === 0) {
    const byCli = makeHome();
    assert.deepEqual(Object.values(sqliteIntegrity([byCli.state], 20_000, ["cli"])), ["ok"]);
    rmSync(`${byCli.state}-wal`, { force: true });
    writeFileSync(byCli.state, Buffer.alloc(4096, 0x5a));
    assert.notEqual(sqliteIntegrity([byCli.state], 20_000, ["cli"])[byCli.state], "ok");
    assert.notEqual(sqliteIntegrity([byCli.state], 20_000, ["cli"])[byCli.state], undefined);
  }
  assert.deepEqual(sqliteIntegrity([whole.state], 20_000, []), {}, "no way to check: no answer, never a guess");

  // In the settle: on a copy the checks run before the hosts are settled, and their lines are among what it cleared
  // (so /ready's first step and /state.carried say them); on the sandbox's own disk nothing is checked.
  const third = makeHome();
  // Without its -wal (with it, SQLite's recovery rebuilds the pages from the log, and the database is whole).
  rmSync(`${third.state}-wal`, { force: true });
  writeFileSync(third.state, Buffer.alloc(4096, 0x5a));
  const stateDir = scratchDir("rlocal-state-");
  writeFileSync(join(stateDir, "manifest.json"), JSON.stringify({ sandboxId: "aaaaaaaa-source" }));
  const quiet = { name: "none", providers: [], server: () => undefined, version: () => ({ claimed: true }), restoreAfterMs: 0, restoreByMs: 0, bases: () => [], settle: () => ({ cleared: [], stash: undefined }), recovered: () => true, restore: () => [], turns: () => [], turnMaxMs: 0 };
  const settled = settleCopy(stateDir, "cccccccc-copy", { home: third.home, hosts: [quiet as never] });
  assert.equal(settled.copy, true);
  assert.ok(settled.cleared.some(line => /the home's thread history did not come back/.test(line)));
  const own = makeHome();
  rmSync(`${own.state}-wal`, { force: true });
  writeFileSync(own.state, Buffer.alloc(4096, 0x5a));
  assert.deepEqual(settleCopy(stateDir, "cccccccc-copy", { home: own.home, hosts: [quiet as never] }), { copy: false, cleared: [] });
  assert.ok(existsSync(own.state), "the sandbox's own disk, already settled: nothing is judged");
});

test("a daemon on a copied disk comes up and answers whatever the disk carries (a lock that is sealed, sealing or closing, a manifest that is preparing, another sandbox's daemon record and session file): it says it is a copy waiting for the ready procedure, an up that finds it so asks for the procedure itself, and the copy then serves; only a failed copy does not, and says why in one line", async () => {
  const { upOnLock, lockLine, SERVER_FILE } = await import("../src/apply-client.ts");
  const { ALIVE_FILE, aliveFileText } = await import("../src/alive.ts");
  const { dirname } = await import("node:path");
  const copyId = "cccccccc-0000-0000-0000-000000000000";
  for (const carried of ["sealed", "sealing", "closing", "open", "none"] as const) {
    const base = await sealable();
    const source = (base.options as { sandbox: { id: string } }).sandbox.id;
    // What a save's seal leaves on the disk: the manifest with the source's id; and a lock file in each state it can be caught in.
    mkdirSync(base.state, { recursive: true });
    writeFileSync(join(base.state, "manifest.json"), JSON.stringify({ sandboxId: source, branch: "main" }));
    if (carried !== "none") writeFileSync(join(base.state, "lock.json"), JSON.stringify({ sandbox: source, lock: carried, down: carried !== "open", at: new Date().toISOString() }));
    // And the source's daemon record, its starting mark and its session's pid file, with pids that are alive here.
    const local = dirname(base.state);
    writeFileSync(join(local, SERVER_FILE), JSON.stringify({ pid: process.pid, socket: join(local, "gone.sock"), stamp: "x", args: [], sandbox: source }));
    writeFileSync(join(local, "daemon.starting.json"), JSON.stringify({ pid: process.pid, sandbox: source, at: Date.now() }));
    writeFileSync(join(local, ALIVE_FILE), aliveFileText(process.pid, source));
    const copy = base.make({ sandbox: { id: copyId } });
    try {
      const state = copy.state() as { lock: string; step?: { n: number; what: string } };
      assert.equal(state.lock, "preparing", carried);
      assert.match(state.step!.what, /this disk is a copy of aaaaaaaa: waiting for the ready procedure/);
      // Until it has run, every route but the state and the procedure itself is refused, with the reason: this is what the live start waited 90 s on.
      const refused = await copy.handle("/list", { glob: "__rlocal_ready_probe__" });
      assert.equal(refused.status, 503);
      assert.deepEqual(upOnLock(state), { action: "ready", why: state.step!.what });
      assert.match(lockLine(state)!, /^its lock is preparing \(this disk is a copy of aaaaaaaa: waiting for the ready procedure\)$/);
      // The up's own asking: a restore that leaves the services to the up.
      const made = (await copy.handle("/ready", { kind: "restore", start: false, freshData: false, id: copyId })).reply as { lock: string };
      assert.equal(made.lock, "open", carried);
      assert.deepEqual(base.did.filter(what => what !== "build"), ["remove", "guard"], "carried containers removed, the guard installed, nothing started");
      assert.deepEqual(upOnLock(copy.state() as never), { action: "go" });
      assert.equal((await copy.handle("/list", { glob: "__rlocal_ready_probe__" })).status, 200);
      // The source's lock is not this sandbox's: the file is its own now, open, and "down" until the up it left the services to has ended.
      const own = JSON.parse(readFileSync(join(base.state, "lock.json"), "utf8")) as { sandbox: string; lock: string; down?: boolean };
      assert.deepEqual([own.sandbox, own.lock, own.down], [copyId, "open", true], "the source's lock is not this sandbox's");
      assert.equal(JSON.parse(readFileSync(join(base.state, "manifest.json"), "utf8")).sandboxId, copyId);
    } finally {
      copy.close();
    }
  }
  // A manifest that says a ready procedure was begun and not finished (the daemon was killed in it): the next asking completes it.
  {
    const base = await sealable();
    mkdirSync(base.state, { recursive: true });
    writeFileSync(join(base.state, "manifest.json"), JSON.stringify({ sandboxId: copyId, branch: "main", preparing: true }));
    const copy = base.make({ sandbox: { id: copyId } });
    try {
      const state = copy.state() as { lock: string; step?: { n: number; what: string } };
      assert.deepEqual([state.lock, upOnLock(state).action], ["preparing", "ready"]);
      assert.equal(((await copy.handle("/ready", { kind: "restore", start: false, id: copyId })).reply as { lock: string }).lock, "open");
    } finally {
      copy.close();
    }
  }
  // A copy that failed: terminal, and said in one line with its step and reason.
  {
    const base = await sealable();
    mkdirSync(base.state, { recursive: true });
    writeFileSync(join(base.state, "manifest.json"), JSON.stringify({ sandboxId: copyId, failed: { n: 2, what: "install the isolation guard and verify it", reason: "nft is missing" } }));
    const copy = base.make({ sandbox: { id: copyId } });
    try {
      const state = copy.state() as { lock: string; step?: { n: number; what: string; reason?: string } };
      assert.equal(state.lock, "failed");
      assert.deepEqual(upOnLock(state), { action: "refuse", why: "this sandbox failed to become ready at step 2 (install the isolation guard and verify it): nft is missing" });
      assert.equal(lockLine(state), "its lock is failed (step 2: install the isolation guard and verify it: nft is missing)");
    } finally {
      copy.close();
    }
  }
  // The other answers of the rule: a procedure in hand is waited for; a seal is not the up's to lift; open and silence go on.
  assert.deepEqual(upOnLock({ lock: "preparing", step: { n: 4, what: "git status succeeds and HEAD resolves" } }), { action: "wait", why: "the ready procedure is at step 4 (git status succeeds and HEAD resolves)" });
  assert.deepEqual(upOnLock({ lock: "sealed" }), { action: "refuse", why: "the workspace is sealed" });
  assert.deepEqual([upOnLock(undefined), upOnLock({ lock: "open" }), upOnLock({})], [{ action: "go" }, { action: "go" }, { action: "go" }]);
  assert.equal(lockLine({ lock: "open" }), undefined);
  // The up does it before it applies: in src/cli.ts the asking comes before the apply lock is taken.
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  assert.ok(cli.indexOf("await readyBeforeUp(flags)") > 0 && cli.indexOf("await readyBeforeUp(flags)") < cli.indexOf("const release = await watching.applyLock(flags.cwd, flags.file);"));
});

test("seal-quiet: under any seal the status refresher writes nothing; with a directory aside (a tmpfs) the daemon's replies and lock go there under a seal and to the disk at the unseal, and a successor loses nothing; with none, the disk as before; the prepare stops rlocal's own writers only behind its switch", async () => {
  const { sealQuietFile, sealQuietAsked, quietOwnWriters, teardownPrepare } = await import("../src/teardown.ts");
  const { quietUnderSeal } = await import("../src/state-feed.ts");
  // No directory aside (a machine with no tmpfs): as it always was. A reply asked under the seal is on the disk at
  // once, and a joiner rewrites the lock file.
  const { state, root, make } = await sealable();
  const daemon = await make();
  const kept = () => readdirSync(join(state, "replies")).filter(name => name.endsWith(".json")).sort();
  assert.equal(((await daemon.handle("/seal", { token: "one" }, "seal-1")).reply as { ok: boolean }).ok, true);
  await daemon.handle("/state", {}, "state-1");
  assert.deepEqual(kept(), ["seal-1.json", "state-1.json"]);
  await daemon.handle("/seal", { token: "two" }, "seal-2");
  assert.deepEqual((JSON.parse(readFileSync(join(state, "lock.json"), "utf8")) as { holders: Array<{ token: string }> }).holders.map(each => each.token), ["one", "two"]);
  await daemon.handle("/unseal", { token: "one" });
  await daemon.handle("/unseal", { token: "two", wait: true });
  daemon.close();

  // With a directory aside (a tmpfs in a sandbox), nothing more reaches the disk while sealed, and a daemon that dies under the seal loses nothing: its
  // successor knows the joiner and a renewal, answers a repeated id as it was answered, and the lapse rule holds.
  const aside = scratchDir("rlocal-quiet-");
  const again = await sealable({ quietDir: aside });
  const before = await again.make();
  await before.handle("/seal", { token: "first", forSec: 600 }, "q-seal-1");
  const onDisk = readFileSync(join(again.state, "lock.json"), "utf8");
  await before.handle("/seal", { token: "joiner", forSec: 1 }, "q-seal-2");
  const stated = await before.handle("/state", {}, "q-state");
  assert.equal(readFileSync(join(again.state, "lock.json"), "utf8"), onDisk, "the disk's lock is not written again");
  assert.deepEqual(readdirSync(join(again.state, "replies")).filter(name => name.startsWith("q-")), [], "no reply reaches the disk under the seal");
  assert.deepEqual((JSON.parse(readFileSync(join(aside, "lock.json"), "utf8")) as { holders: Array<{ token: string }> }).holders.map(each => each.token), ["first", "joiner"]);
  assert.deepEqual(readdirSync(join(aside, "replies")).sort(), ["q-seal-1.json", "q-seal-2.json", "q-state.json"]);
  // The flush sentinels are written aside too, with or without a seal: a read asks for one.
  assert.deepEqual([existsSync(join(aside, "flush")), existsSync(join(again.state, "flush"))], [true, false]);
  before.close();
  const after = await again.make();
  type Held = { sealHolders?: Array<{ token?: string }>; lock: string };
  assert.deepEqual([(after.state() as Held).lock, ((after.state() as Held).sealHolders ?? []).map(each => each.token)], ["sealed", ["first", "joiner"]]);
  assert.deepEqual(await after.handle("/state", {}, "q-state"), stated);
  // The joiner's second passes: it lapses in the successor, is told so, and the seal stays for the first.
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(((await after.handle("/unseal", { token: "joiner" })).reply as { lapsed?: boolean }).lapsed, true);
  assert.equal((after.state() as Held).lock, "sealed");
  assert.equal(((await after.handle("/unseal", { token: "first", wait: true })).reply as { ok: boolean }).ok, true);
  for (const name of ["q-seal-1.json", "q-seal-2.json", "q-state.json"]) assert.ok(readdirSync(join(again.state, "replies")).includes(name), name);
  assert.deepEqual([existsSync(join(aside, "lock.json")), existsSync(join(aside, "replies"))], [false, false]);
  after.close();

  // The order, with no switch: when the seal's sync is called the lock file already says sealed, with its holder
  // (and, frozen, its kind), and the check record has lost the check's answer. A copy's daemon reads exactly these.
  const seen: Array<Record<string, unknown>> = [];
  const ordered = await sealable({
    freezeServices: async () => ({ ok: true, durable: ["db: CHECKPOINT"] }),
    thawServices: async () => ({ ok: true, missing: [] }),
    sealKind: () => "freeze",
  });
  const second = await ordered.make({
    sync: () => {
      const said = JSON.parse(readFileSync(join(ordered.state, "lock.json"), "utf8")) as { lock: string; kind?: string; frozen?: boolean; holders?: Array<{ token: string }> };
      let record: { check?: unknown; head?: string } = {};
      try {
        record = JSON.parse(readFileSync(join(ordered.state, "verified.json"), "utf8")) as typeof record;
      } catch {}
      seen.push({ lock: said.lock, kind: said.kind, frozen: said.frozen, holders: (said.holders ?? []).map(each => each.token), recordHasCheck: "check" in record, recordHasHead: Boolean(record.head) });
    },
  });
  assert.equal(((await second.handle("/run", { check: true }, "check-1")).reply as { passed?: number; error?: string }).error, undefined);
  assert.equal(((await second.handle("/seal", { token: "order" }, "seal-order")).reply as { ok: boolean }).ok, true);
  assert.deepEqual(seen, [{ lock: "sealed", kind: "freeze", frozen: true, holders: ["order"], recordHasCheck: false, recordHasHead: existsSync(join(ordered.state, "verified.json")) }]);
  second.close();

  // The switch is a file beside the teardown record, or the variable.
  const { root: project } = scratch();
  assert.deepEqual([sealQuietAsked(project, {}), sealQuietAsked(project, { RLOCAL_SEAL_QUIET: "1" })], [false, true]);
  // The refresher, with no switch: quiet whenever the lock says sealing or sealed.
  const local = join(project, ".railway", "local");
  mkdirSync(join(local, "workspace"), { recursive: true });
  const lockIs = (word: string) => writeFileSync(join(local, "workspace", "lock.json"), JSON.stringify({ lock: word }));
  lockIs("sealed");
  assert.deepEqual([quietUnderSeal(local), (lockIs("sealing"), quietUnderSeal(local)), (lockIs("open"), quietUnderSeal(local))], [true, true, false]);
  rmSync(join(local, "workspace", "lock.json"));
  assert.equal(quietUnderSeal(local), false);
  mkdirSync(dirname(sealQuietFile(project)), { recursive: true });
  writeFileSync(sealQuietFile(project), "");
  // The prepare: with the switch, the refresher and the daemon are stopped (a STOP, which a CONT undoes) before the sync, and the record says so; never itself.
  writeFileSync(join(local, "feed.pid"), "4242\nstamp\n");
  writeFileSync(join(local, "apply-server.json"), JSON.stringify({ pid: 4343 }));
  const signals: string[] = [];
  assert.deepEqual(quietOwnWriters(project, { kill: (pid, signal) => void signals.push(`${pid} ${signal}`) }), ["the status refresher (pid 4242)", "the daemon (pid 4343)"]);
  assert.deepEqual(signals, ["4242 SIGSTOP", "4343 SIGSTOP"]);
  writeFileSync(join(local, "feed.pid"), `${process.pid}\nstamp\n`);
  assert.deepEqual(quietOwnWriters(project, { kill: () => undefined }), ["the daemon (pid 4343)"]);
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "one");
  const limits = { snapshot: 5000, containers: 2000, sync: 5000 };
  const on = teardownPrepare(project, limits, { removeContainers: () => ({ ok: true, removed: [] }), sandboxId: "sbx-q", quietOwnWriters: () => ["the daemon (pid 4343)"] });
  assert.deepEqual(on.quieted, ["the daemon (pid 4343)"]);
  rmSync(sealQuietFile(project));
  const off = teardownPrepare(project, limits, { removeContainers: () => ({ ok: true, removed: [] }), sandboxId: "sbx-q", quietOwnWriters: () => assert.fail("not asked without the switch") });
  assert.equal(off.quieted, undefined);
  void root;
});

test("seen: a 5xx counted before the sandbox's last passing check says so (beforeLastPass), one counted after it does not", async () => {
  type Rows = { seen?: { errors: Array<{ path: string; count: number; lastAt: string; beforeLastPass?: true }> }; check?: { passed: number; failed: number } };
  let daemon: Awaited<ReturnType<Awaited<ReturnType<typeof sealable>>["make"]>>;
  const made = await sealable({ check: async () => ({ passed: 1, failed: 0 }), mark: (token: string) => void setTimeout(() => daemon.observe({ mark: token }), 5) });
  daemon = await made.make();
  try {
    await daemon.handle("/wait", {});
    const request = (status: number, path: string) => ({ service: "api", local: false, method: "GET", path, status, arrived: Date.now(), answered: Date.now() });
    // A 503 drawn while something was down (a failed check's own probe did this, live); no check has passed yet: no flag.
    daemon.observe(request(503, "/health"));
    assert.equal(((await daemon.handle("/wait", {})).reply as Rows).seen!.errors[0]!.beforeLastPass, undefined);
    await new Promise(resolve => setTimeout(resolve, 10));
    // The check passes: its own reply already says that the 503 was before it.
    const checked = (await daemon.handle("/run", { check: true })).reply as Rows;
    assert.deepEqual([checked.check?.failed, checked.seen!.errors.map(row => [row.path, row.count, row.beforeLastPass])], [0, [["/health", 1, true]]]);
    assert.ok(Date.parse(checked.seen!.errors[0]!.lastAt) < Date.parse((daemon.state() as { verified: { at: string } }).verified.at));
    // One answered after the pass is not before it; the same route seen again after the pass loses the flag.
    await new Promise(resolve => setTimeout(resolve, 10));
    daemon.observe(request(500, "/posts"));
    daemon.observe(request(503, "/health"));
    const after = ((await daemon.handle("/wait", {})).reply as Rows).seen!.errors;
    assert.deepEqual(after.map(row => [row.path, row.count, row.beforeLastPass]).sort(), [["/health", 2, undefined], ["/posts", 1, undefined]]);
  } finally {
    daemon.close();
  }
});

test("one daemon per workspace: the lock is taken by one of two; a holder from this code keeps it and is named; one from other code is told to go; a file whose holder is gone, or that came with a copy of the disk, is nobody's", async () => {
  const { takeDaemonLock, dropDaemonLock, readDaemonLock, DAEMON_LOCK_FILE } = await import("../src/apply-client.ts");
  const dir = scratchDir("rlocal-daemon-lock-");
  const file = join(dir, DAEMON_LOCK_FILE);
  const self = (pid: number, stamp = "s1") => ({ pid, stamp, sandbox: "box", startedAt: new Date().toISOString() });
  const living = new Set([11, 12, 13]);
  const told: string[] = [];
  const deps = { alive: (pid: number) => living.has(pid), isDaemon: () => true, stale: (lock: { sandbox: string }) => (lock.sandbox !== "box" ? "another sandbox's" : undefined), kill: (pid: number, signal: string) => (told.push(`${signal} ${pid}`), void living.delete(pid)), settleMs: 5, goMs: 200 };
  try {
    // Two at the same moment: exactly one holds it, and the other is told who.
    const [one, two] = await Promise.all([takeDaemonLock(file, self(11), deps), takeDaemonLock(file, self(12), deps)]);
    assert.deepEqual([one.held, two.held].sort(), [false, true]);
    const loser = one.held ? two : one;
    const holder = one.held ? 11 : 12;
    assert.ok(!loser.held && loser.holder.pid === holder && /holds this workspace/.test(loser.why));
    assert.equal(readDaemonLock(file)?.pid, holder);
    // Other code: the holder is told to go, and the lock is taken.
    assert.deepEqual([(await takeDaemonLock(file, self(13, "s2"), deps)).held, told, readDaemonLock(file)?.pid], [true, [`SIGTERM ${holder}`], 13]);
    // The holder's process is gone: nobody's.
    living.delete(13);
    living.add(14);
    assert.deepEqual([(await takeDaemonLock(file, self(14, "s2"), deps)).held, readDaemonLock(file)?.pid], [true, 14]);
    // A file that came with a copy of the disk (another sandbox's), though a process with that pid lives here: nobody's.
    writeFileSync(file, JSON.stringify({ ...self(14, "s2"), sandbox: "source" }));
    living.add(15);
    assert.deepEqual([(await takeDaemonLock(file, self(15, "s2"), deps)).held, readDaemonLock(file)?.pid, told.length], [true, 15, 1]);
    // Released only by its holder.
    dropDaemonLock(file, 14);
    assert.equal(readDaemonLock(file)?.pid, 15);
    dropDaemonLock(file, 15);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the daemon starts: `up --serve --durable` run as a process comes to listen on its socket and answers /state (a fault in serve()'s own setup, which no other test runs, is a failure here); of two started at the same moment one lives; one whose record names another leaves at its next tick", async () => {
  // Found live: a variable of serve() used before its declaration. The daemon died before it listened, in the sandbox
  // only, and every unit test was green because none of them runs serve(). This one does, against a Docker that has
  // nothing (every listing empty), in a copy of the demo project; nothing is built or started.
  const { cpSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { requestServer, SERVER_FILE } = await import("../src/apply-client.ts");
  const repo = dirname(dirname(fileURLToPath(import.meta.url)));
  const base = scratchDir("rlocal-serve-start-");
  const project = join(base, "proj");
  mkdirSync(join(base, "bin"), { recursive: true });
  mkdirSync(join(base, "home"), { recursive: true });
  cpSync(join(repo, "launchpad", ".railway"), join(project, ".railway"), { recursive: true });
  cpSync(join(repo, "launchpad", "apps"), join(project, "apps"), { recursive: true });
  rmSync(join(project, ".railway", "local"), { recursive: true, force: true });
  // The definition imports the SDK: found beside it, as in a project that installed it.
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  writeFileSync(join(base, "bin", "docker"), '#!/bin/sh\ncase "$1" in version) echo 27.0.0;; esac\nexit 0\n');
  chmodSync(join(base, "bin", "docker"), 0o755);
  const git = (...args: string[]) => execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  const { RAILWAY_SANDBOX_ID: _sandbox, RLOCAL_INSTANCE: _instance, ...env } = process.env;
  let output = "";
  const start = () => spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(repo, "src", "cli.ts"), "up", "--serve", "--durable"], { cwd: project, env: { ...env, PATH: `${join(base, "bin")}:${env.PATH}`, HOME: join(base, "home"), RLOCAL_WORKSPACE: "1", RLOCAL_DAEMON_DETACHED: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  // Two at the same moment (found live: one `sandbox up` left two daemons, each watching the workspace and making
  // every edit live). Exactly one takes the workspace's lock; the other says who holds it and exits.
  const pair = [start(), start()].map(child => {
    const each = { child, output: "", exited: undefined as number | null | undefined };
    child.stdout.on("data", chunk => ((each.output += chunk), (output += chunk)));
    child.stderr.on("data", chunk => ((each.output += chunk), (output += chunk)));
    child.on("exit", code => (each.exited = code));
    return each;
  });
  const stateDir = join(project, ".railway", "local");
  const { DAEMON_LOCK_FILE, readDaemonLock, readServer } = await import("../src/apply-client.ts");
  let daemon = pair[0]!.child;
  let exited: number | null | undefined;
  try {
    const both = Date.now();
    while (pair.every(each => each.exited === undefined) && Date.now() - both < 60_000) await new Promise(resolve => setTimeout(resolve, 100));
    const left = pair.filter(each => each.exited !== undefined);
    const lives = pair.filter(each => each.exited === undefined);
    assert.deepEqual([left.length, lives.length], [1, 1], `of two daemons started together exactly one must live:\n${output.slice(-2000)}`);
    assert.match(left[0]!.output, /not started: daemon \d+, started .* from this code, holds this workspace/);
    daemon = lives[0]!.child;
    daemon.on("exit", code => (exited = code));
    const began = Date.now();
    while (!existsSync(join(stateDir, SERVER_FILE)) && exited === undefined && Date.now() - began < 30_000) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(exited, undefined, `the daemon left before it listened (exit ${exited}):\n${output.slice(-2000)}`);
    assert.ok(existsSync(join(stateDir, SERVER_FILE)), `the daemon did not come to listen in 30 s:\n${output.slice(-2000)}`);
    const state = await requestServer(stateDir, "/state", {});
    assert.equal(state?.status, 200);
    const reply = state!.reply as { lock?: string; modes?: unknown; production?: { byItself?: boolean } };
    assert.equal(reply.lock, "open");
    // Dev mode's own state is set up in serve(): asked, it answers (no service runs, so no mode is said).
    assert.equal(typeof reply.production?.byItself, "boolean");
    const dev = await requestServer(stateDir, "/dev", {});
    assert.equal(dev?.status, 200);
    assert.equal(exited, undefined, `the daemon left while it was asked:\n${output.slice(-2000)}`);
    // The lock and the record name the one that lives; a third started now is not needed and leaves.
    assert.deepEqual([readDaemonLock(join(stateDir, DAEMON_LOCK_FILE))?.pid, readServer(stateDir)?.pid], [daemon.pid, daemon.pid]);
    const third = start();
    const thirdExit = await new Promise<number | null>(resolve => third.once("exit", code => resolve(code)));
    assert.deepEqual([thirdExit, exited, readDaemonLock(join(stateDir, DAEMON_LOCK_FILE))?.pid], [0, undefined, daemon.pid]);
    // The record names another process: this daemon leaves at its next tick (15 s), busy or not.
    const record = readServer(stateDir)!;
    writeFileSync(join(stateDir, SERVER_FILE), `${JSON.stringify({ ...record, pid: process.pid })}\n`);
    const told = Date.now();
    while (exited === undefined && Date.now() - told < 25_000) await new Promise(resolve => setTimeout(resolve, 200));
    assert.notEqual(exited, undefined, "a daemon whose record names another process is still alive 25 s later");
    assert.equal(existsSync(join(stateDir, DAEMON_LOCK_FILE)), false, "it left the lock behind");
  } finally {
    for (const each of pair) if (each.exited === undefined) each.child.kill("SIGTERM");
    await Promise.all(pair.map(each => new Promise<void>(resolve => (each.exited !== undefined || each.child.exitCode !== null ? resolve() : each.child.once("exit", () => resolve())))));
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- of what code: an edit never says "rebuilt" of a service nothing here builds, and a check names the image's tree --

test("an edit's reply says of a service whose image is not built from this workspace that the edit does not reach it, never its mode (which reads as a build)", async () => {
  const { WorkspaceCore, NOT_REACHED } = await import("../src/workspace-server.ts");
  const { root, state } = scratch();
  writeFileSync(join(root, "a.ts"), "export const a = 0;\n");
  const daemon = new WorkspaceCore({
    root,
    stateDir: state,
    autoBuild: false,
    build: async () => ({ ok: true }),
    rebuilds: () => ["api", "web"],
    modes: () => ({ api: { mode: "production image", chosen: "it runs an image that is not built from this workspace" }, web: { mode: "production image", chosen: "it has a build step and no dev command was found" } }),
  }).start();
  try {
    const edited = (await daemon.handle("/edit", { operations: [{ op: "write", path: "b.ts", content: "export const b = 1;\n" }] }, "req-not-reached")).reply as { ok: boolean; modes?: Record<string, string> };
    assert.equal(edited.ok, true);
    assert.deepEqual(edited.modes, { api: NOT_REACHED, web: "production image" });
    assert.match(NOT_REACHED, /does not reach it/);
    assert.doesNotMatch(NOT_REACHED, /rebuilt|is built/);
  } finally {
    daemon.close();
  }
});

test("a check's image row: only an image recorded as built from the workspace's code as it is passes; a foreign image in a sandbox fails; what cannot be told fails", async () => {
  const { imageOfTree } = await import("../src/build.ts");
  const built = { name: "api", builds: true, codeHere: true, inSandbox: true };
  assert.equal(imageOfTree({ ...built, record: { image: "rlocal/launchpad-api:aaa", current: true }, probed: "rlocal/launchpad-api:aaa" })?.ok, true);
  // The tree changed since the build: the image is not of the generation.
  const stale = imageOfTree({ ...built, record: { image: "rlocal/launchpad-api:aaa", current: false }, probed: "rlocal/launchpad-api:aaa" });
  assert.equal(stale?.ok, false);
  assert.match(stale!.detail, /was not built from the code in this workspace as it is now/);
  // Another image than the one built from the tree was probed.
  const other = imageOfTree({ ...built, record: { image: "rlocal/launchpad-api:bbb", current: true }, probed: "rlocal/launchpad-api:aaa" });
  assert.equal(other?.ok, false);
  assert.match(other!.detail, /rlocal\/launchpad-api:aaa was probed, and the image built from the code in this workspace is rlocal\/launchpad-api:bbb/);
  // Cannot tell: no record, or no word on what was probed. Both fail.
  assert.match(imageOfTree({ ...built, probed: "rlocal/launchpad-api:aaa" })!.detail, /cannot be told .* no build record for api/);
  assert.equal(imageOfTree({ ...built, probed: "rlocal/launchpad-api:aaa" })!.ok, false);
  assert.match(imageOfTree({ ...built, record: { image: "rlocal/launchpad-api:aaa", current: true } })!.detail, /cannot be told which image of api was probed/);
  // The fault found live: the code is in the sandbox's workspace and the service runs the image its environment deployed.
  const foreign = imageOfTree({ name: "api", builds: false, codeHere: true, inSandbox: true, probed: "oven/bun@sha256:3aa0" });
  assert.equal(foreign?.ok, false);
  assert.match(foreign!.detail, /api runs oven\/bun@sha256:3aa0, which its environment deployed: it is not built from the code in this workspace/);
  // The same of an image the slice names for a service whose code is in the workspace.
  assert.match(imageOfTree({ name: "api", builds: false, codeHere: true, named: true, inSandbox: true, probed: "rlocal/launchpad-api:old" })!.detail, /api runs rlocal\/launchpad-api:old, which the slice names for it \(--image\): it is not built from the code in this workspace/);
  // No row: a service that is an image by definition; and, outside a sandbox, one the slice leaves on its deployed image.
  assert.equal(imageOfTree({ name: "unfurl", builds: false, codeHere: false, inSandbox: true, probed: "ghcr.io/x/y:1" }), undefined);
  assert.equal(imageOfTree({ name: "api", builds: false, codeHere: true, inSandbox: false, probed: "oven/bun@sha256:3aa0" }), undefined);
});

test("a service whose source is mounted over its image is of the tree while nothing that forces a build has changed; an edit written under a hold says the hold", async () => {
  const { imageOfTree } = await import("../src/build.ts");
  const dev = { name: "api", builds: true, codeHere: true, inSandbox: true, dev: true, probed: "rlocal/launchpad-api:aaa" };
  // Source changed since the build (current false), manifests did not (devCurrent true): the dev server runs the mounted source.
  assert.equal(imageOfTree({ ...dev, record: { image: "rlocal/launchpad-api:aaa", current: false, devCurrent: true } })?.ok, true);
  assert.equal(imageOfTree({ ...dev, record: { image: "rlocal/launchpad-api:aaa", current: false, devCurrent: false } })?.ok, false);
  assert.equal(imageOfTree({ ...dev, dev: false, record: { image: "rlocal/launchpad-api:aaa", current: false, devCurrent: true } })?.ok, false, "on its image as built, the whole tree counts");
  assert.equal(imageOfTree({ ...dev, record: { image: "rlocal/launchpad-api:bbb", current: true, devCurrent: true } })?.ok, false, "another image than the recorded one");

  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { describeEdit } = await import("../mcp/workspace.ts");
  const { root, state } = scratch();
  const rows = [{ service: "api", ok: false, image: "oven/bun@sha256:3aa0", detail: "api runs oven/bun@sha256:3aa0, which its environment deployed" }];
  const daemon = new WorkspaceCore({ root, stateDir: state, autoBuild: false, build: async () => ({ ok: true }), rebuilds: () => ["api"], modes: () => ({ api: { mode: "dev server", chosen: "found" } }), imagesOfTree: () => rows }).start();
  try {
    assert.deepEqual(((await daemon.handle("/images", {})).reply as { known: boolean; images: unknown }).images, rows);
    const free = (await daemon.handle("/edit", { operations: [{ op: "write", path: "one.ts", content: "export {};\n" }] }, "req-free")).reply as { ok: boolean; hold?: unknown };
    assert.equal(free.ok, true);
    assert.equal(free.hold, undefined);
    const taken = (await daemon.handle("/hold", { waitSec: 0, forSec: 60, by: "automatic save" })).reply as { held?: boolean };
    assert.equal(taken.held, true);
    const operations = [{ op: "write" as const, path: "two.ts", content: "export {};\n" }];
    const held = (await daemon.handle("/edit", { operations }, "req-held")).reply as { ok: boolean; generation: number; hold?: { by: string; until: string } };
    assert.equal(held.hold?.by, "automatic save");
    assert.ok(Date.parse(held.hold!.until) > Date.now());
    const said = describeEdit(held as never, operations as never);
    assert.match(said, /Written, not building: a dev server reloads by itself from the file, and the public address holds clients that are not browsers until the automatic save ends \(its hold runs \d+ s more unless it is renewed\)/);
    assert.doesNotMatch(said, /is building/);
    await daemon.handle("/release", { by: "automatic save" });
  } finally {
    daemon.close();
  }
  // ---- under a hold, a service whose dev server takes the edit by itself is passed once its reload is seen ----
  {
    const { root: root3, state: state3 } = scratch();
    let reload: ((seen: boolean) => void) | undefined;
    const asked: string[] = [];
    let built = 0;
    let synced = 0;
    const core = new WorkspaceCore({
      root: root3,
      stateDir: state3,
      build: async () => ((built += 1), { ok: true }),
      syncEdit: paths => (paths.some(path => path.endsWith("package.json")) ? undefined : ((synced += 1), Promise.resolve({ ok: true }))),
      rebuilds: paths => [...new Set(paths.map(path => path.split("/")[0]!))].filter(name => name === "api" || name === "web"),
      modes: () => ({ api: { mode: "dev server", chosen: "found" }, web: { mode: "dev server", chosen: "found" } }),
      // api's dev server takes a source file by itself; a manifest anywhere is an install or a build for every service.
      reloadOnly: paths => (paths.some(path => path.endsWith("package.json")) ? [] : [...new Set(paths.map(path => path.split("/")[0]!))]),
      reloaded: (service, paths) => (asked.push(`${service}: ${paths.join(",")}`), new Promise<boolean>(resolve => (reload = resolve))),
    }).start();
    try {
      for (let tries = 0; core.state().lock !== "open" && tries < 100; tries += 1) await sleep(20);
      assert.equal(((await core.handle("/hold", { waitSec: 5, forSec: 60, by: "automatic save" })).reply as { held?: boolean }).held, true);
      const live = core.liveOf("api");
      const before = [synced, built];
      // A failure of an older generation is on record (as after every bring-up, found live): it says nothing of this edit.
      (core as unknown as { failure: unknown }).failure = { generation: core.liveOf("api"), lines: ["launchpad is not running here any more"] };
      const operations = [{ op: "write" as const, path: "api/src/index.ts", content: "export const answer = 2;\n" }];
      const edit = (await core.handle("/edit", { operations }, "req-reload")).reply as { ok: boolean; generation: number; hold?: { by: string; until: string; passes?: string[]; waits?: string[] } };
      assert.deepEqual([edit.hold?.passes, edit.hold?.waits], [["api"], []]);
      // The reply is true of it: no wait for the save is promised for api, and nothing reads as a build in hand.
      const said = describeEdit(edit as never, operations as never);
      assert.match(said, /generation \d+ is live; \d+ is written and waits for a hold\)/);
      assert.match(said, /Written, not building: the automatic save holds every build, install and restart until it ends \(its hold runs \d+ s more unless it is renewed\)\. api takes it in its dev server, which reloads by itself from the file: the public address answers clients that are not browsers with it once that reload is seen \(a second or so\), without waiting for the automatic save\. railway_run and railway_check wait for the automatic save to end\./);
      assert.doesNotMatch(said, /Rebuilding|is building|holds clients that are not browsers/);
      // The watch began with the edit and is asked once; a request is held until the reload is seen, then passed
      // with the pending generation as its label. A service the edit does not touch is never held.
      const waiting = core.hold("api", { public: true, boundMs: 5000 });
      await sleep(80);
      assert.deepEqual(asked, ["api: api/src/index.ts"]);
      assert.equal((await core.hold("web")).status, 200);
      let answered = false;
      void waiting.then(() => (answered = true));
      await sleep(60);
      assert.equal(answered, false, "held until the reload is seen");
      reload!(true);
      const passed = await waiting;
      assert.deepEqual([passed.status, passed.headers["X-Rlocal-Generation"], passed.headers["X-Rlocal-Reload"]], [200, String(edit.generation), "seen"]);
      assert.equal((await core.hold("api", { wait: false })).status, 200, "and at once from then on");
      // Nothing was applied or recorded: the generation is still pending, nothing was synced or built, the hold stands.
      const now = core.state() as { hold?: { queued: boolean }; holds: { reloaded: number; stale: number } };
      assert.deepEqual([core.liveOf("api"), synced, built, now.hold?.queued, now.holds.reloaded], [live, ...before, true, 2]);
      // A request the router logs as answered under the old label after that reload is not a stale read.
      core.observe({ service: "api", local: false, held: true, arrived: Date.now(), answered: Date.now(), method: "GET", path: "/", status: 200, generation: live });
      assert.equal((core.state() as { router?: { stale: number } }).router?.stale ?? 0, 0);
      // An edit that needs an install, a restart or a build still waits for the hold's end, and the reply says so.
      const manifest = [{ op: "write" as const, path: "api/package.json", content: "{}\n" }];
      const heavy = (await core.handle("/edit", { operations: manifest }, "req-heavy")).reply as { generation: number; hold?: { passes?: string[]; waits?: string[] } };
      assert.deepEqual([heavy.hold?.passes, heavy.hold?.waits], [[], ["api"]]);
      const heavySaid = describeEdit(heavy as never, manifest as never);
      assert.match(heavySaid, /api needs an install, a restart or a build for it, which starts when the automatic save ends: until then the public address holds clients that are not browsers for it\. railway_run and railway_check wait for the automatic save to end\./);
      assert.doesNotMatch(heavySaid, /without waiting|Rebuilding/);
      const refused = await core.hold("api", { boundMs: 150 });
      assert.equal(refused.status, 503, "the reload seen was of the generation before: this one waits");
      assert.deepEqual(asked, ["api: api/src/index.ts"], "no watch is started for it");
      // The release: the pump makes it live formally (here a build, for the manifest), and requests pass as ever.
      await core.handle("/release", { by: "automatic save" });
      for (let tries = 0; core.liveOf("api") < heavy.generation && tries < 100; tries += 1) await sleep(20);
      assert.deepEqual([core.liveOf("api"), built], [heavy.generation, before[1]! + 1]);
      const after = await core.hold("api");
      assert.deepEqual([after.status, after.headers["X-Rlocal-Generation"], after.headers["X-Rlocal-Reload"]], [200, String(heavy.generation), undefined]);
    } finally {
      core.close();
    }
  }
  // One truth under a hold from a daemon that does not say which services wait: never "Rebuilding <service> for it"
  // before "Written, not building" (no `modes`, a service in `rebuilds`).
  {
    const where = { root: "/work/launchpad", generation: 2, applied: 1, building: true, sandbox: { id: "e1c8dd8f", name: "launchpad-0d30" }, branch: "launchpad-0d30" };
    const reply = { ok: true, where, generation: 2, rebuilds: ["api"], hold: { by: "automatic save", until: new Date(Date.now() + 30_000).toISOString() }, hashes: { "api/src/index.ts": "abc" } };
    const operations = [{ op: "write" as const, path: "api/src/index.ts", content: "x\n" }];
    const said = describeEdit(reply as never, operations as never);
    assert.doesNotMatch(said, /Rebuilding|A build is in hand|is building/);
    assert.match(said, /That is generation 2\. api is made from what changed\.\nWritten, not building: a dev server reloads by itself from the file, and the public address holds clients that are not browsers until the automatic save ends/);
    // Outside a hold the same reply is a build in hand, as before.
    assert.match(describeEdit({ ...reply, hold: undefined } as never, operations as never), /Rebuilding api for it/);
  }
  // A daemon that has no word on its images says so, and the save reads that as "cannot be told".
  const { root: root2, state: state2 } = scratch();
  const bare = new WorkspaceCore({ root: root2, stateDir: state2, autoBuild: false, build: async () => ({ ok: true }) }).start();
  try {
    assert.equal(((await bare.handle("/images", {})).reply as { known: boolean }).known, false);
  } finally {
    bare.close();
  }
});
