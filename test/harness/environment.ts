import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSnapshot } from "../../src/environment.ts";
import type { EnvironmentFacts } from "../../src/environment.ts";
import { heldToken, mintToken } from "../../src/raildev.ts";
import { facts as syntheticFacts } from "../fixtures/environment-facts.ts";
import { Project, REPO, Report, docker, seconds } from "./lib.ts";

// "Railway just knows how to run my services": rlocal planning and running
// from a live environment, against the real thing.
//
//   node test/harness/environment.ts [--only <text>] [--skip-live]
//
// The live scenarios read the production fixture on raildev (queries only;
// nothing there is changed) and run what it describes on this machine's
// Docker. The others need Docker alone. Every scenario runs as its own
// instance and removes it. Writes test/reports/environment.json.

const FIXTURE = JSON.parse(readFileSync(join(REPO, "test", "fixtures", "raildev-prod.json"), "utf8")) as {
  projectId: string;
  environmentId: string;
  services: Record<string, { image: string; deploymentId: string }>;
  volumes: Array<{ service: string; volumeName: string; mountPath: string }>;
};
const TMP = join(REPO, "test", ".tmp");
const EMPTY = join(TMP, "henv-empty-source");

interface PlanJson {
  plan: {
    slug: string;
    project: string;
    off: string[];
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
      tcp: Array<{ internal: number; host: number }>;
      volumes: Array<{ volume: string; mountPath: string; hostPath?: string }>;
      refs: Array<{ variable: string; target: string; output: string }>;
      env: Record<string, { value: string; origin: string; detail?: string; masked?: string }>;
    }>;
    warnings: Array<{ subject: string; message: string }>;
  };
  environment?: { truth: string; fresh: boolean; differences?: Array<{ resource: string; field: string; file?: string; environment?: string }> };
}

interface Event {
  stage: string;
  service?: string;
  [key: string]: unknown;
}

const events = (file: string): Event[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Event) : []);
const stagesOf = (list: Event[], service: string) => list.filter(event => event.service === service).map(event => event.stage);
const json = <T>(text: string, open = "{"): T | undefined => {
  try {
    return JSON.parse(text.slice(text.indexOf(open))) as T;
  } catch {
    return undefined;
  }
};
const lastLine = (text: string) => text.trim().split("\n").pop()?.trim() ?? "";

/** The secrets a snapshot holds: every rendered or written value the plan would mask. Never printed. */
function secretsOf(snapshot: EnvironmentFacts): string[] {
  const values = new Set<string>();
  for (const service of snapshot.services) {
    for (const name of ["POSTGRES_PASSWORD", "PGPASSWORD", "REDIS_PASSWORD", "REDISPASSWORD", "SESSION_SECRET", "MYSQL_ROOT_PASSWORD"]) {
      const value = service.rendered[name];
      if (value && value.length >= 8) values.add(value);
    }
  }
  return [...values];
}

const holds = (text: string, secrets: string[]) => secrets.some(secret => text.includes(secret));

function bare(instance: string): Project {
  mkdirSync(EMPTY, { recursive: true });
  return new Project("henv-bare", instance, EMPTY);
}

/** A copy of the demo, optionally with a snapshot file beside it. */
function demo(instance: string): Project {
  return new Project("henv-demo", instance, join(REPO, "demo"));
}

function remove(project: Project): void {
  project.cli("down", "--volumes");
  const left = docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slugOf(project)}`);
  if (left) spawnSync("docker", ["rm", "-f", ...left.split("\n")], { stdio: "ignore" });
  rmSync(project.dir, { recursive: true, force: true });
}

function slugOf(project: Project): string {
  try {
    return project.slug();
  } catch {
    return `none-${project.instance}`;
  }
}

async function apiStatus(project: Project): Promise<any> {
  return (await project.http("api", "/api/status")).json;
}

type Scenario = (report: Report) => Promise<void>;

// ---- live: the production fixture on raildev --------------------------------

/** One fetch, shared by the live scenarios, so the API is asked once. */
let fetched: { project: Project; snapshot: EnvironmentFacts; secrets: string[]; file: string } | undefined;

async function live(report: Report): Promise<typeof fetched> {
  if (fetched) return fetched;
  // One token for every command below, held in memory and in the children's environment only.
  let token: string | undefined;
  try {
    token = await mintToken();
  } catch (error) {
    report.check("a raildev token is available", false, error instanceof Error ? error.message.split("\n")[0]! : String(error));
    return undefined;
  }
  process.env.RLOCAL_RAILDEV_TOKEN = token;
  const project = bare("henv-live");
  const started = performance.now();
  const plan = project.cli("plan", "--from-environment", `${FIXTURE.projectId}/${FIXTURE.environmentId}`, "--target", "raildev");
  if (!report.check("rlocal plan --from-environment <project>/<environment> exits 0", plan.status === 0, `${seconds(performance.now() - started)}${plan.status === 0 ? "" : `: ${lastLine(plan.out).replace(heldToken() ?? "\0", "•••")}`}`)) {
    remove(project);
    return undefined;
  }
  const file = project.path(".railway", "local", "environment.json");
  const snapshot = readSnapshot(file);
  fetched = { project, snapshot, secrets: secretsOf(snapshot), file };
  return fetched;
}

const liveScenarios: Record<string, Scenario> = {
  "live: the fixture environment becomes a plan": async report => {
    const got = await live(report);
    if (!got) return;
    const { project, snapshot, secrets } = got;
    const read = json<PlanJson>(project.cli("plan", "--json", "--show-values").out);
    const plan = read!.plan;
    const by = (name: string) => plan.services.find(service => service.name === name);
    report.check("no IaC file was needed: the directory holds nothing but rlocal's state", readdirSync(project.dir).join(",") === ".railway" && readdirSync(project.path(".railway")).join(",") === "local", project.dir.replace(`${REPO}/`, ""));
    report.check("the plan has the environment's seven services", plan.services.map(service => service.name).sort().join(",") === "api,cache,db,heartbeat,hello,web,worker", plan.services.map(service => service.name).join(", "));
    const kinds = plan.services.map(service => `${service.name}:${service.engine ?? service.kind}${service.cron ? "+cron" : ""}`).sort().join(" ");
    report.check("with the right kinds", kinds === "api:image cache:redis db:postgres heartbeat:function+cron hello:function web:image worker:image", kinds);
    report.check("ports: api and web 8080 (their domains' target port), hello 3000, Postgres 5432, Redis 6379", by("api")?.port === 8080 && by("web")?.port === 8080 && by("hello")?.port === 3000 && by("db")?.tcp[0]?.internal === 5432 && by("cache")?.tcp[0]?.internal === 6379, `api ${by("api")?.port}, web ${by("web")?.port}, hello ${by("hello")?.port}, db ${by("db")?.tcp[0]?.internal}, cache ${by("cache")?.tcp[0]?.internal}`);
    const volumes = FIXTURE.volumes.map(volume => `${volume.service}:${volume.volumeName}@${volume.mountPath}`).sort().join(" ");
    const planned = plan.services.flatMap(service => service.volumes.map(volume => `${service.name}:${volume.volume}@${volume.mountPath}`)).sort().join(" ");
    report.check("volumes: the environment's three, by name, at their mount paths", planned === volumes, planned);
    const api = by("api")!;
    report.check("api reads db and cache through references, as in the environment", ["DATABASE_URL:db.DATABASE_URL", "REDIS_URL:cache.REDIS_URL"].every(ref => api.refs.some(reference => `${reference.variable}:${reference.target}.${reference.output}` === ref)), api.refs.map(reference => `${reference.variable} -> ${reference.target}.${reference.output}`).join(", "));
    report.check("private references point at the local private network", api.env.DATABASE_URL?.masked === "postgresql://postgres:•••@db.railway.internal:5432/railway" && /^redis:\/\/default:•••@cache\.railway\.internal:6379$/.test(api.env.REDIS_URL?.masked ?? ""), `${api.env.DATABASE_URL?.masked}; ${api.env.REDIS_URL?.masked}`);
    const local = `${plan.slug}.localhost`;
    report.check("public references point at the local routes, not the environment's domains", api.env.WEB_ORIGIN?.value.startsWith(`http://web.${local}`) === true && by("web")?.env.API_URL?.value.startsWith(`http://api.${local}`) === true, `${api.env.WEB_ORIGIN?.value}; ${by("web")?.env.API_URL?.value}`);
    const everything = JSON.stringify(plan);
    const liveNames = [...snapshot.services.flatMap(service => service.serviceDomains.map(domain => domain.domain)), ...snapshot.services.flatMap(service => service.tcpProxies.map(proxy => `${proxy.domain}:${proxy.proxyPort}`))];
    report.check("nothing in the plan points at the live environment's own addresses", liveNames.length >= 3 && liveNames.every(name => !everything.includes(name)), `${liveNames.length} live addresses checked: ${liveNames.join(", ")}`);
    const images = plan.services.map(service => [service.name, service.deployed?.image, service.deployed?.digest, service.deployed?.deploymentId] as const);
    report.check("every service is planned on the image its running deployment ran, pinned to its digest", images.every(([name, image, digest, deployment]) => image === FIXTURE.services[name]?.image && /^sha256:[0-9a-f]{64}$/.test(digest ?? "") && deployment === FIXTURE.services[name]?.deploymentId) && plan.services.every(service => !service.build && service.image.includes("@sha256:")), images.map(([name, image, digest]) => `${name} ${image}@${digest?.slice(7, 19)}`).join(", "));
    report.check("the database's password is the environment's, not a generated one", by("db")?.env.POSTGRES_PASSWORD?.origin === "environment" && by("db")?.env.POSTGRES_PASSWORD?.value === snapshot.services.find(service => service.name === "db")!.rendered.POSTGRES_PASSWORD && !("db.POSTGRES_PASSWORD" in project.state().secrets), "origin: environment; nothing generated for it in state.json");
    report.check("plan says it read the environment, and from where", read?.environment?.truth === "environment" && project.cli("plan").out.includes(`environment production of ${snapshot.project.name}`), `environment production of ${snapshot.project.name}`);
  },

  "live: the environment's secrets stay out of what rlocal prints": async report => {
    const got = await live(report);
    if (!got) return;
    const { project, secrets, file } = got;
    report.check("the environment has secrets to protect (database, cache and session)", secrets.length >= 3, `${secrets.length} distinct secret values read`);
    report.check("what was read is kept with mode 0600, beside state.json", (statSync(file).mode & 0o777) === 0o600 && (statSync(project.path(".railway", "local", "state.json")).mode & 0o777) === 0o600, "environment.json 0600, state.json 0600");
    report.check("state.json holds ids and names, no value", !holds(readFileSync(project.path(".railway", "local", "state.json"), "utf8"), secrets), "no secret in state.json");
    for (const args of [["plan"], ["plan", "--json"], ["env", "api"], ["env", "api", "--json"], ["env", "db"], ["env", "db", "--json"], ["env", "cache", "--json"]]) {
      const ran = project.cli(...args);
      report.check(`rlocal ${args.join(" ")} prints no secret`, ran.status === 0 && !holds(ran.out, secrets), `${ran.out.length} bytes searched for ${secrets.length} values`);
    }
    const shown = project.cli("plan", "--json", "--show-values");
    report.check("and prints them when --show-values asks (so the checks above can fail)", secrets.every(secret => shown.out.includes(secret)), `${secrets.length} of ${secrets.length} found with --show-values`);
  },

  "live: up --only api runs the environment's api, db and cache here": async report => {
    const got = await live(report);
    if (!got) return;
    const { project, snapshot, secrets } = got;
    const before = snapshot.services.map(service => `${service.name}=${service.deployed?.id}`).sort().join(",");
    const eventsFile = project.path("events.jsonl");
    const up = project.cli("up", "--only", "api", "--events", eventsFile);
    if (!report.check("rlocal up --only api exits 0", up.status === 0, seconds(up.ms))) {
      console.log(up.out.replace(/H4sI[A-Za-z0-9+/=]+/g, "…").split("\n").slice(-30).join("\n"));
      return;
    }
    const slug = project.slug();
    const running = Object.entries(project.containers(false)).map(([name]) => name.replace(`${slug}-`, "").replace(/-1$/, "")).sort();
    report.check("api, db and cache are running (and the router); the other four are off", running.join(",") === "api,cache,db,railway-router", running.join(", "));
    const image = (service: string) => docker("inspect", `${slug}-${service}-1`, "--format", "{{.Config.Image}}");
    const digests = ["api", "db", "cache"].map(service => [service, image(service), snapshot.services.find(candidate => candidate.name === service)!.deployed!.imageDigest!] as const);
    report.check("each runs the image digest its deployment in the environment ran: nothing was built", digests.every(([, running, digest]) => running.endsWith(`@${digest}`)) && !up.out.includes("\nBuild\n"), digests.map(([service, , digest]) => `${service} @${digest.slice(7, 19)}`).join(", "));
    report.check("up said so, per service", ["api", "cache", "db"].every(service => new RegExp(`✓\\s+${service}\\s+\\S+@sha256:`).test(up.out)) && up.out.includes("Images the environment deployed"), "Images the environment deployed: api, cache, db");

    const check = project.cli("check", "--json");
    const results = json<Array<{ ok: boolean; subject: string; what: string }>>(check.out, "[") ?? [];
    report.check("rlocal check passes", check.status === 0 && results.length >= 5 && results.every(result => result.ok), `${results.filter(result => result.ok).length} of ${results.length}: ${results.map(result => `${result.subject} ${result.what}`).join(", ")}`);
    const health = await project.http("api", "/health");
    const status = await apiStatus(project);
    report.check("GET /health on the api through the local router", health.status === 200, `HTTP ${health.status}`);
    report.check("the api logged in to Postgres and Redis with the environment's credentials", Boolean(status?.postgres?.ok && status?.redis?.ok), `${status?.postgres?.version}; redis counter ${status?.redis?.requests}`);
    report.check("its pre-deploy command (the environment's) ran", Boolean(status?.migrations?.ok) && status.migrations.runs === 1, `${status?.migrations?.runs} migration run`);
    report.check("its Railway-provided variables describe this copy", status?.api?.privateDomain === "api.railway.internal" && String(status?.api?.publicDomain).includes(".localhost"), `${status?.api?.publicDomain}`);
    const password = docker("exec", `${slug}-db-1`, "sh", "-c", 'printf %s "$POSTGRES_PASSWORD"');
    report.check("the database was initialised with the environment's password", password.length > 8 && password === snapshot.services.find(service => service.name === "db")!.rendered.POSTGRES_PASSWORD, "container's POSTGRES_PASSWORD equals the environment's (compared, not printed)");
    const overTcp = docker("exec", `${slug}-db-1`, "sh", "-c", 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$RAILWAY_PRIVATE_DOMAIN" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select 6*7"');
    report.check("and accepts it over the network (password login, not loopback trust)", overTcp === "42", `select 6*7 = ${overTcp}`);
    const marker = docker("exec", `${slug}-db-1`, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select to_regclass('public.fixture_marker') is null"`);
    report.check("the data is this machine's own, fresh volume (the fixture's rows are not here)", marker === "t" && project.volumes().some(volume => volume.endsWith("_db-volume")), `fixture_marker absent; volumes ${project.volumes().map(volume => volume.replace(`${slug}_`, "")).join(", ")}`);

    const list = events(eventsFile);
    const text = readFileSync(eventsFile, "utf8");
    report.check("--events wrote one JSON line per stage", list.length >= 15 && list[0]?.stage === "up-start" && list.at(-1)?.stage === "up-end" && list.at(-1)?.ok === true, `${list.length} events, up-end ok in ${list.at(-1)?.ms} ms`);
    report.check("api: queued, image (deployed), pre-deploy start and end (exit 0), starting, healthy, ready", stagesOf(list, "api").join(",") === "queued,image,pre-deploy-start,pre-deploy-end,starting,healthy,ready" && list.find(event => event.stage === "pre-deploy-end")?.exitCode === 0 && list.find(event => event.stage === "image" && event.service === "api")?.use === "deployed", stagesOf(list, "api").join(" → "));
    report.check("db and cache: queued, image, starting, healthy, ready", ["db", "cache"].every(service => stagesOf(list, service).join(",") === "queued,image,starting,healthy,ready"), stagesOf(list, "db").join(" → "));

    const outputs = [up.out, check.out, project.cli("status").out, project.cli("status", "--json").out, project.cli("check").out, text];
    const feed = project.path(".railway", "local", "router", "site", "_rlocal", "state.json");
    if (existsSync(feed)) outputs.push(readFileSync(feed, "utf8"));
    report.check("no secret in what up, status, check, the events file or the state feed printed", outputs.every(output => !holds(output, secrets)), `${outputs.length} outputs, ${outputs.reduce((sum, output) => sum + output.length, 0)} bytes searched`);

    const again = project.cli("up");
    report.check("a second up with no flag keeps the environment and the slice, and replaces nothing", again.status === 0 && ["api", "cache", "db"].every(service => new RegExp(`✓\\s+${service}\\s.*unchanged`).test(again.out)), seconds(again.ms));

    // The environment is only ever read.
    const reread = project.cli("plan", "--from-environment", `${FIXTURE.projectId}/${FIXTURE.environmentId}`, "--target", "raildev", "--json");
    const after = readSnapshot(got.file).services.map(service => `${service.name}=${service.deployed?.id}`).sort().join(",");
    report.check("the environment's deployments are the same after as before", reread.status === 0 && after === before, `${after.split(",").length} deployments unchanged`);
  },

  "live: --tree api builds the api from the working tree, the rest stay deployed": async report => {
    const got = await live(report);
    if (!got) return;
    const project = demo("henv-tree");
    try {
      writeFileSync(project.path("environment.json"), readFileSync(got.file), { mode: 0o600 });
      const planned = json<PlanJson>(project.cli("plan", "--from-environment", "environment.json", "--only", "api", "--tree", "api", "--json").out);
      const api = planned?.plan.services.find(service => service.name === "api");
      report.check("plan: api is built from ./apps/api, db and cache run deployed images", api?.build?.context === project.path("apps", "api") && api.tree === true && planned!.plan.services.filter(service => service.deployed).map(service => service.name).sort().join(",") === "cache,db", `api: ${api?.build?.builder} ${api?.build?.context.replace(project.dir, ".")}`);
      const differs = planned?.environment?.differences ?? [];
      report.check("plan shows what differs between the IaC file and the environment", differs.some(row => row.resource === "api" && row.field === "source" && row.file === "code in ./apps/api" && row.environment === "image oven/bun:1.4") && differs.some(row => row.resource === "uploads" && row.file === "declared" && !row.environment), `${differs.length} differences, e.g. api source: file "code in ./apps/api", environment "image oven/bun:1.4"; bucket uploads only in the file`);
      report.check("the differences carry no secret", !holds(JSON.stringify(differs), got.secrets), `${differs.length} rows searched`);
      const eventsFile = project.path("events.jsonl");
      const up = project.cli("up", "--events", eventsFile);
      if (!report.check("rlocal up exits 0", up.status === 0, seconds(up.ms))) {
        console.log(up.out.split("\n").slice(-30).join("\n"));
        return;
      }
      const slug = project.slug();
      const image = docker("inspect", `${slug}-api-1`, "--format", "{{.Config.Image}}");
      report.check("the api container runs the image built here", image.startsWith(`rlocal/${slug}-api:`), image);
      report.check("with the working tree's start and pre-deploy commands", up.out.includes("pre-deploy: bun run src/migrate.ts"), "pre-deploy: bun run src/migrate.ts");
      const list = events(eventsFile);
      const built = list.find(event => event.stage === "built" && event.service === "api");
      report.check("events: api building then built, with the builder and the time", stagesOf(list, "api").slice(0, 3).join(",") === "queued,building,built" && built?.builder === "railpack" && typeof built?.ms === "number", `built by ${built?.builder} in ${built?.ms} ms${built?.cached ? " (cache hit)" : ""}`);
      const status = await apiStatus(project);
      report.check("and it works against the deployed db and cache with the environment's credentials", Boolean(status?.postgres?.ok && status?.redis?.ok && status?.migrations?.ok), `${status?.postgres?.version}; ${status?.migrations?.runs} migration run`);
      const check = project.cli("check");
      report.check("rlocal check passes", check.status === 0, lastLine(check.out));
    } finally {
      remove(project);
    }
  },

  "live: --truth file runs the IaC file, with the environment's deployed images": async report => {
    const got = await live(report);
    if (!got) return;
    const project = demo("henv-file");
    try {
      writeFileSync(project.path("environment.json"), readFileSync(got.file), { mode: 0o600 });
      writeFileSync(project.path(".railway", "local.env"), "PAYMENTS_API_KEY=local-test-key\n");
      const planned = json<PlanJson>(project.cli("plan", "--from-environment", "environment.json", "--truth", "file", "--only", "api", "--json", "--show-values").out);
      const by = (name: string) => planned?.plan.services.find(service => service.name === name);
      report.check("the plan is the file's project (its name, its bucket), not the environment's", planned?.plan.project === "launchpad" && planned.environment?.truth === "file" && by("api")?.env.BUCKET_NAME?.value === "uploads-local", `${planned?.plan.project}; BUCKET_NAME ${by("api")?.env.BUCKET_NAME?.value}`);
      report.check("api is not rebuilt: it is planned on the image the environment deployed", by("api")?.deployed?.image === "oven/bun:1.4" && !by("api")?.build, `${by("api")?.deployed?.image}@${by("api")?.deployed?.digest?.slice(7, 19)}`);
      const live = got.snapshot.services.find(service => service.name === "db")!.rendered.POSTGRES_PASSWORD;
      report.check("the database gets the file's generated password: no data is mounted, so the environment's is not used", by("db")?.env.POSTGRES_PASSWORD?.origin === "generated" && by("db")?.env.POSTGRES_PASSWORD?.value !== live, "origin: generated");
      const up = project.cli("up");
      if (!report.check("rlocal up exits 0", up.status === 0, seconds(up.ms))) {
        console.log(up.out.replace(/H4sI[A-Za-z0-9+/=]+/g, "…").split("\n").slice(-30).join("\n"));
        return;
      }
      const slug = project.slug();
      report.check("nothing was built", !up.out.includes("\nBuild\n") && docker("inspect", `${slug}-api-1`, "--format", "{{.Config.Image}}").startsWith("oven/bun@sha256:"), docker("inspect", `${slug}-api-1`, "--format", "{{.Config.Image}}").slice(0, 40));
      const status = await apiStatus(project);
      report.check("the deployed api image runs with the commands it was deployed with, on the file's wiring", Boolean(status?.postgres?.ok && status?.redis?.ok && status?.migrations?.ok && status?.bucket?.ok) && status?.api?.project === "launchpad" && status?.api?.paymentsKeySet === true, `postgres ${status?.postgres?.ok}, redis ${status?.redis?.ok}, bucket ${status?.bucket?.ok}, migrations ${status?.migrations?.runs}, project ${status?.api?.project}`);
      const check = project.cli("check");
      report.check("rlocal check passes", check.status === 0, lastLine(check.out));
      report.check("no secret of the environment in what was printed", ![up.out, check.out, project.cli("plan").out, project.cli("env", "api").out].some(output => holds(output, got.secrets)), "up, check, plan, env api");
    } finally {
      remove(project);
    }
  },
};

// ---- local Docker only -------------------------------------------------------

/** The synthetic environment, with the api deployed from code (`railway up`) at an image nobody can pull. */
function unpullable(target: "api" | "web"): EnvironmentFacts {
  const snapshot = syntheticFacts({ api: "up", apiImage: "registry.rlocal.invalid/launchpad/api:2c3020d5" });
  const api = snapshot.services.find(service => service.name === "api")!;
  // Only what the demo's api needs to start: the bucket and shared variables are not this scenario's subject.
  for (const name of ["BUCKET_NAME", "BUCKET_SECRET_ACCESS_KEY", "TEAM_TOKEN", "PAYMENTS_API_KEY", "REPLICA_DSN", "DB_VIA_PROXY", "WEB_CALLBACK", "STRIPE"]) delete api.config.variables![name];
  api.sealed = [];
  api.config.deploy!.healthcheckTimeout = 120;
  snapshot.buckets = [];
  // Real, pullable images for the two databases; no digest, so the tag is what is deployed.
  for (const service of snapshot.services) {
    if (service.name !== "api" && service.deployed) delete service.deployed.imageDigest;
  }
  if (target === "web") {
    const web = snapshot.services.find(service => service.name === "web")!;
    web.deployed = { id: "dep-web", status: "SUCCESS", image: "registry.rlocal.invalid/launchpad/web:5960e378", imageDigest: `sha256:${"b".repeat(64)}` };
    web.config.source = { image: "registry.rlocal.invalid/launchpad/web:5960e378" };
    delete web.config.networking!.customDomains;
    web.customDomains = [];
  }
  return snapshot;
}

const localScenarios: Record<string, Scenario> = {
  "a deployed image that cannot be pulled": async report => {
    const project = demo("henv-pull");
    try {
      // Away from .railway/railway.ts: this scenario is the environment alone, with the code in the tree.
      rmSync(project.path(".railway", "railway.ts"));
      writeFileSync(project.path("environment.json"), JSON.stringify(unpullable("api")), { mode: 0o600 });
      const eventsFile = project.path("events.jsonl");
      const up = project.cli("up", "--from-environment", "environment.json", "--only", "api", "--events", eventsFile);
      if (!report.check("rlocal up exits 0", up.status === 0, seconds(up.ms))) {
        console.log(up.out.split("\n").slice(-30).join("\n"));
        return;
      }
      report.check("it says, for api, that the deployed image is not pullable and that it builds instead", /!\s+api\s+not pullable here; building from the working tree/.test(up.out) && up.out.includes("registry.rlocal.invalid/launchpad/api@sha256:") && up.out.includes("Built from the working tree instead"), up.out.split("\n").find(line => line.includes("cannot be pulled here"))?.trim().slice(0, 150) ?? "");
      report.check("and names the registry's own error", /cannot be pulled here: .*(no such host|lookup|not found|refused|denied|timeout|bad gateway)/i.test(up.out), up.out.match(/cannot be pulled here: (.*?)\. Built/)?.[1]?.slice(0, 110) ?? "");
      report.check("db and cache still run the deployed images", /✓\s+db\s+ghcr\.io\/railwayapp-templates\/postgres-ssl:18/.test(up.out) && /✓\s+cache\s+redis:8\.2/.test(up.out), "db postgres-ssl:18, cache redis:8.2");
      const slug = project.slug();
      const image = docker("inspect", `${slug}-api-1`, "--format", "{{.Config.Image}}");
      report.check("api was built from ./apps/api and is healthy", image.startsWith(`rlocal/${slug}-api:`) && /✓\s+api\s+healthy at \/health/.test(up.out), image);
      const list = events(eventsFile);
      const decided = list.find(event => event.stage === "image" && event.service === "api");
      report.check("the events say the same: image (use: build, with the reason), building, built", decided?.use === "build" && /cannot be pulled here/.test(String(decided?.reason)) && stagesOf(list, "api").slice(0, 4).join(",") === "queued,image,building,built", stagesOf(list, "api").join(" → "));
      const status = await apiStatus(project);
      report.check("the api authenticates to the database and cache with the environment's credentials", Boolean(status?.postgres?.ok && status?.redis?.ok), `${status?.postgres?.version}`);
      const plan = project.cli("plan");
      const noted = json<PlanJson>(project.cli("plan", "--json").out)?.plan.warnings.find(note => note.subject === "api" && note.message.includes("Built from the working tree instead"));
      report.check("plan afterwards describes what runs: no pending change, and the reason is still shown", plan.out.includes("No changes to configuration") && plan.out.includes("Needs attention") && Boolean(noted), `No changes to configuration; api: ${noted?.message.slice(0, 60)}…`);
      const check = project.cli("check");
      report.check("rlocal check passes", check.status === 0, lastLine(check.out));
      const again = project.cli("up");
      report.check("a second up tries the image again, builds again from cache, and replaces nothing", again.status === 0 && /api\s+not pullable here/.test(again.out) && /✓\s+api\s+healthy.*unchanged/.test(again.out), seconds(again.ms));

      // An image-only service has nothing to fall back on.
      writeFileSync(project.path("environment.json"), JSON.stringify(unpullable("web")), { mode: 0o600 });
      const before = Object.keys(project.containers(false)).length;
      const web = project.cli("up", "--from-environment", "environment.json", "--only", "web", "--events", eventsFile);
      report.check("an image-only service whose image cannot be pulled stops up, naming it", web.status === 1 && /✗\s+web\s+the image its deployment ran \(registry\.rlocal\.invalid\/launchpad\/web@sha256:\S+\) cannot be pulled here/.test(web.out) && web.out.includes("no code for it in this directory"), web.out.split("\n").find(line => line.includes("✗"))?.trim().slice(0, 140) ?? `exit ${web.status}`);
      report.check("and nothing was started or replaced for it", Object.keys(project.containers(false)).length === before && !Object.keys(project.containers()).some(name => name.includes("-web-")), `${before} containers, as before`);
      const failure = events(eventsFile).filter(event => event.service === "web").map(event => `${event.stage}${event.use ? `(${event.use})` : ""}`);
      report.check("the events record it: image (use: fail), then up-end not ok", failure.join(",") === "queued,image(fail)" && events(eventsFile).at(-1)?.ok === false, failure.join(" → "));
    } finally {
      remove(project);
    }
  },

  "data brings its own credentials": async report => {
    const project = demo("henv-data");
    const data = join(TMP, "henv-data-fork");
    // Over the network name, not loopback: the image trusts 127.0.0.1 without a password.
    const psql = (sql: string, overTcp = false) =>
      docker("exec", `${project.slug()}-db-1`, "sh", "-c", `${overTcp ? 'PGPASSWORD="$POSTGRES_PASSWORD" ' : ""}psql ${overTcp ? '-h "$RAILWAY_PRIVATE_DOMAIN" ' : ""}-U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "${sql}"`);
    try {
      spawnSync("docker", ["run", "--rm", "-v", `${TMP}:/tmp-root`, "alpine:3.20", "rm", "-rf", "/tmp-root/henv-data-fork"], { stdio: "ignore" });
      // 1. A normal run: rlocal generates the password and Postgres initialises with it.
      const first = project.cli("up", "--only", "api");
      if (!report.check("a normal up: the database is initialised with a generated password", first.status === 0, seconds(first.ms))) {
        console.log(first.out.split("\n").slice(-30).join("\n"));
        return;
      }
      const slug = project.slug();
      const original = project.state().secrets["db.POSTGRES_PASSWORD"]!;
      psql("create table h3_orders as select g as id, g * 7 as amount from generate_series(1, 5000) g; create table h3_marker as select 'written by the first run'::text as note");
      const sum = psql("select count(*) || ':' || sum(amount) from h3_orders");
      report.check("rows are written to it", sum === "5000:87517500", sum);

      // 2. Keep the data directory, the way a forked volume arrives: files on disk, no rlocal state.
      project.cli("down");
      mkdirSync(data, { recursive: true });
      const copied = spawnSync("docker", ["run", "--rm", "-v", `${slug}_db-data:/from:ro`, "-v", `${data}:/to`, "alpine:3.20", "sh", "-c", "cp -a /from/. /to/ && ls /to"], { encoding: "utf8" });
      report.check("the data directory is copied out of the volume", copied.status === 0 && copied.stdout.includes("pgdata"), `${data.replace(`${REPO}/`, "")}: ${copied.stdout.trim().split("\n").join(", ")}`);
      project.cli("down", "--volumes");
      rmSync(project.path(".railway", "local"), { recursive: true, force: true });
      const volumesLeft = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`);
      report.check("rlocal's state is wiped: no volume, no state.json, no remembered password", volumesLeft === "" && !existsSync(project.path(".railway", "local", "state.json")), "0 volumes, .railway/local removed");

      // 3. Mounted with nothing to say whose data it is: refused, with the reason.
      const refused = project.cli("up", "--only", "api", "--mount", `db=${data}`);
      report.check("--mount with no credentials for existing data is refused, not started", refused.status === 1 && refused.out.includes("already holds this database's data") && refused.out.includes("--from-environment") && Object.keys(project.containers()).filter(name => name.includes("-db-")).length === 0, lastLine(refused.out).slice(0, 150));
      const generatedThen = project.state().secrets["db.POSTGRES_PASSWORD"];
      report.check("(the password it would have generated is not the data's)", Boolean(generatedThen) && generatedThen !== original, "a new, different secret");

      // 4. The same mount, with the source environment described the way --from-environment reads one.
      const snapshot = syntheticFacts({ postgresPassword: original });
      snapshot.services = snapshot.services.filter(service => service.name === "db").map(service => ({ ...service, deployed: undefined }));
      snapshot.volumes = snapshot.volumes.filter(volume => volume.name === "db-volume");
      snapshot.buckets = [];
      snapshot.sharedVariables = {};
      writeFileSync(project.path("source-environment.json"), JSON.stringify(snapshot), { mode: 0o600 });
      rmSync(project.path(".railway", "local"), { recursive: true, force: true });
      const eventsFile = project.path("events.jsonl");
      const up = project.cli("up", "--from-environment", "source-environment.json", "--truth", "file", "--only", "api", "--mount", `db=${data}`, "--events", eventsFile);
      if (!report.check("up with --mount and the source environment exits 0", up.status === 0, seconds(up.ms))) {
        console.log(up.out.split("\n").slice(-30).join("\n"));
        return;
      }
      const plan = project.plan();
      const db = plan.services.find(service => service.name === "db")!;
      report.check("the database's password is the source environment's, and none was generated", db.env.POSTGRES_PASSWORD?.value === original && db.env.POSTGRES_PASSWORD.origin === "environment" && !("db.POSTGRES_PASSWORD" in project.state().secrets), "origin: environment; state.json has no db.POSTGRES_PASSWORD");
      report.check("the api's DATABASE_URL carries the same password", plan.services.find(service => service.name === "api")!.env.DATABASE_URL?.value === `postgresql://postgres:${original}@db.railway.internal:5432/railway`, "postgresql://postgres:•••@db.railway.internal:5432/railway");
      const mounts = docker("inspect", `${slug}-db-1`, "--format", "{{range .Mounts}}{{.Type}}:{{.Source}}->{{.Destination}} {{end}}");
      report.check("the database container runs on the mounted directory, not a new volume", mounts.includes(`bind:${data}->/var/lib/postgresql/data`) && !project.volumes().some(volume => volume.includes("db-data")), mounts.trim());
      const logs = docker("logs", `${slug}-db-1`);
      const logText = `${logs}\n${spawnSync("docker", ["logs", `${slug}-db-1`], { encoding: "utf8" }).stderr ?? ""}`;
      report.check("Postgres did not initialise again", /Skipping initialization/i.test(logText) && !/database system was initialized|initdb: /.test(logText), logText.split("\n").find(line => /Skipping initialization/i.test(line))?.trim() ?? "no init line");
      report.check("the rows from the first run are there", psql("select count(*) || ':' || sum(amount) from h3_orders") === sum && psql("select note from h3_marker") === "written by the first run", `${psql("select count(*) || ':' || sum(amount) from h3_orders")}; marker "${psql("select note from h3_marker")}"`);
      report.check("the database accepts the source's password over the network", psql("select 6*7", true) === "42", "password login at db.railway.internal, select 6*7 = 42");
      const wrong = docker("exec", `${slug}-db-1`, "sh", "-c", `PGPASSWORD="${generatedThen}" psql -h "$RAILWAY_PRIVATE_DOMAIN" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select 1" 2>&1 | tail -1`);
      report.check("and rejects the password rlocal would have generated", /password authentication failed/.test(wrong), wrong.slice(0, 90));
      const status = await apiStatus(project);
      report.check("the api authenticates and its migration ran against the existing data", Boolean(status?.postgres?.ok && status?.migrations?.ok), `${status?.postgres?.version}; migrations ran ${status?.migrations?.runs} time(s) in total`);
      const check = project.cli("check");
      report.check("rlocal check: api logs in to db along DATABASE_URL", check.status === 0 && /api\s+DATABASE_URL\s+→\s+db\.railway\.internal:5432\s+logged in/.test(check.out), lastLine(check.out));
      report.check("no command printed the password", ![up.out, check.out, project.cli("env", "db").out, project.cli("plan").out, project.cli("status").out, readFileSync(eventsFile, "utf8")].some(output => output.includes(original)), "up, check, env db, plan, status, events");

      // 5. Again, with the directory now also this run's: nothing is re-initialised or replaced.
      const again = project.cli("up");
      report.check("up again on the same directory keeps the container and the data", again.status === 0 && /✓\s+db\s+accepting connections\s+unchanged/.test(again.out) && psql("select count(*) from h3_orders") === "5000", seconds(again.ms));
      project.cli("down");
      const third = project.cli("up");
      report.check("and after down / up: same password, same rows, no init", third.status === 0 && psql("select count(*) from h3_orders", true) === "5000" && (await apiStatus(project))?.postgres?.ok === true, seconds(third.ms));
    } finally {
      remove(project);
      spawnSync("docker", ["run", "--rm", "-v", `${TMP}:/tmp-root`, "alpine:3.20", "rm", "-rf", "/tmp-root/henv-data-fork"], { stdio: "ignore" });
      rmSync(data, { recursive: true, force: true });
    }
  },

  "patience: the start deadline is the service's own, and can be raised": async report => {
    const slow = new Project("slow-start", "henv-slow");
    const never = new Project("unhealthy", "henv-never");
    try {
      const eventsFile = slow.path("events.jsonl");
      const impatient = slow.cli("up", "--events", eventsFile);
      report.check("a service slower than its own healthcheck timeout (5s) fails by default", impatient.status === 1 && impatient.out.includes("healthcheck failed") && impatient.ms < 60_000, `exit ${impatient.status} in ${seconds(impatient.ms)}`);
      const first = events(eventsFile);
      const unhealthy = first.find(event => event.stage === "unhealthy");
      report.check("events: starting, then unhealthy with its last log lines; up-end not ok", stagesOf(first, "web").join(",") === "queued,starting,unhealthy" && (unhealthy?.lastLines as string[]).some(line => line.includes("warming up for 25 seconds")) && first.at(-1)?.ok === false, `${stagesOf(first, "web").join(" → ")}; last line "${(unhealthy?.lastLines as string[] | undefined)?.at(-1)}"`);
      rmSync(eventsFile);
      const patient = slow.cli("up", "--start-timeout", "90", "--events", eventsFile);
      report.check("with --start-timeout 90 the same service comes up", patient.status === 0 && /✓\s+web\s+healthy at \//.test(patient.out) && patient.ms > 20_000, `exit ${patient.status} in ${seconds(patient.ms)}`);
      report.check("events: starting, healthy, ready", stagesOf(events(eventsFile), "web").join(",") === "queued,starting,healthy,ready", stagesOf(events(eventsFile), "web").join(" → "));
      const kept = slow.cli("plan");
      report.check("the longer wait is remembered: plan shows no pending change", kept.out.includes("No changes to configuration"), "No changes to configuration");
      slow.cli("down");
      const fromEnv = spawnSync(join(REPO, "bin", "rlocal"), ["up", "--start-timeout", "auto"], { cwd: slow.dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: slow.instance, RLOCAL_START_TIMEOUT: "90" } });
      report.check("RLOCAL_START_TIMEOUT=90 does the same without the flag", fromEnv.status === 0, `exit ${fromEnv.status}`);
      remove(slow);

      const neverEvents = never.path("events.jsonl");
      const short = never.cli("up", "--start-timeout", "4", "--events", neverEvents);
      const line = short.out.split("\n").find(text => text.includes("did not become ready")) ?? "";
      report.check("a service that never becomes ready fails at the limit asked for", short.status === 1 && short.ms < 40_000, `exit ${short.status} in ${seconds(short.ms)}`);
      report.check("the message names the service, the limit and where it came from, and how to raise it", /✗\s+web\s+did not become ready within 4s \(--start-timeout 4\)\. Give it longer with --start-timeout <seconds> or RLOCAL_START_TIMEOUT\./.test(line), line.trim().slice(0, 150));
      report.check("and quotes the last thing the service logged", /Last thing it logged: \S+/.test(line), line.slice(line.indexOf("Last thing")).slice(0, 110));
      const timeout = events(neverEvents).find(event => event.stage === "timeout");
      report.check("events: a timeout stage for web with the reason and its last log lines", timeout?.service === "web" && /within 4s/.test(String(timeout?.reason)) && (timeout?.lastLines as string[]).length > 0, `timeout; ${(timeout?.lastLines as string[] | undefined)?.length} log lines`);
    } finally {
      remove(slow);
      remove(never);
    }
  },

  "events for the ways a bring-up fails": async report => {
    const predeploy = new Project("failing-predeploy", "henv-ev1");
    const crash = new Project("crash-loop", "henv-ev2");
    const build = new Project("failing-build", "henv-ev3");
    try {
      // One at a time, each removed before the next: rlocal has five router ports to choose from,
      // and this machine runs other stacks.
      const run = (project: Project) => {
        const file = project.path("events.jsonl");
        const up = project.cli("up", "--events", file);
        const list = events(file);
        remove(project);
        return { up, list };
      };
      const first = run(predeploy);
      const end = first.list.find(event => event.stage === "pre-deploy-end");
      report.check("a failing pre-deploy: pre-deploy-start, then pre-deploy-end with exit code 7 and its output", first.up.status === 1 && stagesOf(first.list, "job").join(",") === "queued,pre-deploy-start,pre-deploy-end" && end?.exitCode === 7 && (end?.lastLines as string[]).includes("migration 3 failed"), `exitCode ${end?.exitCode}; lastLines ${JSON.stringify(end?.lastLines)}`);
      report.check("the human output is what it was", /job\s+exited 7/.test(first.up.out) && first.up.out.includes("migration 3 failed"), "job  exited 7 / migration 3 failed");
      const second = run(crash);
      const crashed = second.list.find(event => event.stage === "crashed");
      report.check("a crash loop: crashed, with the reason and the service's last words", second.up.status === 1 && Boolean(crashed) && /keeps crashing|exited/.test(String(crashed?.reason)) && (crashed?.lastLines as string[]).some(line => line.includes("fatal: cannot open config")), `${crashed?.reason}; "${(crashed?.lastLines as string[] | undefined)?.at(-1)}"`);
      const third = run(build);
      const failed = third.list.find(event => event.stage === "build-failed");
      report.check("a failing build: building, then build-failed with the builder, the time and the log's tail", third.up.status === 1 && stagesOf(third.list, "app").join(",") === "queued,building,build-failed" && typeof failed?.ms === "number" && (failed?.lastLines as string[]).some(line => line.includes("the build is broken on purpose")), failed ? `${failed.builder}, ${failed.ms} ms` : `no build-failed event; stages ${stagesOf(third.list, "app").join(",")}; up-end error: ${String(third.list.at(-1)?.error ?? "none").slice(0, 200)}; last line: ${lastLine(third.up.out).slice(0, 200)}`);
      report.check("every run ends with up-end, ok false", [first, second, third].every(result => result.list.at(-1)?.stage === "up-end" && result.list.at(-1)?.ok === false), "up-end ok:false ×3");
    } finally {
      remove(predeploy);
      remove(crash);
      remove(build);
    }
  },
};

export async function environmentSuite(report: Report, options: { only?: string; skipLive?: boolean } = {}): Promise<void> {
  const chosen = { ...(options.skipLive ? {} : liveScenarios), ...localScenarios };
  try {
    for (const [name, run] of Object.entries(chosen)) {
      if (options.only && !name.includes(options.only)) continue;
      await report.scenario(`environment: ${name}`, () => run(report));
    }
  } finally {
    if (fetched) {
      report.suite("environment: cleanup");
      const slug = slugOf(fetched.project);
      remove(fetched.project);
      const left = docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`);
      const volumes = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`);
      report.check("down --volumes left no container or volume of the live instance", left === "" && volumes === "", slug);
      fetched = undefined;
    }
    rmSync(EMPTY, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const report = new Report("environment");
  await environmentSuite(report, { ...(option("only") ? { only: option("only")! } : {}), skipLive: args.includes("--skip-live") });
  const file = join(REPO, "test", "reports", `${option("name") ?? "environment"}.json`);
  report.write(file);
  const failed = report.failed;
  console.log(`\n${failed.length ? `${failed.length} of ${report.checks.length} checks FAILED` : `${report.checks.length} of ${report.checks.length} checks passed`}  (${file.replace(`${REPO}/`, "")})`);
  for (const check of failed) console.log(`  ✗ ${check.suite}: ${check.name}  ${check.detail}`);
  process.exit(failed.length ? 1 : 0);
}
