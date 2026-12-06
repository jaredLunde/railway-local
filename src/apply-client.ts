import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir, userInfo } from "node:os";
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
  /** "workspace" when the daemon builds each generation itself (RLOCAL_WORKSPACE=1); absent on the old path. */
  mode?: string;
}

/** The variables an apply reads anew on every run; a caller's values for them travel with the request. */
export const PER_APPLY_ENV = ["RLOCAL_START_TIMEOUT_SCALE", "RLOCAL_START_TIMEOUT", "RLOCAL_TIMING_FILE", "RLOCAL_ALWAYS_BUILD", "RLOCAL_PREDEPLOY", "RLOCAL_SAME_DATA"];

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

/**
 * The relay a held stream runs. Down: one JSON line in (`{ id, route, body }`), one JSON line out
 * (`{ id, status, reply }`), each passed to the daemon on its socket. Up: a request the daemon sends to the client is
 * one line out (`{ up, route, body }`), and the client's answer is one line in (`{ up, status, reply }`), handed back
 * to the daemon. In a sandbox (`counted`) a reply line also carries `"session": false` while `rlocal alive` is not
 * running. It holds nothing: when its input ends (the caller's connection dropped) it exits, the daemon sees its
 * client gone, and a caller that reconnects and asks again with the same `id` gets the daemon's kept reply.
 */
export async function relay(stateDir: string, input: NodeJS.ReadableStream = process.stdin, output: (line: string) => void = line => void process.stdout.write(line), counted = Boolean(process.env.RAILWAY_SANDBOX_ID)): Promise<void> {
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
    const answer = await requestServer(stateDir, String(asked.route ?? ""), asked.body, asked.id);
    // In a sandbox, beside the reply and outside it (no route's reply changes): the counted session is not running.
    // A client that reads this starts the session again; nothing is said while it runs (design 4.6).
    output(`${JSON.stringify({ id: asked.id, ...(answer ?? { status: 503, reply: { error: "rlocal's daemon is not answering here" } }), ...(counted && !aliveRunning(stateDir) ? { session: false } : {}) })}\n`);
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
