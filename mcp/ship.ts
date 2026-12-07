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
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { maskUrlPasswords } from "./model.ts";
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
  /** Waits between two readings of the deployments. For tests; the default sleeps. */
  pause?: (ms: number) => Promise<void>;
  /** How long the merge's push may print nothing before the call returns without it. Default PUSH_SILENCE_MS. */
  pushSilenceMs?: number;
  /** Production's public addresses as the caller could know them without asking the platform (the Railway file, the environment's record on disk). */
  addresses?: Address[];
  /**
   * Set when the caller is inside a sandbox and cannot request production itself (its network guard): after a merge
   * this machine makes the read-only request and the result holds what it saw. Given the addresses it may ask.
   */
  look?: (addresses: Address[]) => Promise<Looked>;
}

/** What this machine saw when it asked production: a GET of each address (its health path when known), nothing else. */
export interface Looked {
  at: string;
  rows: Array<{ service: string; url: string; status?: number; error?: string }>;
}

/** Only addresses the remote's own lines named or the Railway file declares are asked: nothing else is production by anything this tool was told. Pure. */
export const mayLook = (address: Address): boolean => /'s own lines$/.test(address.from) || address.from === "the Railway file";

const askedAt = (each: Address): string => (each.health && new URL(each.url).pathname === "/" ? `${each.url.replace(/\/+$/, "")}${each.health.startsWith("/") ? "" : "/"}${each.health}` : each.url);

/**
 * The read-only look at production from this machine: one GET per address (the services the merge changed first, at
 * most `most`, each bounded), reading the status and nothing more. Never another method, never an address `mayLook`
 * does not allow.
 */
export async function lookAt(addresses: Address[], options: { fetch?: typeof fetch; timeoutMs?: number; most?: number; now?: () => Date } = {}): Promise<Looked> {
  const allowed = addresses.filter(mayLook);
  const unique = allowed.filter((each, index) => allowed.findIndex(other => other.url === each.url) === index);
  const first = [...unique.filter(each => each.changed), ...unique.filter(each => !each.changed)].slice(0, options.most ?? 4);
  const timeoutMs = options.timeoutMs ?? 5000;
  const rows = await Promise.all(
    first.map(async each => {
      const url = askedAt(each);
      try {
        const answer = await (options.fetch ?? fetch)(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
        void answer.body?.cancel().catch(() => undefined);
        return { service: each.service, url, status: answer.status };
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        return { service: each.service, url, error: name === "TimeoutError" || name === "AbortError" ? `no answer in ${Math.round(timeoutMs / 1000)} s` : (error instanceof Error ? ((error.cause as { code?: string } | undefined)?.code ?? error.message) : String(error)).slice(0, 80) };
      }
    }),
  );
  return { at: (options.now?.() ?? new Date()).toISOString(), rows };
}

/** What was seen, in one clause: "asked from the person's machine at <time> (GET, read only): api https://… 200, web https://… 200". Pure. */
export function lookedSaid(looked: Looked): string {
  return `asked from the person's machine at ${looked.at.slice(0, 19).replace("T", " ")} UTC (GET, read only): ${looked.rows.map(row => `${row.service ? `${row.service} ` : ""}${row.url} ${row.status ?? `DID NOT ANSWER (${row.error})`}`).join(", ")}`;
}

/** A public address of production, and how it is known. `root`: the service's directory in the repository, when the file says. */
export interface Address {
  service: string;
  url: string;
  from: string;
  root?: string;
  /** The service's health path, when the Railway file declares one: where to ask it. */
  health?: string;
  /** Set by ship: the merge changed files under the service's directory. */
  changed?: boolean;
}

/** The addresses a remote's own lines name (a deploy that prints where it deployed). Pure. */
export function addressesIn(said: string[], remote: string): Address[] {
  const found = new Map<string, Address>();
  for (const line of said) {
    for (const match of line.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) {
      const url = match[0].replace(/[.,;:]+$/, "");
      // A repository's or a pull request's address is not where production answers.
      if (/\.git(\/|$)|github\.com|gitlab\.com|\/pull\/|\/compare\//.test(url)) continue;
      // The service a line is about: the name the line begins with ("api /health https://… 200", "web: https://…"), else the word before the address.
      const lead = /^\s*([A-Za-z][A-Za-z0-9_-]*)(?=[\s:=(])/.exec(line.slice(0, match.index))?.[1] ?? "";
      const service = lead && !/^(see|at|to|from|on|open|visit|url|the|a|an|is|and|deployed|deploying|serving|live|health)$/i.test(lead) ? lead : (/(?:^|[\s(])([A-Za-z0-9_-]+)\s*[:=(]?\s*$/.exec(line.slice(0, match.index))?.[1] ?? "");
      if (!found.has(url)) found.set(url, { service, url, from: `${remote}'s own lines` });
    }
  }
  return [...found.values()];
}

/** Production's addresses in one or two lines, the services the merge changed first; one line saying none is known when none is. Pure. */
export function describeAddresses(addresses: Address[]): string {
  if (!addresses.length) return "No public address of production is known to this tool (none in the remote's lines, the Railway file, or an environment record on this machine): to look at production yourself, ask the person for its address.";
  const unique = addresses.filter((each, index) => addresses.findIndex(other => other.url === each.url) === index);
  const anyChanged = unique.some(each => each.changed);
  const first = anyChanged ? unique.filter(each => each.changed) : unique;
  const rest = anyChanged ? unique.filter(each => !each.changed) : [];
  const row = (each: Address) => `${each.service ? `${each.service} ` : ""}${each.url} (from ${each.from})`;
  return [
    `To look at production yourself, request ${anyChanged ? "the services this merge changed" : "its public addresses"} (an HTTP request from here; what answers is production, so only read): ${first.slice(0, 8).map(row).join("; ")}.`,
    ...(rest.length ? [`Other public addresses of production: ${rest.slice(0, 8).map(row).join("; ")}.`] : []),
  ].join("\n");
}

/** Does what a deploy printed last claim it succeeded? Only its own plain claim counts; a line that also says it failed does not. Pure. */
export function claimsSuccess(line: string): boolean {
  return /\b(SHIPPED|deployed|deploy(ment)? (succeeded|successful|complete[d]?)|success(ful(ly)?)?|health 200)\b/i.test(line) && !/\b(NOT SHIPPED|WITH PROBLEMS|fail(ed|ure|s)?|error|NOT HEALTHY|rolled back)\b/i.test(line);
}

/** How to ask production oneself: one command per address, the services the merge changed first, at most two. "" when no address is known. Pure. */
export function askYourself(addresses: Address[]): string {
  const unique = addresses.filter((each, index) => addresses.findIndex(other => other.url === each.url) === index);
  const first = [...unique.filter(each => each.changed), ...unique.filter(each => !each.changed)].slice(0, 2);
  const at = (each: Address): string => (each.health && new URL(each.url).pathname === "/" ? `${each.url.replace(/\/+$/, "")}${each.health.startsWith("/") ? "" : "/"}${each.health}` : each.url);
  return first.length ? `ask it yourself and say what you saw: ${first.map(each => `curl -i ${at(each)}`).join(" ; ")} (production answers: only read)` : "";
}

/**
 * Production, in the few words a person is told last: running it, in flight, or unknown, how that is known, and how
 * to look. With an address the agent is told to ask it; with none and a deploy that reported success, the answer to
 * "is production running it?" is yes by that output FIRST and the limit after, never "I can't confirm" first. Pure.
 */
export function productionSaid(after: AfterMerge, addresses: Address[] = [], looked?: Looked): string {
  const names = (rows: Deployment[]) => rows.map(row => row.environment).join(", ");
  // Asked from inside a sandbox: the agent cannot request production (the network guard), so this machine did, and the agent quotes it.
  const allOk = looked?.rows.every(row => row.status !== undefined && row.status >= 200 && row.status < 400);
  const look = looked?.rows.length ? `quote what was seen when production was ${lookedSaid(looked)}${allOk ? "" : ". NOT every address answered with success: say which did not"}. You are inside the sandbox and cannot request production yourself (its network guard): do not try, and do not say you could not look, because this is the look` : askYourself(addresses);
  const also = look ? `; ${look}` : "";
  if (after.pushing) return `IN FLIGHT: the push that carries the merge is still running on ${after.remote}; call railway_ship again to read how it ended`;
  if (after.deployments?.length) {
    const failed = after.deployments.filter(row => FAILED.has(row.state));
    const flying = after.deployments.filter(row => IN_FLIGHT.has(row.state));
    if (failed.length) return `NOT RUNNING IT: the deployment FAILED (${names(failed)}), as GitHub's deployment record says`;
    if (flying.length) return `IN FLIGHT, not running it yet (${names(flying)}), as GitHub's deployment record says; call railway_ship again to read how it ended`;
    if (after.deployments.every(row => row.state === "success")) return `RUNNING IT (${names(after.deployments)}), as GitHub's deployment record says${also}`;
    return `UNKNOWN: GitHub's deployment record says ${after.deployments.map(row => `${row.environment} ${row.state}`).join(", ")}${also}`;
  }
  if (after.hooks?.length && after.said.length) {
    const last = boundedSaid([after.said.at(-1)!]).shown[0]!;
    const whose = after.via === "already" ? `${after.remote}'s own output of the push that carried the merge` : `${after.remote}'s own output during the push`;
    if (claimsSuccess(last)) {
      return look
        ? `YES, by the deploy's own output (${whose}), whose last line was "${last}". Say that first; then ${look}`
        : `YES, by the deploy's own output (${whose}), whose last line was "${last}". Asked "is production running it?", answer YES by that output FIRST and quote the line; only then the limit: this tool did not request production itself, because no address of it is known here. Do not lead with what you cannot confirm`;
    }
    return `by ${whose}, whose last line was "${last}". That is the remote's account, not something this tool looked at: say it as that${look ? `, or ${look}` : ""}`;
  }
  return `UNKNOWN to this tool (see above for why). Do not say nothing was deployed: say it is unknown, or ${look || "look yourself and say what you saw"}`;
}

/** What a person must be told after a ship, in the order to say it. The last lines of a merge's result. Pure. */
export function closingLines(given: { after: AfterMerge; merged: "merged" | "squashed"; verified: Verified; addresses: Address[]; looked?: Looked }): string {
  const { after } = given;
  const where = `${after.into} on ${after.remote}`;
  return [
    "Tell the person these three things, in this order:",
    `  1. ${after.via === "already" ? "It is merged" : "Merged"}: ${where} is at ${after.tip.slice(0, 8)}.`,
    `  2. ${after.into} holds exactly what was verified: ${given.merged === "squashed" ? `the same files as the verified commit ${given.verified.commit.slice(0, 8)} (squashed into another commit)` : `its tree is the tree railway_check passed on (${given.verified.tree.slice(0, 8)})`}.`,
    `  3. Production: ${productionSaid(after, given.addresses, given.looked)}.`,
    given.looked?.rows.length ? "To ask production again later (a deploy still in flight, or the person asks again): railway_ship look=true. It makes the same read-only GET from the person's machine and ships nothing." : describeAddresses(given.addresses),
  ].join("\n");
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

type Pushed = { ok: true; said: string[] } | { ok: false; why: "holds other commits" | "moved" | "failed"; detail: string; said: string[] };

/**
 * The remote's own lines from what a push printed ("remote: …", which is where a receive hook's output and a hosting
 * site's notes arrive), without the prefix, the terminal's control sequences, or the redrawn progress counters. Pure.
 */
export function remoteLines(stderr: string): string[] {
  return stderr
    .split("\n")
    .map(line => line.split("\r").filter(part => part.trim()).at(-1) ?? "")
    .map(line => /^remote:\s?(.*)$/.exec(line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""))?.[1]?.trimEnd() ?? "")
    // Masked here, at the source: the words and the structured result both carry these lines, and neither a credential.
    .map(maskUrlPasswords)
    .filter(line => line.trim() && !/^(Enumerating|Counting|Compressing|Resolving|Total) /.test(line.trim()));
}

/** How many of the remote's lines a result carries, and how wide: the first few (what started) and the last (how it ended). */
export const SAID_FIRST = 4;
export const SAID_LAST = 12;
export const SAID_WIDTH = 240;
/** The lines a result shows of what a remote said, and how many it leaves out. Pure. */
export function boundedSaid(said: string[]): { shown: string[]; omitted: number } {
  const cut = (line: string) => (line.length > SAID_WIDTH ? `${line.slice(0, SAID_WIDTH)}…` : line);
  if (said.length <= SAID_FIRST + SAID_LAST) return { shown: said.map(cut), omitted: 0 };
  const omitted = said.length - SAID_FIRST - SAID_LAST;
  return { shown: [...said.slice(0, SAID_FIRST).map(cut), `… (${omitted} line${omitted === 1 ? "" : "s"} left out) …`, ...said.slice(-SAID_LAST).map(cut)], omitted };
}

// Never forced. With a lease the push lands only while the remote's branch is still the commit named, and the caller
// has made sure the new commit descends from that one: the lease is a pin, not a way round a rejection.
function push(repo: string, remote: string, commit: string, branch: string, lease?: string): Pushed {
  const ran = git(repo, ["push", "--porcelain", ...(lease ? [`--force-with-lease=refs/heads/${branch}:${lease}`] : []), remote, `${commit}:refs/heads/${branch}`]);
  const said = remoteLines(ran.stderr);
  if (ran.status === 0) return { ok: true, said };
  const refused = /^!\t[^\t]*\t(.*)$/m.exec(ran.stdout)?.[1] ?? "";
  if (/stale info/.test(refused)) return { ok: false, why: "moved", detail: refused, said };
  if (/^\[rejected\]/.test(refused)) return { ok: false, why: "holds other commits", detail: refused, said };
  // A remote that refuses (a protected branch, a hook that says no) says why in its own lines.
  return { ok: false, why: "failed", detail: [refused || lastLine(ran.stderr) || `exit ${ran.status}`, ...(said.length ? [`${remote} said: ${boundedSaid(said).shown.join(" | ")}`] : [])].join(". "), said };
}

/** The merge's push returns to the caller when the remote has printed nothing for this long. The push itself is never stopped. */
export const PUSH_SILENCE_MS = 120_000;

/** A merge's push that was still running when its call returned: what the remote has said since, and its end. */
interface Pushing {
  said: string[];
  /** git's exit status once it ended. */
  exit?: number;
  silentMs: number;
}
const stillPushing = new Map<string, Pushing>();
const pushingKey = (repo: string, remote: string, branch: string) => [repo, remote, branch].join("\0");

/**
 * The merge's push, watched: the same command as `push`, but the caller is answered when the remote goes silent for
 * `silenceMs`, with the push left running (a deploy inside a receive hook can take minutes, and killing the push would
 * not stop it on the remote). A push that keeps printing is waited for however long it takes. What a push left
 * running says afterwards is kept for the next call.
 */
function pushWatched(repo: string, remote: string, commit: string, branch: string, lease: string, silenceMs: number): Promise<Pushed | { ok: false; why: "running"; detail: string; said: string[] }> {
  return new Promise(done => {
    const child = spawn("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "push", "--porcelain", `--force-with-lease=refs/heads/${branch}:${lease}`, remote, `${commit}:refs/heads/${branch}`], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
    let stdout = "";
    let stderr = "";
    let left: Pushing | undefined;
    let timer: NodeJS.Timeout | undefined;
    const quiet = () => {
      clearTimeout(timer);
      if (left) return;
      timer = setTimeout(() => {
        left = { said: remoteLines(stderr), silentMs: silenceMs };
        stillPushing.set(pushingKey(repo, remote, branch), left);
        // The push goes on without this call: it no longer holds the process open, and its output is still read.
        child.unref();
        (child.stdout as unknown as { unref?: () => void }).unref?.();
        (child.stderr as unknown as { unref?: () => void }).unref?.();
        done({ ok: false, why: "running", detail: `no line from ${remote} for ${Math.round(silenceMs / 1000)} s`, said: left.said });
      }, silenceMs);
    };
    child.stdout.on("data", chunk => { stdout += String(chunk); quiet(); });
    child.stderr.on("data", chunk => { stderr += String(chunk); if (left) left.said = remoteLines(stderr); quiet(); });
    child.on("error", error => {
      clearTimeout(timer);
      if (left) left.exit = 1;
      else done({ ok: false, why: "failed", detail: `git could not be run: ${error.message}`, said: [] });
    });
    child.on("close", status => {
      clearTimeout(timer);
      const said = remoteLines(stderr);
      if (left) {
        left.said = said;
        left.exit = status ?? 1;
        return;
      }
      if (status === 0) return done({ ok: true, said });
      const refused = /^!\t[^\t]*\t(.*)$/m.exec(stdout)?.[1] ?? "";
      if (/stale info/.test(refused)) return done({ ok: false, why: "moved", detail: refused, said });
      done({ ok: false, why: "failed", detail: [refused || lastLine(stderr) || `exit ${status}`, ...(said.length ? [`${remote} said: ${boundedSaid(said).shown.join(" | ")}`] : [])].join(". "), said });
    });
    quiet();
  });
}

// ---- what the merge set off ------------------------------------------------------------------------------------
//
// A merge is not a deployment, and this tool starts none. What it can know of what the merge set off, and how:
//   - the remote's own lines from the push (a receive hook runs inside the push and prints there);
//   - for a remote that is a repository on this machine, whether it has a receive hook at all;
//   - for a GitHub remote with the person's gh, the deployments GitHub lists for the merged commit and their states
//     (a platform that deploys on push reports them there).
// Anything else is UNKNOWN, and is said to be: never "nothing was deployed".

export interface Deployment {
  environment: string;
  /** GitHub's own word: queued, pending, in_progress, success, failure, error, inactive. "pending" when it has no status yet. */
  state: string;
  url?: string;
}
export interface AfterMerge {
  remote: string;
  into: string;
  /** The head of the target after the merge. */
  tip: string;
  /** How the merge reached the remote in THIS call: this tool's push, the hosting site's merge, or neither (it was already in). */
  via: "push" | "site" | "already";
  /** The remote's own lines (push) or the site's (gh), unbounded; the words bound them. */
  said: string[];
  /** A remote on this machine: its receive hooks, by name. Absent for any other remote. */
  hooks?: string[];
  /** GitHub's deployments for the tip. Absent when they could not be asked for; `why` says so. */
  deployments?: Deployment[];
  why?: string;
  waitedMs: number;
  /** The push that carried the merge was left running by an earlier call and has not ended. */
  pushing?: boolean;
}

const RECEIVE_HOOKS = ["pre-receive", "update", "post-receive", "post-update"];
/** The receive hooks of a remote that is a repository on this machine; undefined for any other remote. */
function receiveHooks(repo: string, remote: string): string[] | undefined {
  try {
    const url = must(repo, ["remote", "get-url", remote]).replace(/^file:\/\//, "");
    const at = isAbsolute(url) ? url : /^[a-z][a-z0-9+.-]*:|@/i.test(url) ? undefined : resolve(repo, url);
    if (!at || !statSync(at).isDirectory()) return undefined;
    // Asked of the remote's own git without this module's hooksPath override, which would answer /dev/null.
    const asked = spawnSync("git", ["-C", at, "rev-parse", "--git-path", "hooks"], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
    if (asked.status !== 0 || !asked.stdout.trim()) return undefined;
    const hooks = resolve(at, asked.stdout.trim());
    return RECEIVE_HOOKS.filter(name => {
      try {
        accessSync(resolve(hooks, name), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return undefined;
  }
}

/** The deployments GitHub lists for a commit, each with its latest state, read with the person's gh; undefined when it could not be read. */
export function readDeployments(gh: Gh, repo: string, sha: string): Deployment[] | undefined {
  try {
    const listed = gh(["api", `repos/{owner}/{repo}/deployments?sha=${sha}&per_page=10`], repo);
    if (!listed || listed.status !== 0) return undefined;
    const rows = JSON.parse(listed.stdout) as Array<{ id?: number; environment?: string }>;
    if (!Array.isArray(rows)) return undefined;
    return rows.map(row => {
      const statuses = gh(["api", `repos/{owner}/{repo}/deployments/${row.id}/statuses?per_page=1`], repo);
      let latest: { state?: string; environment_url?: string; log_url?: string } | undefined;
      try {
        latest = statuses?.status === 0 ? (JSON.parse(statuses.stdout) as Array<typeof latest>)[0] : undefined;
      } catch {
        latest = undefined;
      }
      const url = latest?.environment_url || latest?.log_url;
      return { environment: row.environment || "an unnamed environment", state: latest?.state || "pending", ...(url ? { url } : {}) };
    });
  } catch {
    return undefined;
  }
}

/** How long a merge's result waits for a deployment to APPEAR on GitHub, and for one in flight to end. */
export const DEPLOY_APPEAR_MS = 15_000;
export const DEPLOY_WAIT_MS = 60_000;
export const DEPLOY_EVERY_MS = 5_000;
const IN_FLIGHT = new Set(["queued", "pending", "in_progress"]);
const FAILED = new Set(["failure", "error"]);

/** Reads what can be read of what a merge set off. Never throws: what cannot be read is left out, with why. */
async function readAfterMerge(input: ShipInput, remote: string, into: string, tip: string, via: AfterMerge["via"], said: string[]): Promise<AfterMerge> {
  const after: AfterMerge = { remote, into, tip, via, said, waitedMs: 0 };
  // The address as the person configured it says whose site it is, even where a rewrite (insteadOf) sends the traffic elsewhere.
  const configured = git(input.repo, ["config", "--get", `remote.${remote}.url`]).stdout.trim();
  const github = Boolean(prAddress(configured, into, "x").url);
  const hooks = github ? undefined : receiveHooks(input.repo, remote);
  if (hooks) return { ...after, hooks };
  if (!github) return { ...after, why: `${remote} is neither GitHub nor a repository on this machine, so this tool has nothing to ask but the push's own output` };
  if (!input.gh) return { ...after, why: "gh is not available on this machine, so GitHub could not be asked which deployments the merged commit has" };
  const pause = input.pause ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  for (;;) {
    const deployments = readDeployments(input.gh, input.repo, tip);
    if (!deployments) return { ...after, why: "GitHub did not answer gh's question about the merged commit's deployments" };
    after.deployments = deployments;
    const bound = deployments.length ? DEPLOY_WAIT_MS : DEPLOY_APPEAR_MS;
    // Already in: nothing was merged by this call, so there is nothing to wait for; one reading says how it stands.
    if (via === "already" || (deployments.length && !deployments.some(each => IN_FLIGHT.has(each.state))) || after.waitedMs >= bound) return after;
    await pause(DEPLOY_EVERY_MS);
    after.waitedMs += DEPLOY_EVERY_MS;
  }
}

/** What railway_ship says happened after the merge, as known and how; UNKNOWN where it is not. Pure. */
export function describeAfterMerge(after: AfterMerge): string {
  const out: string[] = [];
  const { remote, into } = after;
  const tip = after.tip.slice(0, 8);
  const seconds = Math.round(after.waitedMs / 1000);
  if (after.said.length) {
    const { shown, omitted } = boundedSaid(after.said);
    out.push(`${after.via === "site" ? "The hosting site said of the merge" : `${remote} said during the push to ${into}`} (its own lines${omitted ? `, ${shown.length - 1} of ${after.said.length}` : ""}):`, ...shown.map(line => `  ${line}`));
  }
  const again = `Call railway_ship again with the same arguments to read it again: nothing more is pushed or merged.`;
  const notNothing = `That is not "nothing was deployed": say to the person that it is unknown`;
  if (after.hooks) {
    if (!after.hooks.length) out.push(`What the merge set off: nothing on ${remote}, which is a repository on this machine with no receive hook, so a push to it runs nothing. Whether anything else deploys from ${into} is UNKNOWN to this tool. ${notNothing}, or ask where ${into} is deployed from.`);
    else if (after.pushing) out.push(`What the merge set off: ${remote} is a repository on this machine with a ${after.hooks.join(" and ")} hook, which runs inside a push to ${into}, and THE PUSH THAT CARRIED THIS MERGE IS STILL RUNNING: what it started on ${remote} has not ended${after.said.length ? ", and the lines above are what it has said so far" : ", and it has printed nothing yet"}. It is not known how it will end. ${again}`);
    else if (after.via === "already" && after.said.length) out.push(`What the merge set off: ${remote} is a repository on this machine with a ${after.hooks.join(" and ")} hook, which runs inside a push to ${into}. The push that carried this merge was still running when the earlier call returned and HAS ENDED since: the lines above are what it said, the end of it last. If those lines speak of a deployment, that is the deployment this merge set off and how it ended: tell the person in those words.`);
    else if (after.via === "already") out.push(`What the merge set off: ${remote} is a repository on this machine with a ${after.hooks.join(" and ")} hook, which runs inside a push to it. This call pushed nothing to ${into} (the work was already in), so it ran nothing now; what it did when the merge was pushed was in that call's result.`);
    else out.push(`What the merge set off: ${remote} is a repository on this machine with a ${after.hooks.join(" and ")} hook, which runs INSIDE a push to ${into}: whatever it started had ended when the push returned${after.said.length ? ", and the lines above are what it said, the end of it last" : ", and it printed nothing"}. ${after.said.length ? "If those lines speak of a deployment, that is the deployment this merge set off and how it ended: tell the person in those words." : `Whether it deployed anything is UNKNOWN to this tool. ${notNothing}.`}`);
    return out.join("\n");
  }
  if (!after.deployments) {
    out.push(`What the merge set off: UNKNOWN. ${after.why ?? "It could not be read"}. ${notNothing}${after.said.length ? " beyond the lines above" : ""}, or ask where ${into} is deployed from.`);
    return out.join("\n");
  }
  if (!after.deployments.length) {
    out.push(`What the merge set off: UNKNOWN. GitHub lists no deployment for ${tip} (${into})${after.via === "already" ? "" : `, ${seconds} s after the merge`}: a project that does not deploy on a push to ${into}, one that deploys without telling GitHub, and one that has not started yet all look like this. ${notNothing}. ${again}`);
    return out.join("\n");
  }
  const each = after.deployments.map(one => `${one.environment}: ${one.state}${one.url ? ` (${one.url})` : ""}`).join("; ");
  const flying = after.deployments.filter(one => IN_FLIGHT.has(one.state)).map(one => one.environment);
  const failed = after.deployments.filter(one => FAILED.has(one.state)).map(one => one.environment);
  out.push(`What the merge set off: a push to ${into} DEPLOYS (GitHub lists ${after.deployments.length} deployment${after.deployments.length === 1 ? "" : "s"} for ${tip}, read with your gh). ${each}.`);
  if (failed.length) out.push(`THE DEPLOYMENT FAILED for ${failed.join(", ")}: ${into} has the merge and that environment is not running it.`);
  if (flying.length) out.push(`STILL IN FLIGHT${after.via === "already" ? "" : ` after ${seconds} s of waiting`}: ${flying.join(", ")}. It is not running there yet. ${again}`);
  else if (!failed.length) out.push(after.deployments.every(one => one.state === "success") ? "Every deployment of it ended in success: it is what runs there now." : "None is in flight.");
  return out.join("\n");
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
  let pushSaid: string[] = [];
  // The words so far: the push and the pull request from describeShip, then whatever this step adds.
  const say = (more: string[], merge: Partial<Parameters<typeof describeShip>[0]> = {}): ShipResult => {
    const head = result.pushed || merge.askedMerge ? describeShip({ pushed: result.pushed, pr: pullLine, askedMerge: false, ...merge }) : "";
    result.text = [head, ...pushSaid, ...more].filter(Boolean).join("\n");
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
      throw new Stop(`Nothing was pushed: ${branch} on ${remote} already holds commits that are not in the verified commit${tip ? ` (it is at ${short(tip)})` : ""}, and this tool never forces a push. Ship to another branch name. To build on those commits instead: no tool brings them into a running sandbox, so merge ${branch} from ${remote} into the work in your checkout on this machine and commit, start a sandbox from that checkout, railway_check, then ship.`);
    }
    result.pushed = { commit: verified.commit, branch, remote };
    pushSaid = pushed.said.length ? [`${remote} said during the push to ${branch} (its own lines): ${boundedSaid(pushed.said).shown.join(" | ")}`] : [];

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
    // What the merge set off, said after the record whichever way the work reached the target.
    const key = pushingKey(repo, remote, into);
    const earlier = stillPushing.get(key);
    const setOff = async (tip: string, via: AfterMerge["via"], said: string[], merged?: "merged" | "squashed"): Promise<string> => {
      const after = await readAfterMerge(input, remote, into, tip, via, via === "already" && earlier ? earlier.said : said);
      if (via === "already" && earlier) {
        if (earlier.exit === undefined) after.pushing = true;
        else stillPushing.delete(key);
      }
      // Production's addresses: what the remote printed, then what the caller knew; the services whose files the merge changed are marked.
      const paths = lines(git(repo, ["diff", "--name-only", verified.base, tip]).stdout);
      const addresses = [...addressesIn(after.said, remote), ...(input.addresses ?? [])].map(each => ({ ...each, ...(each.root !== undefined && paths.some(path => each.root === "" || each.root === "." || path === each.root || path.startsWith(`${each.root!.replace(/^\.?\/+|\/+$/g, "")}/`)) ? { changed: true } : {}) }));
      result.structured.addresses = addresses;
      if (merged) {
        result.structured.after = { ...after, said: boundedSaid(after.said).shown };
        // The caller is inside a sandbox: this machine looks at production for it, once the push has ended.
        const looked = input.look && !after.pushing ? await input.look(addresses).catch(() => undefined) : undefined;
        if (looked?.rows.length) result.structured.looked = looked;
        return [describeAfterMerge(after), closingLines({ after, merged, verified, addresses, ...(looked ? { looked } : {}) })].join("\n");
      }
      result.structured.after = { ...after, said: boundedSaid(after.said).shown };
      return describeAfterMerge(after);
    };
    if (already !== NOT_MERGED) {
      result.structured.record = already;
      if (already === MERGED) result.merged = "merged";
      else if (already === SQUASHED) result.merged = "squashed";
      else return refuse([`Already in ${into} on ${remote}, and ${already}.`, await setOff(targetHead, "already", [])]);
      return say([`Already in ${into} on ${remote}: ${already}. Nothing more was merged.`, await setOff(targetHead, "already", [], result.merged)]);
    }
    // A push an earlier call left running and that has not landed: nothing is pushed beside it.
    if (earlier && earlier.exit === undefined) {
      const { shown } = boundedSaid(earlier.said);
      return say([`NOT MERGED YET: the push of this merge to ${into} on ${remote}, started by an earlier call, is STILL RUNNING and ${into} does not hold the work yet. Nothing was pushed again. ${shown.length ? `${remote} has said so far: ${shown.join(" | ")}` : `${remote} has said nothing yet.`} Call railway_ship again with the same arguments to read it again.`]);
    }
    stillPushing.delete(key);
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
    let via: AfterMerge["via"] = "push";
    let said: string[] = [];
    if (pull && gh) {
      // The site merges only if the pull request's head is still the verified commit. That pins the head, NOT the
      // base (design review r1): the site has no "merge if the base is <sha>". So the target is read once more just
      // before, and the record below says what actually landed. Whether a push inside that last window is caught
      // only after the fact, as tested with a stand-in gh, is what a real hosting repository has to show.
      if (remoteHead(repo, remote, into) !== targetHead) return targetMoved();
      const ran = gh(["pr", "merge", branch, "--merge", "--match-head-commit", verified.commit], repo);
      if (!ran || ran.status !== 0) return refuse([`NOT MERGED: the hosting site did not merge ${pull}: ${ran ? lastLine(ran.stderr) || `exit ${ran.status}` : "gh is not available"}.`]);
      via = "site";
      said = lines(`${ran.stdout}\n${ran.stderr}`).map(line => line.trim()).filter(Boolean);
    } else {
      // Pinned to the target seen at the prediction: a push that landed since then makes the remote refuse this one.
      // The target's head is an ancestor of what is pushed in both cases, so the lease never overwrites anything.
      const commit = isAncestor(repo, targetHead, verified.commit) ? verified.commit : must(repo, ["commit-tree", verified.tree, "-p", targetHead, "-p", verified.commit, "-m", `Merge ${branch} into ${into}`]);
      const merged = await pushWatched(repo, remote, commit, into, targetHead, input.pushSilenceMs ?? PUSH_SILENCE_MS);
      if (!merged.ok && merged.why === "running") {
        const { shown } = boundedSaid(merged.said);
        result.structured.pushing = { into, silentSeconds: Math.round((input.pushSilenceMs ?? PUSH_SILENCE_MS) / 1000), said: shown };
        return say([
          `THE MERGE'S PUSH IS STILL RUNNING: ${merged.detail}, so this call returned without it. The push was not stopped and goes on; whether ${into} holds the merge yet was not read, and what the push set off on ${remote} has not ended.`,
          ...(shown.length ? [`${remote} said so far (its own lines):`, ...shown.map(line => `  ${line}`)] : [`${remote} has said nothing yet.`]),
          `Do not tell the person it is merged, deployed, or not deployed: it is in flight. Call railway_ship again with the same arguments to read it: nothing is pushed twice, and when the push has ended the result has the record, the rest of what ${remote} said, and what the merge set off.`,
        ]);
      }
      if (!merged.ok) return merged.why === "moved" ? targetMoved() : refuse([`NOT MERGED: ${remote} refused the push to ${into}: ${merged.detail}. If ${into} is protected, merge the pull request on the site; railway_ship reports the record afterwards.`]);
      said = merged.said;
    }

    const tip = fetchHead(repo, remote, into);
    const record = tip ? recordAt(repo, tip, verified) : NOT_MERGED;
    result.structured.record = record;
    if (tip && (record === MERGED || record === SQUASHED)) {
      result.merged = record === MERGED ? "merged" : "squashed";
      return say([await setOff(tip, via, said, result.merged)], { prediction, askedMerge: true, confirmed: true, merged: result.merged });
    }
    if (!tip || record === NOT_MERGED) return say([`The hosting site accepted the merge, and ${into} on ${remote} does not hold it yet. Call railway_ship again for the record and for what the merge set off.`, ...(said.length ? [`The hosting site said: ${boundedSaid(said).shown.join(" | ")}`] : [])]);
    return refuse([`MERGED BY THE HOSTING SITE, and ${record}: ${into} moved between the prediction and the site's merge. What is on ${into} now was not verified. Import ${into} into the sandbox and railway_check it.`, await setOff(tip, via, said)]);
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

