import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attachExporter, exportForDestroy, exportLock, exportOnce, forgetRefs, targetRefs } from "../src/export.ts";
import type { Far } from "../src/export.ts";
import { git, id8, keepSeedRef, makeSeed, seedScript } from "../src/seed.ts";
import { snapshot } from "../src/workspace.ts";

// Offline. Work out (docs/design/workspace.md 3.2): the client's half of export, against a "sandbox" that is a
// directory on this machine seeded by the real seed script, with the daemon's real snapshot function.

const scratch = (name: string): string => realpathSync(mkdtempSync(join(tmpdir(), `rlocal-${name}-`)));
const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const g = (cwd: string, ...args: string[]): string => git(cwd, args, { env: ENV }).out;
const SANDBOX = "5eedf00d-1111-2222-3333-444455556666";
const ID = id8(SANDBOX);

interface World {
  /** The user's checkout: the export target. */
  repo: string;
  /** The workspace in the "sandbox". */
  work: string;
  far: Far & { close(): Promise<void>; generation: number; closed: boolean; corrupt?: boolean };
}
function world(branch = "app-1f2e"): World {
  const repo = scratch("target");
  g(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  writeFileSync(join(repo, "app.js"), "console.log(1)\n");
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", "first");
  writeFileSync(join(repo, "local-only.js"), "the user's own uncommitted work, never touched by an export\n");
  const seed = makeSeed(repo);
  const box = scratch("box");
  const work = join(box, "work", "app");
  const ran = spawnSync("sh", ["-c", seedScript({ projectDir: work, sandboxId: SANDBOX, branch, say: words => `echo "${words}"`, seed, bundlePath: seed.file })], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  keepSeedRef(repo, seed, SANDBOX);
  seed.dispose();
  g(work, "config", "user.name", "agent");
  g(work, "config", "user.email", "agent@sandbox");
  const stateDir = join(box, "state");
  const far: World["far"] = {
    sandboxId: SANDBOX,
    generation: 1,
    closed: false,
    scratch: join(box, "rlocal"),
    async snapshot() {
      const taken = snapshot(work, { stateDir, generation: far.generation });
      return { generation: far.generation, leftOut: taken.leftOut };
    },
    async run(script) {
      const done = spawnSync("sh", ["-c", script], { cwd: work, encoding: "utf8" });
      return { status: done.status ?? 1, output: `${done.stdout}${done.stderr}` };
    },
    async read(path) {
      const data = readFileSync(path);
      return far.corrupt ? data.subarray(0, data.length - 30) : data;
    },
    async close() {
      far.closed = true;
    },
  };
  return { repo, work, far };
}
/** An edit in the sandbox: the watcher would raise the generation. */
function edit(w: World, path: string, content: string): void {
  mkdirSync(join(w.work, path, ".."), { recursive: true });
  writeFileSync(join(w.work, path), content);
  w.far.generation += 1;
}
const commit = (w: World, message: string): string => {
  g(w.work, "add", "-A");
  g(w.work, "commit", "-q", "-m", message);
  return g(w.work, "rev-parse", "HEAD");
};
const untouched = (repo: string) => ({ head: g(repo, "rev-parse", "HEAD"), branch: g(repo, "symbolic-ref", "HEAD"), status: g(repo, "status", "--porcelain"), config: readFileSync(join(repo, ".git", "config"), "utf8"), index: readFileSync(join(repo, ".git", "index")).toString("base64"), fetchHead: existsSync(join(repo, ".git", "FETCH_HEAD")) });
/** Every ref of the target resolves to a commit whose whole history is present. */
const sound = (repo: string): boolean => git(repo, ["rev-list", "--objects", "--quiet", "--stdin"], { input: `${Object.values(targetRefs(repo, SANDBOX)).join("\n")}\n`, allowFailure: true }).ok;

test("W3: work leaves the sandbox as a branch the user can fetch, review and merge: commits and the work in progress are refs in their repository, with no remote", async () => {
  const w = world();
  const before = untouched(w.repo);
  edit(w, "app.js", "console.log(2)\n");
  const made = commit(w, "the agent's commit");
  edit(w, "wip.js", "not committed yet\n");
  const exported = await exportOnce(w.far, w.repo);
  assert.equal(exported.complete, true, exported.why);
  assert.equal(exported.generation, 3);
  assert.equal(g(w.repo, "rev-parse", `refs/remotes/rlocal-${ID}/app-1f2e`), made, "the branch is at the sandbox's commit");
  assert.match(g(w.repo, "branch", "-r"), new RegExp(`rlocal-${ID}/app-1f2e`), "`git branch -r` shows it");
  const wip = g(w.repo, "rev-parse", `refs/rlocal/${ID}/wip/app-1f2e`);
  assert.equal(g(w.repo, "rev-parse", `${wip}^`), made, "the work in progress is one commit on top");
  assert.equal(g(w.repo, "show", `${wip}:wip.js`), "not committed yet");
  // It can be reviewed and merged with the user's own git, from the ref.
  assert.match(g(w.repo, "diff", "--stat", `main...refs/remotes/rlocal-${ID}/app-1f2e`), /app\.js/);
  // W13: nothing of the user's moved: HEAD, branch, index, status, configuration; no remote; no FETCH_HEAD.
  assert.deepEqual(untouched(w.repo), before);
  assert.equal(g(w.repo, "remote"), "");
  // Nothing new: the next export moves nothing and no bundle travels.
  const again = await exportOnce(w.far, w.repo);
  assert.deepEqual([again.complete, again.bytes, Object.keys(again.updated).length], [true, 0, 0]);
  // The snapshot is replaced, the branch moves forward.
  const next = commit(w, "committed now");
  const third = await exportOnce(w.far, w.repo);
  assert.equal(third.complete, true, third.why);
  assert.equal(g(w.repo, "rev-parse", `refs/remotes/rlocal-${ID}/app-1f2e`), next);
  assert.equal(targetRefs(w.repo, SANDBOX)[`refs/rlocal/${ID}/wip/app-1f2e`], undefined, "nothing in progress: no snapshot");
  // The refs survive what a user runs.
  g(w.repo, "gc", "-q", "--prune=now");
  git(w.repo, ["fetch", "--all", "--prune", "-q"], { allowFailure: true });
  assert.equal(g(w.repo, "rev-parse", `refs/remotes/rlocal-${ID}/app-1f2e`), next);
  assert.deepEqual(forgetRefs(w.repo, SANDBOX).sort(), [`refs/remotes/rlocal-${ID}/app-1f2e`, `refs/rlocal/${ID}/seed`].sort());
});

test("W3: branches named wip, wip/main, old, foo.1 and rlocal/x are all exported beside the snapshots", async () => {
  const w = world("main");
  for (const name of ["wip/main", "old", "foo.1", "rlocal/x", "feature"]) {
    g(w.work, "checkout", "-q", "-b", name, "main");
    edit(w, `${name.replace(/\//g, "-")}.txt`, `${name}\n`);
    commit(w, `on ${name}`);
  }
  edit(w, "progress.txt", "in progress on feature\n");
  assert.equal((await exportOnce(w.far, w.repo)).complete, true);
  g(w.work, "stash", "-q", "-u");
  g(w.work, "checkout", "-q", "wip/main");
  edit(w, "progress.txt", "in progress on wip/main\n");
  const exported = await exportOnce(w.far, w.repo);
  assert.equal(exported.complete, true, exported.why);
  const refs = Object.keys(targetRefs(w.repo, SANDBOX));
  for (const name of ["main", "wip/main", "old", "foo.1", "rlocal/x", "feature"]) assert.ok(refs.includes(`refs/remotes/rlocal-${ID}/${name}`), name);
  assert.ok(refs.includes(`refs/rlocal/${ID}/wip/wip/main`));
});

test("W3: a branch deleted or renamed in the sandbox does not stop export, and its old tip is kept under old/", async () => {
  const cases: Array<{ name: string; before: string[]; change: (w: World) => void; gone: string[]; made: string[] }> = [
    { name: "wip/main deleted and wip created", before: ["wip/main"], change: w => void (g(w.work, "branch", "-q", "-D", "wip/main"), g(w.work, "branch", "-q", "wip", "main")), gone: ["wip/main"], made: ["wip"] },
    { name: "fix renamed to fix/login", before: ["fix"], change: w => void g(w.work, "branch", "-q", "-m", "fix", "fix/login"), gone: ["fix"], made: ["fix/login"] },
    { name: "feat/login renamed to feat", before: ["feat/login"], change: w => void g(w.work, "branch", "-q", "-m", "feat/login", "feat"), gone: ["feat/login"], made: ["feat"] },
    { name: "a branch deleted with nothing in its place", before: ["doomed"], change: w => void g(w.work, "branch", "-q", "-D", "doomed"), gone: ["doomed"], made: [] },
  ];
  for (const each of cases) {
    const w = world("main");
    const tips: Record<string, string> = {};
    for (const name of each.before) {
      g(w.work, "checkout", "-q", "-b", name, "main");
      edit(w, "file.txt", `${name}\n`);
      tips[name] = commit(w, `on ${name}`);
      g(w.work, "checkout", "-q", "main");
    }
    assert.equal((await exportOnce(w.far, w.repo)).complete, true, each.name);
    each.change(w);
    w.far.generation += 1;
    const exported = await exportOnce(w.far, w.repo);
    assert.equal(exported.complete, true, `${each.name}: ${exported.why}`);
    const refs = targetRefs(w.repo, SANDBOX);
    for (const name of each.gone) {
      assert.equal(refs[`refs/remotes/rlocal-${ID}/${name}`], undefined, `${each.name}: ${name} is no longer listed as a branch`);
      assert.equal(refs[`refs/rlocal/${ID}/old/${exported.generation}/${name}`], tips[name], `${each.name}: its tip is kept under old/${exported.generation}/`);
    }
    for (const name of each.made) assert.ok(refs[`refs/remotes/rlocal-${ID}/${name}`], `${each.name}: ${name} was created`);
  }
});

test("W3: a branch the sandbox rewrote is never force-updated: its earlier tip is kept under old/, twice at one generation included", async () => {
  const w = world("main");
  edit(w, "a.txt", "one\n");
  const first = commit(w, "one");
  assert.equal((await exportOnce(w.far, w.repo)).complete, true);
  g(w.work, "commit", "-q", "--amend", "-m", "one, amended");
  const second = g(w.work, "rev-parse", "HEAD");
  const exported = await exportOnce(w.far, w.repo);
  assert.equal(exported.complete, true, exported.why);
  g(w.work, "commit", "-q", "--amend", "-m", "one, amended again");
  assert.equal((await exportOnce(w.far, w.repo)).complete, true);
  const refs = targetRefs(w.repo, SANDBOX);
  assert.equal(refs[`refs/remotes/rlocal-${ID}/main`], g(w.work, "rev-parse", "HEAD"));
  assert.equal(refs[`refs/rlocal/${ID}/old/${exported.generation}/main`], first);
  assert.equal(refs[`refs/rlocal/${ID}/old/${exported.generation}.1/main`], second);
});

test("W3: a client killed at any step of an export leaves the target a complete earlier or later state, and the next export carries on", async () => {
  const steps = ["listed", "downloaded", "moved", "fetched"] as const;
  // Ten kills at each of the four steps here; the design's hundred rounds (W3) are run with RLOCAL_W3_ROUNDS=100
  // (2 to 3 minutes on a busy machine: passed twice on 2026-12-05, docs/speed/sandbox.md section 11).
  const ROUNDS = Number(process.env.RLOCAL_W3_ROUNDS) || 40;
  const w = world("main");
  g(w.work, "checkout", "-q", "-b", "side", "main");
  g(w.work, "branch", "-q", "other", "main");
  let other = "other";
  for (let round = 0; round < ROUNDS; round += 1) {
    // Something of every kind each round: a commit, a rename of the other branch, work in progress.
    edit(w, "a.txt", `round ${round}\n`);
    commit(w, `round ${round}`);
    if (round % 3 === 0) {
      const to = other === "other" ? "other/deep" : "other";
      g(w.work, "branch", "-q", "-M", other, to);
      other = to;
    }
    edit(w, "b.txt", `in progress ${round}\n`);
    const before = JSON.stringify(targetRefs(w.repo, SANDBOX));
    const at = steps[round % steps.length]!;
    await assert.rejects(
      exportOnce(w.far, w.repo, {
        afterStep: step => {
          if (step === at) throw Object.assign(new Error("killed"), { killed: true });
        },
      }).then(result => {
        if (result.why === "killed") throw new Error("killed");
      }),
    );
    assert.ok(sound(w.repo), `round ${round}, killed after "${at}": every ref still resolves with its history`);
    if (at === "listed" || at === "downloaded") assert.equal(JSON.stringify(targetRefs(w.repo, SANDBOX)), before, "nothing changed before the first transaction");
    const next = await exportOnce(w.far, w.repo);
    assert.equal(next.complete, true, `round ${round} after "${at}": ${next.why}`);
    assert.equal(targetRefs(w.repo, SANDBOX)[`refs/remotes/rlocal-${ID}/side`], g(w.work, "rev-parse", "side"));
  }
});

test("W3: a bundle that did not arrive whole changes nothing in the target", async () => {
  const w = world("main");
  edit(w, "a.txt", "one\n");
  commit(w, "one");
  const before = JSON.stringify(targetRefs(w.repo, SANDBOX));
  w.far.corrupt = true;
  const bad = await exportOnce(w.far, w.repo);
  assert.equal(bad.complete, false);
  assert.match(bad.why ?? "", /SHA-256 differs/);
  assert.equal(JSON.stringify(targetRefs(w.repo, SANDBOX)), before);
  w.far.corrupt = false;
  assert.equal((await exportOnce(w.far, w.repo)).complete, true);
});

test("W3: two clients on one target: one exporter; a lock left by a dead process is taken over", async () => {
  const w = world("main");
  edit(w, "a.txt", "one\n");
  commit(w, "one");
  const other = spawn("sleep", ["30"]);
  try {
    const lock = join(w.repo, ".git", "rlocal-export.lock");
    writeFileSync(lock, `${other.pid}\n`);
    assert.equal(exportLock(w.repo), undefined, "a live process holds it");
    const second = await exportOnce(w.far, w.repo);
    assert.equal(second.complete, false);
    assert.match(second.why ?? "", /another process on this machine is exporting/);
    assert.equal(targetRefs(w.repo, SANDBOX)[`refs/remotes/rlocal-${ID}/main`], undefined, "the one that is not the exporter changed nothing");
    process.kill(other.pid!, "SIGKILL");
    await new Promise(resolve => other.on("exit", resolve));
    const taken = await exportOnce(w.far, w.repo);
    assert.equal(taken.complete, true, taken.why);
    assert.equal(existsSync(lock), false, "released when the export is done");
  } finally {
    try {
      process.kill(other.pid!, "SIGKILL");
    } catch {}
  }
});

test("W5: an untracked secret-named file created in the sandbox is in no exported object, and is named", async () => {
  const w = world("main");
  edit(w, ".env", "TOKEN=sk-sandbox-secret\n");
  edit(w, "code.js", "ok\n");
  const exported = await exportOnce(w.far, w.repo);
  assert.equal(exported.complete, true, exported.why);
  assert.deepEqual(exported.leftOut, [".env"]);
  const objects = spawnSync("sh", ["-c", `git for-each-ref --format='%(objectname)' refs/remotes/rlocal-${ID} refs/rlocal/${ID} | git rev-list --objects --stdin | cut -d' ' -f1 | git cat-file --batch`], { cwd: w.repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
  assert.ok(objects.includes("ok\n") && !objects.includes("sk-sandbox-secret"));
});

test("F13: a sandbox never holds code that exists nowhere else: unpushed work is kept. Destroy may discard only after the export is verified complete and quiet", async () => {
  // Verified: closed, exported, asked again, nothing moved.
  const w = world("main");
  edit(w, "a.txt", "work\n");
  commit(w, "work");
  edit(w, "b.txt", "in progress\n");
  const safe = await exportForDestroy(w.far, w.repo);
  assert.deepEqual([safe.verified, safe.complete, w.far.closed], [true, true, true], safe.why);
  assert.equal(targetRefs(w.repo, SANDBOX)[`refs/remotes/rlocal-${ID}/main`], g(w.work, "rev-parse", "HEAD"));

  // A native write after the final snapshot (a door-A agent, a terminal): not verified, so no discard.
  const racing = world("main");
  edit(racing, "a.txt", "work\n");
  const snapshotOnce = racing.far.snapshot.bind(racing.far);
  let calls = 0;
  racing.far.snapshot = async () => {
    calls += 1;
    if (calls === 2) edit(racing, "late.txt", "written straight to the disk after the final snapshot\n");
    return snapshotOnce();
  };
  const unsafe = await exportForDestroy(racing.far, racing.repo);
  assert.equal(unsafe.verified, false);
  assert.match(unsafe.why ?? "", /changed in the sandbox after its final snapshot/);

  // A sandbox that cannot be reached, and an export that cannot complete: not verified.
  const dead = world("main");
  dead.far.close = async () => {
    throw new Error("no route to the sandbox");
  };
  assert.equal((await exportForDestroy(dead.far, dead.repo)).verified, false);
  const broken = world("main");
  edit(broken, "a.txt", "work\n");
  broken.far.corrupt = true;
  assert.equal((await exportForDestroy(broken.far, broken.repo)).verified, false);
});

test("an attached client exports after each generation, the latest winning, until it is stopped", async () => {
  const w = world("main");
  let wake: (() => void) | undefined;
  const seen: number[] = [];
  const attached = attachExporter(
    w.far,
    w.repo,
    after => new Promise<number>(resolve => {
      const look = () => (w.far.generation > after ? resolve(w.far.generation) : void (wake = look));
      look();
    }),
    exported => void seen.push(exported.generation),
  );
  const until = async (done: () => boolean) => {
    for (let waited = 0; !done() && waited < 5000; waited += 20) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(done());
  };
  await until(() => seen.length === 1);
  edit(w, "a.txt", "one\n");
  edit(w, "a.txt", "two\n");
  edit(w, "a.txt", "three\n");
  wake?.();
  await until(() => seen.at(-1) === 4);
  assert.equal(g(w.repo, "show", `refs/rlocal/${ID}/wip/main:a.txt`), "three");
  assert.ok(seen.length <= 3, "three edits in a burst are not three queued exports");
  const stopping = attached.stop();
  wake?.();
  await stopping;
  rmSync(w.work, { recursive: true, force: true });
});

test("sandboxExport as a library call leaves the process's held connections open (a caller's requests are still on them)", async () => {
  const { sandboxExport } = await import("../src/sandbox.ts");
  const { connectionTo, disconnectAll } = await import("../src/connection.ts");
  const w = world();
  const stateDir = scratch("state");
  const saved = { id: SANDBOX, name: "app-1f2e", project: "p", environment: "e" };
  for (const name of ["sandbox.json", "sandbox.raildev.json"]) writeFileSync(join(stateDir, name), JSON.stringify(saved));
  // The connection a tool server holds to this sandbox (or to any other) while it exports. Nothing is opened: a
  // connection opens its stream at its first request.
  const target = { sandboxId: SANDBOX, environmentId: "e", projectDir: "/work/app" };
  const held = connectionTo(target);
  try {
    edit(w, "a.txt", "work\n");
    commit(w, "work in the sandbox");
    const exported = await sandboxExport({ state: { dir: stateDir }, plan: { slug: "app" }, evaluated: { root: w.repo } } as never, {}, () => w.far);
    assert.equal(exported.complete, true, exported.why);
    assert.equal(connectionTo(target), held, "the held connection is still the one registered: the export did not close it");
  } finally {
    disconnectAll();
  }
  assert.notEqual(connectionTo(target), held, "the test's premise: disconnectAll is what would have replaced it");
  disconnectAll();
});
