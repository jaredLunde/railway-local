import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { ISOLATED_RESOLVERS, hostResolvConf, privateNetwork, resolveAttached } from "./isolation.ts";
import { caddyFramedProxy } from "./preview-headers.ts";
import type { Attached } from "./isolation.ts";
import { CRON_KEY, ROUTER_KEY, STORAGE_KEY } from "./plan.ts";
import type { LocalPlan, LocalService } from "./plan.ts";
import { RESTART_LABEL } from "./docker.ts";
import type { Container } from "./docker.ts";

// local plan -> a Docker Compose project. The output is plain Compose (JSON
// is valid YAML), so it also runs anywhere `docker compose` does without this
// tool: `docker compose -f .railway/local/compose.json up`.

export const IMAGES = {
  router: "caddy:2-alpine",
  storage: "versity/versitygw:v1.11.0",
  cron: "docker:28-cli",
};

/** In the state directory: the secret a reader presents to the router for the full documents (src/state-feed.ts makes it). */
export const FEED_TOKEN_FILE = "feed-token";
/** Where the router serves the full state and changes documents, to a request that carries the token; and where it reads them from. */
export const FULL_FEED_PREFIX = "/_rlocal/full";
export const FULL_FEED_DIR = "router/full";

/**
 * The stack's token for the full documents: read, or made on first use (32 random bytes; mode 0600). Undefined only
 * where there is no state directory to keep it in, or it cannot be written. Made HERE too, not only when the feed
 * begins: the router's file is rendered with it, and a first `up` rendered that file before the feed had made the
 * token (found live on a first up whose build failed: the token was on the disk, the router's file had none, and
 * the full documents answered 401 to their own token until the next apply, which a failed up never reaches).
 */
export function feedToken(stateDir: string): string | undefined {
  const file = join(stateDir, FEED_TOKEN_FILE);
  try {
    const have = readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(have)) return have;
  } catch {}
  try {
    if (!existsSync(stateDir)) return undefined;
    const token = randomBytes(32).toString("hex");
    const partial = `${file}.${process.pid}.tmp`;
    writeFileSync(partial, `${token}\n`, { mode: 0o600 });
    renameSync(partial, file);
    return token;
  } catch {
    return undefined;
  }
}

/**
 * In the state directory: the port the daemon answers the router's "may this request pass" on (src/workspace-server.ts
 * `hold`). There only on the workspace path; with it, requests to a service on the router's own loopback port (the
 * machine's own shell) are held until the generation that rebuilds the service is applied.
 */
export const HOLD_PORT_FILE = "hold-port";

function holdPort(stateDir: string): number | undefined {
  try {
    const port = Number(readFileSync(join(stateDir, HOLD_PORT_FILE), "utf8").trim());
    return Number.isInteger(port) && port > 1023 && port < 65536 ? port : undefined;
  } catch {
    return undefined;
  }
}

export interface ComposeService {
  image: string;
  entrypoint?: string[];
  command?: string[];
  environment?: Record<string, string>;
  networks?: Record<string, { aliases: string[] }>;
  dns?: string[];
  extra_hosts?: string[];
  ports?: string[];
  volumes?: string[];
  restart?: string;
  user?: string;
  healthcheck?: Record<string, unknown>;
  depends_on?: Record<string, { condition: string }>;
  deploy?: { replicas: number };
  profiles?: string[];
  labels?: Record<string, string>;
  stop_grace_period?: string;
  logging?: { driver?: string; options: Record<string, string> };
}

export interface ComposeFile {
  name: string;
  services: Record<string, ComposeService>;
  volumes: Record<string, Record<string, never>>;
}

export interface Rendered {
  compose: ComposeFile;
  caddyfile: string;
  crontab: string;
  /** Services `up` starts; cron services are created but left stopped. */
  longRunning: string[];
  oneShot: string[];
  cron: string[];
}

export function predeployKey(key: string): string {
  return `${key}-predeploy`;
}

export function containerName(plan: LocalPlan, key: string, index = 1): string {
  return `${plan.slug}-${key}-${index}`;
}

/**
 * The resolvers every container is given when this machine sits on a Railway
 * private network, which is where a sandbox with a public address has to run
 * (src/isolation.ts has the whole story).
 *
 * Docker answers a name it has a container for and hands every other name to
 * the machine's resolver. On a private network that resolver knows the
 * ENVIRONMENT's services (`api.railway.internal`, and plain `api` through the
 * search list), so a name nothing here answers to (a service left out of the
 * slice, or one that is building, crashed or being replaced) resolved to the
 * real service. So the containers get the resolvers the platform itself gives
 * an ISOLATED sandbox: they still find each other and the internet, and a
 * private name that is not running here does not resolve at all. The guard in
 * src/isolation.ts is what refuses the connection; this is what makes the
 * failure a clean "no such host", and what still holds before the guard is up.
 *
 * RLOCAL_CONTAINER_DNS overrides: a comma-separated list, or `host` to leave
 * the machine's resolver in place (the guard still rejects the connection).
 */
export function isolatedDns(resolvConf: string | undefined = hostResolvConf(), override: string | undefined = process.env.RLOCAL_CONTAINER_DNS): string[] | undefined {
  if (override?.trim()) return override.trim() === "host" ? undefined : override.split(",").map(entry => entry.trim()).filter(Boolean);
  return privateNetwork(resolvConf) ? [...ISOLATED_RESOLVERS] : undefined;
}

export interface ContainerNetwork {
  dns?: string[];
  /** `name:address` for each environment service the slice is attached to (--attach-private-network), so only those private names resolve. */
  extraHosts?: string[];
}

/** How this machine's containers resolve names: nothing special on a laptop; isolated, plus what the slice attached, on a private network. */
export function containerNetwork(plan: Pick<LocalPlan, "attached">, attached: Attached[] = resolveAttached(Object.fromEntries((plan.attached ?? []).map(entry => [entry.name, entry.host]))), dns: string[] | undefined = isolatedDns()): ContainerNetwork {
  const hostOf = new Map((plan.attached ?? []).map(entry => [entry.name, entry.host]));
  // One address per name, IPv4 first: the project's network is IPv4.
  const extraHosts = attached.flatMap(entry => {
    const address = entry.addresses.find(candidate => !candidate.includes(":")) ?? entry.addresses[0];
    return address && hostOf.has(entry.name) ? [`${hostOf.get(entry.name)}:${address.includes(":") ? `[${address}]` : address}`] : [];
  });
  return { ...(dns?.length ? { dns } : {}), ...(extraHosts.length ? { extraHosts } : {}) };
}

/** On a container whose source is mounted (dev mode), `dev`. Absent: it runs its image as built. */
export const MODE_LABEL = "dev.railway.local.mode";

/** The mode each service of an applied Compose file was rendered in, by the label: what the next apply continues with when nobody says. */
export function appliedModes(applied: Record<string, unknown> | undefined): Record<string, "dev" | "production"> {
  const modes: Record<string, "dev" | "production"> = {};
  for (const [key, service] of Object.entries(applied ?? {})) {
    const labels = (service as { labels?: Record<string, string> } | undefined)?.labels;
    if (labels?.["dev.railway.local.service"] && !labels["dev.railway.local.role"]) modes[key] = labels[MODE_LABEL] === "dev" ? "dev" : "production";
  }
  return modes;
}

/**
 * A command as rlocal hands it to `/bin/sh -c`: with `exec` before it when it is one simple command, so that the
 * command is the container's first process and gets the stop signal itself. Under `sh -c "<command>"` a shell that
 * does not exec its last command (dash) stays the first process and passes no SIGTERM on: the container then waits
 * out its whole grace period and is killed (measured in a sandbox: a restart of the same server took 4.8 to 6.8 s
 * under `sh -c`, 1.2 to 5.2 s exec'd). Left as it is: a command with a shell operator, a substitution, a redirect or
 * a line break (exec would apply to its first part only), one that already begins with exec, and a shell keyword or
 * builtin that exec cannot run. Variable assignments before the command stay before `exec`. Pure.
 */
export function execForm(command: string): string {
  const text = command.trim();
  if (!text || /[;&|<>()`\n]|\$\(/.test(text)) return command;
  const assignments = /^((?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"']*)\s+)*)(.*)$/.exec(text)!;
  const [, before = "", rest = ""] = assignments;
  const first = rest.split(/\s+/)[0] ?? "";
  if (!first || /^(exec|cd|export|set|unset|source|\.|eval|if|for|while|until|case|\{|!|trap|ulimit|umask|wait|exit|return|test|\[|:|true|false|echo|printf|read|alias|command|time)$/.test(first)) return command;
  return `${before}exec ${rest}`;
}

export function render(plan: LocalPlan, stateDir: string, options: ContainerNetwork = containerNetwork(plan)): Rendered {
  const services: Record<string, ComposeService> = {};
  const longRunning: string[] = [];
  const oneShot: string[] = [];
  const cron: string[] = [];

  for (const service of plan.services) {
    const environment = Object.fromEntries(Object.entries(service.env).map(([name, entry]) => [name, escape(entry.value)]));
    const dependsOn: Record<string, { condition: string }> = {};
    for (const dependency of service.dependsOn) dependsOn[dependency] = { condition: "service_healthy" };
    // Dev mode (decision edits-reach-a-dev-server): the service's source directory, read-only, over the image's own;
    // the directories that stay the image's (dependencies, build output) are each a volume of the container's own,
    // filled from the image when the container is made. The pre-deploy step sees the same tree.
    const dev = service.dev && service.build ? service.dev : undefined;
    const mounted = dev ? [`${service.build!.context}:${dev.mount}:ro`, ...dev.keep.map(name => `${dev.mount.replace(/\/+$/, "")}/${name}`)] : [];
    const volumes = [...service.volumes.map(volume => `${volume.hostPath ?? volume.volume}:${volume.mountPath}`), ...mounted];
    const labels = {
      "dev.railway.local.root": plan.root,
      "dev.railway.local.service": service.name,
      "dev.railway.local.kind": service.kind,
      ...(dev ? { [MODE_LABEL]: "dev" } : {}),
    };

    if (service.preDeploy.length && !service.cron) {
      const key = predeployKey(service.key);
      services[key] = {
        image: service.image,
        entrypoint: ["/bin/sh", "-c", escape(service.preDeploy.length === 1 ? execForm(service.preDeploy[0]!) : service.preDeploy.join(" && "))],
        environment,
        ...(volumes.length ? { volumes } : {}),
        restart: "no",
        ...(Object.keys(dependsOn).length ? { depends_on: { ...dependsOn } } : {}),
        labels: { ...labels, "dev.railway.local.role": "pre-deploy" },
      };
      oneShot.push(key);
      dependsOn[key] = { condition: "service_completed_successfully" };
    }

    services[service.key] = {
      image: service.image,
      ...(dev?.command ? { entrypoint: ["/bin/sh", "-c", escape(execForm(dev.command))] } : service.start ? { entrypoint: ["/bin/sh", "-c", escape(execForm(service.start))] } : {}),
      environment,
      networks: { default: { aliases: [service.privateDomain] } },
      ...(service.tcp.length ? { ports: service.tcp.map(port => `127.0.0.1:${port.host}:${port.internal}`) } : {}),
      ...(volumes.length ? { volumes } : {}),
      restart: service.restart,
      ...(service.user ? { user: service.user } : {}),
      ...(service.healthcheck ? { healthcheck: healthcheck(service) } : {}),
      ...(Object.keys(dependsOn).length ? { depends_on: dependsOn } : {}),
      ...(service.replicas > 1 ? { deploy: { replicas: service.replicas } } : {}),
      ...(service.cron ? { profiles: ["cron"] } : {}),
      labels: { ...labels, ...(service.cron ? { "dev.railway.local.cron": service.cron } : {}) },
      stop_grace_period: "3s",
    };
    (service.cron ? cron : longRunning).push(service.key);
  }

  if (plan.storage) {
    const directories = plan.buckets.map(bucket => `/data/${bucket.bucket}`).join(" ");
    services[STORAGE_KEY] = {
      image: IMAGES.storage,
      entrypoint: ["/bin/sh", "-c", `mkdir -p ${directories} && exec versitygw --port :${plan.storage.port} --region auto posix /data`],
      environment: { ROOT_ACCESS_KEY: plan.storage.accessKey, ROOT_SECRET_KEY: plan.storage.secretKey },
      networks: { default: { aliases: ["storage.railway.internal"] } },
      volumes: ["railway-storage:/data"],
      restart: "on-failure",
      healthcheck: {
        test: ["CMD-SHELL", `nc -z 127.0.0.1 ${plan.storage.port}`],
        interval: `${HEALTH_INTERVAL_SEC}s`,
        timeout: "3s",
        retries: 30,
        start_period: "20s",
        start_interval: `${healthStartIntervalMs()}ms`,
      },
      labels: { "dev.railway.local.root": plan.root, "dev.railway.local.kind": "storage" },
      stop_grace_period: "3s",
    };
    longRunning.push(STORAGE_KEY);
  }

  if (cron.length) {
    services[CRON_KEY] = {
      image: IMAGES.cron,
      // busybox crond re-reads the directory when it changes, so a new
      // schedule needs no restart.
      entrypoint: ["crond", "-f", "-l", "8", "-c", "/etc/rlocal-cron"],
      environment: { TZ: "UTC" },
      volumes: [`${stateDir}/cron:/etc/rlocal-cron:ro`, "/var/run/docker.sock:/var/run/docker.sock"],
      restart: "on-failure",
      labels: { "dev.railway.local.root": plan.root, "dev.railway.local.kind": "cron-scheduler" },
      stop_grace_period: "1s",
    };
    longRunning.push(CRON_KEY);
  }

  services[ROUTER_KEY] = {
    image: IMAGES.router,
    command: ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile", "--watch"],
    // A real domain resolves through public DNS; only local names need an alias.
    networks: { default: { aliases: [...new Set(plan.router.routes.filter(route => !route.external).map(route => route.host))] } },
    // Local routes listen on loopback. A port a real domain forwards to must
    // be reachable from outside the machine.
    ports: [
      `127.0.0.1:${plan.router.port}:${plan.router.port}`,
      ...[...new Set([...plan.router.routes, ...plan.router.canvasSites].filter(site => site.external && site.listen !== plan.router.port).map(site => site.listen))].map(port => `${port}:${port}`),
    ],
    volumes: [`${stateDir}/router:/etc/caddy:ro`],
    // Only on the workspace path: the router asks the daemon, which runs on the machine itself.
    // There the router also writes one line per request for the daemon to read (see `routerLog`): kept small.
    ...(holdPort(stateDir) ? { extra_hosts: ["host.docker.internal:host-gateway"], logging: { driver: "json-file", options: { "max-size": "5m", "max-file": "2" } } } : {}),
    restart: "on-failure",
    labels: { "dev.railway.local.root": plan.root, "dev.railway.local.kind": "router" },
    stop_grace_period: "1s",
  };
  longRunning.push(ROUTER_KEY);

  // The workspace path: Docker restarts nothing by itself (a disk booted from a copy must start no workload container
  // ahead of the guard); each container's own policy travels in a label and the daemon applies it (src/docker.ts).
  if (holdPort(stateDir)) {
    for (const [key, service] of Object.entries(services)) {
      if (key === ROUTER_KEY || service.restart === undefined) continue;
      service.labels = { ...service.labels, [RESTART_LABEL]: service.restart };
      service.restart = "no";
    }
  }

  // See isolatedDns: on a Railway private network no container may resolve a name through the machine's resolver.
  if (options.dns?.length) for (const service of Object.values(services)) service.dns = [...options.dns];
  if (options.extraHosts?.length) for (const service of Object.values(services)) service.extra_hosts = [...(service.extra_hosts ?? []), ...options.extraHosts];

  const volumes: ComposeFile["volumes"] = {};
  for (const volume of plan.volumes) volumes[volume] = {};
  if (plan.storage) volumes["railway-storage"] = {};

  const crontab = plan.services
    .filter(service => service.cron)
    .map(service => `${service.cron} docker start ${containerName(plan, service.key)} >/dev/null 2>&1`)
    .join("\n");

  return {
    compose: { name: plan.slug, services, volumes },
    caddyfile: caddyfile(plan, feedToken(stateDir), holdPort(stateDir)),
    crontab: crontab ? `${crontab}\n` : "",
    longRunning,
    oneShot,
    cron,
  };
}

/** In a container: which tool its HTTP health probe uses, found once (the image does not change under a container). */
const PROBE_CACHE = "/tmp/.rlocal-probe";

/**
 * The command a health probe runs in the container, for Docker's healthcheck and for the follower's own asking.
 *
 * A service that declares a health path is asked `GET <path>` on its own port and is healthy on a 2xx status line,
 * as before. What changed is the cost: the old test looked for a tool with a chain of `command -v` on every run and
 * took the first of curl, wget, bun, node, python3; on a Railpack bun image that is a `bun` runtime started per
 * check per replica (measured: about 29 processes and 0.44 to 1.3 s per check; half of a one-vCPU sandbox at rest).
 * Now the tool is found ONCE per container and remembered in a file there, and bash comes first: `/dev/tcp`, `printf`,
 * `read` and `case` are all the shell's own, so a probe is one process (the shell Docker starts, replaced by bash)
 * and starts no runtime. Without bash: curl, wget, then a runtime, as before; with none of them the service is
 * taken as healthy, as before.
 * What differs in meaning: bash reads the status line of the first answer and follows no redirect (wget, bun and
 * node followed them; curl did not), so a health path that answers 3xx is not healthy where bash is used.
 * A store's own check (pg_isready, redis-cli ping) and any test with no path are run as they are.
 */
export function probeTest(check: { test: string; path?: string }, cache = `\${RLOCAL_PROBE_CACHE:-${PROBE_CACHE}}`): string {
  if (!check.path) return check.test;
  const path = check.path.startsWith("/") ? check.path : `/${check.path}`;
  // A path that would need quoting inside the shell's quotes: the test as planned.
  if (!/^[A-Za-z0-9/_.~?&=%:@,+-]+$/.test(path)) return check.test;
  const bash = `exec 3<>/dev/tcp/127.0.0.1/$PORT || exit 1; printf "GET %s HTTP/1.0\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n" "${path}" >&3; read -r -t 4 l <&3 || exit 1; case "$l" in HTTP/*" 2"[0-9][0-9]*) exit 0;; esac; exit 1`;
  return [
    `c="${cache}"; u="http://127.0.0.1:\${PORT}${path}"`,
    `{ read -r t < "$c"; } 2>/dev/null || { t=none; for x in bash curl wget bun node python3; do if command -v "$x" >/dev/null 2>&1; then t=$x; break; fi; done; echo "$t" > "$c"; } 2>/dev/null`,
    `case "$t" in`,
    `bash) exec bash -c '${bash}' ;;`,
    `curl) exec curl -fsS -o /dev/null "$u" ;;`,
    `wget) exec wget -q -O /dev/null "$u" ;;`,
    `bun) exec bun -e 'const r=await fetch(process.argv[1]);process.exit(r.ok?0:1)' "$u" ;;`,
    `node) exec node -e 'fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "$u" ;;`,
    `python3) exec python3 -c 'import sys,urllib.request;urllib.request.urlopen(sys.argv[1],timeout=4)' "$u" ;;`,
    // No tool at all: taken as healthy, as before. Anything else in the file is not a tool's name: found again next time.
    `none) exit 0 ;;`,
    `*) rm -f "$c"; exit 1 ;;`,
    `esac`,
  ].join("\n");
}

/** Once healthy, Docker asks this often. A check costs a process in the container and work in the engine; nothing here acts on a healthy service turning unhealthy faster than this. */
export const HEALTH_INTERVAL_SEC = 10;

/**
 * While a container starts, Docker asks this often. The follower of an `up` asks by itself, sooner (src/cli.ts), so
 * Docker's own asking need not be quick; and on a machine with one CPU every probe competes with the service that is
 * starting, once per replica. 500 ms where there are CPUs to spare, 1 s with two or three, 5 s with one: there the
 * follower asks from its own process by a connection (src/probe.ts), which costs the engine nothing, and Docker's
 * word is only what stands when no follower is asking.
 */
export const healthStartIntervalMs = (cpus: number = availableParallelism()): number => (cpus >= 4 ? 500 : cpus >= 2 ? 1000 : 5000);

/** The follower's first wait between two askings of a starting container's health. */
export const PROBE_FIRST_MS = 100;

/**
 * How long the follower waits before it asks a starting container's health again. Each asking is a `docker exec`:
 * a process in the container and work in the engine, on the same CPUs the service is starting on. So the wait is
 * never shorter than four times what the last asking took (the probes of one container use a fifth of a CPU at
 * most: on a starved one-CPU machine an asking takes a second, and is then repeated every four, not at once), and
 * grows from 100 ms by half each time after the first ten, to a second. Pure.
 */
export function nextProbeDelay(asked: number, delay: number, tookMs: number): number {
  const paced = asked < 10 ? PROBE_FIRST_MS : Math.min(1000, Math.round(Math.max(delay, PROBE_FIRST_MS) * 1.5));
  return Math.max(paced, Math.min(5000, Math.round(tookMs * 4)));
}

/**
 * Whether a follower lists the project's containers again this turn. Each listing is a `docker` process, and on a
 * one-CPU machine that is starting containers a turn comes every hundred milliseconds (a probe of ours is due):
 * listing each time is several processes a second taken from the start it is waiting for. A listing changes only
 * when Docker says so (an event), when this wait started a container itself, or when `compose up` ended; without
 * any of those, once a second, as the wait's own comment promises. Without Docker's events: every turn, as before. Pure.
 */
export function listAgain(input: { listed: boolean; sinceMs: number; events: number; started: number; composeEnded: boolean; live: boolean }): boolean {
  return !input.listed || !input.live || input.events > 0 || input.started > 0 || input.composeEnded || input.sinceMs >= 1000;
}

function healthcheck(service: LocalService): Record<string, unknown> {
  const check = service.healthcheck!;
  return {
    test: ["CMD-SHELL", escape(probeTest(check))],
    interval: `${HEALTH_INTERVAL_SEC}s`,
    timeout: "5s",
    // The same time to "unhealthy" as before: the service's own timeout.
    retries: Math.max(3, Math.ceil(check.timeoutSec / HEALTH_INTERVAL_SEC)),
    start_period: `${Math.min(check.timeoutSec, 120)}s`,
    start_interval: `${healthStartIntervalMs()}ms`,
  };
}

// One Caddy site per public domain. `dynamic a` re-resolves the service name,
// so a route follows restarts and spreads requests across replicas.
/** In the state directory: where the daemon keeps the live generation (`applied`) and the pending one (`pending`, absent when none) for the router. */
export const GENERATION_DIR = "router/gen";

/** The name a service with a public address answers to on the router's loopback port, for the machine's own shell (held on the workspace path). */
export const localHoldHost = (key: string): string => `${key}.localhost`;

// On the workspace path the router writes one JSON line per request to a service, to its own output, under a logger
// named for the route's kind and service. The daemon follows that output (src/cli.ts `serve`): it is how a result can
// say "the service answered 500 on GET /x since this generation went live" and how stale reads are counted from the
// router's side, not only the daemon's. Caddy blanks Authorization and Cookie headers in these lines by itself.

/** The access logger of a route to `key`: `local` is the held site (the machine's own shell), `public` the site a public address forwards to. */
export const routerLogName = (scope: "local" | "public", key: string): string => `rlocal_${scope}_${key.replace(/[^A-Za-z0-9]/g, "_")}`;

/** The logger of the router's last site (no route for this host): the daemon asks for a path there to mark a point in the log. */
export const ROUTER_MARK = { logger: "rlocal_mark", path: "/_rlocal/mark/" };

/**
 * Which requests to a public address are NOT held while their service's generation is pending: a browser's (every
 * browser's User-Agent begins `Mozilla/`; a person's preview must not hang on a build), and rlocal's own feed's probe
 * of the route (src/state-feed.ts sends exactly this User-Agent).
 */
export const PUBLIC_UNHELD = { browser: "^Mozilla/", feed: "rlocal-feed" };
/** The same rule, for a User-Agent as the router logged it: is a request with it held on a public site? */
export const publicHeld = (agent: string | undefined): boolean => !new RegExp(PUBLIC_UNHELD.browser).test(agent ?? "") && agent !== PUBLIC_UNHELD.feed;

const routerLog = (name: string): string[] => [`\tlog ${name} {`, "\t\toutput stderr", "\t\tformat json", "\t}"];

export interface RouterLogEntry {
  /** The logger's own name (`routerLogName`, or the mark's). */
  logger: string;
  /** When the request arrived and when it was answered, ms since the epoch. */
  arrived: number;
  answered: number;
  method: string;
  /** The path, without its query. */
  path: string;
  status: number;
  /** `X-Rlocal-Generation` of the response, when the daemon's hold passed it. */
  generation?: number;
  /** True when the answer is the hold's own refusal, not the service's. */
  refused?: boolean;
  /** On a public site: true when the request was one the router holds (not a browser's, not rlocal's feed's). */
  held?: boolean;
  /** `X-Rlocal-Pending` of the response: a newer generation was on its way when this was answered. */
  pending?: number;
  /** True when the hold could not be reached and the request was passed on unheld (`X-Rlocal-Daemon: gone`). */
  daemonGone?: boolean;
}

/** One line of the router's output, if it is an access line of one of rlocal's loggers. Pure. */
export function parseRouterLog(line: string): RouterLogEntry | undefined {
  const from = line.indexOf('{"');
  if (from < 0 || !line.includes('"http.log.access.rlocal_')) return undefined;
  try {
    const row = JSON.parse(line.slice(from)) as { logger?: string; ts?: number; duration?: number; status?: number; request?: { method?: string; uri?: string; headers?: Record<string, string[]> }; resp_headers?: Record<string, string[]> };
    const logger = String(row.logger ?? "").replace(/^http\.log\.access\./, "");
    if (!logger.startsWith("rlocal_") || typeof row.ts !== "number") return undefined;
    const header = (name: string): string | undefined => Object.entries(row.resp_headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1]?.[0];
    const generation = Number(header("x-rlocal-generation"));
    return {
      logger,
      arrived: Math.round((row.ts - (row.duration ?? 0)) * 1000),
      answered: Math.round(row.ts * 1000),
      method: String(row.request?.method ?? ""),
      path: String(row.request?.uri ?? "").split("?")[0] ?? "",
      status: Number(row.status) || 0,
      ...(Number.isInteger(generation) && header("x-rlocal-generation") !== undefined ? { generation } : {}),
      ...(header("x-rlocal-hold") === "refused" ? { refused: true } : {}),
      ...(logger.startsWith("rlocal_public_") ? { held: publicHeld(Object.entries(row.request?.headers ?? {}).find(([key]) => key.toLowerCase() === "user-agent")?.[1]?.[0]) } : {}),
      ...(header("x-rlocal-pending") !== undefined && Number.isInteger(Number(header("x-rlocal-pending"))) ? { pending: Number(header("x-rlocal-pending")) } : {}),
      ...(header("x-rlocal-daemon") === "gone" ? { daemonGone: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/** In the generation directory: the file that holds the generation a service is at (the daemon writes one per routed service). */
export const serviceGenerationFile = (key: string): string => `s-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/**
 * When the daemon's hold cannot be reached (it is starting, being replaced by newer code, or gone), the router fails
 * OPEN: the request goes to the service unheld, answered with `X-Rlocal-Daemon: gone` and no generation header (it
 * never invents one). Told apart from "the service could not be reached" by a variable set just before the hold is
 * asked and changed just after it answers; an error while it still says `hold` is the hold's.
 */
const HOLD_STAGE = { before: "\t\tvars rlocal_stage hold", after: "\t\tvars rlocal_stage service" };
function failOpen(proxy: string[]): string[] {
  return ["\thandle_errors {", "\t\t@rlocalHoldGone vars rlocal_stage hold", "\t\thandle @rlocalHoldGone {", "\t\t\theader X-Rlocal-Daemon gone", "\t\t\treverse_proxy {", ...proxy.map(text => `\t\t${text}`), "\t\t\t}", "\t\t}", "\t}"];
}

function heldSite(address: string, upstream: string, proxy: string[], hold: number): string[] {
  return [
    `${address} {`,
    ...routerLog(routerLogName("local", upstream)),
    "\troute {",
    "\t\trequest_header -X-Rlocal-Generation",
    HOLD_STAGE.before,
    `\t\tforward_auth host.docker.internal:${hold} {`,
    `\t\t\turi /hold?service=${encodeURIComponent(upstream)}`,
    "\t\t\tcopy_headers X-Rlocal-Generation",
    "\t\t}",
    HOLD_STAGE.after,
    "\t\treverse_proxy {",
    ...proxy.map(text => `\t${text}`),
    "\t\t\theader_down X-Rlocal-Generation {http.request.header.X-Rlocal-Generation}",
    "\t\t}",
    "\t}",
    ...failOpen(proxy),
    "}",
    "",
  ];
}

/**
 * Where the router says which file it is serving: the id of the render it has taken up, on its own port, for any
 * host no route claims. The router is `caddy run --watch`: it takes a new file up by itself, a moment after the file
 * is written, and until it has, it serves the routes and the frame headers of the file before. An apply waits for
 * this id before it says the project is ready, and the feed's probe of a front page is judged only against the file
 * its routes were published with (docs/decisions.md router-file-id).
 */
export const ROUTER_FILE_PATH = "/_rlocal/router-file";
const ROUTER_FILE_UNSET = "000000000000";

/** The id a router's file carries (the hash of the rest of it), or undefined for a file rendered before there was one. Pure. */
export function routerFileId(caddyfile: string): string | undefined {
  return new RegExp(`respond ${ROUTER_FILE_PATH} "([0-9a-f]{12})" 200`).exec(caddyfile)?.[1];
}

export function caddyfile(plan: LocalPlan, token?: string, hold?: number): string {
  const text = caddyfileOf(plan, token, hold);
  // The id is of everything else in the file: the same routes, headers, token and hold port give the same id.
  return text.replace(`"${ROUTER_FILE_UNSET}"`, `"${createHash("sha256").update(text).digest("hex").slice(0, 12)}"`);
}

function caddyfileOf(plan: LocalPlan, token?: string, hold?: number): string {
  const lines = ["{", "\tauto_https off", "\tadmin off", "}", ""];
  for (const route of plan.router.routes) {
    const proxy = ["\t\tdynamic a {", `\t\t\tname ${route.upstream}`, `\t\t\tport ${route.port}`, "\t\t\trefresh 1s", "\t\t}", "\t\tlb_policy round_robin", "\t\tlb_try_duration 5s", "\t\tlb_try_interval 250ms"];
    // A sandbox's published addresses may be framed by the dashboard it belongs to (src/preview-headers.ts); a local route never is.
    const framed = route.external && plan.router.frameOrigins?.length ? plan.router.frameOrigins : undefined;
    // The workspace path: a request to a local route (the machine's own shell; a public address forwards to another
    // site) asks the daemon first, and is held there while a generation that rebuilds this service is pending. In a
    // `route` block, in this order: Caddy's own order would strip the daemon's header after it was set. (Measured:
    // docs/speed/loop.md, section 10, gate 2.)
    // A service with a public address is reached from outside at that address, held there for every client that is not
    // a browser (below); from the machine's own shell it is reached at `http://<service>.localhost:<router port>`,
    // which is held for every client.
    const framedOrPlain = (framedOrigins: string[] | undefined) => (framedOrigins ? caddyFramedProxy(proxy, framedOrigins) : ["\treverse_proxy {", ...proxy, "\t}"]);
    if (hold && route.external) {
      // The public site says which generation is live, and which is on its way, from two small files the daemon keeps
      // beside this one. A person's browser is never held and never depends on the daemon: it sees the running
      // version. Every other client (an agent's curl, a test, a script: anything whose User-Agent is not a browser's)
      // asks the daemon first, as the machine's own shell does, so the first request after an edit is answered by the
      // edit's generation or by words, never by the version before and never by the router's 502 while the replicas
      // are replaced (docs/decisions.md "public-hold"). rlocal's own feed probes this site and is never held.
      const gen = `/etc/caddy/${GENERATION_DIR.replace(/^router\//, "")}`;
      lines.push(
        `http://${route.host}:${route.listen} {`,
        ...routerLog(routerLogName("public", route.upstream)),
        "\t@rlocalPending file {",
        `\t\troot ${gen}`,
        "\t\ttry_files pending",
        "\t}",
        "\t@rlocalHeld {",
        `\t\tnot header_regexp User-Agent ${PUBLIC_UNHELD.browser}`,
        `\t\tnot header User-Agent ${PUBLIC_UNHELD.feed}`,
        "\t}",
        "\troute {",
        "\t\trequest_header -X-Rlocal-Generation",
        "\t\tvars @rlocalHeld rlocal_stage hold",
        `\t\tforward_auth @rlocalHeld host.docker.internal:${hold} {`,
        `\t\t\turi /hold?service=${encodeURIComponent(route.upstream)}&public=1`,
        "\t\t}",
        HOLD_STAGE.after,
        // Read after the hold has passed: a held request is labelled with the generation it waited for. The label is
        // this SERVICE's generation (the daemon moves it when this service's new replicas are ready), not the apply's.
        `\t\theader X-Rlocal-Generation {file.${gen}/${serviceGenerationFile(route.upstream)}}`,
        `\t\theader @rlocalPending X-Rlocal-Pending {file.${gen}/pending}`,
        ...framedOrPlain(framed).map(text => `\t${text}`),
        "\t}",
        ...failOpen(proxy),
        "}",
        "",
      );
      lines.push(...heldSite(`http://${localHoldHost(route.upstream)}:${plan.router.port}`, route.upstream, proxy, hold));
      continue;
    }
    if (hold && !route.external) {
      lines.push(...heldSite(`http://${route.host}:${route.listen}`, route.upstream, proxy, hold));
      continue;
    }
    lines.push(`http://${route.host}:${route.listen} {`, ...(framed ? caddyFramedProxy(proxy, framed) : ["\treverse_proxy {", ...proxy, "\t}"]), "}", "");
  }
  // The canvas site also serves the live state feed (src/state-feed.ts). A
  // page on another origin polls it (Railway's dashboard, beside an agent), so
  // it is readable cross-origin and never cached. The site is as public as the
  // domain it is published on, so what it serves to anyone is status and
  // nothing else: no log line, no build output, no diff, no variable name.
  // The full documents (with those) live outside the site's root and are
  // served only to a request that carries the stack's token.
  lines.push(
    `${plan.router.canvasSites.map(site => `http://${site.host}:${site.listen}`).join(", ")} {`,
    "\troot * /etc/caddy/site",
    "\t@feed path /_rlocal/*",
    '\theader @feed Access-Control-Allow-Origin "*"',
    '\theader @feed Access-Control-Allow-Methods "GET, OPTIONS"',
    '\theader @feed Access-Control-Allow-Headers "Authorization"',
    '\theader @feed Cache-Control "no-store"',
    "\t@feedPreflight {",
    "\t\tmethod OPTIONS",
    "\t\tpath /_rlocal/*",
    "\t}",
    // A reader that sends the token from another origin (the panel, every few seconds) is asked a preflight first:
    // the answer may be kept ten minutes, so that it is one preflight and not one for every read.
    '\theader @feedPreflight Access-Control-Max-Age "600"',
    "\trespond @feedPreflight 204",
    ...(token
      ? [
          "\t@fullAllowed {",
          "\t\tmethod GET",
          `\t\tpath ${FULL_FEED_PREFIX}/*`,
          `\t\theader Authorization "Bearer ${token}"`,
          "\t}",
          "\thandle @fullAllowed {",
          `\t\turi strip_prefix ${FULL_FEED_PREFIX}`,
          `\t\troot * /etc/caddy/${FULL_FEED_DIR.replace(/^router\//, "")}`,
          "\t\tfile_server",
          "\t}",
        ]
      : []),
    "\t@fullRefused {",
    `\t\tpath ${FULL_FEED_PREFIX} ${FULL_FEED_PREFIX}/*`,
    "\t\tnot method OPTIONS",
    "\t}",
    "\trespond @fullRefused 401",
    "\tfile_server",
    "}",
    "",
  );
  lines.push(`:${plan.router.port} {`, ...(hold ? routerLog(ROUTER_MARK.logger) : []), `\trespond ${ROUTER_FILE_PATH} "${ROUTER_FILE_UNSET}" 200`, `\trespond "No local route for {host}. Routes are listed at ${plan.router.canvasUrl}" 404`, "}", "");
  return lines.join("\n");
}

// Compose interpolates `$VAR` in every string; `$$` is a literal dollar.
function escape(value: string): string {
  return value.replaceAll("$", "$$$$");
}

/**
 * What an apply may leave to itself: the compose keys whose rendered definition is the one last applied and whose
 * containers are all there, running and not failing a healthcheck. `structural` is true when a service left the file or a
 * container of none of its services is around: Compose is then handed everything, to remove what no longer belongs.
 * With no changes given (a person's `rlocal up`), nothing is settled. Pure.
 */
export function settledKeys(changes: Array<{ service: string; kind: string }>, containers: Container[], services: Record<string, unknown>, replicasOf: (key: string) => number): { keys: Set<string>; structural: boolean } {
  const keys = new Set<string>();
  if (changes.length === 0) return { keys, structural: true };
  const structural = changes.some(change => change.kind === "remove" || change.kind === "add") || containers.some(row => !(row.service in services));
  for (const change of changes) {
    if (change.kind !== "same") continue;
    const mine = containers.filter(row => row.service === change.service);
    if (mine.length !== replicasOf(change.service)) continue;
    if (mine.every(row => row.state === "running" && (row.health === "" || row.health === "healthy"))) keys.add(change.service);
  }
  return { keys, structural };
}

/**
 * The containers an apply does not start again as they are: a workload container that is there and is not running
 * because it exited non-zero or is dead. Nobody who is applying saw why: it crashed, it was killed, or the machine's
 * disk was saved while it ran and booted somewhere else (it then reads "exited 255"; seen live on a start from an
 * automatic template, where the carried database was never started and the apply failed it as exited). Such a
 * container is removed before the first wave, and the wave creates it from the definition as rendered now: its
 * volumes are not the container's and stay. Not rlocal's router; not a one-shot (a pre-deploy's container is its
 * record); not a container that exited 0 (it finished, or was stopped in order); and only a service none of whose
 * containers is left standing. Pure.
 */
export function untrusted(containers: Container[], oneShot: string[]): Container[] {
  const down = (row: Container) => row.state === "dead" || (row.state === "exited" && row.exitCode !== 0);
  // Only a service with NO container left standing: one replica that crashed beside a running one is Compose's to
  // start, as before (removing it would have Compose number its replacement after the survivors: seen, api-3 for api-1).
  const standing = new Set(containers.filter(row => !down(row)).map(row => row.service));
  return containers.filter(row => row.service !== ROUTER_KEY && !oneShot.includes(row.service) && down(row) && !standing.has(row.service));
}

/**
 * The pre-deploy steps an apply does not run again. What decides is the DATA's identity, never the kind of start or
 * a record found on the disk: a step is held only when the apply is TOLD that the data is the very data, or a copy of
 * the very data, the step already ran on (`sameData`: a fork names its source, whose volumes the platform copied with
 * its disk; an unseal says the data never left), and then only if the image and the command are the same
 * (`predeployHolds`). A start from a template or a resume is told nothing: the disk carries the record of an apply,
 * but the database may be a new fork of the environment's volume, and every step runs. Pure.
 */
export function predeploysHeld(sameData: string | undefined, applied: Record<string, unknown> | undefined, desired: Record<string, unknown>, oneShot: string[]): string[] {
  return sameData ? oneShot.filter(key => predeployHolds(applied, desired, key)) : [];
}

/**
 * Whether a pre-deploy step need not run again on a machine that is a copy of one where it ran: the step that was
 * applied there used the same image and the same command as the one rendered now, and so did its service. Its
 * variables may differ (a fork has its own public addresses); the image and the command are what decide what the
 * step does to the data, and the data is a copy of data it already did it to. No record of an apply, a step that was
 * not there, another image or command: false, and it runs. Pure.
 */
export function predeployHolds(applied: Record<string, unknown> | undefined, desired: Record<string, unknown>, key: string): boolean {
  if (!applied || !key.endsWith("-predeploy")) return false;
  const service = key.slice(0, -"-predeploy".length);
  const same = (name: string) => {
    const was = applied[name] as { image?: string; entrypoint?: string[] } | undefined;
    const now = desired[name] as { image?: string; entrypoint?: string[] } | undefined;
    return Boolean(was?.image && now?.image) && was!.image === now!.image && JSON.stringify(was!.entrypoint ?? null) === JSON.stringify(now!.entrypoint ?? null);
  };
  return same(key) && same(service);
}

// ---- the production set, beside the dev servers (src/beside.ts) ----

/** The Compose project of the production set of the project `slug`: its own, so that no listing by project label of the dev project ever sees it. */
export const besideProject = (slug: string): string => `${slug}-v`;
/** In the state directory: the production set's own Compose file and its router's files. No hold port and no feed token are ever there. */
export const BESIDE_DIR = "beside";
/** On every container of the production set: the dev project it runs beside. */
export const BESIDE_LABEL = "dev.railway.local.beside";

/** A store: a database, or the bucket storage. One set of them, the dev project's; the production set joins them. */
export const isStoreKey = (plan: Pick<LocalPlan, "services">, key: string): boolean => key === STORAGE_KEY || plan.services.some(service => service.key === key && service.kind === "database");

/**
 * The plan of the production set: the same services under the same keys, variables and private names, each on its
 * image as built (`image` says which: the production image of the tree, where it is not the plan's own), started as
 * production starts it. Left out: the stores (shared, see `renderBeside`), every published TCP port (the dev
 * project holds the machine's ports), every dev mount, and a wait on a store. A service that is not a store gets
 * its volumes fresh: a named volume of this project, never the dev service's and never a mounted directory. Pure.
 */
export function besidePlan(plan: LocalPlan, image: (service: LocalService) => string | undefined = () => undefined): LocalPlan {
  const services = plan.services
    .filter(service => service.kind !== "database")
    .map(service => {
      const { dev: _dev, devFound: _found, ...rest } = service;
      return {
        ...rest,
        image: image(service) ?? service.image,
        mode: "production image" as const,
        modeChosen: "the production set: its image as built, beside the dev servers",
        tcp: [],
        restart: "no",
        dependsOn: service.dependsOn.filter(key => !isStoreKey(plan, key)),
        volumes: service.volumes.map(volume => ({ volume: volume.volume, mountPath: volume.mountPath })),
      };
    });
  const { storage: _storage, ...rest } = plan;
  return { ...rest, slug: besideProject(plan.slug), services, volumes: [...new Set(services.flatMap(service => service.volumes.map(volume => volume.volume)))].sort() };
}

export interface BesideRendered extends Rendered {
  /** The dev project's stores this set uses: each one's Compose key there, and the names it must answer to on this set's network. */
  stores: Array<{ key: string; name: string; aliases: string[] }>;
  /** Services that only consume (a worker: no route, no health check, named by no other service's variable, not on a schedule): run for the length of a check only, on the same stores as the dev one. */
  consumers: string[];
  /** The router's listen ports, each published on a free loopback port of the machine. */
  listens: number[];
  /** This set's own network. */
  network: string;
}

/**
 * The production set as a second Compose project `<slug>-v`, from the same `render`: its own default network and
 * its own router (the same Caddyfile, with no hold and no feed token, each listen port on a free loopback port:
 * the dev router keeps the machine's). Not in it: the stores (the dev project's own containers are joined to this
 * network under the names in `stores`), the cron scheduler (a job on a schedule is created from its production
 * image and never run here), any restart policy (nothing of it is ever started but by the daemon). Pure but for
 * `render`'s own reading of the state directory, which here is `<state>/beside` and holds neither file.
 */
export function renderBeside(plan: LocalPlan, stateDir: string, options: ContainerNetwork = containerNetwork(plan), image?: (service: LocalService) => string | undefined): BesideRendered {
  const beside = besidePlan(plan, image);
  const rendered = render(beside, join(stateDir, BESIDE_DIR), options);
  const services = rendered.compose.services;
  delete services[CRON_KEY];
  const listens = [...new Set([plan.router.port, ...[...plan.router.routes, ...plan.router.canvasSites].map(site => site.listen)])].sort((a, b) => a - b);
  const router = services[ROUTER_KEY]!;
  router.ports = listens.map(port => `127.0.0.1:0:${port}`);
  router.labels = { ...router.labels, "dev.railway.local.kind": "beside-router" };
  for (const service of Object.values(services)) {
    service.restart = "no";
    const { [RESTART_LABEL]: _restart, ...labels } = service.labels ?? {};
    service.labels = { ...labels, [BESIDE_LABEL]: plan.slug };
  }
  const stores = [
    ...plan.services.filter(service => service.kind === "database").map(service => ({ key: service.key, name: service.name, aliases: [...new Set([service.privateDomain, service.key])] })),
    ...(plan.storage ? [{ key: STORAGE_KEY, name: plan.buckets.map(bucket => bucket.name).join(", ") || "storage", aliases: ["storage.railway.internal", STORAGE_KEY] }] : []),
  ];
  // Nothing asks a consumer anything: no route, no health path, and no other service's variable names it. (Every
  // service of a plan has a port, declared or the platform's default, so "has no port" cannot be what decides.)
  const routed = new Set(plan.router.routes.map(route => route.upstream));
  const named = new Set(plan.services.flatMap(service => service.refs.map(reference => reference.target)));
  const consumers = beside.services.filter(service => !service.cron && !routed.has(service.key) && !service.healthcheck && !named.has(service.name)).map(service => service.key);
  return { ...rendered, crontab: "", longRunning: rendered.longRunning.filter(key => key !== CRON_KEY), stores, consumers, listens, network: `${beside.slug}_default` };
}
