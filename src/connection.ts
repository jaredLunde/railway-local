import { randomUUID } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mark } from "./timing.ts";

// The held connection from this machine to a sandbox's workspace daemon.
//
// One stream per sandbox, opened once and kept: an exec whose command is the daemon's RELAY (`src/apply-client.ts
// --relay`, one JSON line in, one out), never the daemon itself. A process that reads a stream's stdin gets
// end-of-file when the client's socket drops, so the daemon must not be that process; the relay is, and it is cheap
// to start again. Opening an exec costs 2.3-3.4 s; a request up a stream that is already open costs one round trip
// (about 0.3 s on raildev, measured by the Backboard owner). So every request after the first rides the open stream.
//
//   - Requests carry an id and are PIPELINED: any number may be in flight; a reply is matched to its request by id,
//     in whatever order replies arrive.
//   - RECONNECT is a new relay: when the stream ends with requests unanswered, a new one is opened and those requests
//     are sent again UNDER THE SAME IDS. The daemon keeps each reply under its id, so a request that had already run
//     is answered from the kept reply and does nothing twice.
//   - Bulk (a file of megabytes) does not belong on this stream; it goes through the Files API. Not built here.
//   - A held stream does NOT keep a sandbox alive: the platform's reaper does not count it (measured by the Backboard
//     owner). What does is a durable session whose process runs: the daemon itself is started as one (`startDurable`).
//
// `Connection` knows nothing of how a stream is made: it is given a function that opens one. `sandboxStream` is that
// function for a Railway sandbox, through the public SDK (`railway`), which already speaks the exec protocol.

/** One open stream: lines go in, text comes out, and it ends. */
export interface Stream {
  write(line: string): Promise<void> | void;
  /** Resolves when the stream has ended, for whatever reason. Never rejects. */
  readonly ended: Promise<void>;
  close(): void;
  /** Once ended: why, in the stream's own words (an exit code, what it printed to stderr, a transport error). */
  why?(): string | undefined;
}

export interface Reply<T = unknown> {
  id: string;
  /** The daemon's HTTP status for the request; 503 from the relay when no daemon answers. */
  status: number;
  reply: T;
  /** Milliseconds from sending (or queueing) the request to its reply. */
  ms: number;
}

interface Pending {
  line: string;
  began: number;
  route: string;
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** The stream this request was last written to: it is written once per stream, whoever gets there first. */
  on?: Stream;
}

export interface ConnectionOptions {
  /** How many times in a row a stream may fail to open, or end without having answered anything, before requests in flight are failed. */
  maxReconnects?: number;
  /** Default time a request waits for its reply, across reconnects. */
  timeoutMs?: number;
  /** While serving (`serve`), how long to wait before trying again after the reconnects ran out. */
  serveRetryMs?: number;
  /**
   * Called when a reply says the sandbox's counted session (`rlocal alive`) has ended (design 4.6: every call from
   * outside that finds it ended starts it again). It starts the session; the reply is handed to its caller without
   * waiting for that. Not called again while one start is in flight, nor for `sessionRestartMs` after it (the
   * replies already on their way still say "ended").
   */
  startSession?: () => Promise<unknown>;
  sessionRestartMs?: number;
  /** Told, once per outage, when the stream has not been opened for 2 s: what is waited for and for how long more. */
  tell?: (words: string) => void;
}

/** The route of the line the daemon sends UP a held connection when it has work in hand and no counted session is running. */
export const SESSION_ROUTE = "/session";

/**
 * Whether a reply line says the counted session has ended. Two places, either is enough: the line's own
 * `"session": false` (the relay adds it to any reply while the session is not running, and nothing while it is), and
 * the daemon's state when the reply carries it (`reply.alive.session.running`, `/state` and the replies that hold it).
 */
export function sessionEnded(line: { session?: unknown; reply?: unknown }): boolean {
  if (line.session === false) return true;
  const alive = (line.reply as { alive?: { session?: { running?: unknown } } } | null | undefined)?.alive;
  return alive?.session?.running === false;
}

export class Connection {
  private stream: Stream | undefined;
  private opening: Promise<void> | undefined;
  private readonly pending = new Map<string, Pending>();
  private buffer = "";
  private closed = false;
  private failures = 0;
  /** Streams opened over this connection's life (1 when it never had to reconnect). */
  streams = 0;

  private readonly open: (onText: (text: string) => void) => Promise<Stream>;
  private readonly options: ConnectionOptions;

  constructor(open: (onText: (text: string) => void) => Promise<Stream>, options: ConnectionOptions = {}) {
    this.open = open;
    this.options = options;
  }

  /** Session starts asked for by this connection (0 when no reply ever said the session had ended). */
  sessionStarts = 0;
  private sessionStarting = false;
  private sessionStartedAt = -Infinity;
  private restartSession(): void {
    const start = this.options.startSession;
    if (!start || this.closed || this.sessionStarting || performance.now() - this.sessionStartedAt < (this.options.sessionRestartMs ?? 30_000)) return;
    this.sessionStarting = true;
    this.sessionStarts += 1;
    mark("session:start", {});
    void Promise.resolve()
      .then(start)
      .then(
        () => void mark("session:started", {}),
        error => void mark("session:start-failed", { why: (error instanceof Error ? error.message : String(error)).split("\n")[0] }),
      )
      .finally(() => {
        this.sessionStarting = false;
        this.sessionStartedAt = performance.now();
      });
  }

  /** Sends one request to the daemon and resolves with its reply. Safe to call any number of times at once. */
  request<T = unknown>(route: string, body: unknown = {}, options: { id?: string; timeoutMs?: number } = {}): Promise<Reply<T>> {
    if (this.closed) return Promise.reject(new Error("The connection is closed."));
    const id = options.id ?? randomUUID();
    if (this.pending.has(id)) return Promise.reject(new Error(`A request with id ${id} is already in flight.`));
    const line = `${JSON.stringify({ id, route, body })}\n`;
    return new Promise<Reply<T>>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? 120_000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`No reply to ${route} (${id}) in ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.pending.set(id, { line, began: performance.now(), route, resolve: resolve as (reply: Reply) => void, reject, timer });
      void this.send(id);
    });
  }

  /** Ends the stream and fails whatever is still in flight. */
  close(): void {
    this.closed = true;
    this.stream?.close();
    this.stream = undefined;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`The connection was closed before ${entry.route} (${id}) was answered.`));
    }
    this.pending.clear();
  }

  private async send(id: string): Promise<void> {
    await this.ensure();
    const entry = this.pending.get(id);
    // Gone (answered by a resend, timed out) or no stream (the reconnects ran out and it was failed): nothing to write.
    if (!entry || !this.stream) return;
    await this.write(entry, this.stream);
  }

  private async write(entry: Pending, stream: Stream): Promise<void> {
    if (entry.on === stream) return;
    entry.on = stream;
    try {
      await stream.write(entry.line);
    } catch {
      // The stream is ending; when it has, this request is sent again on the next one.
    }
  }

  /** Makes sure a stream is open; on a new stream, everything unanswered is sent again under its own id. */
  private ensure(): Promise<void> {
    if (this.stream) return Promise.resolve();
    this.opening ??= (async () => {
      while (!this.stream && !this.closed) {
        try {
          const began = performance.now();
          this.buffer = "";
          const stream = await this.open(text => this.receive(text));
          this.streams += 1;
          mark("stream:open", { ms: Math.round(performance.now() - began), streams: this.streams, resend: this.pending.size });
          this.stream = stream;
          const answeredBefore = this.answered;
          void stream.ended.then(() => {
            if (this.stream !== stream) return;
            this.stream = undefined;
            mark("stream:ended", { unanswered: this.pending.size });
            // A stream that answered something was a working one: its end is not a failure to connect.
            this.failures = this.answered > answeredBefore ? 0 : this.failures + 1;
            // Nothing to send and nobody to serve: the stream is opened again when there is.
            if (this.closed || (this.pending.size === 0 && !this.handler)) return;
            if (this.failures > (this.options.maxReconnects ?? 3)) {
              this.fail(new Error(`The stream to the sandbox ended, and a new one could not be kept open${stream.why?.() ? `: ${stream.why()}` : "."}`));
              // Serving: the daemon can only reach this side over a stream, so it is tried again, unhurried, for as long as a handler is set.
              if (this.handler) setTimeout(() => void (this.handler && !this.closed && this.ensure()), this.options.serveRetryMs ?? 5000).unref?.();
              return;
            }
            // Reconnect: the same requests, the same ids.
            void this.ensure();
          });
          for (const entry of [...this.pending.values()]) await this.write(entry, stream);
          this.failingSince = undefined;
          this.toldFailing = false;
        } catch (error) {
          this.failures += 1;
          this.failingSince ??= performance.now();
          if (!this.toldFailing && performance.now() - this.failingSince >= 2000) {
            this.toldFailing = true;
            this.options.tell?.(`the sandbox cannot be reached (${(error instanceof Error ? error.message : String(error)).split("\n")[0]}); trying again for about 15 s, and what was sent is sent again under the same id, so it is carried out once`);
          }
          // Could not be opened at all (the platform's API did not answer: "fetch failed"): tried for about 15 s, not
          // 2, so a moment without the network is ridden out. A stream that opens and ends at once (the sandbox is
          // gone) still fails after three, above.
          if (this.failures > (this.options.maxReconnects ?? 7)) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
            if (!this.handler) return;
            // Serving: keep trying to be reachable, unhurried.
            await new Promise(resolve => setTimeout(resolve, this.options.serveRetryMs ?? 5000));
            continue;
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(4000, 100 * 2 ** this.failures)));
        }
      }
    })().finally(() => (this.opening = undefined));
    return this.opening;
  }

  private answered = 0;
  private failingSince: number | undefined;
  private toldFailing = false;

  private receive(text: string): void {
    this.buffer += text;
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end === -1) return;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line.startsWith("{")) continue;
      let parsed: { id?: unknown; status?: unknown; reply?: unknown; up?: unknown; route?: unknown; body?: unknown; relay?: unknown };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        continue;
      }
      // A request coming UP the stream: the daemon asks, this side answers (`serve`).
      if (typeof parsed.up === "string") {
        // The daemon's own ask, "there is work in hand and no counted session is running" (decision long-think-2): an
        // attached client that is silent (a door holding a forward, an open panel) makes no call whose reply could
        // say so. Answered by this connection itself, handler or not, through the same one-start gate as a reply.
        if (parsed.route === SESSION_ROUTE) {
          const can = Boolean(this.options.startSession);
          this.restartSession();
          this.writeUp(`${JSON.stringify({ up: parsed.up, status: can ? 200 : 501, reply: can ? { starting: true } : { error: "this client cannot start the sandbox's session" } })}\n`);
          continue;
        }
        void this.answerUp(parsed.up, String(parsed.route ?? ""), parsed.body);
        continue;
      }
      if (sessionEnded(parsed)) this.restartSession();
      const entry = typeof parsed.id === "string" ? this.pending.get(parsed.id) : undefined;
      // A reply nobody waits for: a request that was answered twice across a reconnect, or timed out here.
      if (!entry) continue;
      this.pending.delete(parsed.id as string);
      clearTimeout(entry.timer);
      this.answered += 1;
      const ms = Math.round(performance.now() - entry.began);
      mark("stream:reply", { route: entry.route, ms, status: Number(parsed.status) });
      // The relay's own marks, beside the first reply a new relay gives (src/apply-client.ts `relay`; epoch ms on
      // the sandbox's clock): when its process began, when its code was loaded, when the request's line reached it,
      // how long the daemon took. Kept as they are: they say where the first request on a stream waited.
      const relayed = relayMarksOf(parsed.relay);
      if (relayed) mark("stream:relay", { route: entry.route, ...relayed });
      entry.resolve({ id: parsed.id as string, status: Number(parsed.status), reply: parsed.reply, ms });
    }
  }

  // ---- requests that come up the stream ----
  //
  // The daemon can ask too: a line `{ "up": "<id>", "route": "…", "body": … }` on the relay's output is a request
  // from inside the sandbox (a tool run by an agent whose home is that sandbox, aimed at a fork or at Backboard). It
  // is answered with ONE line down the same stream, `{ "up": "<id>", "status": <n>, "reply": … }`. The id is the
  // daemon's. A reply is kept under its id (the last 1,024): when the stream drops before the answer arrives, the
  // daemon asks again under the same id on the next relay and gets the kept reply; the handler does not run twice.
  // With no handler set the answer is 501, so a daemon never waits on a client that cannot serve it. While a handler
  // IS set the stream is held open and reopened on every drop (see `serve`), so the daemon's "no client attached"
  // is true only while this side is really gone.

  private handler: ((route: string, body: unknown) => Promise<{ status: number; reply: unknown } | unknown>) | undefined;
  private readonly upReplies = new Map<string, Promise<string>>();

  /**
   * Opens the stream now, with nothing to send: the relay starts in the sandbox (a Node process: seconds on a busy
   * guest) while this side does something else that has to happen anyway, so the first request does not wait for
   * it. Never waited for, never a failure of the caller's: a stream that cannot be opened is opened by the first
   * request as before.
   */
  warm(): void {
    if (this.closed || this.stream) return;
    mark("stream:warm", {});
    void this.ensure().catch(() => undefined);
  }

  /** Serves the requests the daemon sends up this connection. One handler; setting it again replaces it. */
  serve(handler: ((route: string, body: unknown) => Promise<{ status: number; reply: unknown } | unknown>) | undefined): void {
    this.handler = handler;
    // A connection that serves keeps its stream open: the daemon cannot ask over a stream that is not there. It is
    // opened now and reopened whenever it drops, without waiting for this side to have something to send.
    if (handler && !this.closed) void this.ensure();
  }

  private async answerUp(id: string, route: string, body: unknown): Promise<void> {
    let line = this.upReplies.get(id);
    if (!line) {
      const handler = this.handler;
      line = (async () => {
        if (!handler) return `${JSON.stringify({ up: id, status: 501, reply: { error: "no client on your machine is serving requests from this sandbox" } })}\n`;
        try {
          const answer = await handler(route, body);
          const shaped = answer && typeof answer === "object" && typeof (answer as { status?: unknown }).status === "number" && "reply" in (answer as object) ? (answer as { status: number; reply: unknown }) : { status: 200, reply: answer };
          return `${JSON.stringify({ up: id, status: shaped.status, reply: shaped.reply ?? null })}\n`;
        } catch (error) {
          return `${JSON.stringify({ up: id, status: 500, reply: { error: error instanceof Error ? error.message : String(error) } })}\n`;
        }
      })();
      // Only an answer a handler gave is kept: "nobody is serving" must not outlive the moment it was true.
      if (handler) {
        this.upReplies.set(id, line);
        if (this.upReplies.size > 1024) this.upReplies.delete(this.upReplies.keys().next().value!);
      }
    }
    const text = await line;
    mark("stream:up", { route });
    try {
      await this.stream?.write(text);
    } catch {
      // The stream is ending: the daemon asks again on the next one, and the kept reply answers it.
    }
  }

  private writeUp(text: string): void {
    void Promise.resolve()
      .then(() => this.stream?.write(text))
      .catch(() => {});
  }

  private fail(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${error.message} (${entry.route}, ${id})`));
    }
    this.pending.clear();
    this.failures = 0;
  }
}

/** A relay's marks as a reply line carries them, numbers only. Pure. Undefined when the line carries none. */
export function relayMarksOf(given: unknown): { startedAt: number; relayAt: number; lineAt: number; askedMs: number; wroteAt: number; n: number; loadMs: number; lineWaitMs: number } | undefined {
  if (!given || typeof given !== "object") return undefined;
  const marks = given as Record<string, unknown>;
  const n = (key: string): number => (typeof marks[key] === "number" ? (marks[key] as number) : Number.NaN);
  const [startedAt, relayAt, lineAt] = [n("startedAt"), n("relayAt"), n("lineAt")];
  if (![startedAt, relayAt, lineAt].every(Number.isFinite)) return undefined;
  // `loadMs`: the relay's process began to its code being loaded. `lineWaitMs`: loaded to the request's line arriving (negative never: a line cannot be read before the code runs).
  return { startedAt, relayAt, lineAt, askedMs: n("askedMs"), wroteAt: n("wroteAt"), n: n("n"), loadMs: relayAt - startedAt, lineWaitMs: Math.max(0, lineAt - relayAt) };
}

/** The command a held stream runs in a sandbox: the daemon's relay, from the project's directory there. */
export const relayCommand = (projectDir: string, toolDir = "/opt/rlocal"): string =>
  `cd ${projectDir} && NODE_COMPILE_CACHE=${RELAY_COMPILE_CACHE} exec node --experimental-strip-types --disable-warning=ExperimentalWarning ${toolDir}/src/apply-client.ts --relay`;

/**
 * Where the relay's Node keeps its compiled code between starts (\`NODE_COMPILE_CACHE\`; a Node that does not know
 * the variable ignores it). Under /tmp: on the sandbox's disk, so a copy carries it, and in no tree a save vouches
 * for, so writing it never looks like the disk moving. What it saves in a guest is not measured yet: the relay's
 * own marks (\`stream:relay\`: \`loadMs\`) say.
 */
export const RELAY_COMPILE_CACHE = "/tmp/rlocal-relay-compile-cache";

/**
 * The command of a sandbox's counted session: in a sandbox `rlocal up --serve --durable` is `rlocal alive`, which
 * starts the daemon beside it if none of this code is there and ends one linger after the last work (src/alive.ts).
 * Safe to run at any time: the daemon stays, the session is replaced.
 */
export const sessionCommand = (projectDir: string, toolDir = "/opt/rlocal"): string => `cd ${projectDir} && RLOCAL_WORKSPACE=1 NO_COLOR=1 exec ${toolDir}/bin/rlocal up --serve --durable`;

/** One raildev sandbox, as this file reaches it: the platform's id, its environment, and where the workspace is inside. */
export interface SandboxTarget {
  sandboxId: string;
  environmentId: string;
  /** The workspace inside: `/work/<project>`. */
  projectDir: string;
}

/**
 * The public SDK's handle on a sandbox (`railway` on npm). One per sandbox per process: `Sandbox.connect` is a read
 * of the sandbox through Backboard, and every socket the handle opens afterwards mints its own session token, so a
 * reconnect never presents an expired one. The SDK's own socket (Node's `https`) is used: nothing is handed in.
 */
const handles = new Map<string, Promise<SdkSandbox>>();
export function sdkSandbox(target: Pick<SandboxTarget, "sandboxId" | "environmentId">): Promise<SdkSandbox> {
  const key = `${target.environmentId}/${target.sandboxId}`;
  let handle = handles.get(key);
  if (!handle) {
    handle = (async () => {
      const [{ Sandbox }, { streamOptions }] = await Promise.all([import("railway") as unknown as Promise<{ Sandbox: { connect(id: string, options: Record<string, unknown>): Promise<SdkSandbox> } }>, import("./raildev.ts")]);
      return Sandbox.connect(target.sandboxId, { ...(await streamOptions()), environmentId: target.environmentId });
    })();
    handles.set(key, handle);
    // A failed connect is not kept: the next caller asks again.
    handle.catch(() => handles.get(key) === handle && handles.delete(key));
  }
  return handle;
}

/**
 * Opens streams to one raildev sandbox: an EPHEMERAL exec with its stdin kept open, running the relay. Ephemeral
 * because the relay is nothing to come back to (it holds no state, and it is not what keeps the sandbox alive);
 * each call of the returned function is a new socket and a new relay.
 */
export function sandboxStream(target: SandboxTarget): (onText: (text: string) => void) => Promise<Stream> {
  return async onText => {
    const sandbox = await sdkSandbox(target);
    let stderr = "";
    let why: string | undefined;
    const handle = sandbox.exec(relayCommand(target.projectDir), { stdin: true, ephemeral: true, captureOutput: false, onStdout: onText, onStderr: (chunk: string) => (stderr = (stderr + chunk).slice(-600)) });
    const ended = Promise.resolve(handle).then(
      result => void (why = `the relay exited ${(result as { exitCode?: number | null } | undefined)?.exitCode ?? "?"}${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`),
      error => void (why = error instanceof Error ? error.message : String(error)),
    );
    return {
      write: line => handle.stdin.write(line),
      ended,
      close: () => void handle.stdin.end().catch(() => {}),
      why: () => why,
    };
  };
}

/**
 * Starts a command in a sandbox as a DURABLE session and leaves it running there: the session outlives this socket
 * and this process, and while its process runs the platform's reaper does not take the sandbox (the only thing
 * besides a heartbeat that holds it: measured, docs/speed/backboard.md). This is how the workspace daemon is started
 * (`daemonCommand`): it reads nothing from stdin, which is closed at once. Resolves, once the platform has confirmed
 * the session, with the session's name (the SDK's choice, `sdk-<uuid>`; `sandbox.sessions()` lists it while it runs).
 */
export async function startDurable(target: Pick<SandboxTarget, "sandboxId" | "environmentId">, command: string): Promise<{ session: string; ms: number }> {
  const began = performance.now();
  const sandbox = await sdkSandbox(target);
  const handle = sandbox.exec(command, { captureOutput: false });
  // Settled by the detach with what was captured (nothing); a failure to start is the detach's to report.
  Promise.resolve(handle).catch(() => {});
  const session = await handle.detach();
  const ms = Math.round(performance.now() - began);
  mark("durable:started", { box: target.sandboxId, ms });
  return { session, ms };
}

/**
 * Starts a sandbox's counted session (`sessionCommand`), at most one start per sandbox at a time in this process and
 * none within `quietMs` of the last: a bring-up starts it, and the replies it gets while the daemon is still coming
 * up say "no session" too; those must not start a second one beside it (two daemons starting at the same moment
 * displaced each other: found live). `force` is for a caller that has seen for itself that the daemon cannot be
 * reached. Resolves with undefined when it did not start one. Two PROCESSES can still start one each at the same
 * moment; that is the daemon's to make harmless (the later session replaces the earlier, and a daemon that is
 * displaced leaves the survivor's socket alone: src/cli.ts).
 */
const sessionStarts = new Map<string, { at: number; flight?: Promise<{ session: string; ms: number }> }>();
export const SESSION_QUIET_MS = 45_000;
export async function startSession(target: SandboxTarget, options: { force?: boolean; quietMs?: number; start?: typeof startDurable } = {}): Promise<{ session: string; ms: number } | undefined> {
  const key = `${target.environmentId}/${target.sandboxId}`;
  const last = sessionStarts.get(key);
  if (last?.flight) return options.force ? last.flight : void (await last.flight.catch(() => undefined));
  if (last && !options.force && performance.now() - last.at < (options.quietMs ?? SESSION_QUIET_MS)) return undefined;
  const flight = (options.start ?? startDurable)(target, sessionCommand(target.projectDir));
  const entry = { at: performance.now(), flight };
  sessionStarts.set(key, entry);
  try {
    return await flight;
  } finally {
    entry.flight = undefined;
    entry.at = performance.now();
  }
}

/**
 * Bulk goes through the Files API, never the stream (the stream's stdin is flow controlled: 1 MB took 7.8 s there
 * against 2.0 s here, docs/speed/backboard.md). The file appears under its name only when it is whole: it is written
 * beside it and renamed.
 */
export async function uploadFile(target: Pick<SandboxTarget, "sandboxId" | "environmentId">, path: string, data: Uint8Array): Promise<void> {
  await writeWhole((await sdkSandbox(target)).files, path, data);
}

/**
 * A file put in place whole: written beside its name (`<path>.part`) and renamed onto it, so a reader sees the old
 * file or the new one and never part of one. The bytes are the ones given; nothing is left beside the file. The
 * mode is the Files API's own (the SDK creates files `0644` and is passed no other).
 */
export async function writeWhole(files: { write(path: string, data: Uint8Array): Promise<unknown>; rename(from: string, to: string): Promise<unknown> }, path: string, data: Uint8Array): Promise<void> {
  await files.write(`${path}.part`, data);
  await files.rename(`${path}.part`, path);
}

/** Reads a file of the sandbox whole, as bytes, through the Files API. */
export async function downloadFile(target: Pick<SandboxTarget, "sandboxId" | "environmentId">, path: string): Promise<Buffer> {
  return Buffer.from(await (await sdkSandbox(target)).files.read(path, { format: "bytes" }));
}

/**
 * One command in a sandbox, its output returned: an ephemeral exec on a socket of its own (about a second on raildev,
 * most of it the socket). For work that is off any reply path and is not a request to the daemon (an export's bundle).
 */
export async function execOnce(target: Pick<SandboxTarget, "sandboxId" | "environmentId">, command: string, options: { cwd?: string; timeoutSec?: number } = {}): Promise<{ status: number; output: string }> {
  const sandbox = await sdkSandbox(target);
  const result = (await sandbox.exec(command, { ephemeral: true, captureOutput: true, ...(options.cwd ? { cwd: options.cwd } : {}), timeoutSec: options.timeoutSec ?? 120 })) as { exitCode: number | null; stdout: string; stderr: string };
  return { status: result.exitCode ?? 1, output: `${result.stdout}${result.stderr}` };
}

/**
 * The channel the workspace tools use for a sandbox (mcp/workspace.ts `Channel`): one request to the daemon, one
 * reply, on the held connection. Rejects when the daemon cannot be reached or refuses the request.
 */
export function channelTo(target: SandboxTarget): { request(route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown> } {
  return {
    async request(route, body, options = {}) {
      const answer = await connectionTo(target).request(route, body, options);
      if (answer.status === 503) throw new Error(`No workspace daemon is answering in sandbox ${target.sandboxId.slice(0, 8)}. railway_up starts it; then call this again.`);
      if (answer.status !== 200 && answer.status !== 423) throw new Error(`The workspace daemon refused ${route} (${answer.status}): ${String((answer.reply as { error?: unknown } | null)?.error ?? JSON.stringify(answer.reply)).slice(0, 400)}`);
      return answer.reply;
    },
  };
}

/** The sessions of a sandbox the platform lists (durable execs and shells, running or recently ended). */
export async function sessionsOf(target: Pick<SandboxTarget, "sandboxId" | "environmentId">): Promise<Array<{ name: string; running: boolean; exitCode: number | null }>> {
  return (await (await sdkSandbox(target)).sessions()) ?? [];
}

/**
 * The connection to one sandbox's daemon, one per sandbox per process: every caller in this process (the tools, the
 * exporter) shares the one held stream and its pipelining.
 */
const connections = new Map<string, Connection>();
export function connectionTo(target: SandboxTarget): Connection {
  const key = `${target.environmentId}/${target.sandboxId}`;
  let connection = connections.get(key);
  // Every caller gets the lifetime rule with the connection: a reply that says the counted session ended starts it.
  if (!connection) connections.set(key, (connection = new Connection(streamTo(target), { startSession: () => startSession(target), tell: words => void process.stderr.write(`  ${words}\n`) })));
  return connection;
}

// ---- a stream lent by a process that already holds one (decision borrowed-stream) ------------------------------------
//
// A command is a new process: its own stream to a sandbox costs the client's start, the exec, and the platform
// starting the relay in the guest (3.4 and 3.5 s in run 32) before its first request is read. A long-lived process on
// the same machine (the MCP server) already holds a stream to that sandbox. It LENDS it: a unix socket (`lentPathFor`),
// speaking the stream's own lines (`{ id, route, body }` in, `{ id, status, reply }` out), each request
// sent on up the held connection UNDER THE SAME ID. The command BORROWS it: `RLOCAL_VIA` names the socket and
// `RLOCAL_VIA_SANDBOX` the one sandbox it reaches. Nothing is left running that was not running already.
//
//   - A socket that cannot be reached, or that ends (no lender, a lender that died or could not get a request
//     answered) is not a failure: the command opens its own stream as before, and stays on it. Requests in flight are sent again there under the same ids, and the daemon
//     answers a request it has already run from the reply it kept, so nothing is done twice.
//   - A borrower that dies takes nothing with it: what it asked is still carried out and answered to nobody. What it
//     HELD in the sandbox (a seal) is held by the token and the clock it was asked with, never by this stream, which
//     outlives the borrower by design.
//   - Only requests DOWN are lent. What the daemon sends up the held stream stays the lender's to answer.

/** How long the lender waits for the daemon's reply to a lent request: longer than any caller waits (an unseal: 20 minutes). */
const LENT_TIMEOUT_MS = 30 * 60_000;

/** The socket and the sandbox this process was told it may borrow a stream to, or undefined. */
export function viaOf(env: NodeJS.ProcessEnv = process.env): { path: string; sandboxId: string } | undefined {
  const path = (env.RLOCAL_VIA ?? "").trim();
  const sandboxId = (env.RLOCAL_VIA_SANDBOX ?? "").trim();
  return path && sandboxId ? { path, sandboxId } : undefined;
}

/**
 * Where a process lends its stream to one sandbox: in the temporary directory, not beside the checkout, because a unix
 * socket's path is at most about a hundred bytes. Named by the lender's pid and the sandbox, so two lenders never share one.
 */
export const lentPathFor = (sandboxId: string, pid: number = process.pid): string => join(tmpdir(), `rlocal-lent-${pid}-${sandboxId.replace(/[^0-9a-zA-Z]/g, "").slice(0, 12)}.sock`);

/** A stream that is a lender's socket. Rejects when the socket cannot be connected to. */
export function borrowedStream(path: string): (onText: (text: string) => void) => Promise<Stream> {
  return onText =>
    new Promise<Stream>((resolve, reject) => {
      const socket = connect(path);
      let why: string | undefined;
      let finish: () => void = () => undefined;
      const ended = new Promise<void>(done => (finish = done));
      socket.setEncoding("utf8");
      socket.once("connect", () =>
        resolve({
          write: line => new Promise<void>((written, failed) => socket.write(line, error => (error ? failed(error) : written()))),
          ended,
          close: () => socket.destroy(),
          why: () => why,
        }),
      );
      socket.on("data", text => onText(String(text)));
      socket.on("error", error => {
        why = `the lent stream's socket: ${error.message}`;
        reject(error);
      });
      socket.on("close", () => finish());
    });
}

/**
 * How a stream to a sandbox is opened by this process: the lent one when one was named for this very sandbox and its
 * socket answers, its own otherwise. Once its own, always its own: a lender that went away is not asked again.
 */
export function streamTo(target: SandboxTarget, own: (onText: (text: string) => void) => Promise<Stream> = sandboxStream(target), via = viaOf()): (onText: (text: string) => void) => Promise<Stream> {
  if (!via || via.sandboxId !== target.sandboxId) return own;
  let lent = true;
  return async onText => {
    if (lent) {
      try {
        const stream = await borrowedStream(via.path)(onText);
        mark("stream:borrowed", { box: target.sandboxId });
        // A lent stream that ends (the lender stopped, died, or could not get a request answered) is not asked for
        // again: the next stream is this process's own.
        // (Closed by this process, a command that is done, is neither: nothing is said.)
        let closedHere = false;
        void stream.ended.then(() => {
          if (!lent || closedHere) return;
          lent = false;
          mark("stream:not-lent", { box: target.sandboxId, why: stream.why?.() ?? "the lent stream ended" });
        });
        return { ...stream, close: () => ((closedHere = true), stream.close()) };
      } catch (error) {
        lent = false;
        mark("stream:not-lent", { box: target.sandboxId, why: (error instanceof Error ? error.message : String(error)).split("\n")[0] });
      }
    }
    return own(onText);
  };
}

/** A stream being lent: its socket, and how many requests it has carried. */
export interface Lending {
  readonly path: string;
  carried(): number;
  /** Stops lending, ends the borrowers' sockets and removes the socket's file. Requests already sent up are still carried out; their borrowers get no answer here. */
  close(): void;
}

/**
 * Lends a held connection on a unix socket (mode 600: this user's processes only). Each line a borrower writes is one
 * request, sent up the connection under the borrower's id and answered with one line. A line seen again under an id
 * still in flight or lately answered (a borrower that reconnected) gets that one answer: the request is not sent
 * twice from here. A request the connection could not get answered ends that borrower's socket: it goes on over a
 * stream of its own, so borrowing is never worse than not borrowing.
 */
export function lendConnection(connection: Pick<Connection, "request">, path: string): Promise<Lending> {
  const answers = new Map<string, Promise<string>>();
  let carried = 0;
  const answer = (id: string, route: string, body: unknown): Promise<string> => {
    let known = answers.get(id);
    if (!known) {
      carried += 1;
      known = connection.request(route, body, { id, timeoutMs: LENT_TIMEOUT_MS }).then(
        reply => `${JSON.stringify({ id, status: reply.status, reply: reply.reply, lent: true })}\n`,
        () => "",
      );
      answers.set(id, known);
      if (answers.size > 1024) answers.delete(answers.keys().next().value as string);
    }
    return known;
  };
  const borrowers = new Set<{ destroy(): unknown }>();
  const server = createServer(socket => {
    let buffer = "";
    borrowers.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    socket.on("close", () => borrowers.delete(socket));
    socket.on("data", text => {
      buffer += String(text);
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end === -1) return;
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        let asked: { id?: unknown; route?: unknown; body?: unknown };
        try {
          asked = JSON.parse(line) as typeof asked;
        } catch {
          continue;
        }
        if (typeof asked.id !== "string" || typeof asked.route !== "string") continue;
        // No answer to give (the held connection was closed, or could not keep a stream): the borrower's socket is
        // ended, never answered with a failure of this side's, so it asks again over a stream of its own.
        void answer(asked.id, asked.route, asked.body).then(said => void (socket.destroyed || (said ? socket.write(said) : socket.destroy())));
      }
    });
  });
  return new Promise<Lending>((resolve, reject) => {
    rmSync(path, { force: true });
    server.once("error", reject);
    server.listen(path, () => {
      try {
        chmodSync(path, 0o600);
      } catch {
        // The directory's own mode still applies.
      }
      // A lender does not stay alive to lend: the process that holds the stream decides when it ends.
      server.unref();
      resolve({
        path,
        carried: () => carried,
        close() {
          server.close();
          // A borrower still connected is told at once, by its socket ending: it goes on over a stream of its own.
          for (const borrower of borrowers) borrower.destroy();
          rmSync(path, { force: true });
        },
      });
    });
  });
}

/** Closes and forgets the connection to a sandbox (it was destroyed, or this process is done with it). */
export function disconnect(target: Pick<SandboxTarget, "sandboxId" | "environmentId">): void {
  const key = `${target.environmentId}/${target.sandboxId}`;
  connections.get(key)?.close();
  connections.delete(key);
  handles.delete(key);
  sessionStarts.delete(key);
}

/**
 * Closes every held connection of this process. A command that is done calls it: an open stream is a live socket,
 * and a process that holds one does not end by itself.
 */
export function disconnectAll(): void {
  for (const connection of connections.values()) connection.close();
  connections.clear();
  handles.clear();
}

export interface SdkSandbox {
  exec(command: string, options: { stdin?: boolean; ephemeral?: boolean; captureOutput: boolean; cwd?: string; timeoutSec?: number; onStdout?: (chunk: string) => void; onStderr?: (chunk: string) => void }): PromiseLike<unknown> & { stdin: { write(data: string): Promise<void>; end(): Promise<void> }; detach(): Promise<string> };
  sessions(): Promise<Array<{ name: string; running: boolean; exitCode: number | null }> | null>;
  heartbeat(): Promise<unknown>;
  files: {
    read(path: string, options: { format: "bytes" }): Promise<Uint8Array>;
    write(path: string, data: Uint8Array | string, options?: Record<string, unknown>): Promise<unknown>;
    rename(from: string, to: string): Promise<void>;
    remove(path: string): Promise<void>;
  };
}
