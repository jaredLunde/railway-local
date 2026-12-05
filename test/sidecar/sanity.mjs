// The frontend's sanity gate for the routes touched (the panel, and the project canvas whose Canvas2 gained
// an optional prop), plus /admin and the admin canvas playground the spike used to share state with.
import { BASE, open, panelUrl } from "./lib.mjs";
const ids = { project: process.env.P, environment: process.env.E, sandbox: process.env.SBX };
const { browser, page } = await open({ width: 1200, height: 800 });
let errors = [];
let graphql = [];
page.on("pageerror", e => errors.push(String(e).slice(0, 200)));
page.on("console", m => { if (m.type() === "error" && /Maximum update depth|Cannot update a component|Minified React error/.test(m.text())) errors.push(m.text().slice(0, 200)); });
page.on("request", r => { if (r.method() === "POST" && /graphql/.test(r.url())) graphql.push(((r.postData() ?? "").match(/"operationName":"([^"]+)"/) ?? [])[1] ?? "?"); });
const visit = async (name, url, selector, wait = 6000) => {
  errors = []; graphql = [];
  await page.goto(url, { waitUntil: "domcontentloaded" });
  let found = true;
  try { await page.waitForSelector(selector, { timeout: 60000 }); } catch { found = false; }
  await page.waitForTimeout(wait);
  const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
  console.log(`${found && errors.length === 0 ? "PASS" : "FAIL"}  ${name}  — ${found ? "rendered" : `selector ${selector} missing`}; ${errors.length} errors ${errors.slice(0, 2).join(" | ")}; ${text.length} chars; gql: ${[...new Set(graphql)].sort().join(",").slice(0, 300)}`);
  await page.screenshot({ path: `${new URL(".", import.meta.url).pathname}sanity-${name}.png` });
};
await visit("panel-fixture", panelUrl({ ...ids, tab: "arch", extra: "&fixture=1" }), "[data-sandbox-card]");
console.log("   fixture cards:", await page.evaluate(() => [...document.querySelectorAll("[data-sandbox-card]")].map(el => `${el.getAttribute("data-sandbox-card")}:${el.getAttribute("data-card-status")}`).join(" ")), "| edges:", await page.locator("[data-sandbox-edge]").count(), "| summary:", await page.locator("[data-plan-summary]").innerText().catch(() => null));
await visit("panel-live", panelUrl({ ...ids, tab: "arch" }), "[data-sandbox-card]");
await visit("project-canvas", `${BASE}/project/${ids.project}?environmentId=${ids.environment}`, ".react-flow, [data-testid='service-node'], main");
await visit("design-canvas", `${BASE}/design/canvas`, ".react-flow, main");
console.log("   playground nodes:", await page.locator(".react-flow__node").count());
await visit("admin", `${BASE}/admin`, "main, nav, body");
await browser.close();
