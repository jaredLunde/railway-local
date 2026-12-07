import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { arch, platform, release } from "node:os";
import { join } from "node:path";

// The harness drives the real `rlocal` binary against real containers and
// records every assertion. Each project under test is a fresh copy of a
// fixture, run as its own instance, so a test never touches a project the
// developer has running and two tests never share state.

export const REPO = join(import.meta.dirname, "..", "..");
export const RLOCAL = join(REPO, "bin", "rlocal");
const TMP = join(REPO, "test", ".tmp");

export interface Check {
  suite: string;
  name: string;
  ok: boolean;
  detail: string;
}

export class Report {
  readonly target: string;
  readonly checks: Check[] = [];
  readonly started = new Date();
  private current = "";

  constructor(target: string) {
    this.target = target;
  }

  suite(name: string): void {
    this.current = name;
    console.log(`\n${name}`);
  }

  check(name: string, ok: boolean, detail = ""): boolean {
    this.checks.push({ suite: this.current, name, ok, detail });
    console.log(`  ${ok ? "✓" : "✗"}  ${name.padEnd(66)}  ${detail}`);
    return ok;
  }

  /** Runs one scenario; an exception inside it is a failed check, not a crashed run. */
  async scenario(name: string, run: () => Promise<void>): Promise<void> {
    this.suite(name);
    try {
      await run();
    } catch (error) {
      this.check("scenario ran to the end", false, error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 3).join(" | ") : String(error));
    }
  }

  get failed(): Check[] {
    return this.checks.filter(check => !check.ok);
  }

  write(file: string): void {
    const docker = (format: string) => spawnSync("docker", ["version", "--format", format], { encoding: "utf8" }).stdout?.trim() ?? "";
    const body = {
      target: this.target,
      startedAt: this.started.toISOString(),
      finishedAt: new Date().toISOString(),
      environment: {
        os: `${platform()} ${release()} ${arch()}`,
        node: process.version,
        docker: docker("{{.Server.Version}}"),
        dockerOs: spawnSync("docker", ["info", "--format", "{{.OperatingSystem}} / {{.Driver}}"], { encoding: "utf8" }).stdout?.trim() ?? "",
        compose: spawnSync("docker", ["compose", "version", "--short"], { encoding: "utf8" }).stdout?.trim() ?? "",
      },
      // What the ledger reads of a report (test/ledger/lib.ts `report-green`): the commit it was made on, and a
      // count out of a total with a result, as every other harness's report has them.
      commit: spawnSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout?.trim() ?? "",
      result: this.failed.length === 0 ? "PASS" : "FAIL",
      passed: this.checks.length - this.failed.length,
      failed: this.failed.length,
      total: this.checks.length,
      checks: this.checks,
    };
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  }
}

export interface Ran {
  status: number;
  out: string;
  ms: number;
}

interface PlanJson {
  plan: {
    slug: string;
    router: { port: number };
    services: Array<{ key: string; name: string; publicDomain?: string; replicas: number; tcp: Array<{ internal: number; host: number }>; env: Record<string, { value: string; origin: string; masked?: string }> }>;
    warnings: Array<{ subject: string; message: string }>;
  };
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: any;
}

/** A fixture copied into a scratch directory and run as its own instance. */
export class Project {
  readonly dir: string;
  readonly instance: string;

  /** `checkout` names the scratch directory when two copies share an instance name. */
  constructor(fixture: string, instance: string, source = join(REPO, "test", "fixtures", "scenarios", fixture), checkout = instance) {
    this.instance = instance;
    this.dir = join(TMP, `${fixture}-${checkout}`);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(TMP, { recursive: true });
    cpSync(source, this.dir, { recursive: true, filter: path => !/(^|\/)(node_modules|\.railway\/local)(\/|$)/.test(path.slice(source.length)) });
  }

  /**
   * No longer changes what runs. It once left `rlocal up`'s follower of this directory on (src/watch.ts); since the
   * workspace became the only path the daemon every `rlocal up` starts watches the project whatever this says, and
   * RLOCAL_NO_WATCH only keeps a follower from being left behind. A suite that saves a file must expect the daemon
   * to make it live by itself (test/harness/demo.ts "a code change", test/harness/scenarios.ts "an edit goes live by itself").
   */
  follow = false;

  private env(): NodeJS.ProcessEnv {
    const { RLOCAL_NO_WATCH: _off, CI: _ci, ...rest } = process.env;
    return { ...(this.follow ? rest : process.env), NO_COLOR: "1", RLOCAL_INSTANCE: this.instance, ...(this.follow ? {} : { RLOCAL_NO_WATCH: "1" }) };
  }

  private cachedPlan: PlanJson["plan"] | undefined;

  cli(...args: string[]): Ran {
    if (args[0] !== "plan") this.cachedPlan = undefined;
    const started = performance.now();
    const result = spawnSync(RLOCAL, args, { cwd: this.dir, encoding: "utf8", env: this.env(), maxBuffer: 64 * 1024 * 1024 });
    return { status: result.status ?? 1, out: `${result.stdout ?? ""}${result.stderr ?? ""}`, ms: performance.now() - started };
  }

  /** A long-running rlocal (watch mode) whose output accumulates in `output`. */
  spawn(...args: string[]): { child: ChildProcess; output: () => string } {
    let text = "";
    const child = spawn(RLOCAL, args, { cwd: this.dir, env: this.env(), stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.on("data", chunk => (text += chunk));
    child.stderr!.on("data", chunk => (text += chunk));
    return { child, output: () => text };
  }

  /** The plan as rlocal computes it; remembered until the next command that can change it. */
  plan(...args: string[]): PlanJson["plan"] {
    if (args.length === 0 && this.cachedPlan) return this.cachedPlan;
    const ran = this.cli("plan", "--json", "--show-values", ...args);
    if (ran.status !== 0) throw new Error(`rlocal plan failed: ${ran.out}`);
    const plan = (JSON.parse(ran.out) as PlanJson).plan;
    if (args.length === 0) this.cachedPlan = plan;
    return plan;
  }

  state(): { secrets: Record<string, string>; ports: Record<string, number> } {
    return JSON.parse(readFileSync(join(this.dir, ".railway", "local", "state.json"), "utf8"));
  }

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  slug(): string {
    return this.plan().slug;
  }

  /** Containers of this instance: name -> { id, state, exit code }. */
  containers(all = true): Record<string, { id: string; state: string; exit: number; status: string }> {
    const rows = docker("ps", ...(all ? ["-a"] : []), "--filter", `label=com.docker.compose.project=${this.slug()}`, "--format", "{{.Names}}\t{{.ID}}\t{{.State}}\t{{.Status}}");
    const out: Record<string, { id: string; state: string; exit: number; status: string }> = {};
    for (const line of rows.split("\n").filter(Boolean)) {
      const [name, id, state, status] = line.split("\t") as [string, string, string, string];
      out[name] = { id, state, exit: Number(status.match(/Exited \((\d+)\)/)?.[1] ?? 0), status };
    }
    return out;
  }

  volumes(): string[] {
    return docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${this.slug()}`).split("\n").filter(Boolean);
  }

  // `*.localhost` names are a browser convention; from Node, talk to the
  // router on loopback and name the route in the Host header.
  http(service: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<HttpResponse> {
    const plan = this.plan();
    const domain = plan.services.find(candidate => candidate.name === service)?.publicDomain;
    if (!domain) throw new Error(`${service} has no public route`);
    return httpRequest(plan.router.port, domain, path, init);
  }

  /** Stops and deletes everything this instance created. */
  destroy(): void {
    this.cli("down", "--volumes");
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export function httpRequest(port: number, hostHeader: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const body = init.body === undefined ? undefined : JSON.stringify(init.body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: init.method ?? "GET",
        // One connection per request: the router closes idle keep-alive
        // sockets when its configuration reloads.
        agent: false,
        timeout: 15_000,
        headers: { host: hostHeader, ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}) },
      },
      response => {
        let text = "";
        response.on("data", chunk => (text += chunk));
        response.on("end", () => {
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: response.statusCode ?? 0, headers: response.headers as Record<string, string>, text, json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

export function docker(...args: string[]): string {
  return (spawnSync("docker", args, { encoding: "utf8" }).stdout ?? "").trim();
}

export function tcp(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 3000 });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs: number, everyMs = 300): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, everyMs));
    value = await read();
  }
  return value;
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}
