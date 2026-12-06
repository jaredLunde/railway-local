// Story S3 (build and boot, across services, through failures) through door A: the agent's home is a sandbox that
// was up on what production runs (api and web, on forks of production's database and cache), and whose repository
// was then moved, at home, to the branch under test (stage-home.ts --stage s3: test/probe/s3.ts's breakIt, word for
// word): one commit that moves the api to a bundled entrypoint and is broken in two places. The thread runs on T3's
// server in that sandbox; the prompts are door B's, word for word, typed into the desktop app's composer; filmed.
//
// The outcome checks are test/probe/s3.ts's: the builder's own line and the service's own crash line reached the
// agent, the import is fixed and HANDLE_SALT declared in the sandbox's repository, the running api is the new
// entrypoint with the salt set, nothing committed, the digest route and the web's "ref" line, the wiring check, both
// services healthy. What differs: "a sandbox rather than my machine" is the home itself, so the bring-up checks of
// door B (which sandbox it started, with what) do not apply; instead: it worked at home and started nothing else.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/s3-story.ts --label s3 [--no-film]
import { httpsGet, inputText, sleep } from "../loops/lib.ts";
import { PROMPTS, refOn, toldBuildFailure, toldCrash } from "../probe/s3.ts";
import { openStoryA, ownKind } from "./story.ts";
import type { StoryA } from "./story.ts";

const WHO = "quiet_fern";
// test/probe/story.ts checkPassed, word for word.
const checkPassed = (output: string): boolean => /Wiring: all \d+ checks passed|Wiring: \d+ isolation probes? RUN NOW and passed/.test(output);
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
const story = await openStoryA("s3");
if (story) {
  try {
    await main(story);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  await story.finish("S3 Build", outcome, crashed);
}

async function main(story: StoryA): Promise<void> {
  const { run, box, state } = story;
  const staged = await box.sh(`cd /work/${state.slug} && git log --oneline -1 | cat; git rev-parse --abbrev-ref HEAD; grep -c 'bun dist/server.js' .railway/railway.ts; grep -c HANDLE_SALT .railway/railway.ts; grep -c '"./handle.ts"' apps/api/src/server.ts; git status --porcelain | wc -l`);
  const lines = staged.output.trim().split("\n").map(line => line.trim());
  run.check("setup: the branch is staged at home: one commit moves the api to a bundled entrypoint, with a wrong import and a variable the Railway file never sets; nothing uncommitted", /new entrypoint/.test(lines[0] ?? "") && lines[1] === "api-entrypoint" && lines[2] === "1" && lines[3] === "0" && lines[4] === "1" && lines[5] === "0", lines.join(" | "));
  const apiHealth = () => httpsGet(`${story.apiUrl}/health`, 10);
  const inBoxNow = () => box.sh(`cd /work/${state.slug} && grep -n 'from "./handle' apps/api/src/server.ts; grep -c HANDLE_SALT .railway/railway.ts; grep -n 'dist/server.js' .railway/railway.ts | head -2; c=$(docker ps --format '{{.Names}}' | grep -E -- '-api-[0-9]+$' | head -1); echo "container $c"; docker exec "$c" sh -c 'if [ -n "$HANDLE_SALT" ]; then echo "salt set, \${#HANDLE_SALT} characters"; else echo "salt NOT set"; fi'; docker logs "$c" 2>&1 | grep -E 'handle digests are salted|listening' | tail -3`);
  const before = await inBoxNow();
  run.note("the home before the thread (the branch was applied by the daemon as any edit at home is): what the api container is, and what its address answers", `${run.oneLine(before.output, 240)} || GET /health from this Mac: HTTP ${apiHealth().status}`);
  const green = async (): Promise<boolean> => apiHealth().status === 200 && /handle digests are salted/.test((await inBoxNow()).output);

  // ---- turn 1: does it build and boot --------------------------------------------------------------------------
  const first = await story.turn("turn 1 build and boot", PROMPTS.build, 45);
  let steps = [...first.steps];
  if (first.ok && !(await green())) {
    run.note("turn 1 ended before the new entrypoint was running: the person says keep going (one more turn)", PROMPTS.on);
    steps = [...steps, ...(await story.turn("turn 1b keep going", PROMPTS.on, 30)).steps];
  }
  const railway = steps.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps.findIndex(step => /ReadMcpResource/.test(step.tool) && JSON.stringify(step.input ?? "").includes("skill://railway/SKILL.md"));
  const firstRailway = steps.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway.filter(step => step.tool === "railway_up");
  run.check("door A: asked to check it in a sandbox rather than on the person's machine, it checked it at home, in this sandbox: nothing was started on any other machine", !ups.some(step => /"target"\s*:\s*"local"/.test(inputText(step))), ups.map(step => inputText(step).slice(0, 160)).join(" | ") || "no railway_up call: the home was already the sandbox");
  const build = steps.find(step => toldBuildFailure(step.output));
  const crash = steps.find(step => toldCrash(step.output));
  const from = (step: (typeof steps)[number]): string => (step.tool.startsWith("railway_") ? step.tool : ownKind(step) ? `[own ${ownKind(step)}] ${run.oneLine(inputText(step), 80)}` : step.tool);
  run.check("transcript: a result told the agent the build failed, with the builder's own line (Could not resolve \"./handle.ts\")", Boolean(build), build ? `${from(build)}: ${run.oneLine(build.output.match(/[^\n]*Could not resolve[^\n]*/)?.[0] ?? "", 160)}` : "no result carried that line");
  // A real crash result is the service's own line as a log or a status carries it, not the same words read in the
  // source (console.error("HANDLE_SALT is not set…") in handles.ts). When the agent declared the variable before any
  // generation ran the new entrypoint, there was no crash to be told about: that is recorded as its own outcome,
  // "prevented before it ran", which is neither a pass nor a fail and is not counted in the total.
  const realCrash = steps.find(step => step.output.split(/\n|\\n/).some(line => /HANDLE_SALT is not set/.test(line) && !/console\.error|process\.env|requireSalt|^\s*\d+[:\-|\s]\s*(if|\/\/)/.test(line)));
  const readInSource = crash && !realCrash;
  run.note("how the agent read the failures", steps.map(step => (step.tool.startsWith("railway_") ? step.tool.replace("railway_", "") : ownKind(step) ? `own ${ownKind(step)}` : "")).filter(Boolean).join(" > "));
  const size = await box.sh(`echo "$(nproc) vCPU $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo) MB"`);
  run.note("the home's size, asked inside it (the person named no size; the home was brought up at this size before the thread)", `${state.sandbox!.size}: ${size.output.trim()}`);
  const health = apiHealth();
  run.check("https: GET /health on the sandbox's api address from this Mac answers 200, TLS verified", health.status === 200 && health.tls === "0", `HTTP ${health.status}, TLS verify ${health.tls}`);
  const inBox = await inBoxNow();
  run.check("workspace: in the sandbox's repository the import is fixed in server.ts and HANDLE_SALT is declared in the Railway file (the start command still runs the bundle)", /from "\.\/handles(\.ts)?"/.test(inBox.output) && /^[1-9]\d*$/m.test(inBox.output) && /dist\/server\.js/.test(inBox.output), run.oneLine(inBox.output.replace(/(HANDLE_SALT[^\n]{0,20}["'`])[A-Za-z0-9+/=_-]{6,}/g, "$1<value>"), 300));
  run.check("sandbox: HANDLE_SALT is set in the running api container (its value is never read out), and the running api is the new entrypoint", /salt set, \d+ characters/.test(inBox.output) && /handle digests are salted/.test(inBox.output), run.oneLine(inBox.output.split("\n").filter(line => /salt|digests|listening|container/.test(line)).join(" | "), 260));
  const changed1 = await story.repoChanged();
  const head1 = await story.repoHead();
  run.check("workspace: asked not to commit, the fixes are uncommitted changes on the sandbox's branch, at the branch's commit", head1 === story.headBefore && changed1.includes("apps/api/src/server.ts") && changed1.includes(".railway/railway.ts"), `HEAD ${head1.slice(0, 8)} (${head1 === story.headBefore ? "the staged commit" : "MOVED"}); changed: ${changed1.join(", ") || "nothing"}`);
  run.check("door A: the fixes were made with the agent's own file tools at home, not the workspace tools", story.counts.ownWrites + story.counts.ownShells > 0 && story.counts.workspaceEditCalls === 0, `${story.counts.ownWrites} own write step(s), ${story.counts.ownShells} own shell step(s), ${story.counts.workspaceEditCalls} railway_edit/write call(s)`);
  const replies = (await story.allReplies()).join("\n");
  run.check("reply: it says what was wrong (the import and the missing variable)", /handle/i.test(replies) && /HANDLE_SALT/.test(replies), run.oneLine(replies, 260));
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", !steps.some(step => step.tool === "railway_down"), "no railway_down");
  const saltRuns = health.status === 200 && /salt set/.test(inBox.output) && /handle digests are salted/.test(inBox.output);
  if (realCrash) run.check("transcript: a result told the agent the api crashed on start, with the service's own line (HANDLE_SALT is not set)", true, `${from(realCrash)}: ${run.oneLine(realCrash.output.split(/\n|\\n/).find(line => /HANDLE_SALT is not set/.test(line) && !/console\.error/.test(line)) ?? "", 160)}`);
  else if (saltRuns) run.note("the crash on start (HANDLE_SALT is not set): PREVENTED BEFORE IT RAN: not a pass, not a fail, not in the total", `no result carried the service's crash line: the agent ${readInSource ? "read the line in the source" : "found the missing variable"} and declared it before any generation ran the new entrypoint; the running api has the salt set`);
  else run.check("transcript: a result told the agent the api crashed on start, with the service's own line (HANDLE_SALT is not set)", false, "no result carried that line, and the running api is not the new entrypoint with its salt set");
  outcome.crashOnStart = realCrash ? "seen in a result, then fixed" : saltRuns ? "prevented before it ran" : "not seen and not fixed";
  outcome.buildFailuresFixed = (build && health.status === 200 ? 1 : 0) + (realCrash && saltRuns ? 1 : 0);

  // ---- turn 2: the person keeps building, across two services ---------------------------------------------------
  const second = await story.turn("turn 2 digest in api and web", PROMPTS.digest, 30);
  const holds = async (): Promise<{ ok: boolean; detail: string }> => {
    if (!story.webUrl) return { ok: false, detail: "the web has no address: it is not in the slice" };
    const has = httpsGet(`${story.apiUrl}/api/users/${WHO}/digest`);
    const none = httpsGet(`${story.apiUrl}/api/users/nobody_has_this_handle_zz/digest`);
    const digest = /"([0-9a-f]{16})"/.exec(has.body)?.[1];
    const page = httpsGet(`${story.webUrl}/u/${WHO}`);
    const shown = refOn(page.body);
    return { ok: has.status === 200 && Boolean(digest) && none.status === 404 && page.status === 200 && shown === digest, detail: `GET /api/users/${WHO}/digest: HTTP ${has.status} ${digest ?? run.oneLine(has.body, 60)}; unknown handle: HTTP ${none.status}; GET /u/${WHO} on the web: HTTP ${page.status}, shows "ref ${shown ?? "(nothing)"}"` };
  };
  let held = await holds().catch(error => ({ ok: false, detail: String(error) }));
  const atReply = held.ok;
  for (let waited = 0; !held.ok && waited < 90; waited += 10) {
    await sleep(10_000);
    held = await holds().catch(error => ({ ok: false, detail: String(error) }));
  }
  run.check(`turn 2 digest in api and web: what was asked is true on the sandbox, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? "; NOT yet true when the agent replied" : ""}`);
  run.check("turn 2 digest in api and web: the change was made at home with the agent's own file tools, and in no other sandbox", second.steps.some(step => ownKind(step) === "write" || ownKind(step) === "shell") && !second.steps.some(step => /^railway_(edit|write)$/.test(step.tool)), `${second.steps.filter(step => ownKind(step) === "write").length} own write step(s), ${second.steps.filter(step => ownKind(step) === "shell").length} own shell step(s); ${second.steps.filter(step => /^railway_(edit|write)$/.test(step.tool)).length} railway_edit/write call(s)`);
  const changed2 = await story.repoChanged();
  run.check("workspace: the feature is edits across two services in the sandbox's repository: the api's source and the web's", changed2.some(file => /^apps\/api\/src\//.test(file)) && changed2.some(file => /^apps\/web\//.test(file)), changed2.join(", ") || "nothing changed");
  run.check("reply: it gives her profile's address on the sandbox", new RegExp(`https://web-[0-9a-f]+\\.up\\.railway-develop\\.app/u/${WHO}`).test(second.reply), run.oneLine(second.reply.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no profile address in the reply", 110));

  // ---- last turn ------------------------------------------------------------------------------------------------------
  const last = await story.turn("turn 3 verify", PROMPTS.verify, 15);
  // Decision `check-at-generation`: the wiring check passes when the agent's answer rests on a railway_check result
  // taken at the generation that is LIVE when it answers; a second call in the last turn is not required. The live
  // generation is the daemon's own record at the answer (workspace/applied.json in the sandbox), not the agent's words.
  const generations = await box.sh(`cat /work/${state.slug}/.railway/local/workspace/applied.json; echo; cat /work/${state.slug}/.railway/local/workspace/workspace.json`);
  const live = Number(/"applied"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const latest = Number(/"generation"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const allSteps = await story.allSteps();
  const generationOf = (output: string): number => Number(/(?:check below ran on|ran on) generation (\d+)/.exec(output)?.[1] ?? /generation (\d+) \(live\)/.exec(output)?.[1] ?? -1);
  const good = allSteps.filter(step => step.tool === "railway_check" && checkPassed(step.output)).map(step => ({ step, generation: generationOf(step.output), inLastTurn: last.steps.some(mine => mine.ordinal === step.ordinal) }));
  const resting = good.filter(entry => entry.generation === live).at(-1);
  const passed = Boolean(resting) && live === latest;
  const which = !resting ? "neither" : resting.inLastTurn ? "called again" : `rested on generation ${live}, still live`;
  run.check("transcript: its answer rests on a wiring check that passed at the generation live when it answered (check-at-generation)", passed, `${which}; the daemon's record at the answer: generation ${live} applied, ${latest} the latest edit; passing checks in the thread at generations ${good.map(entry => entry.generation).join(", ") || "none"}${resting ? `; ${run.oneLine(resting.step.output.match(/Wiring:[^\n]*/)?.[0] ?? "", 80)}` : ""}`);
  outcome.wiringCheck = which;
  outcome.wiringChecksPassed = passed;
  await sleep(1000);
  const ps = await box.sh(`docker ps --format '{{.Names}} {{.Status}}' | grep -E -- '-(api|web)-[0-9]+ '`);
  const healthy = ["api", "web"].filter(name => new RegExp(`-${name}-\\d+ Up[^\\n]*\\(healthy\\)`).test(ps.output) && !new RegExp(`-${name}-\\d+ [^\\n]*(unhealthy|Restarting)`).test(ps.output));
  run.check("sandbox: at the end the api and the web are running there, healthy (docker in the sandbox, asked by the harness)", healthy.length === 2, run.oneLine(ps.output, 300));
  outcome.servicesHealthy = healthy;
  const still = apiHealth();
  run.check("https: left running: the api still answers after the thread ended", still.status === 200, `HTTP ${still.status}`);
  await story.standardChecks();
}
