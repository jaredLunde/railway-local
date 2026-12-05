import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { Project, docker, seconds, tcp, until } from "./lib.ts";
import type { Report } from "./lib.ts";

// One scenario per behaviour the demo cannot show: what happens when things
// go wrong, and the features the demo does not use. Each runs a small fixture
// from test/fixtures/scenarios as its own instance and tears it down.

type Scenario = (report: Report) => Promise<void>;

async function withProject(fixture: string, run: (project: Project) => Promise<void>): Promise<void> {
  const project = new Project(fixture, "t");
  try {
    await run(project);
  } finally {
    project.destroy();
  }
}

const running = (project: Project, service: string) => Object.entries(project.containers(false)).filter(([name]) => name.startsWith(`${project.slug()}-${service}-`)).length;

const scenarios: Record<string, Scenario> = {
  "a build fails": report =>
    withProject("failing-build", async project => {
      const up = project.cli("up");
      report.check("up exits non-zero", up.status === 1, `exit ${up.status} in ${seconds(up.ms)}`);
      report.check("it names the service whose build failed", up.out.includes("Build failed: app"), "Build failed: app");
      report.check("it shows the build's own error", up.out.includes("the build is broken on purpose"), "tail of the build log");
      // Nothing of the project starts. rlocal's own router does, before the build, so that whatever watches the
      // stack (the canvas page, Railway's dashboard) can read why it failed; it is the only container left.
      const left = Object.keys(project.containers());
      report.check("nothing of the project was started: rlocal's router is the only container", left.length === 1 && left[0] === `${project.slug()}-railway-router-1`, left.join(", ") || "0 containers");
      report.check("up says the router is still up, and how to stop it", up.out.includes("Only rlocal's router is up, serving that state at") && up.out.includes("rlocal down stops the router"), "last line of up");
      // The whole document (with the builder's error) is the one served to a holder of the stack's token; the public one says only that the build failed.
      const open = JSON.parse(readFileSync(project.path(".railway", "local", "router", "site", "_rlocal", "state.json"), "utf8")) as { phase: string; redacted?: boolean; services: Array<{ name: string; state: string; build?: { state: string; error?: string } }> };
      const openApp = open.services.find(service => service.name === "app");
      report.check("the public state says the build failed and nothing of what the builder printed", open.redacted === true && open.phase === "failed" && openApp?.state === "crashed" && openApp.build?.state === "failed" && openApp.build.error === undefined && !JSON.stringify(open).includes("broken on purpose"), `phase ${open.phase}, app: ${openApp?.state} · build ${JSON.stringify(openApp?.build)}`);
      const feed = JSON.parse(readFileSync(project.path(".railway", "local", "router", "full", "state.json"), "utf8")) as { phase: string; overall: string; services: Array<{ name: string; state: string; detail?: string; build?: { state: string; error?: string } }> };
      const app = feed.services.find(service => service.name === "app");
      report.check("the state it serves says the up failed, on the service whose build broke", feed.phase === "failed" && feed.overall === "degraded" && app?.state === "crashed" && app.detail === "build failed" && app.build?.state === "failed" && Boolean(app.build.error), `phase ${feed.phase}, app: ${app?.state} · ${app?.detail} · ${app?.build?.error}`);
      const status = project.cli("status");
      report.check("status says exactly that, not that the project is running", /Nothing of \S+ is running: the last up failed \(build of app\)\./.test(status.out) && status.out.includes("Only rlocal's router is up"), status.out.split("\n").filter(line => /Nothing|router/.test(line)).join(" | "));
      report.check("down stops the router: nothing is left", project.cli("down").status === 0 && Object.keys(project.containers()).length === 0, "0 containers");
    }),

  "a pre-deploy command fails": report =>
    withProject("failing-predeploy", async project => {
      const up = project.cli("up");
      report.check("up exits non-zero", up.status === 1, `exit ${up.status} in ${seconds(up.ms)}`);
      report.check("it reports the command's exit code", /job\s+exited 7/.test(up.out), "job  exited 7");
      report.check("it shows the command's output", up.out.includes("migration 3 failed"), "migration 3 failed");
      report.check("the service was not started", running(project, "job") === 0, "0 job containers running");
    }),

  "a service keeps crashing": report =>
    withProject("crash-loop", async project => {
      const up = project.cli("up");
      report.check("up exits non-zero", up.status === 1, `exit ${up.status}`);
      report.check("it gives up after three restarts instead of waiting for a timeout", up.out.includes("keeps crashing") && up.ms < 60_000, seconds(up.ms));
      report.check("it shows the service's last words", up.out.includes("fatal: cannot open config"), "fatal: cannot open config");
    }),

  "a healthcheck never passes": report =>
    withProject("unhealthy", async project => {
      const up = project.cli("up");
      report.check("up exits non-zero", up.status === 1, `exit ${up.status} in ${seconds(up.ms)}`);
      report.check("it says the healthcheck failed", up.out.includes("healthcheck failed"), "web  healthcheck failed");
      report.check("within the service's healthcheckTimeout, not the default five minutes", up.ms < 60_000, `${seconds(up.ms)} for a 6s timeout`);
    }),

  "the config file throws": report =>
    withProject("broken-file", async project => {
      const plan = project.cli("plan");
      report.check("plan exits non-zero", plan.status === 1, `exit ${plan.status}`);
      report.check("the file's own error message is shown", plan.out.includes("boom from the config file"), "boom from the config file");
      report.check("and the path of the file", plan.out.includes(".railway/railway.ts"), ".railway/railway.ts");
      const up = project.cli("up");
      report.check("up refuses the same way and starts nothing", up.status === 1 && docker("ps", "-aq", "--filter", "label=com.docker.compose.project=broken-file-t") === "", `exit ${up.status}`);
    }),

  "values the file does not carry": report =>
    withProject("warnings", async project => {
      const up = project.cli("up");
      report.check("up still succeeds", up.status === 0, `exit ${up.status}`);
      report.check("it names the preserve() secret with no local value", up.out.includes("API_KEY is preserve()"), "API_KEY");
      report.check("it names the reference to a resource that does not exist", up.out.includes("no resource named nobody"), "${{nobody.RAILWAY_PRIVATE_DOMAIN}}");
      report.check("it names the shared variable nobody set", up.out.includes("shared variable TEAM_TOKEN"), "TEAM_TOKEN");
      const env = docker("exec", `${project.slug()}-app-1`, "env");
      report.check("the service starts with those empty and the rest intact", /^API_KEY=$/m.test(env) && /^FINE=yes$/m.test(env), "API_KEY=, FINE=yes");

      writeFileSync(project.path(".railway", "local.env"), "API_KEY=local-key\nTEAM_TOKEN=local-team\napp.FINE=overridden\n");
      const again = project.cli("up");
      const after = docker("exec", `${project.slug()}-app-1`, "env");
      report.check("local.env supplies them, and overrides one service's variable", again.status === 0 && /^API_KEY=local-key$/m.test(after) && /^TEAM_TOKEN=local-team$/m.test(after) && /^FINE=overridden$/m.test(after), "API_KEY, TEAM_TOKEN, app.FINE");
      report.check("the two warnings it resolved are gone", !again.out.includes("API_KEY is preserve()") && !again.out.includes("shared variable TEAM_TOKEN"), "only the missing resource remains");
    }),

  "a service leaves the file": report =>
    withProject("variants", async project => {
      const two = project.cli("up", "-e", "two");
      report.check("up starts both services", two.status === 0 && running(project, "keeper") === 1 && running(project, "extra") === 1, "keeper, extra");
      const plan = project.cli("plan", "-e", "one");
      report.check("plan shows the removal before it happens", /-\s+extra\s+no longer in the file/.test(plan.out), "- extra  no longer in the file");
      const one = project.cli("up", "-e", "one");
      report.check("up removes the service that left", one.status === 0 && running(project, "extra") === 0, "extra removed");
      report.check("and keeps the one that stayed", running(project, "keeper") === 1, "keeper running");
    }),

  "a service that runs once": report =>
    withProject("variants", async project => {
      const up = project.cli("up", "-e", "once");
      report.check("up succeeds when a never-restart service exits 0", up.status === 0, `exit ${up.status}`);
      report.check("and reports that it ran to completion", up.out.includes("ran to completion, exited 0"), "once  ran to completion");
      const row = project.containers()[`${project.slug()}-once-1`];
      report.check("the container is left exited, not restarted", row?.state === "exited" && row.exit === 0, row?.status ?? "missing");
      report.check("its output is in the logs", project.cli("logs", "once").out.includes("did the work once"), "did the work once");
    }),

  "cron fires on its schedule": report =>
    withProject("cron", async project => {
      const up = project.cli("up");
      const name = `${project.slug()}-tick-1`;
      report.check("up creates the cron container without starting it", up.status === 0 && project.containers()[name]?.state === "created", project.containers()[name]?.state ?? "missing");
      const startedAt = () => docker("inspect", name, "--format", "{{.State.StartedAt}}");
      const before = startedAt();
      const fired = await until(startedAt, value => value !== before && !value.startsWith("0001"), 75_000, 1000);
      report.check("the scheduler starts it within a minute, with no rlocal process running", fired !== before && !fired.startsWith("0001"), `started ${fired.slice(11, 19)} UTC`);
      const logs = await until(() => docker("logs", name), value => value.includes("tick at"), 10_000);
      report.check("and it ran the service's command", logs.includes("tick at"), logs.split("\n")[0] ?? "");
      const failing = project.cli("run", "fails");
      report.check("rlocal run returns a failing cron service's exit code", failing.status === 5 && failing.out.includes("about to fail"), `exit ${failing.status}`);
      const notCron = project.cli("run", "nope");
      report.check("rlocal run rejects a name that is not a service", notCron.status === 1 && notCron.out.includes('No service named "nope"'), "error");
    }),

  "healthchecks without curl": report =>
    withProject("clients", async project => {
      const up = project.cli("up");
      report.check("up waits for all three and exits 0", up.status === 0, seconds(up.ms));
      for (const [service, client] of [["wget", "busybox wget"], ["python", "python3 urllib"], ["node", "node fetch"]] as const) {
        const row = project.containers(false)[`${project.slug()}-${service}-1`];
        report.check(`${service}: healthy with ${client} as the only HTTP client`, Boolean(row?.status.includes("(healthy)")), row?.status ?? "missing");
      }
      const has = (service: string, tool: string) => docker("exec", `${project.slug()}-${service}-1`, "sh", "-c", `command -v ${tool} >/dev/null && echo yes || echo no`);
      report.check("the images really lack curl", has("wget", "curl") === "no" && has("python", "curl") === "no" && has("node", "curl") === "no", "no curl in any of them");
      report.check("and the python and node images lack wget too", has("python", "wget") === "no" && has("node", "wget") === "no", "no wget either");
    }),

  "a host port is already taken": async report => {
    // Hold 6379 unless something already does (the developer's own Redis,
    // or another rlocal project).
    let holder: Server | undefined;
    if (!(await tcp(6379))) {
      holder = createServer();
      await new Promise<void>(resolve => holder!.listen(6379, "0.0.0.0", resolve));
    }
    try {
      await withProject("ports", async project => {
        const up = project.cli("up");
        const port = project.plan().services.find(service => service.name === "cache")!.tcp[0]!.host;
        report.check("up succeeds with 6379 held by another process", up.status === 0, `exit ${up.status}`);
        report.check("Redis is published on a different port", port !== 6379 && (await tcp(port)), `localhost:${port}`);
        const env = docker("exec", `${project.slug()}-reader-1`, "env");
        report.check("and REDIS_PUBLIC_URL carries that port", new RegExp(`^PUBLIC=redis://default:.+@localhost:${port}$`, "m").test(env), `…@localhost:${port}`);
        const again = project.cli("up");
        report.check("the port is kept on the next run", again.status === 0 && project.plan().services.find(service => service.name === "cache")!.tcp[0]!.host === port, `still ${port}`);
      });
    } finally {
      holder?.close();
    }
  },

  "the state file is lost": report =>
    withProject("ports", async project => {
      report.check("up starts Redis with a generated password", project.cli("up").status === 0, "first run");
      project.cli("down");
      rmSync(project.path(".railway", "local", "state.json"));
      const up = project.cli("up");
      report.check("up refuses instead of starting Redis with a password its data does not know", up.status === 1 && up.out.includes("the password generated for it is gone"), `exit ${up.status}`);
      report.check("and says how to recover", up.out.includes("rlocal down --volumes"), "rlocal down --volumes");
      report.check("nothing was started", Object.keys(project.containers(false)).length === 0, "0 running");
      project.cli("down", "--volumes");
      report.check("after down --volumes it starts cleanly again", project.cli("up").status === 0, "fresh data, fresh password");
    }),

  "MySQL, an image service, a Dockerfile build": report =>
    withProject("stack", async project => {
      const up = project.cli("up");
      report.check("up exits 0", up.status === 0, seconds(up.ms));
      const site = await project.http("site", "/");
      report.check("the nginx image service answers on its route", site.status === 200 && site.text.includes("nginx"), `HTTP ${site.status}`);
      report.check("its custom domain is reported as mapped", up.out.includes("custom domain site.example.com is served at"), "site.example.com");
      const logs = docker("logs", `${project.slug()}-probe-1`);
      report.check("the Dockerfile service was built and runs", logs.includes("probe up"), "probe up");
      report.check("dollar signs in a variable reach the container unchanged", logs.includes("PRICE=costs $5, not ${HOME}"), "PRICE=costs $5, not ${HOME}");
      const mysql = docker("exec", `${project.slug()}-mysql-1`, "sh", "-c", 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select 6*7" "$MYSQL_DATABASE" 2>/dev/null');
      report.check("MySQL accepts its generated root password and has the database", mysql === "42", `select 6*7 = ${mysql}`);
      const url = project.plan().services.find(service => service.name === "probe")!.env.MYSQL_URL!.value;
      report.check("the consumer's MYSQL_URL points at the private name", /^mysql:\/\/root:[A-Za-z]{32}@mysql\.railway\.internal:3306\/railway$/.test(url), "mysql://root:•••@mysql.railway.internal:3306/railway");
      const check = project.cli("check");
      report.check("rlocal check passes", check.status === 0, check.out.trim().split("\n").pop()?.trim() ?? "");
    }),

  "two copies of one project": async report => {
    const first = new Project("variants", "a");
    // A second checkout of the same project, run under the same instance name.
    const sameName = new Project("variants", "a", undefined, "second-checkout");
    const beside = new Project("variants", "b");
    try {
      report.check("the first copy starts", first.cli("up").status === 0, "instance a");
      const refused = sameName.cli("up");
      report.check("a second checkout under the same name is refused", refused.status === 1 && refused.out.includes("is already running as"), "refused, naming the other checkout");
      report.check("and the first copy is untouched", running(first, "keeper") === 1, "keeper still running");
      report.check("with its own instance name it runs beside the first", beside.cli("up").status === 0 && running(first, "keeper") === 1 && running(beside, "keeper") === 1, "a and b both running");
    } finally {
      beside.destroy();
      first.destroy();
      sameName.destroy();
    }
  },

  "watch mode": report =>
    withProject("watch", async project => {
      const watcher = project.spawn("up", "--watch");
      try {
        const ready = await until(watcher.output, text => text.includes("Watching"), 120_000);
        report.check("up --watch starts the project and then watches", ready.includes("Watching"), "Watching .railway, site");
        report.check("the first version is served", (await project.http("site", "/")).text.trim() === "version one", "version one");
        const before = project.containers(false)[`${project.slug()}-site-1`]?.id;
        const started = performance.now();
        writeFileSync(project.path("site", "index.html"), "version two\n");
        const live = await until(async () => (await project.http("site", "/").catch(() => ({ text: "" }))).text.trim(), text => text === "version two", 90_000);
        report.check("saving a file puts the new version live with no command", live === "version two", `version two after ${seconds(performance.now() - started)}`);
        const output = await until(watcher.output, text => text.includes("live in"), 20_000);
        report.check("it says which file changed and what it replaced", output.includes("site/index.html changed") && /live in .*site \(rebuilt from changed source\)/.test(output), "site (rebuilt from changed source)");
        report.check("the container was replaced", project.containers(false)[`${project.slug()}-site-1`]?.id !== before, "new container id");
        writeFileSync(project.path("site", "Dockerfile"), `${readFileSync(project.path("site", "Dockerfile"), "utf8")}RUN exit 9\n`);
        const broken = await until(watcher.output, text => text.includes("Build failed: site"), 60_000);
        report.check("a broken build is reported and the watcher keeps going", broken.includes("Build failed: site") && watcher.child.exitCode === null, "Build failed: site");
        report.check("the last good version is still served", (await project.http("site", "/")).text.trim() === "version two", "version two");
      } finally {
        watcher.child.kill("SIGINT");
        await new Promise(resolve => watcher.child.once("close", resolve));
      }
      report.check("Ctrl-C stops watching and leaves the project running", running(project, "site") === 1, "site still running");
    }),
};

export async function scenarioSuite(report: Report, only?: string): Promise<void> {
  for (const [name, run] of Object.entries(scenarios)) {
    if (only && !name.includes(only)) continue;
    await report.scenario(`scenario: ${name}`, () => run(report));
  }
}
