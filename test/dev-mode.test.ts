import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { APPLIED_PLAN_FILE, DaemonPlan, handOver, planOptions, readAppliedPlan, withAppliedPlan, writeAppliedPlan } from "../src/applied-plan.ts";
import type { Options } from "../src/load.ts";
import { appliedModes, render } from "../src/compose.ts";
import { detectDev, findDevCommand, installInPlace } from "../src/dev-command.ts";
import type { LaunchSaid } from "../src/dev-command.ts";
import { annotateDev, cannotImport, classifyEdit, devTrialVerdict, lockfileNamed, otherManagersLockfile, modeRows, modesApplied, modesOf, neverLoaded, ownWatchForm, productionQuiet, readDevState, readsAsBroken, recordRejected, reloadWatched, syncEdit, takenByItself, updateDevState } from "../src/dev-mode.ts";
import type { EditTarget, SyncDeps } from "../src/dev-mode.ts";
import { OutputWatch, RELOAD_QUIET_MS, lineShape, logLineTime, outputSince, requestLine } from "../src/docker.ts";
import { diffApplied } from "../src/diff.ts";
import { evaluate } from "../src/evaluate.ts";
import { dependencyManifest, forcesBuild, keptDirectories, planDev, planLocal, preDeployDue } from "../src/plan.ts";
import type { DevInputs, DevState, LocalPlan, LocalService } from "../src/plan.ts";

// Offline: no Docker, no network. Dev mode's rules (decisions edits-reach-a-dev-server, dev-command-is-found-not-asked):
// how the mode of a service is chosen, what is rendered for it, which edits need no build, and how one is made live.

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A plan of two services built from /project/api and /project/web, and a database. */
function plan(overrides: Partial<Record<"api" | "web", Partial<LocalService>>> = {}): LocalPlan {
  const code = (name: "api" | "web", start: string): LocalService =>
    ({
      name,
      key: name,
      kind: "code",
      image: `rlocal/p-${name}:abc`,
      build: { context: `/project/${name}`, builder: "railpack", tag: `rlocal/p-${name}:latest`, startCommand: start },
      preDeploy: [],
      volumes: [],
      env: {},
      dependsOn: [],
      refs: [],
      tcp: [],
      replicas: 1,
      declaredReplicas: 1,
      restart: "always",
      privateDomain: `${name}.railway.internal`,
      port: 3000,
      healthcheck: { test: "true", timeoutSec: 30, path: "/health" },
      ...overrides[name],
    }) as unknown as LocalService;
  const db = { name: "db", key: "db", kind: "database", image: "postgres:17", preDeploy: [], volumes: [], env: {}, dependsOn: [], refs: [], tcp: [], replicas: 1, declaredReplicas: 1, restart: "always", privateDomain: "db.railway.internal" } as unknown as LocalService;
  return { root: "/project", slug: "p", services: [code("api", "bun run src/index.ts"), code("web", "node server.js"), db] } as unknown as LocalPlan;
}

const sources: Record<string, Record<string, string>> = {
  "/project/api": { "package.json": JSON.stringify({ scripts: { start: "bun run src/index.ts" } }), "bun.lock": "", "src/index.ts": "" },
  "/project/web": { "package.json": JSON.stringify({ scripts: { start: "node server.js" } }), "package-lock.json": "", "server.js": "" },
};

/** launch's answer per service root in these tests: as on the fixture app, a service with a start command and no dev command. */
const quietLaunch = (name: string): LaunchSaid => ({ ok: true, service: { name, dir: ".", runtimes: [{ language: "javascript", name: "node", start: "npm run start" }], language: "javascript", packageManager: "npm", start: "npm run start", env: ["PORT"], detectedBy: ["package"] }, ms: 3 });
const launches: Record<string, LaunchSaid> = {};

function devInputs(state: DevState = {}, more: Partial<DevInputs> = {}): DevInputs {
  return {
    mode: "dev",
    state,
    files: context => ({ exists: path => path in (sources[context] ?? {}), read: path => sources[context]?.[path], entries: () => [...new Set(Object.keys(sources[context] ?? {}).map(name => name.split("/")[0]!))] }),
    detect: (context, files, start) => detectDev(launches[context] ?? quietLaunch(context.split("/").pop()!), files, start),
    image: () => ({ dir: "/app", entries: ["node_modules/", "src/", "package.json", "dist/"] }),
    root: "/project",
    ...more,
  };
}

const of = (made: LocalPlan, name: string) => made.services.find(service => service.name === name)!;

test("dev mode: the mode of each service, in order: production asked, forbidden, a set command, a found one, the restart floor, the image", () => {
  // Found: the watch form of the same start command (rlocal's rule, where launch gives no dev command), mounted at the image's working directory.
  const found = planDev(plan(), devInputs());
  assert.deepEqual([of(found, "api").mode, of(found, "api").dev?.command, of(found, "api").dev?.reload, of(found, "api").dev?.mount], ["dev server", "bun --watch run src/index.ts", "watches", "/app"]);
  assert.match(of(found, "api").modeChosen!, /^found: .+ \(rlocal's rule\): bun --watch run src\/index\.ts$/);
  assert.deepEqual([of(found, "web").mode, of(found, "web").dev?.command], ["dev server", "node --watch server.js"]);
  // The directories kept from the image: its dependencies, and what the image has that the source does not (build output).
  assert.deepEqual(of(found, "api").dev?.keep, ["dist", "node_modules"]);
  // A database is never in dev mode, and says why.
  assert.deepEqual([of(found, "db").mode, of(found, "db").dev, of(found, "db").modeChosen], ["production image", undefined, "it is not built from source"]);

  // Production asked for (a check, a fork, a save): every service runs its image, whatever is set or found.
  const production = planDev(plan(), devInputs({ set: { api: { command: "bun dev" } } }, { mode: "production" }));
  assert.deepEqual(production.services.map(service => [service.mode, service.dev]), [["production image", undefined], ["production image", undefined], ["production image", undefined]]);

  // Forbidden by a request: its image, and the other service is untouched.
  const forbidden = planDev(plan(), devInputs({ set: { api: { forbid: true } } }));
  assert.deepEqual([of(forbidden, "api").mode, of(forbidden, "api").dev, of(forbidden, "web").mode], ["production image", undefined, "dev server"]);
  assert.match(of(forbidden, "api").modeChosen!, /forbidden for it by a request/);

  // A command set by a request wins over the one found.
  const set = planDev(plan(), devInputs({ set: { api: { command: "bun --hot src/index.ts" } } }));
  assert.deepEqual([of(set, "api").mode, of(set, "api").dev?.command, of(set, "api").modeChosen], ["dev server", "bun --hot src/index.ts", "set by a request: bun --hot src/index.ts"]);

  // No command is found and the image is the source and its dependencies: the start command on the mounted tree, restarted on an edit; /state's words say a dev command can be given.
  const floor = planDev(plan({ api: { build: { context: "/project/api", builder: "railpack", tag: "t", startCommand: "./run.sh" } as never } }), devInputs());
  assert.deepEqual([of(floor, "api").mode, of(floor, "api").dev?.command, of(floor, "api").dev?.reload], ["restarts on edit", undefined, "none"]);
  assert.match(of(floor, "api").modeChosen!, /no dev command was found for it: its start command runs on the mounted tree and it is restarted on an edit; a dev command can be given for it/);

  // No command and the image is made by a build step: the tree alone is not what runs, so an edit is built.
  const built = planDev(plan({ api: { build: { context: "/project/api", builder: "railpack", tag: "t", startCommand: "./run.sh", buildCommand: "make" } as never } }), devInputs());
  assert.deepEqual([of(built, "api").mode, of(built, "api").dev], ["production image", undefined]);
  assert.match(of(built, "api").modeChosen!, /made by the build command make and no dev command is known for it, so an edit is built; a dev command can be given/);

  // A service whose source is not in the workspace (a clone) runs its image.
  const cloned = planDev(plan({ api: { build: { context: "/clones/x", builder: "railpack", tag: "t", clone: true } as never } }), devInputs());
  assert.deepEqual([of(cloned, "api").mode, of(cloned, "api").modeChosen], ["production image", "its source is not in this workspace"]);
});

test("dev mode: a command that was tried and did not answer falls back to restarts on edit, and says why; a newly set command is tried again", () => {
  const why = "dev command `bun --watch run src/index.ts` did not answer on port 3000 (healthcheck failed); restarting on edit instead";
  const fell = planDev(plan(), devInputs({ fellBack: { api: { command: "bun --watch run src/index.ts", why, at: "t" } } }));
  assert.deepEqual([of(fell, "api").mode, of(fell, "api").dev?.command, of(fell, "api").dev?.reload, of(fell, "api").dev?.mount], ["restarts on edit", undefined, "none", "/app"]);
  assert.ok(of(fell, "api").modeChosen!.startsWith(`${why}; its start command runs on the mounted tree and it is restarted on an edit`));
  assert.equal(of(fell, "web").mode, "dev server", "the other service keeps its own");
  // The record is of that command: when another is the one wanted (set by a request), it is tried.
  const other = planDev(plan(), devInputs({ fellBack: { api: { command: "bun --watch run src/index.ts", why, at: "t" } }, set: { api: { command: "bun dev" } } }));
  assert.deepEqual([of(other, "api").mode, of(other, "api").dev?.command], ["dev server", "bun dev"]);
  // A set command that itself fell back: the floor, with the reason, never a service left down.
  const setFell = planDev(plan(), devInputs({ fellBack: { api: { command: "bun dev", why: "dev command `bun dev` did not answer on port 3000 (exited 1); restarting on edit instead", at: "t" } }, set: { api: { command: "bun dev" } } }));
  assert.deepEqual([of(setFell, "api").mode, of(setFell, "api").dev?.command], ["restarts on edit", undefined]);
  assert.match(of(setFell, "api").modeChosen!, /^dev command `bun dev` did not answer on port 3000/);
});

test("dev mode: a reload that was not seen demotes nothing; /state says the mode, how it was chosen, the command and when a reload was last seen", () => {
  const command = "bun --watch run src/index.ts";
  const often = planDev(plan(), devInputs({ notSeen: { api: { command, at: "t", misses: 9 } } }));
  assert.deepEqual([of(often, "api").mode, of(often, "api").dev?.reload], ["dev server", "watches"]);
  // /state's words: the mode, how it was chosen, the command, and when a reload was last seen.
  const said = modesOf(planDev(plan(), devInputs()), { seen: { api: { command, at: "2026-01-01T00:00:00.000Z" } } });
  assert.deepEqual(Object.keys(said), ["api", "web"]);
  assert.deepEqual([said.api!.mode, said.api!.command, said.api!.reloadSeenAt, said.web!.reloadSeenAt], ["dev server", command, "2026-01-01T00:00:00.000Z", undefined]);
});

test("dev mode: what is kept from the image, which paths force a build, and when the pre-deploy command runs on an edit", () => {
  assert.deepEqual(keptDirectories({ dir: "/app", entries: ["node_modules/", "src/", ".next/", "package.json", "vendor/"] }, ["src", "package.json", "node_modules", "vendor"]), [".next", "node_modules", "vendor"]);
  assert.deepEqual(keptDirectories(undefined, ["src"]), []);
  for (const path of ["package.json", "bun.lock", "bun.lockb", "packages/ui/package.json", "pnpm-lock.yaml", "requirements.txt", "requirements-dev.txt", "pyproject.toml", "uv.lock", "go.mod", "Cargo.lock", "Gemfile.lock", "Dockerfile", "Dockerfile.api", ".dockerignore", "railpack.json", "nixpacks.toml", "Procfile", ".nvmrc", "mise.toml"]) assert.equal(forcesBuild(path), true, path);
  for (const path of ["src/index.ts", "README.md", "src/package.json.ts", "public/app.css", "docs/Dockerfiles.md"]) assert.equal(forcesBuild(path), false, path);
  assert.equal(preDeployDue("migrations/0002_add.sql", ["bun run migrate.ts"]), true);
  assert.equal(preDeployDue("db/migrate/2026.rb", ["rake db:migrate"]), true);
  assert.equal(preDeployDue("prisma/schema.prisma", ["npx prisma migrate deploy"]), true);
  assert.equal(preDeployDue("migrate.ts", ["bun run ./migrate.ts"]), true, "the command's own entry file");
  assert.equal(preDeployDue("src/index.ts", ["bun run migrate.ts"]), false);
});

test("dev mode: render mounts the source read-only over the image's, keeps the image's directories as the container's own volumes, runs the dev command exec'd, and labels the mode", () => {
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  const made = planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: key => `secret-for-${key}`, overrides: {}, resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2 });
  const built = made.services.find(service => service.build && !service.cron && service.kind !== "database")!;
  const before = render(made, "/state").compose.services as Record<string, { volumes?: string[]; entrypoint?: string[]; labels: Record<string, string> }>;
  assert.equal(before[built.key]!.labels["dev.railway.local.mode"], undefined);
  built.dev = { command: "node --watch server.js", reload: "watches", mount: "/app", keep: ["node_modules", "dist"] };
  const after = render(made, "/state").compose.services as typeof before;
  const mine = after[built.key]!;
  assert.deepEqual(mine.volumes!.slice(-3), [`${built.build!.context}:/app:ro`, "/app/node_modules", "/app/dist"]);
  assert.deepEqual(mine.entrypoint, ["/bin/sh", "-c", "exec node --watch server.js"]);
  assert.equal(mine.labels["dev.railway.local.mode"], "dev");
  // The pre-deploy step, when there is one, sees the same tree.
  const pre = after[`${built.key}-predeploy`] as { volumes?: string[] } | undefined;
  if (pre) assert.ok(pre.volumes!.includes(`${built.build!.context}:/app:ro`));
  // No dev command (the restart floor): the mount, and the production start command.
  built.dev = { reload: "none", mount: "/app", keep: [] };
  const floor = render(made, "/state").compose.services as typeof before;
  assert.deepEqual([floor[built.key]!.volumes!.at(-1), JSON.stringify(floor[built.key]!.entrypoint), floor[built.key]!.labels["dev.railway.local.mode"]], [`${built.build!.context}:/app:ro`, JSON.stringify(before[built.key]!.entrypoint), "dev"]);
  // What the next apply reads back: the mode each service was applied in.
  const modes = appliedModes(after as never);
  assert.equal(modes[built.key], "dev");
  assert.ok(Object.entries(modes).every(([key, mode]) => key === built.key || mode === "production"));
  assert.equal(`${built.key}-predeploy` in modes, false, "a pre-deploy step is not a service");
});

test("dev mode: which edits need no build: a sync when every path is in a mounted service and none forces a build; else a build, and why", () => {
  const made = planDev(plan({ api: { preDeploy: ["bun run migrate.ts"] } }), devInputs());
  const sync = classifyEdit(["api/src/index.ts", "web/server.js"], made, ".railway");
  assert.equal(sync.kind, "sync");
  assert.deepEqual(sync.targets.map(target => [target.key, target.paths, target.reload, target.command]), [["api", ["src/index.ts"], "watches", "bun --watch run src/index.ts"], ["web", ["server.js"], "watches", "node --watch server.js"]]);
  // The pre-deploy command is left out of an edit that touches no migration path, and /state is told so.
  assert.deepEqual([sync.targets[0]!.preDeploy, sync.targets[1]!.preDeploySaid], [false, undefined]);
  assert.match(sync.targets[0]!.preDeploySaid!, /^skipped: no migration path and not the command's own file changed \(src\/index\.ts\)$/);
  const migration = classifyEdit(["api/migrations/0002.sql"], made, ".railway");
  assert.deepEqual([migration.kind, migration.targets[0]!.preDeploy, migration.targets[0]!.preDeploySaid], ["sync", true, "run: migrations/0002.sql changed"]);
  // Only migration-like paths: said, so that no reload is waited for. With a source file beside it, the reload is.
  assert.equal(migration.targets[0]!.onlyPreDeploy, "migrations/0002.sql");
  assert.equal(classifyEdit(["api/migrations/0002.sql", "api/src/index.ts"], made, ".railway").targets[0]!.onlyPreDeploy, undefined);
  // A forced build: a manifest, a lockfile, the builder's inputs, .dockerignore.
  for (const path of ["api/package.json", "api/bun.lock", "web/.dockerignore", "api/railpack.json"]) {
    const forced = classifyEdit(["api/src/index.ts", path], made, ".railway");
    assert.deepEqual([forced.kind, forced.targets], ["build", []], path);
    assert.match(forced.why!, /changes what (api|web)'s image is built from/);
  }
  // The definition, or anything beside it; and a definition at the root of the tree (everything is beside it).
  assert.match(classifyEdit([".railway/railway.ts"], made, ".railway").why!, /is the project's definition or beside it/);
  assert.equal(classifyEdit(["api/src/index.ts"], made, undefined).kind, "build");
  // A service that runs its image as built: an edit of its source is a build.
  const mixed = planDev(plan(), devInputs({ set: { web: { forbid: true } } }));
  assert.match(classifyEdit(["web/server.js"], mixed, ".railway").why!, /^web runs its image as built/);
  assert.equal(classifyEdit(["api/src/index.ts"], mixed, ".railway").kind, "sync");
  // Nothing a service is made from; and a path under a directory the container keeps from its image.
  assert.equal(classifyEdit(["README.md"], made, ".railway").kind, "none");
  assert.equal(classifyEdit(["api/node_modules/x/index.js", "api/dist"], made, ".railway").kind, "none");
});

/** Docker, as a script: what each service does after an edit. */
function fakeDocker(script: { reloadsAt?: Record<string, number | undefined>; healthyAfter?: Record<string, number>; broken?: Record<string, string>; preDeployFails?: boolean; restartFails?: boolean } = {}) {
  let clock = 1000;
  const did: string[] = [];
  const restartedAt = new Map<string, number>();
  const deps: SyncDeps = {
    containers: async key => [`p-${key}-1`],
    outputSince: async (names, sinceMs, options) => {
      did.push(`wait ${names.join(",")} since ${sinceMs} settle ${options.settleMs}`);
      const at = script.reloadsAt?.[names[0]!.split("-")[1]!];
      if (at === undefined) {
        clock += options.timeoutMs;
        return undefined;
      }
      clock = Math.max(clock, at);
      return at;
    },
    healthy: async key => clock >= (restartedAt.get(key) ?? 0) + (script.healthyAfter?.[key] ?? 0) && !(key in (script.broken ?? {})),
    restart: async names => {
      did.push(`restart ${names.join(",")}`);
      for (const name of names) restartedAt.set(name.split("-")[1]!, clock);
      return script.restartFails ? { ok: false, detail: "no such container" } : { ok: true };
    },
    preDeploy: async key => (did.push(`pre-deploy ${key}`), script.preDeployFails ? { ok: false, lines: ["relation exists"] } : { ok: true, lines: [] }),
    lastLines: async name => [`last line of ${name}`],
    broken: async names => {
      const why = script.broken?.[names[0]!.split("-")[1]!];
      return why ? { why, lines: ["SyntaxError: Unexpected token"] } : undefined;
    },
    now: () => clock,
    sleep: async ms => void (clock += ms),
  };
  return { deps, did, now: () => clock };
}

const target = (key: string, more: Partial<EditTarget> = {}): EditTarget => ({ key, name: key, paths: ["src/index.ts"], reload: "watches", command: "bun --watch run src/index.ts", preDeploy: false, ...more });

test("dev mode: an edit is live when the dev server's own reload is seen in its output after the write and it is healthy; never before", async () => {
  const docker = fakeDocker({ reloadsAt: { api: 1400 }, healthyAfter: { api: 1450 } });
  const ready: string[] = [];
  const outcome = await syncEdit([target("api")], docker.deps, { since: () => 1100, onReady: key => ready.push(`${key}@${docker.now()}`) });
  assert.deepEqual([outcome.ok, outcome.synced.api!.how, outcome.synced.api!.confirmed, outcome.seen, outcome.notSeen], [true, "reload seen", true, { api: 1400 }, []]);
  assert.deepEqual(docker.did, ["wait p-api-1 since 1100 settle 0"], "nothing restarted, nothing built");
  assert.equal(ready.length, 1);
  assert.ok(Number(ready[0]!.split("@")[1]) >= 1450, "the hold is released only once it is healthy");
  // Edits close together: a reload seen may be the edit before's, so output must also have gone quiet.
  const overlapped = fakeDocker({ reloadsAt: { api: 1400 } });
  await syncEdit([target("api")], overlapped.deps, { since: () => 1100, overlap: true });
  assert.deepEqual(overlapped.did, ["wait p-api-1 since 1100 settle 300"]);
});

test("under a hold: whether a dev server took an edit by itself is read, never made (no restart, no install, no pre-deploy); what the sync would act on is left to it", async () => {
  const acts = (did: string[]) => did.filter(line => !line.startsWith("wait "));
  // The reload is seen and the service is healthy: yes, and nothing was done to it.
  const docker = fakeDocker({ reloadsAt: { api: 1400 }, healthyAfter: { api: 1450 } });
  assert.equal(await reloadWatched(target("api"), docker.deps, { since: 1100 }), true);
  assert.deepEqual(docker.did, ["wait p-api-1 since 1100 settle 0"]);
  assert.ok(docker.now() >= 1450, "not before it is healthy");
  // Seen, and what it printed reads as an error: not passed (the sync at the hold's end says it broke).
  const broke = fakeDocker({ reloadsAt: { api: 1400 }, broken: { api: "what it printed since the edit reads as an error" } });
  assert.equal(await reloadWatched(target("api"), broke.deps, { since: 1100 }), false);
  assert.deepEqual(acts(broke.did), []);
  // Nothing printed, healthy, a file the server does not load: as the sync leaves it ("not confirmed"), passed.
  const silent = fakeDocker({ reloadsAt: {} });
  assert.equal(await reloadWatched(target("api", { paths: ["README.md"] }), silent.deps, { since: 1100 }), true);
  // Nothing printed by a runtime's own watch form for a file it may load: the sync restarts it, so not passed, and not restarted here.
  const unfollowed = fakeDocker({ reloadsAt: {} });
  assert.equal(await reloadWatched(target("api", { own: true, paths: ["data/prices.json"] }), unfollowed.deps, { since: 1100 }), false);
  assert.deepEqual(acts(unfollowed.did), []);
  // Nothing printed and not healthy: not passed, not restarted.
  const down = fakeDocker({ reloadsAt: {}, broken: { api: "its container is not running" } });
  assert.equal(await reloadWatched(target("api"), down.deps, { since: 1100 }), false);
  assert.deepEqual(acts(down.did), []);
  // A command that serves each request from the files: healthy is all there is to see.
  const php = fakeDocker();
  assert.equal(await reloadWatched(target("api", { reload: "on-request" }), php.deps, { since: 1100 }), true);
  assert.deepEqual(php.did, []);
  // Prose no source file names: no service loads it, so there is nothing to wait for.
  const prose = fakeDocker({ reloadsAt: {} });
  assert.equal(await reloadWatched(target("api", { paths: ["NOTES.md"] }), { ...prose.deps, named: async () => false }, { since: 1100 }), true);
  assert.deepEqual(prose.did, []);
  // What the sync acts on is never judged here: an install, a pre-deploy command, a command that does not reload.
  for (const more of [{ install: "npm install" }, { preDeploy: true }, { reload: "none" as const }]) {
    const acting = fakeDocker({ reloadsAt: { api: 1400 } });
    assert.equal(await reloadWatched(target("api", more), acting.deps, { since: 1100 }), false);
    assert.deepEqual(acting.did, []);
  }
  // `takenByItself`: of a sync, the targets with none of those; of a build, none.
  assert.deepEqual(takenByItself({ kind: "sync", targets: [target("api"), target("web", { install: "npm install" }), target("jobs", { reload: "none" }), target("php", { reload: "on-request" }), target("db", { preDeploy: true })] }).map(each => each.key), ["api", "php"]);
  assert.deepEqual(takenByItself({ kind: "build", why: "a manifest changed", targets: [] }), []);
  // An aborted watch (a newer edit) says no.
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await reloadWatched(target("api"), fakeDocker({ reloadsAt: { api: 1400 } }).deps, { since: 1100, signal: aborted.signal }), false);
});

test("dev mode: no reload seen and the service healthy: nothing is restarted, and it is said as synced, not confirmed; restarted only when it is not healthy; a command that does not reload is restarted at once", async () => {
  const silent = fakeDocker({ reloadsAt: {} });
  const missed = await syncEdit([target("api", { paths: ["README.md"] })], silent.deps, { since: () => 1100, reloadMs: 5000 });
  assert.deepEqual([missed.ok, missed.synced.api!.how, missed.synced.api!.confirmed, missed.notSeen, missed.seen], [true, "not confirmed", false, ["api"], {}]);
  assert.deepEqual(silent.did, ["wait p-api-1 since 1100 settle 0"], "nothing restarted");
  assert.match(missed.synced.api!.said, /^synced, reload not confirmed: its dev server printed nothing in 5 s after the write and is healthy/);
  // The dev process exited or does not answer, and printed nothing: restarted, and healthy again.
  const down = fakeDocker({ reloadsAt: {}, healthyAfter: { api: 20_000 } });
  const bounced = await syncEdit([target("api")], down.deps, { since: () => 1100, reloadMs: 5000 });
  assert.deepEqual([bounced.ok, bounced.synced.api!.how, bounced.synced.api!.confirmed, down.did], [true, "restarted", true, ["wait p-api-1 since 1100 settle 0", "restart p-api-1"]]);
  assert.match(bounced.synced.api!.said, /^its dev server was not healthy after the edit and no reload was seen, so its containers were restarted and are healthy$/);
  // Not healthy at the bound because its reload began late (a loaded machine): given as long again, and when it
  // answers nothing is restarted; what it printed meanwhile says it was a reload.
  const slow = fakeDocker({ reloadsAt: {}, healthyAfter: { api: 8000 } });
  let asked = 0;
  const late = await syncEdit([target("api")], { ...slow.deps, outputSince: async (names, sinceMs, options) => ((asked += 1) === 1 ? slow.deps.outputSince(names, sinceMs, options) : 7600) }, { since: () => 1100, reloadMs: 5000 });
  assert.deepEqual([late.ok, late.synced.api!.how, late.synced.api!.confirmed, late.seen, late.notSeen, slow.did], [true, "reload seen", true, { api: 7600 }, [], ["wait p-api-1 since 1100 settle 0"]]);
  assert.match(late.synced.api!.said, /\(late\)/);
  // Its container exited: restarted, not waited for and not called a broken save.
  const gone = fakeDocker({ reloadsAt: {}, healthyAfter: { api: 20_000 } });
  const exited = await syncEdit([target("api")], { ...gone.deps, broken: async () => (gone.did.includes("restart p-api-1") ? undefined : { why: "its container is not running", lines: [], exited: true }) }, { since: () => 1100, reloadMs: 5000 });
  assert.deepEqual([exited.ok, exited.synced.api!.how, gone.did.at(-1)], [true, "restarted", "restart p-api-1"]);
  assert.ok(gone.now() < 1000 + 5000 + 2000 + 20_000 + 500, "restarted soon after the bound, not after the whole grace");

  const floor = fakeDocker();
  const restarted = await syncEdit([target("api", { reload: "none" })], floor.deps, { since: () => 1100 });
  assert.deepEqual([restarted.synced.api!.how, restarted.notSeen, floor.did], ["restarted", [], ["restart p-api-1"]]);

  const php = fakeDocker();
  const served = await syncEdit([target("api", { reload: "on-request" })], php.deps, { since: () => 1100 });
  assert.deepEqual([served.ok, served.synced.api!.how, served.synced.api!.confirmed, php.did], [true, "served on request", false, []]);
  assert.match(served.synced.api!.said, /^synced, reload not confirmed/);
});

test("dev mode: a broken save is known as fast as a good one: a dev server that reloaded into an error fails with its lines, not after the health bound", async () => {
  const docker = fakeDocker({ reloadsAt: { api: 1400 }, broken: { api: "what it printed since the edit reads as an error" } });
  const outcome = await syncEdit([target("api"), target("web")], { ...docker.deps, outputSince: async (names, sinceMs, options) => (names[0] === "p-web-1" ? 1400 : docker.deps.outputSince(names, sinceMs, options)) }, { since: () => 1100, healthMs: 15_000 });
  assert.deepEqual([outcome.ok, outcome.service], [false, "api"]);
  assert.deepEqual(outcome.lines, ["api's dev server failed after the edit: what it printed since the edit reads as an error", "SyntaxError: Unexpected token"]);
  assert.ok(docker.now() < 1400 + 2000, `known in ${docker.now() - 1400} ms, not at the 15 s bound`);
  assert.equal(outcome.synced.web!.how, "reload seen", "the other service's edit is live and said so");
  assert.equal(readsAsBroken(["Listening on :3000"]), false);
  for (const line of ["error: Cannot find module './x'", "SyntaxError: Unexpected token '}'", "Traceback (most recent call last):", "    at file:///app/src/index.ts:3:7", "panic: runtime error"]) assert.equal(readsAsBroken([line]), true, line);
});

test("dev mode: the pre-deploy command runs first when the edit calls for it, and its failure is the edit's; a newer edit while a reload is waited for supersedes, with nothing restarted", async () => {
  const docker = fakeDocker({ reloadsAt: { api: 1400 } });
  const ran = await syncEdit([target("api", { preDeploy: true, preDeploySaid: "run: migrations/2.sql changed" })], docker.deps, { since: () => 1100 });
  assert.deepEqual([ran.ok, docker.did[0], ran.synced.api!.preDeploy], [true, "pre-deploy api", "run: migrations/2.sql changed"]);
  // Only migration-like paths changed: the pre-deploy command is run and that is all: no reload is waited for (a
  // silent server would have cost the whole reload bound), nothing is restarted.
  const only = fakeDocker({ reloadsAt: { api: undefined } });
  const migrated = await syncEdit([target("api", { paths: ["migrations/2.sql"], preDeploy: true, preDeploySaid: "run: migrations/2.sql changed", onlyPreDeploy: "migrations/2.sql" })], only.deps, { since: () => 1100, reloadMs: 5000 });
  assert.deepEqual([migrated.ok, migrated.synced.api!.how, migrated.synced.api!.confirmed, migrated.synced.api!.said, only.did], [true, "pre-deploy run", true, "pre-deploy run: migrations/2.sql", ["pre-deploy api"]]);
  assert.ok(migrated.synced.api!.ms < 1000, `no reload wait (${migrated.synced.api!.ms} ms)`);
  const failing = fakeDocker({ preDeployFails: true });
  const failed = await syncEdit([target("api", { preDeploy: true })], failing.deps, { since: () => 1100 });
  assert.deepEqual([failed.ok, failed.service, failed.lines, failing.did], [false, "api", ["api's pre-deploy command failed on this edit", "relation exists"], ["pre-deploy api"]]);

  const abort = new AbortController();
  const waiting = fakeDocker({ reloadsAt: {} });
  const superseded = await syncEdit([target("api")], { ...waiting.deps, outputSince: async () => (abort.abort(), undefined) }, { since: () => 1100, signal: abort.signal });
  assert.deepEqual([superseded.ok, superseded.superseded, superseded.notSeen, waiting.did], [true, true, [], []]);
});

test("dev mode: a reload is output Docker timed at or after the write, from every container; older output is not it", async () => {
  assert.equal(logLineTime("2026-12-07T00:30:57.123456789Z listening"), Date.parse("2026-12-07T00:30:57.123Z"));
  assert.equal(logLineTime("listening"), undefined);
  const since = Date.parse("2026-12-07T00:30:57.000Z");
  const stopped: string[] = [];
  const feed = (lines: Record<string, Array<[number, string]>>) => (name: string, _since: string, onLine: (line: string) => void) => {
    const timers = (lines[name] ?? []).map(([afterMs, line]) => setTimeout(() => onLine(line), afterMs));
    return () => (stopped.push(name), timers.forEach(clearTimeout));
  };
  const seen = await outputSince(["a", "b"], since, { timeoutMs: 500, settleMs: 0 }, feed({ a: [[5, "2026-12-07T00:30:56.900Z old line"], [20, "2026-12-07T00:30:57.200Z restarted"]], b: [[40, "2026-12-07T00:30:57.450Z restarted"]] }));
  assert.equal(seen, Date.parse("2026-12-07T00:30:57.450Z"));
  assert.deepEqual(stopped.sort(), ["a", "b"], "every follower is ended");
  // One container writes nothing new: not seen, at the bound.
  const began = Date.now();
  assert.equal(await outputSince(["a", "b"], since, { timeoutMs: 80, settleMs: 0 }, feed({ a: [[5, "2026-12-07T00:30:57.200Z restarted"]], b: [[5, "2026-12-07T00:30:56.000Z old"]] })), undefined);
  assert.ok(Date.now() - began >= 70);
  // With a settle, the answer is the last output once it has gone quiet.
  assert.equal(await outputSince(["a"], since, { timeoutMs: 500, settleMs: 40 }, feed({ a: [[5, "2026-12-07T00:30:57.100Z one"], [25, "2026-12-07T00:30:57.300Z two"]] })), Date.parse("2026-12-07T00:30:57.300Z"));
  // Aborted: undefined at once.
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 10);
  assert.equal(await outputSince(["a"], since, { timeoutMs: 5000, settleMs: 0, signal: abort.signal }, feed({})), undefined);
});

test("dev mode: what counts as a reload: the startup line printed again, at once; other output once it is quiet; a request's line never; one follower per container is kept between edits", async () => {
  const since = Date.parse("2026-12-07T00:30:57.000Z");
  const starts: string[] = [];
  const lines = new Map<string, (line: string) => void>();
  const ends = new Map<string, () => void>();
  const watch = new OutputWatch(
    (name, from, onLine, onEnd) => {
      starts.push(`${name} ${from}`);
      lines.set(name, onLine);
      ends.set(name, onEnd ?? (() => {}));
      return () => void lines.delete(name);
    },
    async name => (name === "a" ? lineShape("2026-12-07T00:00:00.000Z web 04e2 listening on 8080") : undefined),
  );
  assert.equal(requestLine("GET /api/status 200 945ms"), true);
  assert.equal(requestLine('10.0.0.1 - - "POST /x HTTP/1.1" 201 12'), true);
  assert.equal(requestLine("Restarting 'server.js'"), false);
  // node --watch: "Restarting" comes before the new process is up; the startup line is the reload, the moment it is printed.
  setTimeout(() => lines.get("a")?.("2026-12-07T00:30:57.200Z GET / 200 3ms"), 5);
  setTimeout(() => lines.get("a")?.("2026-12-07T00:30:57.250Z Restarting 'server.js'"), 20);
  setTimeout(() => lines.get("a")?.("2026-12-07T00:30:57.420Z web 04e2 listening on 8080"), 120);
  const began = Date.now();
  assert.equal(await watch.since(["a"], since, { timeoutMs: 2000, settleMs: 0 }), since + 420);
  assert.ok(Date.now() - began < RELOAD_QUIET_MS + 100, "not held for the quiet period once the startup line is printed");
  // A request's line alone is no reload: nothing seen, at the bound. The same follower: no process started.
  setTimeout(() => lines.get("a")?.("2026-12-07T00:30:58.300Z GET / 200 3ms"), 10);
  setTimeout(() => lines.get("a")?.("2026-12-07T00:30:58.320Z GET /api/latest 200 50ms"), 12);
  assert.equal(await watch.since(["a"], since + 1000, { timeoutMs: RELOAD_QUIET_MS + 200, settleMs: 0 }), undefined);
  assert.deepEqual(starts, [`a ${(since / 1000).toFixed(3)}`]);
  // A server with no startup line known (it swaps modules in place): other output, once quiet.
  setTimeout(() => lines.get("b")?.("2026-12-07T00:30:59.100Z [vite] hmr update /src/App.tsx"), 20);
  const hmr = Date.now();
  assert.equal(await watch.since(["b"], since + 2000, { timeoutMs: 2000, settleMs: 0 }), since + 2100);
  assert.ok(Date.now() - hmr >= RELOAD_QUIET_MS);
  // Its container stopped: the follower ends; the next asking starts one, and one that ends at once is not started in a loop.
  ends.get("a")!();
  const count = starts.length;
  const gone = watch.since(["a"], since + 3000, { timeoutMs: 120, settleMs: 0 });
  setTimeout(() => ends.get("a")!(), 10);
  setTimeout(() => ends.get("a")!(), 30);
  assert.equal(await gone, undefined);
  assert.equal(starts.length, count + 2);
  watch.forget();
});

test("dev mode: rlocal's record of it is a file in its own state in the workspace, read back as written", () => {
  const dir = mkdtempSync(join(tmpdir(), "rlocal-dev-"));
  assert.deepEqual(readDevState(dir), {});
  updateDevState(dir, state => void ((state.set ??= {}).api = { command: "bun dev", at: "t" }));
  updateDevState(dir, state => void ((state.fellBack ??= {}).web = { command: "x", why: "y", at: "t" }));
  assert.deepEqual(readDevState(dir), { set: { api: { command: "bun dev", at: "t" } }, fellBack: { web: { command: "x", why: "y", at: "t" } } });
});

// ---- the daemon's pump: a sync is run as the build in hand ----
test("dev mode: a file the program reads and does not import is not followed by a runtime's own watch form: no reload in 1.5 s and the service is restarted, and said so; a framework's dev server, a test and a README restart nothing", async () => {
  // Which commands: rlocal's own watch forms, whoever chose them; never a framework's dev server or a script.
  for (const command of ["node --watch server.js", "bun --watch run src/index.ts", "deno run --watch main.ts"]) assert.equal(ownWatchForm(command), true, command);
  for (const command of ["npm run dev", "next dev", "vite", "python manage.py runserver", "uvicorn main:app --reload", "node server.js", undefined]) assert.equal(ownWatchForm(command), false, String(command));
  for (const path of ["README.md", "docs/README", "LICENSE", "CHANGELOG.md", "src/app.test.ts", "src/app.spec.js", "test/helpers.js", "src/__tests__/a.js", "tests/fixtures/page.html"]) assert.equal(neverLoaded(path), true, path);
  for (const path of ["index.html", "content/post.md", "templates/home.ejs", "src/index.ts", "data/seed.json", "latest/app.js", "src/contest.js"]) assert.equal(neverLoaded(path), false, path);
  // classifyEdit marks the target from the command the service runs.
  const made = planDev(plan(), devInputs());
  const edit = classifyEdit(["web/index.html", "api/src/index.ts"], made, ".railway");
  assert.deepEqual(edit.targets.map(each => [each.name, each.command, each.own]), [["api", "bun --watch run src/index.ts", true], ["web", "node --watch server.js", true]]);
  // A framework's dev server, or a script: not marked.
  of(made, "web").dev!.command = "npm run dev";
  assert.deepEqual(classifyEdit(["web/index.html"], made, ".railway").targets.map(each => [each.command, each.own]), [["npm run dev", undefined]]);

  // The page: nothing printed in 1.5 s, the service is healthy, and it is restarted.
  const page = fakeDocker({ reloadsAt: {} });
  const went = await syncEdit([target("web", { paths: ["index.html"], command: "node --watch server.js", own: true })], page.deps, { since: () => 1100 });
  assert.deepEqual([went.ok, went.synced.web!.how, went.synced.web!.confirmed, went.notSeen, page.did], [true, "restarted", true, [], ["wait p-web-1 since 1100 settle 0", "restart p-web-1"]]);
  assert.match(went.synced.web!.said, /^restarted: the file is not one the watcher follows \(node --watch server\.js follows the files it imports, and printed nothing in 1\.5 s after the write\)/);
  assert.equal(page.now(), 1000 + 1500, "restarted 1.5 s after the wait began, not after 5 s");
  // A file it does import: its reload is seen, and nothing is restarted.
  const module = fakeDocker({ reloadsAt: { web: 1300 } });
  const seen = await syncEdit([target("web", { paths: ["server.js"], command: "node --watch server.js", own: true })], module.deps, { since: () => 1100 });
  assert.deepEqual([seen.synced.web!.how, module.did], ["reload seen", ["wait p-web-1 since 1100 settle 0"]]);
  // A test and a README under the service: no running service loads them. Nothing restarted; said after the short wait.
  const papers = fakeDocker({ reloadsAt: {} });
  const left = await syncEdit([target("web", { paths: ["README.md", "src/app.test.js"], command: "node --watch server.js", own: true })], papers.deps, { since: () => 1100 });
  assert.deepEqual([left.synced.web!.how, left.synced.web!.confirmed, left.notSeen, papers.did, papers.now()], ["not confirmed", false, ["web"], ["wait p-web-1 since 1100 settle 0"], 1000 + 1500]);
  assert.match(left.synced.web!.said, /printed nothing in 1\.5 s after the write/);
  // Not healthy at the bound and healthy soon after, its line not yet printed (measured: both replicas printed 4.4 s
  // after the write and the answer was "not confirmed"): the line is watched for until 5 s after the write, and the
  // answer is "reload seen" with the reload's own time. Nothing is restarted.
  const tail = fakeDocker({ reloadsAt: {}, healthyAfter: { web: 2700 } });
  const waits: number[] = [];
  const caught = await syncEdit([target("web", { paths: ["server.js"], command: "node --watch server.js", own: true })], { ...tail.deps, outputSince: async (names, sinceMs, options) => (waits.push(options.timeoutMs), waits.length === 1 ? tail.deps.outputSince(names, sinceMs, options) : 5500) }, { since: () => 1100 });
  assert.deepEqual([caught.synced.web!.how, caught.synced.web!.confirmed, caught.synced.web!.printedAfterMs, caught.seen, caught.notSeen, tail.did], ["reload seen", true, 4400, { web: 5500 }, [], ["wait p-web-1 since 1100 settle 0"]]);
  assert.equal(waits[0], 1500);
  assert.ok(waits[1]! >= 1000 && waits[1]! <= 5000 - 1400, `the second watch is what is left of 5 s after the write: ${waits[1]}`);
  // And when the line never comes: "not confirmed", after that watch and not before; still nothing restarted.
  const never = fakeDocker({ reloadsAt: {}, healthyAfter: { web: 2700 } });
  const unseen = await syncEdit([target("web", { paths: ["server.js"], command: "node --watch server.js", own: true })], never.deps, { since: () => 1100 });
  assert.deepEqual([unseen.synced.web!.how, unseen.synced.web!.confirmed, unseen.notSeen, never.did.filter(line => line.startsWith("restart"))], ["not confirmed", false, ["web"], []]);
  assert.ok(never.now() >= 1100 + 5000, `watched until 5 s after the write: ${never.now()}`);
  // One of them beside a file that may be read: restarted.
  const mixed = fakeDocker({ reloadsAt: {} });
  assert.equal((await syncEdit([target("web", { paths: ["README.md", "index.html"], command: "node --watch server.js", own: true })], mixed.deps, { since: () => 1100 })).synced.web!.how, "restarted");
  // A framework's dev server (the platform's rule) keeps its behaviour: five seconds, "not confirmed", nothing restarted.
  const vite = fakeDocker({ reloadsAt: {} });
  const kept = await syncEdit([target("web", { paths: ["index.html"], command: "npm run dev" })], vite.deps, { since: () => 1100 });
  assert.deepEqual([kept.synced.web!.how, vite.did, vite.now()], ["not confirmed", ["wait p-web-1 since 1100 settle 0"], 1000 + 5000]);
  assert.match(kept.synced.web!.said, /printed nothing in 5 s after the write/);
  // A newer edit while the short wait is on: superseded, nothing restarted.
  const aborted = new AbortController();
  const newer = fakeDocker({ reloadsAt: {} });
  const superseded = await syncEdit([target("web", { paths: ["index.html"], command: "node --watch server.js", own: true })], { ...newer.deps, outputSince: async (names, sinceMs, options) => (aborted.abort(), newer.deps.outputSince(names, sinceMs, options)) }, { since: () => 1100, signal: aborted.signal });
  assert.deepEqual([superseded.superseded, newer.did], [true, ["wait p-web-1 since 1100 settle 0"]]);
});

async function daemon(options: { syncMs?: number; classify: (paths: string[]) => "sync" | "build"; fail?: () => boolean; finishes?: boolean; onLive?: (live: { generation: number; kind: string; ms: number; synced?: unknown }) => void }) {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-dev-core-")));
  const root = join(base, "repo");
  mkdirSync(join(root, "api", "src"), { recursive: true });
  writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 0;\n");
  writeFileSync(join(root, "api", "package.json"), "{}\n");
  const did: string[] = [];
  const core = new WorkspaceCore({
    root,
    stateDir: join(base, "state"),
    quietMs: 20,
    build: async () => {
      did.push("build");
      await sleep(30);
      return { ok: true };
    },
    syncEdit: (paths, context) => {
      if (options.classify(paths) !== "sync") return undefined;
      did.push(`sync ${[...paths].sort().join(",")}`);
      return (async () => {
        // As the real one: a newer edit ends the wait at once (unless this sync is one that finishes whatever arrives).
        await Promise.race([sleep(options.syncMs ?? 60), new Promise<void>(resolve => (options.finishes ? undefined : context.signal.aborted ? resolve() : context.signal.addEventListener("abort", () => resolve(), { once: true })))]);
        if (context.signal.aborted && !options.finishes) return { ok: false, superseded: true };
        if (options.fail?.()) return { ok: false, service: "api", lines: ["api's dev server failed after the edit: what it printed since the edit reads as an error", "SyntaxError: Unexpected token"] };
        core.serviceReady("api");
        return { ok: true, synced: { api: { how: "reload seen", confirmed: true, said: "the dev server's own reload was seen in its output after the write, and it is healthy", ms: options.syncMs ?? 60 } } };
      })();
    },
    ...(options.onLive ? { onLive: options.onLive } : {}),
    rebuilds: paths => (paths.some(path => path.startsWith("api/")) ? ["api"] : []),
    services: () => ["api"],
    modes: () => ({ api: { mode: "dev server", chosen: "found: the watch form of its start command (rlocal's rule): bun --watch run src/index.ts", command: "bun --watch run src/index.ts" } }),
  }).start();
  return { root, core, did };
}

test("dev mode in the daemon: an edit inside a mounted service that forces no build builds nothing; the hold and the barrier are released by the reload as by a replace", async () => {
  const { root, core, did } = await daemon({ syncMs: 120, classify: paths => (paths.some(path => path.endsWith("package.json")) ? "build" : "sync") });
  try {
    await core.barrier();
    const builds = core.builds;
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 1;\n");
    const began = Date.now();
    const held = await core.hold("api");
    assert.equal(held.status, 200);
    assert.ok(Date.now() - began >= 80, "held until the reload was seen");
    assert.equal(held.headers["X-Rlocal-Generation"], String(core.workspace.generation), "passed with the edit's generation");
    const waited = await core.barrier();
    assert.deepEqual([waited.applied, waited.buildFailed], [core.workspace.generation, undefined]);
    assert.deepEqual([core.builds, core.syncs, did.at(-1)], [builds, 1, "sync api/src/index.ts"], "no build was started");
    const state = core.state() as { modes: Record<string, { mode: string }>; lastLive: { kind: string; generation: number; synced: Record<string, { how: string }> }; builds: { synced: number } };
    assert.deepEqual([state.modes.api!.mode, state.lastLive.kind, state.lastLive.generation, state.lastLive.synced.api!.how, state.builds.synced], ["dev server", "sync", core.workspace.generation, "reload seen", 1]);
    // A /run after an edit runs on the edit's generation, with no build.
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 2;\n");
    const ran = (await core.handle("/run", { command: "cat api/src/index.ts", in: { workspace: true } })).reply as { ranOn: number; output: string };
    assert.deepEqual([ran.output, ran.ranOn, core.builds], ["export const v = 2;\n", core.workspace.generation, builds]);
    // An edit through the daemon says what its service runs.
    const edited = (await core.handle("/edit", { operations: [{ op: "write", path: "api/src/new.ts", content: "export const v = 3;\n" }] })).reply as { ok?: boolean; modes?: Record<string, string>; rebuilds?: string[] };
    assert.deepEqual([edited.modes, edited.rebuilds], [{ api: "dev server" }, ["api"]], JSON.stringify(edited));
    await core.barrier();
    // A manifest changes: a real build, and the same barrier.
    writeFileSync(join(root, "api", "package.json"), '{"name":"x"}\n');
    await core.barrier();
    assert.deepEqual([core.builds, did.at(-1)], [builds + 1, "build"]);
    assert.equal((core.state() as { lastLive: { kind: string } }).lastLive.kind, "build");
  } finally {
    core.close();
  }
});

test("dev mode in the daemon: a broken save answers the wait with what the dev server said, the hold refuses in words, and the fix clears it with no build", async () => {
  let broken = true;
  const { root, core } = await daemon({ classify: () => "sync", fail: () => broken });
  try {
    await core.barrier();
    const builds = core.builds;
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = ;\n");
    const failed = await core.barrier();
    assert.deepEqual([failed.buildFailed?.service, failed.buildFailed?.lines], ["api", ["api's dev server failed after the edit: what it printed since the edit reads as an error", "SyntaxError: Unexpected token"]]);
    const refused = await core.hold("api", { boundMs: 200 });
    assert.equal(refused.status, 503);
    assert.match(refused.body, /dev server failed after the edit/);
    broken = false;
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 4;\n");
    const fixed = await core.barrier();
    assert.deepEqual([fixed.buildFailed, fixed.applied, core.builds], [undefined, core.workspace.generation, builds]);
    assert.equal((await core.hold("api")).status, 200);
  } finally {
    core.close();
  }
});

test("dev mode in the daemon: a sync that could not be abandoned (an install) is not done again with the edit that arrived meanwhile: the next sync is of the paths changed since", async () => {
  const { root, core, did } = await daemon({ syncMs: 150, classify: () => "sync", finishes: true });
  try {
    await core.barrier();
    await sleep(80);
    const before = did.length;
    writeFileSync(join(root, "api", "package.json"), '{"name":"z"}\n');
    await core.workspace.flush();
    await sleep(40);
    writeFileSync(join(root, "api", "src", "other.ts"), "export const o = 1;\n");
    const waited = await core.barrier();
    assert.equal(waited.applied, core.workspace.generation);
    assert.deepEqual(did.slice(before), ["sync api/package.json", "sync api/src/other.ts"]);
  } finally {
    core.close();
  }
});

test("dev mode in the daemon: an /edit asked with `confirm` answers with how its own generation was made live; a broken save with what the dev server said; an edit that starts a build at once", async () => {
  let broken = false;
  const { core, did } = await daemon({ syncMs: 120, classify: paths => (paths.some(path => path.endsWith("package.json")) ? "build" : "sync"), fail: () => broken });
  type Reply = { ok?: boolean; generation: number; where: { applied: number }; lastLive?: { generation: number; kind: string; synced: Record<string, { how: string }> }; buildFailed?: { service?: string; lines: string[] }; building?: boolean; timedOut?: boolean };
  // Every change to a file that exists carries the hash its last write gave.
  const hashes: Record<string, string> = {};
  const edit = async (path: string, content: string, more: Record<string, unknown> = { confirm: true }) => {
    const reply = (await core.handle("/edit", { operations: [{ op: "write", path, content, ...(hashes[path] ? { hash: hashes[path] } : {}) }], ...more })).reply as Reply & { hashes?: Record<string, string> };
    assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 400));
    Object.assign(hashes, reply.hashes ?? {});
    return reply;
  };
  try {
    await core.barrier();
    // The build this daemon started with has ended: an edit made while a build is in hand is answered at once (below).
    await sleep(80);
    const builds = core.builds;
    let began = Date.now();
    const live = await edit("api/src/live.ts", "export const v = 1;\n");
    assert.ok(Date.now() - began >= 100, "waited for the sync");
    assert.deepEqual([live.ok, live.lastLive?.generation, live.lastLive?.kind, live.lastLive?.synced.api!.how, live.where.applied, live.buildFailed, core.builds], [true, live.generation, "sync", "reload seen", live.generation, undefined, builds], JSON.stringify(live));
    // Not asked: at once, as before, with no record.
    began = Date.now();
    const quick = await edit("api/src/live.ts", "export const v = 2;\n", {});
    assert.ok(quick.lastLive === undefined && quick.where.applied < quick.generation, JSON.stringify(quick));
    await core.barrier();
    // The bound: the sync still running is said, and nothing is claimed.
    const bounded = await edit("api/src/live.ts", "export const v = 3;\n", { confirm: true, waitMs: 20 });
    assert.deepEqual([bounded.timedOut, bounded.lastLive], [true, undefined]);
    await core.barrier();
    // A dev server that broke on the edit: its words, as /wait gives them, and no record of an older edit.
    broken = true;
    const failed = await edit("api/src/live.ts", "export const v = ;\n");
    assert.deepEqual([failed.lastLive, failed.buildFailed?.service, failed.buildFailed?.lines[0]], [undefined, "api", "api's dev server failed after the edit: what it printed since the edit reads as an error"]);
    broken = false;
    assert.equal((await edit("api/src/live.ts", "export const v = 4;\n")).lastLive?.kind, "sync");
    // An edit that starts a build: at once, with no record (the last one is of the edit before).
    began = Date.now();
    const built = await edit("api/pkg/package.json", '{"name":"y"}\n');
    assert.deepEqual([built.building, built.lastLive, did.at(-1)], [true, undefined, "build"], JSON.stringify(built));
    assert.ok(built.where.applied < built.generation);
    await core.barrier();
  } finally {
    core.close();
  }
});

test("dev mode in the daemon: a newer edit supersedes a sync that is still waiting for a reload, and the next one is of every path since", async () => {
  // No timing is assumed (this failed on a loaded machine with a 150 ms sync and a 40 ms sleep: the first sync had
  // not begun when the second file was written, and one sync of both paths is what the daemon rightly made). The
  // second write waits until the first sync has begun, and that sync lasts until it is superseded.
  const { root, core, did } = await daemon({ syncMs: 30_000, classify: () => "sync" });
  try {
    await core.barrier();
    // The build this daemon started with has ended (an edit made while it is in hand waits behind it).
    await sleep(80);
    const before = did.length;
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 5;\n");
    await core.workspace.flush();
    for (let tries = 0; did.length === before && tries < 1000; tries += 1) await sleep(10);
    writeFileSync(join(root, "api", "src", "other.ts"), "export const o = 1;\n");
    const waited = await core.barrier();
    assert.equal(waited.applied, core.workspace.generation);
    assert.ok(core.superseded >= 1, "the sync in hand was abandoned");
    assert.deepEqual([did[before], did.at(-1)], ["sync api/src/index.ts", "sync api/src/index.ts,api/src/other.ts"]);
  } finally {
    core.close();
  }
});

test("the daemon's /dev: asked with no service it says the modes; a daemon given no dev mode says so; nothing is set under a seal", async () => {
  const { core } = await daemon({ classify: () => "sync" });
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const asked: unknown[] = [];
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-dev-set-")));
  mkdirSync(join(base, "repo"));
  const setting = new WorkspaceCore({ root: join(base, "repo"), stateDir: join(base, "state"), quietMs: 20, build: async () => ({ ok: true }), setDev: async body => (asked.push(body), { ok: true, service: body.service }), modes: () => ({ api: { mode: "restarts on edit", chosen: "no dev command was found for it" } }) }).start();
  try {
    assert.equal((await core.handle("/dev", { service: "api", command: "bun dev" })).status, 404);
    const listed = (await setting.handle("/dev", {})).reply as { modes: Record<string, { mode: string }> };
    assert.equal(listed.modes.api!.mode, "restarts on edit");
    const set = await setting.handle("/dev", { service: "api", command: " bun dev " });
    assert.deepEqual([set.status, (set.reply as { ok: boolean }).ok, asked], [200, true, [{ service: "api", command: "bun dev" }]]);
    await setting.handle("/dev", { service: "api", forbid: true });
    await setting.handle("/dev", { service: "api", clear: true });
    assert.deepEqual(asked.slice(1), [{ service: "api", forbid: true }, { service: "api", clear: true }]);
  } finally {
    core.close();
    setting.close();
  }
});

// ---- the production gate: dev mode is live, never verified ----

async function gated(options: { promoteFails?: boolean; isolation?: boolean; promoteNotHealthy?: boolean; promoteMs?: number; checkMs?: number; quietMs?: number; buildMs?: number } = {}) {
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-gate-")));
  const root = join(base, "repo");
  mkdirSync(join(root, "api", "src"), { recursive: true });
  writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 0;\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  const did: string[] = [];
  // The service is on its dev server throughout: nothing here ever changes that. What a check probes is the
  // production set, when one is up beside it.
  const mode = "dev server";
  /** The production set that is up: which start it was, or 0. */
  const set = { up: 0, starts: 0, changed: undefined as string | undefined };
  const builds: Array<{ signal: AbortSignal }> = [];
  const core = new WorkspaceCore({
    root,
    stateDir: join(base, "state"),
    quietMs: 20,
    build: async () => (did.push("build"), { ok: true }),
    syncEdit: () => (did.push("sync"), Promise.resolve({ ok: true, synced: {} })),
    rebuilds: paths => (paths.some(path => path.startsWith("api/")) ? ["api"] : []),
    services: () => ["api"],
    modes: () => ({ api: { mode, chosen: "…", image: "rlocal/p-api:base" } }),
    promote: async ({ signal }) => {
      did.push("promote");
      if (options.promoteMs) await sleep(options.promoteMs);
      if (signal.aborted) return { ok: false, ms: 5, services: {}, superseded: true };
      if (options.promoteFails) return { ok: false, ms: 5, services: {}, service: "api", lines: ["error: build failed"] };
      set.up = set.starts += 1;
      // Started, and one service is not healthy: the set stays up for the check that asked.
      if (options.promoteNotHealthy) return { ok: false, ms: 5, services: { api: { image: "rlocal/p-api:prod1", built: true } }, service: "api", notHealthy: "api", lines: ["api did not come up healthy on its production image in 300 s"] };
      return { ok: true, ms: 5, services: { api: { image: `rlocal/p-api:prod${set.up}`, built: true } }, set: { project: "p-v", shared: { db: "p-db-1" } } };
    },
    beside: {
      down: async () => (did.push("set down"), void (set.up = 0)),
      now: async () => (set.up ? { containers: [`v-api-${set.up}`], stores: { db: "dev-db" }, images: { api: `rlocal/p-api:prod${set.up}` } } : undefined),
      changed: async () => set.changed,
    },
    productionBuild: async context => {
      builds.push(context);
      did.push("production build");
      await sleep(options.buildMs ?? 60);
      return context.signal.aborted ? { ok: false, superseded: true } : { ok: true, built: ["api"] };
    },
    productionQuiet: () => ({ ms: options.quietMs ?? 0, why: "a test" }),
    stopServices: async () => (did.push("stop"), { ok: true }),
    startServices: async () => ({ ok: true }),
    check: async asked => {
      // Asked for isolation alone (a set that could not be started): no service is probed.
      if (asked?.groups) {
        did.push(`asked for ${asked.groups.join(",")} alone`);
        return options.isolation ? { passed: 1, failed: 0, results: [{ group: "Isolation", ok: true, subject: "api", what: "DATABASE_URL", target: "db.railway.internal", detail: "api references db, which is off in this slice" }] } : { passed: 0, failed: 0, results: [] };
      }
      did.push(`check on ${set.up ? "the production set" : "the dev servers"}`);
      if (options.checkMs) await sleep(options.checkMs);
      return { passed: 1, failed: 0, results: [], ...(set.up ? { production: { project: "p-v", said: ["db: shared with the dev servers"] } } : {}) };
    },
  }).start();
  return { root, core, did, builds, set, mode: () => (core.state() as { modes: Record<string, { mode: string }> }).modes.api!.mode };
}

type Gate = { verified?: { generation: number; images?: Record<string, string>; production?: { containers: string[]; stores: Record<string, string> } }; lastCheckFailed?: { failures?: string[] }; production: { generation?: number; live: number; building?: number; byItself: boolean; builds: number; superseded: number; setsEnded?: number; set?: { generation: number; project?: string; shared?: Record<string, string> }; lastPromotion?: { ok: boolean; why: string; superseded?: boolean } } };
const edit = (root: string, value: number) => writeFileSync(join(root, "api", "src", "index.ts"), `export const v = ${value};\n`);

test("the production gate: a set whose service is not healthy is still checked (isolation and references are reported beside it), the check fails with that sentence first, nothing is verified, and the set is taken down", async () => {
  const { root, core, did, set } = await gated({ promoteNotHealthy: true });
  try {
    edit(root, 1);
    await core.barrier();
    const reply = (await core.handle("/run", { check: true })).reply as { check: { passed: number; failed: number; failures?: string[]; production?: unknown }; promotion?: { ok: boolean; notHealthy?: string } };
    assert.deepEqual([reply.promotion?.ok, reply.promotion?.notHealthy], [false, "api"]);
    assert.equal(did.includes("check on the production set"), true, "the check's probes ran on the set that is up");
    assert.equal(reply.check.passed, 1, "and what they found is reported, not dropped");
    assert.equal(reply.check.failed, 1);
    assert.match(reply.check.failures![0]!, /^api did not come up healthy on its production image: the rest of the production set was checked beside it/);
    const state = core.state() as Gate;
    assert.equal(state.verified, undefined, "nothing is verified by it");
    assert.match(state.lastCheckFailed?.failures?.[0] ?? "", /did not come up healthy/);
    for (let tries = 0; set.up && tries < 100; tries += 1) await sleep(10);
    assert.equal(set.up, 0, "the set is taken down when the check ends");
  } finally {
    core.close();
  }
});

test("the production gate: when the plan this daemon goes by changes (another slice was applied), the set of the plan before is taken down and the next check starts one, at the same generation", async () => {
  const { root, core, did, set } = await gated();
  try {
    edit(root, 1);
    await core.barrier();
    await core.handle("/run", { check: true });
    assert.equal(set.up, 1);
    core.planChanged();
    for (let tries = 0; set.up && tries < 100; tries += 1) await sleep(10);
    assert.equal(set.up, 0, "the set of the plan before is gone");
    const promotions = did.filter(each => each === "promote").length;
    const again = (await core.handle("/run", { check: true })).reply as { check: { fromRecord?: true } };
    assert.equal(again.check.fromRecord, undefined, "the record of the plan before does not answer for this one");
    assert.equal(did.filter(each => each === "promote").length, promotions + 1, "a new set was started");
    // With no set up, a changed plan ends nothing.
    const bare = await gated();
    bare.core.planChanged();
    assert.equal(bare.did.includes("set down"), false);
    bare.core.close();
  } finally {
    core.close();
  }
});

test("the production gate: a check changes no mode: the production set is started beside the dev servers, the check probes it, and verified names it", async () => {
  const { root, core, did, set, mode } = await gated();
  try {
    edit(root, 1);
    await core.barrier();
    assert.equal((core.state() as Gate).verified, undefined, "live is not verified");
    const reply = (await core.handle("/run", { check: true })).reply as { check: { passed: number; fromRecord?: true; production?: { said: string[] } }; promotion?: { ok: boolean; services: Record<string, { image: string; built: boolean }> } };
    assert.deepEqual(did.slice(-2), ["promote", "check on the production set"], "the check ran on the production set");
    assert.deepEqual([reply.check.passed, reply.promotion?.ok, reply.promotion?.services], [1, true, { api: { image: "rlocal/p-api:prod1", built: true } }]);
    assert.deepEqual(reply.check.production?.said, ["db: shared with the dev servers"], "the result says what was shared");
    // No mode changed and nothing was applied: the dev server is what it was.
    assert.equal(mode(), "dev server");
    assert.equal(did.includes("build"), false);
    const state = core.state() as Gate;
    // Verified names what it was of: the production images, the set's containers, the stores it shared.
    assert.deepEqual([state.verified?.generation, state.verified?.images, state.verified?.production], [core.workspace.generation, { api: "rlocal/p-api:prod1" }, { containers: ["v-api-1"], stores: { db: "dev-db" } }]);
    assert.deepEqual([state.production.generation, state.production.lastPromotion?.why, state.production.set?.generation, state.production.set?.shared], [core.workspace.generation, "a check", core.workspace.generation, { db: "p-db-1" }]);
    assert.equal(set.up, 1, "the set stays up, so that a check asked again is answered from the record");
  } finally {
    core.close();
  }
});

test("the production gate: the record repeats while the set is up and as it was; an edit after a check causes no apply and takes the set down after its own sync, without waiting for it", async () => {
  const { root, core, did, set } = await gated();
  try {
    await core.barrier();
    await core.handle("/run", { check: true });
    // Asked again, nothing changed and the set still up: the record answers. No start, no probe.
    const again = (await core.handle("/run", { check: true })).reply as { check: { fromRecord?: true }; promotion?: unknown };
    assert.deepEqual([again.check.fromRecord, again.promotion, did.filter(step => step === "promote").length, did.filter(step => step.startsWith("check")).length], [true, undefined, 1, 1]);
    // A container of the set ended, or a store it shared is another container: a real run, on the set as it is.
    set.changed = "p-v-api-1 ended at 10:00:00";
    const changed = (await core.handle("/run", { check: true })).reply as { check: { fromRecord?: true } };
    assert.deepEqual([changed.check.fromRecord, did.at(-1)], [undefined, "check on the production set"]);
    set.changed = undefined;
    // The next edit is an edit: a sync, never an apply. The set is of the generation before and is taken down.
    const before = did.length;
    edit(root, 2);
    await core.barrier();
    assert.deepEqual(did.slice(before).filter(step => step !== "set down"), ["sync"], "the first edit after a check is a sync: no build, no apply, no switch of modes");
    await sleep(20);
    assert.deepEqual([did.slice(before), set.up, (core.state() as Gate).production.set, (core.state() as Gate).production.setsEnded], [["sync", "set down"], 0, undefined, 1]);
    // And the record no longer answers: a check now starts the set of this generation.
    const after = (await core.handle("/run", { check: true })).reply as { check: { fromRecord?: true }; promotion?: { ok: boolean } };
    assert.deepEqual([after.check.fromRecord, after.promotion?.ok, did.slice(-2), set.up], [undefined, true, ["promote", "check on the production set"], 2]);
    assert.equal((core.state() as Gate).verified?.images?.api, "rlocal/p-api:prod2");
  } finally {
    core.close();
  }
});

test("the production gate: a start that fails verifies nothing and leaves no set up; no probe ever runs on a dev server in its place", async () => {
  const failing = await gated({ promoteFails: true });
  try {
    await failing.core.barrier();
    const reply = (await failing.core.handle("/run", { check: true })).reply as { check: { passed: number; failed: number; failures: string[] }; promotion: { ok: boolean } };
    assert.deepEqual([reply.check.passed, reply.check.failed, reply.promotion.ok], [0, 1, false]);
    assert.deepEqual(reply.check.failures, ["the production image of this generation could not be built or started (api): nothing was checked", "error: build failed"]);
    assert.equal(failing.did.some(step => step.startsWith("check")), false, "no probe ran");
    await sleep(10);
    // (The isolation group, asked alone after the failed start, probes no service: the test after this one.)
    assert.equal(failing.did.filter(step => !step.startsWith("asked for")).at(-1), "set down", "what was left of the set that failed is taken down");
    const state = failing.core.state() as Gate;
    assert.deepEqual([state.verified, Boolean(state.lastCheckFailed), state.production.set], [undefined, true, undefined]);
  } finally {
    failing.core.close();
  }
});

test("the production gate: a set that could not be started still says what does not depend on it: the isolation rows of what is running, after the failing start rows; the check fails and nothing is verified", async () => {
  const failing = await gated({ promoteFails: true, isolation: true });
  try {
    await failing.core.barrier();
    const reply = (await failing.core.handle("/run", { check: true })).reply as { check: { passed: number; failed: number; failures: string[]; results: Array<{ group: string; ok: boolean; subject: string; target: string; detail: string }> } };
    assert.deepEqual([reply.check.passed, reply.check.failed], [1, 1]);
    assert.equal(reply.check.failures[0], "the production image of this generation could not be built or started (api): its services were not checked (isolation was, on what is running)");
    assert.deepEqual(reply.check.results.map(row => [row.group, row.ok, row.subject, row.target]), [["Health", false, "production", "the production set"], ["Health", false, "production", "the production set"], ["Isolation", true, "api", "db.railway.internal"]]);
    assert.deepEqual(failing.did.filter(step => /check|alone/.test(step)), ["asked for Isolation alone"], "no service was probed on a dev server");
    const state = failing.core.state() as Gate;
    assert.deepEqual([state.verified, Boolean(state.lastCheckFailed)], [undefined, true]);
  } finally {
    failing.core.close();
  }
});

test("the production gate: a pass does not stand when the generation moved: an edit while the set is started supersedes it, and an edit while the probes run withdraws the pass", async () => {
  // While the image is built or the set started: stopped, nothing probed, "ask again".
  const starting = await gated({ promoteMs: 150 });
  try {
    await starting.core.barrier();
    const asked = starting.core.handle("/run", { check: true });
    while (!starting.did.includes("promote")) await sleep(5);
    edit(starting.root, 5);
    const reply = (await asked).reply as { check: { failed: number; failures: string[] }; promotion: { ok: boolean; superseded?: boolean } };
    assert.deepEqual([reply.check.failed, reply.promotion.ok, reply.promotion.superseded], [1, false, true]);
    assert.match(reply.check.failures[0]!, /^superseded by an edit: generation \d+ arrived while the production image of generation \d+ was being built or started\. Ask again$/);
    assert.equal(starting.did.some(step => step.startsWith("check")), false);
    await starting.core.barrier();
    await sleep(10);
    assert.deepEqual([(starting.core.state() as Gate).verified, starting.set.up, starting.did.includes("build")], [undefined, 0, false]);
    // Asked again: the set of the tree as it is now, and a pass.
    const again = (await starting.core.handle("/run", { check: true })).reply as { check: { passed: number; failed: number } };
    assert.deepEqual([again.check.passed, again.check.failed, (starting.core.state() as Gate).verified?.generation], [1, 0, starting.core.workspace.generation]);
  } finally {
    starting.core.close();
  }
  // While the probes run: they pass, of a tree that is no longer the tree.
  const probing = await gated({ checkMs: 150 });
  try {
    await probing.core.barrier();
    const asked = probing.core.handle("/run", { check: true });
    while (!probing.did.some(step => step.startsWith("check"))) await sleep(5);
    edit(probing.root, 6);
    const reply = (await asked).reply as { check: { passed: number } };
    assert.equal(reply.check.passed, 1);
    const state = probing.core.state() as Gate;
    assert.equal(state.verified, undefined);
    assert.match(state.lastCheckFailed!.failures![0]!, /the tree changed while it ran \(superseded by an edit: ask again\)/);
    await probing.core.barrier();
    await sleep(10);
    assert.equal(probing.set.up, 0, "the set never outlives its generation");
  } finally {
    probing.core.close();
  }
});

test("the production gate: a seal does not promote and does not build; a set that is up is taken down before anything is stopped", async () => {
  const bare = await gated();
  try {
    await bare.core.barrier();
    const sealed = await bare.core.seal({ kind: "stop" });
    assert.equal(sealed.ok, true);
    assert.deepEqual(bare.did.filter(step => step !== "sync"), ["stop"], "no promotion, no build, no set to take down");
    assert.equal(bare.mode(), "dev server");
  } finally {
    bare.core.close();
  }
  const { core, did, set } = await gated();
  try {
    await core.barrier();
    await core.handle("/run", { check: true });
    const sealed = await core.seal({ kind: "stop" });
    assert.equal(sealed.ok, true);
    assert.deepEqual(did.filter(step => step === "promote" || step === "set down" || step === "stop"), ["promote", "set down", "stop"]);
    assert.ok(sealed.steps!.some(step => step.step === "the production set beside the dev servers taken down"));
    assert.deepEqual([set.up, (core.state() as Gate).production.set], [0, undefined]);
  } finally {
    core.close();
  }
});

test("the production gate: the production image is built by itself only after edits go quiet, one at a time, and a newer edit supersedes it", async () => {
  const { root, core, did, builds } = await gated({ quietMs: 400, buildMs: 500 });
  try {
    await core.barrier();
    // Whatever the start itself left to build is built and over.
    await sleep(1100);
    const base = builds.length;
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 1;\n");
    await core.barrier();
    assert.equal(builds.length, base, "not while edits are fresh");
    await sleep(600);
    assert.equal(builds.length, base + 1, "after the quiet period");
    assert.equal((core.state() as Gate).production.building, core.workspace.generation);
    // A newer edit while it builds: the build is told to stop, and the quiet period starts again.
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 2;\n");
    await core.barrier();
    assert.equal(builds[base]!.signal.aborted, true);
    // Stopped at the edit, and no longer said to be building from that moment, while its process is still ending.
    assert.equal((core.state() as Gate).production.building, undefined);
    // A stopped image build is not built once more: both retries in src/build.ts are for a build nothing stopped,
    // and each can itself be stopped (found live: the retry by tag ran to its end beside seven edits).
    const build = readFileSync(join(import.meta.dirname, "..", "src", "build.ts"), "utf8");
    assert.equal((build.match(/if \(code !== 0 && !options\.abort\?\.aborted && /g) ?? []).length, 2);
    assert.equal((build.match(/await run\("docker", args, \{ \.\.\.process\.env, \.\.\.env \}, log(?:, seen, scan|, undefined, undefined), options\.abort\)/g) ?? []).length, 4);
    await sleep(1300);
    const state = core.state() as Gate;
    assert.deepEqual([builds.length, state.production.superseded >= 1, state.production.generation, state.production.live, state.production.building], [base + 2, true, core.workspace.generation, core.workspace.generation, undefined]);
    assert.equal(did.includes("promote"), false, "nothing was started on it: built, not switched");
    // Built already and nothing new: not built again.
    await sleep(600);
    assert.equal(builds.length, base + 2);
  } finally {
    core.close();
  }
});

test("the production gate: a superseded build that is still ending when the quiet period is over does not leave the newer tree unbuilt", async () => {
  // Found live: the build takes longer to stop than the quiet period; the timer fired while it was in hand and nothing asked again.
  const { root, core, builds } = await gated({ quietMs: 100, buildMs: 800 });
  try {
    await core.barrier();
    await sleep(1200);
    const base = builds.length;
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 1;\n");
    await core.barrier();
    await sleep(300);
    assert.equal(builds.length, base + 1);
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 2;\n");
    await core.barrier();
    await sleep(2200);
    const state = core.state() as Gate;
    assert.deepEqual([builds.length, state.production.generation, state.production.building], [base + 2, core.workspace.generation, undefined]);
  } finally {
    core.close();
  }
});

test("the production gate: which machines build the production image by themselves", () => {
  assert.deepEqual([productionQuiet({}, 1).ms, productionQuiet({}, 2).ms, productionQuiet({}, 8).ms], [0, 10_000, 10_000]);
  assert.match(productionQuiet({}, 1).why, /a build beside a dev server would slow its reloads, so the production image is built when a check asks for it$/);
  assert.doesNotMatch(productionQuiet({ RLOCAL_PRODUCTION_BUILD: "check" }, 8).why, /fork|save/);
  assert.equal(productionQuiet({ RLOCAL_PRODUCTION_BUILD: "background", RLOCAL_PRODUCTION_QUIET_MS: "2500" }, 1).ms, 2500);
  assert.equal(productionQuiet({ RLOCAL_PRODUCTION_BUILD: "check" }, 8).ms, 0);
});

test("dev mode: the order: set by a request, launch's dev command when it reloads by itself, rlocal's watch form of the declared start, launch's dev command that does not reload (restarted on an edit), the start command restarted on an edit; no launch, no second rule set", () => {
  const withDev = (dev: string, framework?: string): LaunchSaid => ({ ok: true, service: { name: "api", dir: ".", runtimes: [], language: "javascript", ...(framework ? { framework } : {}), packageManager: "npm", start: "npm run start", dev, env: [], detectedBy: ["package"] } });
  try {
    // launch's dev command reloads by itself: it is first, and rlocal's watch form is the second candidate.
    launches["/project/api"] = withDev("npm run dev", "next");
    const next = planDev(plan(), devInputs());
    assert.deepEqual([of(next, "api").mode, of(next, "api").dev?.command, of(next, "api").dev?.reload], ["dev server", "npm run dev", "on-request"]);
    assert.equal(of(next, "api").modeChosen, "found: launch's dev command (framework next) (launch): npm run dev");
    assert.deepEqual(of(next, "api").devFound!.candidates.map(each => [each.command, each.by, each.chosen]), [["npm run dev", "launch", true], ["bun --watch run src/index.ts", "ours", undefined]]);
    // Set by a request: before both.
    const set = planDev(plan(), devInputs({ set: { api: { command: "bun --hot src/index.ts" } } }));
    assert.deepEqual(of(set, "api").devFound!.candidates.map(each => [each.command, each.by, each.chosen]), [["bun --hot src/index.ts", "request", true], ["npm run dev", "launch", undefined], ["bun --watch run src/index.ts", "ours", undefined]]);
    // launch's dev command does not reload (it runs the entry point): rlocal's watch form is preferred to it.
    launches["/project/api"] = withDev("python main.py");
    const plain = planDev(plan(), devInputs());
    assert.deepEqual(of(plain, "api").devFound!.candidates.map(each => [each.command, each.reload, each.chosen]), [["bun --watch run src/index.ts", "watches", true], ["python main.py", "none", undefined]]);
    // No watch form (the start command is a script): launch's command runs on the mounted tree and is restarted on an edit.
    const script = planDev(plan({ api: { build: { context: "/project/api", builder: "railpack", tag: "t", startCommand: "./run.sh" } as never } }), devInputs());
    assert.deepEqual([of(script, "api").mode, of(script, "api").dev?.command, of(script, "api").dev?.reload], ["restarts on edit", "python main.py", "none"]);
    assert.match(of(script, "api").modeChosen!, /^found: launch's dev command \(launch\): python main\.py; it does not reload by itself, so it is restarted on an edit$/);
    // launch is not there, or failed: no second rule set. The watch form if there is one, else the start command restarted on an edit; the reason is said once.
    launches["/project/api"] = { ok: false, reason: "launch v0.3.2 is not installed here, so only rlocal's own watch form was looked for" };
    const absent = planDev(plan(), devInputs());
    assert.deepEqual([of(absent, "api").mode, of(absent, "api").dev?.command, of(absent, "api").devFound!.launch, of(absent, "api").devFound!.launchSaid], ["dev server", "bun --watch run src/index.ts", undefined, "launch v0.3.2 is not installed here, so only rlocal's own watch form was looked for"]);
    assert.match(of(absent, "api").modeChosen!, /^found: bun's own watch form .+: bun --watch run src\/index\.ts; launch v0\.3\.2 is not installed here, so only rlocal's own watch form was looked for$/);
    const neither = planDev(plan({ api: { build: { context: "/project/api", builder: "railpack", tag: "t", startCommand: "./run.sh" } as never } }), devInputs());
    assert.deepEqual([of(neither, "api").mode, of(neither, "api").dev?.command], ["restarts on edit", undefined]);
    assert.match(of(neither, "api").modeChosen!, /^no dev command was found for it: .+; launch v0\.3\.2 is not installed here/);
    assert.equal(of(absent, "web").devFound!.launchSaid, undefined, "the other service's answer is its own");
  } finally {
    delete launches["/project/api"];
  }
});

test("dev mode: /state's modes carry what the detection found: launch's whole answer, every candidate with its rule, the chosen one, and for each one tried why it was given up", () => {
  const dir = mkdtempSync(join(tmpdir(), "rlocal-dev-found-"));
  try {
    const inputs = (state: DevState) => devInputs(state);
    const fresh = modesOf(planDev(plan(), inputs({})), {});
    // launch's whole answer for the service's root, the declared start command, and the candidates.
    assert.deepEqual([fresh.api!.found!.launch, fresh.api!.found!.launchSaid, fresh.api!.found!.start], [(quietLaunch("api") as { service: unknown }).service, undefined, "bun run src/index.ts"]);
    assert.deepEqual(fresh.api!.found!.candidates, [{ command: "bun --watch run src/index.ts", reload: "watches", rule: "bun's own watch form of the start command (bun run src/index.ts)", by: "ours", chosen: true }]);
    assert.equal(fresh.db, undefined);
    // Tried and given up: recorded with the port, the exit code and its last lines; the mode's reason is the same sentence.
    const why = "dev command `bun --watch run src/index.ts` did not answer on port 3000 (its container exited); restarting on edit instead";
    const state = recordRejected(dir, "api", { command: "bun --watch run src/index.ts", why, at: "2026-12-07T00:00:00.000Z", port: 3000, exitCode: 1, lines: ["error: Cannot find module"] });
    const fell = modesOf(planDev(plan(), inputs(state)), state);
    assert.equal(fell.api!.mode, "restarts on edit");
    assert.ok(fell.api!.chosen.startsWith(why));
    assert.deepEqual(fell.api!.found!.candidates, [{ command: "bun --watch run src/index.ts", reload: "watches", rule: "bun's own watch form of the start command (bun run src/index.ts)", by: "ours", rejected: { why, at: "2026-12-07T00:00:00.000Z", port: 3000, exitCode: 1, lines: ["error: Cannot find module"] } }]);
    // A command set by a request is the first candidate and the chosen one; the one given up before is still said.
    const set = { ...state, set: { api: { command: "bun --hot src/index.ts" } } };
    assert.deepEqual(modesOf(planDev(plan(), inputs(set)), set).api!.found!.candidates.map(each => [each.command, each.by, each.chosen, Boolean(each.rejected)]), [["bun --hot src/index.ts", "request", true, false], ["bun --watch run src/index.ts", "ours", undefined, true]]);
    // The same command given up twice is one row, the later; six at most.
    for (let n = 0; n < 8; n += 1) recordRejected(dir, "api", { command: `try ${n}`, why: "no", at: "t" });
    assert.deepEqual(readDevState(dir).rejected!.api!.map(row => row.command), ["try 2", "try 3", "try 4", "try 5", "try 6", "try 7"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dev mode: one clock: a line Docker stamped 50 ms BEFORE the write (Docker Desktop's VM runs behind this machine) is the edit's evidence when it reaches the daemon after the write; what a restarted service prints is read from Docker's own start time", async () => {
  const feeds = new Map<string, (line: string) => void>();
  const starts: string[] = [];
  const last = "2026-12-07T03:16:32.496813472Z";
  const make = () =>
    new OutputWatch(
      (name, from, onLine) => {
        starts.push(`${name} ${from}`);
        feeds.set(name, onLine);
        return () => void feeds.delete(name);
      },
      async () => undefined,
      async () => last,
    );
  /** A time of this machine, as Docker would write it had its clock been `behind` ms behind. */
  const stamped = (ms: number, behind: number) => new Date(ms - behind).toISOString().replace("Z", "000000Z");
  const error = 'error: Expected ")" but found ";"';

  // As it was (the stamp against this machine's clock): the error is taken as older than the edit, and never seen.
  const byStamp = make();
  const wrote = Date.now();
  setTimeout(() => feeds.get("api")?.(`${stamped(Date.now(), 50)} ${error}`), 20);
  assert.equal(await byStamp.since(["api"], wrote, { timeoutMs: RELOAD_QUIET_MS + 150, settleMs: 0 }), undefined);

  // Armed from the last line Docker has, in Docker's own words; that line, given again, is not held.
  const watch = make();
  await watch.arm(["api"]);
  assert.equal(starts.at(-1), `api ${last}`);
  feeds.get("api")!(`${last} api 68df listening on 8080`);
  // A line that reached the daemon before the write is not the write's, even stamped after it (a VM that runs ahead).
  feeds.get("api")!(`${stamped(Date.now(), -5000)} warning: printed before the save`);
  await new Promise(resolve => setTimeout(resolve, 15));
  const written = Date.now();
  setTimeout(() => feeds.get("api")?.(`${stamped(Date.now(), 50)} ${error}`), 20);
  setTimeout(() => feeds.get("api")?.(`${stamped(Date.now(), 50)}     at /app/src/index.ts:514:110`), 21);
  const seen = await watch.since(["api"], written, { timeoutMs: 3000, settleMs: 0, arrival: true });
  assert.ok(seen !== undefined && seen >= written && seen <= Date.now(), "the answer is when the line arrived, on this machine's clock");
  assert.deepEqual(watch.arrivedSince(["api"], written), [error, "    at /app/src/index.ts:514:110"]);
  assert.equal(readsAsBroken(watch.arrivedSince(["api"], written)), true);
  assert.equal(starts.length, 2, "armed once: the asking started no follower");
  // Nothing arrived since a later write: no evidence, whatever the stamps say.
  assert.equal(await watch.since(["api"], Date.now() + 1, { timeoutMs: 60, settleMs: 0, arrival: true }), undefined);

  // A restart: followed from the time Docker started the container, before `arm` returns; and syncEdit reads what
  // the service printed from the time the restart gives, not from one taken after it returned.
  watch.forget(["api"]);
  void watch.arm(["api"], "2026-12-07T03:17:48.107898959Z");
  assert.equal(starts.at(-1), "api 2026-12-07T03:17:48.107898959Z");
  const docker = fakeDocker({ reloadsAt: { api: undefined } });
  const asked: number[] = [];
  let up = false;
  const outcome = await syncEdit(
    [target("api", { reload: "none" })],
    {
      ...docker.deps,
      healthy: async () => up,
      restart: async () => ({ ok: true, at: 777 }),
      broken: async (_names, since) => {
        asked.push(since);
        up = true;
        return undefined;
      },
    },
    { since: () => 1100 },
  );
  assert.equal(outcome.ok, true);
  assert.deepEqual([...new Set(asked)], [777]);
});

test("rlocal status says each service's mode: /state's own three terms and the sentence that says why, a failed dev server first (rlocal up promises status says which)", () => {
  const rows = modeRows({
    web: { mode: "dev server", chosen: "found: node's own watch form of the start command (node server.js) (rlocal's rule): node --watch server.js" },
    api: { mode: "dev server", chosen: "found: bun's own watch form of the start command (bun run src/index.ts) (rlocal's rule): bun --watch run src/index.ts", failed: { at: "2026-12-07T03:23:48.738Z", lines: ['error: Expected ")" but found ";"'] } },
    worker: { mode: "restarts on edit", chosen: "found: a Python main file (main.py) (the platform's rule): python main.py; it does not reload by itself, so it is restarted on an edit" },
    unfurl: { mode: "production image", chosen: "it runs an image that is not built from this workspace" },
  });
  assert.deepEqual(rows.map(row => row.slice(0, 2)), [["web", "dev server"], ["api", "dev server"], ["worker", "restarts on edit"], ["unfurl", "production image"]]);
  assert.equal(rows[0]![2], "found: node's own watch form of the start command (node server.js) (rlocal's rule): node --watch server.js");
  assert.equal(rows[1]![2], "FAILED after an edit at 2026-12-07T03:23:48.738Z (rlocal logs api); found: bun's own watch form of the start command (bun run src/index.ts) (rlocal's rule): bun --watch run src/index.ts");
  assert.equal(rows[3]![2], "it runs an image that is not built from this workspace");
  // What a failed server printed is not repeated in status (it may hold a value): rlocal logs has it.
  assert.ok(!rows.flat().join("\n").includes("Expected"));
  // The line `up` ends with still says where to look.
  assert.match(readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8"), /rlocal status says which/);
  assert.match(readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8"), /heading\("How an edit reaches each service"\)/);
});

test("dev mode: a dev command on trial is given up when it exits, when it has printed an error and does not answer, or after 30 s; never at the service's start bound", () => {
  assert.equal(devTrialVerdict({ crashed: 1, exitCode: 127, runningMs: 0 }), "its dev command exited 127");
  assert.equal(devTrialVerdict({ crashed: 0, runningMs: 4000, brokenMs: 2100 }), "its dev command printed an error and does not answer");
  assert.equal(devTrialVerdict({ crashed: 0, runningMs: 4000, brokenMs: 900 }), undefined, "an error it may recover from (a warning, a retry) is given two seconds");
  assert.equal(devTrialVerdict({ crashed: 0, runningMs: 29_000 }), undefined);
  assert.equal(devTrialVerdict({ crashed: 0, runningMs: 30_000 }), "its dev command did not answer in 30 s");
  assert.equal(devTrialVerdict({ crashed: 0, runningMs: 6000 }, 5000), "its dev command did not answer in 5 s");
});

test("dev mode: a manifest or lockfile change runs the service's install in its dev containers and restarts them; a Dockerfile or another build input is still a build; an install that fails is a build after all", async () => {
  // The form that can run where the source is read-only: the lockfile is left unwritten; a service that runs on bun installs with bun.
  assert.equal(installInPlace("npm install"), "npm install --no-package-lock --no-audit --no-fund");
  assert.equal(installInPlace("npm ci", "node --watch server.js"), "npm install --no-package-lock --no-audit --no-fund");
  assert.equal(installInPlace("npm install", "bun --watch run src/index.ts"), "bun install --no-save");
  assert.equal(installInPlace("pnpm install --frozen-lockfile"), "pnpm install --no-lockfile --store-dir node_modules/.pnpm-store --config.confirmModulesPurge=false");
  assert.equal(installInPlace("bun install"), "bun install --no-save");
  // yarn's form (classic) has run in a dev container. pnpm's first form did not (EROFS: it opens a temporary file in
  // the read-only project directory when no store is named): its store is named, inside node_modules.
  assert.equal(installInPlace("pnpm i"), "pnpm install --no-lockfile --store-dir node_modules/.pnpm-store --config.confirmModulesPurge=false");
  assert.equal(installInPlace("yarn install --frozen-lockfile"), "yarn install --no-lockfile --non-interactive");
  assert.equal(installInPlace("yarn"), "yarn install --no-lockfile --non-interactive");
  assert.equal(installInPlace("poetry install"), undefined, "a form not known to work in place is a real build");
  assert.equal(installInPlace("pip install -r requirements.txt"), "pip install -r requirements.txt");
  for (const other of [undefined, "", "bundle install", "pip install -r requirements.txt && make", "go mod download"]) assert.equal(installInPlace(other), undefined, String(other));
  for (const path of ["package.json", "bun.lock", "packages/a/package.json", "requirements-dev.txt"]) assert.equal(dependencyManifest(path), true, path);
  for (const path of ["Dockerfile", "railpack.json", ".nvmrc", "pyproject.toml", "go.mod", "src/package.json.ts"]) assert.equal(dependencyManifest(path), false, path);
  // Another manager's lockfile is not installed with this one's form: the edit is a build (and detection is made anew by it).
  assert.deepEqual(otherManagersLockfile("pnpm-lock.yaml", "npm install --no-package-lock --no-audit --no-fund"), { lockfile: "pnpm", installs: "npm" });
  assert.deepEqual(otherManagersLockfile("packages/a/yarn.lock", "pnpm install --no-lockfile"), { lockfile: "yarn", installs: "pnpm" });
  for (const [path, install] of [["package-lock.json", "npm install --no-package-lock"], ["yarn.lock", "yarn install --no-lockfile"], ["package.json", "npm install"], ["pnpm-lock.yaml", undefined], ["package-lock.json", "bun install --no-save"], ["src/index.ts", "npm install"]] as const) assert.equal(otherManagersLockfile(path, install), undefined, `${path} with ${install}`);
  assert.deepEqual([lockfileNamed("apps/web/pnpm-lock.yaml"), lockfileNamed("package.json"), lockfileNamed("bun.lockb")], ["pnpm-lock.yaml", undefined, "bun.lockb"]);

  // The plan: launch's install, in that form, on the dev spec; never for a Dockerfile's service.
  const withInstall = (context: string): LaunchSaid => ({ ok: true, service: { name: "x", dir: ".", runtimes: [], install: "npm install", start: "npm run start", env: [], detectedBy: [] } });
  launches["/project/api"] = withInstall("api");
  launches["/project/web"] = withInstall("web");
  try {
    const made = planDev(plan(), devInputs({}, { installInPlace }));
    assert.deepEqual([of(made, "api").dev?.install, of(made, "web").dev?.install], ["bun install --no-save", "npm install --no-package-lock --no-audit --no-fund"]);
    assert.equal(of(made, "api").devFound && "install" in of(made, "api").devFound!, false, "the found object keeps launch's own answer; the form is the dev spec's");
    const docker = planDev(plan({ api: { build: { context: "/project/api", builder: "dockerfile", tag: "t", startCommand: "bun run src/index.ts" } as never } }), devInputs({}, { installInPlace }));
    assert.equal(of(docker, "api").dev?.install, undefined);

    // The edit's class: a manifest is a sync with the install; with a source file beside it, one target; a Dockerfile, or a manifest where no install is known, a build.
    const manifest = classifyEdit(["api/package.json", "api/src/index.ts"], made, ".railway");
    assert.deepEqual([manifest.kind, manifest.targets.map(target => [target.key, target.paths, target.install])], ["sync", [["api", ["package.json", "src/index.ts"], "bun install --no-save"]]]);
    assert.equal(classifyEdit(["api/src/index.ts"], made, ".railway").targets[0]!.install, undefined);
    assert.equal(classifyEdit(["api/package.json", "api/Dockerfile"], made, ".railway").kind, "build");
    // Another manager's lockfile, where the service installs with npm: a build, and why.
    const npmMade = { ...made, services: made.services.map(service => (service.key === "api" && service.dev ? { ...service, dev: { ...service.dev, install: "npm install --no-package-lock --no-audit --no-fund" } } : service)) };
    const switched = classifyEdit(["api/package.json", "api/pnpm-lock.yaml"], npmMade, ".railway");
    assert.deepEqual([switched.kind, switched.why], ["build", "api/pnpm-lock.yaml is pnpm's lockfile and api was built with npm: its image is built with pnpm, which the dev container does not have"]);
    assert.equal(classifyEdit(["api/package.json", "api/package-lock.json"], npmMade, ".railway").kind, "sync");
    assert.equal(classifyEdit(["api/.nvmrc"], made, ".railway").kind, "build");
    assert.equal(classifyEdit(["api/package.json"], docker, ".railway").kind, "build");
  } finally {
    delete launches["/project/api"];
    delete launches["/project/web"];
  }

  // Making it live: the install in the service's containers, then a restart, then healthy; said as what it is.
  const fake = fakeDocker({ healthyAfter: { api: 400 } });
  const ran: string[] = [];
  const live = await syncEdit([target("api", { paths: ["package.json"], install: "bun install --no-save" })], { ...fake.deps, install: async (key, names, command) => (ran.push(`${key} ${names.join(",")} ${command}`), { ok: true, lines: [] }) }, { since: () => 1100 });
  // Prose that no source file of the service names: answered at once as "not loaded", nothing waited for or restarted.
  const prose = fakeDocker();
  const note = await syncEdit([target("api", { paths: ["NOTES.md"], command: "bun --watch run src/index.ts", own: true })], { ...prose.deps, named: async () => false }, { since: () => 1100 });
  assert.deepEqual([note.ok, note.synced.api!.how, note.synced.api!.confirmed, prose.did], [true, "not loaded", false, []]);
  assert.equal(note.synced.api!.said, "not loaded: no running service loads NOTES.md (not a file api's runtime imports, and no source file of api names it); nothing was waited for or restarted");
  // Named by a source file, not known, a file with code beside it, or a text file a server may serve: as before.
  for (const [paths, named] of [[["NOTES.md"], true], [["NOTES.md"], undefined], [["NOTES.md", "src/index.ts"], false], [["robots.txt"], false]] as const) {
    const other = fakeDocker({ reloadsAt: { api: 1300 } });
    const ran = await syncEdit([target("api", { paths: [...paths] })], { ...other.deps, named: async () => named }, { since: () => 1100 });
    assert.equal(ran.synced.api!.how, "reload seen", JSON.stringify([paths, named]));
  }
  assert.deepEqual(["a/NOTES.md", "x.MD", "docs/a.rst", "robots.txt", "a.mdx", "src/index.ts", "README"].map(cannotImport), [true, true, true, false, false, false, false]);
  // The first reload after a start is slow: until one has been seen, a runtime's own watch form gets the long wait
  // and is not restarted at 1.5 s. Once seen, the short wait; a restart forgets it.
  const reloads = new Set<string>();
  // A reload printed 2.2 s after the write: inside the long wait, outside the short one.
  const bounded = (fake: ReturnType<typeof fakeDocker>): SyncDeps => ({ ...fake.deps, outputSince: async (names, sinceMs, options) => (sinceMs + options.timeoutMs >= 3300 ? fake.deps.outputSince(names, sinceMs, options) : undefined) });
  const firstly = fakeDocker({ reloadsAt: { api: 3300 } });
  const first = await syncEdit([target("api", { command: "bun --watch run src/index.ts", own: true })], bounded(firstly), { since: () => 1100, reloads });
  assert.deepEqual([first.synced.api!.how, first.synced.api!.printedAfterMs, reloads.has("api"), firstly.did.some(step => step.startsWith("restart"))], ["reload seen", 2200, true, false]);
  const secondly = fakeDocker({ reloadsAt: { api: 3300 } });
  const second = await syncEdit([target("api", { command: "bun --watch run src/index.ts", own: true })], bounded(secondly), { since: () => 1100, reloads });
  assert.deepEqual([second.synced.api!.how, reloads.has("api")], ["restarted", false]);
  // What is being done is said as it begins, for /state while it runs, and cleared when the service is done.
  const steps: string[] = [];
  await syncEdit([target("api", { paths: ["package.json", "migrations/3.sql"], preDeploy: true, install: "bun install --no-save" })], { ...fakeDocker().deps, install: async () => ({ ok: true, lines: [] }) }, { since: () => 1100, onStep: (key, what) => void steps.push(`${key}: ${what}`) });
  assert.deepEqual(steps, ["api: running the pre-deploy command", "api: installing dependencies in the dev container", "api: undefined"]);
  steps.length = 0;
  await syncEdit([target("api")], fakeDocker({ reloadsAt: { api: 1300 } }).deps, { since: () => 1100, onStep: (key, what) => void steps.push(`${key}: ${what}`) });
  assert.deepEqual(steps, ["api: waiting for the dev server to reload", "api: undefined"]);
  assert.deepEqual([live.ok, live.synced.api!.how, live.synced.api!.confirmed, live.synced.api!.said, ran, fake.did], [true, "installed", true, "dependencies installed in the dev container; the production image is rebuilt before a check", ["api p-api-1 bun install --no-save"], ["restart p-api-1"]]);
  // The service has a lockfile and the edit did not change it: said at the edit, in one sentence, and named.
  const behind = fakeDocker();
  const stale = await syncEdit([target("api", { paths: ["package.json"], install: "yarn install --no-lockfile --non-interactive" })], { ...behind.deps, install: async () => ({ ok: true, lines: [] }), lockfile: async () => "yarn.lock" }, { since: () => 1100 });
  assert.deepEqual([stale.synced.api!.how, stale.synced.api!.lockfileNotChanged], ["installed", "yarn.lock"]);
  assert.equal(stale.synced.api!.said, "dependencies installed in the dev container; the production image is rebuilt before a check. yarn.lock was not changed by this edit: if the edit changed the dependencies, the image's build, which installs from the lockfile as it is (frozen), will refuse it, as production's would. Update yarn.lock in the same tree");
  // The lockfile changed with the manifest, or the service has none: nothing is added.
  for (const [paths, lockfile] of [[["package.json", "yarn.lock"], "yarn.lock"], [["package.json"], undefined]] as const) {
    const kept = await syncEdit([target("api", { paths: [...paths], install: "yarn install --no-lockfile --non-interactive" })], { ...fakeDocker().deps, install: async () => ({ ok: true, lines: [] }), lockfile: async () => lockfile }, { since: () => 1100 });
    assert.deepEqual([kept.synced.api!.said, kept.synced.api!.lockfileNotChanged], ["dependencies installed in the dev container; the production image is rebuilt before a check", undefined]);
  }
  // The install fails: nothing is restarted, and the edit is a build after all, with the reason.
  const failing = fakeDocker();
  const failed = await syncEdit([target("api", { paths: ["package.json"], install: "bun install --no-save" })], { ...failing.deps, install: async () => ({ ok: false, lines: ["it exited 1 in p-api-1"] }) }, { since: () => 1100 });
  assert.deepEqual([failed.buildInstead, failed.synced, failing.did], ["api: `bun install --no-save` did not succeed in its dev container (it exited 1 in p-api-1), so its image is built", {}, []]);
  // It installs and the service does not come back: the edit's failure, with its lines.
  const broken = fakeDocker({ broken: { api: "what it printed since the edit reads as an error" } });
  const down = await syncEdit([target("api", { paths: ["package.json"], install: "bun install --no-save" })], { ...broken.deps, install: async () => ({ ok: true, lines: [] }) }, { since: () => 1100 });
  assert.deepEqual([down.ok, down.service, down.lines![0]], [false, "api", "api failed after its dependencies were installed: what it printed since the edit reads as an error"]);
});

test("dev mode: the file rendered in the modes it was applied in differs in nothing from what was applied (rlocal plan after an up says no changes)", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "rlocal-plan-modes-"));
  try {
    const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
    const fresh = () => planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: key => `secret-for-${key}`, overrides: {}, resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2 });
    const image = () => ({ dir: "/app", entries: ["node_modules/", "package.json"] });
    // What `rlocal up` applies: the plan with each service's mode decided, rendered.
    const applied = render(annotateDev(fresh(), stateDir, "dev", image), "/state").compose.services;
    const mounted = Object.entries(appliedModes(applied)).filter(([, mode]) => mode === "dev").map(([key]) => key);
    assert.ok(mounted.length >= 2, "the demo has services that run under a dev command");
    // The fault: the file rendered with no mode decided reads as a change to every mounted service.
    const bare = diffApplied(applied, render(fresh(), "/state").compose.services).filter(change => change.kind !== "same");
    for (const key of mounted) assert.ok(bare.some(change => change.service === key), `${key} reads as changed`);
    // Rendered in the applied modes, nothing differs.
    const next = fresh();
    modesApplied(next, stateDir, appliedModes(applied), image);
    assert.deepEqual(diffApplied(applied, render(next, "/state").compose.services).filter(change => change.kind !== "same"), []);
    // And a change to the file still shows: one replica fewer on a mounted service.
    const scaled = fresh();
    const target = scaled.services.find(service => service.replicas > 1)!;
    target.replicas = 1;
    modesApplied(scaled, stateDir, appliedModes(applied), image);
    assert.deepEqual(diffApplied(applied, render(scaled, "/state").compose.services).filter(change => change.kind !== "same").map(change => change.service), [target.key]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("the events file has a line for an edit made live with no build: sync, its generation, the services, how each was confirmed, how long; the feed's reader takes it for no step of an up", async () => {
  const { editLiveEvent } = await import("../src/progress.ts");
  const { eventsProgress } = await import("../src/state-feed.ts");
  // The daemon tells of each generation made live: a sync with what was synced, a build as a build.
  const lives: Array<{ generation: number; kind: string; ms: number; synced?: unknown }> = [];
  const { root, core } = await daemon({ classify: paths => (paths.some(path => path.endsWith("package.json")) ? "build" : "sync"), onLive: live => lives.push(live) });
  try {
    await core.barrier();
    lives.length = 0;
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 7;\n");
    await core.barrier();
    const synced = lives.filter(live => live.kind === "sync");
    assert.deepEqual(synced.map(live => live.generation), [core.workspace.generation]);
    const event = editLiveEvent(synced[0] as never);
    assert.deepEqual([event.stage, event.kind, event.generation, event.services, event.synced, event.confirmed], ["edit-live", "sync", core.workspace.generation, ["api"], { api: { how: "reload seen", confirmed: true, ms: 60 } }, true]);
    assert.ok(event.ms >= 50 && event.ms < 30_000);
    writeFileSync(join(root, "api", "package.json"), '{"name":"y"}\n');
    await core.barrier();
    assert.deepEqual([lives.at(-1)!.kind, lives.at(-1)!.generation, lives.filter(live => live.kind === "sync").length], ["build", core.workspace.generation, 1]);
  } finally {
    core.close();
  }
  // One service restarted and one not confirmed: the event says each, and that not all of it was confirmed.
  const mixed = editLiveEvent({ generation: 9, ms: 1812.4, synced: { web: { how: "restarted", confirmed: true, ms: 1800.2 }, api: { how: "not confirmed", confirmed: false, ms: 1500 } } });
  assert.deepEqual([mixed.services, mixed.confirmed, mixed.ms, mixed.synced.web], [["web", "api"], false, 1812, { how: "restarted", confirmed: true, ms: 1800 }]);
  // After the lines of an up, whatever run id the daemon writes it under, it changes nothing of what the up said.
  const line = (event: object) => JSON.stringify({ v: 1, ts: "2026-01-01T00:00:00.000Z", project: "p", ...event });
  const up = [line({ run: "a", seq: 1, stage: "up-start" }), line({ run: "a", seq: 2, stage: "ready", service: "api", ms: 5 }), line({ run: "a", seq: 3, stage: "up-end", ok: true })].join("\n");
  const before = eventsProgress(up);
  const after = eventsProgress(`${up}\n${line({ run: "", seq: 4, ...mixed })}\n`);
  assert.deepEqual(after, before);
  assert.equal(after.services.api?.stage, "ready");
});

// The plan the daemon classifies edits against is the one last applied, whoever asked for it (src/applied-plan.ts).
// `load` here stands for src/load.ts as far as these rules go: it plans with the flags it is given and counts its calls.
function planLoader() {
  const calls: Options[] = [];
  let fail: string | undefined;
  const load = async (flags: Options) => {
    calls.push(flags);
    if (fail) throw new Error(fail);
    const all = ["api", "web", "worker"];
    const only = flags.slice?.only;
    return { services: only ? all.filter(name => only.includes(name)) : all, built: flags.slice?.tree ?? [], trees: flags.treeDirs ?? {} };
  };
  return { load, calls, failWith: (message?: string) => void (fail = message) };
}

test("the daemon's plan follows up: an up that plans differently (a slice, a tree) hands its plan to the running daemon, which replaces its own without restarting and says so; a later up that names no slice replaces that one", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "rlocal-applied-"));
  try {
    const started: Options = { environment: "local", maxReplicas: 2, cwd: "/project", instance: "mine" };
    const { load, calls, failWith } = planLoader();
    // The daemon as the first `up` started it: the whole project, nothing recorded yet.
    const daemon = new DaemonPlan(stateDir, started, load);
    await daemon.start();
    assert.deepEqual(daemon.current.services, ["api", "web", "worker"]);
    assert.equal(daemon.inUse, undefined, "no up has recorded a plan: /state says nothing of one");

    // `rlocal up --only api --tree api --tree-dir api=apps/api --from-environment p/e`: applied, recorded, handed over.
    const up: Options = { ...started, slice: { only: ["api"], tree: ["api"] }, treeDirs: { api: "apps/api" }, fromEnvironment: "p/e", retryImages: true, refresh: true };
    const record = writeAppliedPlan(stateDir, planOptions(up), "2026-12-06T05:00:00.000Z");
    assert.deepEqual(record.options, { environment: "local", maxReplicas: 2, slice: { only: ["api"], tree: ["api"] }, treeDirs: { api: "apps/api" }, fromEnvironment: "p/e" }, "what decides the plan, and nothing of where or how the up ran");
    await daemon.adopt();
    assert.deepEqual(daemon.current, { services: ["api"], built: ["api"], trees: { api: "apps/api" } }, "the daemon's plan is the one that was applied");
    assert.deepEqual(daemon.flags.slice, { only: ["api"], tree: ["api"] }, "and its own applies plan with the same slice from here");
    assert.equal(daemon.flags.fromEnvironment, undefined, "the environment is not read anew: load remembers what the up read");
    assert.equal(daemon.flags.retryImages, undefined);
    assert.equal(daemon.flags.instance, "mine");
    assert.equal(daemon.inUse?.how, "up");
    assert.equal(daemon.inUse?.appliedAt, "2026-12-06T05:00:00.000Z");
    assert.deepEqual(daemon.inUse?.options.slice, { only: ["api"], tree: ["api"] }, "/state names what the plan in use was applied with");

    // A plan that does not load replaces nothing.
    writeAppliedPlan(stateDir, planOptions({ ...started, slice: { only: ["web"] } }));
    failWith("the definition does not evaluate");
    await assert.rejects(daemon.adopt(), /does not evaluate/);
    assert.deepEqual(daemon.current.services, ["api"]);
    assert.deepEqual(daemon.flags.slice, { only: ["api"], tree: ["api"] });
    failWith(undefined);

    // An `up` that names no slice: the daemon names none either from here (what load remembers decides, as for that up).
    writeAppliedPlan(stateDir, planOptions(started));
    await daemon.adopt();
    assert.equal(daemon.flags.slice, undefined);
    assert.deepEqual(daemon.flags, started);
    assert.deepEqual(daemon.current.services, ["api", "web", "worker"]);
    assert.equal(calls.length, 4, "one load at the start and one for each plan handed over: none between");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("the daemon's plan follows up: a daemon started after an up that planned differently starts from the plan that up applied, read from rlocal's state; an unreadable record is no record", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "rlocal-applied-"));
  try {
    // What ensureServer starts a daemon with (reapplyArgs): the file, the environment's name, the replica bound.
    const started: Options = { environment: "local", maxReplicas: 2, cwd: "/project" };
    writeAppliedPlan(stateDir, planOptions({ ...started, slice: { only: ["api", "web"], tree: ["api"] }, treeDirs: { api: "apps/api" }, startTimeout: 90 }), "2026-12-06T05:10:00.000Z");
    assert.deepEqual(readAppliedPlan(stateDir)?.options.slice, { only: ["api", "web"], tree: ["api"] });

    const { load, calls } = planLoader();
    const daemon = new DaemonPlan(stateDir, started, load);
    await daemon.start();
    assert.deepEqual(daemon.current, { services: ["api", "web"], built: ["api"], trees: { api: "apps/api" } });
    assert.equal(daemon.flags.startTimeout, 90);
    assert.equal(daemon.inUse?.how, "start");
    assert.equal(daemon.inUse?.appliedAt, "2026-12-06T05:10:00.000Z");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.slice, { only: ["api", "web"], tree: ["api"] });

    writeFileSync(join(stateDir, APPLIED_PLAN_FILE), "{ not json");
    assert.equal(readAppliedPlan(stateDir), undefined);
    assert.deepEqual(withAppliedPlan(started, readAppliedPlan(stateDir)), started);
    const next = new DaemonPlan(stateDir, started, load);
    await next.start();
    assert.deepEqual(next.current.services, ["api", "web", "worker"]);
    assert.equal(next.inUse, undefined);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("the daemon's plan follows up: the plan is taken at once, not from behind the daemon's queue, where an apply of its own waits for the lock the asking up still holds (the up would never end); and once more after that apply", async () => {
  // The `up` holds the apply lock until it ends, and it does not end before the daemon has answered /plan.
  let releaseLock = (): void => {};
  const lock = new Promise<void>(resolve => (releaseLock = resolve));
  const order: string[] = [];
  // The daemon's queue: an apply of its own, which waits for that lock.
  const queue = Promise.resolve().then(async () => {
    order.push("daemon's apply waits for the lock");
    await lock;
    order.push("daemon's apply ran");
  });
  const take = async (): Promise<void> => void order.push("plan taken");
  const handed = handOver(take, queue);
  const answered = await Promise.race([handed.answered.then(() => true), sleep(500).then(() => false)]);
  assert.equal(answered, true, "the up is answered while the daemon's apply still waits for the up's lock");
  assert.deepEqual(order, ["plan taken", "daemon's apply waits for the lock"]);
  // The up ends and lets the lock go: the daemon's apply runs, and the plan is taken again after it.
  releaseLock();
  await handed.queue;
  assert.deepEqual(order, ["plan taken", "daemon's apply waits for the lock", "daemon's apply ran", "plan taken"]);

  // A plan that does not load is said to the up and leaves the queue working.
  const failing = handOver(async () => {
    throw new Error("does not load");
  }, Promise.resolve());
  await assert.rejects(failing.answered, /does not load/);
  await failing.queue;
});
