import { spawn } from "node:child_process";
import { request } from "node:http";
import { connect as tcpConnect } from "node:net";
import { IMAGES, containerName, isolatedDns } from "./compose.ts";
import { ownCheckPasses } from "./docker.ts";
import type { Container } from "./docker.ts";
import { guardState, privateNetwork, resolvePrivate } from "./isolation.ts";
import type { GuardState } from "./isolation.ts";
import type { Loaded } from "./load.ts";
import type { LocalPlan } from "./plan.ts";
import { mark } from "./timing.ts";

// Proof that the graph is wired, independent of any app: for every variable
// that references another resource, open a connection to that resource from
// inside the consuming service's own network namespace. If `api` reads
// `db.DATABASE_URL`, this resolves and connects to the database as `api`
// would.

export interface CheckResult {
  group: "Reference" | "Route" | "Health" | "Isolation";
  ok: boolean;
  subject: string;
  what: string;
  target: string;
  detail: string;
  /**
   * When this row's answer was in, in ms from the check's start. A measure, not a duration of its own: probes run side
   * by side and several share one container, so rows of one batch end together and the largest `ms` is the probes' span.
   */
  ms?: number;
}

/** A check's results for a `/run` answer: every row, each text bounded (400 rows, 400 characters a detail). */
export function checkRows(results: CheckResult[]): CheckResult[] {
  return results.slice(0, 400).map(row => ({ group: row.group, ok: row.ok, subject: row.subject, what: row.what, target: row.target, detail: String(row.detail ?? "").slice(0, 400), ...(typeof row.ms === "number" ? { ms: row.ms } : {}) }));
}

/** Every group a check has, in the order they are shown. */
export const CHECK_GROUPS = ["Reference", "Route", "Health", "Isolation"] as const;

/** `--groups isolation,health` as groups: names in any case; an unknown name is an error, never a silently smaller check. */
export function parseGroups(value: string): Array<CheckResult["group"]> {
  const groups = value.split(",").map(name => name.trim()).filter(Boolean).map(name => CHECK_GROUPS.find(group => group.toLowerCase() === name.toLowerCase()) ?? name);
  const unknown = groups.filter(group => !(CHECK_GROUPS as readonly string[]).includes(group));
  if (unknown.length || !groups.length) throw new Error(`--groups takes any of ${CHECK_GROUPS.join(", ")}${unknown.length ? `; got ${unknown.join(", ")}` : ""}`);
  return [...new Set(groups)] as Array<CheckResult["group"]>;
}

/**
 * Where a check looks when it is not the project's own containers: the production set that runs beside the dev
 * servers (src/beside.ts). The plan is the same plan (the same variables, references and routes); what differs is
 * which containers answer for it.
 */
export interface CheckOn {
  /** The containers probed: the production set's, and the dev project's stores it shares. */
  rows: Container[];
  /** The network a probe joins when a service has no running container (a job on a schedule). */
  network: string;
  /** The loopback port the production router's listen port is published on. */
  port: (listen: number) => number | undefined;
}

/** `options.groups`: run only these groups' probes (every probe of each). Without it, everything. `options.on`: the containers to probe, in place of the project's own. */
export async function check(loaded: Loaded, options: { groups?: Array<CheckResult["group"]>; on?: CheckOn } = {}): Promise<CheckResult[]> {
  const { plan, compose } = loaded;
  const wanted = (group: CheckResult["group"]) => !options.groups || options.groups.includes(group);
  const rows = options.on?.rows ?? compose.ps();
  const projectNetwork = options.on?.network ?? `${plan.slug}_default`;
  const byName = new Map(plan.services.map(service => [service.name, service]));
  const routeOf = new Map(plan.router.routes.map(route => [route.upstream, route]));
  mark("check:start");
  const jobs: Array<Promise<CheckResult | CheckResult[]>> = [];
  // Every plain "does it connect" of one consumer goes into one probe container, side by side: asked for here, run below.
  const batches = new Map<string, Batch>();
  const connect = (network: string, host: string, port: number): Promise<{ ok: boolean; detail: string }> => {
    const batch = batches.get(network) ?? { targets: [], result: undefined };
    batches.set(network, batch);
    const index = batch.targets.push({ host, port }) - 1;
    return new Promise(resolve => queueMicrotask(() => void (batch.result ??= connectAll(network, batch.targets)).then(results => resolve(results[index] ?? { ok: false, detail: "could not connect" }))));
  };

  for (const service of wanted("Reference") ? plan.services : []) {
    const container = rows.find(row => row.service === service.key && row.state === "running");
    // A cron service has no running container between runs; probe from the
    // project network, which is the network its container joins.
    const network = container ? `container:${container.name}` : projectNetwork;

    // Several variables can point at one endpoint (a bucket's four
    // credentials); that is one connection to prove.
    const endpoints = new Map<string, { host: string; port: number; variables: string[]; login?: Login; behind?: { host: string; port: number } }>();
    for (const reference of service.refs) {
      const target = byName.get(reference.target);
      let host: string | undefined;
      let port: number | undefined;
      let login: Login | undefined;
      if (target) {
        const viaPublic = reference.output === "RAILWAY_PUBLIC_DOMAIN";
        // A local route is the router; a real domain is HTTPS at whatever
        // serves it, reached the way the service itself would reach it.
        const route = routeOf.get(target.key);
        host = viaPublic ? route?.host : target.privateDomain;
        port = viaPublic ? (route?.external ? 443 : plan.router.port) : target.port;
        login = loginFor(target.engine, target.image, service.env[reference.variable]?.value ?? "");
      } else if (plan.buckets.some(bucket => bucket.name === reference.target)) {
        host = "storage.railway.internal";
        port = plan.storage?.port;
      }
      if (!host || !port) continue;
      const entry = endpoints.get(`${host}:${port}`) ?? { host, port, variables: [] };
      // A real domain is served by an edge in front of the router. Where that
      // edge cannot be reached from inside this network (a dev cluster whose
      // domains resolve to the developer's own loopback), the router it
      // forwards to still can be, and that is the part this stack owns.
      const edge = target && reference.output === "RAILWAY_PUBLIC_DOMAIN" ? routeOf.get(target.key) : undefined;
      if (edge?.external) entry.behind = { host: "railway-router", port: edge.listen };
      entry.variables.push(reference.variable);
      entry.login ??= login;
      endpoints.set(`${host}:${port}`, entry);
    }

    for (const [endpoint, entry] of endpoints) {
      const what = entry.variables.length > 2 ? `${entry.variables[0]} +${entry.variables.length - 1} more` : entry.variables.join(", ");
      const direct = entry.login ? authenticate(network, entry.login) : connect(network, entry.host, entry.port);
      const behind = entry.behind;
      // Asked at the same time as the edge itself, in the same probe: used only if the edge does not answer.
      const viaRouter = behind ? connect(network, behind.host, behind.port) : undefined;
      const run = behind
        ? direct.then(async result => {
            if (result.ok) return result;
            const router = await viaRouter!;
            return router.ok
              ? { ok: true, detail: `the edge is not reachable from inside this network; the router behind it (port ${behind.port}) connected` }
              : result;
          })
        : direct;
      jobs.push(run.then(result => (mark("check:reference", { subject: service.name, ok: result.ok }), { group: "Reference" as const, ok: result.ok, subject: service.name, what, target: endpoint, detail: result.detail })));
    }
  }

  for (const route of wanted("Route") ? plan.router.routes : []) {
    const service = plan.services.find(candidate => candidate.key === route.upstream);
    const path = service?.healthcheck?.path ?? "/";
    jobs.push(
      get(options.on?.port(route.listen) ?? route.listen, route.host, path, route.listen).then(result => ({
        group: "Route" as const,
        // Any answer from the service proves the route; 5xx means the router
        // could not reach it.
        ok: result.status > 0 && result.status < 500,
        subject: service?.name ?? plan.buckets.map(bucket => bucket.name).join(", "),
        what: `GET ${path}`,
        target: `${route.external ? "https" : "http"}://${route.domain}`,
        // An unsigned request to the S3 endpoint is refused by S3 itself.
        detail: result.status ? `HTTP ${result.status}${!service && result.status === 403 ? " (S3 asks for a signature)" : ""} in ${result.ms}ms` : result.error,
      })),
    );
  }

  for (const service of wanted("Health") ? plan.services : []) {
    if (!service.healthcheck || service.cron) continue;
    const mine = rows.filter(row => row.service === service.key);
    // Docker's word is as old as its last check (ten seconds at most, and after a thaw it is "unhealthy" until the
    // next one): a running container it does not call healthy has its own check run now, and a pass counts.
    const asked = mine.filter(row => row.state === "running" && row.health !== "healthy");
    jobs.push(
      Promise.all(asked.map(row => ownCheckPasses(row.name).catch(() => false))).then(passes => {
        const healthy = mine.filter(row => row.health === "healthy").length + passes.filter(Boolean).length;
        return {
          group: "Health" as const,
          ok: healthy === service.replicas,
          subject: service.name,
          what: service.healthcheck!.path ? `GET ${service.healthcheck!.path}` : "ready probe",
          target: (options.on ? (mine[0]?.name ?? containerName(plan, service.key)) : containerName(plan, service.key)) + (service.replicas > 1 ? ` ×${service.replicas}` : ""),
          detail: `${healthy}/${service.replicas} healthy${passes.some(Boolean) ? " (asked now: Docker's last check is older)" : ""}`,
        };
      }),
    );
  }

  // In a sandbox: proof, from here, that the environment this sandbox was made in cannot be reached.
  if (wanted("Isolation") && privateNetwork()) {
    const inside = plan.services.map(service => rows.find(row => row.service === service.key && row.state === "running")).find(Boolean);
    jobs.push(isolation(plan, inside ? `container:${inside.name}` : projectNetwork));
  }

  // Each row is stamped as its answer comes in, so a check's reply says where its time went (docs/speed/loop.md, bring-up item 3).
  const began = performance.now();
  const stamped = jobs.map(job => job.then(answer => {
    const ms = Math.round(performance.now() - began);
    return (Array.isArray(answer) ? answer : [answer]).map(row => ({ ...row, ms: row.ms ?? ms }));
  }));
  const results = (await Promise.all(stamped)).flat() as CheckResult[];
  mark("check:end", { checks: results.length });
  return results;
}

interface Batch {
  targets: Array<{ host: string; port: number }>;
  result: Promise<Array<{ ok: boolean; detail: string }>> | undefined;
}

/** The image the probes run in: rlocal's own router's, which a project that is up always has on the machine, so a check pulls nothing. It has busybox's nc and ping. */
export const PROBE_IMAGE = IMAGES.router;

/** The script one probe container runs: every target tried at the same time, one marked line each. Pure. */
export function connectScript(targets: Array<{ host: string; port: number }>): string {
  return `${targets.map((target, index) => (/^[A-Za-z0-9_.:-]+$/.test(target.host) && Number.isInteger(target.port) ? `(nc -z -w 3 ${target.host} ${target.port} >/dev/null 2>&1 && echo "__ok|${index}" || echo "__no|${index}") &` : `echo "__no|${index}";`)).join(" ")} wait`;
}

/** What a probe container printed, as one verdict per target, in order. Pure. */
export function connectVerdicts(count: number, stdout: string, failure = ""): Array<{ ok: boolean; detail: string }> {
  const ok = new Set([...stdout.matchAll(/^__ok\|(\d+)$/gm)].map(match => Number(match[1])));
  const answered = new Set([...stdout.matchAll(/^__(?:ok|no)\|(\d+)$/gm)].map(match => Number(match[1])));
  return Array.from({ length: count }, (_, index) => (ok.has(index) ? { ok: true, detail: "resolved and connected" } : { ok: false, detail: answered.has(index) ? "could not connect" : failure || "could not connect" }));
}

/** Opens a connection to each target from inside `network`, all at once, in one probe container. */
function connectAll(network: string, targets: Array<{ host: string; port: number }>): Promise<Array<{ ok: boolean; detail: string }>> {
  return new Promise(resolve => {
    const child = spawn("docker", ["run", "--rm", "--network", network, "--entrypoint", "sh", PROBE_IMAGE, "-c", connectScript(targets)], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", error => resolve(connectVerdicts(targets.length, "", error.message)));
    child.on("close", () => resolve(connectVerdicts(targets.length, stdout, lastWord(stderr))));
  });
}

/** One private address of the environment that a connection is tried to. */
export interface Probe {
  name: string;
  address: string;
  port: number;
}

/** What was seen from the machine and from inside the slice's network. */
export interface IsolationFacts {
  guard: GuardState;
  /** Environment addresses tried (never an attached service's). */
  probes: Probe[];
  /** `address:port` that ACCEPTED a connection, from the machine and from a container. */
  openFromMachine: string[];
  openFromContainer: string[];
  /** Private names of services left out of the slice, and those of them that resolved inside a container. */
  names: string[];
  resolved: string[];
  /** The container probe ran to its end. */
  asked: boolean;
}

/** The Isolation rows for what was seen. Pure, unit-tested: the words here are what an agent repeats to a person. */
export function isolationResults(plan: Pick<LocalPlan, "offRefs" | "attached">, facts: IsolationFacts): CheckResult[] {
  const results: CheckResult[] = [];
  const attached = plan.attached.map(entry => entry.name);
  results.push({
    group: "Isolation",
    ok: facts.guard.state === "on",
    subject: "production",
    what: "network guard",
    target: "this sandbox",
    detail: facts.guard.state === "on" ? facts.guard.detail : `NOT ISOLATED: ${facts.guard.detail}. A write from here can reach the environment's real services`,
  });
  for (const name of attached) {
    results.push({ group: "Isolation", ok: true, subject: "production", what: "ATTACHED", target: name, detail: `this sandbox reaches the environment's REAL ${name} (--attach-private-network): writes to it are not contained` });
  }
  const open = [...new Set([...facts.openFromMachine.map(target => `${target} from the machine`), ...facts.openFromContainer.map(target => `${target} from a container`)])];
  const tried = facts.probes.map(probe => `${probe.name} ${probe.address}:${probe.port}`);
  results.push({
    group: "Isolation",
    ok: open.length === 0 && facts.asked,
    subject: "production",
    what: facts.probes.length ? `${facts.probes.length} private ${facts.probes.length === 1 ? "address" : "addresses"}` : "private addresses",
    target: "refuse a connection from here",
    detail: open.length
      ? `REACHABLE: ${open.join(", ")}. The environment's real service accepted a connection from this sandbox`
      : !facts.asked
        ? "could not be tried from inside the slice's network"
        : facts.probes.length
          ? `refused from the machine and from the slice's network: ${tried.join(", ")}`
          : "the environment publishes no private address for these services; nothing to reach",
  });
  if (facts.names.length) {
    results.push({
      group: "Isolation",
      ok: facts.resolved.length === 0 && facts.asked,
      subject: "production",
      what: "private names of services off in this slice",
      target: "do not resolve here",
      detail: facts.resolved.length ? `RESOLVES: ${facts.resolved.join(", ")} resolved inside the slice's network, to something that is not this slice` : facts.asked ? `no such host: ${facts.names.join(", ")}` : "could not be tried from inside the slice's network",
    });
  }
  for (const reference of plan.offRefs) {
    if (reference.attached) continue;
    results.push({
      group: "Isolation",
      ok: !facts.resolved.includes(reference.host),
      subject: reference.service,
      what: reference.variables.length > 2 ? `${reference.variables[0]} +${reference.variables.length - 1} more` : reference.variables.join(", "),
      target: `${reference.host}${reference.port ? `:${reference.port}` : ""}`,
      detail: facts.resolved.includes(reference.host) ? `${reference.target} is off in this slice, yet its name resolves here` : `${reference.service} references ${reference.target}, which is off in this slice: add it or it will not resolve (it never reaches the environment's ${reference.target})`,
    });
  }
  return results;
}

async function isolation(plan: LocalPlan, network: string): Promise<CheckResult[]> {
  const attached = new Set(plan.attached.map(entry => entry.name));
  // The environment's own addresses, as its resolver gives them to this machine: for the services running here
  // (production's api is not this api) and for the ones left out.
  const wanted = new Map<string, { name: string; port: number }>();
  for (const service of plan.services) if (service.port) wanted.set(service.privateDomain, { name: service.name, port: service.port });
  for (const reference of plan.offRefs) if (reference.port && !attached.has(reference.target)) wanted.set(reference.host, { name: reference.target, port: reference.port });
  const probes: Probe[] = [...wanted].flatMap(([host, { name, port }]) => resolvePrivate(host).map(address => ({ name, address, port })));
  mark("check:isolation-resolved", { names: wanted.size });
  const names = [...new Set(plan.offRefs.filter(reference => !reference.attached).map(reference => reference.host))];

  const fromMachine = await Promise.all(probes.map(probe => accepts(probe.address, probe.port).then(open => (open ? `${probe.address}:${probe.port}` : ""))));
  const script = isolationScript(probes, names);
  // A probe that joins a service's container resolves as that service does; one that joins the project's network is given the same resolvers.
  const dns = network.startsWith("container:") ? [] : (isolatedDns() ?? []).flatMap(address => ["--dns", address]);
  mark("check:isolation-machine", { probes: probes.length });
  const ran = await output(["run", "--rm", "--network", network, ...dns, "--entrypoint", "sh", PROBE_IMAGE, "-c", script]);
  mark("check:isolation-container", { names: names.length });
  return isolationResults(plan, {
    guard: guardState(),
    probes,
    openFromMachine: fromMachine.filter(Boolean),
    openFromContainer: [...ran.matchAll(/^__open\|(.+)$/gm)].map(match => match[1]!.trim()),
    names,
    resolved: [...ran.matchAll(/^__resolves\|(.+)$/gm)].map(match => match[1]!.trim()),
    asked: ran.includes("__isolation_done"),
  });
}

/**
 * What the isolation probe runs inside the slice's network: a connection tried to every environment address and a
 * lookup of every private name left out of the slice, all at the same time (each is a wait when the answer is silence,
 * and one after the other that was the whole check's time), then the line that says every one was tried.
 * Pure.
 */
/** How long one connection attempt to an environment address may go unanswered; each address is tried twice. */
export const ISOLATION_WAIT_SEC = 1;

export function isolationScript(probes: Probe[], names: string[]): string {
  return [
    // Two tries of ISOLATION_WAIT_SEC each: a refusal answers at once; silence is waited out twice, so one lost packet on a
    // busy machine is not read as "blocked"; and anything that connects, on either try, is reported open.
    ...probes.map(probe => `({ nc -z -w ${ISOLATION_WAIT_SEC} ${probe.address} ${probe.port} 2>/dev/null || nc -z -w ${ISOLATION_WAIT_SEC} ${probe.address} ${probe.port} 2>/dev/null; } && echo "__open|${probe.address}:${probe.port}") &`),
    ...names.map(name => `(ping -c 1 -W 1 ${name} 2>&1 | grep -q "bad address" || echo "__resolves|${name}") &`),
    "wait; echo __isolation_done",
  ].join(" ");
}

/** True when a connection to `host:port` is accepted, on either of two tries of ISOLATION_WAIT_SEC each. */
export async function accepts(host: string, port: number): Promise<boolean> {
  const once = (): Promise<boolean> =>
    new Promise(resolve => {
      const socket = tcpConnect({ host, port });
      const done = (open: boolean) => {
        socket.destroy();
        resolve(open);
      };
      socket.setTimeout(ISOLATION_WAIT_SEC * 1000, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
  return (await once()) || (await once());
}

function output(args: string[]): Promise<string> {
  return new Promise(resolve => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(stdout));
  });
}

interface Login {
  image: string;
  command: string;
  url: string;
  success: string;
}

// When a variable holds a database URL, a TCP connect proves less than the
// app needs. Log in with the consumer's own URL, using the client that ships
// in the database's image.
function loginFor(engine: string | undefined, image: string, url: string): Login | undefined {
  if (engine === "postgres" && /^postgres(ql)?:\/\//.test(url)) {
    return { image, command: 'psql "$TARGET_URL" -Atqc "select 1"', url, success: "logged in, select 1 returned" };
  }
  if (engine === "redis" && /^rediss?:\/\//.test(url)) {
    return { image, command: 'redis-cli -u "$TARGET_URL" --no-auth-warning ping | grep -q PONG', url, success: "logged in, PING answered" };
  }
  return undefined;
}

function authenticate(network: string, login: Login): Promise<{ ok: boolean; detail: string }> {
  return docker(["run", "--rm", "--network", network, "-e", "TARGET_URL", "--entrypoint", "sh", login.image, "-c", login.command], { TARGET_URL: login.url }).then(
    result => ({ ok: result.ok, detail: result.ok ? login.success : result.error }),
  );
}

function docker(args: string[], env: Record<string, string>): Promise<{ ok: boolean; error: string }> {
  return new Promise(resolve => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    let stderr = "";
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", error => resolve({ ok: false, error: error.message }));
    child.on("close", code => resolve({ ok: code === 0, error: lastWord(stderr) }));
  });
}

/** What Docker said went wrong: its last line that is not the pointer to `--help` it ends every usage error with. */
export function lastWord(stderr: string): string {
  const lines = stderr.trim().split("\n").map(line => line.trim()).filter(line => line && !/^(Run|See) 'docker [a-z ]*--help'/.test(line));
  return (lines.pop() ?? "").replace(/^docker: /, "");
}

// `*.localhost` names are for browsers; from Node the request goes to the
// router on loopback with the Host header the route matches on.
// `listen` is the port the route's site listens on, when the router's port is published on another one (`port`).
function get(port: number, host: string, path: string, listen = port): Promise<{ status: number; ms: number; error: string }> {
  return new Promise(resolve => {
    const started = performance.now();
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: listen === 80 ? host : `${host}:${listen}` }, timeout: 8000 }, response => {
      response.resume();
      response.on("end", () => resolve({ status: response.statusCode ?? 0, ms: Math.round(performance.now() - started), error: "" }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", error => resolve({ status: 0, ms: 0, error: error.message }));
    req.end();
  });
}
