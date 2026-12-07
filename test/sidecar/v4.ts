// Sidecar v4, proven once against real raildev sandboxes (no fixtures, no LLM). What test/sidecar/v2.mjs `states`
// asserts from fixtures is asserted here from a real `rlocal sandbox up` of the real app, through the real feed and
// the dashboard's panel:
//
// The model (decision workspace-is-the-only-path): the sandbox IS the workspace. The copy of launchpad on this machine
// is read once, when the first sandbox is created (the seed: its commit, with what is uncommitted as one labelled
// commit on top). Every change after that is made in the sandbox's own repository (/work/launchpad), as a second
// person at a shell there would make it, and its daemon applies it. Nothing is sent from this machine again.
//
//   A. a FIRST up whose build fails (the api cannot resolve an import at `bun build`):
//        3. the feed's `build.stage` names the step that failed, not the last step the builder started
//        4. the feed keeps being written while only the router is up; the panel never says "Last heard …"
//        5. the failed build carries its own start and end
//   B. the fix, and the same sandbox comes up:
//        1. web forbids framing (its own `frame-ancestors 'none'`): the feed says so, the panel's Preview draws
//           no frame, gives the address, the reason, "Open preview" and a status that is refreshed; the header
//           still reaches a browser untouched (the router strips nothing)
//        5. each card says how long its build and deploy took
//   C. the sandbox is saved as a template and destroyed; a NEW sandbox is started from the template:
//        2. the feed names the template; the header says "Started from template <name> · saved <when>"; the db
//           card and the Forks tab say where the data came from; the tree is rooted at the template
//        6. other sandboxes of the environment are folded away from this one's tree
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/sidecar/v4.ts [--keep]
//
// One sandbox at a time, two in all, one template; every one removed. Never writes to the fixture project.
// Holds one functional slot for the run and starts nothing while /tmp/raildev-hold or another's /tmp/raildev-quiet exists.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteTemplate, destroySandbox, listTemplates } from "../../src/raildev.ts";
import { REPO, cleanup, domainOf, feedOf, git, httpsGet, newRun, recordOf, shotPath, sleep, stage, openDashboard } from "../loops/lib.ts";
import type { Dashboard, Stage } from "../loops/lib.ts";
import { execIn } from "../../src/sandbox.ts";
import { enterLive, repoCommit } from "../harness/live.ts";
import { review } from "../harness/review.ts";

const run = newRun("sidecar-v4");

/** The whole feed document of a sandbox's stack, asked of its router with the stack's token (read in the sandbox; kept in memory only). */
async function fullFeedOf(project: string, box: { id: string; project: string; environment: string; domains: Record<string, string> }): Promise<{ status: number; tokenRead: boolean; feed?: any }> {
  const canvas = (box.domains.canvas ?? "").split("@")[0];
  if (!canvas) return { status: 0, tokenRead: false };
  const read = await execIn(project, box, `cat "$(find /work/launchpad/.railway/local -maxdepth 3 -name feed-token | head -1)" 2>/dev/null`, { timeoutMs: 60_000 }).catch(() => undefined);
  const token = String(read?.output ?? "").trim().split("\n").at(-1) ?? "";
  if (!/^\S{16,}$/.test(token)) return { status: 0, tokenRead: false };
  try {
    const got = await fetch(`https://${canvas}/_rlocal/full/state.json`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    return { status: got.status, tokenRead: true, feed: got.status === 200 ? await got.json() : undefined };
  } catch {
    return { status: 0, tokenRead: true };
  }
}
const RLOCAL = join(REPO, "bin", "rlocal");
const LOGS = join(REPO, "test", ".tmp", "sidecar-v4");
const NAME = `sidecar-v4-${Date.now().toString(36).slice(-5)}`;
const SLICE = "web,api";
/** The sandbox's workspace: the project's repository there. */
const WORKSPACE = "/work/launchpad";

interface Ran {
  status: number;
  output: string;
  seconds: number;
}
function cli(cwd: string, args: string[], name: string, timeoutMs = 25 * 60_000): Promise<Ran> {
  mkdirSync(LOGS, { recursive: true });
  const began = Date.now();
  return new Promise(resolve => {
    const child = spawn(RLOCAL, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "" }).filter(([key]) => key !== "FORCE_COLOR")) });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("close", code => {
      clearTimeout(timer);
      writeFileSync(join(LOGS, `${name}.log`), run.redact(output));
      resolve({ status: code ?? 1, output, seconds: (Date.now() - began) / 1000 });
    });
  });
}

/**
 * The api gains a build step that cannot succeed: `bun build` of an entrypoint that imports a file that is not there.
 * Made in the copy BEFORE the sandbox exists and left uncommitted: the seed carries it into the sandbox as the one
 * labelled commit "rlocal: uncommitted at seed" on top of the copy's HEAD (src/seed.ts). The fix is made in the sandbox.
 */
const BROKEN = ["apps/api/package.json", "apps/api/src/index.ts"];
function breakTheBuild(project: string): void {
  const packageFile = join(project, "apps", "api", "package.json");
  const manifest = JSON.parse(readFileSync(packageFile, "utf8"));
  manifest.scripts = { ...manifest.scripts, build: "bun build src/index.ts --target=bun --outdir=dist" };
  writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const entry = join(project, "apps", "api", "src", "index.ts");
  writeFileSync(entry, `import "./handle.ts"; // the file is handles.ts\n${readFileSync(entry, "utf8")}`);
}

// The same change test/harness/template.ts stages for the review story (kept word for word).
/**
 * The change the author is working on: a renamed account's profile says what it was called. Two files, one per service.
 * Nothing is written on this machine: the two files' new contents are returned, to be written in the sandbox's workspace.
 */
function theChange(project: string): Record<string, string> {
  const api = join(project, "apps", "api", "src", "index.ts");
  const web = join(project, "apps", "web", "views.js");
  const apiSource = readFileSync(api, "utf8");
  const before = "    is_viewer: viewer?.id === Number(user.id),\n  };\n}";
  if (!apiSource.includes(before)) throw new Error("launchpad's api no longer has the profile() this harness edits");
  const apiChanged = apiSource
      .replace(before, "    is_viewer: viewer?.id === Number(user.id),\n    // Set by the handle migration for an account that had to give its handle up.\n    renamed_from: await renamedFrom(Number(user.id)),\n  };\n}\n\n/** The handle this account had before the handle migration renamed it, if it did. */\nasync function renamedFrom(id: number): Promise<string | null> {\n  try {\n    const [row] = await q(`select old_handle from handle_renames where user_id = $1`, [id]);\n    return row ? String(row.old_handle) : null;\n  } catch {\n    // Before the migration there is no such table.\n    return null;\n  }\n}");
  const webSource = readFileSync(web, "utf8");
  const chip = '${user.follows_viewer ? ` <span class="chip">Follows you</span>` : ""}</p>';
  if (!webSource.includes(chip)) throw new Error("launchpad's web no longer has the profile header this harness edits");
  const webChanged = webSource.replace(chip, '${user.follows_viewer ? ` <span class="chip">Follows you</span>` : ""}${user.renamed_from ? ` <span class="chip" data-renamed-from>Was @${esc(user.renamed_from)}</span>` : ""}</p>');
  return { "apps/api/src/index.ts": apiChanged, "apps/web/views.js": webChanged };
}

let staged: Stage | undefined;
let dashboard: Dashboard | undefined;
const created: string[] = [];
let templateSaved = false;

const service = (feed: any, name: string) => (feed?.services ?? []).find((entry: any) => entry.name === name);
const shot = async (page: any, name: string) => page.screenshot({ path: shotPath(run, `sidecar-v4-real-${name}.png`) });

const room = await enterLive("test/sidecar/v4.ts: no LLM, no T3 thread; one large-default sandbox at a time, two in all, one template (functional, untimed)");
room.onStop = async () => {
  if (staged) for (const id of created) await destroySandbox(id, staged.facts.environmentId).catch(() => {});
};

async function main(): Promise<void> {
  staged = await stage(run, "sidecar-v4");
  if (!staged) return;
  const { copy, facts } = staged;
  const project = copy.project;
  const where = ["--target", "raildev"];
  const here = ["--railway-project", facts.projectId, "--railway-environment", facts.environmentId];
  const environmentVolume = facts.volumes.find(entry => entry.service === "db")!;

  // ---- A. a first up whose build fails -----------------------------------------------------------
  breakTheBuild(project);
  await room.quiet();
  const failedUp = await cli(project, ["sandbox", "up", ...where, ...here, "--volume", "db=fork", "--only", SLICE], "a-up-broken");
  const boxA = recordOf(project);
  if (boxA?.id) created.push(boxA.id);
  run.check("A: a first `sandbox up` with a broken api build fails, and says only the router is left", failedUp.status !== 0 && /Build failed: api/.test(failedUp.output) && /Only rlocal's router is up/.test(failedUp.output), `exit ${failedUp.status} after ${failedUp.seconds.toFixed(0)}s; sandbox ${boxA?.id?.slice(0, 8) ?? "none"}`);
  if (!boxA?.id) return;
  const failedFeed = await feedOf(boxA);
  const brokenApi = service(failedFeed, "api");
  // The public document keeps only build.state (75706c2, by decision): the step that failed and the builder's lines
  // are in the whole document, which the router serves at /_rlocal/full/state.json to a request carrying the stack's
  // token. The token is read from the sandbox's own state directory and used for that one request: it is never
  // printed and never written to a report. (At ab9a8b6 the router answered 401 to the right token after a failed
  // first up; fixed on third-round-feed.)
  const whole = await fullFeedOf(project, { id: boxA.id, project: facts.projectId, environment: facts.environmentId, domains: boxA.domains });
  const wholeApi = service(whole.feed, "api");
  run.note("A: the whole document (with the stack's token) for the failed build", { status: whole.status, token: whole.tokenRead ? "read in the sandbox (not shown)" : "NOT FOUND in the sandbox", state: wholeApi?.build?.state, stage: wholeApi?.build?.stage, tail: (wholeApi?.build?.lastLines ?? []).length });
  run.note("A: the failed build as the feed reports it", { phase: failedFeed?.phase, state: brokenApi?.state, detail: brokenApi?.detail, stage: brokenApi?.build?.stage, step: brokenApi?.build?.step, timing: brokenApi?.timing, tail: (brokenApi?.build?.lastLines ?? []).length });
  run.check("3: the failed build's stage names the step that failed (the build script, where `bun build` broke), not the last step the builder started", failedFeed?.phase === "failed" && brokenApi?.build?.state === "failed" && wholeApi?.build?.state === "failed" && /^(npm run build|bun run build|bun build\b.*)$/.test(wholeApi?.build?.stage ?? "") && !/^copy |mise/.test(wholeApi?.build?.stage ?? ""), `stage: ${wholeApi?.build?.stage} (the whole document, HTTP ${whole.status}); the public document: build.state ${brokenApi?.build?.state}`);
  run.check("3: the builder's own lines agree: the error is in that step", (wholeApi?.build?.lastLines ?? []).some((line: string) => /Could not resolve/.test(line)), run.oneLine((wholeApi?.build?.lastLines ?? []).find((line: string) => /Could not resolve/.test(line)) ?? `no such line (the whole document, HTTP ${whole.status})`, 160));
  const span = brokenApi?.timing?.build;
  run.check("5: the failed build carries when it began and ended", Boolean(span?.startedAt && span?.finishedAt) && Date.parse(span.finishedAt) > Date.parse(span.startedAt), JSON.stringify(span));

  // 4. the feed stays current although nothing of the project runs
  const firstAt = Date.parse(failedFeed?.updatedAt ?? "");
  await sleep(45_000);
  const later = await feedOf(boxA);
  const laterAge = (Date.now() - Date.parse(later?.updatedAt ?? "")) / 1000;
  run.check("4: 45 s after the failed up, with only the router running, the feed is still being written (updatedAt is seconds old) and still says failed", later?.phase === "failed" && laterAge < 15 && Date.parse(later.updatedAt) - firstAt > 30_000, `updatedAt ${laterAge.toFixed(1)}s old, moved ${((Date.parse(later?.updatedAt ?? "") - firstAt) / 1000).toFixed(0)}s; phase ${later?.phase}`);

  dashboard = await openDashboard(facts, { width: 1280, height: 860 });
  const { page } = dashboard;
  const errors: string[] = [];
  page.on("pageerror", (error: unknown) => errors.push(String(error).slice(0, 300)));
  await page.goto(dashboard.panelUrl(boxA.id, "arch"), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-card-issue]", { timeout: 120_000 }).catch(() => {});
  await page.waitForTimeout(20_000);
  const failedPanel = await page.evaluate(() => ({
    quiet: document.querySelector("[data-stack-quiet]")?.textContent?.replace(/\s+/g, " ").trim() ?? null,
    age: document.querySelector("[data-feed-age]")?.textContent?.trim() ?? "",
    overall: document.querySelector("[data-feed-overall]")?.textContent?.trim() ?? "",
    strip: (document.querySelector("[data-stack-issue='api']") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").slice(0, 200) ?? "",
    card: document.querySelector("[data-sandbox-card='api'] [data-card-status-label]")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
  }));
  run.check("4: the panel, 20 s after opening on the settled failure, says \"Updated now\" and never \"Last heard from the stack …\"", failedPanel.quiet === null && /^Updated now$/.test(failedPanel.age), JSON.stringify({ age: failedPanel.age, quiet: failedPanel.quiet, overall: failedPanel.overall }));
  run.check("3: the strip over the canvas says the build failed at the step that failed", /api Build failed ?at (npm run build|bun (run )?build)/.test(failedPanel.strip) && /Could not resolve/.test(failedPanel.strip), failedPanel.strip);
  await shot(page, "build-failed");

  // ---- B. the fix: the same sandbox comes up -----------------------------------------------------
  // The fix is made where the code is: in the sandbox's own repository, by putting the two files back as the commit
  // under the labelled seed commit has them. (The copy on this machine is put back too, only so that it is clean:
  // nothing is read from it again.) The daemon watches the workspace; the `sandbox up` that follows sends no code, it
  // reaches the sandbox and applies the workspace as it is now.
  const boxOf = (saved: { id: string; domains: Record<string, string> }) => ({ id: saved.id, project: facts.projectId, environment: facts.environmentId, domains: saved.domains });
  const fixed = await execIn(project, boxOf(boxA), `cd ${WORKSPACE} && seed=$(git log -1 --format=%H --grep='^rlocal: uncommitted at seed$') && git checkout "$seed^" -- ${BROKEN.join(" ")} && git status --porcelain --untracked-files=all`, { timeoutMs: 60_000 });
  run.check("B: the fix is made in the sandbox's workspace (its own repository), not on this machine: git status there names the two files put back", fixed.status === 0 && BROKEN.every(file => fixed.output.includes(file)), `exit ${fixed.status}: ${run.oneLine(fixed.output, 200)}`);
  git(project, "checkout", "--", ".");
  const up = await cli(project, ["sandbox", "up", ...where, ...here, "--volume", "db=fork", "--only", SLICE], "b-up-fixed");
  run.check("B: with the import fixed in its workspace the same sandbox comes up", up.status === 0 && recordOf(project)?.id === boxA.id, `exit ${up.status} in ${up.seconds.toFixed(0)}s`);
  if (up.status !== 0) return;
  const webDomain = domainOf(recordOf(project), "web");
  const DASHBOARD = "https://railway-develop.com";
  const headersOf = (asIs: boolean) =>
    new Promise<Record<string, string[]>>(resolve => {
      const child = spawn("curl", ["-sS", "-D", "-", "-o", "/dev/null", "--max-time", "20", ...(asIs ? ["-H", "X-Rlocal-Headers: app"] : []), `https://${webDomain}/`], { stdio: ["ignore", "pipe", "ignore"] });
      let text = "";
      child.stdout.on("data", chunk => (text += chunk));
      child.on("close", () => {
        const found: Record<string, string[]> = {};
        for (const line of text.split(/\r?\n/).slice(1)) {
          const at = line.indexOf(":");
          if (at > 0) (found[line.slice(0, at).toLowerCase()] ??= []).push(line.slice(at + 1).trim());
        }
        resolve(found);
      });
    });
  // Headers that differ between any two requests, whatever a router does.
  const VOLATILE = new Set(["date", "x-railway-request-id", "x-request-id", "x-railway-edge", "x-railway-cdn-edge", "server-timing", "age", "etag", "set-cookie"]);
  const sameBut = (a: Record<string, string[]>, b: Record<string, string[]>, except: string[]) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(name => !VOLATILE.has(name) && !except.includes(name) && JSON.stringify(a[name]) !== JSON.stringify(b[name]));

  // ---- B1. by default the sandbox lets its dashboard, and nothing else, frame its addresses: the Preview is the live app ----
  run.check("P: `sandbox up` says what it does to frame headers, whose policy it replaced, and how to turn it off", /preview\s+framing allowed for the Railway dashboard \(https:\/\/railway-develop\.com\) on this sandbox's addresses, and for nothing else; --preview-headers app serves each app's own headers/.test(up.output) && /Preview: web may be framed by the Railway dashboard on this sandbox's address; the app's own policy is frame-ancestors 'none'/.test(up.output), run.oneLine(up.output.split("\n").filter(line => /preview/i.test(line)).join(" | "), 400));
  let feed = await feedOf(boxA);
  for (let attempt = 0; attempt < 20 && service(feed, "web")?.http?.frameRewritten !== true; attempt += 1) {
    await sleep(3000);
    feed = await feedOf(boxA);
  }
  const live = service(feed, "web")?.http;
  run.note("P: web's front page as the feed reports it by default", live);
  run.check("P: the feed says web is frameable here because the router relaxed it, with what is served and the app's own policy side by side", live?.state === "answered" && live.status === 200 && live.frameable === true && live.frameRewritten === true && JSON.stringify(live.frameAncestors) === JSON.stringify([DASHBOARD]) && JSON.stringify(live.frameAncestorsOriginal) === JSON.stringify(["'none'"]) && live.frameBusting !== true, JSON.stringify(live));
  const servedHeaders = await headersOf(false);
  const ownHeaders = await headersOf(true);
  const ownCsp = ownHeaders["content-security-policy"]?.[0] ?? "";
  const servedCsp = servedHeaders["content-security-policy"]?.[0] ?? "";
  const differing = sameBut(servedHeaders, ownHeaders, ["content-security-policy"]);
  run.check("P: on the public address only frame-ancestors differs from what the app sends: the rest of the policy byte for byte, and every other header", /frame-ancestors 'none'/.test(ownCsp) && servedCsp === ownCsp.replace("frame-ancestors 'none'", `frame-ancestors ${DASHBOARD}`) && servedHeaders["content-security-policy"]?.length === ownHeaders["content-security-policy"]?.length && differing.length === 0, `${Object.keys(ownHeaders).length} headers; differing: ${differing.join(", ") || "none"}; served: ${run.oneLine(servedCsp, 220)}`);

  await page.goto(dashboard.panelUrl(boxA.id, "preview"), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-tab-pane='preview'] iframe, [data-preview-blocked]", { timeout: 120_000 }).catch(() => {});
  const inFrame = page.frameLocator("[data-tab-pane='preview'] iframe");
  await inFrame.locator("body").waitFor({ timeout: 60_000 }).catch(() => {});
  await inFrame.locator("a[href^='/u/']").first().waitFor({ timeout: 60_000 }).catch(() => {});
  const frameOf = () => page.frames().find((frame: any) => frame.url().includes(webDomain));
  const home = await (async () => {
    const frame = frameOf();
    return { blocked: await page.locator("[data-preview-blocked]").count(), frames: await page.locator("[data-tab-pane='preview'] iframe").count(), url: frame?.url() ?? "", title: (await frame?.title().catch(() => "")) ?? "", posts: (await frame?.locator("a[href^='/u/']").count().catch(() => 0)) ?? 0, text: ((await frame?.locator("body").innerText().catch(() => "")) ?? "").replace(/\s+/g, " ").slice(0, 160) };
  })();
  run.check("P: the Preview tab shows the real app, live, inside the panel: its own page rendered in the frame", home.blocked === 0 && home.frames === 1 && home.url.startsWith(`https://${webDomain}`) && /Launchpad/i.test(`${home.title} ${home.text}`) && home.posts > 3, JSON.stringify(home));
  const note = await page.evaluate(() => { const el = document.querySelector("[data-preview-relaxed]"); const open = el?.querySelector("[data-preview-relaxed-open]"); const strip = el?.parentElement; return { text: el?.textContent?.replace(/\s+/g, " ").trim() ?? "", title: el?.getAttribute("title") ?? "", href: open?.getAttribute("href") ?? "", stripHeight: Math.round(strip?.getBoundingClientRect().height ?? 0), overflow: document.documentElement.scrollWidth > innerWidth }; });
  run.check("P: a small note in the Preview strip says the app's policy was relaxed for this panel, quotes the app's own header on hover, and links the app in a tab of its own", /^This app forbids framing in production; allowed here for this panel\./.test(note.text) && /Open preview$/.test(note.text) && /frame-ancestors 'none'/.test(note.title) && /--preview-headers app/.test(note.title) && note.href === `https://${webDomain}` && note.stripHeight <= 44 && !note.overflow, JSON.stringify({ text: note.text, href: note.href, stripHeight: note.stripHeight }));
  // a real profile from production's data, as the storyboards show it
  await frameOf()?.goto(`https://${webDomain}/u/little_willow`, { waitUntil: "domcontentloaded" }).catch(() => {});
  await inFrame.locator("a[href^='/p/'], article").first().waitFor({ timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const profile = await (async () => {
    const frame = frameOf();
    return { url: frame?.url() ?? "", text: ((await frame?.locator("body").innerText().catch(() => "")) ?? "").replace(/\s+/g, " ").slice(0, 400), articles: (await frame?.locator("article").count().catch(() => 0)) ?? 0 };
  })();
  run.check("P: a real profile page from the fork of production's data is on screen inside the panel", /\/u\/little_willow$/.test(profile.url) && /little_willow/i.test(profile.text), JSON.stringify(profile));
  await page.screenshot({ path: shotPath(run, "sidecar-v5-preview-live.png") });
  await page.screenshot({ path: shotPath(run, "sidecar-v5-preview-note.png"), clip: { x: 0, y: 0, width: 1280, height: 330 } });
  // Any other origin is still refused: the same address in a frame on a page that is not the dashboard.
  const elsewhere = await dashboard.context.newPage();
  const refusals: string[] = [];
  elsewhere.on("console", (message: any) => { if (/frame-ancestors|Refused to (frame|display)/i.test(message.text())) refusals.push(message.text().slice(0, 240)); });
  await elsewhere.goto(`https://${domainOf(recordOf(project), "canvas")}/`, { waitUntil: "domcontentloaded" });
  await elsewhere.evaluate((src: string) => { const frame = document.createElement("iframe"); frame.id = "probe"; frame.src = src; document.body.appendChild(frame); }, `https://${webDomain}/`);
  await elsewhere.waitForTimeout(6000);
  const probeUrl = elsewhere.frames().find((frame: any) => frame !== elsewhere.mainFrame())?.url() ?? "";
  run.check("P: framed by a page on another origin (the sandbox's own canvas site), the same address is still refused by the browser", refusals.length > 0 && !probeUrl.startsWith(`https://${webDomain}`), `${run.oneLine(refusals[0] ?? "no refusal logged", 200)}; frame is at ${probeUrl || "nothing"}`);
  await elsewhere.close();
  // Cookies: Launchpad's session cookie is SameSite=Lax, which a browser neither stores nor sends inside another site's frame.
  const signIn = async (target: any) => {
    let last = { signedIn: false, said: "" };
    // The sandbox's api takes the password of the checkout's local.env; production's own is the other.
    for (const password of ["launchpad", "launchpad-demo"]) {
      await target.goto(`https://${webDomain}/signin`, { waitUntil: "domcontentloaded" });
      await target.locator("#handle").fill("little_willow");
      await target.locator("#password").fill(password);
      await target.locator("form[action='/session'] button[type='submit']").click();
      await sleep(4000);
      const body = ((await target.locator("body").innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      last = { signedIn: /Sign out/.test(body), said: body.match(/Signed in as @\w+\.?|[^.]*(did not work|wrong|incorrect|not match)[^.]*\./i)?.[0]?.trim().slice(0, 120) ?? `at ${new URL(target.url()).pathname}` };
      if (last.signedIn || !/did not work|wrong|incorrect|not match/i.test(last.said)) break;
    }
    return last;
  };
  const framedSignIn = await signIn(frameOf()).catch(error => ({ signedIn: false, said: String(error).slice(0, 120) }));
  const tab = await dashboard.context.newPage();
  const tabSignIn = await signIn(tab).catch(error => ({ signedIn: false, said: String(error).slice(0, 120) }));
  await tab.close();
  run.note("P: signing in to Launchpad inside the framed preview, and in a tab of its own", { framed: framedSignIn, ownTab: tabSignIn });
  run.check("P: sign-in works in a tab of its own (the note's \"Open preview\"); inside the frame the session cookie (SameSite=Lax) is withheld, which is what the note warns of", tabSignIn.signedIn && !framedSignIn.signedIn && /Sign-in may need its own tab/.test(note.text) && /signing in may only work in a tab of its own/i.test(note.title), JSON.stringify({ framed: framedSignIn, ownTab: tabSignIn }));

  // ---- B2. --preview-headers app: the sandbox serves the app's headers exactly, and the tab falls back to the blocked state ----
  const asApp = await cli(project, ["sandbox", "up", ...where, ...here, "--volume", "db=fork", "--only", SLICE, "--preview-headers", "app"], "b2-up-preview-headers-app");
  run.check("P: `sandbox up --preview-headers app` re-applies and says each app's own headers are served", asApp.status === 0 && /preview\s+each app's own frame headers are served, as in production/.test(asApp.output) && /Preview: web serves its own policy, frame-ancestors 'none'/.test(asApp.output), `exit ${asApp.status} in ${asApp.seconds.toFixed(0)}s`);
  const offHeaders = await headersOf(false);
  run.check("P: with the flag off the public address serves exactly what the app sends, frame-ancestors 'none' included", JSON.stringify(offHeaders["content-security-policy"]) === JSON.stringify(ownHeaders["content-security-policy"]) && sameBut(offHeaders, ownHeaders, []).length === 0, run.oneLine(offHeaders["content-security-policy"]?.[0] ?? "", 200));
  feed = await feedOf(boxA);
  for (let attempt = 0; attempt < 20 && !(service(feed, "web")?.http?.state === "answered" && service(feed, "web")?.http?.frameable === false); attempt += 1) {
    await sleep(3000);
    feed = await feedOf(boxA);
  }
  const web = service(feed, "web");
  const api = service(feed, "api");
  run.note("B: what rlocal heard from each front page", { web: web?.http, api: api?.http });
  run.check("1: the feed says web answers and forbids framing, by its own Content-Security-Policy", web?.http?.state === "answered" && web.http.status === 200 && typeof web.http.ms === "number" && web.http.frameable === false && web.http.frameBlockedBy === "content-security-policy" && (web.http.frameAncestors ?? []).includes("'none'"), JSON.stringify(web?.http));
  run.check("1: the feed says the api answers too, and names no frame restriction it does not have", api?.http?.state === "answered" && typeof api.http.status === "number", JSON.stringify(api?.http));
  const headers = await new Promise<string>(resolve => {
    const child = spawn("curl", ["-sS", "-D", "-", "-o", "/dev/null", "--max-time", "20", `https://${webDomain}/`], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", chunk => (out += chunk));
    child.on("close", () => resolve(out));
  });
  const csp = headers.split("\n").find(line => /^content-security-policy:/i.test(line))?.trim() ?? "";
  run.check("1: with --preview-headers app the sandbox does not touch the app's security header: a browser still receives frame-ancestors 'none' from the public address", /frame-ancestors 'none'/.test(csp), run.oneLine(csp, 200));
  run.check("5: the feed times each service: web and api carry a finished build and deploy, db a deploy", [web, api].every(entry => entry?.timing?.build?.finishedAt && entry?.timing?.deploy?.finishedAt) && Boolean(service(feed, "db")?.timing?.deploy?.finishedAt), JSON.stringify({ web: web?.timing, api: api?.timing, db: service(feed, "db")?.timing }));

  await page.goto(dashboard.panelUrl(boxA.id, "preview"), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-preview-blocked], [data-tab-pane='preview'] iframe", { timeout: 120_000 }).catch(() => {});
  await page.waitForTimeout(3000);
  const blockedOf = () =>
    page.evaluate(() => {
      const el = document.querySelector("[data-preview-blocked]");
      const open = el?.querySelector("[data-preview-blocked-open]");
      return {
        shown: el != null,
        frames: document.querySelector("[data-tab-pane='preview']")?.querySelectorAll("iframe").length ?? -1,
        why: el?.querySelector("[data-preview-blocked-why]")?.textContent?.trim() ?? "",
        address: el?.querySelector("[data-preview-blocked-address]")?.textContent?.trim() ?? "",
        href: open?.getAttribute("href") ?? "",
        target: open?.getAttribute("target") ?? "",
        openText: open?.textContent?.trim() ?? "",
        status: el?.querySelector("[data-preview-pulse-status]")?.textContent?.trim() ?? "",
        detail: el?.querySelector("[data-preview-pulse-detail]")?.textContent?.trim() ?? "",
        checked: el?.querySelector("[data-preview-pulse-checked]")?.textContent?.trim() ?? "",
        header: el?.querySelector("[data-preview-blocked-header]")?.textContent?.trim() ?? "",
        entries: [...document.querySelectorAll("[data-preview-entry]")].map(entry => `${entry.getAttribute("data-preview-entry")}:${entry.getAttribute("data-preview-status")}`),
      };
    });
  const blocked = await blockedOf();
  run.check("1: the Preview tab of the real app draws no frame: it gives the address, the reason and \"Open preview\"", blocked.shown && blocked.frames === 0 && blocked.address === webDomain && /does not allow itself to be framed/.test(blocked.why) && blocked.openText === "Open preview" && blocked.href === `https://${webDomain}` && blocked.target === "_blank" && /frame-ancestors 'none'/.test(blocked.header), JSON.stringify(blocked));
  run.check("1: it says the app is alive: its status and how fast it answered", blocked.status === "200 OK" && /^\d+(\.\d+)? (ms|s)$/.test(blocked.detail) && /^checked /.test(blocked.checked), JSON.stringify({ status: blocked.status, detail: blocked.detail, checked: blocked.checked }));
  await shot(page, "preview-blocked");
  await page.screenshot({ path: shotPath(run, "sidecar-v5-preview-flag-off.png") });
  // rlocal asks every ten seconds: within forty, the answer on screen is a newer one
  const firstHeard = (service(await feedOf(boxA), "web")?.http?.at ?? "") as string;
  let newer = firstHeard;
  for (let attempt = 0; attempt < 14 && newer === firstHeard; attempt += 1) {
    await sleep(3000);
    newer = service(await feedOf(boxA), "web")?.http?.at ?? firstHeard;
  }
  await page.waitForTimeout(4000);
  const refreshed = await blockedOf();
  run.check("1: the status is refreshed: rlocal asked the front page again, and the tab (never reloaded) still shows a fresh answer and no frame", newer !== firstHeard && refreshed.shown && refreshed.frames === 0 && /^checked (just now|1\ds ago)$/.test(refreshed.checked), `asked ${firstHeard.slice(11, 19)} then ${newer.slice(11, 19)}; ${refreshed.status} ${refreshed.detail} ${refreshed.checked}`);
  const opened = httpsGet(`https://${webDomain}/`);
  run.check("1: the address the tab links to is the running app", opened.status === 200 && /<html/i.test(opened.body), `HTTP ${opened.status}, ${opened.body.length} bytes`);
  await dashboard.tab("Architecture");
  await page.waitForSelector("[data-card-took]", { timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const took = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-sandbox-card]")].map(card => [card.getAttribute("data-sandbox-card"), (card.querySelector("[data-card-took]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? null])));
  run.check("5: the cards of the real stack say how long each build and deploy took", /^Build \d.* Deploy \d/.test(took.web ?? "") && /^Build \d.* Deploy \d/.test(took.api ?? "") && /^Deploy \d/.test(took.db ?? ""), JSON.stringify(took));
  await shot(page, "timings");

  // ---- C. saved as a template, destroyed, and a new sandbox started from it ---------------------
  const saved = await cli(project, ["sandbox", "save", ...where, NAME], "c-save");
  templateSaved = saved.status === 0;
  run.check("C: the sandbox is saved as a template", saved.status === 0, `exit ${saved.status} in ${saved.seconds.toFixed(0)}s`);
  if (saved.status !== 0) return;
  const destroyed = await cli(project, ["sandbox", "destroy", ...where], "c-destroy");
  run.check("C: the sandbox it was saved from is destroyed (one sandbox at a time)", destroyed.status === 0 && !recordOf(project)?.id, `exit ${destroyed.status}`);
  await room.quiet();
  const fromTemplate = await cli(project, ["sandbox", "up", ...where, "--from-template", NAME], "c-from-template");
  const boxB = recordOf(project);
  if (boxB?.id && boxB.id !== boxA.id) created.push(boxB.id);
  run.check("C: a new sandbox starts from the template", fromTemplate.status === 0 && Boolean(boxB?.id) && boxB!.id !== boxA.id, `exit ${fromTemplate.status} in ${fromTemplate.seconds.toFixed(0)}s; sandbox ${boxB?.id?.slice(0, 8) ?? "none"}`);
  if (fromTemplate.status !== 0 || !boxB?.id) return;
  const feedB = await feedOf(boxB);
  run.note("C: the template as the feed carries it", feedB?.template);
  run.check("2: the feed names the template, when it was saved, the sandbox it was saved from, and the environment volume its db data began as", feedB?.template?.name === NAME && !Number.isNaN(Date.parse(feedB.template.savedAt ?? "")) && feedB.template.from === boxA.id && (feedB.template.volumes ?? []).some((volume: any) => volume.service === "db" && volume.sourceVolumeInstanceId === environmentVolume.volumeInstanceId), JSON.stringify(feedB?.template));

  await page.goto(dashboard.panelUrl(boxB.id, "arch"), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-feed-template]", { timeout: 120_000 }).catch(() => {});
  await page.waitForFunction(() => /Fork of/.test(document.querySelector("[data-sandbox-card='db'] [data-card-volume]")?.getAttribute("data-card-volume-label") ?? ""), null, { timeout: 60_000 }).catch(() => {});
  const provenance = await page.evaluate(() => ({
    line: document.querySelector("[data-feed-template]")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
    volume: document.querySelector("[data-sandbox-card='db'] [data-card-volume]")?.getAttribute("data-card-volume-label") ?? "",
    where: document.querySelector("[data-sandbox-card='db'] [data-card-volume-where]")?.textContent?.trim() ?? "",
    title: document.querySelector("[data-sandbox-card='db'] [data-card-volume]")?.getAttribute("title") ?? "",
    templateRow: document.querySelector("[data-sandbox-card='db'] [data-card-volume-template]")?.getAttribute("data-card-volume-template") ?? "",
  }));
  run.check("2: the header says \"Started from template <name> · saved <when>\"", new RegExp(`^Started from template ${NAME} · saved (just now|\\d+[smh] ago)$`).test(provenance.line), provenance.line);
  run.check("2: the db card says whose data it is: a fork of production's volume, through the template", provenance.volume === `Fork of ${environmentVolume.volumeName}` && provenance.where === "production" && provenance.templateRow === NAME && provenance.title.startsWith(`From template ${NAME}, originally a fork of production's ${environmentVolume.volumeName}`), JSON.stringify(provenance));
  await shot(page, "template-architecture");
  await dashboard.tab("Forks");
  await page.waitForSelector("[data-fork-template]", { timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const forks = await page.evaluate(() => ({
    template: (() => {
      const el = document.querySelector("[data-fork-tree] [data-fork-template]");
      const out: string[] = [];
      if (el) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = (walker.currentNode.textContent ?? "").replace(/\s+/g, " ").trim();
          if (text) out.push(text);
        }
      }
      return out.join(" ");
    })(),
    rows: [...document.querySelectorAll("[data-fork-tree] [data-fork-row]")].map(el => ({ id: el.getAttribute("data-fork-row"), depth: Number(el.getAttribute("data-fork-depth")), relation: el.querySelector("[data-fork-relation]")?.getAttribute("data-fork-relation") ?? "", current: el.querySelector("[data-fork-current]") != null })),
    data: [...document.querySelectorAll("[data-lineage-volume]")].map(el => (el as HTMLElement).innerText.replace(/\s+/g, " ").trim()),
    others: document.querySelector("[data-forks-others]") ? { count: Number(document.querySelector("[data-forks-others]")!.getAttribute("data-forks-others")), open: (document.querySelector("[data-forks-others]") as HTMLDetailsElement).open, listed: document.querySelectorAll("[data-fork-others-list] [data-fork-row]").length } : null,
    text: (document.querySelector("[data-forks]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ") ?? "",
  }));
  run.check("2: the Forks tab is rooted at the template, with this sandbox under it, and says nothing of a sandbox that is gone", forks.template.startsWith(`${NAME} Template saved`) && forks.rows.length === 1 && forks.rows[0]!.id === boxB.id && forks.rows[0]!.relation === "template" && forks.rows[0]!.depth === 1 && forks.rows[0]!.current && !/that is gone|A fork\b/.test(forks.text), JSON.stringify({ template: forks.template, rows: forks.rows }));
  run.check("2: its data is \"From template <name>, originally a fork of production's <volume>\"", forks.data.some(line => line.startsWith(`From template ${NAME} originally a fork of production's ${environmentVolume.volumeName}`)), forks.data.join(" | "));
  const othersLive = staged.liveBefore.size;
  run.check("6: sandboxes of the environment that are not this one's are folded under \"Other sandboxes in this environment\", closed, and none is in its tree", othersLive === 0 ? forks.others === null : forks.others !== null && forks.others.open === false && forks.others.listed === 0 && forks.others.count >= 1, `${othersLive} other sandbox(es) were live before this run; ${JSON.stringify(forks.others)}`);
  await shot(page, "template-forks");
  run.check("the panel raised no page error", errors.length === 0, errors.join(" | ") || "none");

  // ---- D. S6 on this sandbox: the review story with a real framed preview (test/harness/review.ts) ----
  if (!process.argv.includes("--no-review")) {
    await dashboard.close();
    dashboard = undefined;
    const box = { id: boxB.id, project: facts.projectId, environment: facts.environmentId, domains: boxB.domains };
    const migrated = await execIn(project, box, `c=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | head -1); docker exec "$c" bun run src/migrate.ts --pending unique-handles-fix-rename --json 2>&1 | tail -1`, { timeoutMs: 300_000 });
    run.check("D: the pending handle migration is applied on the fork's rows, so a renamed account exists to review", /"ok":\s*true/.test(migrated.output), run.oneLine(/\{.*\}/.exec(migrated.output)?.[0] ?? migrated.output.slice(-200), 200));
    // The author's edit is made in the sandbox's workspace: the two files are written there (their new contents sent on
    // the command's input), and the daemon makes them live by itself. No `sandbox up` is run and no file on this machine changes.
    const change = theChange(project);
    const files = Object.keys(change);
    const written: number[] = [];
    for (const [file, content] of Object.entries(change)) written.push((await execIn(project, box, `cat > ${WORKSPACE}/${file}`, { input: Buffer.from(content), timeoutMs: 60_000 })).status);
    const webB = domainOf(boxB, "web");
    const editedAt = Date.now();
    let live = httpsGet(`https://${webB}/u/little_willow_2`);
    while (!/Was @Little_Willow/.test(live.body) && Date.now() - editedAt < 180_000) {
      await sleep(3000);
      live = httpsGet(`https://${webB}/u/little_willow_2`);
    }
    const there = await execIn(project, box, `cd ${WORKSPACE} && git status --porcelain --untracked-files=all`, { timeoutMs: 60_000 });
    run.check("D: the author's edit (two files, one per service) is made in the sandbox's workspace and goes live by itself, with no command and no file sent from this machine", written.every(status => status === 0) && files.every(file => there.output.includes(file)) && /Was @Little_Willow/.test(live.body), `written: exit ${written.join(", ")}; live after ${Math.round((Date.now() - editedAt) / 1000)}s (HTTP ${live.status}); git status there: ${run.oneLine(there.output, 160)}`);
    // Live is not verified: the wiring check runs on the production image of the workspace as it is now.
    const checked = await cli(project, ["sandbox", "exec", ...where, "check"], "d-check");
    run.check("D: the wiring check passes on the edited workspace", checked.status === 0, `check exit ${checked.status} in ${checked.seconds.toFixed(0)}s`);
    run.check("D: the copy on this machine is as it was committed: nothing of the edit was written here", git(project, "status", "--porcelain").trim() === "", git(project, "status", "--porcelain").trim() || "clean");
    const reviewed = await review({ facts, project, sandbox: recordOf(project)!, files, profilePath: "/u/little_willow_2", expectText: "Was @Little_Willow", template: NAME, framingAllowed: true }).catch(error => {
      run.note("review harness crashed", String(error instanceof Error ? error.stack : error).slice(0, 600));
      return { passed: 0, total: 1, framed: false };
    });
    // This sandbox was started with framing allowed for the dashboard (the bring-up says so, checked above), so the
    // review must have gone through its framed branch: a blank frame here is a failure, and the sandbox is kept for
    // whoever reads it (ruling 2026-12-07, after a run whose review passed 9/9 on a blank frame).
    run.check("D: every check of the review story passes on this sandbox, and the review saw the real app inside the Preview frame, not a blank frame (test/reports/review.json)", reviewed.passed === reviewed.total && reviewed.total > 0 && reviewed.framed, `${reviewed.passed}/${reviewed.total}; the Preview frame: ${reviewed.framed ? "the app" : "BLANK"}`);
    if (!reviewed.framed && reviewed.total > 1) {
      run.keep = true;
      console.log(`KEPT  the Preview frame was blank with framing allowed: sandbox ${recordOf(project)?.id} is left running, with template ${NAME} and the working tree ${project}`);
    }
  }
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  await dashboard?.close();
  if (staged && !run.keep) {
    if (templateSaved) await deleteTemplate(staged.facts.environmentId, NAME).catch(() => {});
    const left = await listTemplates(staged.facts.environmentId).catch(() => undefined);
    run.check("cleanup: no template of this run is left in the environment", left !== undefined && !left.some(entry => entry.name === NAME), left ? `${left.length} template(s) there` : "could not list");
  }
  await cleanup(run, staged, undefined, created);
  if (staged && !run.keep) for (const id of created) await destroySandbox(id, staged.facts.environmentId).catch(() => {});
  room.release();
}
run.finish({ commit: repoCommit(REPO), loop: "sidecar v4: a failed first up, a front page that forbids framing, per-service times, a sandbox started from a template", template: NAME, slice: SLICE }, crashed);
