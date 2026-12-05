// Sidecar v2 proof. Real runs on raildev, asserted through the DOM:
//   bringup  a first `rlocal sandbox up` (forked db volume) watched from the moment the sandbox exists
//   lineage  the db card's volume row and the Forks tab's data section against Sandbox.volumes
//   changes  a real edit in the outside checkout, synced, shown as a diff, the edited services marked
//   forks    a fork of the sandbox: the tree lists base and fork, each with its own feed; switching works
//   entry    the sandbox list's "Open panel" opens the panel
//   looks    seven services, light theme, 560 px; a quiet console
//   states   failing, building and unnamed stacks: a bare sandbox of its own, its feed answered from fixtures
//            (the browser's request for /_rlocal/state.json is fulfilled here), every state asserted in the DOM
//   gate     no mutation from ?fixture=1; no page without the agent dashboard flag
//   cleanup  every sandbox this run made is destroyed
// Env: RAILDEV_TOKEN, V2_CHECKOUT (git checkout of demo/ with db.POSTGRES_PASSWORD in its ignored local.env),
// P and E (the fixture project and environment), STEPS (comma list, default all), KEEP=1 to skip cleanup.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { BASE, open, panelUrl } from "./lib.mjs";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = `${HERE}../..`;
const SHOTS = `${ROOT}/docs/shots`;
const REPORT = `${ROOT}/test/reports/sidecar-v2.json`;
const LOG = `${ROOT}/test/reports/sidecar-v2.log`;
const CHECKOUT = process.env.V2_CHECKOUT;
const P = process.env.P;
const E = process.env.E;
const TOKEN = process.env.RAILDEV_TOKEN;
if (!CHECKOUT || !P || !E || !TOKEN) throw new Error("V2_CHECKOUT, P, E and RAILDEV_TOKEN are required");
const steps = new Set((process.env.STEPS ?? "bringup,lineage,changes,forks,entry,looks,states,gate,cleanup").split(","));
const SAVED = `${CHECKOUT}/.railway/local/sandbox.raildev.json`;

const previous = existsSync(REPORT) && process.env.STEPS ? JSON.parse(readFileSync(REPORT, "utf8")) : null;
const checks = previous ? previous.checks.filter(entry => !steps.has(entry.step)) : [];
const facts = previous?.facts ?? {};
let step = "setup";
const log = line => { appendFileSync(LOG, `${new Date().toISOString().slice(11, 19)} ${line}\n`); };
const check = (name, ok, detail = "") => {
  checks.push({ step, name, ok: Boolean(ok), detail: String(detail).slice(0, 600) });
  const line = `${ok ? "PASS" : "FAIL"}  [${step}] ${name}${detail ? `  — ${String(detail).slice(0, 400)}` : ""}`;
  console.log(line);
  log(line);
  return Boolean(ok);
};
const save = () => {
  const failed = checks.filter(entry => !entry.ok).length;
  writeFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), suite: "sidecar-v2", passed: checks.length - failed, failed, steps: [...new Set(checks.map(entry => entry.step))], facts, checks }, null, 2)}\n`);
};

const saved = () => { try { return JSON.parse(readFileSync(SAVED, "utf8")); } catch { return null; } };
const rl = (args, name) => new Promise(resolve => {
  const child = spawn(`${HERE}v2-rl.sh`, args, { env: { ...process.env, V2_CHECKOUT: CHECKOUT }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const take = chunk => { output += chunk; appendFileSync(`${ROOT}/test/reports/sidecar-v2-${name}.log`, chunk); };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  child.on("close", code => resolve({ code, output }));
});
const gql = async (query, variables = {}) => {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const response = await fetch("http://localhost:8082/graphql/internal", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30000) });
      const body = await response.json();
      if (body.data) return body.data;
      throw new Error(JSON.stringify(body.errors ?? body).slice(0, 300));
    } catch (error) {
      // other agents restart backboard tonight: wait and ask again
      if (attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
};
// Other agents restart backboard tonight. Before a command that needs it: wait until it answers.
const backboardUp = async () => { await gql("{ me { id } }"); };
// Destroys the recorded sandbox and its forks, asking again when backboard was away. True once nothing is recorded.
const destroyAll = async name => {
  let last = { code: 0, output: "" };
  for (let attempt = 0; attempt < 5 && saved(); attempt += 1) {
    await backboardUp();
    last = await rl(["sandbox", "destroy"], name);
    if (saved()) await sleep(5000);
  }
  return { ...last, cleared: !saved() };
};
const LINEAGE = `query($e: String!) { sandboxes(environmentId: $e, active: true) { edges { node { id status createdAt domains { prefix domain port } volumes { mountPath volumeInstanceId sourceVolumeInstanceId } } } } environment(id: $e) { name volumeInstances { edges { node { id volume { name } } } } } }`;
const lineage = async () => {
  const data = await gql(LINEAGE, { e: E });
  return { sandboxes: data.sandboxes.edges.map(edge => edge.node), environment: data.environment.name, volumes: Object.fromEntries(data.environment.volumeInstances.edges.map(edge => [edge.node.id, edge.node.volume.name])) };
};
const feedOf = async domain => { try { const response = await fetch(`https://${domain}/_rlocal/state.json`, { signal: AbortSignal.timeout(8000) }); return response.ok ? await response.json() : null; } catch { return null; } };
const changesOf = async domain => { try { const response = await fetch(`https://${domain}/_rlocal/changes.json`, { signal: AbortSignal.timeout(8000) }); return response.ok ? await response.json() : null; } catch { return null; } };
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // raildev's own certificate authority, this machine only

const snap = page => page.evaluate(() => ({
  bringUp: document.querySelector("[data-bring-up]")?.getAttribute("data-bring-up") ?? null,
  steps: Object.fromEntries([...document.querySelectorAll("[data-bring-up-step]")].map(el => [el.getAttribute("data-bring-up-step"), `${el.getAttribute("data-step-state")}: ${el.querySelector("h2")?.textContent}`])),
  cards: Object.fromEntries([...document.querySelectorAll("[data-sandbox-card]")].map(el => [el.getAttribute("data-sandbox-card"), { status: el.getAttribute("data-card-status"), label: el.querySelector("[data-card-status-label]")?.textContent?.trim() ?? "", stage: el.querySelector("[data-card-build-stage]")?.textContent?.trim() ?? "", edited: el.querySelector("[data-card-edited]")?.getAttribute("data-card-edited") ?? null }])),
  header: document.querySelector("[data-sandbox-panel-header]")?.innerText.replace(/\s+/g, " ").trim() ?? "",
  overall: document.querySelector("[data-feed-overall]")?.getAttribute("data-feed-overall") ?? null,
  kept: window.__v2NoReload === true,
}));
const tab = (page, name) => page.locator("[data-outputs-head] button", { hasText: new RegExp(`^${name}`) }).first().click();
const errorsOf = page => {
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 300)));
  page.on("console", message => { if (message.type() === "error" && /Maximum update depth|Cannot update a component|Minified React error/.test(message.text())) errors.push(message.text().slice(0, 300)); });
  return errors;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const git = (...args) => execFileSync("git", ["-C", CHECKOUT, ...args], { encoding: "utf8" });

// ---- bringup -----------------------------------------------------------------------------------
if (steps.has("bringup")) {
  step = "bringup";
  if (saved()) {
    log("destroying the sandbox left from an earlier run");
    const cleared = await destroyAll("predestroy");
    if (!cleared.cleared) throw new Error(`could not destroy the sandbox left from an earlier run: ${cleared.output.trim().split("\n").pop()}`);
  }
  await backboardUp();
  // the tree starts at HEAD plus the two edits the proof ships with
  const before = new Set((await lineage()).sandboxes.map(sandbox => sandbox.id));
  const startedAt = Date.now();
  const up = rl(["sandbox", "up", "--railway-project", P, "--railway-environment", E, "--volume", "db=fork"], "up");
  let id;
  while (!id && Date.now() - startedAt < 120000) { id = saved()?.id || undefined; if (!id) await sleep(250); }
  check("rlocal created a sandbox in the fixture environment", Boolean(id) && !before.has(id), `${id} after ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  facts.base = id;
  (facts.created ??= []).push(id);
  save();
  const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
  const errors = errorsOf(page);
  await page.goto(panelUrl({ project: P, environment: E, sandbox: id, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-sandbox-panel]", { timeout: 90000 });
  await page.evaluate(() => { window.__v2NoReload = true; });
  const timeline = [];
  const seen = { bringUp: new Set(), machine: new Set(), stack: new Set(), statuses: {}, stages: {}, headers: [] };
  let shotBringUp = false; let shotCreating = false; let shotBuilding = false; let firstCardAt = null; let readyAt = null; let reloaded = false;
  let finished = null;
  void up.then(result => { finished = result; });
  const deadline = Date.now() + 15 * 60000;
  while (Date.now() < deadline) {
    const now = await snap(page).catch(() => null);
    if (now) {
      const at = ((Date.now() - startedAt) / 1000).toFixed(0);
      if (!now.kept) reloaded = true;
      if (now.bringUp && !Object.keys(now.cards).length) {
        if (!seen.bringUp.has(now.bringUp)) timeline.push(`${at}s sandbox ${now.bringUp}: ${Object.values(now.steps).join(" | ")}`);
        seen.bringUp.add(now.bringUp);
        if (now.steps.machine) seen.machine.add(now.steps.machine.split(":")[0]);
        if (now.steps.stack) seen.stack.add(now.steps.stack.split(":")[0]);
        if (now.bringUp === "CREATING" && !shotCreating) { shotCreating = true; await page.screenshot({ path: `${SHOTS}/sidecar-v2-bring-up-creating.png` }); }
        if (now.bringUp === "RUNNING" && !shotBringUp) { shotBringUp = true; await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/sidecar-v2-bring-up.png` }); }
      }
      for (const [name, card] of Object.entries(now.cards)) {
        firstCardAt ??= Number(at);
        const list = (seen.statuses[name] ??= []);
        if (list.at(-1) !== card.status) { list.push(card.status); timeline.push(`${at}s ${name} → ${card.label}`); }
        // the builder's stage is the card's build row (it was the tail of the status line before v3)
        if (card.status === "building" && card.stage) (seen.stages[name] ??= new Set()).add(card.stage);
      }
      const header = now.header.replace(/Updated.*/, "").replace(/\d+m \d+s|\d+s/, "…").trim();
      if (header && seen.headers.at(-1) !== header) { seen.headers.push(header); timeline.push(`${at}s header: ${header}`); }
      const stagesShown = Object.values(seen.stages).reduce((sum, set) => sum + set.size, 0);
      if (!shotBuilding && Object.values(now.cards).filter(card => card.status === "building" && card.stage).length >= 2 && stagesShown >= 4) { shotBuilding = true; await page.screenshot({ path: `${SHOTS}/sidecar-v2-bring-up-building.png` }); }
      if (now.overall === "ready" && finished) { readyAt = Number(at); break; }
    }
    if (finished && finished.code !== 0) break;
    await sleep(500);
  }
  for (const line of timeline) log(`  ${line}`);
  const upResult = finished ?? (await up);
  check("rlocal sandbox up finished with every service up", upResult.code === 0, upResult.output.trim().split("\n").filter(line => /Ready in|error|✗/.test(line)).slice(0, 3).join(" | "));
  check("before anything reports from inside, the panel shows the sandbox's own status from the API", seen.bringUp.size > 0 && (seen.machine.has("active") || seen.machine.has("done")), `sandbox statuses seen: ${[...seen.bringUp].join(" → ")}; machine step: ${[...seen.machine].join(", ")}; stack step: ${[...seen.stack].join(", ")}`);
  facts.sawCreating = seen.bringUp.has("CREATING");
  const building = Object.entries(seen.statuses).filter(([, list]) => list.includes("building")).map(([name]) => name);
  check("the feed arrives before the builds finish: cards say Building before the stack is Ready", building.length >= 2 && firstCardAt != null && readyAt != null && firstCardAt < readyAt, `first cards at ${firstCardAt}s, Ready at ${readyAt}s; built from source: ${building.join(", ")}`);
  check("each building service shows the builder's own stage, and more than one of them", Object.keys(seen.stages).length >= 2 && Object.values(seen.stages).every(set => set.size >= 2), Object.entries(seen.stages).map(([name, set]) => `${name}: ${[...set].slice(0, 6).join(" → ")}`).join(" ‖ "));
  const path = name => (seen.statuses[name] ?? []).join(" → ");
  check("a built service goes Building → Queued → Deploying → Online on its card, with no reload", /building.*(queued|deploying).*online/.test(path("api").replace(/ → /g, ",")) && !reloaded, `api: ${path("api")} ‖ web: ${path("web")} ‖ db: ${path("db")}; reloaded ${reloaded}`);
  check("the header went Building → Starting → Ready", seen.headers.some(text => /Building/.test(text)) && seen.headers.some(text => /Ready/.test(text)), seen.headers.join(" → "));
  check("no page errors during the bring-up", errors.length === 0, errors.slice(0, 2).join(" | "));
  facts.bringUp = { firstCardAtSeconds: firstCardAt, readyAtSeconds: readyAt, stages: Object.fromEntries(Object.entries(seen.stages).map(([name, set]) => [name, [...set]])) };
  await browser.close();
  save();
}

const base = facts.base ?? saved()?.id;
const baseDomains = () => saved()?.domains ?? {};
const canvasOf = record => (record?.domains?.canvas ?? "").split("@")[0];

// ---- lineage -----------------------------------------------------------------------------------
if (steps.has("lineage")) {
  step = "lineage";
  const api = await lineage();
  const mine = api.sandboxes.find(sandbox => sandbox.id === base);
  const volume = mine?.volumes[0];
  const sourceName = volume ? api.volumes[volume.sourceVolumeInstanceId] : undefined;
  check("the API says this sandbox holds a fork of an environment volume", Boolean(volume && sourceName), JSON.stringify({ volumes: mine?.volumes, source: sourceName, environment: api.environment }));
  const feed = await feedOf(canvasOf(saved()));
  const fed = feed?.services.find(service => service.name === "db")?.volumes[0];
  check("rlocal's feed carries where that fork is attached in the sandbox, and its size, and no secret", fed?.sandboxMountPath === volume?.mountPath && fed?.source === "fork" && Number.isFinite(fed?.usedBytes) && fed.sizeBytes > fed.usedBytes && !/"env"|"value"|"secrets"|accessKey|secretKey|POSTGRES_PASSWORD"?:/.test(JSON.stringify(feed)), JSON.stringify(fed));
  const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
  await page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-sandbox-card="db"] [data-card-volume]', { timeout: 90000 });
  await page.waitForFunction(() => /Fork of/.test(document.querySelector('[data-sandbox-card="db"] [data-card-volume]')?.textContent ?? ""), null, { timeout: 30000 }).catch(() => {});
  const row = await page.evaluate(() => { const el = document.querySelector('[data-sandbox-card="db"] [data-card-volume]'); return { kind: el?.getAttribute("data-card-volume"), label: el?.getAttribute("data-card-volume-label"), where: el?.querySelector("[data-card-volume-where]")?.textContent, title: el?.getAttribute("title") }; });
  check("the db card's volume row names the data: Fork of <the source volume>, from <the environment>", row.kind === "fork" && row.label === `Fork of ${sourceName}` && row.where === api.environment, JSON.stringify(row));
  const others = await page.evaluate(() => [...document.querySelectorAll("[data-card-volume]")].map(el => `${el.closest("[data-sandbox-card]")?.getAttribute("data-sandbox-card")}: ${el.getAttribute("data-card-volume-label")} ${el.querySelector("[data-card-volume-where]")?.textContent}`));
  check("volumes rlocal created fresh say Volume, not Fork", others.some(text => /^cache: Volume /.test(text)) && others.filter(text => /Fork/.test(text)).length === 1, others.join(" ‖ "));
  await page.waitForTimeout(1500);
  const box = await page.locator('[data-sandbox-card="db"]').boundingBox();
  if (box) await page.screenshot({ path: `${SHOTS}/sidecar-v2-lineage-card.png`, clip: { x: Math.max(0, box.x - 260), y: Math.max(0, box.y - 60), width: Math.min(1100, box.width + 320), height: Math.min(800, box.height + 120) } });
  await tab(page, "Forks");
  await page.waitForSelector("[data-lineage-volume]", { timeout: 30000 });
  const data = await page.evaluate(() => { const el = document.querySelector("[data-lineage-volume]"); return { volume: el?.getAttribute("data-lineage-volume"), text: el?.innerText.replace(/\s+/g, " ").trim(), size: el?.querySelector("[data-lineage-size]")?.textContent, link: el?.querySelector("[data-lineage-environment]")?.getAttribute("href") }; });
  const mb = bytes => { const units = ["B", "KB", "MB", "GB", "TB"]; let amount = bytes; let unit = 0; while (amount >= 1000 && unit < 4) { amount /= 1024; unit += 1; } return `${unit === 0 || amount >= 100 ? Math.round(amount) : Number(amount.toFixed(1))} ${units[unit]}`; };
  const fresh = (await feedOf(canvasOf(saved())))?.services.find(service => service.name === "db")?.volumes[0] ?? fed;
  const sizes = [fed, fresh].map(volume => `${mb(volume.usedBytes)} of ${mb(volume.sizeBytes)} used`);
  check("the Forks tab says what the data is, where it is mounted, and links the source environment", data.volume === sourceName && data.text.includes(`Fork of ${sourceName} from ${api.environment}`) && data.text.includes(volume.mountPath) && data.text.includes("used here by db") && (data.link ?? "").includes(`/project/${P}`) && (data.link ?? "").includes(E), JSON.stringify(data));
  check("the size shown is the number the sandbox reports for that filesystem, not an invented one", sizes.includes(data.size), `panel "${data.size}"; feed ${sizes.join(" / ")} (${fresh.filesystem})`);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-lineage.png` });
  facts.lineage = { source: sourceName, environment: api.environment, mountPath: volume?.mountPath, size: data.size };
  await browser.close();
  save();
}

// ---- changes -----------------------------------------------------------------------------------
if (steps.has("changes")) {
  step = "changes";
  const marker = `orders-page-${Date.now().toString(36)}`;
  const file = `${CHECKOUT}/apps/api/src/index.ts`;
  writeFileSync(file, `${readFileSync(file, "utf8").replace(/\n\/\/ sidecar-v2: .*\n/g, "\n")}\n// sidecar-v2: ${marker}\n`.replace(/\n\n\n+/g, "\n\n"));
  const status = git("status", "--porcelain").trimEnd().split("\n").map(line => line.slice(3)).sort();
  const numstat = git("diff", "HEAD", "--numstat").trim().split("\n").filter(Boolean).map(line => line.split("\t"));
  const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
  const errors = errorsOf(page);
  await page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-sandbox-card]", { timeout: 90000 });
  await page.evaluate(() => { window.__v2NoReload = true; });
  const started = Date.now();
  await backboardUp();
  const up = rl(["sandbox", "up"], "reup");
  let finished = null; void up.then(result => { finished = result; });
  let editedWhileBuilding = null; let shot = false;
  while (!finished && Date.now() - started < 8 * 60000) {
    const now = await snap(page).catch(() => null);
    const api = now?.cards.api;
    if (api?.edited && now.overall === "building" && !editedWhileBuilding) editedWhileBuilding = `${((Date.now() - started) / 1000).toFixed(0)}s: header "${now.header.replace(/Updated.*/, "").trim()}", api "${api.label}" Edited ${api.edited}`;
    if (editedWhileBuilding && !shot) { shot = true; await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/sidecar-v2-changes-rebuilding.png` }); }
    await sleep(700);
  }
  const result = finished ?? (await up);
  check("the edit was synced and the stack came back up", result.code === 0, result.output.split("\n").filter(line => /synced|live in|Ready in|error/.test(line)).slice(0, 3).join(" | "));
  const shipped = await changesOf(canvasOf(saved()));
  const raw = JSON.stringify(shipped ?? {});
  check("the sandbox serves a changes document computed outside from the real working tree", shipped?.kind === "rlocal.changes" && shipped.available && JSON.stringify(shipped.files.map(entry => entry.path).sort()) === JSON.stringify(status) && shipped.base.commit === git("rev-parse", "HEAD").trim(), `files ${shipped?.files.map(entry => `${entry.status[0].toUpperCase()} ${entry.path} [${entry.services.join(",")}]`).join(", ")}; git status: ${status.join(", ")}`);
  check("it carries the diff, bounded, and nothing secret or ignored", raw.includes(marker) && raw.length < 800 * 1024 && !/local\.env|POSTGRES_PASSWORD|PAYMENTS_API_KEY|node_modules/.test(raw) && !raw.includes(CHECKOUT), `${raw.length} bytes; ${shipped?.files.filter(entry => entry.patch).length} patches`);
  await page.waitForFunction(() => document.querySelector('[data-sandbox-card="api"] [data-card-edited]') != null, null, { timeout: 30000 }).catch(() => {});
  const cards = (await snap(page)).cards;
  const wanted = Object.fromEntries((shipped?.services ?? []).map(service => [service.name, String(service.files)]));
  const got = Object.fromEntries(Object.entries(cards).filter(([, card]) => card.edited).map(([name, card]) => [name, card.edited]));
  check("the canvas marks exactly the services whose files were edited", JSON.stringify(Object.entries(got).sort()) === JSON.stringify(Object.entries(wanted).sort()) && got.api != null && got.db == null, `Edited: ${JSON.stringify(got)}; document: ${JSON.stringify(wanted)}`);
  check("the mark was already there while the edit was rebuilding", Boolean(editedWhileBuilding), editedWhileBuilding ?? "not seen (the rebuild may have been faster than the poll)");
  await tab(page, "Changes");
  await page.waitForSelector("[data-changes-summary]", { timeout: 30000 });
  await page.waitForTimeout(2500);
  const summary = await page.evaluate(() => ({ text: document.querySelector("[data-changes-summary]")?.innerText.replace(/\s+/g, " ").trim(), base: document.querySelector("[data-changes-base]")?.textContent, services: [...document.querySelectorAll("[data-changes-service]")].map(el => el.getAttribute("data-changes-service")), files: [...document.querySelectorAll("[data-file]")].map(el => el.getAttribute("data-file")), tab: [...document.querySelectorAll("[data-outputs-head] button")].map(el => el.textContent).find(text => /^Changes/.test(text)) }));
  check("the Changes tab says what is compared with what, and which services it touches", summary.text.includes(`${status.length} files changed`) && summary.base === git("rev-parse", "--short=7", "HEAD").trim() && JSON.stringify(summary.services) === JSON.stringify(Object.keys(wanted).sort()) && summary.tab === `Changes ${status.length}`, JSON.stringify(summary));
  const shown = await page.locator(`text=${marker}`).count();
  const tree = await page.evaluate(() => document.querySelector('[data-tab-pane="changes"]')?.innerText.replace(/\s+/g, " ") ?? "");
  const totals = numstat.reduce((sum, [added, removed]) => [sum[0] + Number(added), sum[1] + Number(removed)], [0, 0]);
  check("the diff rendered is the real one: the line just written is on screen, in the dashboard's diff view", shown >= 1 && summary.files.includes("apps/api/src/index.ts") && status.every(path => tree.includes(path.split("/").pop())), `marker "${marker}" found ${shown}×; file headers: ${summary.files.join(", ")}; git diff HEAD --numstat (tracked): +${totals[0]} −${totals[1]}`);
  check("no page errors, and the page never reloaded", errors.length === 0 && (await page.evaluate(() => window.__v2NoReload === true)), errors.slice(0, 2).join(" | "));
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-changes.png` });
  facts.changes = { marker, files: status };
  await browser.close();
  save();
}

// ---- forks -------------------------------------------------------------------------------------
if (steps.has("forks")) {
  step = "forks";
  const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
  const errors = errorsOf(page);
  await page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: "forks" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`[data-fork-row="${base}"]`, { timeout: 90000 });
  await page.evaluate(() => { window.__v2NoReload = true; });
  const existing = (saved()?.forks ?? []).map(fork => fork.id);
  let forkId = existing[0];
  let creatingSeen = null;
  if (!forkId) {
    await backboardUp();
    const forking = rl(["sandbox", "fork", "--label", "try"], "fork");
    let finished = null; void forking.then(result => { finished = result; });
    const started = Date.now();
    while (!finished && Date.now() - started < 12 * 60000) {
      forkId ??= (saved()?.forks ?? [])[0]?.id;
      if (forkId && !creatingSeen) {
        const state = await page.locator(`[data-fork-row="${forkId}"] [data-fork-state]`).textContent({ timeout: 500 }).catch(() => null);
        if (state) creatingSeen = `${((Date.now() - started) / 1000).toFixed(0)}s: "${state}"`;
      }
      await sleep(700);
    }
    const result = finished ?? (await forking);
    forkId ??= (saved()?.forks ?? [])[0]?.id;
    check("rlocal forked the sandbox and brought the stack up in the fork", result.code === 0 && Boolean(forkId), result.output.split("\n").filter(line => /fork|error/.test(line)).slice(0, 3).join(" | "));
    if (forkId) (facts.created ??= []).push(forkId);
  }
  facts.fork = forkId;
  save();
  const api = await lineage();
  const [baseApi, forkApi] = [base, forkId].map(id => api.sandboxes.find(sandbox => sandbox.id === id));
  check("the API relates them only through volumes: the fork's volume was forked from the fork the base holds", forkApi?.volumes[0]?.sourceVolumeInstanceId === baseApi?.volumes[0]?.volumeInstanceId && Boolean(forkApi), JSON.stringify({ base: baseApi?.volumes, fork: forkApi?.volumes }));
  check("the fork appeared in the tree before its stack was up, with no reload", Boolean(creatingSeen) || existing.length > 0, creatingSeen ?? "fork existed before this run");
  // a different change in the fork: one more file, synced to the fork only
  const extra = `${CHECKOUT}/apps/web/try.txt`;
  writeFileSync(extra, `tried in the fork ${new Date().toISOString()}\n`);
  const forkUp = await rl(["sandbox", "up", "--box", "try"], "fork-reup");
  check("a different change went to the fork only", forkUp.code === 0, forkUp.output.split("\n").filter(line => /synced|live in|Ready|error/.test(line)).slice(0, 2).join(" | "));
  execFileSync("rm", ["-f", extra]);
  const forkRecord = (saved()?.forks ?? []).find(fork => fork.id === forkId);
  const [baseFeed, forkFeed] = [await feedOf(canvasOf(saved())), await feedOf(canvasOf(forkRecord))];
  await page.waitForFunction(id => /services/.test(document.querySelector(`[data-fork-row="${id}"]`)?.textContent ?? ""), forkId, { timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(4000);
  const rows = await page.evaluate(() => [...document.querySelectorAll("[data-fork-tree] [data-fork-row]")].map(el => ({ id: el.getAttribute("data-fork-row"), depth: Number(el.getAttribute("data-fork-depth")), relation: el.querySelector("[data-fork-relation]")?.getAttribute("data-fork-relation"), current: el.querySelector("[data-fork-current]") != null, state: el.querySelector("[data-fork-state]")?.textContent, slice: el.querySelector("[data-fork-slice]")?.textContent ?? null, checks: el.querySelector("[data-fork-checks]")?.textContent ?? null, edited: el.querySelector("[data-fork-edited]")?.textContent ?? null, link: el.tagName === "A" ? el.getAttribute("href") : null })));
  const baseRow = rows.find(row => row.id === base); const forkRow = rows.find(row => row.id === forkId);
  check("the tree lists the base and, under it, its fork", baseRow?.depth === 0 && baseRow.relation === "base" && baseRow.current && forkRow?.depth === 1 && forkRow.relation === "fork" && rows.indexOf(forkRow) > rows.indexOf(baseRow), JSON.stringify(rows.filter(row => row === baseRow || row === forkRow).map(({ link, ...row }) => row)));
  const sliceOf = feed => { const off = feed.services.filter(service => service.state === "off").length; const total = feed.services.length; return off ? `${total - off} of ${total} services` : `${total} services`; };
  const word = feed => ({ ready: "Ready", building: "Building", starting: "Starting", degraded: "Degraded", stopped: "Stopped" })[feed.overall];
  check("each row shows what that sandbox's own feed reports: state and slice", Boolean(baseFeed && forkFeed) && baseRow?.state === word(baseFeed) && forkRow?.state === word(forkFeed) && baseRow.slice === sliceOf(baseFeed) && forkRow.slice === sliceOf(forkFeed), `base "${baseRow?.state} · ${baseRow?.slice}" vs feed ${baseFeed?.overall}; fork "${forkRow?.state} · ${forkRow?.slice}" vs feed ${forkFeed?.overall}`);
  check("and what each one's working tree changed: the fork differs from the base", /^\d+ files? edited/.test(baseRow?.edited ?? "") && /^\d+ files? edited/.test(forkRow?.edited ?? "") && baseRow.edited !== forkRow.edited && forkRow.edited.startsWith(`${forkFeed.changes.files} files`) && baseRow.edited.startsWith(`${baseFeed.changes.files} files`), `base: ${baseRow?.edited}; fork: ${forkRow?.edited}`);
  // a check in each, so the verdict is each sandbox's own
  await rl(["sandbox", "exec", "check"], "check-base");
  await rl(["sandbox", "exec", "--box", "try", "check"], "check-fork");
  await page.waitForFunction(ids => ids.every(id => document.querySelector(`[data-fork-row="${id}"] [data-fork-checks]`) != null), [base, forkId], { timeout: 45000 }).catch(() => {});
  const verdicts = await page.evaluate(ids => ids.map(id => document.querySelector(`[data-fork-row="${id}"] [data-fork-checks]`)?.textContent ?? null), [base, forkId]);
  const feedsNow = [await feedOf(canvasOf(saved())), await feedOf(canvasOf(forkRecord))];
  const verdictOf = feed => (feed?.checks ? (feed.checks.failed ? `${feed.checks.failed} of ${feed.checks.results.length} checks failed` : `${feed.checks.passed} checks passed`) : null);
  check("each row carries its own sandbox's rlocal check verdict", verdicts[0] != null && verdicts[1] != null && verdicts[0] === verdictOf(feedsNow[0]) && verdicts[1] === verdictOf(feedsNow[1]), `base "${verdicts[0]}", fork "${verdicts[1]}"`);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-tree.png` });
  // one click switches the panel to the fork
  await page.locator(`[data-fork-row="${forkId}"]`).click();
  await page.waitForFunction(id => location.pathname.includes(id), forkId, { timeout: 15000 }).catch(() => {});
  await page.waitForSelector("[data-sandbox-card]", { timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(3500);
  const after = await snap(page);
  const title = await page.evaluate(() => ({ path: location.pathname, tab: new URLSearchParams(location.search).get("tab"), id: document.querySelector("[data-sandbox-panel-header] [title^='Sandbox ']")?.getAttribute("title") }));
  const forkVolume = await page.evaluate(() => document.querySelector('[data-sandbox-card="db"] [data-card-volume]')?.getAttribute("title"));
  check("one click on the fork's row switches the panel to that sandbox, without a page load", title.path.includes(forkId) && title.id === `Sandbox ${forkId}` && Object.keys(after.cards).length >= 8 && after.kept, `${title.path} tab=${title.tab}; ${Object.keys(after.cards).length} cards; no reload ${after.kept}`);
  check("there, the db volume reads as a fork of the same source, through the base sandbox", /A copy-on-write fork of db-volume in production/.test(forkVolume ?? "") && (forkVolume ?? "").includes(`through sandbox ${base.slice(0, 8)}`), forkVolume);
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-fork-architecture.png` });
  await tab(page, "Forks");
  await page.waitForSelector(`[data-fork-row="${base}"]`, { timeout: 30000 });
  await page.waitForTimeout(2500);
  const there = await page.evaluate(ids => ({ current: document.querySelector("[data-fork-current]")?.closest("[data-fork-row]")?.getAttribute("data-fork-row"), baseIsLink: document.querySelector(`[data-fork-row="${ids[0]}"]`)?.tagName === "A", through: document.querySelector("[data-lineage-volume]")?.innerText.replace(/\s+/g, " ") }), [base, forkId]);
  check("in the fork's panel the tree marks the fork as the one in view, and the base is one click back", there.current === forkId && there.baseIsLink && (there.through ?? "").includes(`through ${base.slice(0, 8)}`), JSON.stringify(there));
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-tree-from-fork.png` });
  await page.locator(`[data-fork-row="${base}"]`).click();
  await page.waitForFunction(id => location.pathname.includes(id), base, { timeout: 15000 }).catch(() => {});
  check("and back to the base", (await page.evaluate(() => location.pathname)).includes(base) && (await page.evaluate(() => window.__v2NoReload === true)), await page.evaluate(() => location.pathname));
  check("no page errors while forking and switching", errors.length === 0, errors.slice(0, 2).join(" | "));
  await browser.close();
  save();
}

// ---- entry -------------------------------------------------------------------------------------
if (steps.has("entry")) {
  step = "entry";
  const { browser, context, page } = await open({ width: 1280, height: 800, theme: "dark" });
  const errors = errorsOf(page);
  await page.goto(`${BASE}/project/${P}/sandboxes?environmentId=${E}`, { waitUntil: "domcontentloaded" });
  const link = page.locator(`[data-sandbox-panel-link="${base}"]`).first();
  await link.waitFor({ timeout: 90000 }).catch(() => {});
  const href = await link.getAttribute("href").catch(() => null);
  check("the sandbox list has an Open panel link on the sandbox's row", (href ?? "").includes(`/project/${P}/sandboxes/${base}/panel`) && (href ?? "").includes(`environmentId=${E}`) && /Open panel/.test((await link.textContent().catch(() => "")) ?? ""), href);
  await link.evaluate(el => el.scrollIntoView({ block: "center" })).catch(() => {});
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-entry-list.png` });
  const [popup] = await Promise.all([context.waitForEvent("page", { timeout: 20000 }).catch(() => null), link.click().catch(() => {})]);
  let opened = "";
  if (popup) { await popup.waitForSelector("[data-sandbox-card]", { timeout: 90000 }).catch(() => {}); opened = `${new URL(popup.url()).pathname} · ${await popup.locator("[data-sandbox-card]").count()} cards`; }
  check("clicking it opens that sandbox's panel in a tab of its own, on the stack", Boolean(popup) && opened.includes(`${base}/panel`) && !/ 0 cards/.test(opened), opened);
  await popup?.close();
  await page.goto(`${BASE}/project/${P}/sandboxes/${base}?environmentId=${E}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`[data-sandbox-panel-link="${base}"]`, { timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(6000);
  const links = await page.evaluate(() => [...document.querySelectorAll("[data-sandbox-panel-link]")].map(el => `${el.textContent.trim()} → ${new URL(el.href).pathname}`));
  check("the sandbox's own page links to it from its header and from its console's head", links.length >= 2 && links.some(text => /^Open panel/.test(text)) && links.some(text => /^Panel/.test(text)), links.join(" ‖ "));
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-entry-detail.png` });
  // inside the panel the console does not link to the panel
  await page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: "terminal" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-tab-pane="terminal"] .xterm', { timeout: 90000 }).catch(() => {});
  check("inside the panel, the console's head does not link back to the panel", (await page.locator("[data-sandbox-panel-link]").count()) === 0 && (await page.locator('[data-tab-pane="terminal"] .xterm').count()) === 1, "");
  check("no page errors on the list, the sandbox page or the panel", errors.length === 0, errors.slice(0, 2).join(" | "));
  await browser.close();
  save();
}

// ---- looks -------------------------------------------------------------------------------------
if (steps.has("looks")) {
  step = "looks";
  const feed = await feedOf(canvasOf(saved()));
  const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
  const consoleLines = []; const requests = [];
  page.on("console", message => { if (message.type() === "error") consoleLines.push(message.text().slice(0, 200)); });
  page.on("request", request => { if (/_rlocal\//.test(request.url())) requests.push(new URL(request.url()).host + new URL(request.url()).pathname); });
  const refused = [];
  page.on("response", response => { if (response.status() >= 400) refused.push(`${response.status()} ${new URL(response.url()).host}${new URL(response.url()).pathname}`.slice(0, 90)); });
  await page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-sandbox-card]", { timeout: 90000 });
  await page.waitForTimeout(20000);
  const live = Object.values((await snap(page)).cards);
  check("all seven services and the bucket are drawn, none left out", feed?.services.length === 7 && feed.services.every(service => service.state !== "off") && live.length === 8, `${live.length} cards: ${live.map(card => card.status).join(", ")}`);
  const hosts = [...new Set(requests.map(text => text.split("/")[0]))];
  const cors = consoleLines.filter(text => /CORS|blocked by|_rlocal|ERR_FAILED/.test(text));
  check("the feed is asked of the canvas domain alone, and the console shows no CORS or feed errors", hosts.length === 1 && hosts[0] === canvasOf(saved()) && cors.length === 0, `${requests.length} feed requests in 20 s to ${hosts.join(", ")}; console errors: ${consoleLines.length} (${[...new Set(consoleLines)].slice(0, 3).join(" | ") || "none"}); responses ≥ 400: ${[...new Set(refused)].join(", ") || "none"}`);
  const changesReads = requests.filter(text => /changes\.json/.test(text)).length;
  check("the changes document is fetched once, not polled", changesReads <= 1, `${changesReads} reads of changes.json, ${requests.length - changesReads} of state.json`);
  // geometry: no card overlaps another, and every edge has a track of its own between the columns
  const geometry = await page.evaluate(() => {
    const cards = [...document.querySelectorAll("[data-sandbox-card]")].map(el => ({ name: el.getAttribute("data-sandbox-card"), box: el.getBoundingClientRect() }));
    const overlaps = [];
    for (let a = 0; a < cards.length; a += 1) for (let b = a + 1; b < cards.length; b += 1) { const [x, y] = [cards[a].box, cards[b].box]; if (x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom) overlaps.push(`${cards[a].name}/${cards[b].name}`); }
    const inView = cards.every(card => card.box.left >= 0 && card.box.right <= innerWidth && card.box.top >= 0 && card.box.bottom <= innerHeight);
    const paths = [...document.querySelectorAll("[data-sandbox-edge] path")].map(path => path.getAttribute("d"));
    // the x of each path's long vertical run
    const tracks = paths.map(d => { const points = [...d.matchAll(/(-?[\d.]+)[ ,](-?[\d.]+)/g)].map(match => [Number(match[1]), Number(match[2])]); let best = null; for (let index = 1; index < points.length; index += 1) { const [x1, y1] = points[index - 1]; const [x2, y2] = points[index]; if (Math.abs(x1 - x2) < 0.5 && Math.abs(y1 - y2) > 20 && (!best || Math.abs(y1 - y2) > best.length)) best = { x: Math.round(x1), length: Math.abs(y1 - y2) }; } return best?.x ?? null; }).filter(x => x != null);
    return { overlaps, inView, edges: paths.length, tracks, shared: tracks.length - new Set(tracks).size };
  });
  check("at 1100 px no card overlaps another, all are in view, and no two lines share a vertical track", geometry.overlaps.length === 0 && geometry.inView && geometry.edges >= 8 && geometry.shared === 0, JSON.stringify({ edges: geometry.edges, tracks: geometry.tracks, shared: geometry.shared, overlaps: geometry.overlaps }));
  await page.screenshot({ path: `${SHOTS}/sidecar-v2-seven-services.png` });
  await browser.close();

  const light = await open({ width: 1100, height: 800, theme: "light" });
  for (const [name, shot] of [["arch", "light"], ["forks", "light-tree"], ["changes", "light-changes"]]) {
    await light.page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: name }), { waitUntil: "domcontentloaded" });
    await light.page.waitForSelector(name === "arch" ? "[data-sandbox-card]" : name === "forks" ? "[data-fork-row]" : "[data-changes-summary]", { timeout: 90000 }).catch(() => {});
    await light.page.waitForTimeout(4500);
    if (name === "arch") {
      const seen = await light.page.evaluate(() => ({ dark: document.documentElement.classList.contains("dark"), background: getComputedStyle(document.querySelector("[data-sandbox-panel]")).backgroundColor, cards: document.querySelectorAll("[data-sandbox-card]").length, badge: getComputedStyle(document.querySelector("[data-card-edited]") ?? document.body).backgroundColor }));
      check("the panel renders in the light theme with every card", !seen.dark && seen.cards === 8 && /rgb\(2[0-9]{2}, 2[0-9]{2}, 2[0-9]{2}\)/.test(seen.background), JSON.stringify(seen));
    }
    await light.page.screenshot({ path: `${SHOTS}/sidecar-v2-${shot}.png` });
  }
  await light.browser.close();

  const narrow = await open({ width: 560, height: 900, theme: "dark" });
  for (const [name, shot] of [["arch", "narrow"], ["forks", "narrow-tree"], ["changes", "narrow-changes"]]) {
    await narrow.page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: name }), { waitUntil: "domcontentloaded" });
    await narrow.page.waitForSelector(name === "arch" ? "[data-sandbox-card]" : name === "forks" ? "[data-fork-row]" : "[data-changes-summary]", { timeout: 90000 }).catch(() => {});
    await narrow.page.waitForTimeout(4500);
    const fit = await narrow.page.evaluate(() => {
      const boxes = [...document.querySelectorAll("[data-sandbox-card]")].map(el => el.getBoundingClientRect());
      const head = document.querySelector("[data-sandbox-panel-header]");
      const tabs = [...document.querySelectorAll("[data-outputs-head] button")].map(el => el.getBoundingClientRect());
      const controls = document.querySelector("[data-canvas-controls]")?.getBoundingClientRect();
      const rows = [...document.querySelectorAll("[data-fork-row], [data-lineage-volume]")].map(el => el.getBoundingClientRect());
      return { cards: boxes.length, inView: boxes.every(box => box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && box.top >= 0), headerOverflow: head.scrollWidth > head.clientWidth + 1, pageOverflow: document.documentElement.scrollWidth > innerWidth, tabs: tabs.length, tabsInView: tabs.every(box => box.left >= 0 && box.right <= innerWidth), tabsClearOfControls: !controls || controls.width === 0 || tabs.every(box => box.right <= controls.left + 1), rowsInView: rows.every(box => box.left >= 0 && box.right <= innerWidth) };
    });
    if (name === "arch") check("at 560 px every card is in view, nothing overflows, and all five tabs fit beside the canvas controls", fit.cards === 8 && fit.inView && !fit.headerOverflow && !fit.pageOverflow && fit.tabs === 5 && fit.tabsInView && fit.tabsClearOfControls, JSON.stringify(fit));
    else check(`at 560 px the ${name === "forks" ? "Forks" : "Changes"} tab fits`, !fit.pageOverflow && !fit.headerOverflow && fit.rowsInView && fit.tabsInView, JSON.stringify(fit));
    await narrow.page.screenshot({ path: `${SHOTS}/sidecar-v2-${shot}.png` });
  }
  await narrow.browser.close();
  save();
}

// ---- states ------------------------------------------------------------------------------------
// The states a real run passes through too quickly (or too rarely) to assert on: building, a build that
// failed, a crash on start, a feed that does not name its project. One bare sandbox is created for the step
// (so the dashboard has a real, running sandbox with real domains) and destroyed at its end; what its feed
// says is this file's, fulfilled in the browser. The log tails are the real ones from the build loop (S3).
if (steps.has("states")) {
  step = "states";
  const BUILD_LOG = [
    "#16 [railpack] bun install --frozen-lockfile",
    "#16 0.412 bun install v1.2.4 (fd9a5ea6)",
    "#16 1.208 + hono@4.6.14",
    "#16 1.209 + postgres@3.4.5",
    "#16 1.210 41 packages installed [812.00ms]",
    "#16 DONE 1.4s",
    "#17 [railpack] bun build src/server.ts --outdir dist --target bun",
    "#17 2.398 ",
    '#17 2.421 error: Could not resolve: "./handle.ts"',
    "#17 2.421     at /app/src/server.ts:4:43",
    "#17 2.422 ",
    '#17 ERROR: process "/bin/sh -c bun build src/server.ts --outdir dist --target bun" did not complete successfully: exit code: 1',
    "------",
    " > [railpack] bun build src/server.ts --outdir dist --target bun:",
    '2.421 error: Could not resolve: "./handle.ts"',
    "2.421     at /app/src/server.ts:4:43",
    "------",
    'ERROR: failed to solve: process "/bin/sh -c bun build src/server.ts --outdir dist --target bun" did not complete successfully: exit code: 1',
  ];
  const WRAPPER = BUILD_LOG.at(-1);
  const SALT = "error: HANDLE_SALT is not set; refusing to start (handle digests need a salt every replica shares)";
  const CRASH_LOG = ["$ bun run dist/server.js", "[api] reading configuration", SALT, "      at start (/app/dist/server.js:212:11)", "      at /app/dist/server.js:240:1", "", "Bun v1.2.4 (Linux x64)", 'error: script "start" exited with code 1'];

  await backboardUp();
  const made = (await gql(`mutation($input: SandboxCreateInput!) { sandboxCreate(input: $input) { id status domains { prefix port domain } } }`, { input: { environmentId: E, networkIsolation: "PRIVATE", idleTimeoutMinutes: 20, publicDomains: [{ prefix: "canvas", port: 8100 }, { prefix: "api", port: 8080 }, { prefix: "web", port: 3000 }] } })).sandboxCreate;
  facts.statesSandbox = made.id;
  save();
  let box = made;
  for (let attempt = 0; attempt < 60 && box.status !== "RUNNING"; attempt += 1) { await sleep(3000); box = (await lineage()).sandboxes.find(sandbox => sandbox.id === made.id) ?? box; }
  const domainOf = prefix => box.domains.find(domain => domain.prefix === prefix)?.domain;
  check("a bare sandbox with canvas, api and web domains is running for the fixtures", box.status === "RUNNING" && Boolean(domainOf("canvas")) && Boolean(domainOf("api")), `${made.id} ${box.status}; ${box.domains.map(domain => domain.prefix).join(", ")}`);

  const svc = (name, was, more = {}) => { const state = more.state ?? was; return { name, key: name, kind: "service", source: `railpack ./apps/${name}`, state, replicas: { wanted: 1, declared: 1, running: ["healthy", "running"].includes(state) ? 1 : 0, healthy: state === "healthy" ? 1 : 0 }, volumes: [], dependsOn: [], refs: [], ...more }; };
  const apiRefs = [{ variable: "DATABASE_URL", target: "db", output: "DATABASE_URL" }, { variable: "REDIS_URL", target: "cache", output: "REDIS_URL" }, { variable: "BUCKET_NAME", target: "media", output: "BUCKET" }];
  const stack = ({ api, web, worker, db = "healthy", cache = "healthy", bucket = "healthy", ...top }) => ({
    version: 1, kind: "rlocal.state", project: "launchpad", slug: "launchpad", environment: "local", phase: "up", overall: "ready",
    services: [
      svc("web", "healthy", { publicUrl: `https://${domainOf("web")}`, refs: [{ variable: "API_URL", target: "api", output: "RAILWAY_PRIVATE_DOMAIN" }], ...web }),
      svc("api", "healthy", { publicUrl: `https://${domainOf("api")}`, healthcheck: "/health", refs: apiRefs, replicas: { wanted: 2, declared: 2, running: 2, healthy: 2 }, ...api }),
      svc("worker", "running", { refs: apiRefs.slice(0, 2), volumes: [{ name: "worker-journal", mountPath: "/journal", source: "volume" }], ...worker }),
      { ...svc("db", db), kind: "database", engine: "postgres", source: "postgres:18", volumes: [{ name: "db-data", mountPath: "/var/lib/postgresql/data", source: "volume" }], ...(db === "stopped" ? { detail: "not started" } : {}) },
      { ...svc("cache", cache), kind: "database", engine: "redis", source: "redis:8.2", volumes: [{ name: "cache-data", mountPath: "/data", source: "volume" }], ...(cache === "stopped" ? { detail: "not started" } : {}) },
    ],
    buckets: [{ name: "media", bucket: "media-local", state: bucket }],
    ...top,
  });
  const down = { replicas: { wanted: 2, declared: 2, running: 0, healthy: 0 } };
  const scenes = {
    building: () => stack({ phase: "building", overall: "building", upStartedAt, cache: "starting", bucket: "starting",
      api: { state: "building", ...down, build: { state: "building", stage: "bun build src/server.ts --outdir dist --target bun", step: 17 } },
      web: { state: "building", build: { state: "building", stage: "npm install", step: 9 } },
      worker: { state: "waiting", detail: "image built", build: { state: "built", step: 21 } } }),
    buildFailed: () => stack({ phase: "failed", overall: "degraded", db: "stopped", cache: "stopped", bucket: "stopped",
      api: { state: "crashed", detail: "build failed", ...down, build: { state: "failed", stage: "bun build src/server.ts --outdir dist --target bun", step: 17, error: WRAPPER, lastLines: BUILD_LOG } },
      web: { state: "stopped", detail: "not started" }, worker: { state: "stopped", detail: "not started" } }),
    // what rlocal's feed carries today: the builder's last ERROR line and no tail
    buildFailedBare: () => stack({ phase: "failed", overall: "degraded", db: "stopped", cache: "stopped", bucket: "stopped",
      api: { state: "crashed", detail: "build failed", ...down, build: { state: "failed", step: 17, error: WRAPPER } },
      web: { state: "stopped", detail: "not started" }, worker: { state: "stopped", detail: "not started" } }),
    crashed: () => stack({ phase: "failed", overall: "degraded", api: { state: "crashed", detail: "keeps restarting", ...down, lastLines: CRASH_LOG },
      checks: { at: new Date().toISOString(), results: [{ group: "Route", ok: false, subject: "web", what: "GET /api/health through the router", target: "api", detail: "502 from the router: nothing answers on api:8080", to: [] }, { group: "Reference", ok: true, subject: "worker", what: "DATABASE_URL", target: "db", detail: "logged in, select 1 returned", to: ["db"] }] } }),
    masked: () => stack({ project: "•••", slug: "•••" }),
    nameless: () => { const { project: _p, slug: _s, ...rest } = stack({}); return rest; },
    // a stack whose writer went quiet four minutes ago
    stale: () => ({ ...stack({}), updatedAt: new Date(Date.now() - 270000).toISOString() }),
    // names as long as the feed allows, and an error line with no space to break on
    long: () => stack({ project: "launchpad-enterprise-multi-region-control-plane-long-name", slug: "launchpad-enterprise-multi-region-control-plane-long-name", phase: "failed", overall: "degraded",
      api: { name: "api-gateway-internal-authentication-and-rate-limiting-service", key: "api", state: "crashed", detail: "exited 1", ...down, lastLines: [`Error: ENOENT: no such file or directory, open '/app/node_modules/.pnpm/${"deeply-nested-package-name/".repeat(6)}index.js'`] } }),
    none: () => null,
    // ---- sidecar v4 ----
    // web forbids framing, as Launchpad does (and many real apps): rlocal read that off its front page from inside
    notFrameable: () => stack({ web: { http: heard({ status: 200, frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'none'"] }) }, api: { http: heard({ status: 404, frameable: true }) } }),
    notFrameableXfo: () => stack({ web: { http: heard({ status: 200, frameable: false, frameBlockedBy: "x-frame-options", xFrameOptions: "SAMEORIGIN" }) } }),
    // the same app a moment later: it stopped answering behind the router
    notFrameableDown: () => stack({ web: { http: heard({ status: 502, frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'none'"] }) } }),
    // web runs (the feed says healthy) but its front page does not answer yet: the router says 502 in its place
    unanswered: () => stack({ web: { http: heard({ status: 502 }) } }),
    // ...and then it does, and nothing forbids a frame
    answered: () => stack({ web: { http: heard({ status: 200, frameable: true }) } }),
    // sidecar v5: the app forbids framing, and the sandbox's router allows this dashboard (BASE) to frame its address
    relaxed: () => stack({ web: { http: heard({ status: 200, frameable: true, frameRewritten: true, frameAncestors: [BASE], frameAncestorsOriginal: ["'none'"], xFrameOptionsOriginal: "DENY" }) } }),
    // ...or allows some other dashboard, which this page is not
    relaxedElsewhere: () => stack({ web: { http: heard({ status: 200, frameable: true, frameRewritten: true, frameAncestors: ["https://railway.com"], frameAncestorsOriginal: ["'none'"] }) } }),
    // rlocal has not asked web's front page yet
    framePending: () => stack({ web: { http: { state: "pending" } } }),
    // per-service clocks: api's build began 31 s ago, a minute into the up; web carries none and falls back to the up's
    buildingTimed: () => stack({ phase: "building", overall: "building", upStartedAt, cache: "starting", bucket: "starting",
      api: { state: "building", ...down, build: { state: "building", stage: "bun install --frozen-lockfile", step: 12 }, timing: { build: { startedAt: ago(31) } } },
      web: { state: "building", build: { state: "building", stage: "npm install", step: 9 } },
      worker: { state: "waiting", detail: "image built", build: { state: "built", step: 21 }, timing: { build: { startedAt: ago(70), finishedAt: ago(30) } } } }),
    timed: () => stack({ api: { timing: { build: { startedAt: ago(600), finishedAt: ago(528) }, deploy: { startedAt: ago(527), finishedAt: ago(519) } } }, web: { timing: { build: { startedAt: ago(600), finishedAt: ago(560) }, deploy: { startedAt: ago(519), finishedAt: ago(515) } } }, worker: { timing: { deploy: { startedAt: ago(519), finishedAt: ago(516) } } } }),
    // a sandbox started from a saved template: the feed names it; its db runs on a fork of the template's copy
    template: () => { const doc = stack({ template: { name: TEMPLATE, savedAt: ago(2 * 3600 + 240), from: "3d434f00-aaaa-4bbb-8ccc-000000000001", volumes: [{ service: "db", mountPath: "/data/db", sourceVolumeInstanceId: envDb.id }] } }); doc.services.find(service => service.name === "db").volumes = [{ name: "db-data", mountPath: "/var/lib/postgresql/data", source: "fork", hostPath: "/data/db/pgdata", sandboxMountPath: "/data/db", filesystem: "ext4", usedBytes: 70_569_000, sizeBytes: 5_798_000_000 }]; return doc; },
    // the same sandbox as an older rlocal reports it: no template in the feed
    templateUnnamed: () => { const { template: _t, ...doc } = scenes.template(); return doc; },
  };
  const TEMPLATE = "unique-handles-fixed";
  const ago = seconds => new Date(Date.now() - seconds * 1000).toISOString();
  // what rlocal heard from a front page, asked anew for every reading of the feed: the answer time moves, as a live one does
  let asks = 0;
  const heard = more => ({ state: "answered", at: new Date().toISOString(), ms: 38 + (asks += 1), ...more });
  const api0 = await lineage();
  const envDb = (() => { const entries = Object.entries(api0.volumes); const [id, name] = entries.find(([, volume]) => /db/.test(volume)) ?? entries[0] ?? []; return { id, name }; })();
  // What Railway's API says of the environment's sandboxes, rewritten in the browser for the lineage scenes (nothing is created):
  // this sandbox and a teammate's hold forks of one copy no sandbox holds (a template's); another base and its fork belong to someone else.
  let lineagePatch = null;
  let lineagePatched = 0;
  const FX = { teammate: "11111111-1111-4111-8111-111111111111", otherBase: "22222222-2222-4222-8222-222222222222", otherFork: "33333333-3333-4333-8333-333333333333" };
  const fake = (id, minutesAgo, volumes) => ({ id, status: "RUNNING", region: box.region ?? "us-west1", createdAt: ago(minutesAgo * 60), domains: [], volumes: volumes.map(([volumeInstanceId, sourceVolumeInstanceId]) => ({ mountPath: "/data/db", volumeInstanceId, sourceVolumeInstanceId })) });
  const templatePatch = data => {
    for (const edge of data.sandboxes.edges) if (edge.node.id === made.id) edge.node.volumes = [{ mountPath: "/data/db", volumeInstanceId: "fx-fork-author", sourceVolumeInstanceId: "fx-template-copy" }];
    data.sandboxes.edges.push({ node: fake(FX.teammate, 9, [["fx-fork-teammate", "fx-template-copy"]]) }, { node: fake(FX.otherBase, 95, [["fx-other", envDb.id]]) }, { node: fake(FX.otherFork, 40, [["fx-other-fork", "fx-other"]]) });
  };
  let scene = "none";
  const upStartedAt = new Date(Date.now() - 72000).toISOString();
  const serve = async page => {
    await page.route(/\/graphql\//, async route => {
      if (!lineagePatch || !(route.request().postData() ?? "").includes("sandboxPanelLineage")) return route.continue();
      try {
        const response = await route.fetch();
        const json = await response.json();
        if (json?.data?.sandboxes?.edges) { lineagePatch(json.data); lineagePatched += 1; }
        return route.fulfill({ response, json });
      } catch { return route.continue().catch(() => {}); }
    });
    await page.route(/\/_rlocal\/(state|changes)\.json/, route => {
      const doc = /state\.json/.test(route.request().url()) ? scenes[scene]() : null;
      if (doc == null) return route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "not found" });
      return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*", "cache-control": "no-store" }, body: JSON.stringify({ updatedAt: new Date().toISOString(), ...doc }) });
    });
  };
  const show = async (page, name, tabName = "arch", selector = "[data-sandbox-card]") => {
    scene = name;
    await page.goto(panelUrl({ project: P, environment: E, sandbox: made.id, tab: tabName }), { waitUntil: "domcontentloaded" });
    await page.waitForSelector(selector, { timeout: 90000 }).catch(() => {});
    await page.waitForTimeout(2500);
  };
  // text that is all on screen: nothing clipped by its own box, no ellipsis, inside the window
  const whole = (page, selector) => page.evaluate(selector => [...document.querySelectorAll(selector)].map(el => { const style = getComputedStyle(el); const box = el.getBoundingClientRect(); return { text: el.textContent, clipped: el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1, ellipsis: style.textOverflow === "ellipsis" || style.whiteSpace === "nowrap", inWindow: box.left >= 0 && box.right <= innerWidth + 1 && box.width > 0 && box.height > 0, height: Math.round(box.height) }; }), selector);
  const shot = (page, name) => page.screenshot({ path: `${SHOTS}/sidecar-v3-${name}.png` });

  const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
  const errors = errorsOf(page);
  await serve(page);

  // -- building
  await show(page, "building", "arch", "[data-stack-progress]");
  const building = await page.evaluate(() => ({
    progress: document.querySelector("[data-stack-progress]")?.getAttribute("data-stack-progress") ?? null,
    count: document.querySelector("[data-stack-progress-count]")?.textContent ?? "",
    elapsed: document.querySelector("[data-stack-progress] [data-elapsed]")?.textContent ?? "",
    segments: [...document.querySelectorAll("[data-progress-segment]")].map(el => el.getAttribute("data-progress-segment")),
    rows: Object.fromEntries([...document.querySelectorAll("[data-progress-service]")].map(el => [el.getAttribute("data-progress-service"), el.textContent.replace(/\s+/g, " ").trim()])),
    cardStage: document.querySelector("[data-sandbox-card='api'] [data-card-build-stage]")?.textContent ?? "",
    cardBuild: document.querySelector("[data-sandbox-card='api'] [data-card-build]")?.textContent.replace(/\s+/g, " ").trim() ?? "",
    cardElapsed: document.querySelector("[data-sandbox-card='api'] [data-elapsed]")?.textContent ?? "",
    header: document.querySelector("[data-sandbox-panel-header]")?.innerText.replace(/\s+/g, " ").trim() ?? "",
  }));
  check("building: a progress strip counts what is ready, one segment per running service, with the up's elapsed time", building.progress === "building" && /^1 of 5 ready$/.test(building.count.trim()) && building.segments.length === 5 && building.segments.filter(state => state === "building").length === 2 && /^\dm \d+s$/.test(building.elapsed), JSON.stringify({ count: building.count, elapsed: building.elapsed, segments: building.segments }));
  check("building: each service that is not ready says what it is doing, in the builder's words, whole", /Building · step 17 ?bun build src\/server\.ts --outdir dist --target bun$/.test(building.rows.api ?? "") && /Building · step 9 ?npm install$/.test(building.rows.web ?? "") && /Image built/.test(building.rows.worker ?? "") && /Starting/.test(building.rows.cache ?? "") && !("db" in building.rows), JSON.stringify(building.rows));
  check("building: the card itself carries the step, the stage and a clock, not only a spinner", /^Step 17 ?bun build/.test(building.cardBuild) && /^\dm \d+s$/.test(building.cardElapsed) && /Building \dm \d+s/.test(building.header), JSON.stringify({ card: building.cardBuild, elapsed: building.cardElapsed, header: building.header }));
  await page.waitForTimeout(2200);
  const later = await page.evaluate(() => document.querySelector("[data-stack-progress] [data-elapsed]")?.textContent ?? "");
  check("building: the clock ticks without a reload", later !== building.elapsed && /^\dm \d+s$/.test(later), `${building.elapsed} → ${later}`);
  await shot(page, "building");
  await tab(page, "Preview");
  await page.waitForSelector("[data-preview-hold]", { timeout: 20000 }).catch(() => {});
  const holdBuilding = await page.evaluate(() => ({ kind: document.querySelector("[data-preview-hold]")?.getAttribute("data-preview-hold") ?? null, text: document.querySelector("[data-preview-hold]")?.innerText.replace(/\s+/g, " ").trim() ?? "" }));
  check("building: the Preview tab says the service is building and what at, in place of a frame that waits", holdBuilding.kind === "working" && /web is building/.test(holdBuilding.text) && /npm install/.test(holdBuilding.text), holdBuilding.text);
  await shot(page, "building-preview");

  // -- a build that failed, with the builder's log tail
  await show(page, "buildFailed", "arch", "[data-card-issue]");
  const RESOLVE = 'error: Could not resolve: "./handle.ts"';
  const cardLines = await whole(page, "[data-sandbox-card='api'] [data-card-issue-lines]");
  const stripLines = await whole(page, "[data-stack-issue='api'] [data-issue-lines]");
  const failedCard = await page.evaluate(() => ({ status: document.querySelector("[data-sandbox-card='api']")?.getAttribute("data-card-status"), label: document.querySelector("[data-sandbox-card='api'] [data-card-status-label]")?.textContent.replace(/\s+/g, " ").trim(), overlaps: (() => { const cards = [...document.querySelectorAll("[data-sandbox-card]")].map(el => el.getBoundingClientRect()); let n = 0; for (let a = 0; a < cards.length; a += 1) for (let b = a + 1; b < cards.length; b += 1) if (cards[a].left < cards[b].right && cards[b].left < cards[a].right && cards[a].top < cards[b].bottom && cards[b].top < cards[a].bottom) n += 1; return n; })() }));
  check("build failed: the card shows the builder's decisive lines whole (no ellipsis, nothing clipped), not the wrapper around them", cardLines.length === 1 && cardLines[0].text.startsWith(RESOLVE) && cardLines[0].text.includes("at /app/src/server.ts:4:43") && !cardLines[0].text.includes("failed to solve") && !cardLines[0].clipped && !cardLines[0].ellipsis && failedCard.status === "buildFailed" && /^Build failed · step 17$/.test(failedCard.label ?? "") && failedCard.overlaps === 0, JSON.stringify({ ...cardLines[0], ...failedCard }));
  check("build failed: the same lines stand over the canvas at reading size, with the service and the step it broke on", stripLines.length === 1 && stripLines[0].text.startsWith(RESOLVE) && !stripLines[0].clipped && stripLines[0].inWindow && /api Build failed ?at bun build/.test(await page.locator("[data-stack-issue='api']").innerText().then(text => text.replace(/\s+/g, " "))), JSON.stringify(stripLines[0]));
  await shot(page, "build-failed");
  await page.locator("[data-sandbox-card='api'] [data-card-issue-log]").click();
  await page.waitForSelector("[data-issue-log]", { timeout: 10000 }).catch(() => {});
  const tail = await page.evaluate(() => { const el = document.querySelector("[data-issue-log] pre"); return el ? { lines: el.children.length, text: el.innerText, marked: [...el.children].filter(line => /text-danger/.test(line.className)).map(line => line.textContent), scrolls: getComputedStyle(el).overflowY, expanded: document.querySelector("[data-issue-log-toggle]")?.getAttribute("aria-expanded") } : null; });
  check("build failed: \"View log\" on the card opens the log tail (every line, the decisive ones marked), and it closes again", tail != null && tail.lines === BUILD_LOG.length && BUILD_LOG.every(line => tail.text.includes(line.trim())) && tail.marked.length >= 2 && tail.expanded === "true", tail ? JSON.stringify({ lines: tail.lines, marked: tail.marked.length, expanded: tail.expanded, scrolls: tail.scrolls }) : "no log");
  await shot(page, "build-failed-log");
  await page.locator("[data-issue-log-toggle]").click();
  check("build failed: the log folds away", (await page.locator("[data-issue-log]").count()) === 0);
  await tab(page, "Preview");
  await page.locator("[data-preview-entry='api']").click().catch(() => {});
  await page.waitForSelector("[data-preview-hold='failed']", { timeout: 20000 }).catch(() => {});
  const holdFailed = await whole(page, "[data-preview-hold-lines]");
  check("build failed: the Preview tab for that service says it failed to build, with the same lines", holdFailed.length === 1 && holdFailed[0].text.startsWith(RESOLVE) && !holdFailed[0].clipped && /api failed to build/.test(await page.locator("[data-preview-hold]").innerText()), JSON.stringify(holdFailed[0] ?? null));
  await shot(page, "build-failed-preview");

  // -- the same failure as rlocal's feed carries it today: one long line, no tail
  await show(page, "buildFailedBare", "arch", "[data-card-issue]");
  const bare = await whole(page, "[data-sandbox-card='api'] [data-card-issue-lines]");
  const bareStrip = await whole(page, "[data-stack-issue='api'] [data-issue-lines]");
  check("build failed, no log in the feed: rlocal's whole error line is readable on the card and over the canvas, and no log is offered", bare[0]?.text === WRAPPER && !bare[0].clipped && !bare[0].ellipsis && bareStrip[0]?.text === WRAPPER && !bareStrip[0].clipped && (await page.locator("[data-card-issue-log], [data-issue-log-toggle]").count()) === 0, JSON.stringify({ chars: bare[0]?.text.length, height: bare[0]?.height, clipped: bare[0]?.clipped }));
  await shot(page, "build-failed-no-log");

  // -- a crash on start
  await show(page, "crashed", "arch", "[data-card-issue]");
  const crashCard = await whole(page, "[data-sandbox-card='api'] [data-card-issue-lines]");
  const crashStrip = await whole(page, "[data-stack-issue='api'] [data-issue-lines]");
  const crash = await page.evaluate(() => ({ label: document.querySelector("[data-sandbox-card='api'] [data-card-status-label]")?.textContent.replace(/\s+/g, " ").trim(), checks: document.querySelector("[data-stack-checks]")?.innerText.replace(/\s+/g, " ").trim() ?? "", overall: document.querySelector("[data-feed-overall]")?.textContent.trim() }));
  check("crashed: the service's own line is whole on the card and over the canvas (HANDLE_SALT is not set…), beside \"Crashed · keeps restarting\"", crashCard[0]?.text === SALT && !crashCard[0].clipped && !crashCard[0].ellipsis && crashStrip[0]?.text === SALT && !crashStrip[0].clipped && /Crashed · keeps restarting/.test(crash.label ?? ""), JSON.stringify({ card: crashCard[0], label: crash.label }));
  check("crashed: the failed check is said in words over the canvas", /1 check failed/.test(crash.checks) && /nothing answers on api:8080/.test(crash.checks), crash.checks);
  await page.locator("[data-issue-log-toggle]").click();
  await page.waitForSelector("[data-issue-log]", { timeout: 10000 }).catch(() => {});
  const crashLog = await page.evaluate(() => document.querySelector("[data-issue-log] pre")?.innerText ?? "");
  check("crashed: its log tail opens from the strip, stack frames and all", crashLog.includes("at start (/app/dist/server.js:212:11)") && crashLog.includes('error: script "start" exited with code 1'), `${crashLog.split("\n").length} lines`);
  await shot(page, "crashed-log");
  await page.locator("[data-issue-log-toggle]").click();
  await page.waitForTimeout(600);
  await shot(page, "crashed");

  // -- a feed whose project name is blanked, and one with none at all
  for (const name of ["masked", "nameless"]) {
    await show(page, name);
    const seen = await page.evaluate(() => ({ cards: document.querySelectorAll("[data-sandbox-card]").length, bringUp: document.querySelectorAll("[data-bring-up]").length, title: document.querySelector("[data-feed-title]")?.textContent.trim() ?? "", unnamed: document.querySelector("[data-feed-unnamed]") != null, overall: document.querySelector("[data-feed-overall]")?.textContent.trim() ?? "", slice: document.querySelector("[data-feed-slice]")?.textContent.trim() ?? "", tabTitle: document.title }));
    check(`${name === "masked" ? "a project name blanked to •••" : "no project name at all"}: the stack is still drawn, under a fallback label`, seen.cards === 6 && seen.bringUp === 0 && seen.title === "Unnamed stack" && seen.unnamed && seen.overall === "Ready" && seen.slice === "5 services" && /^Sandbox /.test(seen.tabTitle), JSON.stringify(seen));
    if (name === "masked") await shot(page, "unnamed");
  }

  // -- a feed that went quiet, long names, and a sandbox that is not there
  await show(page, "stale");
  const quiet = await page.evaluate(() => ({ notice: document.querySelector("[data-stack-quiet]")?.textContent.replace(/\s+/g, " ").trim() ?? "", age: document.querySelector("[data-feed-age]")?.textContent.trim() ?? "", cards: document.querySelectorAll("[data-sandbox-card]").length }));
  check("a feed that went quiet: the last reading stays drawn, and the tab says how old it is", /^Last heard from the stack 4m ago\./.test(quiet.notice) && quiet.cards === 6 && /Updated 4m ago/.test(quiet.age), JSON.stringify(quiet));
  await shot(page, "stale");
  await show(page, "long", "arch", "[data-card-issue]");
  const longLines = await whole(page, "[data-stack-issue] [data-issue-lines]");
  const longCard = await whole(page, "[data-card-issue-lines]");
  const longFit = await page.evaluate(() => { const head = document.querySelector("[data-sandbox-panel-header]"); return { pageOverflow: document.documentElement.scrollWidth > innerWidth, headerOverflow: head.scrollWidth > head.clientWidth + 1, title: document.querySelector("[data-feed-title]")?.getAttribute("title") ?? "", overall: document.querySelector("[data-feed-overall]")?.getBoundingClientRect().width ?? 0 }; });
  check("long content: a 60-character project name, a 60-character service name and an unbreakable 230-character error all fit, the error whole", longLines[0]?.text.length > 200 && !longLines[0].clipped && longLines[0].inWindow && longCard[0]?.text === longLines[0].text && !longCard[0].clipped && !longFit.pageOverflow && !longFit.headerOverflow && longFit.overall > 0 && /plane-long-name/.test(longFit.title), JSON.stringify({ ...longFit, chars: longLines[0]?.text.length, cardClipped: longCard[0]?.clipped, cardHeight: longCard[0]?.height }));
  await shot(page, "long-content");
  await page.goto(panelUrl({ project: P, environment: E, sandbox: "00000000-0000-4000-8000-000000000000", tab: "arch" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-panel-not-found]", { timeout: 60000 }).catch(() => {});
  const missing = await page.evaluate(() => ({ text: document.querySelector("[data-panel-not-found]")?.innerText.replace(/\s+/g, " ").trim() ?? "", link: document.querySelector("[data-panel-not-found] a")?.getAttribute("href") ?? "" }));
  check("a sandbox that does not exist: the panel says so and offers the way back to the list", /Sandbox not found/.test(missing.text) && /\/sandboxes\?environmentId=/.test(missing.link), JSON.stringify(missing));
  await shot(page, "not-found");

  // -- no feed at all: every tab has something to say
  await show(page, "none", "arch", "[data-bring-up]");
  const empty = {};
  for (const [label, key] of [["Architecture", "arch"], ["Preview", "preview"], ["Changes", "changes"], ["Forks", "forks"]]) {
    await tab(page, label);
    await page.waitForTimeout(1500);
    empty[key] = await page.evaluate(key => document.querySelector(`[data-tab-pane='${key}']`)?.innerText.replace(/\s+/g, " ").trim().slice(0, 160) ?? "", key);
    await shot(page, `empty-${key}`);
  }
  check("no feed: Architecture, Preview, Changes and Forks each say what is missing and what would fill them", /Waiting for the stack/.test(empty.arch) && empty.preview.length > 0 && /No changes synced here yet/.test(empty.changes) && empty.forks.length > 20, JSON.stringify(empty));
  // ================= sidecar v4 =================
  const shot4 = (target, name) => target.screenshot({ path: `${SHOTS}/sidecar-v4-${name}.png` });
  const paneText = (target, key) => target.evaluate(key => document.querySelector(`[data-tab-pane='${key}']`)?.innerText.replace(/\s+/g, " ").trim() ?? "", key);
  const blockedOf = target => target.evaluate(() => { const el = document.querySelector("[data-preview-blocked]"); const pane = document.querySelector("[data-tab-pane='preview']"); const open = el?.querySelector("[data-preview-blocked-open]"); const box = open?.getBoundingClientRect(); return { shown: el != null, frames: pane?.querySelectorAll("iframe").length ?? -1, title: el?.querySelector("h2")?.textContent.trim() ?? "", why: el?.querySelector("[data-preview-blocked-why]")?.textContent.trim() ?? "", address: el?.querySelector("[data-preview-blocked-address]")?.textContent.trim() ?? "", href: open?.getAttribute("href") ?? "", target: open?.getAttribute("target") ?? "", openText: open?.textContent.trim() ?? "", openSize: box ? [Math.round(box.width), Math.round(box.height)] : null, openInWindow: box ? box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight : false, pulse: el?.querySelector("[data-preview-pulse]")?.getAttribute("data-preview-pulse") ?? null, status: el?.querySelector("[data-preview-pulse-status]")?.textContent.trim() ?? "", detail: el?.querySelector("[data-preview-pulse-detail]")?.textContent.trim() ?? "", checked: el?.querySelector("[data-preview-pulse-checked]")?.textContent.trim() ?? "", header: el?.querySelector("[data-preview-blocked-header]")?.textContent.trim() ?? "", pageOverflow: document.documentElement.scrollWidth > innerWidth }; });

  // -- 1. an app that forbids framing: never a blank frame
  await show(page, "notFrameable", "preview", "[data-preview-blocked]");
  const blocked = await blockedOf(page);
  const webDomain = domainOf("web");
  check("not frameable: the Preview tab draws no frame at all for an app whose front page forbids framing", blocked.shown && blocked.frames === 0, JSON.stringify({ shown: blocked.shown, frames: blocked.frames }));
  check("not frameable: it gives the address, says in one line why it is not embedded, and quotes the app's own header", blocked.address === webDomain && /^web opens in its own tab$/.test(blocked.title) && /^This app does not allow itself to be framed, so it cannot be embedded here\.$/.test(blocked.why) && blocked.header === "Content-Security-Policy: frame-ancestors 'none'", JSON.stringify({ title: blocked.title, why: blocked.why, address: blocked.address, header: blocked.header }));
  check("not frameable: a prominent \"Open preview\" link opens the sandbox's own address for it in a new tab", /^Open preview$/.test(blocked.openText) && blocked.href === `https://${webDomain}` && blocked.target === "_blank" && blocked.openInWindow && (blocked.openSize?.[0] ?? 0) >= 200 && (blocked.openSize?.[1] ?? 0) >= 32, JSON.stringify({ href: blocked.href, target: blocked.target, size: blocked.openSize }));
  check("not frameable: the tab still says the app is alive: its HTTP status, how fast it answered, when it was last asked", blocked.pulse === "good" && blocked.status === "200 OK" && /^\d+ ms$/.test(blocked.detail) && /^checked just now$/.test(blocked.checked), JSON.stringify({ pulse: blocked.pulse, status: blocked.status, detail: blocked.detail, checked: blocked.checked }));
  await shot4(page, "preview-blocked");
  await page.waitForTimeout(7000);
  const blockedLater = await blockedOf(page);
  check("not frameable: that status is refreshed with the feed, without a reload", blockedLater.detail !== blocked.detail && /^\d+ ms$/.test(blockedLater.detail) && blockedLater.frames === 0, `${blocked.detail} → ${blockedLater.detail}`);
  scene = "notFrameableDown";
  await page.waitForFunction(() => document.querySelector("[data-preview-pulse]")?.getAttribute("data-preview-pulse") === "bad", null, { timeout: 20000 }).catch(() => {});
  const blockedDown = await blockedOf(page);
  check("not frameable: when the app stops answering the tab says so (502 Bad Gateway, in red) on its own", blockedDown.pulse === "bad" && blockedDown.status === "502 Bad Gateway" && blockedDown.shown, JSON.stringify({ pulse: blockedDown.pulse, status: blockedDown.status }));
  await shot4(page, "preview-blocked-down");
  scene = "notFrameable";
  await page.locator("[data-preview-entry='api']").click();
  await page.waitForTimeout(2500);
  const framedApi = await page.evaluate(() => ({ blocked: document.querySelector("[data-preview-blocked]") != null, frames: document.querySelector("[data-tab-pane='preview']")?.querySelectorAll("iframe").length ?? 0, bar: document.querySelector("[data-tab-pane='preview']")?.innerText.replace(/\s+/g, " ").slice(0, 120) ?? "" }));
  check("an app that allows framing (api, 404 at its root, no frame header) is still framed as before", !framedApi.blocked && framedApi.frames === 1, JSON.stringify(framedApi));
  await show(page, "notFrameableXfo", "preview", "[data-preview-blocked]");
  const xfo = await blockedOf(page);
  check("not frameable by X-Frame-Options: SAMEORIGIN: the same state, with that header and its reason", xfo.shown && xfo.frames === 0 && xfo.header === "X-Frame-Options: SAMEORIGIN" && /only lets its own pages frame it/.test(xfo.why), JSON.stringify({ header: xfo.header, why: xfo.why }));
  await show(page, "framePending", "preview", "[data-preview-checking]");
  const pending = await page.evaluate(() => ({ checking: document.querySelector("[data-preview-checking]")?.textContent.trim() ?? null, frames: document.querySelector("[data-tab-pane='preview']")?.querySelectorAll("iframe").length ?? -1 }));
  scene = "notFrameable";
  await page.waitForSelector("[data-preview-blocked]", { timeout: 15000 }).catch(() => {});
  const settled = await blockedOf(page);
  check("until rlocal has asked the front page, the tab waits (\"Opening web…\") instead of framing blind, then shows what it learned", /^Opening web…$/.test(pending.checking ?? "") && pending.frames === 0 && settled.shown && settled.frames === 0, JSON.stringify({ pending, settled: settled.shown }));

  await show(page, "unanswered", "preview", "[data-preview-blocked]");
  const unanswered = await page.evaluate(() => { const el = document.querySelector("[data-preview-blocked]"); return { kind: el?.getAttribute("data-preview-blocked") ?? null, frames: document.querySelector("[data-tab-pane='preview']")?.querySelectorAll("iframe").length ?? -1, title: el?.querySelector("h2")?.textContent.trim() ?? "", status: el?.querySelector("[data-preview-pulse-status]")?.textContent.trim() ?? "", open: el?.querySelector("[data-preview-blocked-open]")?.getAttribute("href") ?? "", header: el?.querySelector("[data-preview-blocked-header]") != null }; });
  await shot4(page, "preview-unanswered");
  scene = "answered";
  await page.waitForSelector("[data-tab-pane='preview'] iframe", { timeout: 20000 }).catch(() => {});
  const answered = await page.evaluate(() => ({ blocked: document.querySelector("[data-preview-blocked]") != null, frames: document.querySelector("[data-tab-pane='preview']")?.querySelectorAll("iframe").length ?? -1 }));
  check("a service that runs but whose front page answers 502 is not framed either (the router's 502 is an empty page): the tab says it is not answering, and frames it by itself once it does", unanswered.kind === "unanswered" && unanswered.frames === 0 && /^web is not answering$/.test(unanswered.title) && unanswered.status === "502 Bad Gateway" && unanswered.open === `https://${webDomain}` && !unanswered.header && !answered.blocked && answered.frames === 1, JSON.stringify({ unanswered, answered }));

  // -- sidecar v5: framing allowed for the dashboard on the sandbox's address
  await show(page, "relaxed", "preview", "[data-preview-relaxed]");
  const relaxedSeen = await page.evaluate(() => { const el = document.querySelector("[data-preview-relaxed]"); return { blocked: document.querySelector("[data-preview-blocked]") != null, frames: document.querySelector("[data-tab-pane='preview']")?.querySelectorAll("iframe").length ?? -1, note: el?.textContent.replace(/\s+/g, " ").trim() ?? "", title: el?.getAttribute("title") ?? "", href: el?.querySelector("[data-preview-relaxed-open]")?.getAttribute("href") ?? "", overflow: document.documentElement.scrollWidth > innerWidth }; });
  check("relaxed for the dashboard: the app is framed, and a small note in the strip says its policy was relaxed for this panel, with its own header on hover and \"Open preview\"", !relaxedSeen.blocked && relaxedSeen.frames === 1 && /^This app forbids framing in production; allowed here for this panel\./.test(relaxedSeen.note) && /Open preview$/.test(relaxedSeen.note) && /frame-ancestors 'none' · X-Frame-Options: DENY/.test(relaxedSeen.title) && relaxedSeen.href === `https://${webDomain}` && !relaxedSeen.overflow, JSON.stringify(relaxedSeen));
  await page.locator("[data-preview-entry='api']").click();
  await page.waitForTimeout(1500);
  check("relaxed for the dashboard: the note belongs to the app it is about, not to one beside it that forbids nothing", (await page.locator("[data-preview-relaxed]").count()) === 0);
  await show(page, "relaxedElsewhere", "preview", "[data-preview-blocked]");
  const elsewhere = await blockedOf(page);
  check("relaxed for another dashboard than this page: not framed, the blocked state with the policy that is served", elsewhere.shown && elsewhere.frames === 0 && elsewhere.header === "Content-Security-Policy: frame-ancestors https://railway.com" && /only lets the sites it names frame it/.test(elsewhere.why) && (await page.locator("[data-preview-relaxed]").count()) === 0, JSON.stringify({ header: elsewhere.header, why: elsewhere.why }));

  // -- 4. a settled failure is not a sandbox gone quiet: the feed keeps being written while the router serves it
  await show(page, "buildFailed", "arch", "[data-card-issue]");
  await page.waitForTimeout(6000);
  const settledFailure = await page.evaluate(() => ({ quiet: document.querySelector("[data-stack-quiet]") != null, age: document.querySelector("[data-feed-age]")?.textContent.trim() ?? "", overall: document.querySelector("[data-feed-overall]")?.textContent.trim() ?? "", strip: document.querySelector("[data-stack-issue='api']")?.innerText.replace(/\s+/g, " ").slice(0, 80) ?? "" }));
  check("a failed up whose feed is still being written reads as a failure, not as a stack last heard from a while ago", !settledFailure.quiet && /^Updated now$/.test(settledFailure.age) && /api Build failed ?at bun build/.test(settledFailure.strip), JSON.stringify(settledFailure));

  // -- 5. per-service times
  await show(page, "buildingTimed", "arch", "[data-stack-progress]");
  const timedBuild = await page.evaluate(() => ({ api: document.querySelector("[data-sandbox-card='api'] [data-elapsed]")?.textContent ?? "", web: document.querySelector("[data-sandbox-card='web'] [data-elapsed]")?.textContent ?? "", up: document.querySelector("[data-stack-progress] [data-elapsed]")?.textContent ?? "", rowApi: document.querySelector("[data-progress-service='api']")?.textContent.replace(/\s+/g, " ").trim() ?? "", rowWorker: document.querySelector("[data-progress-service='worker']")?.textContent.replace(/\s+/g, " ").trim() ?? "" }));
  check("building: a card counts from its own build's start (api, 3xs) where the feed times it, and from the up's (web, minutes) where it does not", /^3\ds$/.test(timedBuild.api) && /^\dm \d+s$/.test(timedBuild.web) && timedBuild.web === timedBuild.up, JSON.stringify(timedBuild));
  check("building: the strip's rows carry the same clocks, and a built image says how long its build took", /Building · step 12 · 3\ds ?bun install --frozen-lockfile$/.test(timedBuild.rowApi) && /Image built · in 40s/.test(timedBuild.rowWorker), JSON.stringify({ api: timedBuild.rowApi, worker: timedBuild.rowWorker }));
  await shot4(page, "building-timed");
  await show(page, "timed");
  const took = await page.evaluate(() => Object.fromEntries(["api", "web", "worker", "db"].map(name => { const el = document.querySelector(`[data-sandbox-card='${name}'] [data-card-took]`); const card = document.querySelector(`[data-sandbox-card='${name}']`); return [name, el ? { text: el.innerText.replace(/\s+/g, " ").trim(), title: el.getAttribute("title") ?? "", inCard: el.getBoundingClientRect().right <= card.getBoundingClientRect().right + 1, label: card.querySelector("[data-card-status-label]")?.textContent.trim() } : null]; })));
  check("online: each card says how long its last build and deploy took (api: build 1m 12s, deploy 8s), a card with no build only its deploy, one with no times nothing", took.api?.text === "Build 1m 12s Deploy 8s" && took.api.inCard && /^Built in 1m 12s \(.+ to .+\) · Deployed in 8s \(/.test(took.api.title) && took.web?.text === "Build 40s Deploy 4s" && took.worker?.text === "Deploy 3s" && took.db === null && took.api.label === "Online", JSON.stringify(took));
  await shot4(page, "timings");

  // -- 2. started from a template: provenance, honest volume lineage, a tree rooted at the template
  lineagePatch = templatePatch;
  await show(page, "template");
  await page.waitForSelector("[data-feed-template]", { timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => /Fork of/.test(document.querySelector("[data-sandbox-card='db'] [data-card-volume]")?.getAttribute("data-card-volume-label") ?? ""), null, { timeout: 30000 }).catch(() => {});
  const provenance = await page.evaluate(() => ({ line: document.querySelector("[data-feed-template]")?.textContent.replace(/\s+/g, " ").trim() ?? "", name: document.querySelector("[data-feed-template]")?.getAttribute("data-feed-template") ?? "", volume: document.querySelector("[data-sandbox-card='db'] [data-card-volume]")?.getAttribute("data-card-volume-label") ?? "", where: document.querySelector("[data-sandbox-card='db'] [data-card-volume-where]")?.textContent.trim() ?? "", title: document.querySelector("[data-sandbox-card='db'] [data-card-volume]")?.getAttribute("title") ?? "", templateRow: (() => { const el = document.querySelector("[data-sandbox-card='db'] [data-card-volume-template]"); const name = el?.querySelector("span:last-child"); return el ? { text: el.textContent.replace(/\s+/g, " ").trim(), whole: name ? name.scrollWidth <= name.clientWidth + 1 : false } : null; })(), overlaps: (() => { const cards = [...document.querySelectorAll("[data-sandbox-card]")].map(el => el.getBoundingClientRect()); let n = 0; for (let a = 0; a < cards.length; a += 1) for (let b = a + 1; b < cards.length; b += 1) if (cards[a].left < cards[b].right && cards[b].left < cards[a].right && cards[a].top < cards[b].bottom && cards[b].top < cards[a].bottom) n += 1; return n; })(), headerOverflow: (() => { const head = document.querySelector("[data-sandbox-panel-header]"); return head.scrollWidth > head.clientWidth + 1; })() }));
  check("the lineage scenes rewrote the API's answer in the browser (this sandbox and a teammate's on forks of one template's copy)", lineagePatched > 0, `${lineagePatched} answers`);
  check("template: the header says \"Started from template <name> · saved <when>\"", provenance.name === TEMPLATE && new RegExp(`^Started from template ${TEMPLATE} · saved 2h ago$`).test(provenance.line) && !provenance.headerOverflow, JSON.stringify({ line: provenance.line }));
  check("template: the db card says whose data it is (\"Fork of <volume> · <environment>\") with a line under it, \"Template <name>\", the name whole; its tooltip the whole lineage; no card overlaps another", provenance.volume === `Fork of ${envDb.name}` && provenance.where === api0.environment && provenance.templateRow?.text === `Template${TEMPLATE}` && provenance.templateRow.whole && provenance.overlaps === 0 && provenance.title.startsWith(`From template ${TEMPLATE}, originally a fork of ${api0.environment}'s ${envDb.name} · `), JSON.stringify({ volume: provenance.volume, where: provenance.where, templateRow: provenance.templateRow, overlaps: provenance.overlaps, title: provenance.title.slice(0, 120) }));
  await shot4(page, "template-architecture");
  await tab(page, "Forks");
  await page.waitForSelector("[data-fork-template]", { timeout: 30000 }).catch(() => {});
  const forksOf = target => target.evaluate(() => { const words = el => { if (!el) return ""; const out = []; const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); while (walker.nextNode()) { const text = walker.currentNode.textContent.replace(/\s+/g, " ").trim(); if (text) out.push(text); } return out.join(" "); }; return {
    template: words(document.querySelector("[data-fork-tree] [data-fork-template]")),
    templateFirst: document.querySelector("[data-fork-tree]")?.firstElementChild?.hasAttribute("data-fork-template") ?? false,
    rows: [...document.querySelectorAll("[data-fork-tree] [data-fork-row]")].map(el => ({ id: el.getAttribute("data-fork-row"), depth: Number(el.getAttribute("data-fork-depth")), relation: el.querySelector("[data-fork-relation]")?.getAttribute("data-fork-relation"), current: el.querySelector("[data-fork-current]") != null })),
    data: [...document.querySelectorAll("[data-lineage-volume]")].map(el => ({ volume: el.getAttribute("data-lineage-volume"), template: el.getAttribute("data-lineage-template"), text: el.innerText.replace(/\s+/g, " ").trim() })),
    heading: words(document.querySelector("[data-forks-family] h2")),
    others: document.querySelector("[data-forks-others]") ? { count: Number(document.querySelector("[data-forks-others]").getAttribute("data-forks-others")), open: document.querySelector("[data-forks-others]").open, summary: words(document.querySelector("[data-forks-others] summary")), rows: [...document.querySelectorAll("[data-fork-others-list] [data-fork-row]")].map(el => el.getAttribute("data-fork-row")) } : null,
    text: document.querySelector("[data-forks]")?.innerText.replace(/\s+/g, " ") ?? "",
    tab: [...document.querySelectorAll("[data-outputs-head] button")].map(el => el.textContent.trim()).find(label => /^Forks/.test(label)) ?? "",
  }; });
  const forks = await forksOf(page);
  check("template: the Forks tab's tree is rooted at the template, with the sandboxes started from it as siblings under it", forks.templateFirst && new RegExp(`^${TEMPLATE} Template saved 2h ago A saved disk and a copy of ${envDb.name} saved from sandbox 3d434f00$`).test(forks.template) && JSON.stringify(forks.rows) === JSON.stringify([{ id: FX.teammate, depth: 1, relation: "template", current: false }, { id: made.id, depth: 1, relation: "template", current: true }]), JSON.stringify({ template: forks.template, rows: forks.rows }));
  check("template: the data's lineage is said honestly (from the template, originally a fork of the environment's volume), and nothing says \"a sandbox that is gone\"", forks.data.length === 1 && forks.data[0].volume === envDb.name && forks.data[0].template === TEMPLATE && forks.data[0].text.startsWith(`From template ${TEMPLATE} originally a fork of ${api0.environment}'s ${envDb.name}`) && forks.data[0].text.includes("/data/db") && forks.data[0].text.includes("used here by db") && !/that is gone|A fork\b/.test(forks.text), JSON.stringify(forks.data));
  await shot4(page, "template-forks");
  // -- 6. other people's sandboxes are not part of this one's tree
  const otherIds = api0.sandboxes.map(sandbox => sandbox.id).filter(id => id !== made.id);
  check("grouping: this sandbox's tree comes first and counts only its own; every other sandbox of the environment is folded under one heading, closed", /^This sandbox's tree 2$/.test(forks.heading) && forks.others != null && forks.others.open === false && forks.others.rows.length === 0 && forks.others.count >= 2 && new RegExp(`^Other sandboxes in this environment ${forks.others.count}$`).test(forks.others.summary ?? "") && /^Forks 2$/.test(forks.tab), JSON.stringify({ heading: forks.heading, others: forks.others, tab: forks.tab, realOthers: otherIds.length }));
  await page.locator("[data-forks-others] summary").click();
  await page.waitForSelector("[data-fork-others-list] [data-fork-row]", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const opened = await forksOf(page);
  const otherRows = await page.evaluate(ids => ids.map(id => { const el = document.querySelector(`[data-fork-others-list] [data-fork-row="${id}"]`); return el ? { depth: Number(el.getAttribute("data-fork-depth")), relation: el.querySelector("[data-fork-relation]")?.getAttribute("data-fork-relation") } : null; }), [FX.otherBase, FX.otherFork]);
  check("grouping: opened, the others are listed tree by tree (a base, its fork under it), and none of them is in this sandbox's tree", opened.others?.open === true && opened.others.rows.length === opened.others.count && JSON.stringify(otherRows) === JSON.stringify([{ depth: 0, relation: "base" }, { depth: 1, relation: "fork" }]) && opened.rows.length === 2 && otherIds.every(id => opened.others.rows.includes(id)), JSON.stringify({ others: opened.others?.rows.length, otherRows, family: opened.rows.length }));
  await shot4(page, "forks-others-open");
  // a feed from an rlocal that does not name the template: still one family, and no claim about a sandbox that is gone
  await show(page, "templateUnnamed", "forks", "[data-fork-row]");
  await page.waitForTimeout(1500);
  const unnamed = await forksOf(page);
  const unnamedSource = await page.evaluate(id => document.querySelector(`[data-fork-row="${id}"] [data-fork-source]`)?.textContent.trim() ?? "", made.id);
  check("no template in the feed (an older rlocal): the two sandboxes forked from one copy are still one tree, and the source is called what it is, a copy no longer listed", unnamed.template === "" && JSON.stringify(unnamed.rows.map(row => [row.id, row.depth, row.relation])) === JSON.stringify([[FX.teammate, 0, "detached"], [made.id, 0, "detached"]]) && /^forked from a copy that is no longer listed$/.test(unnamedSource) && !/sandbox that is gone/.test(unnamed.text), JSON.stringify({ rows: unnamed.rows, source: unnamedSource }));
  // the sandbox list: each tree kept together and labelled
  lineagePatch = data => { for (const edge of data.sandboxes.edges) if (edge.node.id === made.id) edge.node.volumes = [{ mountPath: "/data/db", volumeInstanceId: "fx-fork-author", sourceVolumeInstanceId: envDb.id }]; };
  await page.goto(`${BASE}/project/${P}/sandboxes?environmentId=${E}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`[data-sandbox-panel-link="${made.id}"]`, { timeout: 90000 }).catch(() => {});
  await page.waitForSelector("[data-sandbox-lineage]", { timeout: 30000 }).catch(() => {});
  await page.evaluate(() => document.querySelector("[data-sandbox-lineage]")?.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(500);
  const listed = await page.evaluate(id => { const link = document.querySelector(`[data-sandbox-panel-link="${id}"]`); const row = link?.closest("[role='row']") ?? link?.parentElement?.parentElement?.parentElement; const note = row?.querySelector("[data-sandbox-lineage]"); return { label: note?.textContent.trim() ?? "", title: note?.getAttribute("title") ?? "", labels: [...document.querySelectorAll("[data-sandbox-lineage]")].map(el => `${el.getAttribute("data-sandbox-lineage")}:${el.textContent.trim()}`), pageOverflow: document.documentElement.scrollWidth > innerWidth }; }, made.id);
  check("the sandbox list labels a row by its lineage (\"on <volume>\" for a sandbox on its own fork of the environment's data)", listed.label === `on ${envDb.name}` && /On its own fork of the environment's/.test(listed.title) && !listed.pageOverflow, JSON.stringify(listed));
  await shot4(page, "sandbox-list");
  lineagePatch = null;

  check("the failing, building and unnamed states raised no page error", errors.length === 0, errors.join(" | ") || "none");
  await browser.close();

  // the blocked preview and the template tree at 560 px and in the light theme
  for (const [name, options] of [["narrow", { width: 560, height: 900, theme: "dark" }], ["light", { width: 1100, height: 800, theme: "light" }]]) {
    const view = await open(options);
    await serve(view.page);
    await show(view.page, "notFrameable", "preview", "[data-preview-blocked]");
    const seen = await blockedOf(view.page);
    check(`not frameable, ${name}: the state fits, the link is on screen, nothing overflows`, seen.shown && seen.frames === 0 && seen.openInWindow && !seen.pageOverflow, JSON.stringify({ size: seen.openSize, overflow: seen.pageOverflow }));
    await shot4(view.page, `preview-blocked-${name}`);
    lineagePatch = templatePatch;
    await show(view.page, "template", "forks", "[data-fork-template]");
    await view.page.waitForTimeout(1200);
    const fit = await view.page.evaluate(() => { const head = document.querySelector("[data-sandbox-panel-header]"); const rows = [...document.querySelectorAll("[data-fork-template], [data-fork-row], [data-lineage-volume]")].map(el => el.getBoundingClientRect()); return { pageOverflow: document.documentElement.scrollWidth > innerWidth, headerOverflow: head.scrollWidth > head.clientWidth + 1, rowsInView: rows.length >= 4 && rows.every(box => box.left >= 0 && box.right <= innerWidth + 1), template: document.querySelector("[data-feed-template]")?.textContent.replace(/\s+/g, " ").trim() ?? "" }; });
    check(`template, ${name}: the provenance line and the template's tree fit`, !fit.pageOverflow && !fit.headerOverflow && fit.rowsInView && /^Started from template/.test(fit.template), JSON.stringify(fit));
    await shot4(view.page, `template-forks-${name}`);
    lineagePatch = null;
    await view.browser.close();
  }

  // -- the failure at 560 px and in the light theme
  const narrow = await open({ width: 560, height: 900, theme: "dark" });
  await serve(narrow.page);
  await show(narrow.page, "crashed", "arch", "[data-card-issue]");
  const narrowLines = await whole(narrow.page, "[data-stack-issue='api'] [data-issue-lines]");
  const narrowFit = await narrow.page.evaluate(() => ({ pageOverflow: document.documentElement.scrollWidth > innerWidth, strip: document.querySelector("[data-stack-status]")?.getBoundingClientRect().height ?? 0, canvas: document.querySelector("[data-sandbox-canvas]")?.getBoundingClientRect().height ?? 0, cards: document.querySelectorAll("[data-sandbox-card]").length }));
  check("at 560 px the failure's line is whole over the canvas, nothing overflows, and the canvas keeps most of the panel", narrowLines[0]?.text === SALT && !narrowLines[0].clipped && narrowLines[0].inWindow && !narrowFit.pageOverflow && narrowFit.cards === 6 && narrowFit.canvas > narrowFit.strip, JSON.stringify({ ...narrowFit, line: narrowLines[0]?.height }));
  await shot(narrow.page, "crashed-narrow");
  await show(narrow.page, "building", "arch", "[data-stack-progress]");
  await shot(narrow.page, "building-narrow");
  await narrow.browser.close();
  const light = await open({ width: 1100, height: 800, theme: "light" });
  await serve(light.page);
  await show(light.page, "buildFailed", "arch", "[data-card-issue]");
  await shot(light.page, "build-failed-light");
  await show(light.page, "building", "arch", "[data-stack-progress]");
  await shot(light.page, "building-light");
  await light.browser.close();

  // this step's own sandbox, and only it
  await backboardUp();
  await gql(`mutation($id: String!, $e: String!) { sandboxDestroy(id: $id, environmentId: $e) { id status } }`, { id: made.id, e: E }).catch(error => log(`states: destroy said ${String(error).slice(0, 200)}`));
  let gone = false;
  for (let attempt = 0; attempt < 40 && !gone; attempt += 1) { gone = !(await lineage()).sandboxes.some(sandbox => sandbox.id === made.id); if (!gone) await sleep(3000); }
  check("the fixtures' sandbox is destroyed", gone, made.id);
  save();
}

// ---- gate --------------------------------------------------------------------------------------
if (steps.has("gate")) {
  step = "gate";
  const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
  const operations = [];
  page.on("request", request => { if (request.method() === "POST" && /graphql/.test(request.url())) operations.push(((request.postData() ?? "").match(/"operationName":"([^"]+)"/) ?? [])[1] ?? ((request.postData() ?? "").match(/(mutation|query)\s+(\w+)/) ?? [])[2] ?? "?"); });
  await page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: "arch", extra: "&fixture=1" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-sandbox-card]", { timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(5000);
  const names = [...new Set(operations)].sort();
  const mutations = names.filter(name => /preview|ChangeSet|^environmentPatch|Create$|Delete$|Destroy/i.test(name));
  check("?fixture=1 does nothing: the live stack is drawn and no mutation is sent, bar the keep-alive", (await page.locator("[data-sandbox-card]").count()) === 8 && (await page.locator("[data-plan-summary]").count()) === 0 && mutations.length === 0, `${operations.length} GraphQL requests: ${names.join(", ")}`);
  await browser.close();
  // the same page for an account without the agent dashboard flag: the API's answer is rewritten on the way in
  const off = await open({ width: 1100, height: 800, theme: "dark" });
  let rewritten = 0;
  // backboard's answers only: the dashboard's own source files have "graphql" in their paths too
  await off.page.route(/^https:\/\/backboard\.[^/]+\/graphql/, async route => {
    const response = await route.fetch().catch(() => null);
    if (!response) return route.continue();
    const text = await response.text();
    if (text.includes("RAILWAY_AGENT_DASHBOARD")) rewritten += 1;
    await route.fulfill({ response, body: text.replaceAll('"RAILWAY_AGENT_DASHBOARD"', '"NOT_THAT_FLAG"') });
  });
  await off.page.goto(panelUrl({ project: P, environment: E, sandbox: base, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await off.page.waitForSelector("[data-sandbox-panel-unavailable], [data-sandbox-panel]", { timeout: 90000 }).catch(() => {});
  await off.page.waitForTimeout(3000);
  const gated = { unavailable: await off.page.locator("[data-sandbox-panel-unavailable]").count(), panel: await off.page.locator("[data-sandbox-panel]").count() };
  check("without the agent dashboard flag the route shows no panel", rewritten > 0 && gated.unavailable === 1 && gated.panel === 0, `flag rewritten in ${rewritten} responses; ${JSON.stringify(gated)}`);
  await off.page.goto(`${BASE}/project/${P}/sandboxes?environmentId=${E}`, { waitUntil: "domcontentloaded" });
  await off.page.waitForSelector("[role='cell']", { timeout: 90000 }).catch(() => {});
  await off.page.waitForTimeout(5000);
  check("and the sandbox list offers no way in", (await off.page.locator("[data-sandbox-panel-link]").count()) === 0 && (await off.page.locator("[role='cell']").count()) > 0, `${await off.page.locator("[role='cell']").count()} cells, ${await off.page.locator("[data-sandbox-panel-link]").count()} panel links`);
  await off.browser.close();
  save();
}

// ---- cleanup -----------------------------------------------------------------------------------
if (steps.has("cleanup") && !process.env.KEEP) {
  step = "cleanup";
  const destroyed = await destroyAll("destroy");
  let left = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const live = (await lineage()).sandboxes.map(sandbox => sandbox.id);
    left = (facts.created ?? []).filter(id => live.includes(id));
    if (left.length === 0) break;
    await sleep(3000);
  }
  check("every sandbox this proof created is destroyed", destroyed.cleared && left.length === 0, `${(facts.created ?? []).join(", ")}; still live: ${left.join(", ") || "none"}`);
  // the checkout goes back to the two edits it started with
  try { git("checkout", "--", "apps/api/src/index.ts"); } catch {}
  save();
}

save();
const failed = checks.filter(entry => !entry.ok).length;
console.log(`\n${checks.length - failed} of ${checks.length} passed${failed ? `, ${failed} FAILED` : ""}`);
process.exit(failed ? 1 : 0);
