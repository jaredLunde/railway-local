import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO, RLOCAL, seconds, until } from "./lib.ts";
import type { Report } from "./lib.ts";

// The demo running in a Railway sandbox, tested from this machine over the
// public internet: real DNS, real TLS at Railway's edge, a real browser.
// Needs `rlocal sandbox up` to have been run in demo/ (test/prove.ts does it).

const DEMO = join(REPO, "demo");

interface Saved {
  id: string;
  domains: Record<string, string>;
}

function inSandbox(...args: string[]): { status: number; out: string; ms: number } {
  const started = performance.now();
  const result = spawnSync(RLOCAL, ["sandbox", "exec", ...args], { cwd: DEMO, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" }, maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status ?? 1, out: `${result.stdout ?? ""}${result.stderr ?? ""}`, ms: performance.now() - started };
}

function chromium(): string | undefined {
  const cache = join(homedir(), "Library", "Caches", "ms-playwright");
  if (!existsSync(cache)) return undefined;
  for (const directory of readdirSync(cache).filter(name => name.startsWith("chromium_headless_shell-")).sort().reverse()) {
    for (const flavour of ["chrome-headless-shell-mac-arm64", "chrome-headless-shell-mac-x64", "chrome-headless-shell-linux64"]) {
      const binary = join(cache, directory, flavour, "chrome-headless-shell");
      if (existsSync(binary)) return binary;
    }
  }
  return undefined;
}

export async function internetSuite(report: Report): Promise<void> {
  report.suite("internet: the sandbox");
  // This suite drives the `railway` CLI against production Railway with the owner's own login, which reads and may
  // rewrite ~/.railway/config.json. No harness does that unasked: it runs only when the owner says so, in so many words.
  if (process.env.RLOCAL_ALLOW_PRODUCTION_RAILWAY !== "1") {
    report.check("the internet suite was not run: it would use the real ~/.railway/config.json (production Railway)", false, "set RLOCAL_ALLOW_PRODUCTION_RAILWAY=1 to run it on purpose");
    return;
  }
  let saved: Saved;
  try {
    saved = JSON.parse(readFileSync(join(DEMO, ".railway", "local", "sandbox.json"), "utf8")) as Saved;
  } catch {
    report.check("a sandbox is recorded for the demo", false, "run `rlocal sandbox up` in demo/ first");
    return;
  }
  const url = (name: string) => `https://${saved.domains[name]!.split("@")[0]}`;
  const host = (name: string) => saved.domains[name]!.split("@")[0]!;
  const get = (name: string, path: string, init?: RequestInit) => fetch(`${url(name)}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });

  const { _: _stale, ...env } = process.env;
  const listed = spawnSync("railway", ["sandbox", "list", "--json"], { cwd: DEMO, encoding: "utf8", env });
  const sandboxes = JSON.parse(listed.stdout.slice(listed.stdout.search(/[[{]/))) as Array<{ id: string; status: string; region?: string }>;
  const mine = sandboxes.find(sandbox => sandbox.id === saved.id);
  report.check("the sandbox is running in the Railway account", mine?.status === "RUNNING", `${saved.id} ${mine?.status ?? "not found"} in ${mine?.region ?? "?"}`);
  const inside = inSandbox("status", "--json");
  let containers: Array<{ state: string }> = [];
  try {
    containers = JSON.parse(inside.out.slice(inside.out.indexOf("{"))).containers;
  } catch {}
  report.check("rlocal inside it reports the project's containers running", containers.filter(container => container.state === "running").length >= 9, `${containers.filter(container => container.state === "running").length} running`);

  report.suite("internet: reached from this machine over HTTPS");
  const address = await lookup(host("web"));
  report.check("the web domain resolves to a public address, not this machine", !/^(127\.|10\.|192\.168\.|::1$)/.test(address.address), `${host("web")} -> ${address.address}`);
  const web = await get("web", "/");
  const page = await web.text();
  report.check("the page is served with a certificate this machine trusts", web.status === 200 && page.includes("<h1>Launchpad</h1>"), `HTTP ${web.status} over TLS`);
  report.check("through Railway's edge", Boolean(web.headers.get("x-railway-edge")), `x-railway-edge: ${web.headers.get("x-railway-edge")}`);
  report.check("the page was given the API's real https URL", page.includes(`"apiUrl":"${url("api")}"`), url("api"));

  const status = async () => (await (await get("api", "/api/status")).json()) as any;
  let s = await status();
  report.check("api: its public domain variable is the published domain", s.api.publicDomain === host("api"), s.api.publicDomain);
  report.check("api reaches Postgres, Redis and the bucket", s.postgres.ok && s.redis.ok && s.bucket.ok, `${s.postgres.version}; redis counter ${s.redis.requests}; bucket ${s.bucket.bucket}`);
  report.check("api calls the function over the private network", s.function.ok && s.function.reply.service === "hello", s.function.url);
  report.check("the pre-deploy command ran", s.migrations.ok && s.migrations.runs >= 1, `${s.migrations.runs} run(s)`);
  const hello = await get("hello", "/");
  report.check("the function answers on its own domain", hello.status === 200 && ((await hello.json()) as any).service === "hello", `HTTP ${hello.status}`);
  const canvas = await get("canvas", "/");
  report.check("the canvas page is published", canvas.status === 200 && (await canvas.text()).includes("api</b>.DATABASE_URL"), `HTTP ${canvas.status}`);
  const cors = await get("api", "/api/notes", { headers: { origin: url("web") } });
  report.check("the API allows the web page's https origin (CORS)", cors.headers.get("access-control-allow-origin") === url("web"), cors.headers.get("access-control-allow-origin") ?? "missing");

  report.suite("internet: a request that crosses every service");
  const created = await get("api", "/api/notes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `over the internet ${new Date().toISOString()}` }) });
  const note = (await created.json()) as any;
  report.check("POST a note from this machine", created.status === 201, `note ${note.id}, ${note.objectKey}`);
  const processed = await until(async () => ((await (await get("api", "/api/notes")).json()) as any).notes.find((row: any) => row.id === note.id), row => Boolean(row?.processed_at), 20_000, 500);
  report.check("the worker in the sandbox processed it", Boolean(processed?.processed_at) && String(processed?.processed_by).startsWith("worker@"), processed?.processed_by ?? "not processed");
  const replicas = new Set<string>();
  for (let index = 0; index < 24; index += 1) replicas.add(((await (await get("api", "/api/notes")).json()) as any).servedBy);
  report.check("requests are balanced across 2 api replicas", replicas.size === 2, [...replicas].join(", "));

  report.suite("internet: driving rlocal inside the sandbox");
  const before = (await status()).cron.runs;
  const run = inSandbox("run", "heartbeat");
  s = await status();
  report.check("rlocal sandbox exec run heartbeat runs the cron function", run.status === 0 && s.cron.runs === before + 1, `${before} -> ${s.cron.runs} runs in ${seconds(run.ms)}`);
  const check = inSandbox("check", "--json");
  let checks: Array<{ ok: boolean }> = [];
  try {
    checks = JSON.parse(check.out.slice(check.out.indexOf("[")));
  } catch {}
  report.check("rlocal check passes inside the sandbox", check.status === 0 && checks.length > 0 && checks.every(result => result.ok), `${checks.filter(result => result.ok).length} of ${checks.length} passed`);

  report.suite("internet: a real browser");
  const browser = chromium();
  if (!browser) {
    report.check("headless Chromium is available", false, "skipped: no Chromium in the Playwright cache");
    return;
  }
  // The page fetches the API from the browser, cross-origin, so its tiles
  // only turn "ok" if DNS, TLS, CORS and every backend work together.
  const dom = spawnSync(browser, ["--headless", "--dump-dom", "--virtual-time-budget=8000", `${url("web")}/`], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).stdout ?? "";
  const okTiles = (dom.match(/class="state ok"/g) ?? []).length;
  const badTiles = (dom.match(/class="state bad"/g) ?? []).length;
  report.check("Chromium loads the page over HTTPS and all eight tiles report ok", okTiles === 8 && badTiles === 0, `${okTiles} ok, ${badTiles} unreachable`);
  report.check("and it shows the note posted above", dom.includes("over the internet"), "note rendered in the page");
  const shot = join(REPO, "docs", "shots", "sandbox-web-light.png");
  spawnSync(browser, ["--headless", `--screenshot=${shot}`, "--window-size=1180,1010", "--hide-scrollbars", "--virtual-time-budget=8000", `${url("web")}/`], { encoding: "utf8" });
  spawnSync(browser, ["--headless", "--blink-settings=preferredColorScheme=0", `--screenshot=${shot.replace("light", "dark")}`, "--window-size=1180,1010", "--hide-scrollbars", "--virtual-time-budget=8000", `${url("web")}/`], { encoding: "utf8" });
  report.check("a screenshot of it was saved as evidence", existsSync(shot), "docs/shots/sandbox-web-light.png");
}
