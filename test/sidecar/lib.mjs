// Authenticated headless Chromium against raildev's dashboard, as the spike did:
// Playwright from packages/e2e, signed in through backboard's /login/token with a
// short-lived `raildev token` passed in the environment (never printed).
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
// The monorepo checkout is the one every harness names (RLOCAL_RAILDEV_ROOT), read-only: only its Playwright is loaded.
const require = createRequire(join(process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo"), "packages", "e2e", "package.json"));
const { chromium } = require("@playwright/test");

// The same dashboard src/raildev.ts panelUrl names (RLOCAL_RAILDEV_DASHBOARD overrides both).
export const BASE = (process.env.RLOCAL_RAILDEV_DASHBOARD ?? "https://railway-develop.com").replace(/\/+$/, "");
export const BACKBOARD = "https://backboard.railway-develop.com";

export async function open({ width = 1100, height = 800, theme = "dark" } = {}) {
  const token = process.env.RAILDEV_TOKEN;
  if (!token) throw new Error("RAILDEV_TOKEN is not set");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true, colorScheme: theme, deviceScaleFactor: 2 });
  const page = await context.newPage();
  // only backboard gets the token
  await page.route(`${BACKBOARD}/login/token`, route => route.continue({ headers: { ...route.request().headers(), authorization: `Bearer ${token}` } }));
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.goto(`${BACKBOARD}/login/token`, { waitUntil: "domcontentloaded" });
  await page.unroute(`${BACKBOARD}/login/token`);
  await page.addInitScript(theme => { try { localStorage.setItem("theme", theme); } catch {} }, theme);
  return { browser, context, page };
}

export function panelUrl({ project, environment, sandbox, tab, extra = "" }) {
  return `${BASE}/project/${project}/sandboxes/${sandbox}/panel?environmentId=${environment}${tab ? `&tab=${tab}` : ""}${extra}`;
}
