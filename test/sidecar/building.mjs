// Watches the panel while `rlocal up` rebuilds in the sandbox: records each state every card passes
// through (no reload), and screenshots the first moment a card says Building.
import { open, panelUrl } from "./lib.mjs";
const ids = { project: process.env.P, environment: process.env.E, sandbox: process.env.SBX };
const { browser, page } = await open({ width: 1100, height: 800, theme: "dark" });
await page.goto(panelUrl({ ...ids, tab: "arch" }), { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-sandbox-card]", { timeout: 90000 });
await page.evaluate(() => { window.__noReload = true; });
const seen = {};
let shot = false;
const until = Date.now() + Number(process.env.WATCH_MS ?? 900000);
let lastHeader = "";
while (Date.now() < until) {
  const now = await page.evaluate(() => ({ cards: Object.fromEntries([...document.querySelectorAll("[data-sandbox-card]")].map(el => [el.getAttribute("data-sandbox-card"), el.getAttribute("data-card-status")])), header: document.querySelector("[data-sandbox-panel-header]")?.innerText.replace(/\s+/g, " ").replace(/Updated.*/, "").trim(), kept: window.__noReload === true }));
  for (const [name, status] of Object.entries(now.cards)) {
    seen[name] ??= [];
    if (seen[name].at(-1) !== status) { seen[name].push(status); console.log(new Date().toISOString().slice(11, 19), name, "→", status, now.kept ? "" : "(PAGE RELOADED)"); }
  }
  if (now.header !== lastHeader) { lastHeader = now.header; console.log(new Date().toISOString().slice(11, 19), "header:", now.header); }
  if (!shot && Object.values(now.cards).includes("building")) { shot = true; await page.waitForTimeout(700); await page.screenshot({ path: "/Users/jaredlunde/Code/railway-local/docs/shots/sidecar-live-building.png" }); console.log("screenshot: building"); }
  if (shot && now.cards.web === "online" && /Ready/.test(now.header)) break;
  await page.waitForTimeout(1000);
}
console.log(JSON.stringify(seen));
await browser.close();
