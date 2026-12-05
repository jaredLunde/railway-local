// A look at the panel: one screenshot per tab into OUT, plus what the console said. Dev aid for iterating on the design.
// Env: P, E, SBX, RAILDEV_TOKEN; optional TABS (comma list), W, H, THEME, OUT, WAIT.
import { open, panelUrl } from "./lib.mjs";
const ids = { project: process.env.P, environment: process.env.E, sandbox: process.env.SBX };
const out = process.env.OUT ?? new URL(".", import.meta.url).pathname;
const { browser, page } = await open({ width: Number(process.env.W ?? 1100), height: Number(process.env.H ?? 800), theme: process.env.THEME ?? "dark" });
const lines = [];
page.on("pageerror", error => lines.push(`pageerror ${String(error).slice(0, 300)}`));
page.on("console", message => { if (message.type() === "error" || message.type() === "warning") lines.push(`${message.type()} ${message.text().slice(0, 220)}`); });
for (const tab of (process.env.TABS ?? "arch,changes,forks").split(",")) {
  await page.goto(panelUrl({ ...ids, tab }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-sandbox-panel], [data-sandbox-panel-unavailable]", { timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(Number(process.env.WAIT ?? 7000));
  const name = `${out}/look-${process.env.TAG ?? "x"}-${tab}.png`;
  await page.screenshot({ path: name });
  console.log(tab, "→", name, "|", (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 500));
}
console.log(`console: ${lines.length}`);
for (const line of [...new Set(lines)].slice(0, 15)) console.log("  ", line);
await browser.close();
