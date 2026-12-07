import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyMode, besideCheckOn, besideDown, besideSaid, besideUp, endConsumers, joinStores } from "../src/beside.ts";
import type { BesideDeps } from "../src/beside.ts";
import { besidePlan, besideProject, render, renderBeside } from "../src/compose.ts";
import type { Container } from "../src/docker.ts";
import { evaluate } from "../src/evaluate.ts";
import { CRON_KEY, ROUTER_KEY, STORAGE_KEY, deadReferences, offReferenceMessage, planLocal } from "../src/plan.ts";
import type { LocalPlan } from "../src/plan.ts";

// Offline: no Docker, no network. Verification beside the dev servers (decision checks-run-beside-the-dev-servers):
// what a fork starts as, what the production set is rendered as, and how it is started, stopped and described.

test("beside: a fork starts on its dev servers; only a said mode, no workspace path, or a start after a seal that was all production is production", () => {
  const dev = { api: { labels: { "dev.railway.local.service": "api", "dev.railway.local.mode": "dev" } } };
  const production = { api: { labels: { "dev.railway.local.service": "api" } } };
  // A copy of another machine (RLOCAL_COPY_OF is not read at all): dev, whatever its source's file ran.
  assert.equal(applyMode({}, true, production), "dev");
  assert.equal(applyMode({}, true, dev), "dev");
  assert.equal(applyMode({}, true, undefined), "dev");
  assert.equal(applyMode({ RLOCAL_MODE: "production" }, true, dev), "production");
  assert.equal(applyMode({ RLOCAL_MODE: "dev" }, false, production), "dev");
  assert.equal(applyMode({}, false, dev), "production");
  assert.equal(applyMode({ RLOCAL_SAME_DATA: "sealed and unsealed" }, true, production), "production");
  assert.equal(applyMode({ RLOCAL_SAME_DATA: "sealed and unsealed" }, true, dev), "dev");
  assert.equal(applyMode({ RLOCAL_SAME_DATA: "sealed and unsealed" }, true, undefined), "dev");
});

// ---- the render ----

function demoPlan(slice?: { only?: string[]; without?: string[] }): LocalPlan {
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  return planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: key => `secret-for-${key}`, overrides: {}, resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2, ...(slice ? { slice } : {}) });
}

test("beside: the production set is a second project <slug>-v with the same keys, variables and private names, and no store, host port, mount, scheduler or restart policy", () => {
  const plan = demoPlan();
  // As the daemon has it: every built service on its dev server, the workspace path's restart labels on.
  for (const service of plan.services) if (service.build && !service.cron) service.dev = { command: "node --watch server.js", reload: "watches", mount: "/app", keep: ["node_modules"] };
  const dev = render(plan, "/state");
  const set = renderBeside(plan, "/state", {}, service => (service.build ? `${service.image}-production` : undefined));
  const services = set.compose.services;
  assert.equal(set.compose.name, `${plan.slug}-v`);
  assert.equal(besideProject(plan.slug), `${plan.slug}-v`);
  assert.equal(set.network, `${plan.slug}-v_default`);

  // The same service keys, less the stores and the scheduler.
  const stores = plan.services.filter(service => service.kind === "database").map(service => service.key);
  assert.ok(stores.length >= 2 && plan.storage, "the demo has two databases and a bucket");
  assert.deepEqual(Object.keys(services).sort(), Object.keys(dev.compose.services).filter(key => !stores.includes(key) && key !== STORAGE_KEY && key !== CRON_KEY).sort());
  assert.ok(CRON_KEY in dev.compose.services && !(CRON_KEY in services), "the cron scheduler is left out");
  assert.equal(set.crontab, "");
  assert.equal(set.longRunning.includes(CRON_KEY), false);
  // A job on a schedule is in it, under the profile nothing starts.
  assert.deepEqual(set.cron, dev.cron);
  for (const key of set.cron) assert.deepEqual(services[key]!.profiles, ["cron"]);

  for (const service of plan.services.filter(each => each.kind !== "database")) {
    const mine = services[service.key]!;
    const theirs = dev.compose.services[service.key]!;
    // The same variables and the same private name.
    assert.deepEqual(mine.environment, theirs.environment, `${service.key}: the same variables`);
    assert.deepEqual(mine.networks, { default: { aliases: [service.privateDomain] } });
    // Its image as built, started as production starts it: no dev command, no mount, no mode label.
    assert.equal(mine.image, service.build ? `${service.image}-production` : service.image);
    assert.equal(mine.labels!["dev.railway.local.mode"], undefined);
    assert.equal((mine.volumes ?? []).some(volume => volume.includes(":ro") || volume.startsWith("/")), false, `${service.key}: nothing of the tree is mounted`);
    if (service.dev) assert.notDeepEqual(mine.entrypoint, theirs.entrypoint);
    // No port of the machine's, and nothing Docker restarts by itself.
    assert.equal(mine.ports, undefined);
    assert.equal(mine.restart, "no");
    // No wait on a store: the stores are not in this file.
    for (const dependency of Object.keys(mine.depends_on ?? {})) assert.ok(dependency in services, `${service.key} waits on ${dependency}, which is in the set`);
    assert.equal(mine.labels!["dev.railway.local.beside"], plan.slug);
  }
  // The pre-deploy step is kept, on the production image, and its service still waits for it.
  const stepped = plan.services.find(service => service.preDeploy.length && !service.cron)!;
  assert.equal(services[`${stepped.key}-predeploy`]!.image, `${stepped.image}-production`);
  assert.deepEqual(services[stepped.key]!.depends_on, { [`${stepped.key}-predeploy`]: { condition: "service_completed_successfully" } });
  assert.deepEqual(set.oneShot, [`${stepped.key}-predeploy`]);

  // The stores are named for the joining: each under its private name and its key.
  assert.deepEqual(set.stores.map(store => store.key).sort(), [...stores, STORAGE_KEY].sort());
  for (const store of set.stores.filter(each => each.key !== STORAGE_KEY)) assert.deepEqual(store.aliases, [plan.services.find(service => service.key === store.key)!.privateDomain, store.key]);
  assert.deepEqual(set.stores.find(store => store.key === STORAGE_KEY)!.aliases, ["storage.railway.internal", STORAGE_KEY]);

  // A service that is not a store gets a fresh volume: a named one of this project, never a directory.
  const withVolume = plan.services.find(service => service.kind !== "database" && service.volumes.length)!;
  withVolume.volumes[0]!.hostPath = "/mnt/dev-data";
  const again = renderBeside(plan, "/state", {});
  assert.deepEqual(again.compose.services[withVolume.key]!.volumes, [`${withVolume.volumes[0]!.volume}:${withVolume.volumes[0]!.mountPath}`]);
  assert.deepEqual(Object.keys(again.compose.volumes), [withVolume.volumes[0]!.volume], "only its own volumes: no store's, no bucket's");

  // Its own router: the same sites with no hold, each listen port on a free loopback port, its files its own.
  const router = services[ROUTER_KEY]!;
  assert.deepEqual(router.ports, set.listens.map(port => `127.0.0.1:0:${port}`));
  assert.deepEqual(set.listens, [80]);
  assert.deepEqual(router.volumes, ["/state/beside/router:/etc/caddy:ro"]);
  assert.equal(router.labels!["dev.railway.local.kind"], "beside-router", "a capture removes it with the workload: it is not rlocal's own router");
  assert.equal(router.extra_hosts, undefined);
  assert.equal(set.caddyfile.includes("forward_auth"), false);
  for (const route of plan.router.routes) assert.ok(set.caddyfile.includes(`http://${route.host}:${route.listen} {`), `${route.host} is a site of the set's router`);
  assert.deepEqual(router.networks, dev.compose.services[ROUTER_KEY]!.networks, "the same local names answer inside the set");

  // The worker only consumes: no route, no health path, named by no variable.
  assert.deepEqual(set.consumers, ["worker"]);
});

test("beside: on the workspace path (a hold port in the state directory) the set still has no hold and no restart label", () => {
  const state = mkdtempSync(join(tmpdir(), "rlocal-beside-"));
  try {
    writeFileSync(join(state, "hold-port"), "45678");
    const plan = demoPlan();
    assert.ok(render(plan, state).caddyfile.includes("forward_auth"), "the dev router holds");
    const set = renderBeside(plan, state, {});
    assert.equal(set.caddyfile.includes("forward_auth"), false);
    for (const [key, service] of Object.entries(set.compose.services)) {
      assert.equal(service.restart, "no", key);
      assert.equal(service.labels?.["dev.railway.local.restart"], undefined, key);
    }
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("beside: the plan of the set leaves the plan it was made from as it was", () => {
  const plan = demoPlan();
  plan.services.find(service => service.build)!.dev = { reload: "none", mount: "/app", keep: [] };
  const before = JSON.stringify(plan);
  const set = besidePlan(plan);
  assert.equal(JSON.stringify(plan), before);
  assert.equal(set.storage, undefined);
  assert.equal(set.services.some(service => service.kind === "database" || service.dev || service.tcp.length), false);
});

// ---- start, stop, describe: against a Docker that is a list of what was asked ----

interface Fake {
  deps: BesideDeps;
  asked: string[];
  files: Record<string, string>;
  /** Containers by project. */
  containers: Record<string, Container[]>;
  attached: string[];
  network: boolean;
  clock: { now: number };
}

function fake(plan: LocalPlan, options: { failOn?: RegExp; exits?: string; noStore?: string; unhealthy?: string; abortAt?: { on: RegExp; abort: AbortController } } = {}): Fake {
  const project = besideProject(plan.slug);
  const state: Fake = { deps: undefined as never, asked: [], files: {}, containers: { [plan.slug]: [], [project]: [] }, attached: [], network: false, clock: { now: 1_000_000 } };
  const row = (id: string, service: string, name: string, more: Partial<Container> = {}): Container => ({ id, service, name, state: "running", health: "", exitCode: 0, root: plan.root, ...more });
  state.containers[plan.slug] = [...plan.services.filter(service => service.kind === "database" && service.key !== options.noStore).map(service => row(`dev-${service.key}`, service.key, `${plan.slug}-${service.key}-1`, { health: "healthy" })), row("dev-storage", STORAGE_KEY, `${plan.slug}-${STORAGE_KEY}-1`), row("dev-api", "api", `${plan.slug}-api-1`)];
  const answer = (status: number, stdout = "", stderr = "") => ({ status, stdout, stderr });
  const said = (text: string) => {
    state.asked.push(text);
    if (options.abortAt?.on.test(text)) options.abortAt.abort.abort();
    return options.failOn?.test(text) ?? false;
  };
  state.deps = {
    run: async args => {
      const text = `docker ${args.join(" ")}`;
      if (said(text)) return answer(1, "", "it failed");
      if (args[0] === "ps") return answer(0, state.containers[project]!.map(each => each.id).join("\n"));
      if (args[0] === "rm") {
        state.containers[project] = state.containers[project]!.filter(each => !args.includes(each.id));
        return answer(0);
      }
      if (args[0] === "network" && args[1] === "inspect") return state.network ? answer(0, `${state.attached.join(" ")} `) : answer(1, "", "no such network");
      if (args[0] === "network" && args[1] === "connect") return state.attached.includes(args.at(-1)!) ? answer(1, "", "endpoint with name x already exists in network") : (state.attached.push(args.at(-1)!), answer(0));
      if (args[0] === "network" && args[1] === "disconnect") return (state.attached = state.attached.filter(each => each !== args.at(-1)), answer(0));
      if (args[0] === "network" && args[1] === "rm") return state.attached.length ? answer(1, "", "Resource is still in use") : ((state.network = false), answer(0));
      if (args[0] === "volume" && args[1] === "ls") return answer(0, `${project}_worker-journal\n`);
      if (args[0] === "port") return answer(0, "80/tcp -> 127.0.0.1:32801\n");
      return answer(0);
    },
    compose: async args => {
      const text = `compose ${args.join(" ")}`;
      if (said(text)) return { status: 1, output: "line one\nit failed" };
      const rendered = JSON.parse(state.files["compose.json"]!) as { services: Record<string, { deploy?: { replicas: number }; healthcheck?: unknown; profiles?: string[] }> };
      if (args[0] === "create") state.network = true;
      if (args[0] === "create") state.containers[project] = Object.entries(rendered.services).flatMap(([key, service]) => Array.from({ length: service.deploy?.replicas ?? 1 }, (_, index) => row(`v-${key}-${index + 1}`, key, `${project}-${key}-${index + 1}`, { state: "created" })));
      if (args[0] === "up" && args.includes("--exit-code-from")) for (const each of state.containers[project]!) if (each.service === args.at(-1)) each.state = "exited";
      if (args[0] === "up" && args.includes("-d")) for (const each of state.containers[project]!) if (args.includes(each.service)) Object.assign(each, each.service === options.exits ? { state: "exited", exitCode: 3 } : { state: "running", health: rendered.services[each.service]?.healthcheck ? "starting" : "" });
      return { status: 0, output: "" };
    },
    rows: async which => state.containers[which] ?? [],
    write: (path, text) => void (state.files[path] = text),
    read: path => state.files[path],
    ownCheck: async name => (state.asked.push(`own check ${name}`), !(options.unhealthy && name.includes(`-${options.unhealthy}-`))),
    lastLines: async name => [`last line of ${name}`],
    now: () => state.clock.now,
    sleep: async ms => void (state.clock.now += ms),
  };
  return state;
}

test("beside: up writes the set's own files, creates, joins each store under its private names, runs the pre-deploy step, starts and waits healthy; nothing of the dev project is stopped", async () => {
  const plan = demoPlan();
  const rendered = renderBeside(plan, "/state", {});
  const docker = fake(plan);
  const up = await besideUp(plan, rendered, docker.deps);
  assert.equal(up.ok, true, JSON.stringify(up.lines));
  assert.equal(JSON.parse(docker.files["compose.json"]!).name, `${plan.slug}-v`);
  assert.ok(docker.files["router/Caddyfile"]!.includes("web.launchpad.localhost"));
  // In order: create, then the stores, then the pre-deploy step, then the services.
  const order = ["compose create", "docker network connect", "compose up --no-deps --exit-code-from api-predeploy api-predeploy", "compose up -d --no-deps"].map(step => docker.asked.findIndex(asked => asked.startsWith(step)));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order.every(index => index >= 0), docker.asked.join("\n"));
  assert.ok(docker.asked.includes(`docker network connect --alias db.railway.internal --alias db ${plan.slug}-v_default dev-db`));
  assert.ok(docker.asked.includes(`docker network connect --alias storage.railway.internal --alias ${STORAGE_KEY} ${plan.slug}-v_default dev-storage`));
  // The services are started with their replicas stated, the scheduled job is not among them.
  const started = docker.asked.find(asked => asked.startsWith("compose up -d"))!;
  assert.ok(started.includes("--scale api=2") && started.endsWith("web api worker hello railway-router"), started);
  assert.equal(/heartbeat/.test(started), false);
  // What it says of itself.
  assert.deepEqual(Object.keys(up.stores).sort(), ["cache", "db", "uploads"]);
  assert.deepEqual(up.stores.db, { id: "dev-db", container: `${plan.slug}-db-1` });
  assert.deepEqual(up.ports, { 80: 32801 });
  assert.deepEqual(up.cron, ["heartbeat"]);
  assert.deepEqual(Object.keys(up.consumers), ["worker"]);
  assert.match(up.preDeploy.api!, /^ran at \d{4}-/);
  assert.deepEqual(up.freshVolumes, { worker: [`${plan.slug}-v_worker-journal`] });
  assert.equal(up.containers.length, docker.containers[`${plan.slug}-v`]!.length);
  // Nothing was asked of a dev container but its joining.
  for (const asked of docker.asked) if (/dev-/.test(asked)) assert.match(asked, /^docker network connect /);
  assert.equal(docker.containers[plan.slug]!.every(row => row.state === "running"), true);

  // Asked again with the same image and command: the pre-deploy step is held, and says since when.
  const again = await besideUp(plan, rendered, docker.deps);
  assert.equal(again.ok, true);
  assert.match(again.preDeploy.api!, /^held: the same command from the same image last ran on this data at \d{4}-/);
  assert.equal(docker.asked.filter(asked => asked.includes("--exit-code-from")).length, 1);
  // Another image: it runs.
  const other = await besideUp(plan, renderBeside(plan, "/state", {}, service => (service.key === "api" ? "rlocal/launchpad-api:next" : undefined)), docker.deps);
  assert.match(other.preDeploy.api!, /^ran at /);
});

test("beside: a store that is not running, a pre-deploy step that fails, a service that exits: each is the failure, with its service and its lines", async () => {
  const plan = demoPlan();
  const rendered = renderBeside(plan, "/state", {});
  const noStore = await besideUp(plan, rendered, fake(plan, { noStore: "db" }).deps);
  assert.deepEqual([noStore.ok, noStore.service, noStore.lines?.[0]], [false, "db", "db is not running beside the dev servers: the production set has no store to share"]);
  const step = fake(plan, { failOn: /--exit-code-from/ });
  const failed = await besideUp(plan, rendered, step.deps);
  assert.deepEqual([failed.ok, failed.service, failed.lines], [false, "api", ["api's pre-deploy command failed on the production image", "line one", "it failed"]]);
  assert.equal(step.asked.some(asked => asked.startsWith("compose up -d")), false, "nothing was started after it");
  assert.equal(step.files["predeploy.json"], undefined, "a step that failed is not recorded as run");
  const exits = await besideUp(plan, rendered, fake(plan, { exits: "web" }).deps);
  assert.deepEqual([exits.ok, exits.service, exits.lines], [false, "web", ["web exited on its production image (code 3)", `last line of ${plan.slug}-v-web-1`]]);
});

test("beside: a store that is off in this slice is not a store of the set: the set comes up without it, as the dev project did, and nothing is called lost", async () => {
  // `--only api --without db`: the api references db, and db is off in this slice.
  const plan = demoPlan({ only: ["api"], without: ["db"] });
  assert.equal(plan.offRefs.some(reference => reference.service === "api" && reference.target === "db"), true);
  const rendered = renderBeside(plan, "/state", {});
  assert.equal(rendered.stores.some(store => store.key === "db"), false, "db is not shared: the dev project does not run it");
  const docker = fake(plan);
  assert.equal(docker.containers[plan.slug]!.some(row => row.service === "db"), false, "and no db container runs beside the dev servers");
  const up = await besideUp(plan, rendered, docker.deps);
  assert.deepEqual([up.ok, up.lines, Object.keys(up.stores).includes("db")], [true, undefined, false]);
  assert.equal(docker.asked.some(asked => /lost|no store to share/.test(asked)), false);
  // The dead reference by name, in the plan's own sentence: what a start that fails for it says as the likely cause.
  const dead = plan.offRefs.find(reference => reference.service === "api" && reference.target === "db")!;
  assert.equal(deadReferences(plan, "api").includes(offReferenceMessage("api", "db", dead.variables)), true);
  assert.deepEqual(deadReferences({ offRefs: [{ ...dead, attached: true }] }, "api"), [], "one attached for real resolves: it is not a dead reference");
  assert.deepEqual(deadReferences(plan, "cache"), []);
  // A store that IS in the slice and is not running is still the failure it was.
  const whole = demoPlan({ only: ["api"] });
  const lost = await besideUp(whole, renderBeside(whole, "/state", {}), fake(whole, { noStore: "db" }).deps);
  assert.deepEqual([lost.ok, lost.service, lost.notHealthy], [false, "db", undefined]);
});

test("beside: a service that does not come up healthy in time is said as that, and the set is left up and described so that the rest of it can be checked", async () => {
  const plan = demoPlan({ only: ["api"], without: ["db"] });
  const docker = fake(plan, { unhealthy: "api" });
  const up = await besideUp(plan, renderBeside(plan, "/state", {}), docker.deps, { startMs: 3000 });
  assert.deepEqual([up.ok, up.notHealthy, up.service, up.superseded], [false, "api", "api", undefined]);
  assert.match(up.lines![0]!, /^api did not come up healthy on its production image in 3 s$/);
  // Still there, and what a check needs of it is known: its containers and where its router answers.
  assert.equal(docker.asked.some(asked => asked.startsWith("docker rm")), false, "nothing of the set was removed");
  assert.equal(up.containers.length > 0 && up.containers.length === docker.containers[`${plan.slug}-v`]!.length, true);
  assert.deepEqual(up.ports, { 80: 32801 });
});

test("beside: a newer edit while the set is being started takes it down and answers superseded", async () => {
  const plan = demoPlan();
  const abort = new AbortController();
  const docker = fake(plan, { abortAt: { on: /^compose create/, abort } });
  const up = await besideUp(plan, renderBeside(plan, "/state", {}), docker.deps, { signal: abort.signal });
  assert.deepEqual([up.ok, up.superseded], [false, true]);
  assert.equal(docker.asked.some(asked => asked.startsWith("docker network connect")), false, "nothing was joined after the edit");
  assert.equal(docker.containers[`${plan.slug}-v`]!.length, 0);
});

test("beside: down removes the set's containers, takes the stores off its network, then removes the network and its volumes; found by label and name, never touching a dev container", async () => {
  const plan = demoPlan();
  const docker = fake(plan);
  await besideUp(plan, renderBeside(plan, "/state", {}), docker.deps);
  docker.asked.length = 0;
  const down = await besideDown(plan.slug, docker.deps);
  assert.deepEqual([down.ok, down.removed > 0], [true, true]);
  assert.equal(docker.asked[0], `docker ps -aq --filter label=com.docker.compose.project=${plan.slug}-v`);
  const index = (start: string) => docker.asked.findIndex(asked => asked.startsWith(start));
  assert.ok(index("docker rm --force") < index("docker network disconnect") && index("docker network disconnect") < index("docker network rm") && index("docker network rm") < index("docker volume rm"), docker.asked.join("\n"));
  assert.deepEqual(docker.asked.filter(asked => asked.startsWith("docker network disconnect")).sort(), ["dev-cache", "dev-db", "dev-storage"].map(id => `docker network disconnect --force ${plan.slug}-v_default ${id}`));
  assert.equal(docker.asked.at(-1), `docker volume rm --force ${plan.slug}-v_worker-journal`);
  assert.equal(docker.asked.some(asked => /^docker (rm|stop|kill|restart).*dev-/.test(asked)), false);
  assert.equal(docker.containers[plan.slug]!.length, 4);
  // Nothing there: one listing, one look for the network, one for volumes.
  const none = fake(plan);
  none.deps.run = (run => async (args: string[]) => (args[0] === "volume" ? { status: 0, stdout: "", stderr: "" } : run(args)))(none.deps.run);
  assert.deepEqual([(await besideDown(plan.slug, none.deps)).removed, none.asked.length], [0, 2]);
});

test("beside: the services that only consume are removed when the probes are done, and the result says what was shared, what ran for the check only, what was not run and what was fresh", async () => {
  const plan = demoPlan();
  const docker = fake(plan);
  const up = await besideUp(plan, renderBeside(plan, "/state", {}), docker.deps);
  docker.clock.now += 4200;
  const ended = await endConsumers(up, docker.deps);
  assert.ok(ended.ran.worker! >= 4200);
  assert.equal(docker.containers[`${plan.slug}-v`]!.some(row => row.service === "worker"), false);
  assert.deepEqual(ended.containers, docker.containers[`${plan.slug}-v`]!.map(row => row.id).sort());
  assert.deepEqual(besideSaid(up, { worker: 4200 }), [
    "cache: shared with the dev servers",
    "db: shared with the dev servers",
    "uploads: shared with the dev servers",
    "while the production set is up, a shared store is on both networks and resolves a service's private name to the PRODUCTION container: a store that calls a service by name reaches the production one until the set is taken down",
    "worker ran beside the dev worker for 4 s on the same stores",
    "heartbeat: created from its production image, not run (a job on a schedule)",
    `api pre-deploy: ${up.preDeploy.api}`,
    `worker: a fresh volume of the production set's own (${plan.slug}-v_worker-journal), not the dev one`,
  ]);
  // Where the check looks: the set's containers and the shared stores' rows, the set's network, the router's loopback port.
  const on = await besideCheckOn(plan.slug, up, docker.deps);
  assert.deepEqual(on.rows.filter(row => row.id.startsWith("dev-")).map(row => row.id).sort(), ["dev-cache", "dev-db", "dev-storage"]);
  assert.equal(on.rows.some(row => row.id === "dev-api"), false, "no dev server is probed");
  assert.deepEqual([on.network, on.port(80), on.port(81)], [`${plan.slug}-v_default`, 32801, undefined]);
});

test("beside: joining the stores is check-then-connect: one already on the set's network is left alone, and one whose container is another than before is joined again", async () => {
  const plan = demoPlan();
  const rendered = renderBeside(plan, "/state", {});
  const docker = fake(plan);
  const up = await besideUp(plan, rendered, docker.deps);
  docker.asked.length = 0;
  const same = await joinStores(plan.slug, rendered.stores, up.network, docker.deps);
  assert.deepEqual([same.ok, same.ok && same.joined, docker.asked.filter(asked => asked.startsWith("docker network connect")).length], [true, [], 0]);
  // The dev project recreated the database: a new container, on its own network only.
  docker.containers[plan.slug] = docker.containers[plan.slug]!.map(row => (row.service === "db" ? { ...row, id: "dev-db-2" } : row));
  docker.attached = docker.attached.filter(id => id !== "dev-db");
  const again = await joinStores(plan.slug, rendered.stores, up.network, docker.deps);
  assert.deepEqual([again.ok, again.ok && again.joined, again.ok && again.stores.db], [true, ["db"], { id: "dev-db-2", container: `${plan.slug}-db-1` }]);
  assert.deepEqual(docker.asked.filter(asked => asked.startsWith("docker network connect")), [`docker network connect --alias db.railway.internal --alias db ${plan.slug}-v_default dev-db-2`]);
  // No network (the set is down): said, nothing joined.
  await besideDown(plan.slug, docker.deps);
  const none = await joinStores(plan.slug, rendered.stores, up.network, docker.deps);
  assert.equal(none.ok, false);
});

test("beside, in the CLI's own text: a promotion applies nothing; `down` takes the set (and its volumes) down before the project; a copied disk's set is removed with its containers; `rlocal check` asks the daemon and says what was probed", () => {
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  // The promotion: a build and the set's start, never the apply queue and never a mode.
  const promote = cli.slice(cli.indexOf("    promote: async ({ signal }) => {"), cli.indexOf("    beside: {"));
  assert.ok(promote.includes("buildProductionImages(") && promote.includes("besideUp("));
  assert.equal(/building\(|RLOCAL_MODE|applyOnce\(/.test(promote), false, "a promotion is not an apply");
  // `rlocal down`: the set first (its containers, network and volumes go whether or not --volumes was said), then the project.
  const down = cli.slice(cli.indexOf("async function down(flags: Flags)"));
  assert.ok(down.indexOf("await besideDown(local.slug") > 0 && down.indexOf("await besideDown(local.slug") < down.indexOf('compose.run(["down"'));
  // Ready, step 1, on a copied disk: the set's containers go with the workload's.
  const ready = cli.slice(cli.indexOf("    removeContainers: async () => {"));
  assert.ok(ready.indexOf("await besideDown(slug") < ready.indexOf("first.compose.ps()"));
  // The CLI's check is the daemon's when there is one, and says which containers were probed either way.
  const checked = cli.slice(cli.indexOf("async function runCheck(flags: Flags)"));
  assert.ok(checked.includes('requestServer(loaded.state.dir, "/run", { check: true })'));
  assert.ok(checked.includes("Probed by the daemon: ") && checked.includes("Probed from here: ") && checked.includes("Nothing is verified by this"));
});

test("beside, in the CLI's own text: a start that fails says the plan's warnings with the failure, hands its plan to the daemon all the same, and does not wait a second time behind a dead reference; a plan handed over ends the set; a set whose plan holds a dead reference waits 30 s for health", () => {
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  const failed = cli.slice(cli.indexOf("  if (!outcome.ok) {\n    // What the plan warned of"), cli.indexOf("  if (rendered.cron.length"));
  assert.match(failed, /for \(const note of plan\.warnings\) out\(/, "the warnings are printed with the failure");
  assert.match(failed, /writeAppliedPlan\(state\.dir, planOptions\(flags\)\);[\s\S]*requestServer\(state\.dir, "\/plan", \{\}\)/, "the daemon is handed the plan whose containers now run");
  assert.match(failed, /return undefined;/);
  const fallback = cli.slice(cli.indexOf("    for (let tries = 0; !outcome.ok && outcome.key"), cli.indexOf("    // A dev command that came up healthy is proven"));
  assert.match(fallback, /const dead = deadReferences\(plan, service\.name\);\s*if \(dead\.length && \/healthcheck failed\/\.test\(outcome\.reason \?\? ""\)\) \{[\s\S]*?break;/, "a service with a dead reference is not started a second time for the same wait");
  assert.equal(fallback.indexOf("deadReferences(plan, service.name)") < fallback.indexOf("recordRejected("), true, "and its dev command is not recorded as rejected for it");
  const handed = cli.slice(cli.indexOf('request.url === "/plan"'), cli.indexOf("const handed = handOver(take, queue)"));
  assert.match(handed, /core\.planChanged\(\);/);
  const promote = cli.slice(cli.indexOf("    promote: async ({ signal }) => {"), cli.indexOf("    beside: {"));
  assert.match(promote, /deadReferences\(plan, service\.name\)\.length\) \? Math\.min\(budget, DEAD_REFERENCE_START_MS\) : budget/);
  assert.match(cli, /const DEAD_REFERENCE_START_MS = 30_000;/);
  assert.match(promote, /besideNow = up\.ok \|\| \(up\.notHealthy && !up\.superseded\) \?/, "a set with a service that is not healthy is kept for the check");
});

test("a dead reference cuts a start short only once the health request has ANSWERED and failed for 30 s: a refusal, a silence or the check run in the container does not start the clock", async () => {
  const { httpProbe, directProbe, failingSince } = await import("../src/probe.ts");
  const { createServer } = await import("node:http");
  const { createServer: createTcp } = await import("node:net");
  const failing = createServer((_request, response) => { response.statusCode = 500; response.end("no db"); });
  const fine = createServer((_request, response) => response.end("ok"));
  const silent = createTcp(() => undefined);
  const listen = (server: { listen(port: number, host: string, done: () => void): unknown; address(): unknown }) => new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  const [failingPort, finePort, silentPort] = await Promise.all([listen(failing), listen(fine), listen(silent)]);
  try {
    const asked = async (port: number, timeoutMs?: number) => {
      let answered = false;
      const answer = await httpProbe("127.0.0.1", port, "/health", timeoutMs, () => { answered = true; });
      return { answer, answered };
    };
    assert.deepEqual(await asked(failingPort), { answer: "not-yet", answered: true }, "a 500 is an answer, and not a success");
    assert.deepEqual(await asked(finePort), { answer: "healthy", answered: false });
    assert.deepEqual(await asked(silentPort, 200), { answer: "not-yet", answered: false }, "a listener that says nothing has not answered");
    silent.close();
    await new Promise(resolve => setTimeout(resolve, 20));
    let viaDirect = false;
    assert.equal(await directProbe({ host: "127.0.0.1", env: { PORT: String(failingPort) }, path: "/health" }, () => { viaDirect = true; })!(), "not-yet");
    assert.equal(viaDirect, true, "the follower's own asking carries the same word");
  } finally {
    failing.close();
    fine.close();
    silent.close();
  }
  // The clock: starts at the first answered failure, runs while they go on, and is ended by a refusal or a success.
  assert.equal(failingSince(undefined, { direct: true, answer: "not-yet", answered: true }, 1000), 1000);
  assert.equal(failingSince(1000, { direct: true, answer: "not-yet", answered: true }, 9000), 1000);
  assert.equal(failingSince(1000, { direct: true, answer: "not-yet", answered: false }, 9000), undefined, "nothing answered: a slow starter is not failed early");
  assert.equal(failingSince(1000, { direct: true, answer: "unreachable", answered: false }, 9000), undefined);
  assert.equal(failingSince(1000, { direct: true, answer: "healthy", answered: false }, 9000), undefined);
  // The check run in the container cannot tell the two apart: it neither starts the clock nor ends it.
  assert.equal(failingSince(undefined, { direct: false, answer: "not-yet", answered: false }, 9000), undefined);
  assert.equal(failingSince(1000, { direct: false, answer: "not-yet", answered: false }, 9000), 1000);
  assert.equal(failingSince(1000, { direct: false, answer: "healthy", answered: false }, 9000), undefined);
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /if \(probe\.failing !== undefined && now - probe\.failing >= DEAD_REFERENCE_START_MS\) \{\s*const dead = deadReferences\(plan, service!\.name\);\s*if \(dead\.length\) return fail\(key, row, `healthcheck failed: it answered, and not with success, for [^`]*the likely cause is a reference that does not resolve here: \$\{dead\.join\("; "\)\}`\);/, "the wait fails such a service by the plan's own sentence");
  assert.match(cli, /const failing = failingSince\(probe\.failing, \{ direct: !inside, answer, answered \}, Date\.now\(\)\);/);
});
