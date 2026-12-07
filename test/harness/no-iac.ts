// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSnapshot } from "../../src/environment.ts";
import { mintToken, raildevGql } from "../../src/raildev.ts";
import { REPO, RLOCAL, Report, docker, httpRequest, seconds } from "./lib.ts";
import { repoCommit } from "./live.ts";

// "No IaC? Still works": a checkout with NO Railway IaC file, linked to an
// environment, and one command.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/harness/no-iac.ts [--keep]
//
// A copy of launchpad/ (the real app) with its whole `.railway` directory
// removed is linked to the app's production fixture on raildev, and then
// driven with no source flags. The fixture is only ever read (queries); its
// deployment ids and its own source check are compared before and after.
// Everything started here is one instance on this machine's Docker and is
// removed at the end. The Railway CLI's real config (~/.railway) is never
// written: the CLI-link scenario runs the real CLI with HOME in a temp
// directory, and its files are compared before and after anyway.
//
// `.railway/functions` is not kept in the copy: the environment's two function
// services carry their source in their start command, so the plan needs no
// file from the checkout.
//
// Writes test/reports/no-iac.json.

const FIXTURE = JSON.parse(readFileSync(join(REPO, "test", "fixtures", "raildev-launchpad-app.json"), "utf8")) as { projectId: string; environmentId: string; projectName: string };
const FIXTURE_SCRIPT = join(REPO, "test", "fixtures", "raildev-launchpad-app.ts");
const REF = `${FIXTURE.projectId}/${FIXTURE.environmentId}`;
const INSTANCE = `noiac-${Date.now().toString(36).slice(-5)}`;
const TMP = join(REPO, "test", ".tmp");
const DIR = join(TMP, `no-iac-${INSTANCE}`);
const CLI_HOME = join(TMP, `no-iac-${INSTANCE}-cli-home`);
const EMPTY_CONFIG = join(TMP, `no-iac-${INSTANCE}-no-cli-config`);
const keep = process.argv.includes("--keep");
const report = new Report("no-iac");
const timings: Record<string, number> = {};

interface PlanJson {
  plan: {
    slug: string;
    router: { port: number };
    services: Array<{
      key: string;
      name: string;
      kind: string;
      engine?: string;
      image: string;
      port?: number;
      cron?: string;
      build?: { builder: string; context: string };
      deployed?: { image: string; ref: string; digest?: string; deploymentId?: string };
      tree?: boolean;
      publicDomain?: string;
      volumes: Array<{ volume: string; mountPath: string }>;
      refs: Array<{ variable: string; target: string; output: string }>;
      env: Record<string, { value: string; origin: string; masked?: string }>;
    }>;
    notEmulated: Array<{ subject: string; message: string }>;
  };
  environment?: { truth: string; fresh: boolean; linked?: { how: string; via: string; notice: string }; trees?: Array<{ service: string; directory: string; how: string }> };
}

let token = "";
const redact = (text: string): string => (token ? text.replaceAll(token, "<token>") : text);
const oneLine = (text: string, max = 200): string => redact(text).replace(/\s+/g, " ").trim().slice(0, max);

/** rlocal in the copy (or a directory inside it), as this instance, with no follower and no CLI config unless one is given. */
function rlocal(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; withoutToken?: boolean } = {}): { status: number; out: string; stdout: string; ms: number } {
  const { RLOCAL_RAILDEV_TOKEN: _token, RLOCAL_TARGET: _target, RLOCAL_SANDBOX_TARGET: _sandbox, RAILWAY_ENV: _mode, ...rest } = process.env;
  const started = performance.now();
  const ran = spawnSync(RLOCAL, args, {
    cwd: options.cwd ?? DIR,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...rest, NO_COLOR: "1", RLOCAL_INSTANCE: INSTANCE, RLOCAL_NO_WATCH: "1", RLOCAL_RAILWAY_CONFIG_DIR: EMPTY_CONFIG, ...(options.withoutToken ? { RLOCAL_RAILDEV_ROOT: "" } : { RLOCAL_RAILDEV_TOKEN: token }), ...(options.env ?? {}) },
  });
  return { status: ran.status ?? 1, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}`, stdout: ran.stdout ?? "", ms: performance.now() - started };
}

function planJson(args: string[] = [], options: Parameters<typeof rlocal>[1] = {}): PlanJson | undefined {
  const ran = rlocal(["plan", "--json", ...args], options);
  try {
    return JSON.parse(ran.stdout) as PlanJson;
  } catch {
    return undefined;
  }
}

/** What each service's latest deployment is, read from the fixture now. Queries only. */
async function deployments(): Promise<Record<string, string>> {
  const answer = await raildevGql<{ environment: { serviceInstances: { edges: Array<{ node: { serviceName: string; latestDeployment?: { id: string; status: string } | null } }> } } }>(
    `query($id: String!) { environment(id: $id) { serviceInstances { edges { node { serviceName latestDeployment { id status } } } } } }`,
    { id: FIXTURE.environmentId },
  );
  return Object.fromEntries(answer.environment.serviceInstances.edges.map(({ node }) => [node.serviceName, `${node.latestDeployment?.id ?? "none"} ${node.latestDeployment?.status ?? ""}`.trim()]));
}

function verifySource(): { ok: boolean; detail: string } {
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", FIXTURE_SCRIPT, "verify-source-unchanged"], { cwd: REPO, encoding: "utf8", timeout: 240_000, env: { ...process.env, RLOCAL_RAILDEV_TOKEN: token } });
  let unchanged = false;
  try {
    unchanged = Boolean((JSON.parse(ran.stdout) as { unchanged?: boolean }).unchanged);
  } catch {}
  return { ok: ran.status === 0 && unchanged, detail: `exit ${ran.status}, unchanged=${unchanged}` };
}

/** The owner's real CLI config: size and mtime of each file, and the dev file's link map (paths and ids, no token is read out). */
const realConfig = (name: string): string => {
  try {
    const stat = statSync(join(homedir(), ".railway", name));
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "absent";
  }
};
/** SHA-256 of a real CLI config file's bytes ("absent" when there is none). Never its contents. */
const realConfigDigest = (name: string): string => {
  try {
    return createHash("sha256").update(readFileSync(join(homedir(), ".railway", name))).digest("hex");
  } catch {
    return "absent";
  }
};
/** What this harness must leave alone in the dev config: its links and whose it is. The CLI rewrites the file itself on every sandbox call (any agent's), so its size and mtime say nothing. Never a token. */
const realDevFacts = (): string => {
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), ".railway", "config-dev.json"), "utf8")) as { projects?: unknown; user?: { id?: unknown } };
    return createHash("sha256").update(JSON.stringify([parsed.projects ?? {}, parsed.user?.id ?? null])).digest("hex");
  } catch {
    return "unreadable";
  }
};
const realDevLinks = (): string => {
  try {
    return JSON.stringify((JSON.parse(readFileSync(join(homedir(), ".railway", "config-dev.json"), "utf8")) as { projects?: unknown }).projects ?? {});
  } catch {
    return "unreadable";
  }
};

/** Containers of the instance by Compose service: id, the image reference it was created from, state. */
const containerRows = (slug: string): Record<string, { id: string; image: string; state: string }> =>
  Object.fromEntries(
    docker("ps", "-a", "--filter", `label=com.docker.compose.project=${slug}`, "--format", "{{.Label \"com.docker.compose.service\"}}\t{{.ID}}\t{{.State}}")
      .split("\n")
      .filter(Boolean)
      .map(line => {
        const [service, id, state] = line.split("\t") as [string, string, string];
        return [service, { id, image: docker("inspect", "--format", "{{.Config.Image}}", id), state }];
      }),
  );

function railwayBinary(): string | undefined {
  if (process.env.RLOCAL_RAILWAY_BIN) return process.env.RLOCAL_RAILWAY_BIN;
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  const found = root ? spawnSync("mise", ["which", "railway"], { cwd: root, encoding: "utf8" }) : undefined;
  return found?.status === 0 && found.stdout.trim() ? found.stdout.trim() : undefined;
}

let slug = "";

async function main(): Promise<void> {
  const productionDigestBefore = realConfigDigest("config.json");
  const devLinksBefore = realDevLinks();
  let devConfigAcrossLink = "the real CLI was not run";
  let before: Record<string, string> = {};
  let secrets: string[] = [];
  const marker = `tree-${INSTANCE}`;

  await report.scenario("Setup: a copy of the real app with no IaC file, and the fixture as it is now", async () => {
    token = await mintToken();
    report.check("a raildev token is at hand (held in memory, never printed)", token.length > 20, `${token.length} characters`);
    before = await deployments();
    report.check("fixture: every service has a successful latest deployment", Object.keys(before).length >= 7 && Object.values(before).every(text => text.endsWith("SUCCESS")), Object.entries(before).map(([name, text]) => `${name} ${text.slice(0, 8)}`).join(", "));
    const source = verifySource();
    report.check("fixture: its own source check passes before anything runs", source.ok, source.detail);

    rmSync(DIR, { recursive: true, force: true });
    mkdirSync(EMPTY_CONFIG, { recursive: true });
    const app = join(REPO, "launchpad");
    cpSync(app, DIR, { recursive: true, filter: path => !/(^|\/)(node_modules|\.railway)(\/|$)/.test(path.slice(app.length)) });
    report.check("the copy has the app's code and no .railway directory at all", existsSync(join(DIR, "apps", "api", "package.json")) && !existsSync(join(DIR, ".railway")), `${DIR.replace(`${REPO}/`, "")}: apps/, seed/`);
    let parent = DIR;
    const up: string[] = [];
    while (parent !== "/") {
      parent = join(parent, "..");
      if (["railway.ts", "railway.mts", "railway.js", "railway.mjs"].some(name => existsSync(join(parent, ".railway", name))) || existsSync(join(parent, ".railway", "local", "link.json"))) up.push(parent);
    }
    report.check("no parent directory has an IaC file or an rlocal link", up.length === 0, up.join(", ") || "none up to /");
    // The edit that only a build of the copy's tree can serve.
    const index = join(DIR, "apps", "api", "src", "index.ts");
    const original = readFileSync(index, "utf8");
    const edited = original.replace('json({ app: "launchpad", service: "api",', `json({ app: "launchpad", tree: "${marker}", service: "api",`);
    writeFileSync(index, edited);
    report.check("the copy's api is edited (GET / names a marker), so a build from the tree can be told from the deployed image", edited !== original, marker);
  });

  await report.scenario("Nothing linked: the error says how to fix it", async () => {
    const ran = rlocal(["plan"]);
    report.check("rlocal plan fails, and nothing is created in the directory", ran.status === 1 && !existsSync(join(DIR, ".railway")), `exit ${ran.status}`);
    report.check("the error names the three ways: rlocal link, railway link, --from-environment", /is not linked to a Railway environment\. Any one of these fixes it:/.test(ran.out) && /\n {2}rlocal link <projectId>\/<environmentId>/.test(ran.out) && /\n {2}(RAILWAY_ENV=dev )?railway link/.test(ran.out) && /\n {2}rlocal up --from-environment <projectId>\/<environmentId>/.test(ran.out), oneLine(ran.out, 150));
    const up = rlocal(["up", "--only", "api"]);
    report.check("rlocal up fails the same way and starts nothing", up.status === 1 && /is not linked to a Railway environment/.test(up.out) && docker("ps", "-aq", "--filter", `name=${INSTANCE}`) === "", `exit ${up.status}`);
  });

  await report.scenario("rlocal link, then no source flags: plan", async () => {
    const linked = rlocal(["link", REF, "--target", "raildev"]);
    report.check("rlocal link <project>/<environment> --target raildev records the link", linked.status === 0 && /Linked .* to environment production of /.test(linked.out), oneLine(linked.out, 150));
    const record = readFileSync(join(DIR, ".railway", "local", "link.json"), "utf8");
    const parsed = JSON.parse(record) as Record<string, unknown>;
    report.check("the link record holds ids, names and the target, and no token", parsed.project === FIXTURE.projectId && parsed.environment === FIXTURE.environmentId && parsed.target === "raildev" && !record.includes(token) && Object.keys(parsed).every(key => !/token|secret|password/i.test(key)), Object.keys(parsed).join(", "));

    const human = rlocal(["plan"]);
    timings.planSeconds = Number((human.ms / 1000).toFixed(1));
    report.check("rlocal plan with no flags succeeds", human.status === 0, `exit ${human.status} in ${seconds(human.ms)}`);
    const notice = human.out.split("\n").find(line => /^Planned from the linked environment/.test(line)) ?? "";
    report.check("it prints one line saying the plan came from the linked environment, and which link", /^Planned from the linked environment production of launchpad-app-prod-\w+: no IaC file here \(rlocal link for this directory, \.railway\/local\/link\.json\)\.$/.test(notice), notice || oneLine(human.out, 160));
    report.check("the banner says it was read from raildev just now", /environment production of .* read from raildev just now/.test(human.out.split("\n")[0] ?? ""), oneLine(human.out.split("\n")[0] ?? "", 150));

    const json = planJson();
    const services = json?.plan.services ?? [];
    slug = json?.plan.slug ?? "";
    const by = (name: string) => services.find(service => service.name === name);
    const kinds = services.map(service => `${service.name}:${service.kind}${service.engine ? `/${service.engine}` : ""}${service.cron ? "/cron" : ""}`).sort();
    report.check("the plan has the environment's 7 services with the right kinds", kinds.join(" ") === "api:image cache:database/redis db:database/postgres trending:function/cron unfurl:function web:image worker:image", kinds.join(" "));
    report.check("ports: db 5432, cache 6379, api on the PORT the environment sets", by("db")?.port === 5432 && by("cache")?.port === 6379 && by("api")?.port === 8080, `db ${by("db")?.port}, cache ${by("cache")?.port}, api ${by("api")?.port}, web ${by("web")?.port}`);
    report.check("volumes: db and cache on theirs, at the environment's mount paths", by("db")?.volumes[0]?.mountPath === "/var/lib/postgresql/data" && by("cache")?.volumes[0]?.mountPath === "/data", `db ${by("db")?.volumes.map(volume => `${volume.volume} at ${volume.mountPath}`).join(", ")}; cache ${by("cache")?.volumes.map(volume => `${volume.volume} at ${volume.mountPath}`).join(", ")}`);
    const refs = (name: string) => (by(name)?.refs ?? []).map(ref => `${ref.variable}->${ref.target}`);
    report.check("references are kept: api reads db and cache, web reads api", refs("api").includes("DATABASE_URL->db") && refs("api").includes("REDIS_URL->cache") && refs("web").some(text => /^API_URL->api$/.test(text)), `api: ${refs("api").join(", ")}; web: ${refs("web").join(", ")}`);
    const shown = planJson(["--show-values"]);
    const values = (shown?.plan.services ?? []).flatMap(service => Object.entries(service.env).map(([name, entry]) => `${service.name}.${name}=${entry.value}`));
    const pointed = values.filter(text => /railway-develop\.app|proxy\.rlwy|\.railway-develop\.com/.test(text));
    const apiUrl = values.find(text => text.startsWith("web.API_URL=")) ?? "";
    const dbUrl = values.find(text => text.startsWith("api.DATABASE_URL=")) ?? "";
    report.check("references are re-pointed at this copy: no fixture domain or proxy address in any variable", values.length > 20 && pointed.length === 0 && /api\.railway\.internal:8080/.test(apiUrl) && /@db\.railway\.internal:5432\//.test(dbUrl), `${values.length} variables, ${pointed.length} pointing at the fixture; web.API_URL=${apiUrl.split("=")[1]}`);
    const pinned = services.filter(service => service.deployed?.deploymentId && before[service.name]?.startsWith(service.deployed.deploymentId) && /@sha256:[0-9a-f]{64}$/.test(service.image));
    report.check("every service is pinned to the digest of the deployment the fixture runs now, and nothing is to be built", pinned.length === 7 && services.every(service => !service.build), `${pinned.length} of ${services.length} pinned`);
    report.check("--json says how the environment was found", json?.environment?.linked?.how === "rlocal-link" && json.environment.fresh === true && json.environment.truth === "environment", JSON.stringify({ how: json?.environment?.linked?.how, fresh: json?.environment?.fresh }));
    const snapshot = readSnapshot(join(DIR, ".railway", "local", "environment.json"));
    secrets = [...new Set(snapshot.services.flatMap(service => ["POSTGRES_PASSWORD", "PGPASSWORD", "REDIS_PASSWORD", "REDISPASSWORD", "SESSION_SECRET"].map(name => service.rendered[name] ?? "")).filter(value => value.length >= 8))];
    report.check("the environment's secrets are in the plan's inputs and in none of its output", secrets.length >= 2 && !secrets.some(secret => human.out.includes(secret)) && !secrets.some(secret => (json ? JSON.stringify(json) : "").includes(secret)), `${secrets.length} secret values searched for`);
    report.check("the snapshot that holds them is private (0600)", (statSync(join(DIR, ".railway", "local", "environment.json")).mode & 0o777) === 0o600, (statSync(join(DIR, ".railway", "local", "environment.json")).mode & 0o777).toString(8));
  });

  let dataIds = "";
  await report.scenario("One command: rlocal up --only api, on the environment's images and credentials", async () => {
    const up = rlocal(["up", "--only", "api"]);
    timings.upDeployedSeconds = Number((up.ms / 1000).toFixed(1));
    report.check("rlocal up --only api succeeds with no source flag", up.status === 0, `exit ${up.status} in ${seconds(up.ms)}${up.status ? `: ${oneLine(up.out.slice(-400), 200)}` : ""}`);
    report.check("its output says the plan came from the linked environment", /\nPlanned from the linked environment production of /.test(up.out), "");
    report.check("nothing was built: api, db and cache are images the environment deployed", !/\nBuild\n/.test(up.out) && /Images the environment deployed/.test(up.out), oneLine(up.out.match(/Images the environment deployed[\s\S]*?\n\n/)?.[0] ?? "", 220));
    const rows = containerRows(slug);
    report.check("Docker: api, db and cache run, each on a digest-pinned image; web, worker and the functions do not", ["api", "db", "cache"].every(name => rows[name]?.state === "running" && /@sha256:/.test(rows[name]!.image)) && !rows.web && !rows.worker && !rows.unfurl, Object.entries(rows).map(([name, row]) => `${name} ${row.state} ${row.image.replace(/@sha256:(.{8}).*/, "@sha256:$1…")}`).join("; "));
    dataIds = `${rows.db?.id} ${rows.cache?.id}`;
    const check = rlocal(["check"]);
    const verdict = check.out.match(/(\d+) of (\d+) checks passed/);
    report.check("rlocal check passes: api logged in to db and cache with the environment's credentials", check.status === 0 && Boolean(verdict) && verdict![1] === verdict![2] && /DATABASE_URL .*logged in/.test(check.out) && /REDIS_URL .*logged in/.test(check.out), verdict?.[0] ?? oneLine(check.out.slice(-300)));
    const json = planJson();
    const api = json?.plan.services.find(service => service.name === "api");
    const health = await httpRequest(json!.plan.router.port, api!.publicDomain!, "/health");
    const root = await httpRequest(json!.plan.router.port, api!.publicDomain!, "/");
    report.check("HTTP: the api answers /health through the local router, and serves the deployed code (no marker)", health.status === 200 && root.status === 200 && !root.text.includes(marker), `GET /health ${health.status}; GET / ${oneLine(root.text, 80)}`);
    // Compared in memory, never printed: the password the copy's database was given is the environment's own.
    const password = readSnapshot(join(DIR, ".railway", "local", "environment.json")).services.find(service => service.name === "db")?.rendered.POSTGRES_PASSWORD ?? "";
    const shown = planJson(["--show-values"]);
    const given = shown?.plan.services.find(service => service.name === "db")?.env.POSTGRES_PASSWORD?.value ?? "";
    const dsn = shown?.plan.services.find(service => service.name === "api")?.env.DATABASE_URL?.value ?? "";
    report.check("the local database is given the environment's password (none generated), and the api's DATABASE_URL carries it to db.railway.internal", password.length >= 8 && given === password && dsn.includes(`:${password}@db.railway.internal:5432/`), `${password.length} characters, equal; nothing printed`);
    const migrated = spawnSync("docker", ["exec", `${slug}-db-1`, "psql", "-U", "postgres", "-d", "railway", "-Atc", "select count(*) from schema_migrations"], { encoding: "utf8" });
    report.check("the deployment's own pre-deploy command ran here and migrated the empty local database", migrated.status === 0 && Number(migrated.stdout.trim()) >= 2, migrated.status === 0 ? `${migrated.stdout.trim()} migrations applied` : oneLine(migrated.stderr, 120));
    const status = rlocal(["status"], { withoutToken: true });
    report.check("rlocal status needs no token afterwards (what was read is kept)", status.status === 0 && /api\s+image\s+healthy/.test(status.out) && /as read from raildev at /.test(status.out), oneLine(status.out.split("\n").slice(3).join(" "), 150));
    report.check("no output of up, check or status shows a secret of the environment", ![up.out, check.out, status.out].some(text => secrets.some(secret => text.includes(secret))), `${secrets.length} secret values searched for`);
  });

  await report.scenario("Editing: rlocal up --only api --tree api builds the api from the copy's apps/api", async () => {
    const up = rlocal(["up", "--only", "api", "--tree", "api"]);
    timings.upTreeSeconds = Number((up.ms / 1000).toFixed(1));
    report.check("rlocal up --only api --tree api succeeds", up.status === 0, `exit ${up.status} in ${seconds(up.ms)}${up.status ? `: ${oneLine(up.out.slice(-400), 200)}` : ""}`);
    const flat = up.out.replace(/\s+/g, " ");
    report.check("it says which directory it chose and why, and how to choose another", /api built from \.\/apps\/api: the environment runs api as the image oven\/bun:1\.4, so it records no root directory, and that is the only directory named api with a project file \(package\.json\)\. --tree api=<directory> chooses another/.test(flat), oneLine(flat.match(/api built from .*?chooses another/)?.[0] ?? "not said", 200));
    report.check("it says the image's start and pre-deploy commands are not used for the build", /the environment's start command and pre-deploy command belong to the image oven\/bun:1\.4 and are not used for the build from \.\/apps\/api/.test(flat), "");
    report.check("the api was built (Railpack), db and cache were not", /\nBuild\n\s+✓\s+api\s+railpack/.test(up.out) && !/✓\s+(db|cache)\s+railpack/.test(up.out), oneLine(up.out.match(/\nBuild\n.*\n/)?.[0] ?? "", 120));
    const rows = containerRows(slug);
    report.check("Docker: api runs the image built here; db and cache are the same containers on the deployed images", /^rlocal\//.test(rows.api?.image ?? "") && rows.api?.state === "running" && `${rows.db?.id} ${rows.cache?.id}` === dataIds && /@sha256:/.test(rows.db!.image) && /@sha256:/.test(rows.cache!.image), `api ${rows.api?.image}; db ${rows.db?.id} and cache ${rows.cache?.id} unchanged`);
    const json = planJson();
    const api = json?.plan.services.find(service => service.name === "api");
    report.check("the plan records the mapping and the build", api?.tree === true && api.build?.context === join(DIR, "apps", "api") && JSON.stringify(json?.environment?.trees) === JSON.stringify([{ service: "api", directory: "apps/api", how: "inferred" }]), JSON.stringify(json?.environment?.trees));
    const root = await httpRequest(json!.plan.router.port, api!.publicDomain!, "/");
    const health = await httpRequest(json!.plan.router.port, api!.publicDomain!, "/health");
    report.check("HTTP: the api now serves the copy's edit (the marker), and is healthy", root.status === 200 && root.text.includes(marker) && health.status === 200, `GET / ${oneLine(root.text, 100)}; /health ${health.status}`);
    const check = rlocal(["check"]);
    const verdict = check.out.match(/(\d+) of (\d+) checks passed/);
    report.check("rlocal check passes on the tree build with the environment's credentials", check.status === 0 && Boolean(verdict) && verdict![1] === verdict![2], verdict?.[0] ?? oneLine(check.out.slice(-300)));
  });

  await report.scenario("The workspace is watched: with no Railway file, an edit saved after up goes live by itself", async () => {
    // The project directory is the workspace on this machine and the daemon `rlocal up` leaves behind watches it
    // (RLOCAL_NO_WATCH changes nothing of that): a saved edit reaches the service with no command. There is no
    // follower and no `rlocal up --watch` any more.
    const up = rlocal(["up"]);
    report.check("rlocal up succeeds and says its daemon is watching the workspace", up.status === 0 && /The daemon is watching the workspace/.test(up.out), `exit ${up.status}${up.status ? `: ${oneLine(up.out.slice(-300), 200)}` : ""}`);
    const status = rlocal(["status"]);
    const mode = status.out.split("\n").find(line => /^\s+api\s+(dev server|restarts on edit|production image)/.test(line));
    report.check("rlocal status says how an edit reaches the api (it was not left out for want of a Railway file)", status.status === 0 && Boolean(mode), mode ? oneLine(mode, 160) : oneLine(status.out.slice(-300), 200));
    const json = planJson();
    const api = json?.plan.services.find(service => service.name === "api");
    const source = join(DIR, "apps", "api", "src", "index.ts");
    const value = `noiac-${Date.now().toString(36)}`;
    const before = readFileSync(source, "utf8");
    const edited = before.replace("return json({ ok, ...checks, replica }", `return json({ ok, ...checks, replica, edit: "${value}" }`);
    report.check("the copy's api has the /health this scenario edits", edited !== before, "");
    const eventsFile = join(DIR, ".railway", "local", "events.ndjson");
    const events = (): Array<{ stage?: string; ts?: string; ok?: boolean; services?: string[]; synced?: Record<string, { how?: string; confirmed?: boolean; ms?: number }> }> => {
      try {
        return readFileSync(eventsFile, "utf8").split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
      } catch {
        return [];
      }
    };
    const served = async (wanted: boolean, since: number, forMs: number): Promise<number> => {
      while (Date.now() - since < forMs) {
        const health = await httpRequest(json!.plan.router.port, api!.publicDomain!, "/health").catch(() => undefined);
        if (health?.status === 200 && health.text.includes(value) === wanted) return Date.now() - since;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      return 0;
    };
    const savedAt = Date.now();
    writeFileSync(source, edited);
    const liveMs = await served(true, savedAt, 120_000);
    timings.editLiveSeconds = Number((liveMs / 1000).toFixed(1));
    report.check("HTTP: the saved edit is live on /health, with no command run", liveMs > 0, liveMs ? `after ${seconds(liveMs)}` : `not after 120 s; last events: ${JSON.stringify(events().slice(-2)).slice(0, 300)}`);
    // The daemon's own record: an edit made live with no build writes `edit-live` (which services, how each was
    // confirmed); one that needed a build is an `up` of the daemon's, which ends `up-end` ok.
    const recordBy = Date.now() + 15_000;
    const recorded = () => events().filter(event => Date.parse(event.ts ?? "") >= savedAt - 1000 && ((event.stage === "edit-live" && (event.services ?? []).includes("api")) || (event.stage === "up-end" && event.ok === true))).at(-1);
    while (!recorded() && Date.now() < recordBy) await new Promise(resolve => setTimeout(resolve, 200));
    const record = recorded();
    report.check("the daemon records it: the api made live by its dev server or a restart, or by a build that ended ok", Boolean(record), record ? (record.stage === "edit-live" ? `edit-live: api ${record.synced?.api?.how}${record.synced?.api?.confirmed ? "" : " (not confirmed)"}, ${record.synced?.api?.ms} ms` : "a build, up-end ok") : JSON.stringify(events().slice(-2)).slice(0, 300));
    // Leave the stack as the next scenarios expect it: the file as it was, live again the same way.
    const restoredAt = Date.now();
    writeFileSync(source, before);
    const backMs = await served(false, restoredAt, 120_000);
    report.check("the file put back is live again the same way, for the scenarios that follow", backMs > 0, backMs ? `after ${seconds(backMs)}` : "not after 120 s");
  });

  await report.scenario("A second run needs no flags at all", async () => {
    const plan = rlocal(["plan"]);
    report.check("rlocal plan, no flags: the same slice, api from ./apps/api, db and cache deployed", plan.status === 0 && /api\s+service\s+railpack \.\/apps\/api/.test(plan.out) && /db\s+postgres\s+deployed/.test(plan.out) && !/\n {2}web\s/.test(plan.out) && /^Planned from the linked environment/m.test(plan.out), oneLine(plan.out.split("\n").slice(3, 7).join(" | "), 220));
    const up = rlocal(["up"]);
    timings.upAgainSeconds = Number((up.ms / 1000).toFixed(1));
    const rows = containerRows(slug);
    report.check("rlocal up, no flags: succeeds, rebuilds nothing, replaces no data container", up.status === 0 && /api\s+railpack\s+no change, not rebuilt/.test(up.out) && `${rows.db?.id} ${rows.cache?.id}` === dataIds, `exit ${up.status} in ${seconds(up.ms)}; ${oneLine(up.out.match(/api\s+railpack.*/)?.[0] ?? "", 80)}`);
    const check = rlocal(["check"]);
    report.check("rlocal check, no flags: passes", check.status === 0 && /(\d+) of \1 checks passed/.test(check.out), check.out.match(/\d+ of \d+ checks passed/)?.[0] ?? "");
  });

  await report.scenario("Two directories could be the api: stop, list them, take the flag, remember it", async () => {
    mkdirSync(join(DIR, "services", "api"), { recursive: true });
    writeFileSync(join(DIR, "services", "api", "Dockerfile"), "FROM scratch\n");
    const plan = rlocal(["plan"]);
    report.check("rlocal plan stops instead of guessing", plan.status === 1 && /--tree api: .*more than one directory here could be it:\n {2}apps\/api {2}\(has package\.json\)\n {2}services\/api {2}\(has Dockerfile\)\nChoose one, for example: --tree api=apps\/api/.test(plan.out), oneLine(plan.out, 220));
    const up = rlocal(["up"]);
    const rows = containerRows(slug);
    report.check("rlocal up stops the same way and touches nothing that runs", up.status === 1 && rows.api?.state === "running" && `${rows.db?.id} ${rows.cache?.id}` === dataIds, `exit ${up.status}; api ${rows.api?.state}`);
    const chosen = planJson(["--tree", "api=apps/api"]);
    report.check("--tree api=apps/api settles it", JSON.stringify(chosen?.environment?.trees) === JSON.stringify([{ service: "api", directory: "apps/api", how: "flag" }]), JSON.stringify(chosen?.environment?.trees));
    const record = JSON.parse(readFileSync(join(DIR, ".railway", "local", "link.json"), "utf8")) as { trees?: Record<string, string>; by?: string };
    report.check("the confirmed mapping is kept in the link record", record.trees?.api === "apps/api" && record.by === "rlocal link", JSON.stringify(record.trees));
    const again = planJson();
    report.check("the next plan needs no flag, with both directories still there", JSON.stringify(again?.environment?.trees) === JSON.stringify([{ service: "api", directory: "apps/api", how: "link" }]), JSON.stringify(again?.environment?.trees));
    const wrong = rlocal(["plan", "--tree", "api=apps/nope"]);
    report.check("a directory that is not there is refused by name", wrong.status === 1 && /you gave apps\/nope, and there is no such directory/.test(wrong.out), oneLine(wrong.out, 140));
    rmSync(join(DIR, "services"), { recursive: true, force: true });
  });

  await report.scenario("The link removed: the helpful error again; then the Railway CLI's own link", async () => {
    const down = rlocal(["down", "--volumes"]);
    report.check("rlocal down --volumes stops the copy (no flags)", down.status === 0 && Object.keys(containerRows(slug)).length === 0, oneLine(down.out, 100));
    const unlinked = rlocal(["unlink"]);
    report.check("rlocal unlink removes the link and the environment it kept", unlinked.status === 0 && !existsSync(join(DIR, ".railway", "local", "link.json")) && !existsSync(join(DIR, ".railway", "local", "environment.json")), oneLine(unlinked.out, 120));
    const plan = rlocal(["plan"]);
    report.check("with the link removed, rlocal plan gives the error that names the three ways to fix it", plan.status === 1 && /is not linked to a Railway environment\. Any one of these fixes it:/.test(plan.out) && /rlocal link <projectId>/.test(plan.out) && /railway link/.test(plan.out) && /--from-environment <projectId>/.test(plan.out), oneLine(plan.out, 130));

    // The real CLI, with HOME in a temp directory: what `railway link` writes is what rlocal reads.
    rmSync(CLI_HOME, { recursive: true, force: true });
    mkdirSync(CLI_HOME, { recursive: true });
    const bin = railwayBinary();
    const config = join(CLI_HOME, ".railway");
    let real = false;
    if (bin) {
      const { RAILWAY_TOKEN: _project, ...rest } = process.env;
      const [productionAt, devAt] = [realConfigDigest("config.json"), realDevFacts()];
      const tempBefore = existsSync(join(config, "config-dev.json")) ? readFileSync(join(config, "config-dev.json"), "utf8") : "";
      const linked = spawnSync(bin, ["link", "-p", FIXTURE.projectId, "-e", FIXTURE.environmentId, "--json"], { cwd: DIR, encoding: "utf8", timeout: 60_000, env: { ...rest, HOME: CLI_HOME, RAILWAY_ENV: "dev", RAILWAY_API_TOKEN: token } });
      // The call wrote the temp HOME's config and nothing of the owner's: config.json byte for byte, config-dev.json's links and user.
      const tempChanged = existsSync(join(config, "config-dev.json")) && readFileSync(join(config, "config-dev.json"), "utf8") !== tempBefore;
      devConfigAcrossLink = realConfigDigest("config.json") !== productionAt ? "CHANGED: ~/.railway/config.json was written" : realDevFacts() !== devAt ? "CHANGED: the links or user of ~/.railway/config-dev.json" : linked.status === 0 && !tempChanged ? "CHANGED: the temp HOME's config was not written, so where did the link go" : "unchanged";
      real = linked.status === 0 && existsSync(join(config, "config-dev.json"));
      report.check("the real Railway CLI (HOME in a temp directory, RAILWAY_ENV=dev) links the copy", real, real ? `railway link wrote ${join(config, "config-dev.json").replace(`${REPO}/`, "")}` : oneLine(`${linked.stdout}${linked.stderr}`, 200));
    }
    if (!real) {
      mkdirSync(config, { recursive: true });
      writeFileSync(join(config, "config-dev.json"), JSON.stringify({ projects: { [DIR]: { projectPath: DIR, name: FIXTURE.projectName, project: FIXTURE.projectId, environment: FIXTURE.environmentId, environmentName: "production", service: null } }, user: { token: null } }));
      report.check("a CLI config in the CLI's shape links the copy (the real CLI was not run)", true, "synthetic config-dev.json");
    }
    const entry = (JSON.parse(readFileSync(join(config, "config-dev.json"), "utf8")) as { projects: Record<string, { project: string; environment: string }> }).projects[DIR];
    report.check("the CLI's link for the copy names the fixture's project and environment", entry?.project === FIXTURE.projectId && entry.environment === FIXTURE.environmentId, `projects["${DIR.replace(`${REPO}/`, "")}"]`);
    const env = { RLOCAL_RAILWAY_CONFIG_DIR: config, RAILWAY_ENV: "dev" };
    // --all: the slice of the scenarios above is still remembered in the directory's state.
    const fromInside = rlocal(["plan", "--all"], { cwd: join(DIR, "apps", "api"), env });
    const notice = fromInside.out.split("\n").find(line => /^Planned from the linked environment/.test(line)) ?? "";
    report.check("rlocal plan from a directory inside the copy, no source flags, plans all 7 services from the CLI's link and says so", fromInside.status === 0 && /no IaC file here \(the Railway CLI's link for .*no-iac-.*config-dev\.json\)\.$/.test(notice) && /api\s+image\s+deployed/.test(fromInside.out) && /worker\s+image\s+deployed/.test(fromInside.out), oneLine(notice || fromInside.out, 330));
    report.check("the project is rooted at the linked directory, and rlocal wrote no link of its own", existsSync(join(DIR, ".railway", "local", "environment.json")) && !existsSync(join(DIR, "apps", "api", ".railway")) && !existsSync(join(DIR, ".railway", "local", "link.json")), ".railway/local/environment.json at the copy's root");
    const otherMode = rlocal(["plan"], { env: { RLOCAL_RAILWAY_CONFIG_DIR: config, RAILWAY_ENV: "" }, cwd: join(DIR, "apps") });
    report.check("without RAILWAY_ENV=dev the dev-mode link is not used from a directory with nothing kept, and the error says where the link is", otherMode.status === 1 && /the Railway CLI links .* in its development \(RAILWAY_ENV=dev\) config/.test(otherMode.out), oneLine(otherMode.out.split("\n").pop() ?? "", 160));
    const cliAfter = readFileSync(join(config, "config-dev.json"), "utf8");
    report.check("rlocal did not write to the CLI's config it read", JSON.stringify((JSON.parse(cliAfter) as { projects: unknown }).projects) === JSON.stringify({ [DIR]: (JSON.parse(cliAfter) as { projects: Record<string, unknown> }).projects[DIR] }), "one project entry, as the CLI left it");
  });

  await report.scenario("The fixture and the owner's CLI config are as they were", async () => {
    const after = await deployments();
    report.check("fixture: every service's latest deployment is the one it was before", JSON.stringify(after) === JSON.stringify(before), Object.entries(after).map(([name, text]) => `${name} ${text.slice(0, 8)}`).join(", "));
    const source = verifySource();
    report.check("fixture: verify-source-unchanged passes", source.ok, source.detail);
    report.check("~/.railway/config.json (production) was not written during the run: byte for byte the same", realConfigDigest("config.json") === productionDigestBefore, `sha256 ${productionDigestBefore.slice(0, 12)}`);
    // Other agents drive raildev's CLI tonight, which rewrites config-dev.json (its sandbox list); so its links are compared, and the files across this run's one CLI call.
    report.check("~/.railway/config-dev.json: its links are as they were, and neither real file changed across this run's own `railway link`", realDevLinks() === devLinksBefore && !devConfigAcrossLink.startsWith("CHANGED"), `links ${devLinksBefore === realDevLinks() ? "equal" : "DIFFER"}; across the CLI call: ${devConfigAcrossLink}`);
    report.check(`timings: plan ${timings.planSeconds}s; up --only api ${timings.upDeployedSeconds}s; up --tree api ${timings.upTreeSeconds}s; up again ${timings.upAgainSeconds}s`, [timings.planSeconds, timings.upDeployedSeconds, timings.upTreeSeconds, timings.upAgainSeconds].every(value => typeof value === "number"), JSON.stringify(timings));
  });
}

try {
  await main();
} catch (error) {
  report.check("run reached the end", false, oneLine(error instanceof Error ? (error.stack ?? error.message) : String(error), 400));
} finally {
  report.suite("Cleanup");
  if (keep) console.log(`  kept: ${DIR} (instance ${INSTANCE})`);
  else {
    if (existsSync(join(DIR, ".railway", "local", "state.json")) && slug) {
      // Whatever is linked or not by now, stop this instance's containers and volumes by their Compose project.
      const ids = docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`);
      if (ids) spawnSync("docker", ["rm", "-f", ...ids.split("\n")], { stdio: "ignore" });
      const volumes = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`);
      if (volumes) spawnSync("docker", ["volume", "rm", ...volumes.split("\n")], { stdio: "ignore" });
      spawnSync("docker", ["network", "rm", `${slug}_default`], { stdio: "ignore" });
    }
    const images = docker("images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=rlocal/${slug || `x-${INSTANCE}`}-*`);
    if (images) spawnSync("docker", ["rmi", ...images.split("\n")], { stdio: "ignore" });
    for (const dir of [DIR, CLI_HOME, EMPTY_CONFIG]) rmSync(dir, { recursive: true, force: true });
    const left = slug ? [docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`), docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`), docker("images", "-q", "--filter", `reference=rlocal/${slug}-*`)].filter(Boolean) : [];
    report.check("nothing of this instance is left: containers, volumes, built images, the copy", left.length === 0 && !existsSync(DIR), slug || "nothing was started");
  }
}

const file = join(REPO, "test", "reports", "no-iac.json");
report.write(file);
// The timings ride in the report beside the checks.
writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), commit: repoCommit(REPO), timings }, null, 2)}\n`);
const failed = report.failed;
console.log(`\n${failed.length ? `${failed.length} of ${report.checks.length} checks FAILED` : `${report.checks.length} of ${report.checks.length} checks passed`}  (test/reports/no-iac.json)`);
for (const check of failed) console.log(`  ✗ ${check.suite}: ${check.name}  ${check.detail}`);
process.exit(failed.length ? 1 : 0);
