// The sidecar proof: asserts through the DOM that the panel shows the live rlocal feed of the
// sandbox, and takes the screenshots. Run with P, E, SBX, CANVAS (the feed's domain) and
// RAILDEV_TOKEN in the environment. Prints one line per check and a JSON summary.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { open, panelUrl } from "./lib.mjs";

const S = new URL(".", import.meta.url).pathname;
const SHOTS = "/Users/jaredlunde/Code/railway-local/docs/shots";
const ids = { project: process.env.P, environment: process.env.E, sandbox: process.env.SBX };
const only = new Set((process.env.STEPS ?? "arch,preview,terminal,fail,light,narrow").split(","));
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${String(detail).slice(0, 300)}` : ""}`);
  return Boolean(ok);
};
const sbx = (...args) => execFileSync(`${S}sbx.sh`, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 240000 });

const STATUS = { off: "off", building: "building", waiting: "queued", starting: "deploying", healthy: "online", running: "online", unhealthy: "unhealthy", crashed: "crashed", completed: "completed", scheduled: "scheduled", stopped: "offline" };

const cardsOf = page => page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-sandbox-card]")].map(el => [el.getAttribute("data-sandbox-card"), { status: el.getAttribute("data-card-status"), off: el.hasAttribute("data-card-off"), kind: el.getAttribute("data-card-kind"), text: el.innerText.replace(/\s+/g, " ").trim(), opacity: getComputedStyle(el).opacity }])));
const feedOf = async page => (await page.request.get(`https://${process.env.CANVAS}/_rlocal/state.json`, { headers: { origin: "https://railway-develop.com" } }));
const header = page => page.locator("[data-sandbox-panel-header]").innerText().then(text => text.replace(/\s+/g, " ").trim());

const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
const errors = [];
const graphql = [];
page.on("pageerror", error => errors.push(String(error).slice(0, 300)));
page.on("console", message => { if (message.type() === "error" && /Maximum update depth|Cannot update a component|Warning:/.test(message.text())) errors.push(message.text().slice(0, 300)); });
page.on("request", request => { if (request.method() === "POST" && /graphql/.test(request.url())) { const body = request.postData() ?? ""; graphql.push(body.slice(0, 4000)); } });

await page.goto(panelUrl({ ...ids, tab: "arch" }), { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-sandbox-card]", { timeout: 90000 });
await page.waitForTimeout(2500);
await page.evaluate(() => { window.__sidecarNoReload = "set-before-the-change"; });

// ---- the feed itself ---------------------------------------------------------
const response = await feedOf(page);
const feed = await response.json();
check("the feed is served with CORS for the dashboard and is never cached", response.headers()["access-control-allow-origin"] === "*" && /no-store/.test(response.headers()["cache-control"] ?? ""), `ACAO=${response.headers()["access-control-allow-origin"]} cache-control=${response.headers()["cache-control"]}`);
const raw = JSON.stringify(feed);
check("the feed holds no variable values and masks the database URL", !/"env"|"value"|"secrets"|accessKey|secretKey/.test(raw) && feed.services.filter(service => service.address && /:\/\//.test(service.address)).every(service => /•••/.test(service.address)), feed.services.map(service => service.address).filter(Boolean).join(" | "));
check("the feed says what runs: project, instance, slice", feed.project === "launchpad" && feed.instance === "sidecar" && feed.slice.running === Number(process.env.RUNNING ?? 4) && feed.slice.total === 7, `${feed.project}/${feed.instance} ${feed.slice.running} of ${feed.slice.total}; phase ${feed.phase}, overall ${feed.overall}`);

// ---- cards match the feed --------------------------------------------------------
const matches = async () => {
  const [cards, now] = [await cardsOf(page), await (await feedOf(page)).json()];
  const wanted = Object.fromEntries([...now.services.map(service => [service.name, STATUS[service.state]]), ...now.buckets.map(bucket => [bucket.name, { healthy: "online", starting: "deploying", stopped: "offline" }[bucket.state]])]);
  const got = Object.fromEntries(Object.entries(cards).map(([name, card]) => [name, card.status]));
  return { ok: JSON.stringify(Object.entries(wanted).sort()) === JSON.stringify(Object.entries(got).sort()), wanted, got, cards };
};
let match = await matches();
if (!match.ok) { await page.waitForTimeout(4000); match = await matches(); }
check("every service and bucket in the feed is a card with the feed's state", match.ok, JSON.stringify(match.got));
const off = Object.entries(match.cards).filter(([, card]) => card.off);
check("services the slice leaves out are ghosted and say so", off.length === feed.slice.off.length && off.every(([, card]) => Number(card.opacity) < 1 && /Not in this slice/.test(card.text)), off.map(([name, card]) => `${name}(opacity ${card.opacity})`).join(", "));
check("a running service reads in the product's words", /Online/.test(match.cards.api?.text ?? "") && /2\/2 replicas active/.test(match.cards.api?.text ?? ""), match.cards.api?.text);
check("a database card shows its volume and what kind it is", /Volume/.test(match.cards.db?.text ?? "") && await page.locator('[data-sandbox-card="db"] [data-card-volume="volume"]').count() === 1, match.cards.db?.text);
const edgeCount = await page.locator("[data-sandbox-edge]").count();
const bucketEdge = await page.locator('[data-sandbox-edge="sbx-api-sbx-uploads"]').count();
check("reference edges are drawn, the bucket's included", edgeCount >= 3 && bucketEdge === 1, `${edgeCount} edges; api→uploads ${bucketEdge}`);
const head = await header(page);
check("the header names the stack, its slice and its state", /launchpad/.test(head) && /sidecar/.test(head) && head.includes(`${feed.slice.running} of ${feed.slice.total} services`) && /Ready|Degraded|Starting|Building/.test(head) && /Updated/.test(head), head);

if (only.has("arch")) {
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${SHOTS}/sidecar-live-architecture.png` });
}

// ---- preview ------------------------------------------------------------------
if (only.has("preview")) {
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.waitForSelector("[data-preview-entry]", { timeout: 30000 });
  const entries = await page.evaluate(() => [...document.querySelectorAll("[data-preview-entry]")].map(el => `${el.getAttribute("data-preview-entry")}:${el.getAttribute("data-preview-status")}`));
  const publicNow = (await (await feedOf(page)).json()).services.filter(service => service.state !== "off" && service.publicUrl).map(service => `${service.name}:${STATUS[service.state]}`);
  check("the Preview tab lists the slice's public services by name, with their state", entries.length >= 1 && JSON.stringify(entries) === JSON.stringify(publicNow), entries.join(", "));
  const first = entries[0].split(":")[0];
  let frameText = "";
  let src = "";
  try {
    await page.waitForSelector('[data-tab-pane="preview"] iframe', { timeout: 60000 });
    src = await page.locator('[data-tab-pane="preview"] iframe').getAttribute("src");
    const frame = page.frameLocator('[data-tab-pane="preview"] iframe');
    await frame.locator("body").waitFor({ timeout: 30000 });
    await page.waitForTimeout(2500);
    frameText = (await frame.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200);
  } catch (error) { frameText = `ERR ${String(error).slice(0, 150)}`; }
  check(`the preview iframe loads the ${first} service's page`, new RegExp(`^https://${first}-[0-9a-f]+\\.up\\.railway-develop\\.app`).test(src ?? "") && frameText.length > 0 && !/^ERR/.test(frameText), `${(src ?? "").replace(/\?.*/, "")} → "${frameText}"`);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${SHOTS}/sidecar-live-preview.png` });
  if (entries.length > 1) {
    const second = entries[1].split(":")[0];
    await page.locator(`[data-preview-entry="${second}"]`).click();
    let text2 = ""; let src2 = "";
    try {
      await page.waitForFunction(name => (document.querySelector('[data-tab-pane="preview"] iframe')?.getAttribute("src") ?? "").startsWith(`https://${name}-`), second, { timeout: 30000 });
      src2 = await page.locator('[data-tab-pane="preview"] iframe').getAttribute("src");
      const frame2 = page.frameLocator('[data-tab-pane="preview"] iframe');
      await frame2.locator("body").waitFor({ timeout: 30000 });
      await page.waitForTimeout(2000);
      text2 = (await frame2.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 120);
    } catch (error) { text2 = `ERR ${String(error).slice(0, 150)}`; }
    check(`picking ${second} frames that service instead, though its root is not a page`, src2.startsWith(`https://${second}-`) && text2.length > 0 && !/^ERR/.test(text2), `${src2.replace(/\?.*/, "")} → "${text2}"`);
    await page.locator(`[data-preview-entry="${first}"]`).click();
  }
}

// ---- terminal -------------------------------------------------------------------
if (only.has("terminal")) {
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await page.waitForSelector('[data-tab-pane="terminal"] .xterm', { timeout: 90000 });
  await page.waitForTimeout(5000);
  await page.locator('[data-tab-pane="terminal"] .xterm-helper-textarea').focus();
  await page.keyboard.type("clear\n", { delay: 15 });
  await page.waitForTimeout(800);
  await page.keyboard.type("cd /work/launchpad-sidecar && echo sidecar-$((40+2)) && docker ps --format '{{.Names}} {{.Status}}' | sort\n", { delay: 15 });
  const rows = () => page.evaluate(() => document.querySelector('[data-tab-pane="terminal"] .xterm-rows')?.innerText ?? "");
  try { await page.waitForFunction(() => /launchpad-sidecar-api-1/.test(document.querySelector('[data-tab-pane="terminal"] .xterm-rows')?.innerText ?? ""), null, { timeout: 60000 }); } catch {}
  await page.waitForTimeout(1000);
  const first = await rows();
  check("the terminal runs a command in the sandbox and echoes it back", /^sidecar-42$/m.test(first) && /launchpad-sidecar-api-1/.test(first), first.split("\n").filter(line => /sidecar-42|api-1/.test(line)).slice(0, 3).join(" ⏎ "));
  await page.screenshot({ path: `${SHOTS}/sidecar-live-terminal.png` });
  await page.evaluate(() => { document.querySelector('[data-tab-pane="terminal"] .xterm').__kept = "same-element"; });
  await page.getByRole("button", { name: "Architecture", exact: true }).click();
  await page.waitForSelector("[data-sandbox-card]", { timeout: 30000 });
  await page.waitForTimeout(1500);
  const cardsBack = Object.keys(await cardsOf(page)).length;
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await page.waitForTimeout(1500);
  const kept = await page.evaluate(() => document.querySelector('[data-tab-pane="terminal"] .xterm')?.__kept);
  const second = await rows();
  check("the terminal stays mounted across a tab switch: same element, scrollback intact", kept === "same-element" && /^sidecar-42$/m.test(second), `element ${kept}; canvas redrew ${cardsBack} cards in between`);
  await page.locator('[data-tab-pane="terminal"] .xterm-helper-textarea').focus();
  await page.keyboard.type("echo still-$((6*7))\n", { delay: 15 });
  try { await page.waitForFunction(() => /^still-42$/m.test(document.querySelector('[data-tab-pane="terminal"] .xterm-rows')?.innerText ?? ""), null, { timeout: 30000 }); } catch {}
  check("and the same shell session still answers", /^still-42$/m.test(await rows()), "");
  await page.getByRole("button", { name: "Architecture", exact: true }).click();
  await page.waitForTimeout(1000);
}

// ---- light theme, and narrow --------------------------------------------------------
if (only.has("light")) {
  const light = await open({ width: 1100, height: 800, theme: "light" });
  await light.page.goto(panelUrl({ ...ids, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await light.page.waitForSelector("[data-sandbox-card]", { timeout: 90000 });
  await light.page.waitForTimeout(4000);
  const isLight = await light.page.evaluate(() => !document.documentElement.classList.contains("dark") && getComputedStyle(document.querySelector("[data-sandbox-panel]")).backgroundColor);
  check("the panel renders in the light theme", Boolean(isLight) && (await light.page.locator("[data-sandbox-card]").count()) === 8, `background ${isLight}`);
  await light.page.screenshot({ path: `${SHOTS}/sidecar-live-architecture-light.png` });
  await light.browser.close();
}
if (only.has("narrow")) {
  const narrow = await open({ width: 560, height: 900, theme: "dark" });
  await narrow.page.goto(panelUrl({ ...ids, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await narrow.page.waitForSelector("[data-sandbox-card]", { timeout: 90000 });
  await narrow.page.waitForTimeout(4000);
  const fit = await narrow.page.evaluate(() => {
    const boxes = [...document.querySelectorAll("[data-sandbox-card]")].map(el => el.getBoundingClientRect());
    const head = document.querySelector("[data-sandbox-panel-header]");
    return { cards: boxes.length, inView: boxes.every(box => box.left >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight && box.top >= 0), headerOverflow: head.scrollWidth > head.clientWidth + 1, pageOverflow: document.documentElement.scrollWidth > window.innerWidth };
  });
  check("at 560 px every card is in view and nothing overflows", fit.cards === 8 && fit.inView && !fit.headerOverflow && !fit.pageOverflow, JSON.stringify(fit));
  await narrow.page.screenshot({ path: `${SHOTS}/sidecar-live-narrow.png` });
  await narrow.browser.close();
}

// ---- a change in the sandbox reaches the card without a reload ---------------------
if (only.has("fail")) {
  const before = (await cardsOf(page)).cache?.status;
  const started = Date.now();
  sbx("docker kill launchpad-sidecar-cache-1 >/dev/null && echo killed");
  const killedAfter = Date.now() - started;
  let changedIn = null;
  try {
    await page.waitForSelector('[data-sandbox-card="cache"][data-card-status="crashed"]', { timeout: 30000 });
    changedIn = Date.now() - started - killedAfter;
  } catch {}
  const marker = await page.evaluate(() => window.__sidecarNoReload);
  const after = (await cardsOf(page)).cache;
  check("killing a service in the sandbox turns its card to Crashed, with no reload", before === "online" && after?.status === "crashed" && marker === "set-before-the-change" && changedIn != null, `cache: ${before} → ${after?.status} ("${after?.text}") ${changedIn == null ? "never" : `${(changedIn / 1000).toFixed(1)}s after the kill returned`}; page marker ${marker}`);
  await page.waitForTimeout(1500);
  check("the header turns Degraded", /Degraded/.test(await header(page)), await header(page));
  // rlocal check against the broken stack: the edge into the dead service fails
  let checkOut = "";
  try { checkOut = sbx("rlocal", "check"); } catch (error) { checkOut = `${error.stdout ?? ""}${error.stderr ?? ""}`; }
  try { await page.waitForSelector('[data-sandbox-edge="sbx-api-sbx-cache"][data-edge-check="failed"]', { timeout: 30000 }); } catch {}
  const failedEdge = await page.locator('[data-sandbox-edge="sbx-api-sbx-cache"]').getAttribute("data-edge-check");
  const okEdge = await page.locator('[data-sandbox-edge="sbx-api-sbx-db"]').getAttribute("data-edge-check");
  check("rlocal check's verdict lands on the edges: the dead reference fails, the live one passes", failedEdge === "failed" && okEdge === "ok", `api→cache ${failedEdge}, api→db ${okEdge}; ${checkOut.trim().split("\n").pop()}`);
  check("the header carries the check verdict", /checks failed/.test(await header(page)), await header(page));
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/sidecar-live-failing.png` });

  // and back
  sbx("docker start launchpad-sidecar-cache-1 >/dev/null && echo started");
  let recovered = true;
  try { await page.waitForSelector('[data-sandbox-card="cache"][data-card-status="online"]', { timeout: 60000 }); } catch { recovered = false; }
  check("starting it again turns the card back to Online, still with no reload", recovered && (await page.evaluate(() => window.__sidecarNoReload)) === "set-before-the-change", (await cardsOf(page)).cache?.text);
  try { checkOut = sbx("rlocal", "check"); } catch (error) { checkOut = `${error.stdout ?? ""}${error.stderr ?? ""}`; }
  try { await page.waitForSelector('[data-sandbox-edge="sbx-api-sbx-cache"][data-edge-check="ok"]', { timeout: 30000 }); } catch {}
  await page.waitForTimeout(3500);
  const verdict = checkOut.trim().split("\n").pop().trim();
  const headNow = await header(page);
  // Inside a raildev sandbox a reference through a PUBLIC domain cannot be probed (raildev's domains
  // resolve on the Mac only), so web<->api keeps failing here; the panel must say exactly what rlocal said.
  check("a second check updates the edges and the header says exactly what rlocal printed", (await page.locator('[data-sandbox-edge="sbx-api-sbx-cache"]').getAttribute("data-edge-check")) === "ok" && headNow.includes(verdict.replace(/^(\d+) of \1 checks passed$/, "$1 checks passed")), `rlocal: "${verdict}"; header: ${headNow}; edges ok ${await page.locator('[data-edge-check="ok"]').count()}, failed ${await page.locator('[data-edge-check="failed"]').count()}`);
}

// ---- no stray GraphQL --------------------------------------------------------------
const synthetic = graphql.filter(body => /sbx-|playground-project|playground-environment/.test(body));
const operations = [...new Set(graphql.map(body => { try { return JSON.parse(body).operationName; } catch { return (body.match(/"operationName":"([^"]+)"/) ?? [])[1] ?? "?"; } }))].sort();
check("no GraphQL request carried a synthetic id, and none asked about a service", synthetic.length === 0 && !operations.some(name => /deployment|serviceInstance|environmentPreviewChangeSet|^service/i.test(name ?? "")), `${graphql.length} requests: ${operations.join(", ")}`);
check("no page errors or React update-loop warnings", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();

await browser.close().catch(() => {});
const failed = checks.filter(entry => !entry.ok).length;
writeFileSync(`${S}proof-report.json`, `${JSON.stringify({ at: new Date().toISOString(), sandbox: ids.sandbox, passed: checks.length - failed, failed, checks }, null, 2)}\n`);
console.log(`\n${checks.length - failed} of ${checks.length} passed`);
process.exit(failed ? 1 : 0);
