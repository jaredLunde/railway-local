// A DevTools-protocol client for a page of an app that is ALREADY running with a debugging port: the T3 Code
// desktop app (Electron), which test/t3/cdp.ts cannot drive because that file launches its own Chrome and opens
// its own tab. Node's built-in WebSocket and fetch, no browser library. The film is taken the same way as
// test/t3/cdp.ts takes it (Chrome's screencast of the page, frames on disk, test/t3/encode.swift), so a door-A
// film and a door-B film are made by the same means.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined | false | null>, everyMs = 400): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`);
    await sleep(everyMs);
  }
}

interface Target {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

export const targets = async (port: number): Promise<Target[]> => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Target[];

export class Page {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  readonly console: string[] = [];
  private film?: { dir: string; out: string; started: number; last: number; count: number; bytes: number; lines: string[]; fps: number };

  private readonly socket: WebSocket;
  readonly target: Target;

  private constructor(socket: WebSocket, target: Target) {
    this.socket = socket;
    this.target = target;
    socket.addEventListener("message", event => this.receive(JSON.parse(String(event.data))));
  }

  /** Attaches to the first page target whose URL satisfies `pick` (the app's main window). */
  static async attach(port: number, pick: (target: Target) => boolean, timeoutMs = 60_000): Promise<Page> {
    const target = await waitFor("a page target on the debugging port", timeoutMs, async () => (await targets(port)).find(entry => entry.type === "page" && entry.webSocketDebuggerUrl && pick(entry)));
    const socket = new WebSocket(target.webSocketDebuggerUrl!);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("could not connect to the page's DevTools socket")), { once: true });
    });
    const page = new Page(socket, target);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    return page;
  }

  private receive(message: any): void {
    if (message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) waiter?.reject(new Error(String(message.error.message)));
      else waiter?.resolve(message.result);
      return;
    }
    if (message.method === "Page.screencastFrame") return this.frame(message.params);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") this.console.push(message.params.args.map((arg: any) => arg.value ?? arg.description ?? "").join(" ").slice(0, 300));
    if (message.method === "Runtime.exceptionThrown") this.console.push(String(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text).slice(0, 300));
  }

  send(method: string, params: object = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value as T;
  }

  text(): Promise<string> {
    return this.evaluate<string>("document.body ? document.body.innerText : ''");
  }

  url(): Promise<string> {
    return this.evaluate<string>("location.href");
  }

  /** A real mouse click at a point of the page, in CSS pixels. */
  async click(x: number, y: number): Promise<void> {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  }

  /** The centre of the first visible element matching `selector` whose text satisfies the pattern; undefined when none. */
  spot(selector: string, pattern: RegExp): Promise<{ x: number; y: number; text: string } | undefined> {
    return this.evaluate<{ x: number; y: number; text: string } | undefined>(`(() => { const want = new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)}); for (const element of document.querySelectorAll(${JSON.stringify(selector)})) { const text = (element.innerText || element.textContent || element.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim(); if (!want.test(text)) continue; const r = element.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: text.slice(0, 120) }; } return undefined; })()`);
  }

  /** A real click on the first visible element matching `selector` whose text satisfies the pattern. */
  async clickOn(selector: string, pattern: RegExp): Promise<string | undefined> {
    const spot = await this.spot(selector, pattern);
    if (!spot) return undefined;
    await this.click(spot.x, spot.y);
    return spot.text;
  }

  async type(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
  }

  async key(key: string, code = key, keyCode = 0): Promise<void> {
    for (const type of ["keyDown", "keyUp"]) await this.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
  }

  async screenshot(file: string): Promise<void> {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(file, Buffer.from(data, "base64"));
  }

  /** Starts filming this page to `<root>/raw/<label>/` (frames) and, on stop, `<root>/<label>.mp4`. */
  async startRecording(root: string, label: string, fps = Number(process.env.T3_RECORD_FPS ?? 6)): Promise<string> {
    const dir = join(root, "raw", label);
    mkdirSync(dir, { recursive: true });
    this.film = { dir, out: join(root, `${label}.mp4`), started: 0, last: -1000, count: 0, bytes: 0, lines: [], fps };
    await this.send("Page.startScreencast", { format: "jpeg", quality: 64, maxWidth: 1920, maxHeight: 1350, everyNthFrame: 1 });
    // The screencast sends a frame only when the window paints, and a window macOS reports as covered does not paint
    // (a run filmed one frame in 17 minutes). When no frame has come for two seconds, the window is asked for a picture
    // of itself instead, once a second: the film is then of the same window, at that pace.
    const film = this.film;
    const timer = setInterval(() => {
      if (this.film !== film) return clearInterval(timer);
      if (Date.now() - film.last < 2000) return;
      this.send("Page.captureScreenshot", { format: "jpeg", quality: 64 }).then(({ data }: { data: string }) => this.film === film && Date.now() - film.last >= 1000 && this.keep(film, data), () => {});
    }, 1000);
    timer.unref();
    return this.film.out;
  }

  private frame(params: any): void {
    this.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
    const film = this.film;
    if (!film) return;
    if (Date.now() - film.last < 1000 / film.fps) return;
    this.keep(film, params.data);
  }

  /** Writes one picture of the window as the film's next frame. */
  private keep(film: NonNullable<Page["film"]>, picture: string): void {
    const now = Date.now();
    if (film.started === 0) film.started = now;
    film.last = now;
    if (film.bytes > Number(process.env.T3_RECORD_MAX_MB ?? 1200) * 1e6) return;
    const file = `${String(film.count).padStart(6, "0")}.jpg`;
    try {
      const data = Buffer.from(picture, "base64");
      writeFileSync(join(film.dir, file), data);
      film.bytes += data.length;
    } catch {
      return;
    }
    film.count += 1;
    film.lines.push(`${file}\t${now - film.started}`);
    if (film.count % 50 === 0) this.manifest(film);
  }

  private manifest(film: NonNullable<Page["film"]>): void {
    try {
      writeFileSync(join(film.dir, "frames.tsv"), film.lines.join("\n") + "\n");
      writeFileSync(join(film.dir, "meta.json"), JSON.stringify({ startedAt: film.started, frames: film.count, script: process.argv[1] ?? "", out: film.out }) + "\n");
    } catch {
      // Filming never fails a run.
    }
  }

  /** Stops filming and encodes, waiting for the encoder; returns the film's path and frame count, or undefined when nothing was filmed. */
  async stopRecording(): Promise<{ out: string; frames: number; seconds: number } | undefined> {
    const film = this.film;
    if (!film) return undefined;
    this.film = undefined;
    await this.send("Page.stopScreencast").catch(() => {});
    if (film.count === 0) return undefined;
    this.manifest(film);
    const encoder = spawnSync("swift", [join(import.meta.dirname, "..", "t3", "encode.swift"), film.dir, film.out, "--keep"], { encoding: "utf8", timeout: 900_000 });
    if (encoder.status !== 0) throw new Error(`the film could not be encoded: ${(encoder.stderr || encoder.stdout || "").trim().split("\n").slice(-2).join(" | ")}`);
    return { out: film.out, frames: film.count, seconds: Math.round((Number(film.lines.at(-1)?.split("\t")[1] ?? 0)) / 1000) };
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
  }
}

/** Starts a detached process and returns it; its output goes to `log`. */
export function background(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; log: string }): number {
  const out = openSync(options.log, "a");
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", out, out] });
  child.unref();
  return child.pid ?? 0;
}
