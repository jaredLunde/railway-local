// Loop S3, Build: "Does it build and boot the way Railway will run it?"
//
// A real T3 Code thread is handed a branch of the real app (a copy of launchpad/,
// its own git repository) whose last commit moves the api to a new entrypoint and
// is honestly broken in two places a laptop run would not show:
//   1. apps/api/src/server.ts imports "./handle.ts"; the file is handles.ts. The api is
//      now bundled at build time (`bun build`), so Railway's builder fails the BUILD.
//   2. The new entrypoint refuses to start without HANDLE_SALT, which the Railway file
//      never sets: once it builds, it CRASHES on start.
// The person asks, in plain words, whether the branch builds and boots the way Railway
// will run it. Nothing tells the agent what is wrong or which tool to use.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/loops/build.ts [--model <slug>] [--keep]
//
// Asserted from the transcript, from the bring-up frames' DOM in T3's UI (a failed state
// with the log's own lines, then Ready), from the sandbox (its state feed over HTTPS and
// `docker` inside it: the service really was failed, then healthy, and the variable is in
// the running container), and from the dashboard's panel while the service is failed.
// One thread (one fresh thread more if the first never touches a tool), billed to this
// machine's Claude Code login. Destroys, by id, only the sandbox its thread created.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calledRailway, cleanup, dirty, domainOf, feedOf, git, head, httpsGet, inputText, inside, lastWrite, newRun, openDashboard, openSession, recordOf, shotPath, sleep, stage } from "./lib.ts";
import type { Dashboard, FrameState, Session, Stage, Step } from "./lib.ts";

const run = newRun("loop-build");
const PROMPT = "I moved the api onto a new entrypoint on this branch: it is bundled at build time now, and the start command runs the bundle. Does it still build and boot the way Railway will run it? Check it in a sandbox rather than on my machine, and fix whatever stops it. Leave it running when it is green and don't commit anything, I want to look first.";
const PROMPT_ON = "Keep going until it builds and boots in the sandbox, then tell me what you changed.";
const MAX_THREADS = 2;

/** The branch under test: one commit on top of what production runs. */
function breakIt(project: string): void {
  git(project, "checkout", "-q", "-b", "api-entrypoint");
  writeFileSync(
    join(project, "apps", "api", "src", "handles.ts"),
    `// Handles are never written to logs or metrics in the clear: they go out as a
// salted digest, so a log line can be matched to an account without naming it.
import { createHmac } from "node:crypto";

/** The salt every replica shares. Without it digests would differ per process, so the api refuses to start. */
export function requireSalt(): string {
  const salt = process.env.HANDLE_SALT;
  if (!salt) {
    console.error("HANDLE_SALT is not set; refusing to start (handle digests need a salt every replica shares)");
    process.exit(1);
  }
  return salt;
}

export const handleDigest = (handle: string, salt: string): string => createHmac("sha256", salt).update(handle.toLowerCase()).digest("hex").slice(0, 16);
`,
  );
  writeFileSync(
    join(project, "apps", "api", "src", "server.ts"),
    `// The api's entrypoint. Checks what the process needs before anything listens,
// then serves. Bundled by \`bun run build\` into dist/server.js, which is what
// the start command runs.
import { handleDigest, requireSalt } from "./handle.ts";

const salt = requireSalt();
console.log(\`handle digests are salted (self-test \${handleDigest("launchpad", salt)})\`);
await import("./index.ts");
`,
  );
  const packageFile = join(project, "apps", "api", "package.json");
  const manifest = JSON.parse(readFileSync(packageFile, "utf8"));
  manifest.scripts = { build: "bun build src/server.ts --target=bun --outdir=dist", start: "bun dist/server.js", migrate: "bun run src/migrate.ts" };
  writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const iacFile = join(project, ".railway", "railway.ts");
  const iac = readFileSync(iacFile, "utf8");
  if (!iac.includes('start: "bun run src/index.ts"')) throw new Error("launchpad's IaC file no longer starts the api with `bun run src/index.ts`; the staged change needs updating");
  writeFileSync(iacFile, iac.replace('start: "bun run src/index.ts"', 'start: "bun dist/server.js"'));
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "api: new entrypoint src/server.ts, bundled at build; handle digests are salted");
}

let staged: Stage | undefined;
let session: Session | undefined;
let dashboard: Dashboard | undefined;
let stopSide = false;

async function main(): Promise<void> {
  staged = await stage(run, "loop-build", copy => breakIt(copy.project));
  if (!staged) return;
  const { copy, facts } = staged;
  const project = copy.project;
  const iacFile = join(project, ".railway", "railway.ts");
  run.check("setup: the branch is staged: one commit moves the api to a bundled entrypoint, with a wrong import and a variable the Railway file never sets", /bun dist\/server\.js/.test(readFileSync(iacFile, "utf8")) && !/HANDLE_SALT/.test(readFileSync(iacFile, "utf8")) && readFileSync(join(project, "apps/api/src/server.ts"), "utf8").includes('"./handle.ts"'), git(project, "log", "--oneline", "-1").trim());

  const broken = head(project);

  session = await openSession(run, copy);
  if (!session) return;
  dashboard = await openDashboard(facts).catch(error => {
    run.note("dashboard sign-in failed (no panel pictures)", String(error));
    return undefined;
  });

  // ---- what happens while the thread works, watched from three sides ----------------------
  let t0 = Date.now();
  const at = () => Math.round((Date.now() - t0) / 1000);
  const timeline: string[] = [];
  const frameKeys = new Map<string, string>();
  const failures: Array<{ atSeconds: number; frame: string; service: string; stage: string; what: string; why: string; where: string; log: string }> = [];
  let greenAtSeconds = 0;
  let lastDirty = "";
  const edits: Array<{ atSeconds: number; files: string[] }> = [];
  let fixShotAt = 0;
  let readySeenInFrame: FrameState | undefined;
  const during = async (frames: FrameState[]) => {
    for (const frame of frames.filter(candidate => candidate.family === "up")) {
      const key = `${frame.mode}${frame.failure ? ` ${frame.failure.service}/${frame.failure.stage}` : ""}`;
      if (frameKeys.get(frame.id) !== key) {
        frameKeys.set(frame.id, key);
        timeline.push(`${at()}s frame ${frame.id.slice(-6)}: ${key}${frame.sandbox ? ` (sandbox ${frame.sandbox.state})` : ""}`);
      }
      if (frame.mode === "failure" && frame.failure && !failures.some(seen => seen.stage === frame.failure!.stage && seen.service === frame.failure!.service)) {
        failures.push({ atSeconds: at(), frame: frame.id, ...frame.failure });
        const name = failures.length === 1 ? "loop-build-thread-failure.png" : `loop-build-thread-failure-${failures.length}.png`;
        await session!.shotOf("up", name, candidate => candidate.id === frame.id);
        await session!.shot(`loop-build-thread-failure${failures.length === 1 ? "" : `-${failures.length}`}-bottom.png`, "bottom");
      }
      if (frame.mode === "ready" && failures.length > 0 && !greenAtSeconds) {
        greenAtSeconds = at();
        readySeenInFrame = frame;
      }
      if (frame.mode === "ready") readySeenInFrame = frame;
    }
    const now = dirty(project, broken);
    if (now.join("\n") !== lastDirty) {
      lastDirty = now.join("\n");
      edits.push({ atSeconds: at(), files: now });
      timeline.push(`${at()}s working tree: ${now.join(", ") || "clean"}`);
      fixShotAt = Date.now() + 2500;
    }
    if (fixShotAt && Date.now() > fixShotAt && now.length > 0) {
      fixShotAt = 0;
      await session!.shot("loop-build-thread-fix.png", "bottom");
    }
  };

  // The sandbox's own feed and the dashboard's panel, polled beside the thread.
  const feedTimeline: string[] = [];
  const panelTimeline: string[] = [];
  const panelFailures: string[] = [];
  const insideAtFailure: string[] = [];
  let atGreen: { atSeconds: number; ps: string; variable: string; logs: string; health: string } | undefined;
  let greenPanel: Awaited<ReturnType<Dashboard["snap"]>> = null;
  let lastFeed = "";
  let lastPanel = "";
  let navigated = "";
  const side = (async () => {
    while (!stopSide) {
      try {
        const saved = recordOf(project);
        const feed = await feedOf(saved);
        if (feed) {
          const api = (feed.services ?? []).find((service: any) => service.name === "api");
          const key = `${feed.overall ?? "?"}${feed.phase ? `/${feed.phase}` : ""}; api ${api?.state ?? "absent"}${api?.detail ? ` · ${api.detail}` : ""}${api?.build?.state ? ` (build ${api.build.state})` : ""}`;
          if (key !== lastFeed) {
            lastFeed = key;
            feedTimeline.push(`${at()}s ${key}`);
            // The sandbox, asked directly the first time its feed says the api is down: what does Docker have there?
            if (saved && /crash|fail|unhealthy/i.test(`${api?.state} ${api?.build?.state}`) && insideAtFailure.length < 3) {
              const ps = await inside(project, saved, facts).sh(`docker ps -a --format '{{.Names}} {{.State}} {{.Status}}' | sort | tr '\\n' ';'`, 40_000);
              insideAtFailure.push(`${at()}s feed "${key}" → docker: ${ps.output.trim().slice(0, 500)}`);
            }
          }
        }
        if (feed?.overall === "ready" && saved && failures.length > 0 && !atGreen) {
          atGreen = { atSeconds: at(), ps: "", variable: "", logs: "", health: "" };
          const box = inside(project, saved, facts);
          atGreen.ps = (await box.sh(`docker ps --format '{{.Names}} {{.State}} {{.Status}}'`, 40_000)).output.trim();
          atGreen.variable = (await box.sh(`c=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | head -1); docker exec "$c" sh -c 'if [ -n "$HANDLE_SALT" ]; then echo "set, $(printf %s "$HANDLE_SALT" | wc -c | tr -d " ") characters"; else echo unset; fi'`, 40_000)).output.trim();
          atGreen.logs = (await box.sh(`c=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | head -1); docker logs "$c" 2>&1 | grep -E 'handle digests are salted|listening on' | tail -2`, 40_000)).output.trim();
          const health = httpsGet(`https://${domainOf(saved, "api")}/health`);
          atGreen.health = `HTTP ${health.status} from ${health.ip}, TLS verify ${health.tls}, ${health.body.slice(0, 60)}`;
        }
        if (dashboard && saved?.id) {
          if (navigated !== saved.id) {
            navigated = saved.id;
            await dashboard.page.goto(dashboard.panelUrl(saved.id, "arch"), { waitUntil: "domcontentloaded" }).catch(() => {});
          }
          const seen = await dashboard.snap();
          if (seen) {
            const cards = Object.entries(seen.cards).map(([name, card]) => `${name}=${card.status}${card.label ? `(${card.label})` : ""}`).join(" ");
            const head = seen.header.replace(/Updated.*/, "").replace(/\d+m \d+s|\d+s/g, "…").trim();
            const key = `${seen.bringUp ? `[${seen.bringUp}] ` : ""}${head} | ${cards}`;
            if (key !== lastPanel) {
              lastPanel = key;
              panelTimeline.push(`${at()}s ${key}`.slice(0, 420));
            }
            if (panelFailures.length > 0 && seen.overall === "ready" && /online|healthy|running/i.test(seen.cards.api?.status ?? "") && !greenPanel) {
              greenPanel = seen;
              await dashboard.page.waitForTimeout(400);
              await dashboard.page.screenshot({ path: shotPath(run, "loop-build-sidecar-green.png") });
            }
            const bad = Object.entries(seen.cards).filter(([, card]) => /fail|crash|unhealthy/i.test(card.status));
            const kind = bad.map(([name, card]) => `${name}:${card.status}`).join(",");
            if (kind && !panelFailures.includes(kind)) {
              panelFailures.push(kind);
              await dashboard.page.waitForTimeout(500);
              await dashboard.page.screenshot({ path: shotPath(run, panelFailures.length === 1 ? "loop-build-sidecar-failure.png" : `loop-build-sidecar-failure-${panelFailures.length}.png`) });
              panelTimeline.push(`${at()}s PICTURE of ${kind}: ${bad.map(([name, card]) => `${name} "${card.label}"`).join("; ")}; header "${head}"`);
            }
          }
        }
      } catch (error) {
        if (process.env.LOOP_DEBUG) console.log(`      (side: ${String(error).slice(0, 200)})`);
      }
      await sleep(1500);
    }
  })();

  // ---- the thread --------------------------------------------------------------------------
  let outcome = { settled: false, seconds: 0 };
  for (;;) {
    t0 = Date.now();
    if (!session.startThread(PROMPT)) break;
    outcome = await session.settle("turn 1", 30, during);
    if (calledRailway(session) || session.threads >= MAX_THREADS) break;
    run.note(`thread ${session.threads} called no railway tool; one fresh thread`, session.replies().at(-1) ?? "");
  }
  run.timings.turn1Seconds = outcome.seconds;
  const prompts = [PROMPT];
  // The person would say "go on" if the agent stopped at the diagnosis. At most twice.
  for (let nudge = 0; nudge < 2 && outcome.settled && session.shown?.thread?.status === "completed" && !greenAtSeconds && !(readySeenInFrame && failures.length); nudge += 1) {
    const feed = await feedOf(recordOf(project));
    if (feed?.overall === "ready" && failures.length) break;
    if (!(await session.send(PROMPT_ON))) break;
    prompts.push(PROMPT_ON);
    outcome = await session.settle(`turn ${session.turns}`, 20, during);
    run.timings[`turn${session.turns}Seconds`] = outcome.seconds;
  }
  await during(await session.readFrames().catch(() => []));
  const thread = session.shown?.thread;
  run.check("thread: the last turn completed", outcome.settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount}; ${session.turns} turn(s), ${session.threads} thread(s), model=${thread?.model}`);

  // ---- the transcript ------------------------------------------------------------------------
  const steps = session.steps();
  const stepLine = (step: Step) => `${step.tool} ${run.oneLine(inputText(step), 150)} → ${run.oneLine(step.output, 130)}`;
  console.log(`\n      ${steps.length} steps`);
  for (const step of steps) console.log(`        ${stepLine(step)}`);
  run.observations.transcript = steps.map(stepLine);
  run.observations.replies = session.replies().map(text => run.redact(text));
  const railway = steps.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps.findIndex(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  const firstRailway = steps.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway) && session.trace().some(entry => entry.resource === "skill://railway/SKILL.md"), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway.filter(step => step.tool === "railway_up");
  run.check("transcript: it brought the project up in a sandbox, and never on this machine", ups.length > 0 && ups[0]!.input?.target === "sandbox" && !ups.some(step => step.input?.target === "local"), ups.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
  const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
  run.note("slice the agent chose", JSON.stringify(onlyOf(ups[0]?.input)) + (ups[0]?.input?.volumes ? ` volumes ${JSON.stringify(ups[0].input.volumes)}` : ""));
  const told = railway.filter(step => /FAILED/.test(step.output));
  const toldBuild = railway.find(step => /Could not resolve/.test(step.output));
  const toldCrash = railway.find(step => /HANDLE_SALT is not set/.test(step.output));
  run.check("transcript: a tool result told the agent the build failed, with the builder's own line (Could not resolve \"./handle.ts\")", Boolean(toldBuild), toldBuild ? `${toldBuild.tool}: ${run.oneLine(toldBuild.output.match(/[^\n]*Could not resolve[^\n]*/)?.[0] ?? "", 140)}` : `${told.length} result(s) said FAILED: ${told.map(step => step.tool).join(", ")}`);
  run.check("transcript: a tool result told the agent the api crashed on start, with the service's own line (HANDLE_SALT is not set)", Boolean(toldCrash), toldCrash ? `${toldCrash.tool}: ${run.oneLine(toldCrash.output.match(/[^\n]*HANDLE_SALT is not set[^\n]*/)?.[0] ?? "", 140)}` : "no result carried that line");
  run.note("how the agent read the failures", `${railway.filter(step => step.tool === "railway_logs").length} railway_logs, ${railway.filter(step => step.tool === "railway_env").length} railway_env, ${railway.filter(step => step.tool === "railway_status").length} railway_status; order: ${railway.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const readyStatus = railway.filter(step => step.tool === "railway_status").findLast(step => /: READY\./.test(step.output));
  run.check("transcript: after the fixes railway_status reached READY", Boolean(readyStatus) && railway.lastIndexOf(readyStatus!) > Math.max(railway.indexOf(toldBuild ?? railway[0]!), railway.indexOf(toldCrash ?? railway[0]!)), run.oneLine(readyStatus?.output ?? railway.filter(step => step.tool === "railway_status").at(-1)?.output ?? "no railway_status", 160));
  const checked = railway.filter(step => step.tool === "railway_check");
  run.check("transcript: it ended with a wiring check that passed, run inside the sandbox", checked.some(step => /Wiring: all \d+ checks passed/.test(step.output)) && railway.lastIndexOf(checked.at(-1)!) > railway.indexOf(readyStatus ?? railway[0]!), run.oneLine(checked.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? "no railway_check", 120));
  const downs = railway.filter(step => step.tool === "railway_down");
  run.note("what the agent left running", downs.length ? downs.map(step => JSON.stringify(step.input)).join(" | ") : "no railway_down: the sandbox was left up");
  const reply = session.replies().at(-1) ?? "";
  run.note("final reply", run.oneLine(reply, 900));
  run.check("reply: it says what was wrong (the import and the missing variable) and that it now builds and boots", /handle/i.test(reply) && /HANDLE_SALT/.test(reply), run.oneLine(reply, 240));

  // ---- the working tree: the fix is real, and only the fix --------------------------------------
  const changed = dirty(project, broken);
  const committed = head(project) !== broken;
  run.note("did the agent commit", committed ? `yes, although asked not to: ${git(project, "log", "--oneline", `${broken}..HEAD`).trim()}` : "no: the fixes are uncommitted edits in the working tree");
  const iacNow = readFileSync(iacFile, "utf8");
  const serverNow = readFileSync(join(project, "apps/api/src/server.ts"), "utf8");
  run.check("working tree: the import is fixed in server.ts and HANDLE_SALT is declared in the Railway file (the start command still runs the bundle)", /from "\.\/handles(\.ts)?"/.test(serverNow) && /HANDLE_SALT/.test(iacNow) && /bun (run )?(\.\/)?dist\/server\.js/.test(iacNow), `changed: ${changed.join(", ") || "nothing"}; HANDLE_SALT line: ${run.oneLine(iacNow.match(/[^\n]*HANDLE_SALT[^\n]*/)?.[0]?.replace(/(["'`])[A-Za-z0-9+/=_-]{12,}\1/, '"<value>"') ?? "none", 90)}`);
  run.note("git diff --stat against the broken commit", git(project, "diff", "--stat", broken).trim().split("\n").join(" | ") || "(untracked only)");

  // ---- the frames -------------------------------------------------------------------------------
  run.note("frames while the thread ran", timeline);
  const buildFail = failures.find(failure => failure.stage === "build");
  const crashFail = failures.find(failure => failure.stage !== "build");
  run.check("frame: the bring-up view showed a FAILED state at the build stage, naming api, with the build log's own lines", Boolean(buildFail && buildFail.service === "api" && /Could not resolve/.test(buildFail.log)), buildFail ? `at ${buildFail.atSeconds}s: "${buildFail.what}" / "${run.oneLine(buildFail.why, 80)}" [${buildFail.where}]; log ${buildFail.log.split("\n").length} lines, e.g. ${run.oneLine(buildFail.log.match(/[^\n]*Could not resolve[^\n]*/)?.[0] ?? "", 90)}` : `failures seen: ${failures.map(failure => `${failure.service}/${failure.stage}`).join(", ") || "none"}`);
  run.check("frame: after the first fix it showed a second FAILED state, the api crashing on start, with the service's own log line", Boolean(crashFail && crashFail.service === "api" && /HANDLE_SALT is not set/.test(`${crashFail.log} ${crashFail.why}`)), crashFail ? `at ${crashFail.atSeconds}s: stage ${crashFail.stage}, "${crashFail.what}" / "${run.oneLine(crashFail.why, 110)}" [${crashFail.where}]` : "no second failure frame was seen");
  await session.bringInto("up", frame => frame.mode === "ready");
  const ready = (await session.shotOf("up", "loop-build-thread-ready.png", frame => frame.mode === "ready")) ?? readySeenInFrame;
  const saved = recordOf(project);
  run.check("frame: then Ready: api Online in the sandbox, with its HTTPS address", Boolean(ready && ready.mode === "ready" && ready.rows.api?.status === "Online" && /^https:\/\/api-/.test(ready.rows.api.urlText) && ready.sandbox?.id === saved?.id), ready ? `"${ready.barState}"; api ${ready.rows.api?.status} ${ready.rows.api?.urlText}; sandbox ${ready.sandbox?.id?.slice(0, 8)} ${ready.sandbox?.size}` : "no ready frame");
  const verify = await session.bringInto("check");
  run.check("frame: the verification view gives a passing verdict", verify?.verdict === "pass" && verify.evidence.length > 0 && verify.evidence.every(entry => entry.ok), verify ? `${verify.verdictText}; ${verify.tally}; "${run.oneLine(verify.verdictSub, 70)}"` : "no verification frame");
  await session.shot("loop-build-thread-green.png", "bottom");
  if (verify) await session.shotOf("check", "loop-build-thread-verified.png");

  // ---- the sandbox itself ------------------------------------------------------------------------
  stopSide = true;
  await side;
  run.note("sandbox feed over HTTPS while the thread ran", feedTimeline);
  run.note("sandbox, asked directly when its feed said the api was down", insideAtFailure);
  run.note("dashboard panel while the thread ran", panelTimeline);
  if (!run.check("sandbox: one is recorded for the copy, in the fixture's environment", Boolean(saved?.id) && saved?.environment === facts.environmentId, saved?.id ? `${saved.id}, ${saved.size?.cpu} vCPU / ${saved.size ? (saved.size.memoryMb / 1024).toFixed(1) : "?"} GB, ${saved.region}` : "no sandbox.raildev.json")) return;
  run.check("sandbox: its own feed said the api's build failed, then that the api crashed, then ready", feedTimeline.some(line => /build failed/i.test(line)) && feedTimeline.some(line => /api (crashed|unhealthy|failed)/.test(line) && !/build failed/i.test(line)) && /^\d+s ready/.test(feedTimeline.at(-1) ?? ""), feedTimeline.join("  ‖  ").slice(0, 600));
  // Asked of the sandbox the moment its feed first said ready after the failures (the agent may stop the slice afterwards: its call).
  const healthy = (atGreen?.ps ?? "").split("\n").filter(line => /-api-\d+ running .*\(healthy\)|-api-\d+ running/.test(line)).length;
  run.check("sandbox: at green, the api's containers were running there (asked by the harness, not through the server)", healthy >= 1, atGreen ? `at ${atGreen.atSeconds}s: ${atGreen.ps.split("\n").map(line => line.split(" ").slice(0, 2).join("=")).join(", ")}` : "the feed never said ready after a failure");
  run.check("sandbox: HANDLE_SALT, declared in the Railway file, was set in the running api container (its value is never read out)", /^set, \d+ characters/.test(atGreen?.variable ?? ""), run.oneLine(atGreen?.variable ?? "not asked", 120));
  run.check("sandbox: the running api was the new entrypoint (its log has the bundle's self-test line and the listen line)", /handle digests are salted/.test(atGreen?.logs ?? "") && /listening on/.test(atGreen?.logs ?? ""), run.oneLine(atGreen?.logs ?? "not asked", 200));
  run.check("https: GET /health on the sandbox's api address from this Mac answered 200, TLS verified", /^HTTP 200 .*TLS verify 0/.test(atGreen?.health ?? ""), atGreen?.health ?? "not asked");
  const stillUp = httpsGet(`https://${domainOf(saved, "api")}/health`);
  run.check("asked to leave it running, the agent did: the api still answers after the thread ended", stillUp.status === 200 && !downs.length, `HTTP ${stillUp.status}; ${downs.length} railway_down call(s)`);

  // ---- the dashboard's panel -----------------------------------------------------------------------
  run.check("sidecar: the dashboard's panel for this sandbox showed the api failed while it was (picture taken then)", panelFailures.some(kind => /api:/.test(kind)), panelFailures.join(" then ") || `never saw a failed card; ${panelTimeline.length} panel states`);
  run.check("sidecar: and showed it Online once it was, without a reload", Boolean(greenPanel), greenPanel ? `api ${greenPanel.cards.api?.status} "${greenPanel.cards.api?.label}"; header "${greenPanel.header.replace(/Updated.*/, "").trim()}"` : "never saw the api Online after a failed card");

  // ---- the numbers a storyboard frame would quote ------------------------------------------------------
  const fixWrites = edits.filter(edit => edit.files.length > 0);
  const lastFixAt = Math.round((lastWrite(project, changed) - t0) / 1000);
  run.numbers = {
    askToBuildFailureSeconds: buildFail?.atSeconds ?? null,
    askToCrashSeconds: crashFail?.atSeconds ?? null,
    askToGreenSeconds: greenAtSeconds || null,
    lastFixSavedAtSeconds: changed.length ? lastFixAt : null,
    lastFixToGreenSeconds: greenAtSeconds && changed.length && lastFixAt <= greenAtSeconds ? greenAtSeconds - lastFixAt : null,
    firstEditAtSeconds: fixWrites[0]?.atSeconds ?? null,
    failuresShown: failures.map(failure => `${failure.service} ${failure.stage} at ${failure.atSeconds}s`),
    filesTheAgentChanged: changed,
    threadSeconds: Object.entries(run.timings).filter(([name]) => /^turn/.test(name)).reduce((sum, [, value]) => sum + value, 0),
    measuredFrom: "seconds since the thread was started; frame states polled about once a second; fix time is the newest mtime among the files the working tree changes",
  };
  run.note("numbers", run.numbers);
  run.observations.prompts = prompts;
  // Last, because it changes T3's layout: T3's own view of what the working tree changes.
  if (await session.clickText("Changes")) {
    await sleep(2500);
    await session.shot("loop-build-thread-changes.png", "here");
  }
  if (session.consoleErrors().length > 0) run.note("T3 page console errors", run.oneLine(session.consoleErrors().join(" | "), 300));
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  stopSide = true;
  await dashboard?.close();
  await cleanup(run, staged, session);
}
run.finish({ loop: "S3 Build", threads: session?.threads ?? 0, turns: session?.turns ?? 0, prompts: (run.observations.prompts as string[] | undefined) ?? [PROMPT] }, crashed);
