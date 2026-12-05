// Films a Playwright page the way test/t3/cdp.ts films its own browser: Chrome's screencast, at most ten frames
// a second, as JPEGs in docs/video/raw/<label>/ with frames.tsv ("<file>\t<ms since start>") and meta.json
// ({ startedAt: wall-clock ms, … }). Used by test/sidecar/lib.mjs for the dashboard panel, so the panel's film
// can be cut beside the thread's. Filming never fails a run: every error here is swallowed. T3_RECORD=0 turns it off.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let films = 0;

export async function filmPage(context, page, kind = "panel") {
  if (process.env.T3_RECORD === "0") return undefined;
  try {
    const script = process.env.T3_RECORD_LABEL ?? (process.argv[1] ?? "session").replace(/\.[a-z]+$/, "").split("/").slice(-2).join("-");
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    films += 1;
    const label = `${script}-${stamp}-${kind}${films > 1 ? `-${films}` : ""}`;
    const root = process.env.T3_RECORD_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "video");
    const dir = join(root, "raw", label);
    mkdirSync(dir, { recursive: true });
    const film = { started: 0, last: -1000, count: 0, bytes: 0, lines: [] };
    const limit = Number(process.env.T3_RECORD_MAX_MB ?? 1200) * 1e6;
    const manifest = () => {
      try {
        writeFileSync(join(dir, "frames.tsv"), film.lines.join("\n") + "\n");
        writeFileSync(join(dir, "meta.json"), JSON.stringify({ startedAt: film.started, frames: film.count, script: process.argv[1] ?? "", kind }) + "\n");
      } catch {}
    };
    const cdp = await context.newCDPSession(page);
    cdp.on("Page.screencastFrame", params => {
      cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      const now = Date.now();
      if (film.started === 0) film.started = now;
      if (now - film.last < 100 || film.bytes > limit) return;
      film.last = now;
      const file = `${String(film.count).padStart(6, "0")}.jpg`;
      try {
        const data = Buffer.from(params.data, "base64");
        writeFileSync(join(dir, file), data);
        film.bytes += data.length;
      } catch {
        return;
      }
      film.count += 1;
      film.lines.push(`${file}\t${now - film.started}`);
      if (film.count % 20 === 0) manifest();
    });
    page.on("close", manifest);
    context.on("close", manifest);
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 72, maxWidth: 1920, maxHeight: 1350, everyNthFrame: 1 });
    return { dir, flush: manifest };
  } catch {
    return undefined;
  }
}

// The panel camera: a page of its own in the dashboard's signed-in context that sits on the sandbox's panel for
// the whole run and is filmed, so a film can show the thread on the left and the live panel on the right. It is
// separate from the page a harness asserts on, so it changes nothing a harness reads. `sandboxId()` is asked every
// second and a half; the camera opens the panel when an id first appears (or changes). It stays on Architecture
// and visits another tab for a few seconds when that tab has news: Preview when the stack first reads Ready,
// Changes when its count goes up, Forks when its count goes up. Every error is swallowed.
// With `walk`, the first time the panel reads Ready with at least one change the camera walks every tab once
// (Preview, Changes, Architecture, Forks, Terminal) and writes the wall-clock time of each step to walk.tsv.
export async function panelCamera(context, { panelUrl, sandboxId, everyMs = 1500, visitMs = 12000, walk = false }) {
  if (process.env.T3_RECORD === "0") return { stop() {} };
  let stopped = false;
  try {
    const page = await context.newPage();
    const film = await filmPage(context, page, "panel-live");
    let on = "";
    let tab = "Architecture";
    let backAt = 0;
    let wasReady = false;
    let walked = false;
    const counts = { Changes: 0, Forks: null };
    const click = async name => {
      await page.locator("[data-outputs-head] button", { hasText: new RegExp(`^${name}`) }).first().click({ timeout: 3000 });
      tab = name;
    };
    const tick = async () => {
      if (stopped) return;
      try {
        const id = sandboxId();
        if (id && id !== on) {
          on = id;
          wasReady = false;
          counts.Changes = 0;
          counts.Forks = null;
          tab = "Architecture";
          await page.goto(panelUrl(id, "arch"), { waitUntil: "domcontentloaded", timeout: 30000 });
        } else if (on) {
          const seen = await page.evaluate(() => ({
            overall: document.querySelector("[data-feed-overall]")?.getAttribute("data-feed-overall") ?? null,
            tabs: [...document.querySelectorAll("[data-outputs-head] button")].map(el => el.innerText.replace(/\s+/g, " ").trim()),
          }));
          const count = name => Number(/\d+/.exec(seen.tabs.find(text => text.startsWith(name)) ?? "")?.[0] ?? 0);
          const now = Date.now();
          if (walk && !walked && seen.overall === "ready" && count("Changes") > 0) {
            walked = true;
            const steps = [];
            for (const [name, ms] of [["Preview", 8000], ["Changes", 9000], ["Architecture", 9000], ["Forks", 9000], ["Terminal", 7000], ["Architecture", 3000]]) {
              await click(name);
              steps.push(`${name}\t${Date.now()}`);
              await new Promise(resolve => setTimeout(resolve, ms));
            }
            if (film?.dir) writeFileSync(join(film.dir, "walk.tsv"), steps.join("\n") + "\n");
            wasReady = true;
            counts.Changes = count("Changes");
          } else if (tab !== "Architecture" && now > backAt) await click("Architecture");
          else if (tab === "Architecture") {
            let go = "";
            if (seen.overall === "ready" && !wasReady) go = "Preview";
            else if (count("Changes") > counts.Changes) go = "Changes";
            else if (counts.Forks !== null && count("Forks") > counts.Forks) go = "Forks";
            if (seen.overall === "ready") wasReady = true;
            else if (seen.overall && seen.overall !== "ready") wasReady = false;
            counts.Changes = count("Changes");
            if (seen.tabs.length) counts.Forks = count("Forks");
            if (go) {
              await click(go);
              backAt = now + visitMs;
            }
          }
        }
      } catch {
        // The page is between renders, or the browser is closing.
      }
      if (!stopped) setTimeout(tick, everyMs).unref?.();
    };
    setTimeout(tick, everyMs).unref?.();
    return { dir: film?.dir, stop() { if (stopped) return; stopped = true; film?.flush(); page.close().catch(() => {}); } };
  } catch {
    return { stop() { stopped = true; } };
  }
}
