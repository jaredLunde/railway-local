import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";

export interface Container {
  id: string;
  service: string;
  name: string;
  state: string;
  health: string;
  exitCode: number;
  /** Project directory the container was started from. */
  root: string;
}

export class Compose {
  readonly project: string;
  readonly file: string;

  constructor(project: string, file: string) {
    this.project = project;
    this.file = file;
  }

  private base(): string[] {
    return ["compose", "-p", this.project, "-f", this.file, "--profile", "cron"];
  }

  run(args: string[], options: { inherit?: boolean } = {}): { status: number; stdout: string; stderr: string } {
    const result = spawnSync("docker", [...this.base(), ...args], {
      encoding: "utf8",
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  start(args: string[]): Promise<{ status: number; output: string }> {
    return new Promise(resolve => {
      const child = spawn("docker", [...this.base(), ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", chunk => (output += chunk));
      child.stderr.on("data", chunk => (output += chunk));
      child.on("error", error => resolve({ status: 127, output: error.message }));
      child.on("close", code => resolve({ status: code ?? 1, output }));
    });
  }

  ps(): Container[] {
    return containers(this.project);
  }

  /** The same, without holding this process while Docker answers: for a process that serves requests meanwhile (the daemon's apply). */
  psAsync(): Promise<Container[]> {
    return containersAsync(this.project);
  }

  /**
   * Stops and removes every container of the project except the service `keep`: what a seal does to the workload.
   * Which services there are is asked of Docker, not taken from a plan: a plan made at another moment, or for another
   * slice, names services this project's file does not hold, and Compose then refuses the whole command ("no such
   * service") and stops nothing. Compose stops what its file knows in reverse start order, each with its own signal
   * and grace period; a container the file no longer describes is stopped by Docker the same way. `container` names
   * one that is still there afterwards.
   */
  removeAllBut(keep: string): { ok: boolean; removed: string[]; container?: string; detail?: string } {
    const workload = () => this.ps().filter(row => row.service !== keep);
    const before = workload();
    if (before.length === 0) return { ok: true, removed: [] };
    const ran = this.run(["rm", "--stop", "--force", ...new Set(before.map(row => row.service))]);
    for (const row of workload()) {
      spawnSync("docker", ["stop", row.id], { stdio: "ignore" });
      spawnSync("docker", ["rm", row.id], { stdio: "ignore" });
    }
    const left = workload();
    if (left.length === 0) return { ok: true, removed: before.map(row => row.name) };
    return { ok: false, removed: before.filter(row => !left.some(still => still.id === row.id)).map(row => row.name), container: left[0]!.name, detail: ran.stderr.trim().split("\n").pop() ?? "" };
  }

  /**
   * `removeAllBut` without holding this process: a seal's stop takes as long as the slowest container's grace period
   * (seconds), and the daemon serves reads meanwhile. What is left after Compose is stopped and removed together.
   */
  async removeAllButAsync(keep: string): Promise<{ ok: boolean; removed: string[]; container?: string; detail?: string }> {
    const workload = async () => (await this.psAsync()).filter(row => row.service !== keep);
    const before = await workload();
    if (before.length === 0) return { ok: true, removed: [] };
    const ran = await this.start(["rm", "--stop", "--force", ...new Set(before.map(row => row.service))]);
    const stragglers = await workload();
    if (stragglers.length) {
      await docker(["stop", ...stragglers.map(row => row.id)]);
      await docker(["rm", ...stragglers.map(row => row.id)]);
    }
    const left = stragglers.length ? await workload() : [];
    if (left.length === 0) return { ok: true, removed: before.map(row => row.name) };
    return { ok: false, removed: before.filter(row => !left.some(still => still.id === row.id)).map(row => row.name), container: left[0]!.name, detail: ran.output.trim().split("\n").pop() ?? "" };
  }
}

// Reads containers by Compose label rather than through `docker compose ps`,
// so it also works before the compose file has been written.
export function containers(project: string): Container[] {
  const result = spawnSync("docker", psArgs(project), { encoding: "utf8" });
  return result.status === 0 ? containerRows(result.stdout) : [];
}

/** `containers`, asked without blocking: a `docker ps` takes 60 to 300 ms here and more on one shared CPU, and an apply asks many times. */
export async function containersAsync(project: string): Promise<Container[]> {
  const result = await docker(psArgs(project));
  return result.status === 0 ? containerRows(result.stdout) : [];
}

/** One `docker` command, not blocking this process. Never rejects: a command that cannot be started has status 127. */
export function docker(args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", error => resolve({ status: 127, stdout, stderr: error.message }));
    child.on("close", code => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

/**
 * The listing's format: the five fields `containerRows` reads, each as JSON, and nothing else. NOT `{{json .}}`:
 * the whole row has `Size`, and a template that names it makes the engine measure every container's writable
 * layer for each listing (measured: 0.31 to 0.46 s against 0.16 s for 30 containers on a quiet machine; in a
 * one-CPU sandbox just thawed, one listing took 10 s of a seal).
 */
export const PS_FORMAT = '{"ID":{{json .ID}},"Names":{{json .Names}},"State":{{json .State}},"Status":{{json .Status}},"Labels":{{json .Labels}}}';

/**
 * The looks a sandbox's daemon runs for a caller, by name (`/state` and a check's `/run` asked with `look: <name>`).
 * The command text is here, in the daemon's source, and the MCP server asks the same text by an exec where no daemon
 * answers (mcp/fanout.ts takes it from here): one source, so the two pictures cannot differ, and nothing a caller
 * writes is ever run for a look. `containers`: every container in `PS_FORMAT`, the marker `__ps_done`, then what the
 * running ones mount, which directories under /data are mounted volumes, and the network guard, ending `__mounted_done`.
 */
export const LOOK_PS = `docker ps -a --format '${PS_FORMAT}' 2>/dev/null`;
export const LOOK_MOUNTED = `ids=$(docker ps -q 2>/dev/null); [ -n "$ids" ] && docker inspect --format '__ct|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{range .Mounts}}{{.Type}}>{{.Source}}>{{.Destination}};{{end}}' $ids 2>/dev/null; for d in /data/*; do mountpoint -q "$d" 2>/dev/null && echo "__mp|$d"; done; echo "__guard|$(grep -c 'railway\.internal' /etc/resolv.conf 2>/dev/null)|$(nft list table inet rlocal_guard 2>/dev/null | grep -c reject)|$(nft list table inet rlocal_guard 2>/dev/null | grep -o 'attached: [^"]*' | cut -c11- | sort -u | tr '\\n' ',')"; echo __mounted_done`;
export const LOOKS: Readonly<Record<string, string>> = { containers: `${LOOK_PS}; echo __ps_done; ${LOOK_MOUNTED}` };

const psArgs = (project: string): string[] => ["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", PS_FORMAT];

/** The rows of one listing in `PS_FORMAT`. Pure. */
export function containerRows(stdout: string): Container[] {
  const rows: Container[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { ID: string; Names: string; State: string; Status: string; Labels: string };
      const label = (name: string) => row.Labels.split(",").find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
      const health = row.Status.match(/\((healthy|unhealthy|health: starting)\)/)?.[1]?.replace("health: ", "") ?? "";
      const exit = row.Status.match(/Exited \((\d+)\)/)?.[1];
      rows.push({ id: row.ID, service: label("com.docker.compose.service"), name: row.Names, state: row.State, health, exitCode: exit ? Number(exit) : 0, root: label("dev.railway.local.root") });
    } catch {}
  }
  return rows;
}

// ---- a seal that freezes instead of stopping (the default since decision seal-freeze-3; RLOCAL_SEAL=stop is the switch back) ----

/** Which seal a daemon takes: the freeze, unless RLOCAL_SEAL says `stop`. */
export function sealKindOf(env: NodeJS.ProcessEnv = process.env): "stop" | "freeze" {
  return env.RLOCAL_SEAL?.trim() === "stop" ? "stop" : "freeze";
}

/**
 * Run inside a store's container before it is frozen: makes what it holds durable without stopping it, and says what
 * it did. Three kinds of store are known, by the program found in the container:
 *  - Postgres: CHECKPOINT. Every committed transaction is in the data files as well as the log; started from this
 *    disk it replays only what the checkpoint record itself needs.
 *  - Redis: SAVE, the synchronous one. The dump on disk is the data at that moment, whatever its own save policy.
 *  - versitygw on a POSIX directory (rlocal's bucket storage): it keeps no state but files and their attributes, and
 *    an object's request is answered after its file is in place; with every client frozen, `sync` puts every
 *    answered write on the disk.
 * Any other store: exit 3, and it is NOT frozen as it is (the caller stops the workload cleanly instead): nothing
 * here can say what a `sync` would guarantee of a store it does not know.
 */
const DURABLE = [
  'if command -v psql >/dev/null 2>&1; then PGPASSWORD="${POSTGRES_PASSWORD:-${PGPASSWORD:-}}" psql -U "${POSTGRES_USER:-${PGUSER:-postgres}}" -d "${POSTGRES_DB:-${PGDATABASE:-postgres}}" -qAtc CHECKPOINT >/dev/null && echo "postgres: CHECKPOINT";',
  'elif command -v redis-cli >/dev/null 2>&1; then REDISCLI_AUTH="${REDIS_PASSWORD:-${REDISCLI_AUTH:-}}" redis-cli SAVE | grep -q OK && echo "redis: SAVE";',
  'elif command -v versitygw >/dev/null 2>&1; then sync && echo "versitygw (files only): sync";',
  'else echo "no way known to make this store durable without stopping it"; exit 3; fi',
].join(" ");

/**
 * Freezes the project's running containers but `keep`'s: first everything that is not a store (so nothing writes any
 * more), then each store is made durable while it still runs (Postgres CHECKPOINT, Redis SAVE; a store with neither
 * that fails, or that is of no known kind, is named in `notDurable` and no store is frozen: the caller thaws and stops
 * cleanly), then the stores. A service that is not a store and has a volume (`hasVolume`) is named in `notDurable`
 * before anything is paused: nothing is frozen at all. Nothing is stopped or removed. `container` names one that is not frozen afterwards; the
 * caller then thaws.
 */
export async function freezeWorkload(project: string, keep: string, isStore: (service: string) => boolean, hasVolume: (service: string) => boolean = () => false, deps: { rows: typeof containersAsync; run: DockerRun } = { rows: containersAsync, run: docker }): Promise<{ ok: boolean; frozen: string[]; durable: string[]; notDurable?: string[]; container?: string; detail?: string; ms?: { list: number; pauseApps?: number; durable?: number; pauseStores?: number } }> {
  // Each part's own time, for the seal's answer (`ms`): the listing, the apps' pause, the stores' durable commands, the stores' pause.
  const ms: { list: number; pauseApps?: number; durable?: number; pauseStores?: number } = { list: 0 };
  let at = performance.now();
  const lap = (): number => {
    const now = performance.now();
    const took = Math.round(now - at);
    at = now;
    return took;
  };
  const running = (await deps.rows(project)).filter(row => row.service !== keep && row.state === "running");
  ms.list = lap();
  const apps = running.filter(row => !isStore(row.service));
  const stores = running.filter(row => isStore(row.service));
  const durable: string[] = [];
  const notDurable: string[] = [];
  // A service that keeps files in a volume and is not a store of a known kind (uploads, an embedded database file)
  // has no command that makes its files durable while it runs: frozen, a copy would hold them as after a kill. Its
  // presence is decided before anything is paused, and the whole workload is stopped instead (decision seal-freeze-2).
  for (const service of [...new Set(apps.map(row => row.service))]) {
    if (hasVolume(service)) notDurable.push(`${service} keeps files in a volume and is not a store of a known kind: nothing makes its files durable while it runs`);
  }
  if (notDurable.length) return { ok: false, frozen: [], durable, notDurable, ms };
  // As few Docker calls as the order allows: one pause for every app, the stores' commands side by side (each store
  // is its own process and none waits on another), one pause for every store. The list is read again only if a
  // pause said it failed.
  const paused = apps.length ? await deps.run(["pause", ...apps.map(row => row.id)]) : { status: 0, stderr: "" };
  ms.pauseApps = lap();
  const made = await Promise.all(stores.map(store => deps.run(["exec", store.id, "sh", "-c", DURABLE])));
  ms.durable = lap();
  for (const [index, ran] of made.entries()) {
    const said = (ran.stdout.trim() || ran.stderr.trim()).split("\n").pop() ?? "";
    if (ran.status === 0 && said) durable.push(`${stores[index]!.service}: ${said}`);
    else notDurable.push(`${stores[index]!.service} could not be made durable (${said || `exit ${ran.status}`})`);
  }
  if (notDurable.length) return { ok: false, frozen: [], durable, notDurable, ms };
  const pausedStores = stores.length ? await deps.run(["pause", ...stores.map(row => row.id)]) : { status: 0, stderr: "" };
  ms.pauseStores = lap();
  if (paused.status === 0 && pausedStores.status === 0) return { ok: true, frozen: running.map(row => row.name), durable, ms };
  const detail = (pausedStores.stderr.trim() || paused.stderr.trim()).split("\n").pop() ?? "";
  const after = (await deps.rows(project)).filter(row => row.service !== keep);
  const left = after.find(row => row.state === "running" || row.state === "restarting");
  return left ? { ok: false, frozen: [], durable, container: left.name, detail, ms } : { ok: true, frozen: after.filter(row => row.state === "paused").map(row => row.name), durable, ms };
}

/**
 * Thaws every frozen container of the project. `missing` names the containers that are not running afterwards (one
 * that died or was killed while frozen): the caller starts the services again for those.
 */
export async function thawWorkload(project: string, keep: string): Promise<{ ok: boolean; thawed: string[]; missing: string[]; detail?: string }> {
  const paused = (await containersAsync(project)).filter(row => row.service !== keep && row.state === "paused");
  const ran = paused.length ? await docker(["unpause", ...paused.map(row => row.id)]) : { status: 0, stderr: "" };
  const after = (await containersAsync(project)).filter(row => row.service !== keep);
  const stuck = after.filter(row => row.state === "paused");
  // A one-shot that exited 0 (a pre-deploy, a cron's last run) is not missing; anything else that is not running is.
  const missing = after.filter(row => row.state !== "running" && row.state !== "paused" && !(row.state === "exited" && row.exitCode === 0) && row.state !== "created").map(row => row.name);
  return { ok: stuck.length === 0, thawed: paused.map(row => row.name), missing, ...(stuck.length ? { detail: `${stuck[0]!.name} is still frozen${ran.stderr ? ` (${ran.stderr.trim().split("\n").pop()})` : ""}` } : {}) };
}

/**
 * Runs a container's own health check now, as Docker would at its next tick: the test of its config, in the
 * container. True when it passes; false when it fails or the container has no shell test.
 */
export async function ownCheckPasses(name: string): Promise<boolean> {
  const found = await docker(["inspect", name, "--format", "{{json .Config.Healthcheck.Test}}"]);
  let test: unknown;
  try {
    test = JSON.parse(found.stdout.trim());
  } catch {
    return false;
  }
  if (!Array.isArray(test) || test.length < 2) return false;
  const argv = test[0] === "CMD-SHELL" ? ["sh", "-c", String(test[1])] : test[0] === "CMD" ? test.slice(1).map(String) : undefined;
  if (!argv) return false;
  return (await docker(["exec", name, ...argv])).status === 0;
}

/**
 * After a thaw: waits until every workload container's health check passes. A probe that ran while its container
 * was frozen failed, and Docker says `unhealthy` until its next one passes: a whole interval (10 s) at worst. So
 * this does not wait for Docker's tick: a container Docker does not call healthy has its own check run here, at
 * once, and a pass is the answer (Docker's word follows at its next tick). Each check is a process in the
 * container, so one is not repeated sooner than four times what the last round took.
 * Not ok: a container stopped running, or the checks did not pass in `timeoutMs`.
 */
export async function healthBack(
  project: string,
  keep: string,
  timeoutMs = 60_000,
  everyMs = 250,
  deps: { rows: (project: string) => Promise<Container[]>; check: (name: string) => Promise<boolean> } = { rows: containersAsync, check: ownCheckPasses },
): Promise<{ ok: boolean; ms: number; lines?: string[]; checked?: string[] }> {
  const started = performance.now();
  const passed = new Set<string>();
  for (;;) {
    const rows = (await deps.rows(project)).filter(row => row.service !== keep);
    const gone = rows.find(row => row.state !== "running" && !(row.state === "exited" && row.exitCode === 0) && row.state !== "created");
    if (gone) return { ok: false, ms: Math.round(performance.now() - started), lines: [`${gone.name} is ${gone.state} after the thaw`] };
    const waiting = rows.filter(row => row.state === "running" && row.health !== "" && row.health !== "healthy" && !passed.has(row.name));
    const asked = performance.now();
    await Promise.all(waiting.map(async row => ((await deps.check(row.name).catch(() => false)) ? passed.add(row.name) : undefined)));
    const still = waiting.filter(row => !passed.has(row.name));
    const ms = Math.round(performance.now() - started);
    if (!still.length) return { ok: true, ms, ...(passed.size ? { checked: [...passed] } : {}) };
    if (ms >= timeoutMs) return { ok: false, ms, lines: [`not healthy ${Math.round(ms / 1000)} s after the thaw: ${still.map(row => `${row.name} (${row.health})`).join(", ")}`] };
    await new Promise(resolve => setTimeout(resolve, Math.max(everyMs, 4 * (performance.now() - asked))));
  }
}

export function dockerAvailable(): string | undefined {
  const result = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export async function restartCountAsync(name: string): Promise<number> {
  return Number((await docker(["inspect", name, "--format", "{{.RestartCount}}"])).stdout.trim()) || 0;
}

export function restartCount(name: string): number {
  const result = spawnSync("docker", ["inspect", name, "--format", "{{.RestartCount}}"], { encoding: "utf8" });
  return Number(result.stdout?.trim()) || 0;
}

export function containerLogs(name: string, lines: number): string {
  const result = spawnSync("docker", ["logs", "--tail", String(lines), name], { encoding: "utf8" });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd();
}

// Free means free on the wildcard address and on loopback: a listener on
// either one blocks Docker from publishing the port.
export async function portFree(port: number): Promise<boolean> {
  for (const host of ["0.0.0.0", "127.0.0.1"]) {
    const free = await new Promise<boolean>(resolve => {
      const server = createServer();
      // EACCES is this process lacking the right to bind a low port, which
      // says nothing about the port; Docker publishes it regardless.
      server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EACCES"));
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
    });
    if (!free) return false;
  }
  return true;
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---- container events: react when Docker says something changed, instead of asking on a timer ----

export interface ContainerEvent {
  /** start, die, create, destroy, or `health_status: healthy` / `health_status: unhealthy`. */
  action: string;
  service: string;
  name: string;
  id: string;
  /** For `die`. */
  exitCode?: number;
  /** ms since the epoch, Docker's clock. */
  at: number;
}

const WATCHED_EVENTS = ["create", "start", "die", "destroy", "health_status", "kill", "stop"];

/**
 * The container events of one Compose project, as they happen (`docker events`).
 * `wait(ms)` resolves at the next event, or after `ms` if none comes: a reader
 * that used to sleep between looks sleeps until there is something to look at.
 * If the stream cannot be had, `wait` is a plain sleep and nothing else changes.
 */
export class ContainerEvents {
  private child: ReturnType<typeof spawn> | undefined;
  private waiters: Array<() => void> = [];
  private queue: ContainerEvent[] = [];
  private pending = false;

  constructor(project: string) {
    try {
      const args = ["events", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "type=container", ...WATCHED_EVENTS.flatMap(event => ["--filter", `event=${event}`]), "--format", "{{json .}}"];
      const child = spawn("docker", args, { stdio: ["ignore", "pipe", "ignore"] });
      this.child = child;
      let buffer = "";
      child.stdout!.on("data", chunk => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const event = parseContainerEvent(line);
          if (event) this.queue.push(event);
        }
        this.wake();
      });
      child.on("error", () => (this.child = undefined));
      child.on("close", () => {
        this.child = undefined;
        this.wake();
      });
    } catch {
      this.child = undefined;
    }
  }

  /** Whether Docker's events are being had: without them a follower has only its own looking. */
  get live(): boolean {
    return this.child !== undefined;
  }

  private wake(): void {
    this.pending = true;
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  /** Resolves at the next event (at once when one came since the last wait), or after `ms`. */
  wait(ms: number): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.pending = false;
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(waiter => waiter !== done);
        resolve();
      }, ms);
      this.waiters.push(done);
    });
  }

  /** The events since the last call, oldest first. */
  drain(): ContainerEvent[] {
    return this.queue.splice(0);
  }

  close(): void {
    this.child?.kill("SIGKILL");
    this.child = undefined;
    for (const waiter of this.waiters.splice(0)) waiter();
  }
}

/** One line of `docker events --format '{{json .}}'` as a container event; undefined for anything else. */
export function parseContainerEvent(line: string): ContainerEvent | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const raw = JSON.parse(line) as { Action?: string; status?: string; timeNano?: number; time?: number; Actor?: { ID?: string; Attributes?: Record<string, string> } };
    const action = raw.Action ?? raw.status ?? "";
    const attributes = raw.Actor?.Attributes ?? {};
    if (!action || action.startsWith("exec_")) return undefined;
    const exit = attributes.exitCode;
    return {
      action,
      service: attributes["com.docker.compose.service"] ?? "",
      name: attributes.name ?? "",
      id: (raw.Actor?.ID ?? "").slice(0, 12),
      ...(exit !== undefined && exit !== "" ? { exitCode: Number(exit) } : {}),
      at: raw.timeNano ? Math.round(raw.timeNano / 1e6) : (raw.time ?? 0) * 1000,
    };
  } catch {
    return undefined;
  }
}

/** Runs a command in a running container; resolves true when it exits 0. Never rejects. */
export function execOk(container: string, command: string[], timeoutMs = 5000): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn("docker", ["exec", container, ...command], { stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

// ---- restart supervision: each service's own policy, applied by rlocal instead of by Docker ----------------------
//
// On the workspace path workload containers are created with Docker's restart policy `no`, so that a disk booted
// from a copy starts none of them by itself, ahead of the isolation guard. The policy the service was given (never,
// on failure with a limit, always) is carried in a label and applied here, by the daemon, which is only running
// once the guard is in place.

/** The label that carries a service's configured restart policy: `no`, `always`, `on-failure` or `on-failure:<n>`. */
export const RESTART_LABEL = "dev.railway.local.restart";

/**
 * Whether a container that just exited is started again, and after how long. As Docker does it: never after a stop
 * someone asked for; `always` whatever the exit code; `on-failure` only for a non-zero exit and at most its limit;
 * the wait doubles from 100 ms to a minute. Pure.
 */
export function restartDecision(policy: string, exit: { code: number; asked: boolean }, restarts: number): { restart: boolean; afterMs: number; why: string } {
  const afterMs = Math.min(60_000, 100 * 2 ** Math.min(restarts, 10));
  if (exit.asked) return { restart: false, afterMs: 0, why: "it was stopped on purpose" };
  if (policy === "always") return { restart: true, afterMs, why: "its policy is always" };
  const limited = /^on-failure(?::(\d+))?$/.exec(policy);
  if (!limited) return { restart: false, afterMs: 0, why: policy === "no" ? "its policy is never" : `its policy (${policy}) is not one rlocal restarts for` };
  if (exit.code === 0) return { restart: false, afterMs: 0, why: "it exited 0" };
  const limit = limited[1] ? Number(limited[1]) : Infinity;
  if (restarts >= limit) return { restart: false, afterMs: 0, why: `it has been restarted ${restarts} time${restarts === 1 ? "" : "s"}, its limit` };
  return { restart: true, afterMs, why: `it exited ${exit.code} and its policy is on-failure` };
}

/**
 * An apply's own wait, on the workspace path: Docker restarts nothing by itself there, and the daemon's supervisor
 * stands back while an apply is in hand, so a container of the wave being waited for that exits on start is started
 * again by the wait itself, by the container's own labelled policy, while the wave may still be tried. A container
 * with no label (the old path: Docker applies the policy) is never touched.
 */
export class WaveRetries {
  private readonly due = new Map<string, number>();
  /** Containers whose policy is being read: not "dead" while the answer is on its way. */
  private readonly asking = new Set<string>();
  /**
   * Containers this started again whose next exit has not been reported yet. One that exits at once is listed as
   * exited before its `die` event is read: it is not "dead" until that event says which exit this was.
   */
  private readonly started = new Set<string>();
  private readonly run_: DockerRun;

  constructor(run: DockerRun = docker) {
    this.run_ = run;
  }

  /** A new container of the wave exited non-zero: `crashed` such exits of its service so far, of `limit` allowed. True when it will be started again. Docker is asked without holding this process. */
  async died(id: string, code: number, crashed: number, limit: number, now = Date.now()): Promise<boolean> {
    this.started.delete(id);
    if (crashed >= limit) return false;
    this.asking.add(id);
    try {
      const labelled = await this.run_(["inspect", "--format", `{{index .Config.Labels "${RESTART_LABEL}"}}`, id]);
      const decision = restartDecision(labelled.status === 0 ? labelled.stdout.trim() : "", { code, asked: false }, crashed - 1);
      if (decision.restart) this.due.set(id, now + decision.afterMs);
      return decision.restart;
    } finally {
      this.asking.delete(id);
    }
  }

  /** True while a container's restart is still to come: it is not "dead". */
  has(id: string): boolean {
    return this.due.has(id) || this.asking.has(id) || this.started.has(id);
  }

  /** A container's exit was reported (any exit code): what `has` says of it is from its policy again. */
  exited(id: string): void {
    this.started.delete(id);
  }

  /** Starts each container whose time has come; returns those started. */
  async run(now = Date.now()): Promise<string[]> {
    const started: string[] = [];
    for (const [id, at] of [...this.due]) {
      if (now < at) continue;
      this.due.delete(id);
      if ((await this.run_(["start", id])).status !== 0) continue;
      started.push(id);
      this.started.add(id);
    }
    return started;
  }

  /** Milliseconds until the next restart is due; Infinity when none is. */
  next(now = Date.now()): number {
    return Math.min(Infinity, ...[...this.due.values()].map(at => at - now));
  }
}

/**
 * Each container's address on its (first) network, by the id it was asked by (whole or short): one `docker inspect`
 * for all of them. A container with no address (not running, host network) is left out.
 */
export async function containerAddresses(ids: string[], run: DockerRun = docker): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (ids.length === 0) return found;
  const ran = await run(["inspect", "--format", "{{.Id}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", ...ids]);
  for (const line of ran.stdout.split("\n")) {
    const [id, address] = line.trim().split(/\s+/);
    if (!id || !address) continue;
    // Docker answers with the whole id; the caller may have asked by a short one (Compose's listing gives twelve
    // characters). The answer is keyed by what was asked.
    for (const asked of ids) if (asked && (id === asked || id.startsWith(asked))) found.set(asked, address);
  }
  return found;
}

/** The project's container ids (every state), as `docker ps -aq` gives them. Throws when Docker does not answer. */
export async function workloadIds(project: string, run: DockerRun = docker): Promise<string[]> {
  const listed = await run(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`]);
  if (listed.status !== 0) throw new Error("Docker did not answer");
  return listed.stdout.split("\n").map(line => line.trim()).filter(Boolean).sort();
}

/**
 * Whether a container of the project started or ended at or after `sinceMs`, by Docker's own record of each (its
 * start and finish times): what a daemon that was not there to see the events goes by. Also whether every one is
 * well NOW: any container restarting, dead or paused, any that has a health check and is not `healthy` (up and
 * unhealthy has not died, and no event says so), any that ended other than with 0. Returns what, or undefined.
 * Docker not answering is a change: nothing is known.
 *
 * `probed` names the containers whose own health command passed since a thaw, run by the daemon (decision
 * ready-after-thaw-is-own-probe). Docker calls a paused container unhealthy and keeps the word until its own next
 * scheduled probe after the thaw, with no probe having failed (measured: failing streak 0 throughout). One of those,
 * unhealthy by Docker's word with a failing streak of 0, is healthy here; one with a failing streak, or one not
 * probed since the thaw, counts as changed.
 */
export async function workloadChangedSince(project: string, sinceMs: number, run: DockerRun = docker, recorded?: string[], probed?: string[]): Promise<string | undefined> {
  const ids = await workloadIds(project, run).catch(() => undefined);
  if (!ids) return "Docker did not answer";
  // None at all is not "no change": a check passed against something.
  if (ids.length === 0) return "no workload container exists";
  // One the record named that is gone (removed and not replaced: no start or end time is left to say so).
  const gone = recorded?.find(id => !ids.includes(id));
  if (gone) return `a container that was there when the check passed is gone (${gone.slice(0, 12)})`;
  // And one the record did not name (made since, started or not).
  const added = recorded ? ids.find(id => !recorded.includes(id)) : undefined;
  if (added) return `a container has been made since the check passed (${added.slice(0, 12)})`;
  const read = await run(["inspect", "--format", "{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{.State.FinishedAt}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.ExitCode}}|{{if .State.Health}}{{.State.Health.FailingStreak}}{{end}}", ...ids]);
  if (read.status !== 0) return "Docker did not answer";
  for (const line of read.stdout.split("\n").filter(Boolean)) {
    const [name = "", status = "", started = "", finished = "", health = "", exitCode = "0", streak = ""] = line.trim().split("|");
    const label = name.replace(/^\//, "");
    if (status === "restarting" || status === "dead" || status === "paused") return `${label} is ${status}`;
    const behind = health === "unhealthy" && streak === "0" && probed?.includes(label) === true;
    if (status === "running" && health && health !== "healthy" && !behind) return `${label} is ${health} now`;
    if (status === "exited" && exitCode !== "0") return `${label} is down (it ended with ${exitCode})`;
    if (Date.parse(started) >= sinceMs) return `${label} started at ${started.slice(11, 19)}`;
    // A container that never ended has Docker's zero time here.
    if (Date.parse(finished) >= sinceMs) return `${label} ended at ${finished.slice(11, 19)}`;
  }
  return undefined;
}

/**
 * Of `names`, the containers Docker does not call healthy now (running, with a health check, and another word than
 * `healthy`): what /state asks after a thaw to say that Docker's word is still behind the daemon's own probe.
 * Docker not answering leaves every name behind: nothing is known.
 */
export async function healthBehind(names: string[], run: DockerRun = docker): Promise<string[]> {
  if (!names.length) return [];
  const read = await run(["inspect", "--format", "{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}", ...names]);
  if (read.status !== 0) return [...names];
  return read.stdout
    .split("\n")
    .filter(Boolean)
    .map(line => line.trim().split("|"))
    .filter(([, status = "", health = ""]) => status === "running" && health !== "" && health !== "healthy")
    .map(([name = ""]) => name.replace(/^\//, ""));
}

/** One `docker` command, awaited: what the restart code asks Docker with (a test gives its own). */
export type DockerRun = (args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>;

/** Whether the supervisor may start a container now: true, or the reason it may not (false: the workspace is not open). */
export type MayStart = () => boolean | string | Promise<boolean | string>;

const NOT_OPEN = "the workspace is not open (sealed, preparing or closing)";

/**
 * Applies each container's labelled restart policy for one Compose project. `allowed()` other than true (sealed,
 * preparing, or a boot whose guard this daemon has not verified): nothing is started, and the log says why. Every
 * question to Docker is awaited: a container that dies never holds the daemon's loop.
 */
export class RestartSupervisor {
  private readonly events: Pick<ContainerEvents, "wait" | "drain" | "close">;
  private readonly restarts = new Map<string, number>();
  private readonly startedAt = new Map<string, number>();
  private readonly asked = new Map<string, number>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private closed = false;
  /** What it did, newest last: for the feed and for tests. */
  readonly log: Array<{ at: number; container: string; did: "restarted" | "left"; why: string }> = [];

  /** The containers a policy would have started that were not, because starting was not allowed: newest last, at most fifty. */
  notStarted(): Array<{ at: number; container: string; why: string }> {
    return this.held.slice();
  }
  private readonly held: Array<{ at: number; container: string; why: string }> = [];
  /**
   * Held by something other than the lock (the guard not verified): container name -> id. Nobody else finishes
   * these (an unseal starts what a seal held; nothing starts what the guard held), so this supervisor asks again
   * every `retryMs` and starts them when it may, and keeps them in `heldFile` for the daemon after this one, whose
   * `reconcile` takes them as due whatever their exit code says. (Found live: a container held while the guard
   * could not be installed stayed down under a later daemon whose guard could, and /state said nothing.)
   */
  private readonly owed = new Map<string, string>();
  private retryTimer: NodeJS.Timeout | undefined;
  private readonly heldFile: string | undefined;
  private readonly owner: string;
  private readonly retryMs: number;
  private keep(): void {
    if (!this.heldFile) return;
    try {
      if (this.owed.size === 0) return void rmSync(this.heldFile, { force: true });
      mkdirSync(dirname(this.heldFile), { recursive: true });
      writeFileSync(this.heldFile, `${JSON.stringify({ owner: this.owner, held: [...this.owed.keys()] })}\n`);
    } catch {}
  }
  /** The names an earlier daemon of this same machine held and never started. */
  private kept(): Set<string> {
    if (!this.heldFile) return new Set();
    try {
      const read = JSON.parse(readFileSync(this.heldFile, "utf8")) as { owner?: string; held?: string[] };
      return new Set(read.owner === this.owner && Array.isArray(read.held) ? read.held.map(String) : []);
    } catch {
      return new Set();
    }
  }
  private owe(container: string, id: string): void {
    this.owed.set(container, id);
    this.keep();
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setInterval(() => void this.retry(), this.retryMs);
    this.retryTimer.unref();
  }
  /** Asks again for what the guard held: started when it may be, left (and said) while it may not. */
  async retry(): Promise<string[]> {
    if (this.owed.size === 0 || this.closed) {
      clearInterval(this.retryTimer);
      this.retryTimer = undefined;
      return [];
    }
    const refused = await this.refusal();
    if (this.closed) return [];
    if (refused) {
      // The reason as it is now; a lock that is not open is the lock's to finish, and the container stays owed.
      if (refused !== NOT_OPEN) for (const name of this.owed.keys()) this.hold(name, refused);
      return [];
    }
    const started: string[] = [];
    for (const [name, id] of [...this.owed]) {
      const ran = await this.run(["start", id]);
      this.log.push({ at: Date.now(), container: name, did: ran.status === 0 ? "restarted" : "left", why: ran.status === 0 ? "it was held until this machine's guard was verified, and its policy says it runs" : "it is gone" });
      if (ran.status === 0) started.push(name);
      this.started(name);
    }
    return started;
  }
  /** container name -> the id it was held by: a start or a removal of that id, by anybody, ends the row. */
  private readonly heldIds = new Map<string, string>();
  private gone(id: string): void {
    for (const [name, held] of [...this.heldIds]) {
      if (!(held && (id === held || id.startsWith(held) || held.startsWith(id)))) continue;
      this.heldIds.delete(name);
      const index = this.held.findIndex(row => row.container === name);
      if (index >= 0) this.held.splice(index, 1);
    }
  }
  private lastChange: { at: number; what: string } | undefined;
  /** The last death, start or removal of a container of the project this supervisor saw, if it was at or after `sinceMs`. */
  changedSince(sinceMs: number): string | undefined {
    return this.lastChange && this.lastChange.at >= sinceMs ? this.lastChange.what : undefined;
  }
  private hold(container: string, why: string, id = this.owed.get(container) ?? this.heldIds.get(container) ?? ""): void {
    if (id) this.heldIds.set(container, id);
    const at = Date.now();
    this.log.push({ at, container, did: "left", why });
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
    // One line a container: its newest reason. A container started since is no longer "not started".
    const index = this.held.findIndex(row => row.container === container);
    if (index >= 0) this.held.splice(index, 1);
    this.held.push({ at, container, why });
    if (this.held.length > 50) this.held.shift();
  }
  private started(container: string): void {
    const index = this.held.findIndex(row => row.container === container);
    if (index >= 0) this.held.splice(index, 1);
    if (this.owed.delete(container)) this.keep();
  }

  private readonly project: string;
  private readonly allowed: MayStart;
  private readonly run: DockerRun;

  constructor(project: string, allowed: MayStart = () => true, deps: { run?: DockerRun; events?: Pick<ContainerEvents, "wait" | "drain" | "close">; heldFile?: string; owner?: string; retryMs?: number } = {}) {
    this.heldFile = deps.heldFile;
    this.owner = deps.owner ?? "";
    this.retryMs = deps.retryMs ?? 30_000;
    this.project = project;
    this.allowed = allowed;
    this.run = deps.run ?? docker;
    this.events = deps.events ?? new ContainerEvents(project);
    void this.loop();
  }

  /** Undefined when a container may be started now; otherwise why not. An `allowed` that throws allows nothing. */
  private async refusal(): Promise<string | undefined> {
    try {
      const said = await this.allowed();
      return said === true ? undefined : said === false ? NOT_OPEN : said;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private async policy(id: string): Promise<{ policy: string; name: string } | undefined> {
    const ran = await this.run(["inspect", "--format", `{{index .Config.Labels "${RESTART_LABEL}"}}|{{.Name}}`, id]);
    if (ran.status !== 0) return undefined;
    const [policy = "", name = ""] = ran.stdout.trim().split("|");
    return policy ? { policy, name: name.replace(/^\//, "") } : undefined;
  }

  private async loop(): Promise<void> {
    while (!this.closed) {
      await this.events.wait(5000);
      if (this.closed) break;
      for (const event of this.events.drain()) {
        // What a recorded check could not have seen: a container of the workload dying, starting, or going.
        if (event.action === "die" || event.action === "start" || event.action === "destroy") this.lastChange = { at: Date.now(), what: `a container (${event.id.slice(0, 12)}) ${event.action === "die" ? "died" : event.action === "start" ? "started" : "was removed"}` };
        if (event.action === "kill" || event.action === "stop") this.asked.set(event.id, event.at || Date.now());
        else if (event.action === "start") {
          this.startedAt.set(event.id, Date.now());
          // Started by somebody else (an unseal, an apply): it is no longer "not started".
          this.gone(event.id);
        } else if (event.action === "destroy") {
          for (const map of [this.restarts, this.startedAt, this.asked]) map.delete(event.id);
          this.gone(event.id);
        }
        else if (event.action === "die") await this.died(event.id, event.exitCode ?? 0, event.at || Date.now());
      }
    }
  }

  private async died(id: string, code: number, at: number): Promise<void> {
    const labelled = await this.policy(id);
    if (!labelled || this.closed) return;
    // Ten seconds up is a start that worked: the count begins again, as Docker's does.
    if (Date.now() - (this.startedAt.get(id) ?? 0) > 10_000) this.restarts.set(id, 0);
    const askedAt = this.asked.get(id) ?? 0;
    const decision = restartDecision(labelled.policy, { code, asked: askedAt > 0 && at - askedAt < 15_000 && at >= askedAt - 1000 }, this.restarts.get(id) ?? 0);
    if (!decision.restart) return void this.log.push({ at: Date.now(), container: labelled.name, did: "left", why: decision.why });
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void (async () => {
        if (this.closed) return;
        const refused = await this.refusal();
        if (this.closed) return;
        if (refused) {
          this.hold(labelled.name, refused, id);
          if (refused !== NOT_OPEN) this.owe(labelled.name, id);
          return;
        }
        this.restarts.set(id, (this.restarts.get(id) ?? 0) + 1);
        const started = await this.run(["start", id]);
        this.log.push({ at: Date.now(), container: labelled.name, did: started.status === 0 ? "restarted" : "left", why: started.status === 0 ? decision.why : "it is gone" });
        if (started.status === 0) this.started(labelled.name);
      })();
    }, decision.afterMs);
    this.timers.add(timer);
  }

  /**
   * At the daemon's start: a service that should be running and is not (it died while no daemon was there to apply
   * its policy) is started, by its policy. Returns the containers started. Nothing is started unless `allowed()` says
   * true: on a disk that came from elsewhere, a carried container is never started in a boot whose guard this daemon
   * has not verified (decision copy-always-preparing); what was left, and why, is in the log.
   */
  async reconcile(): Promise<string[]> {
    const listed = await this.run(["ps", "-a", "--filter", `label=com.docker.compose.project=${this.project}`, "--filter", "status=exited", "--format", `{{.ID}}|{{.Names}}|{{.Label "${RESTART_LABEL}"}}|{{.Status}}`]);
    const due: Array<{ id: string; name: string }> = [];
    const kept = this.kept();
    for (const line of (listed.stdout ?? "").split("\n").filter(Boolean)) {
      const [id = "", name = "", policy = "", status = ""] = line.split("|");
      const code = Number(/Exited \((\d+)\)/.exec(status)?.[1] ?? 0);
      // Nobody saw why it stopped. `always` runs; `on-failure` runs if it failed (a container stopped on purpose exits 0 or by signal, 137/143, which a service's own crash does not usually produce).
      // Or the daemon before this one saw it die, owed it a start by its policy, and was kept from it by the guard.
      if (policy === "always" || (/^on-failure/.test(policy) && code !== 0 && code !== 137 && code !== 143) || (policy && kept.has(name))) due.push({ id, name });
    }
    if (due.length === 0) return void this.keep() ?? [];
    const refused = await this.refusal();
    if (refused) {
      for (const { id, name } of due) {
        this.hold(name, refused, id);
        // Due by its policy and kept from it by the guard: owed, so it is started when the guard is verified.
        if (refused !== NOT_OPEN) this.owe(name, id);
      }
      return [];
    }
    const started: string[] = [];
    for (const { id, name } of due) {
      if (this.closed) break;
      if ((await this.run(["start", id])).status === 0) {
        started.push(name);
        this.started(name);
        this.log.push({ at: Date.now(), container: name, did: "restarted", why: "it was down when the daemon started, and its policy says it runs" });
      }
    }
    // What the daemon before this one owed is settled by this pass: the record is this supervisor's own from here.
    this.keep();
    return started;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.retryTimer);
    for (const timer of this.timers) clearTimeout(timer);
    this.events.close();
  }
}

/**
 * Force-removes every container rlocal made for the project at `root` except its own router, without waiting for any
 * of them to stop: what a machine about to be captured must not carry (a disk booted later then has no workload
 * container to start ahead of the guard). Bounded by `timeoutMs`. Returns the names removed, or why it could not.
 *
 * A container that is PAUSED (a workload frozen by the seal) is killed first, in one call for all of them: a
 * paused container cannot be stopped gracefully and nothing here waits on one. The kill is delivered to the frozen
 * processes as it is to running ones; the stores were made durable before they were frozen, and start by their own
 * recovery wherever this disk is booted, as after any forced removal.
 */
export function removeWorkloadContainers(root: string, timeoutMs: number, run: (args: string[], timeout: number) => { status: number | null; stdout: string; stderr: string; error?: Error } = (args, timeout) => spawnSync("docker", args, { encoding: "utf8", timeout, killSignal: "SIGKILL" })): { ok: boolean; removed: string[]; detail?: string } {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  const list = () => {
    const listed = run(["ps", "-a", "--filter", `label=dev.railway.local.root=${root}`, "--format", '{{.ID}}|{{.Names}}|{{.Label "dev.railway.local.kind"}}|{{.State}}'], left());
    if (listed.status !== 0) return { error: listed.error ? String(listed.error.message) : (listed.stderr ?? "").trim().split("\n").pop() || "docker ps failed" };
    return { rows: listed.stdout.split("\n").filter(Boolean).map(line => line.split("|")).filter(([, , kind]) => kind !== "router") };
  };
  const first = list();
  if (!first.rows) return { ok: false, removed: [], detail: first.error };
  const rows = first.rows;
  if (rows.length === 0) return { ok: true, removed: [] };
  // The scheduler first, alone: it starts the cron jobs' containers through the engine, and must not start one
  // while the others are being removed. Best effort: it is in the removal below as well.
  const schedulers = rows.filter(([, , kind]) => kind === "cron-scheduler");
  if (schedulers.length) run(["rm", "--force", "--volumes=false", ...schedulers.map(([id]) => id!)], Math.min(4000, left()));
  const paused = rows.filter(([, , , state]) => state === "paused");
  // Best effort: what it leaves, the forced removal below still has to remove, and says if it cannot.
  if (paused.length) run(["kill", ...paused.map(([id]) => id!)], Math.min(4000, left()));
  const rest = rows.filter(row => !schedulers.includes(row));
  const removed = rest.length ? run(["rm", "--force", "--volumes=false", ...rest.map(([id]) => id!)], left()) : { status: 0, stdout: "", stderr: "" };
  const names = rows.map(([, name]) => name!);
  const pausedSaid = paused.length ? ` (${paused.length} of ${rows.length} were paused)` : "";
  if (removed.status !== 0) return { ok: false, removed: [], detail: `${removed.error ? String(removed.error.message) : (removed.stderr ?? "").trim().split("\n").pop() || "docker rm failed"}${pausedSaid}` };
  // "Removed" is what a second listing says, not what the command's exit said: a container made or started while
  // the removal ran (found: a capture the platform called prepared held one, with the engine's own file half
  // written) is removed once more, and if any is still there the step has not ended well.
  let after = list();
  if (after.rows?.length) {
    run(["rm", "--force", "--volumes=false", ...after.rows.map(([id]) => id!)], left());
    names.push(...after.rows.map(([, name]) => name!).filter(name => !names.includes(name)));
    after = list();
  }
  if (!after.rows) return { ok: false, removed: [], detail: `the removal could not be checked (${after.error})${pausedSaid}` };
  if (after.rows.length) return { ok: false, removed: [], detail: `still there after two removals: ${after.rows.map(([, name, , state]) => `${name} (${state})`).join(", ")}${pausedSaid}` };
  return { ok: true, removed: names };
}

/**
 * Follows a container's output from now on, line by line, for as long as it is wanted: when the container is replaced
 * or not there yet, it is asked for again a second later (lines written in between are not seen). Returns what stops it.
 */
export function followLogs(container: string, onLine: (line: string) => void): () => void {
  let stopped = false;
  let child: ReturnType<typeof spawn> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const open = () => {
    if (stopped) return;
    let buffer = "";
    const take = (chunk: Buffer | string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) if (line) onLine(line);
    };
    try {
      child = spawn("docker", ["logs", "--follow", "--since", "0s", container], { stdio: ["ignore", "pipe", "pipe"] });
      child.stdout!.on("data", take);
      child.stderr!.on("data", take);
      child.on("error", () => {});
      child.on("close", () => {
        if (!stopped) timer = setTimeout(open, 1000);
      });
    } catch {
      timer = setTimeout(open, 1000);
    }
  };
  open();
  return () => {
    stopped = true;
    clearTimeout(timer);
    child?.kill("SIGTERM");
  };
}

// ---- dev mode: what an edit that needs no build asks of Docker (src/dev-mode.ts `SyncDeps`) ----

/** The time Docker wrote before a log line (`docker logs --timestamps`), in epoch ms; undefined for a line without one. */
export function logLineTime(line: string): number | undefined {
  const stamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z /.exec(line);
  if (!stamp) return undefined;
  const ms = Date.parse(`${stamp[1]}Z`);
  return Number.isNaN(ms) ? undefined : ms + Math.floor(Number(`0.${stamp[2] ?? "0"}`) * 1000);
}

/**
 * Follows the output of each container from `sinceMs` on. Resolves with the time (Docker's own, of the line) of the
 * last output once EVERY container has written at or after `sinceMs` and, with `settleMs`, none has written for that
 * long; undefined when one has written nothing by `timeoutMs`, or when the signal is aborted. Every follower it
 * started is ended before it resolves.
 */
export function outputSince(names: string[], sinceMs: number, options: { timeoutMs: number; settleMs: number; signal?: AbortSignal }, start: (name: string, since: string, onLine: (line: string) => void) => () => void = followLogsSince): Promise<number | undefined> {
  return new Promise(resolve => {
    const last = new Map<string, number>();
    let settle: NodeJS.Timeout | undefined;
    const stops: Array<() => void> = [];
    const finish = (answer: number | undefined) => {
      clearTimeout(timer);
      clearTimeout(settle);
      options.signal?.removeEventListener("abort", aborted);
      for (const stop of stops) stop();
      resolve(answer);
    };
    const all = () => names.every(name => last.has(name));
    const aborted = () => finish(undefined);
    const timer = setTimeout(() => finish(all() ? Math.max(...last.values()) : undefined), options.timeoutMs);
    if (options.signal?.aborted) return finish(undefined);
    options.signal?.addEventListener("abort", aborted, { once: true });
    for (const name of names) {
      stops.push(
        start(name, (sinceMs / 1000).toFixed(3), line => {
          const at = logLineTime(line);
          if (at === undefined || at < sinceMs) return;
          last.set(name, Math.max(at, last.get(name) ?? 0));
          if (!all()) return;
          if (!options.settleMs) return finish(Math.max(...last.values()));
          clearTimeout(settle);
          settle = setTimeout(() => finish(Math.max(...last.values())), options.settleMs);
        }),
      );
    }
  });
}

/** A line a server writes for a request it answered (an access log): output, but not a reload. */
const REQUEST_LINE = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b\s+\S+.*\b[1-5]\d\d\b/;

/** Whether a line of output is a request's (an access log line), which says nothing of a reload. Pure. */
export function requestLine(text: string): boolean {
  return REQUEST_LINE.test(text);
}

/** A line as it is compared between a start and a reload: the timestamp Docker put before it removed, every run of digits made one sign. */
export function lineShape(line: string): string {
  return lineText(line).replace(/\d+/g, "#");
}

/** A line of `docker logs --timestamps` without the timestamp and without colour codes. */
export function lineText(line: string): string {
  return line.replace(/^\d{4}-\d{2}-\d{2}T\S+Z /, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
}

/** The first thing a container printed when it last started (its startup line), in `lineShape`; undefined when it printed nothing or a request first. */
export async function startupLine(name: string, run: DockerRun = docker): Promise<string | undefined> {
  const started = (await run(["inspect", "--format", "{{.State.StartedAt}}", name])).stdout.trim();
  const at = Date.parse(started);
  if (!started || Number.isNaN(at)) return undefined;
  const logged = await run(["logs", "--timestamps", "--since", (at / 1000).toFixed(3), "--until", ((at + 20_000) / 1000).toFixed(3), name]);
  const lines = `${logged.stdout}\n${logged.stderr}`.split("\n").filter(line => logLineTime(line) !== undefined).sort();
  const first = lines.find(line => lineText(line));
  return first && !requestLine(lineText(first)) ? lineShape(first) : undefined;
}

/** The stamp Docker wrote before a container's last log line, as Docker wrote it; undefined when it has logged nothing (or is not there). */
export async function lastLogStamp(name: string, run: DockerRun = docker): Promise<string | undefined> {
  const logged = await run(["logs", "--timestamps", "--tail", "1", name]);
  return `${logged.stdout}\n${logged.stderr}`.split("\n").flatMap(line => /^(\d{4}-\d{2}-\d{2}T\S+Z) /.exec(line)?.[1] ?? []).sort().pop();
}

/** How long output that is not the startup line must have been quiet before it is taken as a reload that is over. */
export const RELOAD_QUIET_MS = 250;

/**
 * The output of dev-mode containers, followed for as long as they run: one `docker logs --follow` per container,
 * started at the first edit that concerns it and kept, so that an edit starts no process to learn whether its
 * reload was printed (on one CPU a `docker logs` is a tenth of a second or more, and a reload is under one).
 *
 * What counts as a reload, after the write: the container's own startup line printed again (a watcher that
 * restarts the process: the new process is up to where it says so), at once; or any other output that is not a
 * request's line, once it has been quiet for `RELOAD_QUIET_MS` (a watcher that says "restarting" before the new
 * process is up, or a server that swaps modules in place and says so). A request's line is never one.
 * A follower that ends (its container stopped or was replaced) is forgotten, and the next asking starts one anew.
 *
 * One clock. The time before a log line is Docker's, and Docker may run on another clock than this process (Docker
 * Desktop's VM: measured 50 ms behind the host and wandering), while the time of a write is this machine's. So an
 * edit's evidence is not found by comparing the two (`arrival`): a follower is ARMED from a point of the log that
 * Docker itself names (the stamp of the container's last line, or the time Docker started it), holds only what
 * came after that point, and a line is "after the write" when it reached this process after the write. Found live:
 * bun printed a syntax error 20 ms after the save, stamped 52 ms before the file's own time; it was taken as older
 * than the edit, and the broken save was known 377 s later, at the start bound.
 */
export class OutputWatch {
  private readonly followers = new Map<string, { stop: () => void; from: number; armed: boolean; lines: Array<{ at: number; seen: number; shape: string; text: string }> }>();
  private readonly arming = new Map<string, Promise<void>>();
  private readonly position: (name: string) => Promise<string | undefined>;
  /** Told when a follower ended by itself (its container stopped or was replaced), not when it was forgotten: whoever arms followers arms the container that took its place. */
  onEnded?: (name: string) => void;
  private readonly startups = new Map<string, Promise<string | undefined>>();
  private waiters: Array<() => void> = [];
  private readonly start: (name: string, since: string, onLine: (line: string) => void, onEnd?: () => void) => () => void;
  private readonly startup: (name: string) => Promise<string | undefined>;

  constructor(start: (name: string, since: string, onLine: (line: string) => void, onEnd?: () => void) => () => void = followLogsSince, startup: (name: string) => Promise<string | undefined> = name => startupLine(name), position: (name: string) => Promise<string | undefined> = name => lastLogStamp(name)) {
    this.start = start;
    this.startup = startup;
    this.position = position;
  }

  /**
   * Follows each container from a point of its log that Docker names, so that everything the follower holds came
   * after that point, by Docker's clock alone: `from` (a time as Docker writes it, such as the container's
   * StartedAt after a restart), or else the stamp of its last line now. One that is armed already is left alone.
   * With `from` the follower is started before this returns: nothing it reads can arrive earlier than a time
   * taken before the call.
   */
  async arm(names: string[], from?: string): Promise<void> {
    await Promise.all(
      names.map(name => {
        if (from !== undefined) return void this.follow(name, 0, from);
        if (this.followers.get(name)?.armed) return undefined;
        let pending = this.arming.get(name);
        if (!pending) {
          pending = this.position(name)
            .catch(() => undefined)
            .then(stamp => {
              // Forgotten meanwhile (its container was restarted or replaced): whoever forgot it arms it anew.
              if (this.arming.get(name) !== pending) return;
              this.arming.delete(name);
              this.follow(name, 0, stamp ?? "0");
            });
          this.arming.set(name, pending);
        }
        return pending;
      }),
    );
  }

  /** What armed followers of these containers were sent at or after `sinceMs` (this process's clock), a request's lines left out: for reading whether an edit broke the service. */
  arrivedSince(names: string[], sinceMs: number): string[] {
    return names.flatMap(name => (this.followers.get(name)?.lines ?? []).filter(line => line.seen >= sinceMs).map(line => line.text));
  }

  private follow(name: string, sinceMs: number, armedFrom?: string): void {
    this.followers.get(name)?.stop();
    this.arming.delete(name);
    const entry: { stop: () => void; from: number; armed: boolean; lines: Array<{ at: number; seen: number; shape: string; text: string }> } = { stop: () => {}, from: sinceMs, armed: armedFrom !== undefined, lines: [] };
    this.followers.set(name, entry);
    entry.stop = this.start(
      name,
      armedFrom ?? (sinceMs / 1000).toFixed(3),
      line => {
        const at = logLineTime(line);
        if (at === undefined) return;
        // The line the position was read from: Docker gives it again, and it was there before.
        if (armedFrom !== undefined && line.startsWith(`${armedFrom} `)) return;
        const shape = lineShape(line);
        if (!shape || requestLine(lineText(line))) return;
        entry.lines.push({ at, seen: Date.now(), shape, text: line.replace(/^\S+ /, "").trimEnd() });
        if (entry.lines.length > 200) entry.lines.splice(0, 100);
        for (const waiter of this.waiters.splice(0)) waiter();
      },
      () => {
        const own = this.followers.get(name) === entry;
        if (own) this.followers.delete(name);
        for (const waiter of this.waiters.splice(0)) waiter();
        if (own) this.onEnded?.(name);
      },
    );
  }

  /**
   * The time (Docker's, of the line) of the reload of every container named, once each has one after `sinceMs`
   * (see the class); with `settleMs`, the startup line too must have been quiet that long (edits close together:
   * it may be the edit before's). Undefined at `timeoutMs` or when aborted.
   *
   * With `arrival`, `sinceMs` is a time of this process's clock (a write's), the followers are armed ones, a
   * line counts when it reached this process at or after it, and the answer is when the reload's line arrived: no
   * time of Docker's is compared with one of this machine's (see the class).
   */
  async since(names: string[], sinceMs: number, options: { timeoutMs: number; settleMs: number; signal?: AbortSignal; arrival?: boolean }): Promise<number | undefined> {
    const when = (line: { at: number; seen: number }): number => (options.arrival ? line.seen : line.at);
    const deadline = Date.now() + options.timeoutMs;
    // A container that is not running ends its follower at once: started twice at most in one asking, not in a loop.
    const started = new Map<string, number>();
    const startups = new Map<string, string | undefined>();
    for (const name of names) {
      if (!this.startups.has(name)) this.startups.set(name, this.startup(name).catch(() => undefined));
      void this.startups.get(name)!.then(shape => {
        startups.set(name, shape);
        for (const waiter of this.waiters.splice(0)) waiter();
      });
    }
    while (!options.signal?.aborted) {
      const now = Date.now();
      let wake = deadline - now;
      const reloads: number[] = [];
      for (const name of names) {
        const known = this.followers.get(name);
        if (options.arrival ? !known?.armed && !this.arming.has(name) && (started.get(name) ?? 0) < 2 : (!known || known.from > sinceMs) && (started.get(name) ?? 0) < 2) {
          started.set(name, (started.get(name) ?? 0) + 1);
          if (options.arrival) void this.arm([name]);
          else this.follow(name, sinceMs);
        }
        const lines = (this.followers.get(name)?.lines ?? []).filter(line => when(line) >= sinceMs);
        const last = lines[lines.length - 1];
        if (!last) continue;
        const again = startups.has(name) && startups.get(name) !== undefined ? [...lines].reverse().find(line => line.shape === startups.get(name)) : undefined;
        // The startup line again: the new process is up, whatever it prints after. With `settleMs` (edits close
        // together) everything must have gone quiet: the line may be the edit before's.
        const basis = again && !options.settleMs ? again : last;
        const quiet = again ? options.settleMs : Math.max(options.settleMs, RELOAD_QUIET_MS);
        if (now - basis.seen >= quiet) reloads.push(when(again ?? last));
        else wake = Math.min(wake, quiet - (now - basis.seen));
      }
      if (reloads.length === names.length) return Math.max(...reloads);
      if (deadline - now <= 0) return undefined;
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(1, wake));
        this.waiters.push(done);
        options.signal?.addEventListener("abort", done, { once: true });
      });
    }
    return undefined;
  }

  /** Ends the followers of these containers (all of them when none is named): they were restarted or replaced. */
  forget(names?: string[]): void {
    for (const name of names ?? [...this.followers.keys()]) {
      this.followers.get(name)?.stop();
      this.followers.delete(name);
      this.arming.delete(name);
      this.startups.delete(name);
    }
  }
}

/** `docker logs --timestamps --since <since> --follow <name>`, a line at a time (both streams). Returns what ends it. */
export function followLogsSince(name: string, since: string, onLine: (line: string) => void, onEnd?: () => void): () => void {
  const child = spawn("docker", ["logs", "--timestamps", "--since", since, "--follow", name], { stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) {
    let rest = "";
    stream.on("data", chunk => {
      const lines = (rest + String(chunk)).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    });
  }
  child.on("error", () => {});
  child.on("exit", () => onEnd?.());
  return () => {
    try {
      child.kill();
    } catch {}
  };
}

/** What each container wrote since `sinceMs`, timestamps removed, at most `count` lines each. Not yet safe to print (the caller removes known secrets). */
export async function linesSince(names: string[], sinceMs: number, count = 40, run: DockerRun = docker): Promise<string[]> {
  const lines: string[] = [];
  for (const name of names) {
    const logged = await run(["logs", "--timestamps", "--since", (sinceMs / 1000).toFixed(3), "--tail", String(count), name]);
    for (const line of `${logged.stdout}\n${logged.stderr}`.split("\n")) {
      const at = logLineTime(line);
      if (at !== undefined && at >= sinceMs) lines.push(line.replace(/^\S+ /, "").trimEnd());
    }
  }
  return lines.filter(Boolean);
}

/** Whether each container runs, and for how long it has (ms since it last started). */
export async function runningFor(names: string[], run: DockerRun = docker): Promise<Array<{ name: string; running: boolean; forMs: number }>> {
  const found = await run(["inspect", "--format", "{{.Name}} {{.State.Running}} {{.State.StartedAt}}", ...names]);
  const rows = new Map<string, { running: boolean; forMs: number }>();
  for (const line of found.stdout.split("\n")) {
    const [name, running, startedAt] = line.trim().split(" ");
    if (name) rows.set(name.replace(/^\//, ""), { running: running === "true", forMs: Date.now() - (Date.parse(startedAt ?? "") || Date.now()) });
  }
  return names.map(name => ({ name, ...(rows.get(name) ?? { running: false, forMs: 0 }) }));
}

/** The address of each container on the project's network, by the name asked. A container with none (stopped) is left out. */
export async function addressesByName(names: string[], run: DockerRun = docker): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (names.length === 0) return found;
  const ran = await run(["inspect", "--format", "{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", ...names]);
  for (const line of ran.stdout.split("\n")) {
    const [name, address] = line.trim().split(/\s+/);
    if (name && address) found.set(name.replace(/^\//, ""), address);
  }
  return found;
}
