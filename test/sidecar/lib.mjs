// Authenticated headless Chromium against raildev's dashboard, as the spike did:
// Playwright from packages/e2e, signed in through backboard's /login/token with a
// short-lived `raildev token` passed in the environment (never printed).
import { createRequire } from "node:module";
const require = createRequire("/Users/jaredlunde/Code/monorepo/packages/e2e/package.json");
const { chromium } = require("@playwright/test");

export const BASE = "https://railway-develop.com";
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
