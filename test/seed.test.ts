import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { UNCOMMITTED_AT_SEED, dropSeedRefs, git, id8, inheritSeedScript, keepSeedRef, makeSeed, seedRecordScript, seedScript, seedable, seededRef } from "../src/seed.ts";

// Offline. Code in (docs/design/workspace.md 3.1): the seed of a sandbox's workspace, made from a checkout and
// unpacked by the script the sandbox runs, here in a scratch directory with this machine's git and sh.

const scratch = (name: string): string => realpathSync(mkdtempSync(join(tmpdir(), `rlocal-${name}-`)));
const g = (cwd: string, ...args: string[]): string => git(cwd, args, { env: { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).out;

/** A checkout with two commits, a hook that fails, and work in progress of every kind. */
function checkout(): string {
  const root = scratch("checkout");
  g(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, ".gitignore"), "node_modules\ndist/\n");
  writeFileSync(join(root, "app.js"), "console.log(1)\n");
  writeFileSync(join(root, "gone.js"), "to be deleted\n");
  g(root, "add", "-A");
  g(root, "commit", "-q", "-m", "first");
  writeFileSync(join(root, "lib.js"), "export const a = 1\n");
  g(root, "add", "-A");
  g(root, "commit", "-q", "-m", "second");
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  writeFileSync(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho hook ran > hook-ran\nexit 1\n");
  chmodSync(join(root, ".git", "hooks", "pre-commit"), 0o755);
  return root;
}
function dirty(root: string): void {
  writeFileSync(join(root, "app.js"), "console.log(2)\n"); // modified, not staged
  writeFileSync(join(root, "new.js"), "untracked\n"); // untracked
  rmSync(join(root, "gone.js")); // deleted
  writeFileSync(join(root, "staged.js"), "staged\n");
  g(root, "add", "staged.js"); // staged
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "x.js"), "ignored\n");
  mkdirSync(join(root, ".railway", "local"), { recursive: true });
  writeFileSync(join(root, ".railway", "local", "state.json"), "{}\n"); // rlocal's own state: never part of the project
}
const say = (words: string): string => `printf 'SAY %s\\n' "${words}"`;
const sh = (script: string): { status: number; out: string } => {
  const ran = spawnSync("sh", ["-c", script], { encoding: "utf8" });
  return { status: ran.status ?? 1, out: `${ran.stdout}${ran.stderr}` };
};
const SANDBOX = "0a1b2c3d-1111-2222-3333-444455556666";

test("the workspace is cloned into the sandbox at a known commit: the seed is the history of the user's commit, fetched and checked out on the sandbox's branch", () => {
  const root = checkout();
  const seed = makeSeed(root);
  assert.equal(seed.uncommitted, false);
  assert.equal(seed.start, seed.head);
  assert.equal(seed.head, g(root, "rev-parse", "HEAD"));
  assert.equal(seed.commits, 2);
  assert.equal(seed.branch, "main");
  const box = scratch("box");
  const projectDir = join(box, "work", "app");
  const ran = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "app-1f2e", say, seed, bundlePath: seed.file }));
  assert.equal(ran.status, 0, ran.out);
  assert.match(ran.out, new RegExp(`SAY seed done ${seed.head}`));
  assert.equal(g(projectDir, "rev-parse", "HEAD"), seed.head, "the workspace is at the user's commit");
  assert.equal(g(projectDir, "symbolic-ref", "--short", "HEAD"), "app-1f2e", "on the branch named for the sandbox");
  assert.equal(g(projectDir, "rev-parse", "refs/remotes/host/main"), seed.head, "the user's branch is there as host/main");
  assert.equal(g(projectDir, "rev-list", "--count", "HEAD"), "2", "with its history");
  assert.equal(g(projectDir, "status", "--porcelain"), "", "and a clean tree");
  assert.equal(g(projectDir, "rev-parse", seededRef(SANDBOX)), seed.head);
  // Once the sandbox exists, the user's repository keeps what it started from under the sandbox's own name, and nothing else.
  assert.equal(keepSeedRef(root, seed, SANDBOX), `refs/rlocal/${id8(SANDBOX)}/seed`);
  assert.equal(g(root, "for-each-ref", "--format=%(refname)", "refs/rlocal/"), `refs/rlocal/${id8(SANDBOX)}/seed`);
  seed.dispose();
});

test("the user's uncommitted work is carried in once, as one labelled commit on top; their HEAD, index, status and hooks are untouched", () => {
  const root = checkout();
  dirty(root);
  const before = { head: g(root, "rev-parse", "HEAD"), status: g(root, "status", "--porcelain"), index: readFileSync(join(root, ".git", "index")), config: readFileSync(join(root, ".git", "config"), "utf8") };
  const seed = makeSeed(root);
  assert.equal(seed.uncommitted, true);
  assert.notEqual(seed.start, seed.head);
  assert.equal(g(root, "log", "-1", "--format=%s", seed.start), UNCOMMITTED_AT_SEED);
  assert.equal(g(root, "rev-parse", `${seed.start}^`), seed.head, "one commit, whose parent is the user's HEAD");
  assert.deepEqual({ head: g(root, "rev-parse", "HEAD"), status: g(root, "status", "--porcelain"), config: readFileSync(join(root, ".git", "config"), "utf8") }, { head: before.head, status: before.status, config: before.config });
  assert.ok(readFileSync(join(root, ".git", "index")).equals(before.index), "the index is byte-identical");
  assert.equal(existsSync(join(root, "hook-ran")), false, "no hook ran");

  const projectDir = join(scratch("box"), "work", "app");
  const ran = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "app-1f2e", say, seed, bundlePath: seed.file }));
  assert.equal(ran.status, 0, ran.out);
  assert.equal(readFileSync(join(projectDir, "app.js"), "utf8"), "console.log(2)\n", "the modification");
  assert.equal(readFileSync(join(projectDir, "new.js"), "utf8"), "untracked\n", "the untracked file");
  assert.equal(readFileSync(join(projectDir, "staged.js"), "utf8"), "staged\n", "the staged file");
  assert.equal(existsSync(join(projectDir, "gone.js")), false, "the deletion");
  assert.equal(existsSync(join(projectDir, "node_modules")), false, "ignored files are not carried");
  assert.equal(existsSync(join(projectDir, ".railway", "local", "state.json")), false, "rlocal's own state is not carried");
  assert.equal(g(projectDir, "log", "-1", "--format=%s"), UNCOMMITTED_AT_SEED);
  assert.equal(g(projectDir, "rev-parse", "refs/remotes/host/main"), seed.head, "host/main is the user's real commit, apart from the labelled one");
  seed.dispose();
});

test("W5: an untracked secret-named file is in no seed commit and is named; a committed one and a test certificate travel", () => {
  const root = checkout();
  writeFileSync(join(root, ".env.committed.example"), "A=1\n");
  writeFileSync(join(root, "tracked.env"), "TRACKED=deliberately\n");
  g(root, "add", "-A");
  g(root, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "a secret-named file committed on purpose");
  writeFileSync(join(root, ".env"), "API_KEY=sk-live-do-not-send\n");
  mkdirSync(join(root, "certs"));
  writeFileSync(join(root, "certs", "server.key"), "-----BEGIN PRIVATE KEY-----\nMIIsecret\n-----END PRIVATE KEY-----\n");
  writeFileSync(join(root, "certs", "test.pem"), "-----BEGIN CERTIFICATE-----\nMIIpublic\n-----END CERTIFICATE-----\n");
  const seed = makeSeed(root);
  assert.deepEqual(seed.leftOut, [".env", "certs/server.key"], "named");
  const files = g(root, "ls-tree", "-r", "--name-only", seed.start).split("\n");
  assert.ok(!files.includes(".env") && !files.includes("certs/server.key"), "in no commit of the seed");
  assert.ok(files.includes("certs/test.pem"), "a certificate is not a secret");
  assert.ok(files.includes("tracked.env"), "a file the user committed is a commit like any other");
  // No object of the bundle holds the secret's bytes.
  const box = scratch("box");
  const projectDir = join(box, "work", "app");
  assert.equal(sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "b", say, seed, bundlePath: seed.file })).status, 0);
  const objects = spawnSync("sh", ["-c", `cd ${projectDir} && git rev-list --objects --all | cut -d' ' -f1 | git cat-file --batch`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
  assert.ok(!objects.includes("sk-live-do-not-send") && !objects.includes("MIIsecret"));
  seed.dispose();
});

test("W1: a sandbox is seeded once: a second seed changes nothing, and a sandbox that holds no seed says so", () => {
  const root = checkout();
  const seed = makeSeed(root);
  const projectDir = join(scratch("box"), "work", "app");
  // Asked without a bundle, an unseeded sandbox says `stale seed` and exits 46: the caller sends one.
  const unseeded = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "b", say }));
  assert.equal(unseeded.status, 46);
  assert.match(unseeded.out, /SAY stale seed/);
  assert.equal(sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "b", say, seed, bundlePath: seed.file })).status, 0);
  // Work in the sandbox since: a commit and an uncommitted change.
  writeFileSync(join(projectDir, "work.js"), "work in the sandbox\n");
  g(projectDir, "add", "-A");
  g(projectDir, "commit", "-q", "-m", "sandbox work");
  writeFileSync(join(projectDir, "app.js"), "uncommitted in the sandbox\n");
  const head = g(projectDir, "rev-parse", "HEAD");
  // The user's tree moved on and a new seed arrives: the workspace is not overwritten.
  writeFileSync(join(root, "app.js"), "moved on locally\n");
  const later = makeSeed(root);
  copyFileSync(later.file, seed.file);
  const again = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "b", say, seed: later, bundlePath: seed.file }));
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, new RegExp(`SAY seed held ${head}`));
  assert.equal(g(projectDir, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(projectDir, "app.js"), "utf8"), "uncommitted in the sandbox\n");
  // A copy of the disk is another sandbox. Asked as if it were an original, it is refused and nothing is overwritten;
  // brought up as the copy it is, it inherits the seed under its own id and is then never seeded.
  const COPY = "ffffffff-0000-0000-0000-000000000000";
  const asOriginal = sh(seedScript({ projectDir, sandboxId: COPY, branch: "b", say }));
  assert.equal(asOriginal.status, 47);
  assert.match(asOriginal.out, /never made ready as its own; nothing was overwritten/);
  const asCopy = sh(inheritSeedScript({ projectDir, sandboxId: COPY, say }));
  assert.equal(asCopy.status, 0, asCopy.out);
  assert.match(asCopy.out, new RegExp(`SAY seed held ${head}`));
  assert.match(sh(seedScript({ projectDir, sandboxId: COPY, branch: "b", say })).out, /SAY seed held/);
  assert.equal(readFileSync(join(projectDir, "app.js"), "utf8"), "uncommitted in the sandbox\n");
  assert.equal(sh(inheritSeedScript({ projectDir: join(scratch("box"), "nothing"), sandboxId: COPY, say })).status, 47);
  dropSeedRefs(root, later.refs);
  later.dispose();
  seed.dispose();
});

test("a seed that did not arrive whole is refused and nothing is checked out: a wrong checksum, and a truncated bundle that passes `git bundle verify`", () => {
  const root = checkout();
  const seed = makeSeed(root);
  const projectDir = join(scratch("box"), "work", "app");
  const size = readFileSync(seed.file).length;
  truncateSync(seed.file, size - 40);
  const wrong = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "b", say, seed, bundlePath: seed.file }));
  assert.equal(wrong.status, 47);
  assert.match(wrong.out, /SAY failed the seed bundle that arrived is not the one that was sent/);
  assert.equal(existsSync(join(projectDir, "app.js")), false);
  // Even told the truncated file's own checksum, the fetch refuses it and no ref says "seeded".
  const sum = spawnSync("sh", ["-c", `sha256sum < ${seed.file} | cut -d' ' -f1`], { encoding: "utf8" }).stdout.trim();
  const cut = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "b", say, seed: { ...seed, sha256: sum }, bundlePath: seed.file }));
  assert.equal(cut.status, 47, cut.out);
  assert.equal(existsSync(join(projectDir, "app.js")), false);
  assert.equal(sh(`git -C ${projectDir} rev-parse -q --verify ${seededRef(SANDBOX)}`).status !== 0, true);
  dropSeedRefs(root, seed.refs);
  assert.equal(g(root, "for-each-ref", "refs/rlocal/"), "", "a seed whose sandbox never came to be leaves no ref behind");
  seed.dispose();
});

test("a start from a template's disk: the tree becomes the seed's, built output and rlocal's state survive, and they are in no later snapshot", () => {
  const root = checkout();
  const seed = makeSeed(root);
  const projectDir = join(scratch("box"), "work", "app");
  // The template's disk: an older workspace of the same project, with what a bring-up left there.
  mkdirSync(projectDir, { recursive: true });
  g(projectDir, "init", "-q", "-b", "older");
  writeFileSync(join(projectDir, "app.js"), "the template's older code\n");
  writeFileSync(join(projectDir, "stale.js"), "a file the seed does not have\n");
  g(projectDir, "add", "-A");
  g(projectDir, "commit", "-q", "-m", "template");
  writeFileSync(join(projectDir, "left-uncommitted.js"), "someone's leftover\n");
  mkdirSync(join(projectDir, ".railway", "local"), { recursive: true });
  writeFileSync(join(projectDir, ".railway", "local", "secrets.json"), "{\"db\":\"generated\"}\n");
  mkdirSync(join(projectDir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(projectDir, "node_modules", "dep", "index.js"), "built\n");
  const ran = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "app-9z", say, seed, bundlePath: seed.file }));
  assert.equal(ran.status, 0, ran.out);
  assert.equal(readFileSync(join(projectDir, "app.js"), "utf8"), "console.log(1)\n");
  assert.equal(existsSync(join(projectDir, "stale.js")), false);
  assert.equal(existsSync(join(projectDir, "left-uncommitted.js")), false);
  assert.equal(readFileSync(join(projectDir, ".railway", "local", "secrets.json"), "utf8"), "{\"db\":\"generated\"}\n", "rlocal's state in the sandbox survives");
  assert.equal(existsSync(join(projectDir, "node_modules", "dep", "index.js")), true, "installed dependencies survive");
  assert.equal(g(projectDir, "status", "--porcelain"), "", "and neither shows as work in progress");
  seed.dispose();
});

test("a checkout a sandbox cannot be seeded from is refused before anything is created, with what to do", () => {
  const plain = scratch("plain");
  assert.throws(() => seedable(plain), /not a git repository[\s\S]*git init/);
  const empty = scratch("empty");
  g(empty, "init", "-q");
  assert.throws(() => seedable(empty), /no commit yet/);
  const root = checkout();
  mkdirSync(join(root, "sub"));
  assert.throws(() => seedable(join(root, "sub")), /directory sub\/ of a larger git repository[\s\S]*run from the repository's top\.$/);
  // Decision no-workspace-means-refused: each of the four says what to do within the one model; none offers a way to
  // run without the workspace (the old path's switch is named in none of them).
  const said = [plain, empty, join(root, "sub")].map(dir => { try { seedable(dir); return ""; } catch (error) { return (error as Error).message; } });
  for (const words of said) {
    assert.ok(words.length > 0);
    assert.doesNotMatch(words, /RLOCAL_WORKSPACE|without the workspace|old path/);
  }
  const shallow = scratch("shallow");
  spawnSync("git", ["clone", "-q", "--depth", "1", `file://${root}`, shallow]);
  assert.throws(() => seedable(shallow), error => /shallow clone[\s\S]*git fetch --unshallow/.test((error as Error).message) && !/RLOCAL_WORKSPACE/.test((error as Error).message));
  // The daemon's own "not ready" sentence (src/cli.ts) offers no way round it either.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /so the project is not ready for the workspace tools\. Run rlocal up again: it starts the daemon if none runs and waits for its answer\.`\)/);
  assert.doesNotMatch(cli, /RLOCAL_WORKSPACE= \(unset\)/);
});

test("resume from exported refs alone: the branch's commit is seeded and the work in progress comes back as uncommitted changes, deletions and new files included", () => {
  const root = checkout();
  // What an earlier sandbox exported: a commit, and a snapshot of work in progress on top of it.
  const commit = g(root, "rev-parse", "HEAD");
  const index = { GIT_INDEX_FILE: join(scratch("idx"), "index"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  git(root, ["read-tree", "HEAD"], { env: index });
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: "new in the sandbox\n" }).out;
  const changed = git(root, ["hash-object", "-w", "--stdin"], { input: "console.log('changed in the sandbox')\n" }).out;
  git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},fresh.js`, "--cacheinfo", `100644,${changed},app.js`, "--force-remove", "gone.js"], { env: index });
  const wip = git(root, ["commit-tree", git(root, ["write-tree"], { env: index }).out, "-p", commit, "-m", "rlocal: work in progress"], { env: index }).out;
  const seed = makeSeed(root, { commit, branch: "app-1f2e", wip });
  const projectDir = join(scratch("box"), "work", "app");
  const ran = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "app-1f2e", say, seed, bundlePath: seed.file }));
  assert.equal(ran.status, 0, ran.out);
  assert.equal(g(projectDir, "rev-parse", "HEAD"), commit, "HEAD is the exported commit, not the snapshot");
  assert.equal(readFileSync(join(projectDir, "app.js"), "utf8"), "console.log('changed in the sandbox')\n");
  assert.equal(readFileSync(join(projectDir, "fresh.js"), "utf8"), "new in the sandbox\n");
  assert.equal(existsSync(join(projectDir, "gone.js")), false);
  assert.deepEqual(g(projectDir, "status", "--porcelain").split("\n").map(line => line.trim()).sort(), ["?? fresh.js", "D gone.js", "M app.js"]);
  keepSeedRef(root, seed, SANDBOX);
  assert.equal(g(root, "for-each-ref", "--format=%(refname)", "refs/rlocal/"), `refs/rlocal/${id8(SANDBOX)}/seed`);
  seed.dispose();
});

// ---- a disk that came with another sandbox's repository (a template's), sound or not --------------------------

/** A workspace as sandbox A left it on a disk a template was taken from: seeded, a branch of A's name, a snapshot ref, A's mark. */
function templateDisk(): { projectDir: string; first: string } {
  const first = checkout();
  const projectDir = join(scratch("disk"), "work", "app");
  const seed = makeSeed(first);
  const A = "aaaaaaaa-1111-2222-3333-444455556666";
  assert.equal(sh(seedScript({ projectDir, sandboxId: A, branch: "app-a4a1", say, seed, bundlePath: seed.file })).status, 0);
  seed.dispose();
  writeFileSync(join(projectDir, "only-in-a.js"), "work of the earlier sandbox\n");
  g(projectDir, "add", "-A");
  g(projectDir, "commit", "-q", "-m", "a's own commit");
  g(projectDir, "update-ref", "refs/rlocal/wip/app-a4a1", "HEAD");
  mkdirSync(join(projectDir, "node_modules"), { recursive: true });
  writeFileSync(join(projectDir, "node_modules", "cache.js"), "what a template is for\n");
  return { projectDir, first };
}
/** Another checkout of the same project, further on, seeding a NEW sandbox onto that disk. */
function seedOnto(projectDir: string, first: string) {
  const second = scratch("second");
  spawnSync("git", ["clone", "-q", first, second]);
  writeFileSync(join(second, "later.js"), "a later commit\n");
  g(second, "add", "-A");
  g(second, "commit", "-q", "-m", "third");
  const seed = makeSeed(second);
  const ran = sh(seedScript({ projectDir, sandboxId: SANDBOX, branch: "app-1f2e", say, seed, bundlePath: seed.file }));
  seed.dispose();
  return { ran, head: g(second, "rev-parse", "HEAD") };
}
const refsOf = (dir: string): string[] => g(dir, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort();

test("a template's disk, taken while the earlier sandbox wrote a snapshot (a ref whose object the copy does not hold): the seed applies, and nothing of the earlier sandbox's refs is kept", () => {
  const { projectDir, first } = templateDisk();
  // The state found live on raildev: refs/rlocal/wip/<old name> names an object that is not on the disk.
  writeFileSync(join(projectDir, ".git", "refs", "rlocal", "wip", "app-a4a1"), "0123456789abcdef0123456789abcdef01234567\n");
  // What git does with that, untouched: every fetch is refused (this is the failure that was seen).
  const plain = spawnSync("git", ["-C", projectDir, "fetch", "-q", first, "+refs/heads/main:refs/remotes/host/probe"], { encoding: "utf8" });
  assert.notEqual(plain.status, 0);
  assert.match(plain.stderr, /bad object refs\/rlocal\/wip\/app-a4a1/);
  const { ran, head } = seedOnto(projectDir, first);
  assert.equal(ran.status, 0, ran.out);
  assert.match(ran.out, /SAY seed done /);
  assert.doesNotMatch(ran.out, /seed anew/, "the earlier repository's objects were sound: it is kept as a cache");
  assert.match(ran.out, /SAY seed-over [4-9]\b/, "it says how many refs the repository it found had (the earlier sandbox's branch, host ref, snapshot and mark, at least)");
  assert.equal(g(projectDir, "rev-parse", "HEAD"), head);
  assert.equal(g(projectDir, "symbolic-ref", "--short", "HEAD"), "app-1f2e");
  assert.deepEqual(refsOf(projectDir), ["refs/heads/app-1f2e", "refs/remotes/host/main", seededRef(SANDBOX)].sort());
  assert.equal(existsSync(join(projectDir, "only-in-a.js")), false, "the earlier sandbox's file is not in this one's tree");
  assert.equal(existsSync(join(projectDir, "node_modules", "cache.js")), true, "what is ignored (the template's caches) stays");
  assert.equal(g(projectDir, "status", "--porcelain"), "");
  assert.equal(spawnSync("git", ["-C", projectDir, "fsck", "--connectivity-only"], { encoding: "utf8" }).status, 0);
});

test("a template's disk whose objects are not sound (empty files where the copy caught a write): the seed goes into a repository made new, complete from the bundle alone", () => {
  const { projectDir, first } = templateDisk();
  // An object the bundle also holds (the first checkout's HEAD commit), present on the disk as an empty file.
  const commit = g(first, "rev-parse", "HEAD");
  const loose = join(projectDir, ".git", "objects", commit.slice(0, 2), commit.slice(2));
  spawnSync("git", ["-C", projectDir, "unpack-objects"], { input: spawnSync("git", ["-C", projectDir, "pack-objects", "--stdout", "--all"], { input: `${commit}\n` }).stdout });
  for (const pack of spawnSync("sh", ["-c", `ls ${join(projectDir, ".git", "objects", "pack")}/* 2>/dev/null`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)) rmSync(pack, { force: true });
  mkdirSync(join(loose, ".."), { recursive: true });
  rmSync(loose, { force: true });
  writeFileSync(loose, "");
  const { ran, head } = seedOnto(projectDir, first);
  assert.equal(ran.status, 0, ran.out);
  assert.match(ran.out, /SAY seed anew/);
  assert.match(ran.out, /SAY seed done /);
  assert.equal(g(projectDir, "rev-parse", "HEAD"), head);
  assert.deepEqual(refsOf(projectDir), ["refs/heads/app-1f2e", "refs/remotes/host/main", seededRef(SANDBOX)].sort());
  assert.equal(spawnSync("git", ["-C", projectDir, "fsck", "--full"], { encoding: "utf8" }).status, 0);
  assert.equal(existsSync(join(projectDir, "node_modules", "cache.js")), true);
});

test("a copy's seed record is made its own: the new sandbox's id, name, branch and idle timeout, with what it was seeded from kept", () => {
  const dir = scratch("record");
  const file = join(dir, "seed.json");
  const first = { kind: "rlocal.seed", sandbox: "aaaa", name: "app-1f2e", branch: "app-1f2e", projectDir: "/work/app", idleTimeoutMinutes: 1, head: "abc", target: { kind: "checkout", host: "laptop", path: "/code/app" } };
  writeFileSync(file, JSON.stringify(first));
  // A resume into a new sandbox created with a 2 minute idle timeout (the linger is read from here: src/alive.ts).
  assert.equal(sh(seedRecordScript(file, { sandbox: "bbbb", name: "app-1f2e", branch: "app-1f2e", idleTimeoutMinutes: 2 })).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ...first, sandbox: "bbbb", idleTimeoutMinutes: 2 });
  // A fork: its own name and branch; no idle timeout given leaves the one that is there.
  assert.equal(sh(seedRecordScript(file, { sandbox: "cccc", name: "app-1f2e-one", branch: "app-1f2e-one" })).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ...first, sandbox: "cccc", name: "app-1f2e-one", branch: "app-1f2e-one", idleTimeoutMinutes: 2 });
  // A resume of a sandbox that is gone says which one it carries on; a fork of THAT sandbox does not carry the word.
  assert.equal(sh(seedRecordScript(file, { sandbox: "eeee", name: "app-1f2e", branch: "app-1f2e", continues: "aaaa" })).status, 0);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).continues, "aaaa");
  assert.equal(sh(seedRecordScript(file, { sandbox: "ffff", name: "app-1f2e-one", branch: "app-1f2e-one" })).status, 0);
  assert.equal("continues" in JSON.parse(readFileSync(file, "utf8")), false);
  // A name with a quote in it does not break out of the command.
  assert.equal(sh(seedRecordScript(file, { sandbox: "dddd", name: "it's", branch: "b" })).status, 0);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).name, "it's");
  // No record on the disk (not seeded on this path): nothing is made up.
  assert.equal(sh(seedRecordScript(join(dir, "none.json"), { sandbox: "x", branch: "b" })).status, 0);
  assert.equal(existsSync(join(dir, "none.json")), false);
});
