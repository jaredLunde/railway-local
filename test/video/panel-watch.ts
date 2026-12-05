// Films the dashboard's side panel of sandboxes while harnesses run, from outside them: a signed-in headless
// dashboard (the sign-in test/sidecar/lib.mjs already has) with one camera page per new sandbox in the fixture's
// environment, each filmed into docs/video/raw/video-panel-watch-<time>-panel-live[-n]/ with the sandbox id in
// sandbox.txt. Read-only: it opens panel pages and nothing else. The films are aligned with a thread's film on
// wall-clock time by test/video/cut.ts.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/video/panel-watch.ts [--minutes 60] [--max 4] [--forks] [--existing-min 2]
//
// Sandboxes already older than --existing-min minutes when the watcher starts are left alone.
// Only base sandboxes are filmed unless --forks (a fork's panel is reached from its base's Forks tab).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { mintToken } from "../../src/raildev.ts";
import { liveBoxes, ready } from "../parallel/lib.ts";

const arg = (name: string, fallback: number) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : fallback);
const minutes = arg("--minutes", 60);
const max = arg("--max", 4);
const facts = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "raildev-launchpad-app.json"), "utf8"));

await ready();
process.env.RAILDEV_TOKEN = await mintToken();
// @ts-ignore: plain .mjs modules without types.
const lib = await import("../sidecar/lib.mjs");
// @ts-ignore
const film = await import("./film.mjs");
const { browser, context } = await lib.open({ width: 1100, height: 800, theme: "dark" });
const began = Date.now();
const known = new Set((await liveBoxes(facts.environmentId).catch(() => [])).filter(box => Date.now() - Date.parse(box.createdAt) > arg("--existing-min", 2) * 60_000).map(box => box.id));
const cameras = new Map<string, { stop(): void; dir?: string }>();
console.log(`watching ${facts.projectName} for ${minutes} min; ${known.size} sandbox(es) older than two minutes are left alone`);
while (Date.now() - began < minutes * 60_000) {
  const live = await liveBoxes(facts.environmentId).catch(() => undefined);
  if (live) {
    for (const box of live) {
      if (known.has(box.id) || cameras.has(box.id) || [...cameras.values()].filter(camera => !(camera as any).gone).length >= max) continue;
      if (box.sourceSandboxId && !process.argv.includes("--forks")) continue;
      const camera = await film.panelCamera(context, { walk: process.argv.includes("--walk"), sandboxId: () => box.id, panelUrl: (sandbox: string, tab: string) => lib.panelUrl({ project: facts.projectId, environment: facts.environmentId, sandbox, tab }) });
      cameras.set(box.id, camera);
      if (camera.dir) writeFileSync(join(camera.dir, "sandbox.txt"), `${box.id}\ncreated ${box.createdAt}\n`);
      console.log(`${new Date().toISOString().slice(11, 19)} filming ${box.id.slice(0, 8)} (created ${box.createdAt.slice(11, 19)})${camera.dir ? ` -> ${camera.dir.split("/").pop()}` : ""}`);
    }
    const alive = new Set(live.map(box => box.id));
    for (const [id, camera] of cameras) {
      if (alive.has(id) || !("stop" in camera)) continue;
      camera.stop();
      (camera as any).gone = true;
    }
  }
  await new Promise(resolve => setTimeout(resolve, 5000));
}
for (const camera of cameras.values()) camera.stop();
await browser.close().catch(() => {});
