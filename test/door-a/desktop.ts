// The real T3 Code desktop app, as a second instance that shares nothing with the owner's: its own HOME (so its own
// Electron profile and single-instance lock), its own T3 home, and its own keychain (the app encrypts the
// environments it saves with the OS keychain; under a changed HOME macOS finds no default keychain, so one is made
// in that HOME). Driven over the DevTools protocol (test/door-a/cdp.ts).
//
// Read in the installed app's bundle (T3 Code (Beta) 0.1.13, apps/desktop/dist-electron/main.cjs and the client's
// main-*.js), then run: a `t3code://pair?pairingUrl=<url>` link given as a launch argument, as a second launch
// while it runs, or through the OS's open-url, reaches the window, which asks "Add the backend at <origin>?" with
// Cancel and Confirm. Confirm saves the environment and connects.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Page, sleep, waitFor } from "./cdp.ts";
import { DESKTOP_APP, alive, evidenceDir, freePort, saveState } from "./lib.ts";
import type { DoorState } from "./lib.ts";

const appEnv = (home: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: home, T3CODE_HOME: join(home, ".t3"), USER: process.env.USER, LANG: "en_US.UTF-8", TMPDIR: process.env.TMPDIR, SHELL: "/bin/zsh", T3CODE_DISABLE_AUTO_UPDATE: "1" });

/** A keychain of the isolated HOME's own, default and unlocked there. The owner's keychain list is not changed (checked by the caller). */
function isolatedKeychain(home: string): void {
  const keychain = join(home, "Library", "Keychains", "login.keychain-db");
  if (existsSync(keychain)) return;
  mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
  mkdirSync(join(home, "Library", "Preferences"), { recursive: true });
  const security = (...args: string[]): void => void spawnSync("security", args, { env: { ...process.env, HOME: home }, encoding: "utf8" });
  security("create-keychain", "-p", "door-a", keychain);
  security("set-keychain-settings", keychain);
  security("unlock-keychain", "-p", "door-a", keychain);
  security("list-keychains", "-d", "user", "-s", keychain);
  security("default-keychain", "-d", "user", "-s", keychain);
}

export const realKeychains = (): string => spawnSync("security", ["list-keychains"], { encoding: "utf8" }).stdout.replace(/\s+/g, " ").trim();

/** Starts the isolated desktop app (or attaches to the one this run already started) and returns its main window. */
export async function openDesktop(state: DoorState, link?: string): Promise<{ page: Page; launchedMs: number; fresh: boolean }> {
  const began = Date.now();
  if (state.desktop && alive(state.desktop.pid)) {
    if (link) deliverLink(state, link);
    return { page: await Page.attach(state.desktop.debugPort, target => target.url.startsWith("t3code://")), launchedMs: 0, fresh: false };
  }
  const home = join(state.dir, "desktop-home");
  mkdirSync(home, { recursive: true });
  isolatedKeychain(home);
  const debugPort = await freePort();
  const log = openSync(join(evidenceDir(state), "desktop.log"), "a");
  // The window is filmed by DevTools' screencast, which gets a frame only when the window paints. A window that macOS
  // reports as covered (the owner at work in front of it) is not painted: run s2-door-a-20261206T234313Z filmed one frame
  // in 17 minutes. These switches keep a covered window painting; they change nothing the app does.
  const app = spawn(DESKTOP_APP, [`--remote-debugging-port=${debugPort}`, "--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", ...(link ? [link] : [])], { env: appEnv(home), detached: true, stdio: ["ignore", log, log] });
  app.unref();
  state.desktop = { pid: app.pid!, debugPort, home };
  saveState(state);
  const page = await Page.attach(debugPort, target => target.url.startsWith("t3code://"), 90_000);
  await waitFor("the app's first screen", 60_000, async () => (await page.text()).length > 20);
  return { page, launchedMs: Date.now() - began, fresh: true };
}

/** Hands a link to the running instance the way the OS does for a second launch: the same app, the same HOME, the link as its argument. */
export function deliverLink(state: DoorState, link: string): void {
  const child = spawn(DESKTOP_APP, [link], { env: appEnv(state.desktop!.home), detached: true, stdio: "ignore" });
  child.unref();
}

/** Past the first-run screen of a fresh profile ("Start without an agent"); nothing to do on a later launch. */
export async function pastWelcome(page: Page): Promise<boolean> {
  if (!(await page.url()).includes("/welcome")) return false;
  await page.clickOn("button, a, [role=button]", /^Start without an agent$/);
  await waitFor("the app's main screen", 30_000, async () => !(await page.url()).includes("/welcome"));
  return true;
}

/**
 * The one question and the one click. Returns what the dialog said, how long it took to appear after the link was
 * given, and how long after the click the environment's project was in the sidebar.
 */
export async function confirmBackend(page: Page, expectOrigin: string, projectTitle: string, shot?: (name: string) => Promise<void>): Promise<{ question: string; buttons: string[]; askedMs: number; connectedMs: number; connected: boolean; welcomed: boolean }> {
  const began = Date.now();
  const question = await waitFor("the app to ask about the backend", 60_000, async () => /Add the backend at [^\n?]+\?/.exec(await page.text())?.[0]);
  const askedMs = Date.now() - began;
  const buttons = await page.evaluate<string[]>(`[...document.querySelectorAll('[role=dialog] button, [role=alertdialog] button')].map(b => (b.innerText || '').trim()).filter(Boolean)`);
  await shot?.("question");
  const clicked = Date.now();
  await page.clickOn("button", /^Confirm$/);
  let welcomed = false;
  const connected = await waitFor("the environment's project in the sidebar", 90_000, async () => {
    // A fresh profile is on T3's first-run screen, which hides the sidebar; a person's own app is past it.
    if (!welcomed && (await page.url()).includes("/welcome")) welcomed = await pastWelcome(page).catch(() => false);
    const text = await page.text();
    return !/Add the backend at/.test(text) && new RegExp(`(^|\\n)${projectTitle}(\\n|$)`).test(text);
  }).then(() => true, () => false);
  await shot?.("added");
  return { question: question.includes(expectOrigin) ? question : `${question} (expected ${expectOrigin})`, buttons, askedMs, connectedMs: Date.now() - clicked, connected, welcomed };
}

/** Settings → Connections → Environments, as text: what the app lists as its environments and their state. */
export async function environmentsText(page: Page): Promise<string> {
  const before = await page.evaluate<string>("location.hash");
  await page.evaluate(`location.hash = '#/settings/connections'`);
  await sleep(2500);
  const text = await page.text();
  const at = text.lastIndexOf("Add environment");
  await page.evaluate(`location.hash = ${JSON.stringify(before)}`);
  await sleep(1200);
  return (at === -1 ? text.slice(-1500) : text.slice(at)).replace(/\n{2,}/g, "\n").trim();
}

export const desktopLog = (state: DoorState): string => (existsSync(join(evidenceDir(state), "desktop.log")) ? readFileSync(join(evidenceDir(state), "desktop.log"), "utf8") : "");

// ---- the composer: what a person does to send a message ------------------------------------------------------------------

/** A real click on the first visible element whose aria-label satisfies the pattern. */
async function clickLabelled(page: Page, pattern: RegExp, index = 0): Promise<string | undefined> {
  const spot = await page.evaluate<{ x: number; y: number; label: string } | undefined>(`(() => { const want = new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)}); let seen = 0; for (const element of document.querySelectorAll('[aria-label]')) { const label = element.getAttribute('aria-label') || ''; const box = element.getBoundingClientRect(); if (want.test(label) && box.width > 0 && box.height > 0 && seen++ === ${index}) return { x: box.x + box.width / 2, y: box.y + box.height / 2, label }; } return undefined; })()`);
  if (!spot) return undefined;
  await page.click(spot.x, spot.y);
  return spot.label;
}

/** How many visible "New thread in <project>" buttons the sidebar has: one for each environment that holds the project. */
export const newThreadButtons = (page: Page, project: string): Promise<number> => page.evaluate<number>(`[...document.querySelectorAll('[aria-label]')].filter(element => element.getAttribute('aria-label') === ${JSON.stringify(`New thread in ${project}`)} && element.getBoundingClientRect().width > 0).length`);

/** A new thread in the project, with the model chosen from the composer's own menu. Returns what the composer then names as its model. */
export async function newThreadInApp(page: Page, project: string, modelName: string, index = 0): Promise<string> {
  if (!(await clickLabelled(page, new RegExp(`^New thread in ${project}$`), index))) throw new Error(`no "New thread in ${project}" button`);
  await sleep(1500);
  if (!(await page.clickOn("button,[role=button]", /^(Opus|Sonnet|Haiku) /))) throw new Error("no model button in the composer");
  await sleep(1000);
  if (!(await page.clickOn("button,[role=button],[role=menuitem],[role=option],[role=menuitemradio]", new RegExp(`^Claude ${modelName}\\b`)))) throw new Error(`no "Claude ${modelName}" in the model menu`);
  await sleep(1000);
  await page.key("Escape", "Escape", 27);
  await sleep(500);
  return (await page.spot("button,[role=button]", /^(Opus|Sonnet|Haiku) /))?.text.replace(/\s+/g, " ") ?? "";
}

/** Types a message into the composer and submits it with the composer's own button, as a person does. */
export async function sendInApp(page: Page, text: string): Promise<void> {
  const box = await page.evaluate<{ x: number; y: number } | undefined>(`(() => { const element = document.querySelector('[contenteditable=true]'); if (!element) return undefined; const box = element.getBoundingClientRect(); return { x: box.x + Math.min(60, box.width / 2), y: box.y + box.height / 2 }; })()`);
  if (!box) throw new Error("no composer");
  await page.click(box.x, box.y);
  await sleep(300);
  await page.type(text);
  await sleep(600);
  const typed = await page.evaluate<string>(`(document.querySelector('[contenteditable=true]')?.innerText || '')`);
  if (!typed.includes(text.slice(0, 24))) throw new Error(`the composer did not take the text (it holds "${typed.slice(0, 60)}")`);
  if (!(await clickLabelled(page, /^Submit message$/))) throw new Error("no Submit message button");
}
