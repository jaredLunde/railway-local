import { randomUUID } from "node:crypto";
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
//     owner). Lifetime is `rlocal-alive`'s job (a durable session), which is a later step; until it exists, a
//     sandbox held only by a stream is reaped at its idle timeout.
//
// This file knows nothing of how a stream is made: `Connection` is given a function that opens one. `sandboxStream`
// is that function for a Railway sandbox, through the public SDK (`railway`), which already speaks the exec protocol.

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
            if (this.closed || this.pending.size === 0) return;
            if (this.failures > (this.options.maxReconnects ?? 3)) return this.fail(new Error(`The stream to the sandbox ended, and a new one could not be kept open${stream.why?.() ? `: ${stream.why()}` : "."}`));
            // Reconnect: the same requests, the same ids.
            void this.ensure();
          });
          for (const entry of [...this.pending.values()]) await this.write(entry, stream);
        } catch (error) {
          this.failures += 1;
          if (this.failures > (this.options.maxReconnects ?? 3)) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(2000, 100 * 2 ** this.failures)));
        }
      }
    })().finally(() => (this.opening = undefined));
    return this.opening;
  }

  private answered = 0;

  private receive(text: string): void {
    this.buffer += text;
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end === -1) return;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line.startsWith("{")) continue;
      let parsed: { id?: unknown; status?: unknown; reply?: unknown };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        continue;
      }
      const entry = typeof parsed.id === "string" ? this.pending.get(parsed.id) : undefined;
      // A reply nobody waits for: a request that was answered twice across a reconnect, or timed out here.
      if (!entry) continue;
      this.pending.delete(parsed.id as string);
      clearTimeout(entry.timer);
      this.answered += 1;
      const ms = Math.round(performance.now() - entry.began);
      mark("stream:reply", { route: entry.route, ms, status: Number(parsed.status) });
      entry.resolve({ id: parsed.id as string, status: Number(parsed.status), reply: parsed.reply, ms });
    }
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

/** The command a held stream runs in a sandbox: the daemon's relay, from the project's directory there. */
export const relayCommand = (projectDir: string, toolDir = "/opt/rlocal"): string =>
  `cd ${projectDir} && exec node --experimental-strip-types --disable-warning=ExperimentalWarning ${toolDir}/src/apply-client.ts --relay`;

/**
 * Opens streams to one raildev sandbox through the public SDK: `Sandbox.connect`, then an exec with its stdin kept
 * open. Each call of the returned function is a new connection with a fresh session (a socket opened with an expired
 * session token is refused, so a reconnect never reuses one).
 */
export function sandboxStream(target: { sandboxId: string; environmentId: string; projectDir: string; webSocket?: unknown }): (onText: (text: string) => void) => Promise<Stream> {
  return async onText => {
    // The exec endpoint wants request headers on the socket, which Node's built-in WebSocket cannot send (and the SDK
    // recurses on its error event): the `ws` package's is the one that works. A caller may hand one in.
    const webSocket = target.webSocket ?? (await import("ws" as string).then(module => (module as { WebSocket?: unknown; default?: unknown }).WebSocket ?? (module as { default?: unknown }).default).catch(() => undefined));
    if (!webSocket) throw new Error("The held connection to a sandbox needs the `ws` package, which is not installed here (npm install ws).");
    const [{ Sandbox }, { streamOptions }] = await Promise.all([import("railway") as Promise<{ Sandbox: { connect(id: string, options: Record<string, unknown>): Promise<SdkSandbox> } }>, import("./raildev.ts")]);
    const sandbox = await Sandbox.connect(target.sandboxId, { ...(await streamOptions()), environmentId: target.environmentId, webSocketImpl: webSocket });
    let stderr = "";
    let why: string | undefined;
    const handle = sandbox.exec(relayCommand(target.projectDir), { stdin: true, captureOutput: false, onStdout: onText, onStderr: (chunk: string) => (stderr = (stderr + chunk).slice(-600)) });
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

interface SdkSandbox {
  exec(command: string, options: { stdin: boolean; captureOutput: boolean; onStdout: (chunk: string) => void; onStderr?: (chunk: string) => void }): PromiseLike<unknown> & { stdin: { write(data: string): Promise<void>; end(): Promise<void> } };
}
