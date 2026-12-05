import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// A headless Chrome driven over the DevTools protocol with Node's built-in
// WebSocket, so the harness needs no browser library. It uses the
// chrome-headless-shell T3 Code already downloaded for its own browser.

export function findChrome(): string | undefined {
  if (process.env.T3_PROOF_CHROME) return process.env.T3_PROOF_CHROME;
  const root = join(homedir(), ".t3", "tools", "chrome-headless-shell");
  if (!existsSync(root)) return undefined;
  for (const platform of readdirSync(root)) {
    for (const version of readdirSync(join(root, platform)).sort().reverse()) {
      const binary = join(root, platform, version, "chrome-headless-shell");
      if (existsSync(binary)) return binary;
    }
  }
  return undefined;
}

export interface FrameText {
  frameId: string;
  url: string;
  /** True when Chrome runs the frame in its own process (its own DevTools session). */
  outOfProcess: boolean;
  text: string;
}

export class Browser {
  private readonly child: ChildProcess;
  private readonly profile: string;
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  /** Sessions of out-of-process frames under the page, by session id. */
  private readonly frameSessions = new Map<string, { frameId: string; url: string }>();
  private page = "";
  readonly console: string[] = [];

  private constructor(child: ChildProcess, profile: string, socket: WebSocket) {
    this.child = child;
    this.profile = profile;
    this.socket = socket;
    socket.addEventListener("message", event => this.receive(JSON.parse(String(event.data))));
  }

  static async launch(binary: string, size = { width: 1280, height: 900 }): Promise<Browser> {
    const profile = mkdtempSync(join(tmpdir(), "t3-proof-chrome-"));
    // When filming, the window itself runs at 2x (the same factor the page is emulated at below), because the
    // screencast is taken from the window: without it the film's frames are 1280 wide instead of 1920.
    const child = spawn(binary, ["--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${size.width},${size.height}`, "--hide-scrollbars", "--no-first-run", ...(process.env.T3_RECORD !== "0" ? ["--force-device-scale-factor=2"] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    const endpoint = await new Promise<string>((resolve, reject) => {
      let text = "";
      const timer = setTimeout(() => reject(new Error(`Chrome printed no DevTools endpoint: ${text.slice(0, 300)}`)), 20_000);
      child.stderr!.on("data", chunk => {
        text += chunk;
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(text);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
      child.once("exit", code => reject(new Error(`Chrome exited with ${code}: ${text.slice(0, 300)}`)));
    });
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("could not connect to Chrome")), { once: true });
    });
    const browser = new Browser(child, profile, socket);
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    browser.page = (await browser.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    await browser.send("Page.enable", {}, browser.page);
    await browser.send("Runtime.enable", {}, browser.page);
    await browser.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: false }, browser.page);
    await browser.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, browser.page);
    if (process.env.T3_RECORD !== "0") await browser.startRecording().catch(() => {});
    return browser;
  }

  // Every browser a harness opens is filmed unless T3_RECORD=0: Chrome's own
  // screencast of the page, at most six frames a second (T3_RECORD_FPS; a thread with a spinner on it changes all
  // the time, and at ten a twenty-minute run took over a gigabyte), encoded to
  // docs/video/<harness>-<start time>[-n].mp4 when the browser closes.
  private film?: { dir: string; out: string; started: number; last: number; count: number; bytes: number; lines: string[] };
  private static films = 0;

  async startRecording(name?: string): Promise<string> {
    const script = (process.argv[1] ?? "session").replace(/\.[a-z]+$/, "").split("/").slice(-2).join("-");
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const label = name ?? `${script}-${stamp}${Browser.films++ ? `-${Browser.films}` : ""}`;
    const root = process.env.T3_RECORD_DIR ?? join(import.meta.dirname, "..", "..", "docs", "video");
    const dir = join(root, "raw", label);
    mkdirSync(dir, { recursive: true });
    this.film = { dir, out: join(root, `${label}.mp4`), started: 0, last: -1000, count: 0, bytes: 0, lines: [] };
    await this.send("Page.startScreencast", { format: "jpeg", quality: 64, maxWidth: 1920, maxHeight: 1350, everyNthFrame: 1 }, this.page);
    return this.film.out;
  }

  /** Stops filming and starts the encode in the background; returns the film's path. */
  async stopRecording(): Promise<string | undefined> {
    const film = this.film;
    if (!film) return undefined;
    this.film = undefined;
    await this.send("Page.stopScreencast", {}, this.page).catch(() => {});
    if (film.count === 0) return undefined;
    this.manifest(film);
    const encoder = spawn("swift", [join(import.meta.dirname, "encode.swift"), film.dir, film.out, "--keep"], { stdio: "ignore", detached: true });
    encoder.unref();
    return film.out;
  }

  // The frames stay on disk (with the wall-clock start) so films of several windows can be cut together later.
  private manifest(film: NonNullable<Browser["film"]>): void {
    try {
      writeFileSync(join(film.dir, "frames.tsv"), film.lines.join("\n") + "\n");
      writeFileSync(join(film.dir, "meta.json"), JSON.stringify({ startedAt: film.started, frames: film.count, script: process.argv[1] ?? "", out: film.out }) + "\n");
    } catch {
      // Filming never fails a run.
    }
  }

  private frame(params: any): void {
    this.send("Page.screencastFrameAck", { sessionId: params.sessionId }, this.page).catch(() => {});
    const film = this.film;
    if (!film) return;
    const now = Date.now();
    if (film.started === 0) film.started = now;
    if (now - film.last < 1000 / Number(process.env.T3_RECORD_FPS ?? 6)) return;
    film.last = now;
    // A film never takes more than T3_RECORD_MAX_MB (1,200) of disk, and a full disk never fails the run.
    if (film.bytes > Number(process.env.T3_RECORD_MAX_MB ?? 1200) * 1e6) return;
    const file = `${String(film.count).padStart(6, "0")}.jpg`;
    try {
      const data = Buffer.from(params.data, "base64");
      writeFileSync(join(film.dir, file), data);
      film.bytes += data.length;
    } catch {
      return;
    }
    film.count += 1;
    film.lines.push(`${file}\t${now - film.started}`);
    // The list of frames is kept on disk as it grows, so a run that is killed still leaves a film that can be cut.
    if (film.count % 50 === 0) this.manifest(film);
  }

  private receive(message: any): void {
    if (message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) waiter?.reject(new Error(`${message.error.message}`));
      else waiter?.resolve(message.result);
      return;
    }
    if (message.method === "Page.screencastFrame" && message.sessionId === this.page) return this.frame(message.params);
    if (message.method === "Target.attachedToTarget" && message.params.targetInfo.type === "iframe") {
      this.frameSessions.set(message.params.sessionId, { frameId: message.params.targetInfo.targetId, url: message.params.targetInfo.url });
    }
    if (message.method === "Target.detachedFromTarget") this.frameSessions.delete(message.params.sessionId);
    if (message.method === "Target.targetInfoChanged") {
      for (const frame of this.frameSessions.values()) if (frame.frameId === message.params.targetInfo.targetId) frame.url = message.params.targetInfo.url;
    }
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      this.console.push(message.params.args.map((arg: any) => arg.value ?? arg.description ?? "").join(" ").slice(0, 300));
    }
    if (message.method === "Runtime.exceptionThrown") this.console.push(String(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text).slice(0, 300));
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url }, this.page);
  }

  /** Evaluates an expression in the top document and returns its JSON value. */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, this.page);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value as T;
  }

  /**
   * Reads `document.body.innerText` inside every child frame, by entering each
   * frame's own document. The parent page cannot read a sandboxed frame, so
   * text found here was rendered by the frame itself.
   */
  async frameTexts(): Promise<FrameText[]> {
    const found: FrameText[] = [];
    const expression = "document.body ? document.body.innerText : ''";
    const walk = async (node: any, top: boolean): Promise<void> => {
      if (!top) {
        try {
          const { executionContextId } = await this.send("Page.createIsolatedWorld", { frameId: node.frame.id, worldName: "t3-proof" }, this.page);
          const { result } = await this.send("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true }, this.page);
          found.push({ frameId: node.frame.id, url: node.frame.url, outOfProcess: false, text: String(result?.value ?? "") });
        } catch {
          // The frame navigated or went away between the tree read and the evaluate.
        }
      }
      for (const child of node.childFrames ?? []) await walk(child, false);
    };
    await walk((await this.send("Page.getFrameTree", {}, this.page)).frameTree, true);
    for (const [sessionId, frame] of this.frameSessions) {
      try {
        const { result } = await this.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
        found.push({ frameId: frame.frameId, url: frame.url, outOfProcess: true, text: String(result?.value ?? "") });
      } catch {
        // Detached while reading.
      }
    }
    return found;
  }

  /**
   * Evaluates an expression inside every child frame whose URL contains
   * `urlPart`, in the frame's own document, and returns one JSON value per
   * frame in document order of discovery.
   */
  async frameEvaluate<T = unknown>(urlPart: string, expression: string): Promise<T[]> {
    const values: T[] = [];
    const walk = async (node: any, top: boolean): Promise<void> => {
      if (!top && String(node.frame.url).includes(urlPart)) {
        try {
          const { executionContextId } = await this.send("Page.createIsolatedWorld", { frameId: node.frame.id, worldName: "t3-proof" }, this.page);
          const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true }, this.page);
          if (!exceptionDetails) values.push(result?.value as T);
        } catch {
          // The frame navigated or went away.
        }
      }
      for (const child of node.childFrames ?? []) await walk(child, false);
    };
    await walk((await this.send("Page.getFrameTree", {}, this.page)).frameTree, true);
    for (const [sessionId, frame] of this.frameSessions) {
      if (!frame.url.includes(urlPart)) continue;
      try {
        const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (!exceptionDetails) values.push(result?.value as T);
      } catch {
        // Detached while reading.
      }
    }
    return values;
  }

  /** A real mouse click at a point of the top document, in CSS pixels. */
  async click(x: number, y: number): Promise<void> {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 }, this.page);
    }
  }

  /** Makes pages see `prefers-color-scheme: <scheme>`, as an OS theme switch would. */
  async colorScheme(scheme: "dark" | "light"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] }, this.page);
  }

  async resize(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false }, this.page);
  }

  async screenshot(clip?: { x: number; y: number; width: number; height: number }): Promise<Buffer> {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) }, this.page);
    return Buffer.from(data, "base64");
  }

  async close(): Promise<void> {
    await this.stopRecording().catch(() => {});
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
    if (this.child.exitCode === null) {
      this.child.kill("SIGTERM");
      await new Promise(resolve => this.child.once("exit", resolve));
    }
    rmSync(this.profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined | false | null>, everyMs = 400): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, everyMs));
  }
}
