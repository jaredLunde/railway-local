import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neverPart, secretFile } from "./sync.ts";

// Code in: how a sandbox's workspace gets its code (docs/design/workspace.md 3.1).
//
// The workspace in a sandbox is a real git repository. It is SEEDED once, at create, from the user's checkout: a git
// bundle of the history of the commit they are on, and, when their tree has changes that are not committed, those
// changes as ONE separate commit on top, labelled, so that nothing later mistakes it for a commit the user made. The
// bundle travels through the Files API with its SHA-256; in the sandbox it is checked, fetched and checked out. No
// clone URL and no git sign-in is needed there. After the seed nothing outside overwrites the working tree.
//
// Everything here runs on the user's machine and leaves the user's HEAD, index, working tree and configuration as
// they were: the uncommitted commit is built with an index of its own and `git commit-tree` (no hook runs, nothing is
// staged), and the only thing added to the repository is refs under `refs/rlocal/`, a namespace no branch can enter.
//
// An untracked file that by its name holds secrets is NOT made into a commit (the rule the old upload applied,
// `secretFile` in src/sync.ts): it is left out and named. A file the user committed is a commit like any other.

/** The message of the commit that carries what was uncommitted in the user's tree when the sandbox was seeded. */
export const UNCOMMITTED_AT_SEED = "rlocal: uncommitted at seed";

export interface Seed {
  /** The bundle file, on this machine, until `dispose`. */
  file: string;
  bytes: number;
  sha256: string;
  /** A name for this seed alone: its refs here and its file in the sandbox carry it, so two seeds never meet. */
  nonce: string;
  /** The commit the user's HEAD was at. */
  head: string;
  /** The commit the work branch starts from: `head`, or the uncommitted-at-seed commit on top of it. */
  start: string;
  /** True when `start` is the labelled commit of uncommitted changes. */
  uncommitted: boolean;
  /** The branch the user was on ("" when HEAD is detached). */
  branch: string;
  /** Commits in the bundle. */
  commits: number;
  /** Untracked files left out because their names say they hold secrets. Named in every result; never sent. */
  leftOut: string[];
  /** Submodule paths the superproject records: not carried yet (design build step 8). */
  submodules: string[];
  /** The refs this seed made in the user's repository, to move or delete once the sandbox exists or does not. */
  refs: { base: string; work: string; restore?: string };
  ms: number;
  dispose(): void;
}

const IDENTITY = { GIT_AUTHOR_NAME: "rlocal", GIT_AUTHOR_EMAIL: "rlocal@localhost", GIT_COMMITTER_NAME: "rlocal", GIT_COMMITTER_EMAIL: "rlocal@localhost" };

/** Runs git in `cwd`. Throws, with git's own words, unless `allowFailure`. Never through a shell. */
export function git(cwd: string, args: string[], options: { env?: Record<string, string>; input?: string | Buffer; allowFailure?: boolean } = {}): { ok: boolean; out: string; err: string } {
  const ran = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, ...(options.input !== undefined ? { input: options.input } : {}), env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env } });
  const ok = ran.status === 0;
  if (!ok && !options.allowFailure) throw new Error(`git ${args.slice(0, 3).join(" ")} failed in ${cwd}: ${(ran.stderr || ran.error?.message || "").trim().split("\n").slice(-3).join(" | ")}`);
  return { ok, out: (ran.stdout ?? "").trim(), err: (ran.stderr ?? "").trim() };
}

/**
 * True for an untracked file a seed or snapshot leaves out as a secret. `secretFile` by name, with the one change the
 * design makes: a `*.pem` or `*.key` is left out only if it really holds a private key, so a test certificate travels.
 */
export function secretUntracked(root: string, path: string): boolean {
  if (!secretFile(path)) return false;
  if (!/\.(pem|key)$/i.test(path)) return true;
  try {
    return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(readFileSync(join(root, path), "utf8"));
  } catch {
    return true;
  }
}

/** Refuses, saying what to do, a directory a sandbox cannot be seeded from. Cheap: asked before a sandbox is created. */
export function seedable(root: string): { head: string; branch: string } {
  const inside = git(root, ["rev-parse", "--is-shallow-repository", "--show-prefix"], { allowFailure: true });
  if (!inside.ok) throw new Error(`${root} is not a git repository. The workspace in a sandbox is a clone of yours: run \`git init && git add -A && git commit -m start\` here first.`);
  const [shallow = "false", prefix = ""] = inside.out.split("\n");
  if (prefix) throw new Error(`This project is the directory ${prefix} of a larger git repository. The workspace path seeds a sandbox from a repository's top directory only, for now: run from the repository's top, or without RLOCAL_WORKSPACE=1.`);
  if (shallow === "true") throw new Error("This checkout is a shallow clone, and a sandbox is seeded with the history of your commit. Run `git fetch --unshallow`, then try again.");
  const head = git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { allowFailure: true });
  if (!head.ok) throw new Error("This repository has no commit yet. Commit once (`git add -A && git commit -m start`), then try again: a sandbox's workspace starts from a commit.");
  return { head: head.out, branch: git(root, ["symbolic-ref", "-q", "--short", "HEAD"], { allowFailure: true }).out };
}

/**
 * Makes the seed of a checkout: the bundle, and what it holds. `root` must be the top of a git repository with full
 * history. Refuses, saying what to do, a shallow clone (a bundle made there cannot be fetched from), a project that
 * is a subdirectory of its repository, and a repository with no commit.
 */
export function makeSeed(root: string, from?: { commit: string; branch: string; wip?: string }): Seed {
  const began = performance.now();
  if (from) return seedFromRefs(root, from, began);
  const { head, branch } = seedable(root);

  // What is uncommitted, as a tree, built in an index of its own: the user's index and `git status` do not move.
  const scratch = mkdtempSync(join(tmpdir(), "rlocal-seed-"));
  const index = { GIT_INDEX_FILE: join(scratch, "index") };
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).out.split("\0").filter(Boolean);
  const leftOut = untracked.filter(path => secretUntracked(root, path)).sort();
  // Never part of a project, whatever .gitignore says: rlocal's own state, the agent's configuration, editor litter.
  const never = untracked.filter(path => neverPart(path) && !leftOut.includes(path));
  git(root, ["read-tree", "HEAD"], { env: index });
  git(root, ["add", "-A", "--", ".", ...[...leftOut, ...never].map(path => `:(exclude,literal)${path}`)], { env: index });
  const tree = git(root, ["write-tree"], { env: index }).out;
  const uncommitted = tree !== git(root, ["rev-parse", "HEAD^{tree}"]).out;
  const start = uncommitted ? git(root, ["commit-tree", tree, "-p", head, "-m", UNCOMMITTED_AT_SEED], { env: { ...IDENTITY } }).out : head;

  // A bundle names refs, so the two commits get refs of this seed's own; they are also what keeps the uncommitted
  // commit from being pruned before an export needs it as the base of a thin bundle.
  const nonce = randomBytes(6).toString("hex");
  const refs = { base: `refs/rlocal/seed/${nonce}/base`, work: `refs/rlocal/seed/${nonce}/work` };
  git(root, ["update-ref", "--stdin"], { input: `create ${refs.base} ${head}\ncreate ${refs.work} ${start}\n` });
  const file = join(scratch, "seed.bundle");
  try {
    git(root, ["bundle", "create", "-q", file, refs.base, refs.work]);
  } catch (error) {
    dropSeedRefs(root, refs);
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  const data = readFileSync(file);
  const submodules = git(root, ["ls-files", "--stage"], { allowFailure: true }).out.split("\n").filter(line => line.startsWith("160000 ")).map(line => line.split("\t")[1] ?? "").filter(Boolean);
  return {
    file,
    bytes: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    nonce,
    head: head,
    start,
    uncommitted,
    branch,
    commits: Number(git(root, ["rev-list", "--count", start]).out),
    leftOut,
    submodules,
    refs,
    ms: Math.round(performance.now() - began),
    dispose: () => rmSync(scratch, { recursive: true, force: true }),
  };
}

/**
 * The seed of a sandbox that carries on from what an earlier one exported into this repository (resume's third case):
 * the exported branch's commit, and, when work was in progress, its snapshot, which the sandbox puts back as
 * uncommitted changes. Nothing of the user's own tree is read.
 */
function seedFromRefs(root: string, from: { commit: string; branch: string; wip?: string }, began: number): Seed {
  const scratch = mkdtempSync(join(tmpdir(), "rlocal-seed-"));
  const nonce = randomBytes(6).toString("hex");
  const refs = { base: `refs/rlocal/seed/${nonce}/base`, work: `refs/rlocal/seed/${nonce}/work`, ...(from.wip ? { restore: `refs/rlocal/seed/${nonce}/restore` } : {}) };
  git(root, ["update-ref", "--stdin"], { input: `create ${refs.base} ${from.commit}\ncreate ${refs.work} ${from.commit}\n${from.wip ? `create ${refs.restore} ${from.wip}\n` : ""}` });
  const file = join(scratch, "seed.bundle");
  try {
    git(root, ["bundle", "create", "-q", file, refs.base, refs.work, ...(refs.restore ? [refs.restore] : [])]);
  } catch (error) {
    dropSeedRefs(root, refs);
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  const data = readFileSync(file);
  return { file, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"), nonce, head: from.commit, start: from.commit, uncommitted: false, branch: from.branch, commits: Number(git(root, ["rev-list", "--count", from.commit]).out), leftOut: [], submodules: [], refs, ms: Math.round(performance.now() - began), dispose: () => rmSync(scratch, { recursive: true, force: true }) };
}

/** Deletes a seed's refs (the sandbox it was made for was never created). */
export function dropSeedRefs(root: string, refs: Seed["refs"]): void {
  git(root, ["update-ref", "--stdin"], { input: `delete ${refs.base}\ndelete ${refs.work}\n${refs.restore ? `delete ${refs.restore}\n` : ""}`, allowFailure: true });
}

/** The first eight characters of a sandbox id: how its refs are named in the user's repository. */
export const id8 = (sandboxId: string): string => sandboxId.replace(/-/g, "").slice(0, 8);

/**
 * Once the sandbox exists: the seed's work commit is kept under the sandbox's own name (`refs/rlocal/<id8>/seed`), in
 * one transaction. It is the record, in the user's repository, of what that sandbox started from, and the base an
 * export's thin bundle stands on.
 */
export function keepSeedRef(root: string, seed: Pick<Seed, "refs" | "start">, sandboxId: string): string {
  const kept = `refs/rlocal/${id8(sandboxId)}/seed`;
  git(root, ["update-ref", "--stdin"], { input: `update ${kept} ${seed.start}\ndelete ${seed.refs.base}\ndelete ${seed.refs.work}\n${seed.refs.restore ? `delete ${seed.refs.restore}\n` : ""}` });
  return kept;
}

/** Where a seed's bundle is put in a sandbox, outside the workspace. */
export const seedPath = (nonce: string): string => `/work/.rlocal/seed-${nonce}.bundle`;

/** The ref, in the SANDBOX's repository, that says this sandbox was seeded and from which commit. Named by the full id: a copy of the disk (a fork, a template) does not carry one for its own id. */
export const seededRef = (sandboxId: string): string => `refs/rlocal/seeded/${sandboxId}`;

/**
 * Shell, run in a COPY (a fork, a disk booted from a save or a capture): the copy inherits its source's seed, under
 * its own id, so that nothing ever takes it for a sandbox that still needs one. A copy with no seed at all is refused.
 */
export function inheritSeedScript(input: { projectDir: string; sandboxId: string; say: (words: string) => string }): string {
  const marker = seededRef(input.sandboxId);
  return [
    `if ! git -C ${input.projectDir} rev-parse -q --verify ${marker} >/dev/null 2>&1; then`,
    `  from=$(git -C ${input.projectDir} for-each-ref --count=1 --format='%(objectname)' refs/rlocal/seeded/ 2>/dev/null)`,
    `  [ -n "$from" ] || { ${input.say("failed this copy holds no seeded workspace")}; exit 47; }`,
    `  git -C ${input.projectDir} update-ref ${marker} "$from" || exit 47`,
    `fi`,
    input.say(`seed held $(git -C ${input.projectDir} rev-parse HEAD)`),
  ].join("\n");
}

/**
 * Shell, run in a sandbox whose disk is a COPY (a fork, a restore from a capture or a save): the seed's record there
 * (`seed.json`) still names the sandbox the disk was copied from. The facts that are this sandbox's own are written
 * over it: its id, name and branch, and the idle timeout it was created with (the daemon's linger is half of it:
 * src/alive.ts). Everything else in the record (what it was seeded from, where its work goes back to) is inherited.
 * A copy that holds no record gets none: it was not seeded on this path.
 */
export function seedRecordScript(path: string, own: { sandbox: string; name?: string; branch: string; idleTimeoutMinutes?: number; continues?: string }): string {
  const patch = JSON.stringify({ sandbox: own.sandbox, ...(own.name ? { name: own.name } : {}), branch: own.branch, ...(own.idleTimeoutMinutes ? { idleTimeoutMinutes: own.idleTimeoutMinutes } : {}), ...(own.continues ? { continues: own.continues } : {}) });
  // `continues` (decision long-think-2) is said only by a resume of a sandbox that no longer exists: this copy IS
  // that sandbox carried on, and the daemon's settle keeps the host application's identity for it. Any other copy
  // (a fork) is a new thing beside its source: the field is removed, whatever the disk it was copied from says.
  const program = `const fs=require("fs");const f=process.argv[1];const r=JSON.parse(fs.readFileSync(f,"utf8"));const p=JSON.parse(process.argv[2]);Object.assign(r,p);if(!p.continues)delete r.continues;fs.writeFileSync(f+".tmp",JSON.stringify(r)+"\\n");fs.renameSync(f+".tmp",f)`;
  return `if [ -f ${path} ]; then node -e ${quote(program)} ${path} ${quote(patch)} || exit 47; fi`;
}

/** What rlocal itself puts in a workspace that is not the project: kept out of every snapshot by the repository's own exclude file, never by the project's .gitignore. */
const WORKSPACE_EXCLUDES = [".railway/local/", ".railway/local.env", ".rlocal-sync", "/node_modules/"];

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Shell, run in the sandbox: makes `/work/<project>` the seeded repository on the branch named for the sandbox.
 *
 * `say` prints a marked line the caller reads: `seed held <commit>` (this sandbox was seeded before: nothing is
 * touched, there is no re-seed), `seed done <commit>`, `stale seed` with exit 46 (not seeded and no bundle was sent:
 * the caller sends one and asks again), `failed …` with exit 47 (the bundle is not the one that was sent, or git
 * refused it: nothing was checked out).
 *
 * With `seed`, the bundle is waited for (it is uploaded beside this exec), its SHA-256 compared, `git bundle verify`
 * run, and the two commits fetched: the user's HEAD into `refs/remotes/host/<their branch>`, the work commit into the
 * seeded ref. Integrity rests on the checksum and the fetch (a truncated bundle can pass `verify`). On a disk that
 * already holds a repository (a start from a template) the same fetch and a forced checkout make the tree the seed's;
 * that is at create, before anything in it is anyone's work. rlocal's own state under `.railway/local` survives.
 */
export function seedScript(input: { projectDir: string; sandboxId: string; branch: string; say: (words: string) => string; seed?: Pick<Seed, "nonce" | "sha256" | "refs" | "branch">; bundlePath?: string }): string {
  const { projectDir, sandboxId, branch, say, seed } = input;
  const marker = seededRef(sandboxId);
  const held = `git -C ${projectDir} rev-parse -q --verify ${marker} >/dev/null 2>&1`;
  // No bundle in hand. Seeded before: held. No seed mark of any sandbox: never seeded, the caller sends one. A mark
  // of ANOTHER sandbox only: this disk is a copy that was never finished as one, and what its tree should be is not
  // this call's to guess: refused, nothing is overwritten.
  if (!seed) {
    return [
      `if ${held}; then ${say(`seed held $(git -C ${projectDir} rev-parse HEAD)`)}`,
      `elif [ -z "$(git -C ${projectDir} for-each-ref --count=1 refs/rlocal/seeded/ 2>/dev/null)" ]; then ${say("stale seed")}; exit 46`,
      `else ${say("failed this sandbox's workspace is a copy of another sandbox's that was never made ready as its own; nothing was overwritten")}; exit 47; fi`,
    ].join("\n");
  }
  const bundle = input.bundlePath ?? seedPath(seed.nonce);
  const hostBranch = seed.branch || "HEAD";
  const fail = (words: string): string => `{ ${say(`failed ${words}`)}; exit 47; }`;
  const fetched = `${quote(`+${seed.refs.base}:refs/remotes/host/${hostBranch}`)} ${quote(`+${seed.refs.work}:${marker}.incoming`)}${seed.refs.restore ? ` ${quote(`+${seed.refs.restore}:${marker}.restore`)}` : ""}`;
  return [
    `if ${held}; then ${say(`seed held $(git -C ${projectDir} rev-parse HEAD)`)}; else`,
    `  i=0; while [ ! -f ${bundle} ] && [ $i -lt 480 ]; do sleep 0.25; i=$((i+1)); done`,
    `  [ -f ${bundle} ] || { ${say("stale seed")}; exit 46; }`,
    `  [ "$(sha256sum < ${bundle} | cut -d' ' -f1)" = "${seed.sha256}" ] || ${fail("the seed bundle that arrived is not the one that was sent (SHA-256 differs)")}`,
    `  mkdir -p ${projectDir} && cd ${projectDir} || ${fail("the workspace directory could not be made")}`,
    // A repository already here is not this sandbox's (its mark is not held): the disk is a template's, taken from
    // another sandbox under another name, perhaps while that one was writing. Its objects are kept as a cache and
    // nothing more: none of its refs is this sandbox's (its branch, its snapshots, its seed mark), and one that
    // points at an object the copy does not hold makes git refuse every fetch. The bundle is whole (never thin), so
    // it needs nothing of what is here.
    `  if [ -d .git ]; then ${say(`seed-over $(( $(find .git/refs -type f 2>/dev/null | wc -l) + $(cat .git/packed-refs 2>/dev/null | grep -c '^[0-9a-f]') ))`)}; rm -rf .git/refs .git/packed-refs .git/logs .git/shallow .git/index.lock && mkdir -p .git/refs/heads .git/refs/tags && git symbolic-ref HEAD ${quote(`refs/heads/${branch}`)}; else git init -q -b ${quote(branch)} .; fi || ${fail("the workspace's repository could not be prepared")}`,
    `  git bundle verify -q ${bundle} >/dev/null 2>&1 || ${fail("git refused the seed bundle (bundle verify)")}`,
    `  seed_in() { git fetch -q --no-tags ${bundle} ${fetched} && git checkout -q -f -B ${quote(branch)} ${marker}.incoming; }`,
    // Objects that are present but not sound (a disk copied mid-write holds empty ones) fail the fetch or the
    // checkout: then the seed goes into a repository made new, which holds only what the bundle brought.
    `  seed_in 2>/dev/null || { ${say("seed anew")}; rm -rf .git && git init -q -b ${quote(branch)} . && seed_in; } || ${fail("git could not fetch or check out the seed bundle, even into a new repository")}`,
    // A commit made in the sandbox needs an author; the machine has none of its own. Never over one that is set.
    `  git config user.name >/dev/null || git config user.name rlocal; git config user.email >/dev/null || git config user.email rlocal@sandbox.invalid`,
    `  mkdir -p .git/info && printf '%s\\n' ${WORKSPACE_EXCLUDES.map(quote).join(" ")} > .git/info/exclude`,
    `  git clean -q -fd || ${fail("git could not clean the workspace")}`,
    // Carrying on from an export: the work that was in progress comes back as uncommitted changes (modified, deleted and new files).
    ...(seed.refs.restore ? [`  git restore --source=${marker}.restore --worktree -- . && git update-ref -d ${marker}.restore || ${fail("the work in progress could not be put back")}`] : []),
    // Last: the mark that this sandbox is seeded exists only once its tree is the seed's.
    `  git update-ref ${marker} ${marker}.incoming && git update-ref -d ${marker}.incoming && rm -f ${bundle}`,
    `  ${say(`seed done $(git rev-parse HEAD)`)}`,
    `fi`,
  ].join("\n");
}
