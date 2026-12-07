import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyMode } from "../src/beside.ts";
import { besidePlan, besideProject, render, renderBeside } from "../src/compose.ts";
import { evaluate } from "../src/evaluate.ts";
import { CRON_KEY, ROUTER_KEY, STORAGE_KEY, planLocal } from "../src/plan.ts";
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

function demoPlan(): LocalPlan {
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  return planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: key => `secret-for-${key}`, overrides: {}, resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2 });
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
