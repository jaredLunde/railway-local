import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Project, REPO, docker, httpRequest, seconds, tcp, until } from "./lib.ts";
import type { Report } from "./lib.ts";

// The demo project, from nothing: bring the file up, then assert on what is
// actually running. Every claim the README makes about a resource kind is
// checked here against the real thing.

export async function demoSuite(report: Report): Promise<void> {
  const project = new Project("demo", "e2e", join(REPO, "demo"));
  const container = (service: string, index = 1) => `${project.slug()}-${service}-${index}`;
  const status = async () => (await project.http("api", "/api/status")).json;
  // Long-running containers only: a cron container runs for a moment
  // whenever its schedule fires, which may be mid-test.
  const ids = () => Object.fromEntries(Object.entries(project.containers(false)).filter(([name]) => !name.includes("-heartbeat-")).map(([name, row]) => [name, row.id]));
  const apiCount = (rows: Record<string, string>) => Object.keys(rows).filter(name => name.startsWith(`${project.slug()}-api-`)).length;

  try {
    // The file's preserve() value comes from .railway/local.env, which git ignores: a fresh checkout has none, so the
    // copy is given its own. One that the checkout does have is kept.
    if (!existsSync(project.path(".railway", "local.env"))) writeFileSync(project.path(".railway", "local.env"), "PAYMENTS_API_KEY=harness-payments-key\n");
    report.suite("demo: from nothing");
    project.cli("down", "--volumes");
    const slug = project.slug();
    report.check("no containers or volumes before the run", Object.keys(project.containers()).length === 0 && project.volumes().length === 0, "clean");
    const first = project.cli("up");
    report.check("rlocal up exits 0", first.status === 0, seconds(first.ms));
    if (first.status !== 0) {
      console.log(first.out);
      return;
    }
    const plan = project.plan();
    const origin = (service: string) => `http://${plan.services.find(candidate => candidate.name === service)!.publicDomain}`;

    report.suite("demo: every resource, reached the way the file wires it");
    const web = await project.http("web", "/");
    report.check("web serves the page and got API_URL from the file", web.status === 200 && web.text.includes(`"apiUrl":"${origin("api")}"`), `HTTP ${web.status}`);
    let s = await status();
    report.check("api: Railway-provided variables are set", s.api.environment === "local" && s.api.project === "launchpad" && s.api.privateDomain === "api.railway.internal", `${s.api.privateDomain}, env ${s.api.environment}`);
    report.check("api: generated secret and preserve() value are present", s.api.sessionSecretSet && s.api.paymentsKeySet, "SESSION_SECRET, PAYMENTS_API_KEY");
    report.check("postgres: api queries it through DATABASE_URL", s.postgres.ok, s.postgres.version ?? s.postgres.error);
    report.check("redis: api reads and writes through REDIS_URL", s.redis.ok, s.redis.ok ? `counter at ${s.redis.requests}` : s.redis.error);
    report.check("bucket: api lists objects through the bucket credentials", s.bucket.ok, s.bucket.ok ? s.bucket.bucket : s.bucket.error);
    report.check("function: api calls hello over the private network", s.function.ok && s.function.reply.service === "hello", s.function.url ?? s.function.error);
    report.check("pre-deploy ran exactly once before the api started", s.migrations.ok && s.migrations.runs === 1, `${s.migrations.runs} run`);
    const hello = await project.http("hello", "/");
    report.check("function: hello answers on its public route", hello.status === 200 && hello.json?.service === "hello", `HTTP ${hello.status}`);
    const cors = await project.http("api", "/api/notes");
    report.check("api allows the web origin the file gave it (CORS)", cors.headers["access-control-allow-origin"] === origin("web"), cors.headers["access-control-allow-origin"] ?? "missing");
    const canvas = await httpRequest(plan.router.port, `${slug}.localhost${plan.router.port === 80 ? "" : `:${plan.router.port}`}`, "/");
    report.check("the canvas page is served and lists every reference", canvas.status === 200 && canvas.text.includes("api</b>.DATABASE_URL"), `HTTP ${canvas.status}`);

    report.suite("demo: a request that crosses every service");
    const created = await project.http("api", "/api/notes", { method: "POST", body: { text: `e2e ${new Date().toISOString()}` } });
    report.check("POST a note: row in Postgres, object in the bucket, job in Redis", created.status === 201, `note ${created.json?.id}, ${created.json?.objectKey}`);
    const processed = await until(async () => (await project.http("api", "/api/notes")).json.notes.find((note: any) => note.id === created.json.id), note => Boolean(note?.processed_at), 15_000);
    report.check("the Python worker took the job and marked the note", Boolean(processed?.processed_at) && String(processed?.processed_by).startsWith("worker@"), processed?.processed_by ?? "not processed");
    s = await status();
    report.check("the object is in the bucket", s.bucket.objects >= 1, `${s.bucket.objects} object(s)`);
    report.check("the worker wrote its journal to the volume", docker("exec", container("worker"), "cat", "/data/journal.log").includes(`processed note ${created.json.id}`), "/data/journal.log");
    const replicas = new Set<string>();
    for (let index = 0; index < 24; index += 1) replicas.add((await project.http("api", "/api/notes")).json.servedBy);
    report.check("requests are balanced across 2 api replicas", replicas.size === 2, [...replicas].join(", "));

    report.suite("demo: cron");
    const before = (await status()).cron.runs;
    const run = project.cli("run", "heartbeat");
    const after = (await status()).cron.runs;
    report.check("rlocal run heartbeat starts the cron function, which exits 0", run.status === 0, seconds(run.ms));
    report.check("the cron function wrote to Postgres", after === before + 1, `${before} -> ${after} runs`);
    report.check("the scheduler holds its schedule", docker("exec", container("railway-cron"), "cat", "/etc/rlocal-cron/root").startsWith(`*/5 * * * * docker start ${container("heartbeat")}`), "*/5 * * * *");

    report.suite("demo: from this machine");
    const dbPort = plan.services.find(service => service.name === "db")!.tcp[0]!.host;
    const cachePort = plan.services.find(service => service.name === "cache")!.tcp[0]!.host;
    report.check("Postgres accepts connections on its TCP proxy port", await tcp(dbPort), `localhost:${dbPort}`);
    report.check("Redis accepts connections on its TCP proxy port", await tcp(cachePort), `localhost:${cachePort}`);
    const check = project.cli("check", "--json");
    let checks: Array<{ ok: boolean }> = [];
    try {
      checks = JSON.parse(check.out);
    } catch {}
    report.check("rlocal check: every reference, route and healthcheck", check.status === 0 && checks.length > 0 && checks.every(result => result.ok), `${checks.filter(result => result.ok).length} of ${checks.length} passed`);

    report.suite("demo: secrets stay out of the output");
    const secrets = Object.values(project.state().secrets).filter(value => value.length >= 16);
    const leaks = (text: string) => secrets.filter(secret => text.includes(secret)).length;
    const shown = [first.out, project.cli("plan").out, project.cli("plan", "--json").out, project.cli("env", "api").out, project.cli("env", "db", "--json").out, project.cli("status").out, check.out];
    report.check("no generated secret appears in up, plan, env, status or check output", shown.every(text => leaks(text) === 0), `${secrets.length} secrets, ${shown.length} outputs scanned`);
    report.check("--show-values prints them when asked", leaks(project.cli("env", "db", "--show-values").out) >= 1, "env db --show-values");
    const mode = (file: string) => (statSync(project.path(".railway", "local", file)).mode & 0o777).toString(8);
    report.check("state.json and compose.json are readable by the owner only", mode("state.json") === "600" && mode("compose.json") === "600", `${mode("state.json")}, ${mode("compose.json")}`);
    const env = JSON.parse(project.cli("env", "api", "--json").out) as Record<string, { origin: string; detail?: string }>;
    report.check(
      "env reports where each value comes from",
      env.DATABASE_URL?.origin === "config" && env.DATABASE_URL.detail === "db.DATABASE_URL" && env.SESSION_SECRET?.origin === "generated" && env.PAYMENTS_API_KEY?.origin === "override" && env.PORT?.origin === "railway",
      "config, generated, override, railway",
    );

    report.suite("demo: re-running");
    const idsBefore = ids();
    const second = project.cli("up");
    const idsAfter = ids();
    const replaced = Object.keys(idsBefore).filter(name => idsBefore[name] !== idsAfter[name]);
    report.check("a second up with no changes replaces no container", second.status === 0 && replaced.length === 0, `${seconds(second.ms)}, ${Object.keys(idsAfter).length} containers kept`);
    report.check("and does not run the pre-deploy command again", (await status()).migrations.runs === 1, "still 1 run");
    const noChange = project.cli("plan");
    report.check("plan reports no changes", noChange.status === 0 && noChange.out.includes("No changes to configuration"), "0 to change");

    const scaled = project.cli("up", "--max-replicas", "1");
    const idsScaled = ids();
    const others = Object.keys(idsAfter).filter(name => !name.startsWith(`${slug}-api-`));
    const disturbed = others.filter(name => idsAfter[name] !== idsScaled[name]);
    // Count, not name: Compose may keep either numbered container.
    const scaledOk = scaled.status === 0 && apiCount(idsScaled) === 1 && disturbed.length === 0;
    report.check("a change to one service replaces only that service", scaledOk, scaledOk ? `api 2 -> 1 replica; ${others.length} other containers untouched` : `exit ${scaled.status}; ${apiCount(idsScaled)} api containers; replaced: ${disturbed.join(", ") || "none"}`);
    report.check("the redeployed service ran its pre-deploy command again", (await status()).migrations.runs === 2, "2 runs");
    const pending = project.cli("plan");
    report.check("plan shows the pending change back to 2 replicas", pending.out.includes("replicas 1 -> 2"), "~ api  replicas 1 -> 2");
    const restored = project.cli("up");
    report.check("the change is reverted by running the file again", restored.status === 0 && apiCount(ids()) === 2, "api back to 2 replicas");

    report.suite("demo: a code change");
    // The project directory is the workspace on this machine, and the daemon `rlocal up` started watches it: a saved
    // edit reaches the service with no command (a dev server's reload, a restart on the mounted source, or a rebuilt
    // image; the daemon chooses). No `rlocal up` is run here: an explicit rebuild after an edit was the old model.
    // The file edited is one the service's dev server loads (its entry module). The page, index.html, is read once at
    // start and `node --watch` does not watch it: saving it alone reloads nothing, here as on a laptop.
    const source = project.path("apps", "web", "server.js");
    const original = readFileSync(source, "utf8");
    const edited = original.replace('page.replace("__CONFIG__", config)', 'page.replace("__CONFIG__", config).replace("<h1>Launchpad</h1>", "<h1>Launchpad, edited</h1>")');
    if (edited === original) throw new Error("demo: apps/web/server.js no longer has the line this edit changes");
    const idsPre = ids();
    const savedAt = performance.now();
    writeFileSync(source, edited);
    const served = await until(async () => (await project.http("web", "/").catch(() => ({ text: "" }))).text, text => text.includes("Launchpad, edited"), 120_000);
    report.check("saving one service's source puts the new code live with no command", served.includes("Launchpad, edited"), served.includes("Launchpad, edited") ? `<h1>Launchpad, edited</h1> after ${seconds(performance.now() - savedAt)}` : "not served after 120 s");
    const idsPost = ids();
    const disturbedByEdit = Object.keys(idsPre).filter(name => name !== container("web") && idsPre[name] !== idsPost[name]);
    report.check("the edit replaced no other service's container", disturbedByEdit.length === 0, disturbedByEdit.length ? `replaced: ${disturbedByEdit.join(", ")}` : `${Object.keys(idsPre).length - 1} other containers kept (web ${idsPre[container("web")] === idsPost[container("web")] ? "kept its container: reloaded or restarted in place" : "was replaced: rebuilt"})`);
    // Live is not verified: a check runs on the production image of the tree as it is now.
    const checkedEdit = project.cli("check", "--json");
    let editChecks: Array<{ ok: boolean }> = [];
    try {
      editChecks = JSON.parse(checkedEdit.out);
    } catch {}
    report.check("rlocal check passes on the edited tree, and the edit is still what is served", checkedEdit.status === 0 && editChecks.length > 0 && editChecks.every(result => result.ok) && (await project.http("web", "/")).text.includes("Launchpad, edited"), `${editChecks.filter(result => result.ok).length} of ${editChecks.length} passed`);

    report.suite("demo: data survives a restart");
    const notesBefore = (await status()).postgres.notes;
    const down = project.cli("down");
    const stopped = Object.keys(project.containers(false)).length === 0;
    const volumesKept = project.volumes().length;
    const third = project.cli("up");
    s = await status();
    report.check("down stops every container and keeps the volumes", down.status === 0 && stopped && volumesKept >= 4, `0 running, ${volumesKept} volumes kept`);
    report.check("up again: the notes are still in Postgres", third.status === 0 && s.postgres.notes === notesBefore, `${s.postgres.notes} note(s)`);
    report.check("and the database kept its generated password", s.postgres.ok && s.redis.ok, "same credentials, no re-init");
    report.check("the worker's journal is still on its volume", docker("exec", container("worker"), "cat", "/data/journal.log").includes("processed note"), "/data/journal.log");

    report.suite("demo: teardown");
    const gone = project.cli("down", "--volumes");
    const network = docker("network", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`);
    report.check("down --volumes leaves no container, volume or network behind", gone.status === 0 && Object.keys(project.containers()).length === 0 && project.volumes().length === 0 && network === "", "nothing left");
  } finally {
    project.destroy();
  }
}
