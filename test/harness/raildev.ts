import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Project, REPO, seconds } from "./lib.ts";
import type { Report } from "./lib.ts";

// The demo in a sandbox on Railway's local development environment (raildev):
// `rlocal sandbox up --target raildev`, asserted from inside the sandbox and
// from this machine, then destroyed. Nothing here touches production Railway.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node test/run.ts --name raildev --suite raildev
//
// Needs raildev running with its `sandbox` scenario, and either
// RLOCAL_RAILDEV_ROOT (the monorepo checkout, where `raildev token` works) or
// RLOCAL_RAILDEV_TOKEN. RLOCAL_RAILDEV_SLICE picks what to bring up (default
// "api", which brings db and cache with it; "all" for the whole demo).
//
// The suite creates one raildev project with one sandbox in it and deletes
// both at the end, pass or fail. If that cleanup fails the ledger it names is
// kept, and `rlocal sandbox destroy --target raildev` in the scratch project
// (or the monorepo's `run-live.ts cleanup <ledger>`) finishes the job.

interface Saved {
  id: string;
  project: string;
  environment: string;
  domains: Record<string, string>;
  ledger: string;
}

export async function raildevSuite(report: Report): Promise<void> {
  report.suite("raildev: prerequisites");
  // One token for the whole run, in memory only: minting takes a while, and
  // every rlocal below would otherwise mint its own.
  if (!process.env.RLOCAL_RAILDEV_TOKEN) {
    const root = process.env.RLOCAL_RAILDEV_ROOT;
    if (!root) {
      report.check("a raildev token is available", false, "set RLOCAL_RAILDEV_ROOT to the monorepo checkout, or RLOCAL_RAILDEV_TOKEN");
      return;
    }
    const minted = spawnSync("raildev", ["token", "--expires", "2h"], { cwd: root, encoding: "utf8" });
    const token = minted.stdout?.trim() ?? "";
    if (!report.check("raildev token mints a token for the dev user", minted.status === 0 && /^\S+$/.test(token), minted.status === 0 ? "held in memory, expires in 2h" : (minted.stderr ?? "").trim().split("\n").slice(-1)[0])) return;
    process.env.RLOCAL_RAILDEV_TOKEN = token;
  }
  process.env.RLOCAL_SANDBOX_TARGET = "raildev";
  const secret = process.env.RLOCAL_RAILDEV_TOKEN;
  const slice = process.env.RLOCAL_RAILDEV_SLICE ?? "api";

  const project = new Project("demo", "raildev", join(REPO, "demo"));
  // A sandbox is seeded from a repository (the workspace model): the scratch copy is made its own, with one commit.
  // Left as a subdirectory of this repository it is refused before anything is created.
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=rlocal harness", "-c", "user.email=harness@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "The demo as the harness runs it"]]) {
    const ran = spawnSync("git", args, { cwd: project.dir, encoding: "utf8" });
    if (!report.check(`the scratch copy is its own git repository (git ${args.find(arg => !arg.startsWith("-") && !arg.includes("=")) ?? args[0]})`, ran.status === 0, (ran.stderr ?? "").trim().split("\n").at(-1) ?? "")) return;
  }
  const log = join(REPO, "test", "reports", "raildev.log");
  writeFileSync(log, "");
  const run = (...args: string[]) => {
    const ran = project.cli("sandbox", ...args);
    ran.out = ran.out.replaceAll(secret, "<token>");
    writeFileSync(log, `\n$ rlocal sandbox ${args.join(" ")}   (exit ${ran.status}, ${seconds(ran.ms)})\n${ran.out}`, { flag: "a" });
    return ran;
  };
  const sh = (command: string) => run("sh", command);
  const savedFile = project.path(".railway", "local", "sandbox.raildev.json");
  const saved = () => JSON.parse(readFileSync(savedFile, "utf8")) as Saved;
  const ledger = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { status: string; projectName: string; endpoint: string; projectId: string };
  let ledgerPath: string | undefined;

  try {
    report.suite(`raildev: rlocal sandbox up --target raildev (${slice})`);
    const up = run("up", "--idle-minutes", "60", ...(slice === "all" ? [] : ["--only", slice]));
    if (existsSync(savedFile)) ledgerPath = saved().ledger;
    report.check("the project and sandbox are recorded apart from a production sandbox", existsSync(savedFile) && !existsSync(project.path(".railway", "local", "sandbox.json")), "sandbox.raildev.json");
    if (ledgerPath) {
      const entry = ledger(ledgerPath);
      report.check("ownership was written to a ledger pointing at the local backboard", /^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(entry.endpoint) && entry.status === "running", `${entry.projectName} at ${entry.endpoint}`);
    }
    if (!report.check("rlocal sandbox up exits 0", up.status === 0, `${seconds(up.ms)}; output in test/reports/raildev.log`)) {
      console.log(up.out.split("\n").slice(-25).join("\n"));
      return;
    }
    const { id, domains } = saved();
    report.check("the sandbox has a published domain per public service", Object.keys(domains).length >= 2 && Object.values(domains).every(domain => /\.railway-develop\.app@\d+$/.test(domain)), Object.values(domains).join(", "));
    const status = run("status");
    report.check("rlocal sandbox status reports it RUNNING", status.status === 0 && status.out.includes(id) && status.out.includes("RUNNING"), id);

    report.suite("raildev: the machine rlocal ran on");
    const facts = sh(`echo "$(uname -sm), $(nproc) vCPU, $(awk '/MemTotal/ {printf "%d MB", $2/1024}' /proc/meminfo), node $(node --version), docker $(docker version --format '{{.Server.Version}}'), compose $(docker compose version --short)"`);
    report.check("a Linux VM with Node and a Docker engine; rlocal installed Compose", facts.status === 0 && /^Linux \S+, \d+ vCPU, \d+ MB, node v\d+\S*, docker \d\S*, compose \d/m.test(facts.out), facts.out.trim().split("\n").pop());
    const containers = sh(`docker ps --format '{{.Names}} {{.State}}'`);
    const running = containers.out.split("\n").filter(line => line.endsWith(" running")).map(line => line.split(" ")[0]!);
    report.check("the slice's containers are running in it", ["api", "db", "cache"].every(name => running.some(container => container.includes(`-${name}-`))), running.join(", "));

    report.suite("raildev: the project, from inside the sandbox");
    const check = run("exec", "check", "--json");
    let checks: Array<{ ok: boolean }> = [];
    try {
      checks = JSON.parse(check.out.slice(check.out.indexOf("[")));
    } catch {}
    report.check("rlocal sandbox exec check passes", check.status === 0 && checks.length > 0 && checks.every(result => result.ok), `${checks.filter(result => result.ok).length} of ${checks.length} references connect (${seconds(check.ms)})`);
    const [host, port] = domains.api!.split("@") as [string, string];
    const inside = sh(`curl -s -m 15 -o /dev/null -w 'HTTP %{http_code}' -H 'Host: ${host}' http://127.0.0.1:${port}/health`);
    report.check("GET /health on the api, through the router, from inside the sandbox", inside.status === 0 && inside.out.includes("HTTP 200"), `${inside.out.trim()} on 127.0.0.1:${port}`);
    const apiStatus = sh(`curl -s -m 15 -H 'Host: ${host}' http://127.0.0.1:${port}/api/status`);
    let body: any;
    try {
      body = JSON.parse(apiStatus.out.slice(apiStatus.out.indexOf("{")));
    } catch {}
    report.check("the api reaches Postgres and Redis and its pre-deploy migration ran", Boolean(body?.postgres?.ok && body?.redis?.ok && body?.migrations?.ok), body ? `${body.postgres?.version}; redis counter ${body.redis?.requests}; ${body.migrations?.runs} migration run(s)` : apiStatus.out.trim().slice(0, 120));
    report.check("the api's public domain variable is the raildev domain", body?.api?.publicDomain === host, body?.api?.publicDomain);

    report.suite("raildev: from this machine, through raildev's edge");
    // curl, not fetch: the certificate is signed by raildev's local CA, which
    // the system trust store has and Node's bundled roots do not.
    const outside = spawnSync("curl", ["-s", "-m", "20", "-o", "/dev/null", "-w", "HTTP %{http_code} from %{remote_ip}, TLS verify %{ssl_verify_result}", `https://${host}/health`], { encoding: "utf8" });
    report.check("GET https://<api domain>/health with a certificate this machine trusts", outside.status === 0 && outside.stdout.startsWith("HTTP 200"), `${outside.stdout || outside.stderr.trim()} (${host})`);
  } finally {
    report.suite("raildev: cleanup");
    if (existsSync(savedFile)) {
      const destroyed = run("destroy");
      report.check("rlocal sandbox destroy exits 0", destroyed.status === 0, destroyed.out.trim().split("\n").pop());
      const entry = ledgerPath ? ledger(ledgerPath) : undefined;
      report.check("the ledger records the sandbox and project as cleaned up", entry?.status === "cleaned", `${entry?.status}: ${ledgerPath}`);
      if (entry) {
        const gone = await fetch(entry.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
          body: JSON.stringify({ query: `query($id: String!) { project(id: $id) { deletedAt } }`, variables: { id: entry.projectId } }),
        }).then(response => response.json() as Promise<{ data?: { project?: { deletedAt: string | null } }; errors?: Array<{ message: string }> }>);
        report.check("the local backboard no longer has the project", Boolean(gone.data?.project?.deletedAt) || /not found/i.test(gone.errors?.[0]?.message ?? ""), gone.errors?.[0]?.message ?? `deletedAt ${gone.data?.project?.deletedAt}`);
      }
      // Nothing ran on this machine, so there is nothing to `rlocal down`.
      if (entry?.status === "cleaned") rmSync(project.dir, { recursive: true, force: true });
    } else {
      report.check("nothing was created, so nothing to clean up", true, "no sandbox.raildev.json");
    }
  }
}
