import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, id8 } from "./seed.ts";
import { mark } from "./timing.ts";

// Work out: how a sandbox's work reaches the user's repository (docs/design/workspace.md 3.2). The client's half.
//
// The daemon in the sandbox snapshots the work in progress on every generation (`refs/rlocal/wip/<branch>` there).
// An attached client EXPORTS: it asks the sandbox what its branches and snapshots are, has it write a thin git bundle
// of what the target lacks, reads the bundle through the Files API, checks its SHA-256, and fetches it into the
// TARGET, the repository the sandbox was seeded from. What the user sees there is refs, and nothing else:
//
//   refs/remotes/rlocal-<id8>/<branch>      the sandbox's commits; `git branch -r` shows them; never force-updated
//   refs/rlocal/<id8>/wip/<branch>          the work in progress on that branch; replaced each time
//   refs/rlocal/<id8>/old/<n>/<branch>      the earlier tip of a branch the sandbox deleted, renamed or rewrote
//   refs/rlocal/<id8>/seed                  what the sandbox started from (src/seed.ts)
//
// No remote is configured and `.git/config` is not touched. The user's HEAD, index and working tree are never
// touched: nothing is checked out. The refs in the target ARE the record of what was exported; nothing else is kept.
//
// One export is: (1) one `git update-ref --stdin` transaction that moves every exported branch the sandbox no longer
// has (or has rewritten) under `old/<n>/` and drops its snapshot, so a new name can never collide with an old one
// (`wip/main` deleted and `wip` created; `fix` renamed to `fix/login`); (2) one `git fetch --atomic` from the bundle
// with explicit refspecs: every ref is updated or none; (3) refs whose commit the target already holds are pointed
// at it. A client that dies after any step leaves the target a complete earlier or later state, and the next export
// carries on from the target's refs.
//
// One exporter per target: a lock file in the target's git directory names the process that holds it.
//
// This file knows nothing of how the sandbox is reached: it is given `Far`, three functions.

/** How an export reaches one sandbox. `src/sandbox.ts` makes it from the held connection, an exec and the Files API. */
export interface Far {
  /** The platform's id of the sandbox. */
  sandboxId: string;
  /** Asks the daemon to flush and snapshot now. */
  snapshot(): Promise<{ generation: number; leftOut: string[]; lock?: string }>;
  /** Runs a shell script in the workspace's directory and returns what it printed. */
  run(script: string): Promise<{ status: number; output: string }>;
  /** Reads a file of the sandbox, whole. */
  read(path: string): Promise<Buffer>;
  /** Where in the sandbox a bundle is written before it is read: outside the workspace. `/work/.rlocal` unless said. */
  scratch?: string;
}

export interface Exported {
  /** True when, after this export, every branch and snapshot of the sandbox is in the target at the same commit. */
  complete: boolean;
  /** The daemon's generation at the snapshot this export carried. */
  generation: number;
  /** Target refs created or moved forward, with the commit each is at now. */
  updated: Record<string, string>;
  /** Branches moved under `old/<n>/` because the sandbox deleted, renamed or rewrote them: old ref -> where its tip is kept. */
  moved: Record<string, string>;
  /** Untracked secret-named files the snapshot left out (named by the daemon). Never exported. */
  leftOut: string[];
  /** Bytes of the bundle that travelled (0 when the target already held every commit). */
  bytes: number;
  ms: number;
  /** Why it is not complete, in words for a person. */
  why?: string;
}

const ZERO = "0000000000000000000000000000000000000000";
/** Never the user's hooks, never a background gc in their repository, never FETCH_HEAD. */
const QUIET = ["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];

/** The target's refs for one sandbox, as full ref -> commit. */
export function targetRefs(repo: string, sandboxId: string): Record<string, string> {
  const id = id8(sandboxId);
  const out = git(repo, ["for-each-ref", "--format=%(objectname) %(refname)", `refs/remotes/rlocal-${id}/`, `refs/rlocal/${id}/`]).out;
  return Object.fromEntries(out.split("\n").filter(Boolean).map(line => [line.slice(line.indexOf(" ") + 1), line.slice(0, line.indexOf(" "))]));
}

/** Where a ref of the sandbox's repository lives in the target, or undefined for a ref that is not exported. */
export function targetRefOf(sandboxId: string, farRef: string): string | undefined {
  const id = id8(sandboxId);
  if (farRef.startsWith("refs/heads/")) return `refs/remotes/rlocal-${id}/${farRef.slice("refs/heads/".length)}`;
  if (farRef.startsWith("refs/rlocal/wip/")) return `refs/rlocal/${id}/wip/${farRef.slice("refs/rlocal/wip/".length)}`;
  return undefined;
}

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Shell, run in the sandbox's workspace: prints every branch and snapshot (`ref <commit> <ref>`), which changed
 * branches are not descendants of the tip the target holds (`rewritten <ref>`), and writes a thin bundle of the
 * changed refs whose commits the target lacks (`bundle <path> <sha256> <bytes>`, or `bundle none`). `has` is what the
 * target holds: sandbox ref -> commit, and other commits it has (the seed, old tips). A commit the target holds that
 * this repository no longer has is simply not used as a base.
 */
export function exportScript(input: { has: Record<string, string>; also: string[]; bundle: string }): string {
  const table = Object.entries(input.has).map(([ref, sha]) => `${sha} ${ref}`).join("\n");
  const haves = [...new Set([...Object.values(input.has), ...input.also])].join("\n");
  return [
    `T=$(mktemp -d) || exit 1; trap 'rm -rf "$T"' EXIT`,
    `cat > "$T/has" <<'RLOCAL_EOF'\n${table}\nRLOCAL_EOF`,
    `cat > "$T/haves" <<'RLOCAL_EOF'\n${haves}\nRLOCAL_EOF`,
    // Only the commits this repository really has can be the base of a bundle made here.
    `while read h; do [ -n "$h" ] && git cat-file -e "$h^{commit}" 2>/dev/null && echo "$h"; done < "$T/haves" > "$T/base"`,
    `: > "$T/send"`,
    `git for-each-ref --format='%(objectname) %(refname)' refs/heads refs/rlocal/wip | while read sha ref; do`,
    `  echo "ref $sha $ref"`,
    `  was=$(awk -v r="$ref" '$2 == r { print $1 }' "$T/has")`,
    `  [ "$was" = "$sha" ] && continue`,
    `  case "$ref" in refs/heads/*) [ -n "$was" ] && { git merge-base --is-ancestor "$was" "$sha" 2>/dev/null || echo "rewritten $ref"; };; esac`,
    // A commit the target already holds (it is one of its commits, or an ancestor of one) needs no bundle.
    `  held=""; while read h; do git merge-base --is-ancestor "$sha" "$h" 2>/dev/null && { held=1; break; }; done < "$T/base"`,
    `  [ -n "$held" ] || echo "$ref" >> "$T/send"`,
    `done`,
    `if [ -s "$T/send" ]; then`,
    `  mkdir -p ${quote(input.bundle.slice(0, input.bundle.lastIndexOf("/")))}`,
    `  { cat "$T/send"; sed 's/^/^/' "$T/base"; } | git bundle create -q ${quote(input.bundle)} --stdin || { echo "failed bundle"; exit 3; }`,
    `  echo "bundle ${input.bundle} $(sha256sum < ${quote(input.bundle)} | cut -d' ' -f1) $(wc -c < ${quote(input.bundle)} | tr -d ' ')"`,
    `else echo "bundle none"; fi`,
  ].join("\n");
}

interface Listing {
  refs: Record<string, string>;
  rewritten: Set<string>;
  bundle?: { path: string; sha256: string; bytes: number };
}

export function parseListing(output: string): Listing {
  const listing: Listing = { refs: {}, rewritten: new Set() };
  for (const line of output.split("\n")) {
    const words = line.trim().split(" ");
    if (words[0] === "ref" && words[1] && words[2]) listing.refs[words[2]] = words[1];
    else if (words[0] === "rewritten" && words[1]) listing.rewritten.add(words[1]);
    else if (words[0] === "bundle" && words[1] && words[1] !== "none" && words[2]) listing.bundle = { path: words[1], sha256: words[2], bytes: Number(words[3] ?? 0) };
  }
  return listing;
}

/**
 * Takes the target's export lock: a file in its git directory naming this process. Returns the release, or undefined
 * when another live process holds it (that one is the exporter). A lock whose process is gone is taken over.
 */
export function exportLock(repo: string): (() => void) | undefined {
  const file = join(git(repo, ["rev-parse", "--absolute-git-dir"]).out, "rlocal-export.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => {
        try {
          if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file, { force: true });
        } catch {}
      };
    } catch {
      let holder = 0;
      try {
        holder = Number(readFileSync(file, "utf8").trim());
      } catch {}
      if (holder === process.pid) return () => rmSync(file, { force: true });
      let alive = false;
      try {
        if (holder > 0) {
          process.kill(holder, 0);
          alive = true;
        }
      } catch {}
      if (alive) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

/** The first of `old/<n>/<branch>`, `old/<n>.1/<branch>`, … that is free in the target (and not already chosen). */
function oldRef(taken: Set<string>, id: string, generation: number, branch: string): string {
  for (let again = 0; ; again += 1) {
    const candidate = `refs/rlocal/${id}/old/${generation}${again ? `.${again}` : ""}/${branch}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/**
 * One export of one sandbox into `repo`. Safe to call at any time and to kill at any point. Returns what moved and
 * whether the target now holds everything the sandbox has. `hooks.afterStep` is for the test that kills it between steps.
 */
export async function exportOnce(far: Far, repo: string, hooks: { afterStep?: (step: "listed" | "downloaded" | "moved" | "fetched") => void } = {}): Promise<Exported> {
  const began = performance.now();
  const id = id8(far.sandboxId);
  const result: Exported = { complete: false, generation: 0, updated: {}, moved: {}, leftOut: [], bytes: 0, ms: 0 };
  const done = (why?: string): Exported => {
    result.ms = Math.round(performance.now() - began);
    if (why) result.why = why;
    mark("export", { box: far.sandboxId, complete: result.complete, generation: result.generation, updated: Object.keys(result.updated).length, moved: Object.keys(result.moved).length, bytes: result.bytes, ms: result.ms });
    return result;
  };
  const release = exportLock(repo);
  if (!release) return done("another process on this machine is exporting this sandbox into the same repository");
  const scratch = mkdtempSync(join(tmpdir(), "rlocal-export-"));
  try {
    const snapshot = await far.snapshot();
    result.generation = snapshot.generation;
    result.leftOut = snapshot.leftOut;

    // What the target holds, said to the sandbox in the sandbox's own ref names.
    const before = targetRefs(repo, far.sandboxId);
    const has: Record<string, string> = {};
    const also: string[] = [];
    for (const [ref, sha] of Object.entries(before)) {
      if (ref.startsWith(`refs/remotes/rlocal-${id}/`)) has[`refs/heads/${ref.slice(`refs/remotes/rlocal-${id}/`.length)}`] = sha;
      else if (ref.startsWith(`refs/rlocal/${id}/wip/`)) has[`refs/rlocal/wip/${ref.slice(`refs/rlocal/${id}/wip/`.length)}`] = sha;
      else also.push(sha);
    }
    const bundlePath = `${far.scratch ?? "/work/.rlocal"}/export-${createHash("sha1").update(`${process.pid}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 12)}.bundle`;
    const ran = await far.run(exportScript({ has, also, bundle: bundlePath }));
    if (ran.status !== 0) return done(`the sandbox could not list or bundle its work (exit ${ran.status}): ${ran.output.trim().split("\n").slice(-2).join(" | ")}`);
    const listing = parseListing(ran.output);
    hooks.afterStep?.("listed");

    // The bundle, checked against the checksum the sandbox computed, before the target is touched at all.
    let bundle: string | undefined;
    if (listing.bundle) {
      const data = await far.read(listing.bundle.path);
      void far.run(`rm -f ${quote(listing.bundle.path)}`).catch(() => {});
      if (createHash("sha256").update(data).digest("hex") !== listing.bundle.sha256) return done("the bundle that arrived is not the one the sandbox wrote (SHA-256 differs); nothing was changed, and the next export sends it again");
      bundle = join(scratch, "export.bundle");
      writeFileSync(bundle, data);
      result.bytes = data.length;
      const verified = git(repo, ["bundle", "verify", "-q", bundle], { allowFailure: true });
      if (!verified.ok) return done(`git refused the bundle (${verified.err.split("\n").slice(-1)[0]}); nothing was changed`);
    }
    hooks.afterStep?.("downloaded");

    // (1) Out of the way first, in one transaction: branches the sandbox no longer has or has rewritten, and snapshots that are gone.
    const taken = new Set(Object.keys(before));
    const moves: string[] = [];
    for (const [ref, sha] of Object.entries(before)) {
      const branch = ref.startsWith(`refs/remotes/rlocal-${id}/`) ? ref.slice(`refs/remotes/rlocal-${id}/`.length) : undefined;
      if (branch !== undefined) {
        const now = listing.refs[`refs/heads/${branch}`];
        if (now !== undefined && !listing.rewritten.has(`refs/heads/${branch}`)) continue;
        const kept = oldRef(taken, id, result.generation, branch);
        moves.push(`create ${kept} ${sha}`, `delete ${ref} ${sha}`);
        result.moved[ref] = kept;
        // A branch that is gone takes its snapshot with it; a rewritten one gets a new snapshot from the fetch.
        const wip = `refs/rlocal/${id}/wip/${branch}`;
        if (now === undefined && before[wip]) moves.push(`delete ${wip} ${before[wip]}`);
      } else if (ref.startsWith(`refs/rlocal/${id}/wip/`)) {
        const name = ref.slice(`refs/rlocal/${id}/wip/`.length);
        // Nothing in progress on a branch that still exists: its snapshot goes. (A vanished branch's was handled above.)
        if (listing.refs[`refs/rlocal/wip/${name}`] === undefined && listing.refs[`refs/heads/${name}`] !== undefined) moves.push(`delete ${ref} ${sha}`);
      }
    }
    if (moves.length) git(repo, [...QUIET, "update-ref", "--stdin"], { input: `${moves.join("\n")}\n` });
    hooks.afterStep?.("moved");

    // (2) The fetch: every ref the bundle carries, all or none.
    const after = moves.length ? targetRefs(repo, far.sandboxId) : before;
    const changed = Object.entries(listing.refs).flatMap(([farRef, sha]) => {
      const ref = targetRefOf(far.sandboxId, farRef);
      return ref && after[ref] !== sha ? [{ farRef, ref, sha }] : [];
    });
    const inBundle = new Set(bundle ? git(repo, ["bundle", "list-heads", bundle]).out.split("\n").filter(Boolean).map(line => line.slice(line.indexOf(" ") + 1)) : []);
    const fetched = changed.filter(entry => inBundle.has(entry.farRef));
    if (bundle && fetched.length) {
      // A branch is never force-updated (its earlier tip was moved aside above if it was rewritten); a snapshot is replaced.
      const refspecs = fetched.map(entry => `${entry.farRef.startsWith("refs/rlocal/wip/") ? "+" : ""}${entry.farRef}:${entry.ref}`);
      const fetch = git(repo, [...QUIET, "fetch", "-q", "--atomic", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules", bundle, ...refspecs], { allowFailure: true });
      if (!fetch.ok) return done(`git could not fetch the sandbox's work into this repository (${fetch.err.split("\n").slice(-1)[0]}); no ref was changed by the fetch, and the next export tries again`);
      for (const entry of fetched) result.updated[entry.ref] = entry.sha;
    }
    hooks.afterStep?.("fetched");

    // (3) Refs whose commit is already here (a new branch at a commit already exported, a snapshot equal to one held).
    const direct = changed.filter(entry => !inBundle.has(entry.farRef));
    const missing = direct.filter(entry => !git(repo, ["cat-file", "-e", `${entry.sha}^{commit}`], { allowFailure: true }).ok);
    const present = direct.filter(entry => !missing.includes(entry));
    if (present.length) {
      git(repo, [...QUIET, "update-ref", "--stdin"], { input: `${present.map(entry => `update ${entry.ref} ${entry.sha} ${after[entry.ref] ?? ZERO}`).join("\n")}\n` });
      for (const entry of present) result.updated[entry.ref] = entry.sha;
    }
    if (missing.length) return done(`the sandbox did not send ${missing.map(entry => entry.farRef).join(", ")} and this repository does not hold ${missing.length === 1 ? "its commit" : "their commits"}; the next export asks again`);

    // Complete: the target says, ref for ref, what the sandbox said.
    const final = targetRefs(repo, far.sandboxId);
    const wanted = Object.entries(listing.refs).flatMap(([farRef, sha]) => (targetRefOf(far.sandboxId, farRef) ? [[targetRefOf(far.sandboxId, farRef)!, sha] as const] : []));
    const live = Object.keys(final).filter(ref => ref.startsWith(`refs/remotes/rlocal-${id}/`) || ref.startsWith(`refs/rlocal/${id}/wip/`));
    result.complete = wanted.every(([ref, sha]) => final[ref] === sha) && live.length === wanted.length;
    return done(result.complete ? undefined : "the target's refs do not match what the sandbox listed");
  } catch (error) {
    return done(error instanceof Error ? error.message.split("\n")[0] : String(error));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    release();
  }
}

/**
 * The export that may precede a destroy with `discard` (design 5.4): the daemon stops taking edits (`closing`), the
 * work is exported, and then the sandbox is asked once more. Only if nothing moved in between (the generation, every
 * branch, every snapshot) and the target holds all of it is the work verified to be in the user's repository.
 * Anything else, a sandbox that cannot be reached included, is "not verified": the caller destroys WITHOUT discard
 * and the platform captures the disk first.
 */
export async function exportForDestroy(far: Far & { close(): Promise<void> }, repo: string): Promise<Exported & { verified: boolean }> {
  try {
    await far.close();
  } catch (error) {
    return { complete: false, verified: false, generation: 0, updated: {}, moved: {}, leftOut: [], bytes: 0, ms: 0, why: `the sandbox's daemon could not be reached to close it (${error instanceof Error ? error.message.split("\n")[0] : String(error)})` };
  }
  const first = await exportOnce(far, repo);
  if (!first.complete) return { ...first, verified: false };
  // Once more: a file written straight to the disk after the final snapshot (a door-A agent, a terminal) shows as a
  // new generation or a changed snapshot, and then nothing is verified.
  const again = await exportOnce(far, repo);
  const quiet = again.complete && again.generation === first.generation && Object.keys(again.updated).length === 0 && Object.keys(again.moved).length === 0;
  return { ...first, ms: first.ms + again.ms, verified: quiet, ...(quiet ? {} : { why: again.why ?? `files changed in the sandbox after its final snapshot (generation ${first.generation} -> ${again.generation})` }) };
}

/** Removes every ref of a sandbox from the target (`rlocal forget`, or after a destroy the user asked to discard). */
export function forgetRefs(repo: string, sandboxId: string): string[] {
  const refs = Object.entries(targetRefs(repo, sandboxId));
  if (refs.length) git(repo, [...QUIET, "update-ref", "--stdin"], { input: `${refs.map(([ref, sha]) => `delete ${ref} ${sha}`).join("\n")}\n` });
  return refs.map(([ref]) => ref);
}

/**
 * The attached client's export loop for one sandbox: exports now, then again whenever the daemon has a new
 * generation, the latest winning (an export in flight is followed by one more, never a queue). `waitForNext`
 * resolves when the sandbox has a generation newer than the one given (a long poll on the held stream), or rejects
 * when it cannot be reached; the loop then waits and asks again. `stop()` ends it after the export in flight.
 */
export function attachExporter(far: Far, repo: string, waitForNext: (after: number) => Promise<number>, onExport: (exported: Exported) => void = () => {}): { stop(): Promise<void>; last(): Exported | undefined } {
  let stopped = false;
  let last: Exported | undefined;
  const loop = (async () => {
    while (!stopped) {
      last = await exportOnce(far, repo);
      onExport(last);
      if (stopped) break;
      // Not the exporter (another process holds the target's lock), or the sandbox did not answer: look again later.
      if (!last.complete && !last.generation) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        continue;
      }
      try {
        await waitForNext(last.generation);
      } catch {
        if (!stopped) await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await Promise.race([loop, new Promise(resolve => setTimeout(resolve, 30_000))]);
    },
    last: () => last,
  };
}
