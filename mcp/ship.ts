// railway_ship, the client half (docs/design/workspace.md 6.5, invariant W23). It runs on the user's machine, with the
// user's own git, on the user's repository, which already holds the sandbox's exported commits. Given the commit the
// last green check recorded, it pushes that commit, opens a pull request if asked, and merges if asked and only when
// the merge would produce the tree that was verified.
//
// What it never does: check anything out, write the index, move HEAD or a local branch, force a push, or run the
// user's hooks. Every git command here is plumbing on objects and on the remote. Two things do change in the user's
// repository, both as with any `git push`: the remote-tracking ref of a branch this tool pushed, and new objects.
//
// The target branch is read with a fetch into refs/rlocal/ship/<random>, deleted before the read returns, with
// --refmap= and --no-write-fetch-head: the user's remote-tracking refs and FETCH_HEAD are not moved by the read.
//
// git and gh are run synchronously: one ship is a handful of commands and the caller waits for the result anyway.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { describeShip, mayMerge } from "./workspace.ts";
import type { ShipPrediction } from "./workspace.ts";

export type Verified = ShipPrediction["verified"];
type Ran = { status: number; stdout: string; stderr: string };
export type Gh = (args: string[], cwd: string) => Ran | undefined;

export interface ShipInput {
  /** The user's repository (a working tree). */
  repo: string;
  /** What the last green check recorded. */
  verified: Verified;
  /** The branch the verified commit is pushed to. It is never the merge target: pushing there would be the merge. */
  branch: string;
  /** Default: "origin" if it exists, else the only remote. */
  remote?: string;
  pr?: boolean;
  merge?: boolean;
  /** The merge target on the remote. Default: the remote's default branch as this clone knows it, else "main". */
  into?: string;
  /** Asks the person on this machine. undefined, or no function: nobody can be asked, and then nothing merges. */
  confirm?: (question: string) => Promise<boolean | undefined>;
  /** Runs the user's gh. Absent, or an undefined result: gh is not available. */
  gh?: Gh;
  /** Called between the confirmation and the merge. For tests: the place where somebody else's push can land. */
  afterPrediction?: () => void;
}

export const MERGED = "merged tree equals the verified tree";
export const SQUASHED = "squashed: a different commit, the same tree";
export const NOT_MERGED = "not merged yet";
/** The record after a merge (6.5 item 5). The third is what this tool's own lease-pinned merge cannot produce. */
export type MergeRecord = typeof MERGED | typeof SQUASHED | typeof NOT_MERGED | `not what was verified: the base moved from ${string} to ${string}`;

export interface ShipResult {
  /** Plain words, the push first. */
  text: string;
  isError?: boolean;
  pushed?: { commit: string; branch: string; remote: string };
  prediction?: ShipPrediction;
  merged?: "merged" | "squashed";
  /** The pull request's URL, or the address that opens one. */
  pr?: string;
  structured: Record<string, unknown>;
}

/** A stop with words for the person. Anything else thrown is a bug and is not caught. */
class Stop extends Error {}

const short = (sha: string) => sha.slice(0, 12);
const lines = (text: string) => text.split("\n").filter(Boolean);
const lastLine = (text: string) => lines(text).at(-1)?.trim() ?? "";

// hooksPath: the tool's plumbing is not the user's push, so their pre-push and reference-transaction hooks stay out
// of it. No auto gc: a ship must not repack their repository. No prompt: there may be no terminal to answer one.
function git(repo: string, args: string[]): Ran {
  const ran = spawnSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  if (ran.error) throw new Stop(`git could not be run: ${ran.error.message}`);
  return { status: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
}

function must(repo: string, args: string[]): string {
  const ran = git(repo, args);
  if (ran.status !== 0) throw new Stop(`git ${args[0]} failed: ${lastLine(ran.stderr) || `exit ${ran.status}`}`);
  return ran.stdout.trim();
}

const isAncestor = (repo: string, ancestor: string, of: string) => git(repo, ["merge-base", "--is-ancestor", ancestor, of]).status === 0;

/** The user's gh, for the caller to hand to ship(). undefined when gh is not installed. */
export function userGh(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Ran | undefined {
  const ran = spawnSync("gh", args, { cwd, encoding: "utf8", env: { ...env, GH_PROMPT_DISABLED: "1" } });
  return ran.error ? undefined : { status: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
}

// ---- the remote ------------------------------------------------------------------------------------------------

function chooseRemote(repo: string, asked?: string): string {
  const remotes = lines(must(repo, ["remote"]));
  if (asked) {
    if (!remotes.includes(asked)) throw new Stop(`Nothing was pushed: this repository has no remote named ${asked}${remotes.length ? ` (it has: ${remotes.join(", ")})` : ""}.`);
    return asked;
  }
  if (remotes.includes("origin")) return "origin";
  if (remotes.length === 1) return remotes[0];
  throw new Stop(remotes.length ? `Nothing was pushed: this repository has no remote named origin and more than one other (${remotes.join(", ")}). Name the one to ship to with remote=.` : "Nothing was pushed: this repository has no remote to push to.");
}

function defaultBranch(repo: string, remote: string): string {
  const head = git(repo, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
  return head.status === 0 && head.stdout.trim().startsWith(`${remote}/`) ? head.stdout.trim().slice(remote.length + 1) : "main";
}

/** The head of a branch on the remote now, with its objects fetched; undefined when the remote has no such branch. */
function fetchHead(repo: string, remote: string, branch: string): string | undefined {
  const ref = `refs/rlocal/ship/${randomBytes(6).toString("hex")}`;
  try {
    const ran = git(repo, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap=", remote, `+refs/heads/${branch}:${ref}`]);
    if (ran.status !== 0) {
      if (/couldn't find remote ref/.test(ran.stderr)) return undefined;
      throw new Stop(`Could not read ${branch} from ${remote}: ${lastLine(ran.stderr) || `exit ${ran.status}`}`);
    }
    return must(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } finally {
    git(repo, ["update-ref", "-d", ref]);
  }
}

/** The head of a branch on the remote, without fetching it. */
function remoteHead(repo: string, remote: string, branch: string): string | undefined {
  return must(repo, ["ls-remote", remote, `refs/heads/${branch}`]).split(/\s/)[0] || undefined;
}

type Pushed = { ok: true } | { ok: false; why: "holds other commits" | "moved" | "failed"; detail: string };

// Never forced. With a lease the push lands only while the remote's branch is still the commit named, and the caller
// has made sure the new commit descends from that one: the lease is a pin, not a way round a rejection.
function push(repo: string, remote: string, commit: string, branch: string, lease?: string): Pushed {
  const ran = git(repo, ["push", "--porcelain", ...(lease ? [`--force-with-lease=refs/heads/${branch}:${lease}`] : []), remote, `${commit}:refs/heads/${branch}`]);
  if (ran.status === 0) return { ok: true };
  const said = /^!\t[^\t]*\t(.*)$/m.exec(ran.stdout)?.[1] ?? "";
  if (/stale info/.test(said)) return { ok: false, why: "moved", detail: said };
  if (/^\[rejected\]/.test(said)) return { ok: false, why: "holds other commits", detail: said };
  return { ok: false, why: "failed", detail: said || lastLine(ran.stderr) || `exit ${ran.status}` };
}

// ---- the pull request ----------------------------------------------------------------------------------------

/**
 * Where a pull request is opened by hand. A URL for a github remote (ssh or https form); words for any other host,
 * because the address differs per site. Pure.
 */
export function prAddress(remoteUrl: string, into: string, branch: string): { url?: string; words: string } {
  const github = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?(?:[^@/]+@)?github\.com(?::\d+\/|[:/]))([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
  if (!github) return { words: `open a pull request from ${branch} into ${into} on ${remoteUrl.trim().replace(/\/\/[^@/]+@/, "//")}` };
  const path = (name: string) => name.split("/").map(encodeURIComponent).join("/");
  const url = `https://github.com/${github[1]}/${github[2]}/compare/${path(into)}...${path(branch)}?expand=1`;
  return { url, words: `not opened here; open it at ${url}` };
}

/** The open pull request from the branch into the target, if gh knows one. */
function openPull(gh: Gh | undefined, repo: string, branch: string, into: string): string | undefined {
  const ran = gh?.(["pr", "view", branch, "--json", "url,state,baseRefName"], repo);
  if (!ran || ran.status !== 0) return undefined;
  try {
    const pull = JSON.parse(ran.stdout) as { url?: string; state?: string; baseRefName?: string };
    return pull.state === "OPEN" && pull.baseRefName === into ? pull.url : undefined;
  } catch {
    return undefined;
  }
}

// ---- the prediction and the record ---------------------------------------------------------------------------

/**
 * The tree a merge of the verified commit into the target would produce, computed in the object store only: no
 * index, no working tree. On a conflict mergedTree is absent and differs holds the conflicting paths; on a different
 * tree differs holds the paths that are not as verified.
 */
export function predictMerge(repo: string, targetHead: string, verified: Verified, targetBranch: string): ShipPrediction {
  const target = { branch: targetBranch, head: targetHead };
  const ran = git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", targetHead, verified.commit]);
  const [tree, ...conflicts] = lines(ran.stdout);
  if (ran.status === 1) return { verified, target, differs: conflicts };
  if (ran.status !== 0 || !tree) throw new Stop(`NOT MERGED: the merge into ${targetBranch} could not be computed: ${lastLine(ran.stderr) || `exit ${ran.status}`}`);
  if (tree === verified.tree) return { verified, target, mergedTree: tree };
  return { verified, target, mergedTree: tree, differs: lines(must(repo, ["diff", "--name-only", tree, verified.tree])) };
}

/** Would merging the verified commit into this commit change nothing? Then its changes are already in. */
function holdsChanges(repo: string, commit: string, tree: string, verified: Verified): boolean {
  const ran = git(repo, ["merge-tree", "--write-tree", "--no-messages", commit, verified.commit]);
  return ran.status === 0 && lines(ran.stdout)[0] === tree;
}

/** The oldest entry of a newest-first list for which the test holds, given it holds for the newest and never again fails. */
function oldest<T>(newestFirst: T[], holds: (item: T) => boolean): T {
  let low = 0;
  let high = newestFirst.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (holds(newestFirst[middle])) low = middle;
    else high = middle - 1;
  }
  return newestFirst[low];
}

/**
 * The record for a target whose head is `tip`. It is read at the commit where the verified work LANDED on the
 * target's own line (first parents), not at the tip: commits pushed after a good merge do not make it a bad one.
 */
function recordAt(repo: string, tip: string, verified: Verified): MergeRecord {
  const moved = (to: string): MergeRecord => `not what was verified: the base moved from ${verified.base.slice(0, 8)} to ${to.slice(0, 8)}`;
  // The target's line, newest first, down to where it meets the verified commit's history.
  const line = lines(must(repo, ["rev-list", "--first-parent", "--no-commit-header", "--format=%H %T %P", tip, `^${verified.commit}`])).map(row => {
    const [commit, tree, parent] = row.split(" ");
    return { commit, tree, parent };
  });
  if (isAncestor(repo, verified.commit, tip)) {
    if (!line.length) return MERGED; // the tip is the verified commit
    const landing = oldest(line, entry => isAncestor(repo, verified.commit, entry.commit));
    // First parent is the verified commit: it was fast-forwarded to, and landed as itself.
    return landing.parent === verified.commit || landing.tree === verified.tree ? MERGED : moved(landing.parent ?? tip);
  }
  if (line.some(entry => entry.tree === verified.tree)) return SQUASHED;
  if (!line.length || !holdsChanges(repo, line[0].commit, line[0].tree, verified)) return NOT_MERGED;
  // Squashed or rebased onto a base that had moved. A later revert would have failed the test at the tip above.
  return moved(oldest(line, entry => holdsChanges(repo, entry.commit, entry.tree, verified)).parent ?? tip);
}

/** The record after a merge by this tool or by the person on the site: fetches the target and says which is true. */
export function afterMerge(repo: string, remote: string, into: string, verified: Verified): MergeRecord {
  const tip = fetchHead(repo, remote, into);
  return tip ? recordAt(repo, tip, verified) : NOT_MERGED;
}

// ---- ship ----------------------------------------------------------------------------------------------------

export async function ship(input: ShipInput): Promise<ShipResult> {
  const { repo, verified, branch, gh } = input;
  const result: ShipResult = { text: "", structured: { verified } };
  let pullLine: string | undefined;
  // The words so far: the push and the pull request from describeShip, then whatever this step adds.
  const say = (more: string[], merge: Partial<Parameters<typeof describeShip>[0]> = {}): ShipResult => {
    const head = result.pushed || merge.askedMerge ? describeShip({ pushed: result.pushed, pr: pullLine, askedMerge: false, ...merge }) : "";
    result.text = [head, ...more].filter(Boolean).join("\n");
    Object.assign(result.structured, { pushed: result.pushed, pr: result.pr, prediction: result.prediction, merged: result.merged });
    return result;
  };
  const refuse = (more: string[], merge?: Partial<Parameters<typeof describeShip>[0]>): ShipResult => ({ ...say(more, merge), isError: true });

  try {
    // 1. The commit is here, and it is the one that was verified.
    if (!/^[0-9a-f]{40,64}$/.test(verified.commit)) throw new Stop(`Nothing was pushed: "${verified.commit}" is not a full commit id.`);
    // A leading dash would be read as an option by git or gh further down.
    for (const name of [branch, input.into, input.remote]) {
      if (name !== undefined && (name.startsWith("-") || git(repo, ["check-ref-format", `refs/heads/${name}`]).status !== 0)) throw new Stop(`Nothing was pushed: "${name}" is not a branch or remote name this tool accepts.`);
    }
    if (git(repo, ["rev-parse", "--git-dir"]).status !== 0) throw new Stop(`Nothing was pushed: ${repo} is not a git repository.`);
    if (git(repo, ["cat-file", "-e", `${verified.commit}^{commit}`]).status !== 0) throw new Stop(`Nothing was pushed: commit ${short(verified.commit)} is not in ${repo}: it is not exported yet. Export the sandbox's commits, then ship.`);
    const tree = must(repo, ["rev-parse", "--verify", `${verified.commit}^{tree}`]);
    if (tree !== verified.tree) throw new Stop(`Nothing was pushed: the commit's tree is not the verified tree (commit ${short(verified.commit)} has tree ${short(tree)}; the check recorded ${short(verified.tree)}). Run railway_check again, then ship what it records.`);

    const remote = chooseRemote(repo, input.remote);
    const into = input.into ?? defaultBranch(repo, remote);
    // A push to the target is a merge with no prediction and no confirmation.
    if (branch === into) throw new Stop(`Nothing was pushed: ${branch} is the branch a merge goes into. Ship to a branch of its own, with merge=true to merge it into ${into}.`);
    Object.assign(result.structured, { remote, into });

    // 2. The push.
    const pushed = push(repo, remote, verified.commit, branch);
    if (!pushed.ok) {
      if (pushed.why !== "holds other commits") throw new Stop(`Nothing was pushed: ${remote} refused the push to ${branch}: ${pushed.detail}`);
      const tip = git(repo, ["ls-remote", remote, `refs/heads/${branch}`]).stdout.split(/\s/)[0];
      throw new Stop(`Nothing was pushed: ${branch} on ${remote} already holds commits that are not in the verified commit${tip ? ` (it is at ${short(tip)})` : ""}, and this tool never forces a push. Ship to another branch name, or import those commits into the sandbox, railway_check again, then ship.`);
    }
    result.pushed = { commit: verified.commit, branch, remote };

    // 3. The pull request: the one already open, else a new one with the user's gh, else where to open one.
    const address = () => prAddress(must(repo, ["remote", "get-url", remote]), into, branch);
    const setPull = (url: string | undefined, words: string) => {
      result.pr = url;
      pullLine = words;
    };
    const byHand = (why = "") => {
      const at = address();
      setPull(at.url, `${at.words}${why}`);
    };
    if (input.pr) {
      const open = openPull(gh, repo, branch, into);
      if (open) setPull(open, open);
      else {
        const made = gh?.(["pr", "create", "--head", branch, "--base", into, "--fill"], repo);
        const url = made?.status === 0 ? lines(made.stdout).map(line => line.trim()).filter(line => /^https?:\/\//.test(line)).at(-1) : undefined;
        if (url) setPull(url, url);
        else byHand(made ? ` (gh did not open one: ${lastLine(made.stderr) || `exit ${made.status}`})` : "");
      }
    }
    if (!input.merge) return say([]);

    // 4. The merge: nothing merges on an unverified tree.
    const targetHead = fetchHead(repo, remote, into);
    if (!targetHead) return refuse([`NOT MERGED: there is no branch ${into} on ${remote}.`]);
    const already = recordAt(repo, targetHead, verified);
    if (already !== NOT_MERGED) {
      result.structured.record = already;
      if (already === MERGED) result.merged = "merged";
      else if (already === SQUASHED) result.merged = "squashed";
      else return refuse([`Already in ${into} on ${remote}, and ${already}.`]);
      return say([`Already in ${into} on ${remote}: ${already}. Nothing more was merged.`]);
    }
    const prediction = predictMerge(repo, targetHead, verified, into);
    const verdict = mayMerge(prediction);
    result.prediction = prediction;
    result.structured.verdict = verdict;
    if (!verdict.ok) return refuse(prediction.mergedTree === undefined && prediction.differs?.length ? [`Conflicting paths: ${prediction.differs.slice(0, 8).join(", ")}.`] : [], { prediction, askedMerge: true });

    // Confirmed on this machine, or not merged. A confirm that fails is a client that cannot ask.
    const question = `The merge of ${short(verified.commit)} (${branch}) into ${into} on ${remote} would produce the verified tree ${short(verified.tree)}. Merge it?`;
    const answer = input.confirm ? await input.confirm(question).catch(() => undefined) : undefined;
    result.structured.confirmed = answer ?? "could not ask";
    if (answer === undefined) {
      if (!pullLine) {
        const open = openPull(gh, repo, branch, into);
        if (open) setPull(open, open);
        else byHand();
      }
      return say([], { prediction, askedMerge: true, confirmed: false });
    }
    if (!answer) return say([`NOT MERGED: ${verdict.why}, and the person declined the merge on their machine.`]);
    input.afterPrediction?.();

    const targetMoved = () => refuse([`NOT MERGED: ${into} on ${remote} moved after the merge was predicted (it was at ${targetHead.slice(0, 8)}), so the prediction no longer holds. Nothing was merged. Call railway_ship again: it predicts against the new ${into}.`]);
    const pull = openPull(gh, repo, branch, into);
    if (pull && gh) {
      // The site merges only if the pull request's head is still the verified commit. That pins the head, NOT the
      // base (design review r1): the site has no "merge if the base is <sha>". So the target is read once more just
      // before, and the record below says what actually landed. Whether a push inside that last window is caught
      // only after the fact, as tested with a stand-in gh, is what a real hosting repository has to show.
      if (remoteHead(repo, remote, into) !== targetHead) return targetMoved();
      const ran = gh(["pr", "merge", branch, "--merge", "--match-head-commit", verified.commit], repo);
      if (!ran || ran.status !== 0) return refuse([`NOT MERGED: the hosting site did not merge ${pull}: ${ran ? lastLine(ran.stderr) || `exit ${ran.status}` : "gh is not available"}.`]);
    } else {
      // Pinned to the target seen at the prediction: a push that landed since then makes the remote refuse this one.
      // The target's head is an ancestor of what is pushed in both cases, so the lease never overwrites anything.
      const commit = isAncestor(repo, targetHead, verified.commit) ? verified.commit : must(repo, ["commit-tree", verified.tree, "-p", targetHead, "-p", verified.commit, "-m", `Merge ${branch} into ${into}`]);
      const merged = push(repo, remote, commit, into, targetHead);
      if (!merged.ok) return merged.why === "moved" ? targetMoved() : refuse([`NOT MERGED: ${remote} refused the push to ${into}: ${merged.detail}. If ${into} is protected, merge the pull request on the site; railway_ship reports the record afterwards.`]);
    }

    const record = afterMerge(repo, remote, into, verified);
    result.structured.record = record;
    if (record === MERGED || record === SQUASHED) {
      result.merged = record === MERGED ? "merged" : "squashed";
      return say([], { prediction, askedMerge: true, confirmed: true, merged: result.merged });
    }
    if (record === NOT_MERGED) return say([`The hosting site accepted the merge, and ${into} on ${remote} does not hold it yet. Call railway_ship again for the record.`]);
    return refuse([`MERGED BY THE HOSTING SITE, and ${record}: ${into} moved between the prediction and the site's merge. What is on ${into} now was not verified. Import ${into} into the sandbox and railway_check it.`]);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return refuse([error.message]);
  }
}

/** Whether the branch production is deployed from, as this repository last fetched it, has what the sandbox's check verified. */
export interface Production {
  remote: string;
  into: string;
  /** The target branch's commit as last fetched. */
  target: string;
  state: "has-commit" | "has-tree" | "behind";
}

/**
 * Read from the person's repository only, with nothing fetched and nothing written: the remote ship would use, its
 * default branch as last fetched, and whether that has the verified commit (an ancestor) or the verified tree (a
 * squash). Undefined when it cannot be said (no remote, no such ref): then nothing is claimed.
 */
export function productionOf(repo: string, verified: { commit: string; tree: string }): Production | undefined {
  try {
    const remotes = lines(must(repo, ["remote"]));
    const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
    if (!remote) return undefined;
    const into = defaultBranch(repo, remote);
    const target = git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${into}^{commit}`]);
    if (target.status !== 0 || !target.stdout.trim()) return undefined;
    const head = target.stdout.trim();
    const facts = { remote, into, target: head };
    if (git(repo, ["cat-file", "-e", `${verified.commit}^{commit}`]).status === 0 && git(repo, ["merge-base", "--is-ancestor", verified.commit, head]).status === 0) return { ...facts, state: "has-commit" };
    const tree = git(repo, ["rev-parse", "--verify", "--quiet", `${head}^{tree}`]);
    if (verified.tree && tree.status === 0 && tree.stdout.trim() === verified.tree) return { ...facts, state: "has-tree" };
    return { ...facts, state: "behind" };
  } catch {
    return undefined;
  }
}

/** The line of railway_status about production and the verified commit. Empty when nothing can be said. Pure. */
export function describeProduction(found: Production | undefined, verified: { commit: string; generation: number; uncommitted: string[] }): string {
  if (!found) return "";
  const where = `${found.remote}/${found.into} (as this repository last fetched it, at ${found.target.slice(0, 8)})`;
  const commit = verified.commit.slice(0, 8);
  // A check that passed on uncommitted changes proved files no commit holds: no branch anywhere has them yet.
  if (verified.uncommitted.length && found.state !== "has-tree") return `PRODUCTION IS BEHIND what was verified: railway_check passed on generation ${verified.generation} with ${verified.uncommitted.length} uncommitted change${verified.uncommitted.length === 1 ? "" : "s"} on top of commit ${commit}, and ${where} does not have ${verified.uncommitted.length === 1 ? "that change" : "those changes"}${found.state === "has-commit" ? " (it has the commit under them)" : ""}. To ship: commit in the sandbox, check again, and when the person says so railway_ship ships exactly the verified commit.`;
  if (found.state === "has-commit") return `Production has what was verified: ${where} contains commit ${commit}, which railway_check passed on generation ${verified.generation}.`;
  if (found.state === "has-tree") return `Production has what was verified: ${where} holds the same files as commit ${commit}, which railway_check passed on generation ${verified.generation} (the commit itself is not there: it was squashed or rewritten).`;
  return `PRODUCTION IS BEHIND what was verified: ${where} does not have commit ${commit}, which railway_check passed on generation ${verified.generation}. Nothing is shipped until the person says so; then railway_ship ships exactly that commit.`;
}

