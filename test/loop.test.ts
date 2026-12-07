// The edit -> rebuild -> redeploy -> healthy loop: the pure rules it runs on. Each behaviour-preserving claim of the
// fast path (same image, same pre-deploy semantics, nothing skipped that an edit could have touched) has its test here.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT_MARK, SERVER_FILE, askServer, serverStateDir, socketPath } from "../src/apply-client.ts";
import { RAILPACK_VERSION, frontendDigest, frontendRef } from "../src/build.ts";
import { settledKeys } from "../src/compose.ts";
import { parseContainerEvent } from "../src/docker.ts";
import type { Container } from "../src/docker.ts";
import { wentLive } from "../src/watch.ts";
import { scratchDir } from "./temp.ts";

const row = (service: string, overrides: Partial<Container> = {}): Container => ({ id: `${service}-1`, service, name: `p-${service}-1`, state: "running", health: "healthy", exitCode: 0, root: "/p", ...overrides });
const same = (service: string) => ({ service, kind: "same" });

test("an apply leaves a service alone only when its definition is the one applied and every replica is up and not failing", () => {
  const services = { db: {}, api: {}, "api-predeploy": {}, web: {}, "railway-router": {} };
  const replicas = (key: string) => (key === "api" ? 2 : 1);
  const all = [row("db"), row("api"), row("api", { id: "api-2" }), row("web"), row("railway-router", { health: "" })];
  const changes = [same("db"), { service: "api", kind: "change" }, { service: "api-predeploy", kind: "change" }, same("web"), same("railway-router")];

  // The edit changed api: db, web and the router are left alone; api and its pre-deploy step are not.
  const settled = settledKeys(changes, all, services, replicas);
  assert.deepEqual([...settled.keys].sort(), ["db", "railway-router", "web"]);
  assert.equal(settled.structural, false);

  // The same definition is not enough: a replica missing, stopped, restarting, still starting or unhealthy goes to Compose.
  const web = (overrides: Partial<Container>) => settledKeys(changes, [row("db"), row("web", overrides)], services, replicas).keys.has("web");
  assert.equal(web({ state: "exited" }), false);
  assert.equal(web({ state: "restarting" }), false);
  assert.equal(web({ health: "starting" }), false);
  assert.equal(web({ health: "unhealthy" }), false);
  assert.equal(settledKeys([same("api")], [row("api")], services, replicas).keys.has("api"), false, "one of two replicas");
  assert.equal(settledKeys([same("api")], [row("api"), row("api", { id: "api-2" }), row("api", { id: "api-3" })], services, replicas).keys.has("api"), false, "a replica too many");

  // A service that came or went, or a container of no service in the file: Compose is handed everything.
  assert.equal(settledKeys([...changes, { service: "old", kind: "remove" }], all, services, replicas).structural, true);
  assert.equal(settledKeys([...changes, { service: "new", kind: "add" }], all, services, replicas).structural, true);
  assert.equal(settledKeys(changes, [...all, row("orphan")], services, replicas).structural, true);

  // A person's `rlocal up` gives no changes: nothing is settled, everything goes to Compose as it always did.
  assert.deepEqual(settledKeys([], all, services, replicas), { keys: new Set(), structural: true });
});

test("the Railpack frontend is asked for by digest only when re-applying, only for this version, and it is the digest BuildKit resolved", () => {
  const digest = `sha256:${"ab".repeat(32)}`;
  const tag = `ghcr.io/railwayapp/railpack-frontend:v${RAILPACK_VERSION}`;
  const log = `#1 resolve image config for docker-image://${tag}\n#1 DONE 0.5s\n\n#2 docker-image://${tag}@${digest}\n#2 CACHED\n`;
  assert.equal(frontendDigest(log), digest);
  assert.equal(frontendDigest("#1 resolve image config for docker-image://docker.io/docker/dockerfile:1@sha256:" + "cd".repeat(32)), undefined, "another frontend's digest is not ours");
  assert.equal(frontendRef({ version: RAILPACK_VERSION, digest }, true), `${tag}@${digest}`);
  // Same image either way: the reference still names the release tag, and adds only the digest that tag resolved to.
  assert.ok(frontendRef({ version: RAILPACK_VERSION, digest }, true).startsWith(tag));
  assert.equal(frontendRef({ version: RAILPACK_VERSION, digest }, false), tag, "a person's up asks by tag");
  assert.equal(frontendRef({ version: "0.0.1", digest }, true), tag, "a digest kept for another version is not used");
  assert.equal(frontendRef({ version: RAILPACK_VERSION, digest: "latest" }, true), tag);
  assert.equal(frontendRef(undefined, true), tag);
});

test("Docker's events are read as what happened to which service's container", () => {
  const die = parseContainerEvent(JSON.stringify({ Type: "container", Action: "die", Actor: { ID: "0123456789abcdef", Attributes: { "com.docker.compose.service": "api", name: "p-api-1", exitCode: "1" } }, timeNano: 1796503316105000000 }));
  assert.deepEqual(die, { action: "die", service: "api", name: "p-api-1", id: "0123456789ab", exitCode: 1, at: 1796503316105 });
  assert.equal(parseContainerEvent(JSON.stringify({ Action: "health_status: healthy", Actor: { ID: "ab", Attributes: { "com.docker.compose.service": "api", name: "p-api-1" } }, timeNano: 1e15 }))?.action, "health_status: healthy");
  assert.equal(parseContainerEvent(JSON.stringify({ Action: "exec_start: /bin/sh -c x", Actor: { ID: "ab", Attributes: {} } })), undefined, "the healthcheck's own execs are not events to act on");
  assert.equal(parseContainerEvent("not json"), undefined);
});

test("the follower calls an edit applied when the apply says it is live, not before", () => {
  assert.equal(wentLive('  ✓  api  railpack  built in 2.1s\n'), false);
  assert.equal(wentLive('  @applied {"kind":"source","added":[],"removed":[],"rebuilt":["api"],"restarted":[]}\n'), false, "the summary line is still to come");
  assert.equal(wentLive('  @applied {"kind":"source","added":[],"removed":[],"rebuilt":["api"],"restarted":[]}\n  ✓  live in 3.2s: api (rebuilt from changed source)\n'), true);
  assert.equal(wentLive('  @applied {"kind":"none","added":[],"removed":[],"rebuilt":[],"restarted":[]}\n  ✓  nothing to replace (0.4s)\n'), true);
  assert.equal(wentLive("  ✓  live in 3.2s: api\n"), false, "an up that was not a re-apply");
});

test("asking a project's apply server: its output as it comes, its exit status, and nothing at all when there is no server", async () => {
  const stateDir = join(scratchDir("rlocal-apply-"), ".railway", "local");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(stateDir, { recursive: true });
  assert.equal(await askServer(stateDir), undefined, "no record: nothing was asked");
  const socket = socketPath(stateDir);
  assert.ok(socket.length < 100, "a Unix socket's path is short whatever the project's is");
  let asked: unknown;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => (body += chunk));
    request.on("end", () => {
      asked = JSON.parse(body);
      if ((asked as { args: string[] }).args.includes("--environment")) return void response.writeHead(412).end();
      response.writeHead(200);
      response.write("  @applied {}\n");
      response.end(`\n${EXIT_MARK}3\n`);
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  try {
    writeFileSync(join(stateDir, SERVER_FILE), JSON.stringify({ pid: process.pid, socket, stamp: "x", startedAt: new Date().toISOString(), args: [], instance: "" }));
    assert.equal(serverStateDir(join(stateDir, "..", "..")), stateDir);
    let text = "";
    assert.equal(await askServer(stateDir, { args: [], instance: "i", env: { RLOCAL_START_TIMEOUT_SCALE: "2" }, onText: chunk => (text += chunk) }), 3);
    assert.ok(text.includes("@applied"));
    assert.deepEqual(asked, { args: [], instance: "i", env: { RLOCAL_START_TIMEOUT_SCALE: "2" } });
    // A server that applies with other arguments declines: the caller runs the apply itself.
    assert.equal(await askServer(stateDir, { args: ["--environment", "staging"] }), undefined);
  } finally {
    server.close();
  }
  // The record outlived its server: nothing answers, nothing was applied, the caller runs the apply itself.
  assert.equal(await askServer(stateDir), undefined);
});

test("the follower calls an edit failed when the apply says so, with its reasons and without the marks", async () => {
  const { failedLine, failureOf, wentWrong } = await import("../src/watch.ts");
  const output = `  ✓  web  railpack  no change\n  ✗  api        crashed on start\n    error: boom\n\n  rlocal logs api   for the full log\n  ${failedLine()}\n`;
  assert.equal(wentWrong(output), true);
  assert.equal(wentWrong("  ✗  api        crashed on start\n"), false, "the reasons are still being printed");
  assert.equal(wentLive(output), false);
  assert.equal(failureOf(`${output}\n@exit 1\n`), "  ✗  api        crashed on start\n    error: boom\n  rlocal logs api   for the full log");
});

test("check's probes are tried at the same time and each still gets its own verdict; the isolation probe still tries every address and name", async () => {
  const { PROBE_IMAGE, connectScript, connectVerdicts, isolationScript } = await import("../src/check.ts");
  const { IMAGES } = await import("../src/compose.ts");
  // No image is pulled to check: the probes run in the router's image, which a project that is up has.
  assert.equal(PROBE_IMAGE, IMAGES.router);
  const targets = [{ host: "db.railway.internal", port: 5432 }, { host: "storage.railway.internal", port: 7070 }, { host: "bad host; rm -rf /", port: 1 }];
  const script = connectScript(targets);
  assert.equal((script.match(/nc -z -w 3 /g) ?? []).length, 2, "one connection per well-formed target");
  assert.ok(!script.includes("rm -rf"), "a host that is not a host is never put in a shell");
  assert.ok(script.trimEnd().endsWith("wait"), "the probe waits for every connection it started");
  assert.deepEqual(connectVerdicts(3, "__ok|0\n__no|1\n__no|2\n").map(verdict => verdict.ok), [true, false, false]);
  // A probe container that never ran says so for every target, with Docker's own reason; silence is never a pass.
  assert.deepEqual(connectVerdicts(2, "", "network not found"), [{ ok: false, detail: "network not found" }, { ok: false, detail: "network not found" }]);
  assert.deepEqual(connectVerdicts(2, "__ok|1\n"), [{ ok: false, detail: "could not connect" }, { ok: true, detail: "resolved and connected" }]);

  const probes = [{ name: "api", address: "10.1.2.3", port: 8080 }, { name: "db", address: "fd12::5", port: 5432 }];
  const isolation = isolationScript(probes, ["unfurl.railway.internal"]);
  for (const probe of probes) assert.equal(isolation.split(`nc -z -w 1 ${probe.address} ${probe.port}`).length - 1, 2, `${probe.name} is tried, twice, a second each`);
  assert.ok(isolation.includes("ping -c 1 -W 1 unfurl.railway.internal"));
  // "done" is printed only after every probe has ended: a verdict of "refused" is never given for one still in flight.
  assert.match(isolation, /wait; echo __isolation_done$/);
});

test("check --groups names groups exactly; an unknown one is refused, never a smaller check passed off as the whole", async () => {
  const { CHECK_GROUPS, parseGroups } = await import("../src/check.ts");
  assert.deepEqual(parseGroups("isolation"), ["Isolation"]);
  assert.deepEqual(parseGroups("Health, reference,health"), ["Health", "Reference"]);
  assert.deepEqual(CHECK_GROUPS, ["Reference", "Route", "Health", "Isolation"]);
  assert.throws(() => parseGroups("isolaton"), /got isolaton/);
  assert.throws(() => parseGroups(""), /--groups takes/);
});

test("the feed says what each running container really has mounted: a fork is a directory that is its own filesystem", async () => {
  const { mountsOf } = await import("../src/state-feed.ts");
  const lines = [
    `db|/launchpad-db-1|${JSON.stringify([{ Type: "bind", Source: "/mnt/db-volume", Destination: "/var/lib/postgresql/data" }])}`,
    `cache|/launchpad-cache-1|${JSON.stringify([{ Type: "volume", Name: "launchpad_cache-volume", Source: "/var/lib/docker/volumes/launchpad_cache-volume/_data", Destination: "/bitnami" }])}`,
    `api|/launchpad-api-1|${JSON.stringify([{ Type: "bind", Source: "/work/uploads", Destination: "/uploads" }])}`,
    `railway-router|/launchpad-railway-router-1|${JSON.stringify([{ Type: "bind", Source: "/work/launchpad/.railway/local/router", Destination: "/etc/caddy" }])}`,
    `railway-cron|/launchpad-railway-cron-1|${JSON.stringify([{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" }])}`,
    "web|/launchpad-web-1|null",
    "not a line",
  ].join("\n");
  const mounts = mountsOf(lines, path => (path.startsWith("/mnt/db-volume") ? { mountPoint: "/mnt/db-volume", filesystem: "ext4" } : undefined), "/work/launchpad/.railway/local");
  assert.deepEqual(mounts, [
    { service: "api", container: "launchpad-api-1", mountPath: "/uploads", kind: "directory", source: "/work/uploads" },
    { service: "cache", container: "launchpad-cache-1", mountPath: "/bitnami", kind: "volume", source: "launchpad_cache-volume" },
    { service: "db", container: "launchpad-db-1", mountPath: "/var/lib/postgresql/data", kind: "fork", source: "/mnt/db-volume", sandboxMountPath: "/mnt/db-volume", filesystem: "ext4" },
  ]);
});

test("a file .dockerignore keeps out of the build context is not a build input; everything else is, and a doubt means rebuild", async () => {
  const { contextExcludes } = await import("../src/build.ts");
  const left = contextExcludes("# comment\nmigrations/pending\n*.md\ndocs/**/*.txt\n/tmp/\nsrc/*.test.ts\n", ["Dockerfile"]);
  // Left out of the image: no rebuild for these.
  for (const path of ["migrations/pending/x.sql", "migrations/pending", "README.md", "docs/a/b/notes.txt", "docs/notes.txt", "tmp/cache/blob", "src/a.test.ts"]) assert.equal(left(path), true, path);
  // In the image: a change to any of these is a change to the build.
  for (const path of ["migrations/001_init.sql", "src/index.ts", "src/deep/a.test.ts", "src/README.md", "docs/readme", "package.json", ".dockerignore", "Dockerfile", "tmpfile", "migrations/pending2/x.sql"]) assert.equal(left(path), false, path);
  // Docker anchors patterns at the context root: `*.md` is not "any .md at any depth".
  assert.equal(left("apps/README.md"), false);
  // An exception makes the file more than this reads: nothing is treated as left out.
  const withException = contextExcludes("migrations\n!migrations/001_init.sql\n");
  assert.equal(withException("migrations/pending/x.sql"), false);
  assert.equal(contextExcludes(undefined)("anything"), false);
  assert.equal(contextExcludes("")("anything"), false);
});

test("a project with no Railway file still has a root, a lock and a scope: what the follower needs to follow it", async () => {
  const { mkdirSync } = await import("node:fs");
  const { applyLock, contextsOf, followingHere, projectRoot } = await import("../src/watch.ts");
  const { affectsStack, classifyPaths } = await import("../src/sync.ts");
  const root = scratchDir("rlocal-nofile-");
  // Nothing of rlocal's here yet: no root, and the lock is nothing.
  assert.equal(projectRoot(join(root, "apps", "api")), undefined);
  // Linked to an environment (src/link.ts keeps its record under .railway/local): that directory is the root, from anywhere inside.
  mkdirSync(join(root, ".railway", "local"), { recursive: true });
  mkdirSync(join(root, "apps", "api"), { recursive: true });
  const { realpathSync, existsSync } = await import("node:fs");
  assert.equal(realpathSync(projectRoot(join(root, "apps", "api"))!), realpathSync(root));
  assert.equal(projectRoot(root, "nope/railway.ts"), undefined, "a named file that is not there is not replaced by a guess");
  // One apply at a time holds for it too.
  const release = await applyLock(join(root, "apps", "api"));
  assert.ok(existsSync(join(root, ".railway", "local", "apply.lock")), "the lock is taken in the project's state directory");
  release();
  assert.ok(!existsSync(join(root, ".railway", "local", "apply.lock")));
  assert.equal(followingHere(root), undefined, "no follower recorded yet, and asking does not throw");

  // The scope comes from the plan: a service built from the tree is followed; one that runs a deployed image is not.
  const contexts = contextsOf(root, [{ name: "api", build: { context: join(root, "apps", "api") } }, { name: "web" }, { name: "worker", fallback: { build: { context: join(root, "apps", "worker") } } }, { name: "elsewhere", build: { context: "/somewhere/else" } }]);
  assert.deepEqual(contexts, { api: "apps/api", worker: "apps/worker", elsewhere: "" });
  const scope = { iac: ".railway", contexts: { api: "apps/api" } };
  assert.equal(affectsStack(classifyPaths(["apps/api/src/index.ts"], scope)), true, "an edit to the api's source is the stack's");
  assert.equal(affectsStack(classifyPaths(["apps/web/server.js"], scope)), false, "an edit to a service that runs its deployed image is not");
});

test("in a copy, a pre-deploy is not run again only when it and its service are the very image and command that already ran", async () => {
  const { predeployHolds } = await import("../src/compose.ts");
  const step = (image: string, command = "bun run src/migrate.ts", env: Record<string, string> = {}) => ({ image, entrypoint: ["/bin/sh", "-c", command], environment: env });
  const applied = { api: { ...step("rlocal/app-api:aaa", "bun run src/index.ts", { PUBLIC: "base.example" }) }, "api-predeploy": step("rlocal/app-api:aaa") };
  // The fork: same image, same commands; its own public address in the variables. Nothing for the step to do.
  assert.equal(predeployHolds(applied, { api: step("rlocal/app-api:aaa", "bun run src/index.ts", { PUBLIC: "fork.example" }), "api-predeploy": step("rlocal/app-api:aaa", "bun run src/migrate.ts", { PUBLIC: "fork.example" }) }, "api-predeploy"), true);
  // The tree changed (so the image did): it runs.
  assert.equal(predeployHolds(applied, { api: step("rlocal/app-api:bbb", "bun run src/index.ts"), "api-predeploy": step("rlocal/app-api:bbb") }, "api-predeploy"), false);
  // Another command: it runs.
  assert.equal(predeployHolds(applied, { api: applied.api, "api-predeploy": step("rlocal/app-api:aaa", "bun run src/migrate.ts --seed") }, "api-predeploy"), false);
  // No record of an apply, or of this step: it runs.
  assert.equal(predeployHolds(undefined, applied, "api-predeploy"), false);
  assert.equal(predeployHolds({ api: applied.api }, applied, "api-predeploy"), false);
  assert.equal(predeployHolds(applied, applied, "api"), false, "only a pre-deploy step is ever held");
});

test("what decides whether a pre-deploy runs again is the data's identity, not the kind of start: a start from a template or a resume carries the record of an apply and is told nothing, so every step runs; a fork (a copy of the data) and an unseal (the same data) hold a step of the same image and command", async () => {
  const { predeploysHeld } = await import("../src/compose.ts");
  const step = (image: string, command = "bun run src/migrate.ts") => ({ image, entrypoint: ["/bin/sh", "-c", command] });
  const applied = { api: step("rlocal/app-api:aaa", "bun run src/index.ts"), "api-predeploy": step("rlocal/app-api:aaa") };
  // The disk of a template start: the same record, the same images. Nothing says the data is the data it ran on.
  assert.deepEqual(predeploysHeld(undefined, applied, applied, ["api-predeploy"]), []);
  assert.deepEqual(predeploysHeld("", applied, applied, ["api-predeploy"]), []);
  // A fork names its source; an unseal says the data never left.
  assert.deepEqual(predeploysHeld("the-source-sandbox", applied, applied, ["api-predeploy"]), ["api-predeploy"]);
  assert.deepEqual(predeploysHeld("sealed and unsealed", applied, applied, ["api-predeploy"]), ["api-predeploy"]);
  // And even then, another image runs it.
  assert.deepEqual(predeploysHeld("the-source-sandbox", applied, { api: step("rlocal/app-api:bbb", "bun run src/index.ts"), "api-predeploy": step("rlocal/app-api:bbb") }, ["api-predeploy"]), []);
  // The only things that say so, in the whole of src: a fork's bring-up (RLOCAL_COPY_OF) and the daemon's unseal (RLOCAL_SAME_DATA).
  const { readFileSync, readdirSync } = await import("node:fs");
  const src = new URL("../src/", import.meta.url);
  const setters = readdirSync(src).filter(name => name.endsWith(".ts")).flatMap(name => readFileSync(new URL(name, src), "utf8").split("\n").filter(line => /RLOCAL_COPY_OF: |RLOCAL_SAME_DATA: /.test(line)).map(line => `${name}: ${line.trim().slice(0, 200)}`));
  assert.equal(setters.length, 2, setters.join(" | "));
  assert.match(setters.join(" | "), /sandbox\.ts: env: \{ RLOCAL_COPY_OF: source\.id \}/);
  assert.match(setters.join(" | "), /cli\.ts: restartServices: .*RLOCAL_SAME_DATA/);
});

test("copy-start skips checks, never the firewall: in apply() the guard is installed before anything a copy may skip or start", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const apply = source.slice(source.indexOf("async function apply("), source.indexOf("interface WatchResult"));
  const at = (text: string) => {
    const index = apply.indexOf(text);
    assert.ok(index >= 0, `apply() still has ${text}`);
    return index;
  };
  const guard = at("const guard = await ensureGuard(");
  // Unconditional: no branch on the copy (or on anything) decides whether the guard is installed.
  const lineStart = apply.lastIndexOf("\n", guard) + 1;
  assert.match(apply.slice(lineStart, guard), /^ {2}$/, "ensureGuard is a statement of apply() itself, not inside a condition");
  assert.ok(!/copyOf[^\n]*ensureGuard|ensureGuard[^\n]*copyOf/.test(apply), "the guard never depends on being a copy");
  // And it comes before everything a copy starts or is excused from.
  for (const later of ["feed.serveEarly(", "imagesPresent(", "reportDeployed(", "buildService(", "predeploysHeld(", "compose.start(", "new ContainerEvents("]) assert.ok(guard < at(later), `ensureGuard comes before ${later}`);
});

test("the isolation probe at one second tells reachable from refused from silent, also on a busy machine", async () => {
  const { accepts, ISOLATION_WAIT_SEC } = await import("../src/check.ts");
  const { createServer } = await import("node:net");
  assert.equal(ISOLATION_WAIT_SEC, 1);
  // Reachable: a listener that is there.
  const server = createServer(socket => socket.destroy());
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  // A busy machine: the event loop is kept spinning while the probes run.
  let spinning = true;
  const spin = () => {
    const until = Date.now() + 20;
    while (Date.now() < until);
    if (spinning) setImmediate(spin);
  };
  spin();
  try {
    for (let round = 0; round < 20; round += 1) assert.equal(await accepts("127.0.0.1", port), true, `round ${round}: a listener is reported reachable`);
    // Refused: nothing listens there; answered at once, never "reachable".
    server.close();
    await new Promise(resolve => setTimeout(resolve, 50));
    const began = Date.now();
    assert.equal(await accepts("127.0.0.1", port), false);
    assert.ok(Date.now() - began < 1500, "a refusal does not wait");
    // Silent: an address that answers nothing (TEST-NET-1) is waited out twice, then reported not reachable.
    const silent = Date.now();
    assert.equal(await accepts("192.0.2.1", 81), false);
    assert.ok(Date.now() - silent <= 2 * ISOLATION_WAIT_SEC * 1000 + 1500, `silence costs two waits, not more (${Date.now() - silent} ms)`);
  } finally {
    spinning = false;
    server.close();
  }
});

test("evaluateAsync is evaluate without holding the event loop: the same project for the same file, the same error for a file that throws, and timers run while the child does", async () => {
  const { evaluate, evaluateAsync } = await import("../src/evaluate.ts");
  const { join } = await import("node:path");
  const demo = join(import.meta.dirname, "..", "demo", ".railway", "railway.ts");
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 5);
  const later = await evaluateAsync(demo, { environment: "local" });
  clearInterval(timer);
  const now = evaluate(demo, { environment: "local" });
  assert.deepEqual({ ...later, ms: 0 }, { ...now, ms: 0 });
  assert.ok(ticks > 0, "the event loop ran while the file was evaluated");
  const broken = join(import.meta.dirname, "fixtures", "scenarios", "broken-file", ".railway", "railway.ts");
  let sync = "";
  try {
    evaluate(broken, { environment: "local" });
  } catch (error) {
    sync = (error as Error).message;
  }
  await assert.rejects(evaluateAsync(broken, { environment: "local" }), error => {
    assert.match((error as Error).message, /railway\.ts[\s\S]*boom from the/);
    assert.equal((error as Error).message.split("\n")[0], sync.split("\n")[0]);
    return true;
  });
  // In the daemon's path nothing evaluates synchronously any more.
  const { readFileSync } = await import("node:fs");
  for (const name of ["load.ts", "watch.ts", "cli.ts", "workspace-server.ts"]) assert.ok(!/[^.\w]evaluate\(/.test(readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8")), `${name} does not call the synchronous evaluate`);
});

test("a build that may not fit is warned about before it starts, never refused: under 4 GB with two or more services running; the machine's facts are read from /proc and said in one line", async () => {
  const { SMALL_MACHINE_MB, buildFitWarning, machineFacts, machineLine } = await import("../src/build.ts");
  assert.equal(SMALL_MACHINE_MB, 3000);
  assert.equal(buildFitWarning(2259, 4, "sandbox"), "this small sandbox has 2,259 MB and 4 services running; a build here has run the machine out of memory before; a medium sandbox (2 vCPU / 4 GB) or larger, or stopping services first, avoids it");
  assert.equal(buildFitWarning(2259, 2, "sandbox")?.includes("2 services running"), true);
  assert.equal(buildFitWarning(2259, 1), undefined, "one service running: not said");
  assert.equal(buildFitWarning(2259, 0), undefined, "nothing running (S6 built the same web alone)");
  assert.equal(buildFitWarning(4051, 5, "sandbox"), undefined, "a medium sandbox reports 4,051 MB: not said");
  assert.equal(buildFitWarning(4096, 5), undefined, "4 GB and more: not said");
  assert.equal(buildFitWarning(undefined, 5), undefined, "a machine that does not say its size: not said");
  const files: Record<string, string> = {
    "/proc/meminfo": "MemTotal:        2313432 kB\nMemFree:           61234 kB\nMemAvailable:      92160 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n",
    "/proc/loadavg": "11.20 8.92 6.19 3/412 37475\n",
    "/proc/stat": "cpu  1 2 3 4\ncpu0 1 2 3 4\nintr 5\nbtime 1796332443\n",
    "/proc/vmstat": "nr_free_pages 100\noom_kill 2\n",
  };
  const read = (path: string): string => {
    if (!(path in files)) throw new Error("ENOENT");
    return files[path]!;
  };
  const facts = machineFacts(read)!;
  assert.deepEqual(facts, { memoryMb: 2259, availableMb: 90, swapMb: 0, swapFreeMb: 0, cpus: 1, load: "11.20 8.92 6.19", oomKills: 2 });
  assert.equal(machineLine(facts), "memory 90 MB available of 2,259 MB; no swap; load 11.20 8.92 6.19 on 1 CPU; 2 processes killed for want of memory since boot");
  assert.equal(machineLine({ ...facts, swapMb: 1024, swapFreeMb: 12, oomKills: 0 }), "memory 90 MB available of 2,259 MB; swap 12 MB free of 1,024 MB; load 11.20 8.92 6.19 on 1 CPU; no out-of-memory kill since boot");
  // Where there is no /proc/meminfo (not Linux) nothing is known and nothing is said.
  assert.equal(machineFacts(() => { throw new Error("ENOENT"); }), undefined);
  // A kernel that does not count the kills, or a file that cannot be read: the rest is still said.
  delete files["/proc/vmstat"];
  assert.equal(machineLine(machineFacts(read)!), "memory 90 MB available of 2,259 MB; no swap; load 11.20 8.92 6.19 on 1 CPU");
  // In apply() the warning is printed before the first buildService call.
  const { readFileSync } = await import("node:fs");
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.ok(cli.indexOf("fitWarning = buildFitWarning(") > 0 && cli.indexOf("fitWarning = buildFitWarning(") < cli.indexOf("await buildService("), "said before the build");
});

test("a health probe is one cheap process: the tool is found once per container and remembered, bash's /dev/tcp comes first, and it still means an HTTP 2xx on the health path; Docker asks every 10 s once healthy and no faster than the CPUs allow while starting; the follower paces its own asking by what an asking costs", async () => {
  const { HEALTH_INTERVAL_SEC, healthStartIntervalMs, nextProbeDelay, probeTest, PROBE_FIRST_MS } = await import("../src/compose.ts");
  const { createServer } = await import("node:http");
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // A store's own check, and a path that would need quoting, are run as planned.
  assert.equal(probeTest({ test: "pg_isready -q" }), "pg_isready -q");
  assert.equal(probeTest({ test: "the planned test", path: "/he'alth" }), "the planned test");
  const test = probeTest({ test: "the planned test", path: "/health" });
  assert.ok(!/command -v curl/.test(test.split("\n")[2] ?? ""), "no tool is looked for on the path a remembered tool takes");
  assert.match(test, /^bash\) exec bash -c 'exec 3<>\/dev\/tcp\/127\.0\.0\.1\/\$PORT/m);
  let status = 200;
  let asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    response.writeHead(status, status === 302 ? { location: "/elsewhere" } : {}).end(status === 200 ? "ok" : "");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = String((server.address() as { port: number }).port);
  const dir = mkdtempSync(join(tmpdir(), "rl-probe-"));
  const cache = join(dir, "probe");
  // The server answers from this process, so the probe must not block it: spawned, awaited.
  const run = async (env: Record<string, string> = {}): Promise<number> => {
    const { spawn } = await import("node:child_process");
    return await new Promise<number>(resolve => spawn("/bin/sh", ["-c", test], { env: { PATH: process.env.PATH ?? "", PORT: port, RLOCAL_PROBE_CACHE: cache, ...env }, stdio: "ignore" }).on("close", code => resolve(code ?? 1)));
  };
  try {
    // First run: the tool is found (bash is here) and remembered; the service is asked GET /health and says 200.
    assert.equal(await run(), 0);
    assert.deepEqual([readFileSync(cache, "utf8").trim(), asked], ["bash", ["GET /health"]]);
    // Later runs read the file: with a PATH that holds no tool finder's targets but bash's own directory, it still works.
    assert.equal(await run(), 0);
    // Not a 2xx: unhealthy. A redirect is not followed and is not healthy (said in the function's own words).
    status = 500;
    assert.equal(await run(), 1);
    status = 302;
    assert.equal(await run(), 1);
    status = 204;
    assert.equal(await run(), 0);
    // The same meaning through another remembered tool, where the machine has it.
    if (spawnSync("sh", ["-c", "command -v curl"]).status === 0) {
      writeFileSync(cache, "curl\n");
      asked = [];
      status = 200;
      assert.equal(await run(), 0);
      status = 500;
      assert.notEqual(await run(), 0, "any exit but 0 is unhealthy to Docker; curl's own is 22");
      assert.deepEqual(asked, ["GET /health", "GET /health"]);
    }
    // No tool in the image at all: taken as healthy, as before. Anything else in the file: not healthy, and found again.
    writeFileSync(cache, "none\n");
    assert.equal(await run(), 0);
    writeFileSync(cache, "\n");
    status = 200;
    assert.equal(await run(), 1);
    assert.equal(existsSync(cache), false);
    assert.equal(await run(), 0);
    // Nothing listens: unhealthy.
    writeFileSync(cache, "bash\n");
    assert.equal(await run({ PORT: "1" }), 1);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
  // What Docker is told.
  assert.equal(HEALTH_INTERVAL_SEC, 10);
  assert.deepEqual([healthStartIntervalMs(1), healthStartIntervalMs(2), healthStartIntervalMs(3), healthStartIntervalMs(4), healthStartIntervalMs(16)], [5000, 1000, 1000, 500, 500]);
  const { render } = await import("../src/compose.ts");
  const { planLocal } = await import("../src/plan.ts");
  const { evaluate } = await import("../src/evaluate.ts");
  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  const plan = planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 8080, hostPort: (_key: string, internal: number) => internal, secret: (key: string) => `secret-for-${key}`, overrides: {}, resolveRepo: (repo: string) => ({ directory: join(evaluated.root, repo), clone: false }), maxReplicas: 2 });
  const stateDir = mkdtempSync(join(tmpdir(), "rl-render-"));
  try {
    const services = render(plan, stateDir).compose.services as Record<string, { healthcheck?: { test: string[]; interval: string; start_interval: string; retries: number } }>;
    const checks = Object.values(services).flatMap(service => (service.healthcheck ? [service.healthcheck] : []));
    assert.ok(checks.length > 0);
    for (const check of checks) {
      assert.equal(check.interval, "10s");
      assert.equal(check.start_interval, `${healthStartIntervalMs()}ms`);
      assert.ok(!/command -v curl >\/dev\/null 2>&1; then curl/.test(check.test[1]!), "the per-run chain is gone from every rendered check");
    }
    const http = plan.services.find(service => service.healthcheck?.path);
    if (http) assert.match(services[http.key]!.healthcheck!.test[1]!, /\/dev\/tcp\/127\.0\.0\.1\/\$\$PORT/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
  // The follower: ten quick askings a tenth of a second apart, then slower to a second; never sooner than four times what an asking took.
  assert.equal(PROBE_FIRST_MS, 100);
  assert.equal(nextProbeDelay(1, 100, 20), 100);
  assert.equal(nextProbeDelay(9, 100, 20), 100);
  assert.equal(nextProbeDelay(10, 100, 20), 150);
  assert.equal(nextProbeDelay(30, 900, 20), 1000);
  assert.equal(nextProbeDelay(1, 100, 1000), 4000, "an asking that took a second on a starved machine is not repeated at once");
  assert.equal(nextProbeDelay(1, 100, 60_000), 5000);
});

test("the state feed asks Docker and the kernel rarely when the stack is at rest, and as before while an up is at work or Docker has just reported something", async () => {
  const { askEvery } = await import("../src/state-feed.ts");
  assert.equal(askEvery(2500, 60_000, false), 30_000, "at rest");
  assert.equal(askEvery(2500, 5_000, false), 2500, "Docker reported something five seconds ago");
  assert.equal(askEvery(2500, 60_000, true), 2500, "an up is at work");
  assert.equal(askEvery(5000, 19_999, false), 5000);
  assert.equal(askEvery(5000, 20_000, false), 30_000);
  // The loop's own turn (every turn reads the records and writes the documents again): 2.5 s while anything goes on, 10 s at rest.
  const { restTick } = await import("../src/state-feed.ts");
  assert.deepEqual([restTick(60_000, false), restTick(5_000, false), restTick(60_000, true), restTick(20_000, false)], [10_000, 2500, 2500, 10_000]);
});

test("an apply never starts a carried container again as it is: a workload container that exited non-zero or is dead (a crash, a kill, a disk saved while it ran: exited 255) is removed before the first wave; the router, a one-shot, a container that exited 0 and everything running are left", async () => {
  const { untrusted } = await import("../src/compose.ts");
  const { ROUTER_KEY } = await import("../src/plan.ts");
  const row = (service: string, state: string, exitCode = 0) => ({ id: `id-${service}-${state}-${exitCode}`, name: `p-${service}-1`, service, state, health: "", exitCode }) as never;
  const rows = [
    row("db", "exited", 255), // the database of a template's disk: it ran when the disk was saved
    row("api", "exited", 137),
    row("web", "dead"),
    row("cache", "running"),
    row("worker", "exited", 0), // finished, or stopped in order
    row("api-predeploy", "exited", 1), // a one-shot's container is its record; its wave runs it again by itself
    row(ROUTER_KEY, "exited", 255),
    row("storage", "created"),
    row("queue", "paused"),
  ];
  assert.deepEqual(untrusted(rows, ["api-predeploy"]).map((found: { service: string }) => found.service), ["db", "api", "web"]);
  assert.deepEqual(untrusted([], []), []);
  // One replica down beside one that runs: Compose starts it, as before; both down: both removed.
  assert.deepEqual(untrusted([row("api", "exited", 137), { ...(row("api", "running") as object), name: "p-api-2" } as never], []), []);
  assert.equal(untrusted([row("api", "exited", 255), { ...(row("api", "exited", 255) as object), name: "p-api-2" } as never], []).length, 2);
  // The apply does it before it reads what exists: in src/cli.ts the removal comes before `before` and `settledKeys`.
  const { readFileSync } = await import("node:fs");
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  const at = cli.indexOf("untrusted(found, rendered.oneShot)");
  assert.ok(at > 0 && at < cli.indexOf("const before = new Set(existing.map") && at < cli.indexOf("const settled = settledKeys("));
});

test("the guard is installed and then read back from the kernel, by awaited processes: it resolves only when the rules were read back, throws when they were not, and runs nothing off a private network", async () => {
  const { ensureGuard, guardRead, GUARD_TABLE } = await import("../src/isolation.ts");
  const { existsSync, readFileSync } = await import("node:fs");
  const onNetwork = "search railway.internal\nnameserver fd12::10\n";
  const listing = `table inet ${GUARD_TABLE} {\n ip6 daddr fd12::/16 counter reject\n ip daddr 10.0.0.0/8 counter reject\n}`;
  // The real ranges, as the rules name them: read from a listing the rules themselves would produce.
  const { guardRules } = await import("../src/isolation.ts");
  const rules = guardRules({ nameservers: ["fd12::10"], attached: [{ name: "db", addresses: ["10.254.111.232"] }] });
  assert.equal(guardRead({ status: 0, stdout: rules }).state, "on");
  assert.deepEqual(guardRead({ status: 0, stdout: rules }).attached, ["db"]);
  assert.equal(guardRead({ status: 1, stdout: rules }).state, "open");
  assert.equal(guardRead({ status: 0, stdout: "table inet rlocal_guard {}" }).state, "open");
  void listing;
  // Installed, then listed; the file of rules exists while nft reads it and is gone after; resolved `on` only after the listing.
  const calls: string[] = [];
  let ruleFile = "";
  let resolvedBeforeList = false;
  let listed = false;
  const run = async (program: string, args: string[]) => {
    calls.push(`${program} ${args[0] === "-f" ? "-f <file>" : args.join(" ")}`);
    // Each child is awaited for real: the loop turns while it "runs".
    await new Promise(done => setTimeout(done, 20));
    if (args[0] === "-f") {
      ruleFile = args[1]!;
      assert.equal(readFileSync(ruleFile, "utf8"), guardRules({ nameservers: ["fd12::10"], attached: [] }));
      return { status: 0, stdout: "", stderr: "" };
    }
    listed = true;
    return { status: 0, stdout: rules, stderr: "" };
  };
  let turned = 0;
  const ticker = setInterval(() => (turned += 1), 5);
  const pending = ensureGuard([], onNetwork, {}, run).then(state => ((resolvedBeforeList = !listed), state));
  const state = await pending;
  clearInterval(ticker);
  assert.deepEqual(calls, ["nft -f <file>", `nft list table inet ${GUARD_TABLE}`]);
  assert.deepEqual([state.state, resolvedBeforeList, existsSync(ruleFile)], ["on", false, false]);
  assert.ok(turned >= 2, "the event loop turned while the guard was installed: the daemon answers meanwhile");
  // The rules were not applied: nothing is read back, and it throws with nft's word and what to do.
  const failed: string[] = [];
  await assert.rejects(
    ensureGuard([], onNetwork, {}, async (_program, args) => (failed.push(args[0]!), { status: 1, stdout: "", stderr: "Error: Could not process rule: Operation not permitted\nmore" })),
    /could not be installed \(Error: Could not process rule: Operation not permitted\)\. Nothing was started\. To start anyway, with every service of the environment reachable from here, set RLOCAL_NETWORK_GUARD=off\./,
  );
  assert.deepEqual(failed, ["-f"]);
  // Applied, but the kernel does not hold the rules when read back: thrown, never `on`.
  await assert.rejects(ensureGuard([], onNetwork, {}, async (_program, args) => ({ status: 0, stdout: args[0] === "list" ? "table inet rlocal_guard {}" : "", stderr: "" })), /could not be installed/);
  // Switched off: the table is deleted, and it says open.
  const off: string[] = [];
  const opened = await ensureGuard([], onNetwork, { RLOCAL_NETWORK_GUARD: "off" }, async (program, args) => (off.push(`${program} ${args.join(" ")}`), { status: 0, stdout: "", stderr: "" }));
  assert.deepEqual([opened.state, off], ["open", [`nft delete table inet ${GUARD_TABLE}`]]);
  // Off a private network: nothing runs.
  const none = await ensureGuard([], "nameserver 192.168.1.1\n", {}, async () => assert.fail("nothing is run off a private network"));
  assert.equal(none.state, "none");
  // The apply waits for it before anything else: `await` stands on the call in src/cli.ts, in apply and in ready's step.
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  assert.equal((cli.match(/ensureGuard\(/g) ?? []).length, (cli.match(/await ensureGuard\(/g) ?? []).length);
});

test("a follower lists the containers when something changed or a second has passed, not on every turn; a restart count is asked only without Docker's events", async () => {
  const { listAgain } = await import("../src/compose.ts");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const quiet = { listed: true, sinceMs: 100, events: 0, started: 0, composeEnded: false, live: true };
  // A turn that only a probe of ours caused (every 100 ms while a container starts): nothing new to list.
  assert.equal(listAgain(quiet), false);
  assert.equal(listAgain({ ...quiet, sinceMs: 999 }), false);
  // The first turn; an event of Docker's; a container this wait started itself; compose up ended; a second passed.
  assert.equal(listAgain({ ...quiet, listed: false }), true);
  assert.equal(listAgain({ ...quiet, events: 1 }), true);
  assert.equal(listAgain({ ...quiet, started: 1 }), true);
  assert.equal(listAgain({ ...quiet, composeEnded: true }), true);
  assert.equal(listAgain({ ...quiet, sinceMs: 1000 }), true);
  // Without Docker's events the follower has only its own looking: every turn, as before.
  assert.equal(listAgain({ ...quiet, live: false }), true);
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  assert.ok(cli.includes("if (!events.live && now - lastInspect > 1000) {"), "docker inspect per container per second only when events could not be had");
  assert.ok(cli.includes("live: events.live })) {"));
});

test("the follower's own asking is a connection from its process, and healthy means what the container's check means: a 2xx on the health path, Postgres past 'starting up', Redis PONG after AUTH", async () => {
  const { createServer } = await import("node:net");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { httpProbe, postgresProbe, postgresAnswer, postgresStartup, redisProbe, redisAnswer, directProbe, DIRECT_GIVE_UP_MS } = await import("../src/probe.ts");
  const { containerAddresses } = await import("../src/docker.ts");
  // A server that answers each connection's first bytes with what `answer` says (undefined: says nothing, holds the connection).
  const serve = async (answer: (asked: Buffer) => Buffer | string | undefined) => {
    const asked: Buffer[] = [];
    const server = createServer(socket => {
      socket.on("error", () => undefined);
      socket.once("data", chunk => {
        asked.push(chunk);
        const reply = answer(chunk);
        if (reply !== undefined) socket.end(reply);
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as { port: number }).port, asked, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
  };
  const pgError = (code: string, message: string) => {
    const body = Buffer.from(`SFATAL\0C${code}\0M${message}\0\0`, "utf8");
    const head = Buffer.alloc(5);
    head.write("E");
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const authRequest = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 5]);

  // HTTP: the check's own request; 2xx is healthy, anything else is not; no redirect is followed.
  const ok = await serve(() => "HTTP/1.1 204 No Content\r\n\r\n");
  const moved = await serve(() => "HTTP/1.1 302 Found\r\nLocation: /elsewhere\r\n\r\n");
  const broken = await serve(() => "HTTP/1.1 503 Service Unavailable\r\n\r\n");
  const silent = await serve(() => undefined);
  // Postgres: listening and saying "starting up" is not accepting; an auth request is; so is a refusal of this user (as pg_isready has it).
  const starting = await serve(() => pgError("57P03", "the database system is starting up"));
  const accepting = await serve(() => authRequest);
  const refusing = await serve(() => pgError("28000", "no pg_hba.conf entry for host"));
  // Redis: PONG after AUTH; a server that is loading, or that wants a password it was not given, is not healthy.
  const pong = await serve(() => "+OK\r\n+PONG\r\n");
  const loading = await serve(() => "-LOADING Redis is loading the dataset in memory\r\n-LOADING Redis is loading the dataset in memory\r\n");
  const noauth = await serve(() => "-NOAUTH Authentication required.\r\n");
  const open = await serve(() => "+PONG\r\n");
  try {
    assert.deepEqual(await Promise.all([httpProbe("127.0.0.1", ok.port, "/health"), httpProbe("127.0.0.1", moved.port, "/health"), httpProbe("127.0.0.1", broken.port, "/health"), httpProbe("127.0.0.1", silent.port, "/health", 200)]), ["healthy", "not-yet", "not-yet", "not-yet"]);
    assert.equal(ok.asked[0]!.toString(), "GET /health HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    assert.deepEqual(await Promise.all([postgresProbe("127.0.0.1", starting.port, "postgres", "railway"), postgresProbe("127.0.0.1", accepting.port, "postgres", "railway"), postgresProbe("127.0.0.1", refusing.port, "postgres", "railway")]), ["not-yet", "healthy", "healthy"]);
    assert.deepEqual(accepting.asked[0], postgresStartup("postgres", "railway"));
    assert.equal(postgresStartup("postgres", "railway").readInt32BE(0), postgresStartup("postgres", "railway").length);
    assert.equal(postgresAnswer(pgError("57P03", "x").subarray(0, 7)), undefined, "an answer that is not all there yet decides nothing");
    assert.deepEqual(await Promise.all([redisProbe("127.0.0.1", pong.port, "secret"), redisProbe("127.0.0.1", loading.port, "secret"), redisProbe("127.0.0.1", noauth.port, undefined), redisProbe("127.0.0.1", open.port, undefined)]), ["healthy", "not-yet", "not-yet", "healthy"]);
    assert.equal(pong.asked[0]!.toString(), "*2\r\n$4\r\nAUTH\r\n$6\r\nsecret\r\n*1\r\n$4\r\nPING\r\n");
    assert.equal(redisAnswer(Buffer.from("+OK\r\n"), true), undefined);
    // Nothing listening: not yet (the container is still starting), not "unreachable".
    await open.close();
    assert.equal(await redisProbe("127.0.0.1", open.port, undefined), "not-yet");
    // An address that cannot be reached from here: the caller falls back to the check in the container.
    assert.equal(await httpProbe("240.0.0.1", 80, "/health", 300), "unreachable");

    // Which asking a container gets, from its service as planned.
    const env = { PORT: String(ok.port), POSTGRES_USER: "postgres", POSTGRES_DB: "railway", REDIS_PASSWORD: "secret" };
    assert.equal(await directProbe({ host: "127.0.0.1", env, path: "/health" })!(), "healthy");
    assert.ok(directProbe({ host: "172.18.0.3", engine: "redis", env: {} }), "Redis is asked with or without a password");
    assert.ok(directProbe({ host: "172.18.0.3", engine: "postgres", env }));
    // No asking of this kind: another store, a test with no path, a path the shell's check would not take, no port, no address.
    assert.equal(directProbe({ host: "172.18.0.3", engine: "mysql", env }), undefined);
    assert.equal(directProbe({ host: "172.18.0.3", engine: "postgres", env: {} }), undefined);
    assert.equal(directProbe({ host: "172.18.0.3", env }), undefined);
    assert.equal(directProbe({ host: "172.18.0.3", env, path: "/he alth" }), undefined);
    assert.equal(directProbe({ host: "172.18.0.3", env: {}, path: "/health" }), undefined);
    assert.equal(directProbe({ host: "", env, path: "/health" }), undefined);
    assert.equal(DIRECT_GIVE_UP_MS, 5000);
  } finally {
    await Promise.all([ok, moved, broken, silent, starting, accepting, refusing, pong, loading, noauth].map(server => server.close()));
  }
  // The addresses: one docker inspect for every container, by id.
  const calls: string[][] = [];
  const found = await containerAddresses(["aaa", "bbb", "ccc"], async args => (calls.push(args), { status: 0, stdout: "aaa 172.18.0.3 \nbbb 172.18.0.4 172.19.0.2 \nccc \n", stderr: "" }));
  assert.deepEqual([...found], [["aaa", "172.18.0.3"], ["bbb", "172.18.0.4"]]);
  assert.equal(calls.length, 1);
  assert.deepEqual((await containerAddresses([], async () => assert.fail("nothing to ask"))).size, 0);
  // Asked by short ids (Compose's listing gives twelve characters), answered by Docker with whole ones: keyed as asked.
  // (Found live: every address came back unmatched, so no container was ever asked directly.)
  const whole = { a: "0123456789ab" + "c".repeat(52), b: "fedcba987654" + "d".repeat(52) };
  const short = await containerAddresses(["0123456789ab", "fedcba987654"], async () => ({ status: 0, stdout: `${whole.a} 172.18.0.5 \n${whole.b} 172.18.0.6 \n`, stderr: "" }));
  assert.deepEqual([...short], [["0123456789ab", "172.18.0.5"], ["fedcba987654", "172.18.0.6"]]);
  // In the follower: by a connection on Linux, the check in the container where there is no asking of this kind, when
  // the address is unreachable, and once every few seconds beside it; RLOCAL_PROBE=exec is the old asking.
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  for (const needle of ['process.platform === "linux" && process.env.RLOCAL_PROBE !== "exec"', 'if (answer === "unreachable") probe.noDirect = true;', "const inside = !ask || (now - probe.since >= DIRECT_GIVE_UP_MS && now - (probe.execAt ?? probe.since) >= DIRECT_GIVE_UP_MS);", 'how: inside ? "exec" : "direct"']) assert.ok(cli.includes(needle), needle);
});

test("which services a change rebuilds (the router's hold): by build context; a change to the project's definition rebuilds every service, for the contexts it gives are not known until it is evaluated", async () => {
  const { rebuiltBy } = await import("../src/watch.ts");
  const scope = { iac: ".railway", contexts: { api: "apps/api", web: "apps/web" }, all: ["api", "web", "docs"] };
  assert.deepEqual(rebuiltBy(["apps/api/src/server.ts"], scope), ["api"]);
  assert.deepEqual(rebuiltBy(["apps/api/src/server.ts", "apps/web/views.js"], scope), ["api", "web"]);
  assert.deepEqual(rebuiltBy(["README.md"], scope), []);
  assert.deepEqual(rebuiltBy(["apps/apiary/x.ts"], scope), [], "a directory whose name only begins the same is not the context");
  // The definition: every routed service, an image service with no context included.
  assert.deepEqual(rebuiltBy([".railway/railway.ts"], scope), ["api", "docs", "web"]);
  assert.deepEqual(rebuiltBy(["README.md", ".railway/lib/shared.ts"], scope), ["api", "docs", "web"]);
  // A context that is the whole tree: any path.
  assert.deepEqual(rebuiltBy(["anything.txt"], { iac: ".railway", contexts: { api: "" }, all: ["api"] }), ["api"]);
  // The plan as it is now decides: the same path under the contexts before and after a definition moved the api.
  assert.deepEqual(rebuiltBy(["services/api/main.ts"], scope), []);
  assert.deepEqual(rebuiltBy(["services/api/main.ts"], { ...scope, contexts: { api: "services/api", web: "apps/web" } }), ["api"]);
  // The daemon reads the contexts from the plan last applied, not the one it started with.
  const { readFileSync } = await import("node:fs");
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /rebuilds: paths => watching\.rebuiltBy\(paths, \{[^}]*current\.plan\.services/);
  assert.match(cli, /if \(loaded\) onApplied\?\.\(loaded\);/);
});

test("host-pace: the pace mark is a fixed computation timed (wall and CPU), and this machine's paging counters are read and subtracted", async () => {
  const { paceMs } = await import("../src/build.ts");
  const pace = paceMs();
  assert.ok(pace.ms > 0 && pace.ms < 5000 && pace.cpuMs > 0, JSON.stringify(pace));
  assert.ok(paceMs(1000).ms < pace.ms, "fewer steps take less: it is the loop that is timed");
  const { parseHostSwap, swapDelta, hostSwap } = await import("./harness/host-swap.ts");
  const text = (swapins: number, swapouts: number) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               12345.\nPages stored in compressor:                  2098188.\nDecompressions:                           3263388072.\nCompressions:                             3862259182.\nPageins:                                  1569449687.\nPageouts:                                    9610057.\nSwapins:                                    ${swapins}.\nSwapouts:                                   ${swapouts}.\n`;
  const before = parseHostSwap(text(31_586_174, 38_752_626), "vm.swapusage: total = 6144.00M  used = 5033.38M  free = 1110.62M  (encrypted)", 1_000_000, 7.4);
  assert.deepEqual([before.read, before.swapins, before.swapouts, before.compressorPages, before.swapUsedMb], [true, 31_586_174, 38_752_626, 2_098_188, 5033]);
  const after = parseHostSwap(text(31_590_174, 38_772_626), "vm.swapusage: total = 6144.00M  used = 5100.00M  free = 1044.00M", 1_020_000, 6.1);
  assert.deepEqual(swapDelta(before, after), { read: true, seconds: 20, swapins: 4000, swapouts: 20_000, swapinsPerSecond: 200, swapoutsPerSecond: 1000, compressions: 0, decompressions: 0, swapUsedMb: 5100, load: [7.4, 6.1] });
  // Not readable (another system, or the command failed): said, never a zero that reads as "no paging".
  const none = parseHostSwap("", "", 1_000_000, 1);
  assert.equal(none.read, false);
  assert.deepEqual(swapDelta(none, after), { read: false, seconds: 20, load: [1, 6.1] });
  assert.equal(typeof hostSwap().read, "boolean");
});

test("the daemon's own start after a seal is never refused as \"not running here any more\": that rule is for a follower's re-apply after down", async () => {
  const { readFileSync } = await import("node:fs");
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /if \(flags\.reapply && atStart\.length === 0 && !\(served && process\.env\.RLOCAL_SAME_DATA\)\) throw new watching\.NotRunning\(plan\.project\);/);
  assert.match(cli, /restartServices: \(\) => building\(\{ signal: new AbortController\(\)\.signal \}, \{ RLOCAL_SAME_DATA: "sealed and unsealed" \}\)/);
});

test("where there is no /proc (macOS) the machine's size is Docker's own word, so a 12-CPU laptop is not called one CPU and the production image is built by itself", async () => {
  const { machineElsewhere, machineFacts, machineLine } = await import("../src/build.ts");
  const { productionQuiet } = await import("../src/dev-mode.ts");
  const noProc = (): string => {
    throw new Error("ENOENT");
  };
  // Docker says what the VM has (Docker Desktop: its settings, not the laptop's 32 GB).
  const vm = machineElsewhere(() => "12 16818667520\n", () => ({ cpus: 16, bytes: 34359738368 }))!;
  assert.deepEqual(vm, { memoryMb: 16040, availableMb: 0, swapMb: 0, swapFreeMb: 0, cpus: 12, load: "", of: "Docker's VM, by docker info" });
  assert.equal(machineLine(vm), "16,040 MB and 12 CPUs (Docker's VM, by docker info); what is free there is not read");
  // Docker does not answer: this machine's own count, and said as that.
  for (const silent of [() => "", () => "\n", () => { throw new Error("spawn docker ENOENT"); }]) {
    assert.deepEqual(machineElsewhere(silent, () => ({ cpus: 8, bytes: 8589934592 })), { memoryMb: 8192, availableMb: 0, swapMb: 0, swapFreeMb: 0, cpus: 8, load: "", of: "this machine (Docker did not say what it has)" });
  }
  assert.equal(machineElsewhere(() => "", () => ({ cpus: 0, bytes: 0 })), undefined);
  // machineFacts falls to it only where /proc is absent; a /proc that answers is believed.
  assert.equal(machineFacts(noProc, () => vm), vm);
  assert.equal(machineFacts(path => (path === "/proc/meminfo" ? "MemTotal: 2313432 kB\n" : noProc()), () => vm)!.memoryMb, 2259);
  // As it was: no facts meant 0 CPUs, said as "one CPU", and the image was never built by itself.
  assert.equal(productionQuiet({}, machineFacts(noProc)?.cpus || 0).ms, 0);
  const quiet = productionQuiet({}, machineFacts(noProc, () => vm)?.cpus || 0);
  assert.equal(quiet.ms, 10_000);
  assert.equal(quiet.why, "this machine has 12 CPUs: built by itself once edits have been quiet for 10 s");
});
