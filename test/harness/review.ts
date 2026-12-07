// Storyboard S6, "Review a teammate's change".
//
// A reviewer opens the dashboard's sidecar panel for the author's sandbox and,
// without checking the branch out, sees: the running preview (the real web app
// on a fork of production's data, with the change), what the sandbox's
// workspace changes against its base commit, the wiring checks, the stack with the
// services that were edited, and how the sandbox relates to others (the fork
// tree). Every tab is captured as docs/shots/review-*.png and asserted from the
// DOM. Nothing here edits the panel; defects it finds are listed in the report
// (`defects`) and in the tracker's section J.
//
// The change is in the sandbox: its workspace is its own repository (/work/<project>),
// and what the Changes tab should show is read from that repository, never from
// the checkout on this machine (which a sandbox reads once, at its seed).
//
// Called by test/harness/template.ts and test/sidecar/v4.ts on the sandbox those
// runs leave (started from a template, with an edit made in its workspace), or by
// hand on any live sandbox of a checkout:
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/harness/review.ts --project <checkout> [--path /u/<handle>] [--expect <text>]
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { mintToken } from "../../src/raildev.ts";
import { useTarget } from "../../src/sandbox.ts";
import type { Saved } from "../../src/sandbox.ts";
import { REPO, REPORTS, SHOTS, domainOf, fixture, inside, openDashboard, option, recordOf, sleep } from "../loops/lib.ts";
import type { Dashboard, Fixture } from "../loops/lib.ts";
import { repoCommit } from "./live.ts";

export interface ReviewInput {
  facts: Fixture;
  /** The author's checkout: only the place the sandbox's record is kept (how this harness reaches the sandbox). Its files are not read. */
  project: string;
  sandbox: Saved;
  /** Another live sandbox in the environment that should appear in the fork tree (a teammate's, from the same template). */
  other?: Saved;
  /** The files the change touches, as paths in the workspace. Left out: whatever the sandbox's own `git status` names. */
  files?: string[];
  /** A page of the web service that shows the change, and words that prove it. */
  profilePath?: string;
  expectText?: string;
  template?: string;
  /** The sandbox was started with framing allowed for the dashboard (the default): then a blank Preview frame is a failed check, not a filed defect. */
  framingAllowed?: boolean;
}

export async function review(input: ReviewInput): Promise<{ passed: number; total: number; framed: boolean }> {
  let framedSeen = false;
  const startedAt = new Date();
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const observations: Record<string, unknown> = {};
  const defects: string[] = [];
  const screenshots: string[] = [];
  const one = (text: unknown, max = 260) => String(text).replace(/\s+/g, " ").trim().slice(0, max);
  const check = (name: string, ok: boolean, detail = ""): boolean => {
    checks.push({ name, ok, detail: one(detail, 600) });
    console.log(`${ok ? "PASS" : "FAIL"}  ${`review: ${name}`.padEnd(86)}  ${one(detail)}`);
    return ok;
  };
  const note = (name: string, value: unknown) => {
    observations[name] = value;
    console.log(`INFO  ${`review: ${name}`.padEnd(86)}  ${one(typeof value === "string" ? value : JSON.stringify(value), 300)}`);
  };
  const { facts, sandbox } = input;
  const web = domainOf(sandbox, "web");
  let dashboard: Dashboard | undefined;
  let crashed: string | undefined;
  try {
    dashboard = await openDashboard(facts, { width: 1280, height: 860 });
    const { page } = dashboard;
    const shot = async (name: string) => {
      const file = join(SHOTS, name);
      await page.waitForTimeout(700);
      await page.screenshot({ path: file });
      screenshots.push(relative(REPO, file));
    };
    const consoleErrors: string[] = [];
    page.on("console", (message: any) => {
      if (message.type() === "error") consoleErrors.push(message.text().slice(0, 200));
    });

    // ---- 01 the reviewer opens the link: the running preview ------------------------------------
    await page.goto(dashboard.panelUrl(sandbox.id, "preview"), { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-sandbox-panel]", { timeout: 90_000 });
    // Before the feed arrives the strip lists raw ports; with it, the slice's public services by name.
    await page.waitForSelector("[data-preview-entry='web']", { timeout: 60_000 }).catch(() => {});
    const tabs = await page.evaluate(() => [...document.querySelectorAll("[data-outputs-head] button")].map(el => (el as HTMLElement).innerText.replace(/\s+/g, " ").trim()).filter(Boolean));
    check("the panel opens on the author's sandbox from one link, with its five tabs", ["Preview", "Architecture", "Changes", "Forks", "Terminal"].every(name => tabs.some((label: string) => label.startsWith(name))), `${new URL(page.url()).pathname.replace(sandbox.id, `${sandbox.id.slice(0, 8)}…`)}; tabs: ${tabs.join(" | ")}`);
    const entries = await page.evaluate(() => [...document.querySelectorAll("[data-preview-entry]")].map(el => ({ name: el.getAttribute("data-preview-entry"), status: el.getAttribute("data-preview-status"), selected: el.getAttribute("aria-selected") === "true" })));
    check("preview: the strip names the slice's public services with their state (web and api, online)", entries.some((entry: any) => entry.name === "web" && entry.status === "online") && entries.some((entry: any) => entry.name === "api" && entry.status === "online"), JSON.stringify(entries));
    if (!entries.find((entry: any) => entry.name === "web")?.selected) await page.locator("[data-preview-entry='web']").click().catch(() => {});
    // Two waits, kept apart (they were one sentence in the failure's words until 2026-12-07): up to 40 s for a frame at
    // web's address to be attached to the page, then up to 30 s for the app's posts to appear in that frame's
    // document. Until that day the document was read once, the moment the frame was attached, so a page caught
    // part-loaded counted as a blank frame. Every look at the document is recorded, so a frame that filled in a second
    // is told from one that stayed blank for most of the wait: a person looking at the Preview sees the second as a fault.
    const webFrame = () => page.frames().find((candidate: any) => candidate.url().includes(web));
    const selectedAt = Date.now();
    let frame = webFrame();
    while (!frame && Date.now() - selectedAt < 40_000) {
      await sleep(500);
      frame = webFrame();
    }
    const attachedAt = Date.now();
    const frameLooks: Array<{ ms: number; url: string; readyState: string; bodyLength: number; posts: number; times: number }> = [];
    let home: { title: string; text: string; posts: number } | undefined;
    let filledMs: number | undefined;
    while (frame && Date.now() - attachedAt < 30_000) {
      frame = webFrame() ?? frame;
      const seen = await frame.evaluate(() => ({ url: location.href, readyState: document.readyState, bodyLength: document.body?.innerHTML.length ?? 0, title: document.title, text: document.body?.innerText.replace(/\s+/g, " ").slice(0, 400) ?? "", posts: document.querySelectorAll("[data-post-id], article").length })).catch((error: unknown) => ({ url: frame.url(), readyState: `unread: ${String(error).slice(0, 60)}`, bodyLength: 0, title: "", text: "", posts: 0 }));
      const last = frameLooks.at(-1);
      if (last && last.url === seen.url && last.readyState === seen.readyState && last.bodyLength === seen.bodyLength && last.posts === seen.posts) last.times += 1;
      else frameLooks.push({ ms: Date.now() - attachedAt, url: seen.url.slice(0, 140), readyState: seen.readyState, bodyLength: seen.bodyLength, posts: seen.posts, times: 1 });
      home = { title: seen.title, text: seen.text, posts: seen.posts };
      if (seen.posts > 0) {
        filledMs = Date.now() - attachedAt;
        break;
      }
      await sleep(500);
    }
    const frameTiming = { attachedAfterSeconds: frame ? Math.round((attachedAt - selectedAt) / 100) / 10 : null, firstPostAfterSeconds: filledMs === undefined ? null : Math.round(filledMs / 100) / 10, looks: frameLooks };
    note("preview: the frame, from attached to its first post", frameTiming);
    if (filledMs !== undefined && filledMs > 5000) note("preview: SLOW FILL: the frame stayed without a post for more than 5 s after it was attached", `${frameTiming.firstPostAfterSeconds} s; a person looking at the Preview sees an empty frame that long`);
    const frameSaid = !frame ? `no frame at ${web} was attached within 40 s` : filledMs === undefined ? `a frame at ${web} was attached after ${frameTiming.attachedAfterSeconds} s, and no post appeared in it within 30 s (last look: readyState ${frameLooks.at(-1)?.readyState}, body ${frameLooks.at(-1)?.bodyLength} chars)` : `attached after ${frameTiming.attachedAfterSeconds} s, first post ${frameTiming.firstPostAfterSeconds} s later`;
    const framed = Boolean(frame && home && home.posts > 0);
    framedSeen = framed;
    await page.waitForTimeout(1500);
    const refused = consoleErrors.find(text => /Refused to frame|frame-ancestors|X-Frame-Options/i.test(text));
    await shot("review-preview.png");
    if (framed) {
      check("preview: the frame shows the real web app, served from the sandbox, with production's posts", true, `${frame!.url().replace(/^https:\/\//, "")}; "${home?.title}"; ${home?.posts} posts; ${frameSaid}`);
      if (input.profilePath && input.expectText) {
        await frame!.goto(`https://${web}${input.profilePath}`, { waitUntil: "domcontentloaded" }).catch(() => {});
        frame = webFrame() ?? frame;
        const seen = await frame!.waitForFunction((text: string) => document.body?.innerText.includes(text), input.expectText, { timeout: 30_000 }).then(() => true, () => false);
        check(`preview: the page the change is about shows it, inside the panel ("${input.expectText}")`, seen, input.profilePath);
        await shot("review-preview-change.png");
      }
    } else {
      // The app forbids being framed (its own Content-Security-Policy), so the panel's frame stays blank. Not asserted as
      // passing: listed as a defect. What a reviewer can do from the panel is open the service's address, and that is checked.
      note("preview: the panel's frame is blank", refused ?? frameSaid);
      // Which of the two it is, a policy that forbids the frame or a frame that never arrived, is read at this moment:
      // from the address itself, and in the sandbox (the router's rendered file, whether a production set a check
      // started is up beside the dev servers, and which generation the daemon says is live).
      const served = await fetch(`https://${web}/`, { signal: AbortSignal.timeout(15_000) }).then(got => `HTTP ${got.status}; content-security-policy: ${got.headers.get("content-security-policy") ?? "none"}; x-frame-options: ${got.headers.get("x-frame-options") ?? "none"}; ${[...got.headers.entries()].filter(([name]) => /^x-rlocal|^via$|^server$/i.test(name)).map(([name, value]) => `${name}: ${value}`).join("; ") || "no x-rlocal header"}`, error => `not read: ${String(error).slice(0, 80)}`);
      const within = await inside(input.project, sandbox, facts).sh(`cd /work/${basename(input.project)} 2>/dev/null || cd /work/launchpad*; echo "== router file(s): frame lines"; for f in $(find .railway/local -maxdepth 5 -name Caddyfile 2>/dev/null); do echo "$f"; grep -n -i -E 'frame-ancestors|x-frame-options' "$f" | cut -c1-240; done; echo "== production set (-v) containers"; docker ps --format '{{.Names}} {{.Status}}' | grep -- '-v-' || echo none; echo "== all containers"; docker ps --format '{{.Names}} {{.Status}}'; echo "== web's public address, asked from the sandbox"; curl -s -m 10 -o /dev/null -D - https://${web}/ | grep -i -E '^HTTP|content-security-policy|x-frame-options|x-rlocal' | cut -c1-300; echo "== status"; NO_COLOR=1 /opt/rlocal/bin/rlocal status 2>&1 | head -30 | cut -c1-200`).catch(error => ({ status: 1, output: String(error) }));
      const capture = { served, frames: page.frames().map((candidate: any) => candidate.url().slice(0, 100)), sandbox: sandbox.id, inTheSandbox: within.output.slice(0, 6000) };
      observations["preview: the capture when the panel drew no frame"] = capture;
      console.log(`INFO  review: preview: the capture when the panel drew no frame\n${JSON.stringify({ served: capture.served, frames: capture.frames }, null, 2)}\n${capture.inTheSandbox}`);
      if (input.framingAllowed) {
        console.log(`BLANK-FRAME sandbox ${sandbox.id}`);
        check("preview: framing is allowed for the dashboard on this sandbox, and the panel's frame shows the real web app", false, `${frameSaid}; ${refused ?? "the browser reported no refusal to frame"}; ${served}`);
      } else
        defects.push(`Preview: the web service answers with Content-Security-Policy "frame-ancestors 'none'" (the app's own header), the browser refuses to frame it, and the Preview tab shows an empty white frame with no word about why (docs/shots/review-preview.png). It should say the app does not allow framing and offer the open-in-new-tab link as the way in.`);
      const address = await page.evaluate(() => (document.querySelector('[data-tab-pane="preview"] input') as HTMLInputElement | null)?.value ?? (document.querySelector('[data-tab-pane="preview"]') as HTMLElement | null)?.innerText.match(/[a-z0-9-]+\.up\.[a-z0-9.-]+/)?.[0] ?? "");
      const tab = await dashboard.context.newPage();
      await tab.setViewportSize({ width: 1280, height: 860 });
      const target = `https://${web}${input.profilePath ?? "/"}`;
      await tab.goto(target, { waitUntil: "domcontentloaded" }).catch(() => {});
      const seen = input.expectText ? await tab.waitForFunction((text: string) => document.body?.innerText.includes(text), input.expectText, { timeout: 30_000 }).then(() => true, () => false) : true;
      const facts2 = await tab.evaluate(() => ({ handle: document.querySelector(".profile-handle")?.textContent?.replace(/\s+/g, " ").trim() ?? "", facts: document.querySelector(".profile-facts")?.textContent?.replace(/\s+/g, " ").trim() ?? "", posts: document.querySelectorAll("[data-post-id], article").length })).catch(() => ({ handle: "", facts: "", posts: 0 }));
      check(`preview: the address the Preview tab names for web, opened in a tab, is the running app on production's data with the change${input.expectText ? ` ("${input.expectText}")` : ""}`, seen && address.includes(web) && facts2.posts > 0, `panel names ${address || "(nothing)"}; ${target.replace(/^https:\/\//, "")}: ${facts2.handle} · ${facts2.facts}; ${facts2.posts} posts`);
      await tab.waitForTimeout(600);
      await tab.screenshot({ path: join(SHOTS, "review-preview-change.png") });
      screenshots.push(relative(REPO, join(SHOTS, "review-preview-change.png")));
      await tab.close();
    }

    // ---- 02 what changed against the base ---------------------------------------------------------
    await dashboard.tab("Changes");
    await page.waitForSelector("[data-changes-summary]", { timeout: 45_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    // What the tab should show: the base is the one the stack's own changes document names (changes.base.commit;
    // ref "seed" is the user's commit the workspace was seeded from), and the files are what the sandbox's repository
    // says against that commit: `git diff <base> --name-only` plus its untracked files. Not `git status` against HEAD:
    // after a seed that carried uncommitted work, HEAD is rlocal's own "uncommitted at seed" commit, so HEAD is not
    // the base and the seeded work is not in `git status`.
    const stated = await fetch(`https://${domainOf(sandbox, "canvas")}/_rlocal/changes.json`, { signal: AbortSignal.timeout(15_000) }).then(async got => (got.status === 200 ? ((await got.json()) as any) : undefined), () => undefined);
    const base = String(stated?.base?.commit ?? "");
    const there = /^[0-9a-f]{40}$/.test(base) ? await inside(input.project, sandbox, facts).sh(`cd /work/${basename(input.project)} 2>/dev/null || cd /work/launchpad* && { git diff ${base} --name-only; git ls-files --others --exclude-standard; }`) : { status: 1, output: "the stack's changes document names no base commit" };
    const tree = there.status === 0 ? [...new Set(there.output.split("\n").map(line => line.trim().replace(/^"|"$/g, "")).filter(Boolean))].sort() : [];
    const files = input.files ?? tree;
    const changes = await page.evaluate(() => ({
      summary: (document.querySelector("[data-changes-summary]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "",
      base: document.querySelector("[data-changes-base]")?.textContent ?? "",
      services: [...document.querySelectorAll("[data-changes-service]")].map(el => `${el.getAttribute("data-changes-service")}: ${(el as HTMLElement).innerText.replace(/\s+/g, " ").trim()}`),
      pane: (document.querySelector('[data-tab-pane="changes"]') as HTMLElement | null)?.innerText.replace(/\s+/g, " ") ?? "",
      withheld: document.querySelector("[data-changes-withheld]")?.textContent ?? "",
    }));
    check("changes: the tab lists, by service, the files the sandbox's repository changes against the base its stack names (the commit the workspace was seeded from), untracked files included; not a checkout on this machine", /^[0-9a-f]{40}$/.test(base) && files.length > 0 && files.every(file => changes.pane.includes(file.split("/").at(-1)!)) && files.every(file => tree.includes(file)) && changes.base !== "" && base.startsWith(changes.base.trim().replace(/…$/, "")) && changes.services.length >= 2, `"${one(changes.summary, 160)}"; base ${changes.base} (the stack's changes document: ${base.slice(0, 7) || "unread"}, ref ${stated?.base?.ref ?? "?"}); ${changes.services.join(" ‖ ")}; git diff against it and untracked, in the sandbox: ${tree.join(", ") || one(there.output, 120)}`);
    // Open the web change: the diff itself, the line a reviewer would read.
    const fileRow = page.locator('[data-tab-pane="changes"]').getByText("views.js", { exact: false }).first();
    await fileRow.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const diff = await page.evaluate(() => (document.querySelector('[data-tab-pane="changes"]') as HTMLElement | null)?.innerText ?? "");
    const diffDeep = diff.includes("renamed_from") ? diff : await page.evaluate(() => {
      // The diff viewer draws inside shadow roots: read through them.
      const read = (root: Document | ShadowRoot | Element): string => [...root.querySelectorAll("*")].map(el => ((el as HTMLElement).shadowRoot ? ((el as HTMLElement).shadowRoot as any).textContent + read((el as HTMLElement).shadowRoot!) : "")).join("");
      return read(document.querySelector('[data-tab-pane="changes"]') ?? document.body);
    });
    check("changes: the diff is there to read: the added line is on screen, with no checkout", /renamed_from|data-renamed-from|Was @/.test(diffDeep), one(diffDeep.match(/[^\n]{0,60}(renamed_from|Was @)[^\n]{0,80}/)?.[0] ?? `no added line found in ${diffDeep.length} characters`, 200));
    await shot("review-changes.png");

    // ---- 03 the stack, the checks, the edited services --------------------------------------------
    await dashboard.tab("Architecture");
    await page.waitForSelector("[data-sandbox-card]", { timeout: 60_000 }).catch(() => {});
    await page.waitForFunction(() => document.querySelector("[data-card-edited]") != null, null, { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const arch = await dashboard.snap();
    const cards = arch?.cards ?? {};
    const cardLine = Object.entries(cards).map(([name, card]) => `${name}=${card.status}${card.edited ? ` (edited ${card.edited})` : ""}${card.volume ? ` [${card.volume}${card.volumeWhere ? ` · ${card.volumeWhere}` : ""}]` : ""}`).join("  ");
    check("architecture: the stack is drawn live: web, api, db and cache online, everything outside the slice off", ["web", "api", "db", "cache"].every(name => /online|healthy|running/i.test(cards[name]?.status ?? "")) && arch?.overall === "ready", `overall ${arch?.overall}; ${cardLine}`);
    check("architecture: the services the change touches carry an Edited badge (web and api)", Boolean(cards.web?.edited && cards.api?.edited), `web edited ${cards.web?.edited ?? "none"}, api edited ${cards.api?.edited ?? "none"}`);
    const checksLabel = await page.evaluate(() => ({ label: document.querySelector("[data-feed-checks]")?.textContent?.replace(/\s+/g, " ").trim() ?? "", edgesOk: document.querySelectorAll('[data-edge-check="ok"]').length, edgesFailed: document.querySelectorAll('[data-edge-check="failed"]').length, edges: document.querySelectorAll("[data-sandbox-edge]").length }));
    check("checks: the header gives the wiring verdict and the references are marked as checked", /\d+/.test(checksLabel.label) && !/fail/i.test(checksLabel.label) && checksLabel.edgesFailed === 0, `"${checksLabel.label}"; ${checksLabel.edgesOk} of ${checksLabel.edges} edges marked ok, ${checksLabel.edgesFailed} failed`);
    note("architecture: the db card's data line", `${cards.db?.volume ?? "none"}${cards.db?.volumeWhere ? ` · ${cards.db.volumeWhere}` : ""}`);
    if (input.template && !/fork of/i.test(`${cards.db?.volume ?? ""}`)) defects.push(`Architecture: db's volume row reads "${cards.db?.volume ?? "(nothing)"}" for a sandbox started from a template. Its SandboxVolume.sourceVolumeInstanceId names the template's (checkpoint's) fork, which is not a volume instance of the environment, so the row cannot say "Fork of db-volume · production".`);
    await shot("review-architecture.png");

    // ---- 04 the fork tree ---------------------------------------------------------------------------
    await dashboard.tab("Forks");
    await page.waitForSelector("[data-fork-row], [data-forks]", { timeout: 60_000 }).catch(() => {});
    await page.waitForFunction((id: string) => /services|edited|check/i.test(document.querySelector(`[data-fork-row="${id}"]`)?.textContent ?? ""), sandbox.id, { timeout: 45_000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const forks = await page.evaluate(() => ({
      rows: [...document.querySelectorAll("[data-fork-row]")].map(el => ({
        id: el.getAttribute("data-fork-row") ?? "",
        depth: Number(el.getAttribute("data-fork-depth")),
        relation: el.querySelector("[data-fork-relation]")?.getAttribute("data-fork-relation") ?? el.getAttribute("data-fork-relation") ?? "",
        current: el.querySelector("[data-fork-current]") != null,
        state: el.querySelector("[data-fork-state]")?.textContent?.trim() ?? "",
        slice: el.querySelector("[data-fork-slice]")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        checks: el.querySelector("[data-fork-checks]")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        edited: el.querySelector("[data-fork-edited]")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        inTree: el.closest("[data-fork-tree]") != null,
      })),
      lineage: [...document.querySelectorAll("[data-lineage-volume]")].map(el => (el as HTMLElement).innerText.replace(/\s+/g, " ").trim()),
      text: (document.querySelector('[data-tab-pane="forks"]') as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim().slice(0, 700) ?? "",
    }));
    const row = forks.rows.find((entry: any) => entry.id === sandbox.id);
    note("forks: rows", forks.rows.map((entry: any) => `${entry.id.slice(0, 8)} depth ${entry.depth} ${entry.relation}${entry.current ? " (current)" : ""}: ${entry.state} · ${entry.slice} · ${entry.checks} · ${entry.edited}${entry.inTree ? "" : " [listed apart]"}`));
    note("forks: lineage of the data", forks.lineage);
    check("forks: the author's sandbox is in the list, marked as the one on screen, with its state, its check verdict and its edits", Boolean(row?.current) && /ready|online|running/i.test(row?.state ?? "") && /\d/.test(row?.checks ?? "") && /2/.test(row?.edited ?? ""), row ? `${row.state} · ${row.slice} · ${row.checks} · ${row.edited}` : `no row for ${sandbox.id.slice(0, 8)}; ${forks.text.slice(0, 200)}`);
    if (input.other) {
      const sibling = forks.rows.find((entry: any) => entry.id === input.other!.id);
      check("forks: the teammate's sandbox from the same template is listed beside it, with no edits", Boolean(sibling) && !/\d/.test(sibling?.edited ?? ""), sibling ? `${sibling.state} · ${sibling.slice} · ${sibling.checks} · edited "${sibling.edited}"${sibling.inTree ? "" : " [listed apart]"}` : "not listed");
      if (sibling && row && (!sibling.inTree || !row.inTree || sibling.relation !== row.relation)) defects.push(`Forks: two sandboxes started from the same template are not drawn as related (author ${row.inTree ? `in the tree, ${row.relation || "no relation"}` : "listed apart"}, teammate ${sibling.inTree ? `in the tree, ${sibling.relation || "no relation"}` : "listed apart"}). Both volumes' sourceVolumeInstanceId is the same template fork; the tree only knows sandboxes as parents.`);
    }
    if (input.template && !forks.lineage.some((line: string) => /db-volume/.test(line))) defects.push(`Forks: the data's lineage does not reach db-volume for a sandbox started from a template (it reads: ${forks.lineage.join(" | ") || "nothing"}). The template (checkpoint) in between is not something the API exposes on SandboxVolume.`);
    if (input.template && !new RegExp(input.template).test(forks.text)) defects.push(`Forks: nothing in the panel says the sandbox was started from template "${input.template}". Sandbox has no field for it (rlocal records it in its own state and could put it in the feed).`);
    await shot("review-forks.png");

    // ---- 05 from the tree, one click to the teammate's sandbox, and back ----------------------------
    if (input.other && forks.rows.some((entry: any) => entry.id === input.other!.id)) {
      await page.locator(`[data-fork-row="${input.other.id}"]`).first().click().catch(() => {});
      await page.waitForFunction((id: string) => location.pathname.includes(id), input.other.id, { timeout: 20_000 }).catch(() => {});
      const moved = page.url().includes(input.other.id);
      await dashboard.tab("Changes").catch(() => {});
      await page.waitForSelector("[data-changes-summary], [data-changes-empty]", { timeout: 30_000 }).catch(() => {});
      const empty = await page.evaluate(() => ({ empty: document.querySelector("[data-changes-empty]") != null, summary: (document.querySelector("[data-changes-summary]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "", text: (document.querySelector('[data-tab-pane="changes"]') as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim().slice(0, 160) ?? "" }));
      check("forks: one click moves the panel to the teammate's sandbox, whose Changes tab shows no edits", moved && (empty.empty || /no (files|changes)|nothing/i.test(`${empty.summary} ${empty.text}`)), `${moved ? "moved" : "did not move"}; "${empty.summary || empty.text}"`);
      await shot("review-other-changes.png");
    }
    if (consoleErrors.length) note("console errors on the panel pages", [...new Set(consoleErrors)].slice(0, 6));
    for (const defect of defects) console.log(`DEFECT  ${one(defect, 400)}`);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    check("the review reached the end", false, one(crashed, 400));
  } finally {
    await dashboard?.close();
  }
  const failed = checks.filter(entry => !entry.ok).length;
  mkdirSync(REPORTS, { recursive: true });
  writeFileSync(
    join(REPORTS, "review.json"),
    `${JSON.stringify({ suite: "review", commit: repoCommit(REPO), startedAt: startedAt.toISOString(), durationMs: Date.now() - startedAt.getTime(), result: failed === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed, total: checks.length, ...(crashed ? { crashed: one(crashed, 600) } : {}), target: "the dashboard's sidecar panel on raildev, for a sandbox in the real app's production fixture environment", loop: "S6 Review a teammate's change", sandbox: sandbox.id, ...(input.template ? { startedFromTemplate: input.template } : {}), checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: entry.detail })), observations, defects, screenshots }, null, 2)}\n`,
  );
  console.log(`      review: ${checks.length - failed}/${checks.length} checks passed (report: test/reports/review.json)`);
  return { passed: checks.length - failed, total: checks.length, framed: framedSeen };
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  const project = option("--project", "");
  const saved = project ? recordOf(project) : undefined;
  if (!saved?.id) {
    console.error("usage: review.ts --project <checkout with a live raildev sandbox> [--other <checkout>] [--path /u/<handle>] [--expect <text>] [--template <name>]");
    process.exit(2);
  }
  process.env.RLOCAL_RAILDEV_TOKEN = await mintToken();
  await useTarget("raildev");
  const other = option("--other", "");
  const result = await review({ facts: fixture(), project, sandbox: saved, ...(other && recordOf(other)?.id ? { other: recordOf(other)! } : {}), ...(option("--path", "") ? { profilePath: option("--path", ""), expectText: option("--expect", "") } : {}), ...(saved.template ? { template: saved.template } : {}), ...(process.argv.includes("--framing-allowed") ? { framingAllowed: true } : {}) });
  process.exit(result.passed === result.total ? 0 : 1);
}
