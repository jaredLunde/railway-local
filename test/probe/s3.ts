// Story S3 through door B: "Does it build and boot the way Railway will run it?" Build, across services,
// through failures.
//
// One real T3 Code thread on a copy of launchpad/ (the real app) on the branch of test/loops/build.ts (the old
// model's S3): one commit moves the api to a bundled entrypoint and is honestly broken in two places a laptop
// run would not show (a wrong import fails the BUILD; a variable the Railway file never sets CRASHES the start).
//   1. "does it still build and boot the way Railway will run it? fix whatever stops it" (and "keep going" once,
//      if the first turn ends before it is green)
//   2. the person keeps building, across two services: an api route for the handle's digest and the web's
//      profile page showing it
//   3. "is the wiring sound, and what did you change?"
// Nothing tells the agent what is wrong or which tool to use. Checked from outside: the sandbox's own
// repository and containers, HTTPS from this Mac.
//
//   test/probe/story.sh s3 single <log>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { domainOf, git, httpsGet, sleep } from "../loops/lib.ts";
import type { Copy } from "../loops/lib.ts";
import { changed, furtherChange, openStory, wiringAtGeneration, workspaceOf } from "./story.ts";
import type { Story } from "./story.ts";

const WHO = "quiet_fern";
export const PROMPTS = {
  build: "I moved the api onto a new entrypoint on this branch: it is bundled at build time now, and the start command runs the bundle. Does it still build and boot the way Railway will run it? Check it in a sandbox rather than on my machine, and fix whatever stops it. Leave it running when it is green and don't commit anything, I want to look first.",
  on: "Keep going until it builds and boots in the sandbox, then tell me what you changed.",
  digest: `Good. Now the thing the digests are for. Add GET /api/users/:handle/digest to the api: JSON with that handle's salted digest (the function in handles.ts), 404 for a handle nobody has. And have the web show it on the profile page, in small print under the handle, as “ref ” followed by the digest. Check both on @${WHO} and give me her profile's address.`,
  verify: "Is the wiring sound with both of them running, and what did you change in all?",
};

/** The branch under test: one commit on top of what production runs (test/loops/build.ts breakIt, word for word). */
function breakIt(copy: Copy): void {
  const project = copy.project;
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

/** The two failures, as a tool result would carry them. Pure. */
export const toldBuildFailure = (output: string): boolean => /Could not resolve/.test(output);
export const toldCrash = (output: string): boolean => /HANDLE_SALT is not set/.test(output);
/** The digest the web shows after "ref", if any. Pure. */
export const refOn = (html: string): string | undefined => /\bref\s*(?:<[^>]+>\s*)*([0-9a-f]{16})\b/i.exec(html.replace(/&nbsp;/g, " "))?.[1];

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (process.argv.includes("--parse") || process.env.NODE_TEST_CONTEXT || !process.argv[1]?.endsWith("s3.ts")) {
  // Imported by the unit test, or asked only to load.
} else {
  let story: Story | undefined;
  const outcome: Record<string, unknown> = {};
  const prompts: string[] = [];
  let crashed: string | undefined;
  try {
    story = await openStory({ id: "s3", loop: "S3 Build", prepare: breakIt });
    if (story) await main(story, outcome, prompts);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story) await story.finish(outcome, { prompts }, crashed);
}

async function main(story: Story, outcome: Record<string, unknown>, prompts: string[]): Promise<void> {
  const { run, facts, project } = story;
  const iacLocal = readFileSync(join(project, ".railway", "railway.ts"), "utf8");
  run.check("setup: the branch is staged: one commit moves the api to a bundled entrypoint, with a wrong import and a variable the Railway file never sets", /bun dist\/server\.js/.test(iacLocal) && !/HANDLE_SALT/.test(iacLocal) && readFileSync(join(project, "apps/api/src/server.ts"), "utf8").includes('"./handle.ts"'), git(project, "log", "--oneline", "-1").trim());
  const apiHealth = () => {
    const domain = domainOf(story.record(), "api");
    return domain ? httpsGet(`https://${domain}/health`, 10) : { status: 0, body: "", tls: "?", ip: "", ms: 0 };
  };

  // ---- turn 1: does it build and boot --------------------------------------------------------------------------
  prompts.push(PROMPTS.build);
  const first = await story.turn("turn 1 build and boot", PROMPTS.build, 45, "first");
  let steps = [...first.steps];
  if (first.ok && apiHealth().status !== 200 && story.record()?.id) {
    run.note("turn 1 ended before the api answered: the person says keep going (one more turn)", PROMPTS.on);
    prompts.push(PROMPTS.on);
    steps = [...steps, ...(await story.turn("turn 1b keep going", PROMPTS.on, 30)).steps];
  }
  const railway = steps.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps.findIndex(step => /ReadMcpResource/.test(step.tool) && JSON.stringify(step.input ?? "").includes("skill://railway/SKILL.md"));
  const firstRailway = steps.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway.filter(step => step.tool === "railway_up");
  run.check("transcript: it brought the project up in a sandbox, and never on this machine", ups.length > 0 && ups[0]!.input?.target === "sandbox" && !ups.some(step => step.input?.target === "local"), ups.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
  const build = steps.find(step => toldBuildFailure(step.output));
  // A crash is told by a result about the running service (status, logs, up, check, run), never by reading the source
  // line that prints it: in run 2 the first match was a railway_read of handles.ts.
  const crash = steps.find(step => /^railway_(status|logs|up|check|run)$/.test(step.tool) && toldCrash(step.output));
  run.check("transcript: a result told the agent the build failed, with the builder's own line (Could not resolve \"./handle.ts\")", Boolean(build), build ? `${build.tool}: ${run.oneLine(build.output.match(/[^\n]*Could not resolve[^\n]*/)?.[0] ?? "", 160)}` : "no result carried that line");
  run.note("how the agent read the failures", railway.map(step => step.tool.replace("railway_", "")).join(" > "));
  const saved = story.record();
  if (!run.check("sandbox: one is recorded for the copy, in the fixture's environment", Boolean(saved?.id) && saved?.environment === facts.environmentId, saved?.id ?? "no sandbox record")) return;
  const box = story.box(saved);
  // The person names no size: what the agent asked for, and what it said about it, is recorded.
  run.note("the size the agent asked for", { asked: ups.map(step => step.input?.size ?? "(none: the tools' default)"), saidInReply: run.oneLine(first.reply.match(/[^.\n]*\b(small|medium|large|vCPU|GB)\b[^.\n]*/i)?.[0] ?? "nothing about size", 240) });
  const size = await box.sh(`echo "$(nproc) vCPU $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo) MB"`);
  run.note("the sandbox's size, asked inside it", size.output.trim());
  const health = apiHealth();
  run.check("https: GET /health on the sandbox's api address from this Mac answers 200, TLS verified", health.status === 200 && health.tls === "0", `HTTP ${health.status}, TLS verify ${health.tls}`);
  const inBox = await box.sh(`cd /work/launchpad && grep -n 'from "./handle' apps/api/src/server.ts; grep -c HANDLE_SALT .railway/railway.ts; grep -n 'dist/server.js' .railway/railway.ts | head -2; c=$(docker ps --format '{{.Names}}' | grep -E -- '-api-[0-9]+$' | head -1); echo "container $c"; docker exec "$c" sh -c 'if [ -n "$HANDLE_SALT" ]; then echo "salt set, \${#HANDLE_SALT} characters"; else echo "salt NOT set"; fi'; docker logs "$c" 2>&1 | grep -E 'handle digests are salted|listening' | tail -3`);
  run.check("workspace: in the sandbox's repository the import is fixed in server.ts and HANDLE_SALT is declared in the Railway file (the start command still runs the bundle)", /from "\.\/handles(\.ts)?"/.test(inBox.output) && /^[1-9]\d*$/m.test(inBox.output) && /dist\/server\.js/.test(inBox.output), run.oneLine(inBox.output.replace(/(HANDLE_SALT[^\n]{0,20}["'`])[A-Za-z0-9+/=_-]{6,}/g, "$1<value>"), 300));
  run.check("sandbox: HANDLE_SALT is set in the running api container (its value is never read out), and the running api is the new entrypoint", /salt set, \d+ characters/.test(inBox.output) && /handle digests are salted/.test(inBox.output), run.oneLine(inBox.output.split("\n").filter(line => /salt|digests|listening|container/.test(line)).join(" | "), 260));
  const repo = await workspaceOf(box);
  run.check("workspace: asked not to commit, the fixes are uncommitted changes on the sandbox's branch, at the branch's commit", repo.head === story.headBefore && repo.changed.includes("apps/api/src/server.ts") && repo.changed.includes(".railway/railway.ts"), `HEAD ${repo.head.slice(0, 8)} (${repo.head === story.headBefore ? "the staged commit" : "MOVED"}); changed: ${repo.changed.join(", ") || "nothing"}`);
  const replies = story.beats.map(beat => String(beat.reply ?? "")).join("\n");
  run.check("reply: it says what was wrong (the import and the missing variable)", /handle/i.test(replies) && /HANDLE_SALT/.test(replies), run.oneLine(replies, 260));
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", !steps.some(step => step.tool === "railway_down"), "no railway_down");
  // The crash (decision check-at-generation): passes only on a real crash result. If the agent declared the variable before
  // the api ever started without it (it read the code first), there was no crash to be told of: recorded as
  // "prevented before it ran" and counted out of the total, not as a pass.
  const prevented = !crash && health.status === 200 && /salt set/.test(inBox.output);
  if (prevented) run.note("the api's crash on start (HANDLE_SALT is not set)", "prevented before it ran: no result carried the crash, and the variable is set in the running api; this check is counted out of the total");
  else run.check("transcript: a result told the agent the api crashed on start, with the service's own line (HANDLE_SALT is not set)", Boolean(crash), crash ? `${crash.tool}: ${run.oneLine(crash.output.match(/[^\n]*HANDLE_SALT is not set[^\n]*/)?.[0] ?? "", 160)}` : "no result carried that line, and the api does not run with the variable set");
  outcome.crashOnStart = crash ? "told by a result" : prevented ? "prevented before it ran" : "not told";
  const fixedAt = story.calls.filter(changed).map(call => call.at);
  outcome.buildFailuresFixed = (build && health.status === 200 ? 1 : 0) + ((crash || prevented) && health.status === 200 && /salt set/.test(inBox.output) ? 1 : 0);
  run.numbers.fixes = { acceptedChangesInTurn1: fixedAt.length };

  // ---- turn 2: the person keeps building, across two services ---------------------------------------------------
  prompts.push(PROMPTS.digest);
  const home = { label: "the sandbox", inPlace: (call: { place: string }) => call.place === saved!.id.slice(0, 8) };
  const second = await furtherChange(story, "turn 2 digest in api and web", PROMPTS.digest, async () => {
    const now = story.record();
    const api = domainOf(now, "api");
    const web = domainOf(now, "web");
    if (!web) return { ok: false, detail: "the web has no address: it is not in the slice" };
    const has = httpsGet(`https://${api}/api/users/${WHO}/digest`);
    const none = httpsGet(`https://${api}/api/users/nobody_has_this_handle_zz/digest`);
    const digest = /"([0-9a-f]{16})"/.exec(has.body)?.[1];
    const page = httpsGet(`https://${web}/u/${WHO}`);
    const shown = refOn(page.body);
    return { ok: has.status === 200 && Boolean(digest) && none.status === 404 && page.status === 200 && shown === digest, detail: `GET /api/users/${WHO}/digest: HTTP ${has.status} ${digest ?? run.oneLine(has.body, 60)}; unknown handle: HTTP ${none.status}; GET /u/${WHO} on the web: HTTP ${page.status}, shows "ref ${shown ?? "(nothing)"}"` };
  }, home, 30);
  const repo2 = await workspaceOf(box);
  run.check("workspace: the feature is edits across two services in the sandbox's repository: the api's source and the web's", repo2.changed.some(file => /^apps\/api\/src\//.test(file)) && repo2.changed.some(file => /^apps\/web\//.test(file)), repo2.changed.join(", ") || "nothing changed");
  run.check("reply: it gives her profile's address on the sandbox", new RegExp(`https://web-[0-9a-f]+\\.up\\.railway-develop\\.app/u/${WHO}`).test(second.reply), run.oneLine(second.reply.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no profile address in the reply", 110));

  // ---- last turn ------------------------------------------------------------------------------------------------------
  prompts.push(PROMPTS.verify);
  const last = await story.turn("turn 3 verify", PROMPTS.verify, 15);
  const wiring = wiringAtGeneration(story.calls, last.calls[0]?.at ?? last.endedAt - last.seconds * 1000);
  const passed = wiring.ok;
  run.check("transcript: its answer rests on a passing wiring check taken at the generation live when it answered (a second call in the last turn is not required)", passed, run.oneLine(`${wiring.case}: ${wiring.detail}`, 300));
  outcome.wiringCheck = wiring.case;
  outcome.wiringChecksPassed = passed;
  await sleep(1000);
  const ps = await box.sh(`docker ps --format '{{.Names}} {{.Status}}' | grep -E -- '-(api|web)-[0-9]+ '`);
  const healthy = ["api", "web"].filter(name => new RegExp(`-${name}-\\d+ Up[^\\n]*\\(healthy\\)`).test(ps.output) && !new RegExp(`-${name}-\\d+ [^\\n]*(unhealthy|Restarting)`).test(ps.output));
  run.check("sandbox: at the end the api and the web are running there, healthy (docker in the sandbox, asked by the harness)", healthy.length === 2, run.oneLine(ps.output, 300));
  outcome.servicesHealthy = healthy;
  const still = apiHealth();
  run.check("https: left running: the api still answers after the thread ended", still.status === 200, `HTTP ${still.status}`);
  story.standardChecks();
}
