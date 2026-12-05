import { open, panelUrl } from "./lib.mjs";
const ids = { project: process.env.P, environment: process.env.E, sandbox: process.env.SBX2 };
const { browser, page } = await open({ width: 700, height: 700, theme: process.env.THEME ?? "light" });
const errors = [];
page.on("pageerror", e => errors.push(String(e).slice(0, 200)));
for (const tab of ["arch", "preview", "terminal"]) {
  await page.goto(panelUrl({ ...ids, tab }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-sandbox-panel]", { timeout: 60000 });
  await page.waitForTimeout(tab === "terminal" ? 9000 : 6000);
  console.log(tab, "|", (await page.locator("[data-sandbox-panel]").innerText()).replace(/\s+/g, " ").slice(0, 330));
  await page.screenshot({ path: `${new URL(".", import.meta.url).pathname}state-${process.argv[2]}-${tab}.png` });
}
console.log("errors", errors);
await browser.close();
