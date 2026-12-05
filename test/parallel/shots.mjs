// Pictures of the dashboard's sandbox panel for one sandbox and its forks, as a signed-in dev user (the mechanics of
// test/sidecar/lib.mjs: headless Chromium from the monorepo's e2e package, signed in through backboard's /login/token).
//
//   RAILDEV_TOKEN=… node test/parallel/shots.mjs <project> <environment> <sandbox> [expected fork count]
//
// Writes docs/shots/parallel-sidecar-forks.png (the Forks tab) and docs/shots/parallel-sidecar-fork-architecture.png
// (the Architecture tab of the first fork, or of <sandbox> when it has none), and prints ONE line of JSON with what the
// Forks tab's DOM listed: one entry per row (id, depth, relation, state, slice, checks, edited).
import { BASE, open, panelUrl } from "../sidecar/lib.mjs";

const [project, environment, sandbox, expected = "0"] = process.argv.slice(2);
if (!project || !environment || !sandbox) throw new Error("usage: shots.mjs <project> <environment> <sandbox> [expected forks]");
const SHOTS = new URL("../../docs/shots/", import.meta.url).pathname;
const want = Number(expected);
const out = { ok: false, rows: [], forks: 0, shots: [], architecture: null, error: null };

// Tall enough that a base and sixteen forks fit without scrolling.
const { browser, page } = await open({ width: 1180, height: Math.max(820, 300 + (want + 1) * 62), theme: "dark" });
try {
  await page.goto(panelUrl({ project, environment, sandbox, tab: "forks" }), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`[data-fork-row="${sandbox}"]`, { timeout: 90000 });
  // Wait for every fork to be listed and for the rows to have heard from their sandboxes' own feeds.
  await page.waitForFunction(count => document.querySelectorAll("[data-fork-tree] [data-fork-row]").length >= count + 1, want, { timeout: 60000 }).catch(() => {});
  await page.waitForFunction(count => [...document.querySelectorAll("[data-fork-tree] [data-fork-row]")].filter(row => /services/.test(row.textContent ?? "")).length >= count + 1, want, { timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(3000);
  out.rows = await page.evaluate(() =>
    [...document.querySelectorAll("[data-fork-tree] [data-fork-row]")].map(el => ({
      id: el.getAttribute("data-fork-row"),
      depth: Number(el.getAttribute("data-fork-depth")),
      relation: el.querySelector("[data-fork-relation]")?.getAttribute("data-fork-relation") ?? null,
      current: el.querySelector("[data-fork-current]") != null,
      state: el.querySelector("[data-fork-state]")?.textContent ?? null,
      slice: el.querySelector("[data-fork-slice]")?.textContent ?? null,
      checks: el.querySelector("[data-fork-checks]")?.textContent ?? null,
      edited: el.querySelector("[data-fork-edited]")?.textContent ?? null,
      text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    })),
  );
  out.forks = out.rows.filter(row => row.depth >= 1).length;
  // Every row in one picture: the window is made as tall as the list (other sandboxes on the same data are listed too).
  const bottom = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll("[data-fork-tree] [data-fork-row]")].map(el => el.getBoundingClientRect().bottom + window.scrollY)));
  if (bottom + 60 > page.viewportSize().height) {
    await page.setViewportSize({ width: 1180, height: Math.ceil(bottom + 60) });
    await page.waitForTimeout(1200);
  }
  // The picture is of THIS sandbox and its forks: the tab also lists other sandboxes on the same data (other people's
  // work on the shared environment), which are left out by cutting the picture to this tree's rows, never by hiding anything.
  const block = await page.evaluate(id => {
    const rows = [...document.querySelectorAll("[data-fork-tree] [data-fork-row]")];
    const start = rows.findIndex(row => row.getAttribute("data-fork-row") === id);
    if (start === -1) return null;
    let end = start;
    while (end + 1 < rows.length && Number(rows[end + 1].getAttribute("data-fork-depth")) >= 1) end += 1;
    const first = rows[start].getBoundingClientRect();
    const last = rows[end].getBoundingClientRect();
    const tree = document.querySelector("[data-fork-tree]").getBoundingClientRect();
    return { first: start === 0, last: end === rows.length - 1, top: first.top + window.scrollY, bottom: last.bottom + window.scrollY, left: tree.left, width: tree.width, others: rows.length - (end - start + 1) };
  }, sandbox);
  out.othersListed = block?.others ?? null;
  const size = page.viewportSize();
  // With nothing of anyone else's above it, the picture keeps the panel's own header and tabs.
  const clip = block ? { x: 0, y: block.first ? 0 : Math.max(0, block.top - 12), width: size.width, height: Math.min(size.height, block.bottom + 14) - (block.first ? 0 : Math.max(0, block.top - 12)) } : undefined;
  await page.screenshot({ path: `${SHOTS}parallel-sidecar-forks.png`, ...(clip ? { clip } : {}) });
  out.shots.push("docs/shots/parallel-sidecar-forks.png");

  const target = out.rows.find(row => row.depth >= 1)?.id ?? sandbox;
  await page.goto(panelUrl({ project, environment, sandbox: target, tab: "arch" }), { waitUntil: "domcontentloaded" });
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.waitForSelector("[data-sandbox-card]", { timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(3500);
  out.architecture = { sandbox: target, cards: await page.evaluate(() => [...document.querySelectorAll("[data-sandbox-card]")].map(el => (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120))) };
  await page.screenshot({ path: `${SHOTS}parallel-sidecar-fork-architecture.png` });
  out.shots.push("docs/shots/parallel-sidecar-fork-architecture.png");
  out.ok = true;
} catch (error) {
  out.error = String(error).slice(0, 300);
  await page.screenshot({ path: `${SHOTS}parallel-sidecar-error.png` }).catch(() => {});
} finally {
  await browser.close().catch(() => {});
}
void BASE;
console.log(JSON.stringify(out));
process.exit(out.ok ? 0 : 1);
