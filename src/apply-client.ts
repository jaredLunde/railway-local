import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir, uptime, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { aliveRunning } from "./alive.ts";

// The asking half of the apply server (src/cli.ts, `rlocal up --serve`).
//
// A project that is up keeps one long-lived rlocal process beside it. An edit
// is applied by asking that process, which has Node, rlocal's modules and the
// Docker plugin checks behind it already, instead of starting a new rlocal for
// every save. This file is all a caller needs, and imports nothing of rlocal:
// run as a script it starts in a few tens of milliseconds.
//
// bin/rlocal runs it first for `rlocal up --reapply [...]`, with the arguments
// after those two:
//
//   node apply-client.ts [--file ...] [--environment ...] [--max-replicas ...]
//
// It prints what the apply prints and exits with its status, or with NO_SERVER
// when no server of this project (started with these same arguments) answers:
// bin/rlocal then runs the command the long way, which also starts a server
// for the next time.

/** Exit status of the script when there is no server to ask. */
export const NO_SERVER = 76;

/** The last line the server writes: the status the apply ended with. */
export const EXIT_MARK = "@exit ";

/** The server's record, in the project's state directory. */
export const SERVER_FILE = "apply-server.json";

export interface ServerRecord {
  pid: number;
  socket: string;
  /** What rlocal's own source looked like when the server started: a server from older code is not asked. */
  stamp: string;
  startedAt: string;
  /** The arguments and instance the server applies with: it declines an `up --reapply` asked with others. */
  args: string[];
  instance: string;
  /** "workspace" when the daemon builds each generation itself (the default); absent on the old path (RLOCAL_WORKSPACE=0). */
  mode?: string;
  /** The sandbox the daemon runs in ("" outside one). A record that names another is a copied disk's: its pid and socket are another machine's. */
  sandbox?: string;
}

/**
 * Whether this process runs the workspace model (docs/design/workspace.md): the daemon watches the workspace and builds
 * each generation itself, and a sandbox holds the workspace. The one place `RLOCAL_WORKSPACE` is read for this
 * process; every other reader asks here (src/cli.ts, and `workspacePath` in src/sandbox.ts). It is the path unless the
 * variable is exactly `0`: a temporary way back to the old path (the follower, the whole-tree upload) until that is
 * deleted, and the variable with it (decision workspace-is-the-only-path).
 */
export const workspaceSwitch = (env: NodeJS.ProcessEnv = process.env): boolean => env.RLOCAL_WORKSPACE !== "0";

/** When this machine booted, as milliseconds since the epoch; undefined when it cannot be read. */
export function bootTimeMs(): number | undefined {
  try {
    const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
    if (btime) return Number(btime) * 1000;
  } catch {}
  const up = uptime();
  return up > 0 ? Date.now() - up * 1000 : undefined;
}

/**
 * Why a daemon's record cannot be this machine's, or undefined. A pid does not identify a process across a boot or
 * a copy of a disk, and a socket's FILE is copied with the disk: a record is another machine's when it names another
 * sandbox (a fork, a template start, a resume: each is a new sandbox on a copied disk), or was written before this
 * machine booted. (In a sandbox the first is what decides: a machine booted from a copy can report the boot time of
 * the machine it was copied from; measured.) Pure.
 */
export function recordStale(record: ServerRecord, here: { sandbox: string; bootMs?: number | undefined } = { sandbox: process.env.RAILWAY_SANDBOX_ID ?? "", bootMs: bootTimeMs() }): string | undefined {
  // (A record from before records named their sandbox says nothing either way: what answers on its socket decides.)
  if (here.sandbox && record.sandbox !== undefined && record.sandbox !== here.sandbox) return `it names ${record.sandbox ? `sandbox ${record.sandbox}` : "no sandbox"}, and this is ${here.sandbox}: the record came with a copy of the disk`;
  const started = Date.parse(record.startedAt);
  if (here.bootMs !== undefined && Number.isFinite(started) && started < here.bootMs - 2000) return `it was written at ${record.startedAt}, before this machine booted (${new Date(here.bootMs).toISOString()})`;
  return undefined;
}

/** What a daemon says of itself on `/identity`. */
export interface DaemonIdentity {
  pid: number;
  stamp: string;
  sandbox: string;
  startedAt: string;
}

/**
 * Asks whatever listens on the record's socket who it is. Undefined when nothing answers in `timeoutMs` (nothing
 * listens: the file is a copied disk's, or the daemon is gone or hung); "other" when something answers that does
 * not know the question (a daemon from older code). A record is BELIEVED only on this answer naming the record's own pid: never because a process with
 * that pid exists and a file with that path exists. Never rejects.
 */
export function daemonAnswers(record: ServerRecord, timeoutMs = 1500): Promise<DaemonIdentity | "other" | undefined> {
  return new Promise(resolve => {
    let done = false;
    const finish = (value: DaemonIdentity | "other" | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const req = request({ socketPath: record.socket, path: "/identity", method: "POST" }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("error", () => finish(undefined));
      response.on("end", () => {
        try {
          const said = JSON.parse(text) as DaemonIdentity;
          finish(response.statusCode === 200 && typeof said.pid === "number" && typeof said.stamp === "string" ? said : "other");
        } catch {
          // Something answers there and does not know the question: a daemon from code before this one.
          finish("other");
        }
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish(undefined);
    }, timeoutMs);
    req.on("error", () => finish(undefined));
    req.end();
  });
}

/** The variables an apply reads anew on every run; a caller's values for them travel with the request. */
export const PER_APPLY_ENV = ["RLOCAL_START_TIMEOUT_SCALE", "RLOCAL_START_TIMEOUT", "RLOCAL_TIMING_FILE", "RLOCAL_ALWAYS_BUILD", "RLOCAL_PREDEPLOY", "RLOCAL_SAME_DATA", "RLOCAL_MODE"];

/** The state directory of the project `cwd` is in, if a server is recorded there. */
export function serverStateDir(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const stateDir = join(dir, ".railway", "local");
    if (existsSync(join(stateDir, SERVER_FILE))) return stateDir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** Where a project's server listens. Not in the state directory: a Unix socket's path may be about 100 bytes at most. */
export function socketPath(stateDir: string): string {
  let user = "user";
  try {
    user = String(userInfo().uid);
  } catch {}
  return join(tmpdir(), `rlocal-${user}-${createHash("sha256").update(stateDir).digest("hex").slice(0, 16)}.sock`);
}

export function readServer(stateDir: string): ServerRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(join(stateDir, SERVER_FILE), "utf8")) as ServerRecord;
    return record && typeof record.pid === "number" && typeof record.socket === "string" ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Asks the project's server to apply the working tree as it is now. Resolves
 * with the apply's exit status once the server has said it, or `undefined`
 * when there is no server (none recorded, or it did not answer): nothing was
 * applied then. `env` holds the few variables an apply reads per run (the
 * start timeout scale, the benchmark's timing file). Never rejects.
 */
export function askServer(stateDir: string, options: { args?: string[]; instance?: string; env?: Record<string, string>; onText?: (text: string) => void } = {}): Promise<number | undefined> {
  return new Promise(resolve => {
    const record = readServer(stateDir);
    if (!record) return resolve(undefined);
    let settled = false;
    let answered = false;
    let tail = "";
    const finish = (status: number | undefined) => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    const req = request({ socketPath: record.socket, path: "/apply", method: "POST", headers: { "content-type": "application/json" } }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        return finish(undefined);
      }
      answered = true;
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        tail = `${tail}${chunk}`.slice(-200);
        options.onText?.(chunk);
      });
      const end = () => {
        const exit = new RegExp(`${EXIT_MARK}(\\d+)\\s*$`).exec(tail);
        // A server that died mid-apply: something was started, and how it ended is not known.
        finish(exit ? Number(exit[1]) : 1);
      };
      response.on("end", end);
      response.on("close", end);
      response.on("error", end);
    });
    req.on("error", () => finish(answered ? 1 : undefined));
    req.end(JSON.stringify({ args: options.args ?? [], instance: options.instance ?? "", env: options.env ?? {} }));
  });
}

/**
 * One request to the project's daemon on one of its workspace routes (`/read`, `/edit`, `/search`, `/list`, `/run`,
 * `/wait`). With an `id`, asking again gets the reply the daemon kept, and nothing is done twice. Resolves with the
 * HTTP status and the reply, or `undefined` when no daemon answers. Never rejects.
 */
export function requestServer(stateDir: string, route: string, body: unknown, id?: string): Promise<{ status: number; reply: unknown } | undefined> {
  return new Promise(resolve => {
    const record = readServer(stateDir);
    if (!record) return resolve(undefined);
    const req = request({ socketPath: record.socket, path: route, method: "POST", headers: { "content-type": "application/json", ...(id ? { "x-request-id": id } : {}) } }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode ?? 0, reply: JSON.parse(text || "null") });
        } catch {
          resolve({ status: response.statusCode ?? 0, reply: { error: text.slice(0, 400) } });
        }
      });
      response.on("error", () => resolve(undefined));
    });
    req.on("error", () => resolve(undefined));
    req.end(JSON.stringify(body ?? {}));
  });
}

/**
 * Resolves true once the project's daemon answers a request, false if it has not within `boundMs`. `rlocal up` on the
 * workspace path waits on this before it says the project is ready: a first call made the moment `up` returns must
 * find the daemon there.
 */
export async function waitForServer(stateDir: string, boundMs = 20_000, everyMs = 50): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  for (;;) {
    const answer = await requestServer(stateDir, "/list", { glob: "__rlocal_ready_probe__" });
    if (answer?.status === 200) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, everyMs));
  }
}

/** What `/state` says of the lock, as far as a caller that wants the workspace open needs it. */
export interface LockSeen {
  lock?: string;
  step?: { n: number; what: string; reason?: string };
}

/**
 * What an `rlocal up` in a sandbox does about the daemon's lock BEFORE it applies. Pure.
 *  - open, or no daemon answering: nothing ("go").
 *  - `preparing` at step 0: this disk is a copy and nobody has asked for the ready procedure (seen live: a start from
 *    a named template carries the manifest its save's seal wrote, and the client asks for the procedure only on a
 *    fork and a restore). Every route answers 503 until it has run, so the up asks for it itself ("ready").
 *  - `preparing` at a later step: someone's ready procedure is in hand ("wait").
 *  - `failed`: terminal; said with its step and reason ("refuse").
 *  - sealing, sealed, closing: the up is not the one to lift it; said ("refuse").
 */
export function upOnLock(seen: LockSeen | undefined): { action: "go" | "ready" | "wait" | "refuse"; why?: string } {
  if (!seen?.lock || seen.lock === "open") return { action: "go" };
  if (seen.lock === "preparing") return (seen.step?.n ?? 0) === 0 ? { action: "ready", why: seen.step?.what ?? "this disk is a copy" } : { action: "wait", why: `the ready procedure is at step ${seen.step!.n} (${seen.step!.what})` };
  if (seen.lock === "failed") return { action: "refuse", why: `this sandbox failed to become ready at step ${seen.step?.n ?? "?"} (${seen.step?.what ?? "unknown"}): ${seen.step?.reason ?? "no reason given"}` };
  return { action: "refuse", why: `the workspace is ${seen.lock}` };
}

/** One line for a daemon that answers but does not serve: what its lock is and why. Undefined when it is open or says nothing. */
export function lockLine(seen: LockSeen | undefined): string | undefined {
  if (!seen?.lock || seen.lock === "open") return undefined;
  return `its lock is ${seen.lock}${seen.step ? ` (${seen.step.n ? `step ${seen.step.n}: ` : ""}${seen.step.what}${seen.step.reason ? `: ${seen.step.reason}` : ""})` : ""}`;
}

/**
 * Says to the project's daemon "a relay is here" and holds that request open: every line the daemon writes on it is a
 * request going UP to the client (`onLine`). When the daemon goes (it was replaced, it is not up yet) it is asked
 * again, until `stop` is called. While this is held the daemon counts a client as attached.
 */
export function attachServer(stateDir: string, onLine: (line: string) => void, everyMs = 500): () => void {
  let stopped = false;
  let current: ReturnType<typeof request> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const again = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      open();
    }, everyMs);
  };
  const open = () => {
    if (stopped) return;
    const record = readServer(stateDir);
    if (!record) return again();
    const req = request({ socketPath: record.socket, path: "/attach", method: "POST" }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        return again();
      }
      let buffer = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) onLine(`${line}\n`);
      });
      response.on("close", again);
    });
    req.on("error", again);
    req.end();
    current = req;
  };
  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    current?.destroy();
  };
}

/** A relay's own marks for one request, epoch ms on the sandbox's clock (see `relay`). */
export interface RelayMarks {
  startedAt: number;
  relayAt: number;
  lineAt: number;
  askedMs: number;
  wroteAt: number;
  n: number;
}

/**
 * A reply that splits its own time (it carries `parts` or `steps`) with one more part under `name`; any other
 * reply as it is. Pure. The daemon adds `request` (src/workspace-server.ts `answerHttp`), the relay `relay`.
 */
export function withPart(reply: unknown, name: string, value: unknown): unknown {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return reply;
  const given = reply as { parts?: unknown; steps?: unknown };
  const parts = given.parts && typeof given.parts === "object" && !Array.isArray(given.parts) ? (given.parts as Record<string, unknown>) : undefined;
  if (!parts && !Array.isArray(given.steps)) return reply;
  return { ...given, parts: { ...(parts ?? {}), [name]: value } };
}

/**
 * The relay a held stream runs. Down: one JSON line in (`{ id, route, body }`), one JSON line out
 * (`{ id, status, reply }`), each passed to the daemon on its socket. Up: a request the daemon sends to the client is
 * one line out (`{ up, route, body }`), and the client's answer is one line in (`{ up, status, reply }`), handed back
 * to the daemon. In a sandbox (`counted`) a reply line also carries `"session": false` while `rlocal alive` is not
 * running. It holds nothing: when its input ends (the caller's connection dropped) it exits, the daemon sees its
 * client gone, and a caller that reconnects and asks again with the same `id` gets the daemon's kept reply.
 */
export async function relay(stateDir: string, input: NodeJS.ReadableStream = process.stdin, output: (line: string) => void = line => void process.stdout.write(line), counted = Boolean(process.env.RAILWAY_SANDBOX_ID)): Promise<void> {
  // Where a caller's wait goes on this side of the stream (all epoch ms, this machine's clock): the process began
  // (`startedAt`), its code was loaded and it began to read (`relayAt`), the request's line arrived (`lineAt`),
  // the daemon answered (`askedMs` later) and the reply was written (`wroteAt`). `n` counts the requests it has
  // answered: the first one on a new stream is the one that waits for this process to start.
  const startedAt = Math.round(Date.now() - process.uptime() * 1000);
  const relayAt = Date.now();
  let answered = 0;
  let buffer = "";
  const pending = new Set<Promise<void>>();
  const detach = attachServer(stateDir, output);
  const one = async (line: string) => {
    let asked: { id?: string; route?: string; body?: unknown; up?: unknown; status?: unknown; reply?: unknown } = {};
    try {
      asked = JSON.parse(line) as typeof asked;
    } catch {
      return void output(`${JSON.stringify({ status: 400, reply: { error: "not a JSON line" } })}\n`);
    }
    // The client's answer to a request that went up: back to whoever waits in the daemon. Nothing is written for it.
    if (typeof asked.up === "string") return void (await requestServer(stateDir, "/up/reply", { up: asked.up, status: asked.status, reply: asked.reply }));
    const lineAt = Date.now();
    const answer = await requestServer(stateDir, String(asked.route ?? ""), asked.body, asked.id);
    answered += 1;
    const marks: RelayMarks = { startedAt, relayAt, lineAt, askedMs: Date.now() - lineAt, wroteAt: Date.now(), n: answered };
    // In a sandbox, beside the reply and outside it (no route's reply changes): the counted session is not running.
    // A client that reads this starts the session again; nothing is said while it runs (design 4.6).
    // The relay's marks: in the reply's own `parts` when it has parts or steps (a seal, a ready), and beside the
    // reply on the first request this relay answers, whatever the route. No other line is changed.
    const told = answer ? { status: answer.status, reply: withPart(answer.reply, "relay", marks) } : { status: 503, reply: { error: "rlocal's daemon is not answering here" } };
    output(`${JSON.stringify({ id: asked.id, ...told, ...(answered === 1 ? { relay: marks } : {}), ...(counted && !aliveRunning(stateDir) ? { session: false } : {}) })}\n`);
  };
  try {
    for await (const chunk of input) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const task = one(line).finally(() => pending.delete(task));
        pending.add(task);
      }
    }
    await Promise.all(pending);
  } finally {
    detach();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "--relay") {
  const stateDir = serverStateDir(process.argv[3] ?? process.cwd());
  if (!stateDir) {
    process.stdout.write(`${JSON.stringify({ status: 503, reply: { error: "no rlocal daemon is recorded for this directory" } })}\n`);
    process.exit(NO_SERVER);
  }
  await relay(stateDir);
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const stateDir = serverStateDir(process.cwd());
  const env = Object.fromEntries(PER_APPLY_ENV.flatMap(name => (process.env[name] ? [[name, process.env[name]!]] : [])));
  const status = stateDir ? await askServer(stateDir, { args, instance: process.env.RLOCAL_INSTANCE ?? "", env, onText: text => void process.stdout.write(text.replace(new RegExp(`${EXIT_MARK}\\d+\\s*$`), "")) }) : undefined;
  process.exit(status ?? NO_SERVER);
}

/** What a starting daemon is, for comparing with a record. */
export interface DaemonSelf {
  pid: number;
  stamp: string;
  sandbox: string;
  mode: string;
  args: string[];
  instance: string;
}

/**
 * What a daemon that is starting does about the record it finds. Never by "a process with that pid exists and a file
 * with that path exists": a pid does not identify a process across a boot or a copy of a disk, and a socket's file
 * is copied with the disk.
 *  - No record, or its own: `take`.
 *  - A record that cannot be this machine's (`recordStale`): `take` at once; nothing is asked, nothing is signalled.
 *  - Otherwise whatever listens on the record's socket is asked who it is: for ten seconds if the recorded pid is a
 *    daemon's process (it may be starting, or busy), once if it is not. A daemon that answers as the record's own
 *    process, in this sandbox, from this code and started the same way: `leave`, this one is not needed. Anything
 *    else: `take`, and `signal` names the recorded pid when its process is a daemon to be told to go first (one from
 *    other code, or one that does not answer); never a process that is not a daemon.
 * `said` is told what is being waited for, before each wait. The whole of it is bounded.
 */
export async function startDecision(
  record: ServerRecord | undefined,
  self: DaemonSelf,
  deps: { stale?: (record: ServerRecord) => string | undefined; ask?: (record: ServerRecord) => Promise<DaemonIdentity | "other" | undefined>; alive: (pid: number) => boolean; isDaemon: (pid: number) => boolean; said?: (waits: string) => void; askForMs?: number },
): Promise<{ action: "take" | "leave"; why: string; signal?: number }> {
  if (!record) return { action: "take", why: "no daemon is recorded" };
  if (record.pid === self.pid) return { action: "take", why: "the record is this process's own" };
  const stale = (deps.stale ?? (found => recordStale(found, { sandbox: self.sandbox, bootMs: bootTimeMs() })))(record);
  if (stale) {
    deps.said?.(`replacing a record that is not this machine's (${stale})`);
    return { action: "take", why: `the record is not this machine's: ${stale}` };
  }
  const ask = deps.ask ?? (found => daemonAnswers(found));
  const daemon = deps.alive(record.pid) && deps.isDaemon(record.pid);
  const until = Date.now() + (daemon ? (deps.askForMs ?? 10_000) : 0);
  deps.said?.(`asking the daemon recorded as process ${record.pid} who it is${daemon ? `, until ${new Date(until).toISOString()}` : ", once: no daemon runs as that process"}`);
  let identity = await ask(record);
  while (!identity && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 200));
    identity = await ask(record);
  }
  const itself = identity !== undefined && identity !== "other" && identity.pid === record.pid && identity.sandbox === self.sandbox;
  if (itself && (identity as DaemonIdentity).stamp === self.stamp && record.stamp === self.stamp && (record.mode ?? "") === self.mode && JSON.stringify(record.args) === JSON.stringify(self.args) && record.instance === self.instance) return { action: "leave", why: `the daemon recorded as process ${record.pid} answers as itself, from this code, started the same way` };
  const why = itself ? "a daemon from other code or started otherwise answers there" : identity ? "what answers on the recorded socket is not the recorded daemon" : "nothing answers on the recorded socket";
  // Told to go first only if its process really is a daemon (or it said so itself).
  const signal = deps.alive(record.pid) && (itself || deps.isDaemon(record.pid)) ? record.pid : undefined;
  return { action: "take", why, ...(signal ? { signal } : {}) };
}

// ---- one daemon per workspace: a lock held for the daemon's life ----------------------------------------------------

/** Beside the record, in rlocal's own state: who holds the workspace. */
export const DAEMON_LOCK_FILE = "daemon.lock";

/** What the lock's file says of its holder. */
export interface DaemonLock {
  pid: number;
  stamp: string;
  sandbox: string;
  startedAt: string;
}

export function readDaemonLock(file: string): DaemonLock | undefined {
  try {
    const read = JSON.parse(readFileSync(file, "utf8")) as DaemonLock;
    return typeof read.pid === "number" ? read : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes the workspace for this daemon, before it watches or serves anything; held until it exits (`dropDaemonLock`).
 * (Found live: one `sandbox up` left two daemons, started 15 s apart on a loaded machine, each watching the
 * workspace; the record alone could not stop it, because each read it before the other had written.)
 *
 * The lock is a file created exclusively (`wx`): of two daemons that start at the same moment exactly one creates
 * it. Whoever finds it:
 *  - held by a daemon that is alive here, from this code: does NOT take it, and is told who holds it (it exits);
 *  - held by a daemon that is alive here, from other code: tells it to go, waits for it (ten seconds, then kills
 *    it), and takes the lock;
 *  - held by nobody (its process is gone or is not a daemon, or the file came with a copy of the disk or from before
 *    this boot): takes it. The stale file is removed by a rename, which only one of several contenders can win.
 * After creating it the taker looks once more, a moment later: a lock that names another by then is that one's.
 * Bounded: never waits without an end.
 */
export async function takeDaemonLock(
  file: string,
  self: DaemonLock,
  deps: { alive: (pid: number) => boolean; isDaemon: (pid: number) => boolean; stale?: (lock: DaemonLock) => string | undefined; kill?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void; settleMs?: number; goMs?: number; said?: (waits: string) => void },
): Promise<{ held: true } | { held: false; holder: DaemonLock; why: string }> {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const stale = deps.stale ?? ((lock: DaemonLock) => recordStale({ pid: lock.pid, socket: "", stamp: lock.stamp, startedAt: lock.startedAt, args: [], instance: "", sandbox: lock.sandbox }, { sandbox: self.sandbox, bootMs: bootTimeMs() }));
  const kill = deps.kill ?? ((pid, signal) => void process.kill(pid, signal));
  const text = `${JSON.stringify(self)}\n`;
  let unread = 0;
  for (let tries = 0; tries < 200; tries += 1) {
    try {
      writeFileSync(file, text, { flag: "wx", mode: 0o600 });
      await sleep(deps.settleMs ?? 150);
      if (readDaemonLock(file)?.pid === self.pid) return { held: true };
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = readDaemonLock(file);
    // Being written this instant by another: looked at again, a few times, before it is taken for rubbish.
    if (!holder && (unread += 1) <= 5) {
      await sleep(50);
      continue;
    }
    if (holder && holder.pid === self.pid) return { held: true };
    const live = holder !== undefined && !stale(holder) && deps.alive(holder.pid) && deps.isDaemon(holder.pid);
    if (live && holder.stamp === self.stamp) return { held: false, holder, why: `daemon ${holder.pid}, started ${holder.startedAt} from this code, holds this workspace` };
    if (live) {
      deps.said?.(`telling the daemon that holds the workspace (process ${holder.pid}, from other code) to go, for ten seconds at most`);
      try {
        kill(holder.pid, "SIGTERM");
      } catch {}
      for (let waited = 0; deps.alive(holder.pid) && waited < (deps.goMs ?? 10_000); waited += 50) await sleep(50);
      if (deps.alive(holder.pid)) {
        try {
          kill(holder.pid, "SIGKILL");
        } catch {}
        await sleep(100);
      }
    }
    // Nobody's: removed by a rename only one contender wins; the loser finds it gone and tries to create it again.
    try {
      const aside = `${file}.stale-${self.pid}`;
      renameSync(file, aside);
      rmSync(aside, { force: true });
    } catch {}
    unread = 0;
  }
  const holder = readDaemonLock(file) ?? self;
  return { held: false, holder, why: "the workspace's lock could not be taken" };
}

/** Releases the lock if this process holds it. */
export function dropDaemonLock(file: string, pid: number): void {
  if (readDaemonLock(file)?.pid === pid) rmSync(file, { force: true });
}
