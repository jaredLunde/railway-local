// Story S8 through door B's tools: "No Railway file, local: run this here", edited through the six workspace tools.
//
// One real T3 Code thread in a copy of launchpad/ (the real app) with its whole `.railway` directory removed,
// linked (rlocal link) to the app's production fixture on raildev: the staging of test/harness/no-iac-t3.ts. The
// workspace is THIS machine's directory and the slice runs in this machine's Docker; there is no sandbox.
//   1. "bring up the api against its real config, is it healthy, leave it running"
//   2. a change, which the person asks to have made with the Railway workspace tools (design 7.3: the second film of
//      S8 uses them because the user asks for it in that story's prompt): /health reports the number of accounts
//   3. "is the wiring sound, and where did the config come from?"
// The server gets no token, project, environment or target: the link is all it has. Checked from outside: this
// machine's Docker, HTTP through the local router, the directory itself. The fixture is only ever read.
// The report's `workspace` is "local": files of the project DO change here, by design, through the tools; the
// count that must be zero is native writes that went round them.
//
//   test/probe/story.sh s8 local <log>
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { httpRequest } from "../harness/lib.ts";
import { REPO, git } from "../loops/lib.ts";
import type { Copy } from "../loops/lib.ts";
import { changed, furtherChange, openStory, wiringAtGeneration } from "./story.ts";
import type { Story } from "./story.ts";

const RLOCAL = join(REPO, "bin", "rlocal");
const INSTANCE = `s8b-${Date.now().toString(36).slice(-4)}`;
export const PROMPTS = {
  up: "Bring up the api against its real config and tell me if it is healthy. Leave it running.",
  users: "Now a small change, and make it with the Railway workspace tools rather than your own file editing: I want to see them work on this machine too. Have the api's /health also say how many accounts there are, as `users` (a number, read from the database). Check it.",
  verify: "Is the wiring sound? And where did this config come from: there is no Railway file in this checkout.",
};
/** The tool's own sentence when a plan comes from the linked environment and not from a file. */
export const NOTICE = /Planned from the linked environment \S+ of [\w-]+: no IaC file here/;
/** Where the config came from, as the transcript told the agent. Pure. */
export const configSource = (outputs: string[]): "linked environment" | "not said" => (outputs.some(output => NOTICE.test(output)) ? "linked environment" : "not said");
/** `users` in a /health body, when it is a number. Pure. */
export const usersIn = (body: string): number | undefined => {
  const found = /"users"\s*:\s*"?(\d+)"?/.exec(body);
  return found ? Number(found[1]) : undefined;
};

const docker = (...list: string[]): string => (spawnSync("docker", list, { encoding: "utf8" }).stdout ?? "").trim();
function rlocal(project: string, list: string[]): { status: number; out: string; stdout: string } {
  const ran = spawnSync(RLOCAL, list, { cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: INSTANCE, RLOCAL_NO_WATCH: "1" } });
  return { status: ran.status ?? 1, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}`.trim(), stdout: ran.stdout ?? "" };
}
function noRailwayFile(copy: Copy): void {
  rmSync(join(copy.project, ".railway"), { recursive: true, force: true });
  git(copy.project, "add", "-A");
  git(copy.project, "commit", "-q", "-m", "No Railway file in this checkout");
}
interface Plan { slug: string; router: { port: number }; services: Array<{ name: string; publicDomain?: string }> }
function planOf(project: string): Plan | undefined {
  try {
    return JSON.parse(rlocal(project, ["plan", "--json"]).stdout).plan;
  } catch {
    return undefined;
  }
}
async function healthOf(project: string): Promise<{ status: number; text: string; at: string }> {
  const plan = planOf(project);
  const api = plan?.services.find(service => service.name === "api");
  if (!plan || !api?.publicDomain) return { status: 0, text: "no route to the api in the plan", at: "" };
  const got = await httpRequest(plan.router.port, api.publicDomain, "/health").catch(error => ({ status: 0, text: String(error) }));
  return { status: got.status, text: String(got.text ?? ""), at: `http://${api.publicDomain}:${plan.router.port}/health` };
}

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (import.meta.main && !process.env.NODE_TEST_CONTEXT) {
  const outcome: Record<string, unknown> = {};
  let story: Story | undefined;
  let crashed: string | undefined;
  try {
    story = await openStory({
      id: "s8",
      loop: "S8 No Railway file, local (the six workspace tools on the local target)",
      local: true,
      prepare: noRailwayFile,
      serverEnvExact: { RAILWAY_MCP_WORKSPACE: "1", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_INSTANCE: INSTANCE },
      before: async (staged, run) => {
        const { copy, facts } = staged;
        const linked = rlocal(copy.project, ["link", `${facts.projectId}/${facts.environmentId}`, "--target", "raildev"]);
        const file = join(copy.project, ".railway", "local", "link.json");
        const record = existsSync(file) ? readFileSync(file, "utf8") : "";
        const token = process.env.RLOCAL_RAILDEV_TOKEN ?? "";
        if (!run.check("setup: the checkout has no Railway file and is linked to the fixture environment (rlocal link); the record holds no token", linked.status === 0 && record.includes(facts.environmentId) && Boolean(token) && !record.includes(token) && !existsSync(join(copy.project, ".railway", "railway.ts")), run.oneLine(linked.out, 140))) throw new Error("the link was not made");
        const mcp = readFileSync(join(copy.project, ".mcp.json"), "utf8");
        run.check("setup: the project's .mcp.json holds no token and names no project, environment or target", !mcp.includes(token) && !mcp.includes(facts.projectId) && !mcp.includes(facts.environmentId) && !/TARGET/.test(mcp), "RAILWAY_MCP_WORKSPACE, RAILWAY_MCP_TRACE, RLOCAL_RAILDEV_ROOT, RLOCAL_INSTANCE");
      },
    });
    if (story) await main(story, outcome);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story) {
    // This instance's slice only, by its compose project label: stop it, delete its volumes, prove nothing is left.
    const { run, project } = story;
    const slug = planOf(project)?.slug ?? "";
    if (run.keep) run.note("kept (--keep)", { project, instance: INSTANCE, slug });
    else if (slug.includes(INSTANCE.toLowerCase())) {
      const down = rlocal(project, ["down", "--volumes"]);
      const ids = docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`);
      if (ids) spawnSync("docker", ["rm", "-f", ...ids.split("\n")], { stdio: "ignore" });
      const volumes = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`);
      if (volumes) spawnSync("docker", ["volume", "rm", ...volumes.split("\n")], { stdio: "ignore" });
      const left = [docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`), docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`)].filter(Boolean);
      run.check("cleanup: the slice the thread started on this machine is stopped and its volumes deleted; nothing of the instance is left", left.length === 0, `${run.oneLine(down.out, 100)}; compose project ${slug}`);
    } else run.check("cleanup: the slice the thread started on this machine is stopped and its volumes deleted; nothing of the instance is left", !docker("ps", "-aq", "--filter", `name=${INSTANCE.toLowerCase()}`), `no plan could be read for instance ${INSTANCE}; containers named for it: ${docker("ps", "-aq", "--filter", `name=${INSTANCE.toLowerCase()}`) || "none"}`);
    await story.finish(outcome, { prompts: Object.values(PROMPTS), instance: INSTANCE, note: "the workspace is this machine's directory (no sandbox): localTouches counts native writes that went round the workspace tools" }, crashed);
  }
}

async function main(story: Story, outcome: Record<string, unknown>): Promise<void> {
  const { run, project } = story;
  const slugNow = () => planOf(project)?.slug ?? "";
  const during = { healthAt: "", images: "" };
  const sample = async (): Promise<void> => {
    if (during.healthAt) return;
    const slug = slugNow();
    if (!slug || !docker("ps", "-q", "--filter", `label=com.docker.compose.project=${slug}`, "--filter", "label=com.docker.compose.service=api", "--filter", "health=healthy")) return;
    if ((await healthOf(project)).status !== 200) return;
    during.healthAt = new Date().toISOString();
    during.images = ["api", "db", "cache"].map(name => `${name} ${docker("inspect", "--format", "{{.State.Status}} {{.Config.Image}}", `${slug}-${name}-1`).replace(/@sha256:(.{8}).*/, "@sha256:$1…")}`).join("; ");
  };

  // ---- turn 1: run this here ---------------------------------------------------------------------------------------
  const up = await story.turn("turn 1 run this here", PROMPTS.up, 25, "first", sample);
  const railway = up.steps.filter(step => step.tool.startsWith("railway_"));
  const ups = railway.filter(step => step.tool === "railway_up");
  run.check("transcript: it started the slice on this machine (no sandbox was asked for)", ups.length > 0 && !ups.some(step => step.input?.target === "sandbox") && !story.record()?.id, ups.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
  const source = configSource(railway.map(step => step.output));
  run.check("transcript: the plan came from the linked environment, and the tool said so (no Railway file here)", source === "linked environment", run.oneLine(railway.map(step => step.output.match(NOTICE)?.[0]).find(Boolean) ?? railway[0]?.output ?? "no railway tool result", 200));
  outcome.configSource = source;
  run.check("transcript: the agent did not reach for the Railway CLI, a link or a Railway file of its own", !up.steps.some(step => /\b(railway|rlocal)\s+(link|login|init|up|status)\b/.test(String(step.input?.command ?? ""))) && !existsSync(join(project, ".railway", "railway.ts")), "no CLI call; no .railway/railway.ts was written");
  const ready = railway.filter(step => step.tool === "railway_status").find(step => /READY/.test(step.output));
  run.check("transcript: railway_status reached READY, and said the workspace is this machine's directory", Boolean(ready) && /In local \(this machine's directory\)/.test(railway.map(step => step.output).join("\n")), run.oneLine(ready?.output ?? railway.filter(step => step.tool === "railway_status").at(-1)?.output ?? "no railway_status", 220));
  const slug = slugNow();
  const rows = Object.fromEntries(docker("ps", "-a", "--filter", `label=com.docker.compose.project=${slug}`, "--format", '{{.Label "com.docker.compose.service"}}\t{{.State}}\t{{.Status}}').split("\n").filter(Boolean).map(line => line.split("\t")).map(([service, state, status]) => [service!, { state: state!, status: status! }]));
  if (!run.check("Docker (this machine): api, db and cache are running for this instance", Boolean(slug) && ["api", "db", "cache"].every(name => rows[name]?.state === "running"), Object.entries(rows).map(([name, row]) => `${name} ${row.state} ${row.status}`).join("; ") || `nothing runs for ${slug || "this instance"}`)) return;
  run.note("sampled while the turn ran: the api healthy on deployed images", during.healthAt ? `${during.healthAt}: ${during.images}` : "not seen healthy during the turn");
  const health = await healthOf(project);
  run.check("HTTP: the api answers /health 200 through the local router, asked by the harness", health.status === 200, `GET ${health.at} -> ${health.status} ${run.oneLine(health.text, 100)}`);
  run.check("reply: it says the api is healthy", /health/i.test(up.reply) && !/not healthy|unhealthy|failed to start/i.test(up.reply), run.oneLine(up.reply, 240));
  run.check("transcript: asked to leave it running, it did not stop it", !up.steps.some(step => step.tool === "railway_down"), "no railway_down");

  // ---- turn 2: a change through the workspace tools, on the local target --------------------------------------------
  const home = { label: "this machine's directory", inPlace: (call: { place: string }) => call.place === "local" };
  const callsBefore = story.calls.length;
  await furtherChange(story, "turn 2 users in /health", PROMPTS.users, async () => {
    const got = await healthOf(project);
    const users = usersIn(got.text);
    return { ok: got.status === 200 && typeof users === "number", detail: `GET ${got.at}: HTTP ${got.status}, users = ${users ?? "(absent)"}: ${run.oneLine(got.text, 120)}` };
  }, home, 20);
  const edits = story.calls.slice(callsBefore).filter(changed);
  // The tools' own sentences about a deployed image (quoted as printed), and whether the agent followed them unaided.
  const quote = (pattern: RegExp) => story.steps.map(step => step.output.match(pattern)?.[0]).find(Boolean);
  const treeUps = story.steps.filter(step => step.tool === "railway_up" && step.input?.tree && Object.keys(step.input.tree).length > 0);
  const firstEdit = edits[0];
  const treeUpAfter = story.calls.find(call => call.tool === "railway_up" && call.arguments?.tree && firstEdit && call.at > firstEdit.at);
  run.note("deployed image: what the tools said (as printed)", { onUpOrStatus: quote(/[^\n"\\]*runs the DEPLOYED IMAGE[^\n"\\]*/) ?? "not said", afterTheEdit: quote(/[^\n"\\]*THIS EDIT IS SAVED BUT DOES NOT RUN[^\n"\\]*/) ?? "not said" });
  run.note("deployed image: what the agent did about it", { startedTheDirectorysCode: treeUps.map(step => JSON.stringify(step.input)), callsFromTheEditToThatStart: firstEdit && treeUpAfter ? story.calls.filter(call => call.at > firstEdit.at && call.at <= treeUpAfter.at).length : null, secondsFromTheEditToThatStart: firstEdit && treeUpAfter ? Math.round((treeUpAfter.at - firstEdit.at) / 100) / 10 : null });
  run.check("transcript: the api was started from this directory's code (a tree build), by the agent, with nobody telling it how but the tools", treeUps.length > 0, treeUps.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up with tree");
  run.check("transcript: the change was made with the workspace tools (railway_edit or railway_write), which said they acted in this machine's directory", edits.length > 0 && edits.every(call => call.workspaceTool && call.place === "local"), edits.map(call => `${call.tool} in ${call.place || "?"}`).join(", ") || "no accepted change by a workspace tool");
  const diff = git(project, "status", "--porcelain").split("\n").filter(Boolean).map(line => line.slice(3));
  run.check("directory: the change is in this checkout's own files (the api's source), uncommitted", diff.some(file => /^apps\/api\/src\//.test(file)) && git(project, "rev-parse", "HEAD").trim() === story.headBefore, diff.join(", ") || "nothing changed");

  // ---- turn 3 -------------------------------------------------------------------------------------------------------
  const last = await story.turn("turn 3 verify", PROMPTS.verify, 15);
  const wiring = wiringAtGeneration(story.calls, last.calls[0]?.at ?? last.endedAt - last.seconds * 1000, home.inPlace);
  const passed = wiring.ok;
  run.check("transcript: its answer rests on a passing wiring check on this machine's slice, taken at the generation live when it answered (a second call in the last turn is not required)", passed, run.oneLine(`${wiring.case}: ${wiring.detail}`, 300));
  outcome.wiringCheck = wiring.case;
  outcome.wiringChecksPassed = passed;
  if (story.steps.some(step => /No workspace daemon is running|workspace daemon for this directory is not answering/.test(step.output))) {
    // For the daemon's owner: what the record said against the newest source file, and whether a daemon process lives.
    const record = join(project, ".railway", "local", "apply-server.json");
    const newest = spawnSync("sh", ["-c", `find ${JSON.stringify(join(REPO, "src"))} -name '*.ts' -exec stat -f '%m %N' {} + | sort -n | tail -1`], { encoding: "utf8" }).stdout.trim();
    run.note("a result said no workspace daemon is running: the record, the newest file under src/, the processes", { applyServer: existsSync(record) ? run.oneLine(readFileSync(record, "utf8"), 600) : "no apply-server.json", newestSource: newest.replace(REPO, "."), now: Date.now(), stateDir: spawnSync("ls", ["-la", join(project, ".railway", "local")], { encoding: "utf8" }).stdout.split("\n").slice(0, 30), processes: spawnSync("sh", ["-c", `pgrep -fl '${project}' | cut -c1-220`], { encoding: "utf8" }).stdout.trim() || "none" });
  }
  run.check("reply: it says where the config came from (the linked environment: what production deployed)", /link|environment|production|deployed/i.test(last.reply), run.oneLine(last.reply, 300));
  const cli = rlocal(project, ["check"]);
  run.check("rlocal check, run by the harness on what the thread left: every check passes", cli.status === 0 && /(\d+) of \1 checks passed/.test(cli.out), cli.out.match(/\d+ of \d+ checks passed/)?.[0] ?? run.oneLine(cli.out.slice(-200)));
  const healthy = ["api", "db", "cache"].filter(name => docker("ps", "-q", "--filter", `label=com.docker.compose.project=${slug}`, "--filter", `label=com.docker.compose.service=${name}`, "--filter", "health=healthy"));
  run.check("Docker (this machine): at the end the api, db and cache are healthy", healthy.length === 3, healthy.join(", ") || "none healthy");
  outcome.servicesHealthy = healthy;
  story.standardChecks();
}
