// One held-open exec stream to the probe's helper in a sandbox (docs/design/workspace.md 7.1,
// docs/speed/backboard.md "What a client should call"): one token, one `/ws/exec` socket, lines out
// on stdin, lines back on stdout. Requests carry ids and are answered as they finish, so several
// can be in flight. A PROTOTYPE of the connection of build step 3: no reconnect, no resend by id.
//
// Node's own WebSocket is used (no dependency). raildev's gateway certificate is signed by
// raildev's local CA, which the system trust store has and Node's bundled roots do not: the
// process that imports this must run with `--use-system-ca` (test/probe/server.ts is started so).
import { mintToken } from "../../src/raildev.ts";

const BACKBOARD = new URL(process.env.RLOCAL_RAILDEV_GQL ?? "http://localhost:8082/graphql/internal").origin;
const STDOUT = 0x01;
const STDIN = 0x02;
const STDERR = 0x03;

export interface HelperEvent {
  event: string;
  generation?: number;
  ms?: number;
  summary?: string;
  why?: string;
  files?: string[];
  [key: string]: unknown;
}

export class HelperStream {
  closed: string | undefined;
  stderr = "";
  /** Request lines sent and reply lines received, for counting round trips per tool call (W15). */
  sent = 0;
  received = 0;
  openMs = 0;
  private credits = Number.POSITIVE_INFINITY;
  private chunkBytes = 16 * 1024;
  private creditWaiters: Array<() => void> = [];
  private buffer = Buffer.alloc(0);
  private nextId = 0;
  private readonly pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly socket: WebSocket;
  private readonly onEvent: (event: HelperEvent) => void;

  private constructor(socket: WebSocket, onEvent: (event: HelperEvent) => void) {
    this.socket = socket;
    this.onEvent = onEvent;
  }

  /** Mints a shell token, opens the socket and starts `command` with stdin held open. Resolves when the helper's `ready` line arrives. */
  static async open(environmentId: string, sandboxId: string, command: string, onEvent: (event: HelperEvent) => void = () => {}): Promise<HelperStream> {
    const began = performance.now();
    const minted = await fetch(`${BACKBOARD}/api/v1/shell-sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await mintToken()}` },
      body: JSON.stringify({ environmentId, instanceId: sandboxId, kind: "sandbox", scope: "shell" }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!minted.ok) throw new Error(`shell-sessions: HTTP ${minted.status}`);
    const session = (await minted.json()) as { token: string; baseUrl: string };
    const socket = new WebSocket(`${session.baseUrl.replace(/^http/, "ws")}/ws/exec`, ["railway-shell", session.token]);
    socket.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", event => reject(new Error(`could not open the exec stream: ${(event as any).message ?? (event as any).error?.message ?? "socket error"}`)), { once: true });
    });
    const stream = new HelperStream(socket, onEvent);
    let capabilities: (() => void) | undefined;
    let ready: (() => void) | undefined;
    const isReady = new Promise<void>(resolve => (ready = resolve));
    socket.addEventListener("message", event => {
      if (typeof event.data !== "string") {
        const raw = Buffer.from(event.data as ArrayBuffer);
        if (raw[0] === STDOUT) stream.onStdout(raw.subarray(1), ready);
        else if (raw[0] === STDERR) stream.stderr = `${stream.stderr}${raw.subarray(1).toString()}`.slice(-4000);
        return;
      }
      const frame = JSON.parse(event.data) as { type: string; data?: Record<string, unknown> };
      if (frame.type === "exec_capabilities") {
        stream.credits = Number(frame.data?.stdin_chunks ?? 8);
        stream.chunkBytes = Number(frame.data?.stdin_chunk_bytes ?? 16 * 1024);
        capabilities?.();
      } else if (frame.type === "stdin_credit") {
        stream.credits += Number(frame.data?.chunks ?? 1);
        for (const waiter of stream.creditWaiters.splice(0)) waiter();
      } else if (frame.type === "exit") stream.end(`the helper exited with ${frame.data?.exit_code}: ${stream.stderr.trim().split("\n").slice(-3).join(" | ")}`);
      else if (frame.type === "error") stream.end(`gateway: ${JSON.stringify(frame.data)}`);
    });
    socket.addEventListener("close", event => stream.end(`socket closed (${event.code})`));
    socket.addEventListener("error", () => stream.end("socket error"));
    const hello = new Promise<void>(resolve => (capabilities = resolve));
    socket.send(JSON.stringify({ type: "exec_hello", data: {} }));
    await Promise.race([hello, new Promise((_, reject) => setTimeout(() => reject(new Error("no exec_capabilities from the gateway in 15 s")), 15_000))]);
    socket.send(JSON.stringify({ type: "init_exec", data: { command, ephemeral: true } }));
    await Promise.race([
      isReady,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`the helper did not say ready in 30 s: ${stream.closed ?? stream.stderr.slice(-300)}`)), 30_000)),
      new Promise((_, reject) => {
        const poll = setInterval(() => {
          if (stream.closed) {
            clearInterval(poll);
            reject(new Error(stream.closed));
          }
        }, 200);
        void isReady.then(() => clearInterval(poll));
      }),
    ]);
    stream.openMs = Math.round(performance.now() - began);
    return stream;
  }

  private end(why: string): void {
    if (this.closed !== undefined) return;
    this.closed = why;
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`the stream to the sandbox ended: ${why}`));
    }
    this.pending.clear();
    for (const waiter of this.creditWaiters.splice(0)) waiter();
  }

  private onStdout(bytes: Buffer, ready?: () => void): void {
    this.buffer = Buffer.concat([this.buffer, bytes]);
    for (;;) {
      const at = this.buffer.indexOf(0x0a);
      if (at === -1) break;
      const line = this.buffer.subarray(0, at).toString("utf8");
      this.buffer = this.buffer.subarray(at + 1);
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.event) {
        if (message.event === "ready") ready?.();
        this.onEvent(message as HelperEvent);
        continue;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      this.received += 1;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  private async sendLine(text: string): Promise<void> {
    const bytes = Buffer.from(`${text}\n`, "utf8");
    for (let at = 0; at < bytes.length; at += this.chunkBytes) {
      while (this.credits < 1 && this.closed === undefined) await new Promise<void>(resolve => this.creditWaiters.push(resolve));
      if (this.closed !== undefined) throw new Error(`the stream to the sandbox ended: ${this.closed}`);
      this.credits -= 1;
      this.socket.send(Buffer.concat([Buffer.from([STDIN]), bytes.subarray(at, at + this.chunkBytes)]));
    }
  }

  /** One request line, one reply line: one round trip. */
  async call<T = any>(request: Record<string, unknown>, timeoutMs = 120_000): Promise<T> {
    if (this.closed !== undefined) throw new Error(`the stream to the sandbox ended: ${this.closed}`);
    const id = `r${++this.nextId}`;
    const reply = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no reply from the sandbox in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    this.sent += 1;
    await this.sendLine(JSON.stringify({ ...request, id }));
    return reply;
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
    this.end("closed by the client");
  }
}
