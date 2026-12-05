import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { toProject } from "../src/environment.ts";
import { NotLinked, candidatesFor, cliConfigFile, closestCliLink, findLink, mapTrees, parseCliConfig, projectRoot, readLink, removeLink, resolveSource, targetInUse, writeLink } from "../src/link.ts";
import type { TreeFs } from "../src/link.ts";
import { planLocal } from "../src/plan.ts";
import { facts } from "./fixtures/environment-facts.ts";

// Offline: no Docker, no network, and nothing under the real ~/.railway. The
// Railway CLI's config is a synthetic file in a temp directory, with a
// sentinel where a real one holds the user's token.

const RLOCAL = join(import.meta.dirname, "..", "bin", "rlocal");
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-link-")));
after(() => rmSync(TMP, { recursive: true, force: true }));

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ENVIRONMENT = "22222222-2222-4222-8222-222222222222";
const OTHER_ENVIRONMENT = "33333333-3333-4333-8333-333333333333";
const TOKEN = "SENTINEL-cli-token-never-read";

let counter = 0;
function scratch(name: string): string {
  const dir = join(TMP, `${name}-${(counter += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A CLI config directory holding `config.json` / `config-dev.json` with the given links. */
function cliConfig(links: Record<string, { project: string; environment: string }>, mode: "production" | "dev" = "production"): string {
  const dir = scratch("cli-config");
  const projects = Object.fromEntries(Object.entries(links).map(([path, link]) => [path, { projectPath: path, name: "launchpad", project: link.project, environment: link.environment, environmentName: "production", service: null }]));
  writeFileSync(join(dir, mode === "dev" ? "config-dev.json" : "config.json"), JSON.stringify({ projects, user: { token: TOKEN, accessToken: TOKEN, refreshToken: TOKEN }, linkedFunctions: null }));
  return dir;
}

const record = (environment = ENVIRONMENT, target: "railway" | "raildev" = "raildev") => ({ project: PROJECT, environment, target, projectName: "launchpad", environmentName: "production", linkedAt: "2026-12-04T00:00:00.000Z", by: "rlocal link" as const });

// ---- the CLI's config ------------------------------------------------------------

test("the CLI's config: links are read from the projects map, in the shape cli/src/config.rs writes", () => {
  const links = parseCliConfig(JSON.stringify({ projects: { "/work/app": { projectPath: "/work/app", name: "app", project: PROJECT, environment: ENVIRONMENT, environmentName: "production", service: null } }, user: { token: TOKEN } }));
  assert.deepEqual(links, [{ projectPath: "/work/app", project: PROJECT, environment: ENVIRONMENT, name: "app", environmentName: "production" }]);
  assert.ok(!JSON.stringify(links).includes(TOKEN), "nothing of the user block is carried");
});

test("the CLI's config: a file that is not JSON, has no projects, or holds half a link gives no links (and does not throw)", () => {
  assert.deepEqual(parseCliConfig("not json at all, 27 bytes"), []);
  assert.deepEqual(parseCliConfig("{}"), []);
  assert.deepEqual(parseCliConfig(JSON.stringify({ projects: [] })), []);
  assert.deepEqual(parseCliConfig(JSON.stringify({ projects: { "/a": { project: PROJECT }, "/b": null, "/c": { environment: ENVIRONMENT }, "/d": "text" } })), []);
  // An entry without projectPath (older CLIs) is keyed by its path.
  assert.deepEqual(parseCliConfig(JSON.stringify({ projects: { "/e": { project: PROJECT, environment: ENVIRONMENT } } })), [{ projectPath: "/e", project: PROJECT, environment: ENVIRONMENT }]);
});

test("the CLI's config: the link for a directory is its own, else the nearest parent's, as the CLI resolves it", () => {
  const links = parseCliConfig(JSON.stringify({ projects: { "/work": { project: PROJECT, environment: OTHER_ENVIRONMENT }, "/work/app": { project: PROJECT, environment: ENVIRONMENT } } }));
  assert.equal(closestCliLink("/work/app", links)?.environment, ENVIRONMENT);
  assert.equal(closestCliLink("/work/app/apps/api", links)?.environment, ENVIRONMENT);
  assert.equal(closestCliLink("/work/other", links)?.environment, OTHER_ENVIRONMENT);
  assert.equal(closestCliLink("/elsewhere", links), undefined);
  // Not a prefix match: /work/app2 is not inside /work/app.
  assert.equal(closestCliLink("/work/app2", links)?.environment, OTHER_ENVIRONMENT);
});

test("the CLI's config: which file is read follows the mode in use (RAILWAY_ENV=dev, --target, RLOCAL_TARGET)", () => {
  assert.equal(targetInUse(undefined, {}), "railway");
  assert.equal(targetInUse(undefined, { RAILWAY_ENV: "dev" }), "raildev");
  assert.equal(targetInUse(undefined, { RAILWAY_ENV: "Develop" }), "raildev");
  assert.equal(targetInUse(undefined, { RAILWAY_ENV: "staging" }), "railway");
  assert.equal(targetInUse(undefined, { RLOCAL_TARGET: "raildev" }), "raildev");
  assert.equal(targetInUse("railway", { RAILWAY_ENV: "dev", RLOCAL_TARGET: "raildev" }), "railway");
  assert.equal(cliConfigFile("railway", { HOME: "/home/u" }), "/home/u/.railway/config.json");
  assert.equal(cliConfigFile("raildev", { HOME: "/home/u" }), "/home/u/.railway/config-dev.json");
  assert.equal(cliConfigFile("raildev", { HOME: "/home/u", RLOCAL_RAILWAY_CONFIG_DIR: "/x" }), "/x/config-dev.json");
});

// ---- the link record ----------------------------------------------------------------

test("the link record: written under .railway/local, ignored by git, holds ids and names and refuses anything that looks like a credential", () => {
  const dir = scratch("record");
  writeLink(dir, record());
  const text = readFileSync(join(dir, ".railway", "local", "link.json"), "utf8");
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["by", "environment", "environmentName", "linkedAt", "project", "projectName", "target", "version"]);
  assert.equal(readFileSync(join(dir, ".railway", "local", ".gitignore"), "utf8"), "*\n");
  assert.equal(readLink(dir)?.environment, ENVIRONMENT);
  assert.throws(() => writeLink(dir, { ...record(), token: "x" } as never), /never credentials/);
  // Found from a directory inside it.
  mkdirSync(join(dir, "apps", "api"), { recursive: true });
  assert.equal(findLink(join(dir, "apps", "api"))?.root, dir);
  assert.equal(removeLink(dir), true);
  assert.equal(readLink(dir), undefined);
  assert.equal(removeLink(dir), false);
});

// ---- the order ------------------------------------------------------------------------

test("resolution: --from-environment first, then rlocal's link, then the CLI's link, then a helpful error", () => {
  const dir = scratch("order");
  const config = cliConfig({ [dir]: { project: PROJECT, environment: OTHER_ENVIRONMENT } }, "dev");
  const env = { RLOCAL_RAILWAY_CONFIG_DIR: config, RAILWAY_ENV: "dev", HOME: "/nowhere" };

  // 3: only the CLI's link exists.
  let source = resolveSource({ cwd: dir, env });
  assert.deepEqual([source.how, source.ref, source.target, source.root], ["cli-link", `${PROJECT}/${OTHER_ENVIRONMENT}`, "raildev", dir]);
  assert.match(source.via, /the Railway CLI's link for this directory, .*config-dev\.json/);

  // 2: rlocal's own link wins over the CLI's.
  writeLink(dir, record(ENVIRONMENT));
  source = resolveSource({ cwd: dir, env });
  assert.deepEqual([source.how, source.ref, source.target], ["rlocal-link", `${PROJECT}/${ENVIRONMENT}`, "raildev"]);
  assert.match(source.via, /rlocal link for this directory, \.railway\/local\/link\.json/);

  // 1: the flag wins over both, and keeps the directory's record at hand (for its tree mappings).
  source = resolveSource({ cwd: dir, env, fromEnvironment: `${PROJECT}/${OTHER_ENVIRONMENT}` });
  assert.deepEqual([source.how, source.ref, source.record?.environment], ["flag", `${PROJECT}/${OTHER_ENVIRONMENT}`, ENVIRONMENT]);

  // 4: nothing. The error names the three ways out and where the CLI's link was looked for.
  removeLink(dir);
  const nothing = { RLOCAL_RAILWAY_CONFIG_DIR: cliConfig({}), HOME: "/nowhere" };
  assert.throws(
    () => resolveSource({ cwd: dir, env: nothing }),
    (error: Error) => error instanceof NotLinked && /No \.railway\/railway\.ts found here or in any parent directory/.test(error.message) && /rlocal link <projectId>\/<environmentId>/.test(error.message) && /railway link/.test(error.message) && /--from-environment <projectId>\/<environmentId>/.test(error.message) && /config\.json/.test(error.message),
  );
});

test("resolution: a link made in the CLI's other mode is not used, and the error says where it is", () => {
  const dir = scratch("mode");
  const config = cliConfig({ [dir]: { project: PROJECT, environment: ENVIRONMENT } }, "dev");
  assert.throws(() => resolveSource({ cwd: dir, env: { RLOCAL_RAILWAY_CONFIG_DIR: config, HOME: "/nowhere" } }), /the Railway CLI links .* in its development \(RAILWAY_ENV=dev\) config/);
  assert.equal(resolveSource({ cwd: dir, target: "raildev", env: { RLOCAL_RAILWAY_CONFIG_DIR: config, HOME: "/nowhere" } }).how, "cli-link");
});

test("resolution: the project is rooted where the link is, also from a directory inside it", () => {
  const dir = scratch("root");
  mkdirSync(join(dir, "apps", "api"), { recursive: true });
  const env = { RLOCAL_RAILWAY_CONFIG_DIR: cliConfig({ [dir]: { project: PROJECT, environment: ENVIRONMENT } }), HOME: "/nowhere" };
  assert.equal(resolveSource({ cwd: join(dir, "apps", "api"), env }).root, dir);
  assert.equal(projectRoot(join(dir, "apps", "api"), undefined, env), dir);
  writeLink(dir, record());
  const source = resolveSource({ cwd: join(dir, "apps", "api"), env: { HOME: "/nowhere", RLOCAL_RAILWAY_CONFIG_DIR: scratch("empty") } });
  assert.deepEqual([source.how, source.root], ["rlocal-link", dir]);
});

test("resolution: an environment kept from an earlier --from-environment <snapshot> still serves, before the CLI's link", () => {
  const dir = scratch("kept");
  const env = { RLOCAL_RAILWAY_CONFIG_DIR: cliConfig({ [dir]: { project: PROJECT, environment: ENVIRONMENT } }), HOME: "/nowhere" };
  const source = resolveSource({ cwd: dir, env, kept: () => true });
  assert.deepEqual([source.how, source.ref, source.root], ["kept", undefined, dir]);
});

test("an IaC file: the project is rooted at the file, whatever is linked", () => {
  const dir = scratch("file");
  mkdirSync(join(dir, ".railway"), { recursive: true });
  writeFileSync(join(dir, ".railway", "railway.ts"), "export default {}\n");
  writeLink(join(dir), record());
  assert.equal(projectRoot(dir, undefined, { HOME: "/nowhere" }), dir);
});

// ---- which directory is which service ---------------------------------------------------

/** A file tree from a list of paths. */
function tree(paths: string[]): TreeFs {
  const dirs = new Map<string, Set<string>>();
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    for (let index = 0; index < parts.length; index += 1) {
      const parent = `/${parts.slice(0, index).join("/")}`;
      if (!dirs.has(parent)) dirs.set(parent, new Set());
      dirs.get(parent)!.add(parts[index]!);
    }
  }
  return { list: dir => [...(dirs.get(dir.replace(/\/+$/, "") || "/") ?? [])], isDirectory: path => dirs.has(path.replace(/\/+$/, "") || "/") };
}

test("candidates: a directory named like the service under apps/, services/, packages/ or the root, holding a project file", () => {
  const fs = tree(["/repo/apps/api/package.json", "/repo/apps/web/server.js", "/repo/services/worker/main.py", "/repo/packages/api-client/package.json", "/repo/API/Dockerfile", "/repo/docs/api/readme.md", "/repo/lib/api/package.json"]);
  assert.deepEqual(candidatesFor("api", "/repo", fs), [{ directory: "apps/api", because: "package.json" }, { directory: "API", because: "Dockerfile" }]);
  assert.deepEqual(candidatesFor("worker", "/repo", fs), [{ directory: "services/worker", because: "main.py" }]);
  // A directory with the name but nothing a builder recognises is not a candidate; nor is a near-miss name or another parent.
  assert.deepEqual(candidatesFor("web", "/repo", fs), []);
  assert.deepEqual(candidatesFor("client", "/repo", fs), []);
});

const packed = () => toProject(facts({ api: "image" })).project;

test("mapping: an image service with one candidate is built from it, and the plan says so and what it leaves behind", () => {
  const project = packed();
  const before = project.resources.find(resource => resource.name === "api")!;
  assert.equal(before.source?.type, "image");
  const mapped = mapTrees({ project, root: "/repo", tree: ["api"], fs: tree(["/repo/apps/api/package.json", "/repo/apps/web/package.json"]) });
  assert.deepEqual(mapped.mappings, [{ service: "api", directory: "apps/api", how: "inferred" }]);
  const api = mapped.project.resources.find(resource => resource.name === "api")!;
  assert.deepEqual([api.kind, api.source, api.image], ["empty", { type: "empty", rootDirectory: "apps/api" }, undefined]);
  assert.equal(api.deploy?.startCommand, undefined, "the image's start command does not start a build of the directory");
  assert.deepEqual(api.variables, before.variables, "its variables stay the environment's");
  assert.equal(api.deploy?.healthcheckPath, before.deploy?.healthcheckPath);
  assert.match(mapped.notes.map(note => note.message).join("\n"), /built from \.\/apps\/api: .*the only directory named api with a project file \(package\.json\)\. --tree api=<directory> chooses another/);
  // Everything not named stays exactly as the environment has it.
  for (const resource of project.resources.filter(resource => resource.name !== "api")) assert.deepEqual(mapped.project.resources.find(other => other.address === resource.address), resource);
  // And the planner now builds it from that directory while the others stay deployed.
  const plan = planLocal(mapped.project, { root: "/repo", environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: () => "generated", overrides: {}, resolveRepo: () => ({ directory: "/repo", clone: false }), maxReplicas: 2, slice: { tree: ["api"] }, deployed: toProject(facts({ api: "image" })).deployed });
  const planned = plan.services.find(service => service.name === "api")!;
  assert.deepEqual([planned.build?.context, planned.tree, planned.deployed], ["/repo/apps/api", true, undefined]);
  assert.ok(plan.services.filter(service => service.name !== "api" && service.kind !== "function").every(service => service.deployed && !service.build));
});

test("mapping: several candidates stop the plan, list each, and give the exact flag; none stops it too", () => {
  const project = packed();
  assert.throws(
    () => mapTrees({ project, root: "/repo", tree: ["api"], fs: tree(["/repo/apps/api/package.json", "/repo/services/api/Dockerfile"]) }),
    (error: Error) => /more than one directory here could be it/.test(error.message) && /apps\/api {2}\(has package\.json\)/.test(error.message) && /services\/api {2}\(has Dockerfile\)/.test(error.message) && /--tree api=apps\/api/.test(error.message),
  );
  assert.throws(() => mapTrees({ project, root: "/repo", tree: ["api"], fs: tree(["/repo/src/index.ts"]) }), /no directory named api with a project file was found in apps\/, services\/, packages\/, \.\/ under \/repo\.\nSay where its code is: --tree api=<directory>/);
});

test("mapping: a directory given with the flag settles it, is checked, and one kept in the link record is used next time", () => {
  const project = packed();
  const fs = tree(["/repo/apps/api/package.json", "/repo/services/api/Dockerfile"]);
  const given = mapTrees({ project, root: "/repo", tree: ["api"], given: { api: "./services/api/" }, fs });
  assert.deepEqual(given.mappings, [{ service: "api", directory: "services/api", how: "flag" }]);
  const remembered = mapTrees({ project, root: "/repo", tree: ["api"], remembered: { api: "services/api" }, fs });
  assert.deepEqual(remembered.mappings, [{ service: "api", directory: "services/api", how: "link" }]);
  assert.throws(() => mapTrees({ project, root: "/repo", tree: ["api"], given: { api: "apps/nope" }, fs }), /you gave apps\/nope, and there is no such directory/);
  assert.throws(() => mapTrees({ project, root: "/repo", tree: ["api"], given: { api: "../elsewhere" }, fs }), /give a directory inside \/repo/);
  assert.throws(() => mapTrees({ project, root: "/repo", tree: ["api"], given: { api: "/abs" }, fs }), /give a directory inside \/repo/);
  assert.throws(() => mapTrees({ project, root: "/repo", tree: ["api"], given: { web: "apps/web" }, fs }), /not one of the --tree services/);
});

test("mapping: a service the environment builds from source uses the environment's root directory, and keeps its commands", () => {
  const project = toProject(facts({ api: "github" })).project;
  const before = project.resources.find(resource => resource.name === "api")!;
  assert.equal(before.source?.type, "github");
  const root = before.source?.rootDirectory?.replace(/^\/+/, "") || "apps/api";
  const withRoot = { ...project, resources: project.resources.map(resource => (resource.name === "api" ? { ...resource, source: { ...resource.source, rootDirectory: `/${root}` } } : resource)) };
  // Two directories are named api: the environment's setting decides, no inference.
  const mapped = mapTrees({ project: withRoot, root: "/repo", tree: ["api"], fs: tree([`/repo/${root}/package.json`, "/repo/services/api/Dockerfile"]) });
  assert.deepEqual(mapped.mappings, [{ service: "api", directory: root, how: "environment" }]);
  const api = mapped.project.resources.find(resource => resource.name === "api")!;
  assert.deepEqual(api.source, { type: "empty", rootDirectory: root });
  assert.deepEqual(api.deploy, before.deploy, "start and pre-deploy commands are the service's own and stay");
  assert.match(mapped.notes[0]!.message, /the environment's root directory for it \(it deploys from github\.com\//);
  // The setting names a directory that is not here: stop, do not look elsewhere.
  assert.throws(() => mapTrees({ project: withRoot, root: "/repo", tree: ["api"], fs: tree(["/repo/services/api/Dockerfile"]) }), /the environment's root directory for it is .*no such directory/);
});

test("mapping: a service the IaC file describes is left to the file; databases and services not under edit are untouched", () => {
  const project = packed();
  const mapped = mapTrees({ project, root: "/repo", tree: ["api"], described: ["api"], fs: tree([]) });
  assert.deepEqual(mapped.mappings, []);
  assert.deepEqual(mapped.project.resources, project.resources);
  assert.throws(() => mapTrees({ project, root: "/repo", tree: ["api"], described: ["api"], given: { api: "apps/api" }, fs: tree(["/repo/apps/api/package.json"]) }), /the IaC file already says where api's code is/);
});

// ---- the binary, offline ---------------------------------------------------------------------

test("rlocal with no IaC file and no link: the error names the ways to fix it, and nothing is written to the CLI's config", () => {
  const dir = scratch("cli-none");
  const config = cliConfig({});
  const before = readFileSync(join(config, "config.json"), "utf8");
  const run = spawnSync(RLOCAL, ["plan"], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", RLOCAL_RAILWAY_CONFIG_DIR: config, RAILWAY_ENV: "", RLOCAL_TARGET: "", RLOCAL_SANDBOX_TARGET: "" } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /is not linked to a Railway environment\. Any one of these fixes it:\n {2}rlocal link <projectId>\/<environmentId>.*\n {2}railway link.*\n {2}rlocal up --from-environment/);
  assert.equal(readFileSync(join(config, "config.json"), "utf8"), before);
  assert.ok(!existsSync(join(dir, ".railway", "local", "link.json")));
});

test("rlocal with no IaC file and a kept snapshot: plans with no flags, says where the plan came from, and --tree without a candidate stops with the flag", () => {
  const dir = scratch("cli-kept");
  const snapshot = join(dir, "snapshot.json");
  writeFileSync(snapshot, JSON.stringify(facts({ api: "image" })));
  const env = { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "link-test", RLOCAL_RAILWAY_CONFIG_DIR: cliConfig({}), RAILWAY_ENV: "", RLOCAL_TARGET: "", RLOCAL_SANDBOX_TARGET: "" };
  const first = spawnSync(RLOCAL, ["plan", "--from-environment", snapshot], { cwd: dir, encoding: "utf8", env });
  assert.equal(first.status, 0, first.stderr);
  // A snapshot file is not a link: nothing is recorded that a later command would try to read from an API.
  assert.ok(!existsSync(join(dir, ".railway", "local", "link.json")));
  const second = spawnSync(RLOCAL, ["plan"], { cwd: dir, encoding: "utf8", env });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Planned from environment .* kept from an earlier --from-environment: no IaC file here\./);
  const none = spawnSync(RLOCAL, ["plan", "--tree", "api"], { cwd: dir, encoding: "utf8", env });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /--tree api: the environment runs api as the image .* no directory named api with a project file was found/);
  // With the directory there, the same command plans a build from it and says how it was chosen.
  mkdirSync(join(dir, "apps", "api"), { recursive: true });
  writeFileSync(join(dir, "apps", "api", "package.json"), "{}\n");
  const built = spawnSync(RLOCAL, ["plan", "--tree", "api", "--json"], { cwd: dir, encoding: "utf8", env });
  assert.equal(built.status, 0, built.stderr);
  const parsed = JSON.parse(built.stdout) as { plan: { services: Array<{ name: string; build?: { context: string }; deployed?: unknown }> }; environment: { trees?: unknown; linked?: { how: string } } };
  assert.equal(parsed.plan.services.find(service => service.name === "api")?.build?.context, join(dir, "apps", "api"));
  assert.deepEqual(parsed.environment.trees, [{ service: "api", directory: "apps/api", how: "inferred" }]);
  assert.equal(parsed.environment.linked?.how, "kept");
  // Two candidates: stop. The flag settles it and is kept, so the next plan needs no flag; link.json holds the mapping and no secret.
  mkdirSync(join(dir, "services", "api"), { recursive: true });
  writeFileSync(join(dir, "services", "api", "Dockerfile"), "FROM scratch\n");
  const ambiguous = spawnSync(RLOCAL, ["plan"], { cwd: dir, encoding: "utf8", env });
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /more than one directory here could be it:\n {2}apps\/api {2}\(has package\.json\)\n {2}services\/api {2}\(has Dockerfile\)\nChoose one, for example: --tree api=apps\/api/);
  const chosen = spawnSync(RLOCAL, ["plan", "--tree", "api=services/api", "--json"], { cwd: dir, encoding: "utf8", env });
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.equal((JSON.parse(chosen.stdout) as typeof parsed).plan.services.find(service => service.name === "api")?.build?.context, join(dir, "services", "api"));
  const again = spawnSync(RLOCAL, ["plan", "--json"], { cwd: dir, encoding: "utf8", env });
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual((JSON.parse(again.stdout) as typeof parsed).environment.trees, [{ service: "api", directory: "services/api", how: "link" }]);
  const link = readFileSync(join(dir, ".railway", "local", "link.json"), "utf8");
  assert.deepEqual(JSON.parse(link).trees, { api: "services/api" });
  assert.ok(!/SENTINEL/.test(link), "the link record holds none of the environment's secrets");
});
