import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LAUNCH_ASSETS, LAUNCH_VERSION, discover, ensureLaunch, findLaunch, launchCachePath, parseLaunch, serviceAt } from "../src/launch.ts";

// Offline. src/launch.ts against launch's real output (captured from v0.3.2 on launchpad/ and on Railpack's examples)
// and against a stand-in binary; the real binary is run only when one is already installed.
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/launch.test.ts

const temp = (): string => realpathSync(mkdtempSync(join(tmpdir(), "rlocal-launch-test-")));

// launch v0.3.2 on launchpad/ (env lists cut to one entry) and on railpack/examples/node-next, as printed.
const LAUNCHPAD = `{"services":[{"name":"api","dir":"apps/api","runtimes":[{"language":"javascript","name":"node","package_manager":{"name":"npm"},"language_config":{"type":"node","corepack":false,"has_puppeteer":false,"has_playwright":false,"has_prisma":false,"has_sharp":false,"is_spa":false},"install":"npm install","start":"npm run start"}],"detected_by":["context:apps/api"]},{"name":"web","dir":"apps/web","runtimes":[{"language":"javascript","name":"node","package_manager":{"name":"npm"},"install":"npm install","start":"npm run start"}],"env":[{"key":"API_URL","detected_by":["apps/web/server.js"]}],"detected_by":["context:apps/web"]},{"name":"worker","dir":"apps/worker","runtimes":[{"language":"python","name":"python","package_manager":{"name":"pip"},"language_config":{"type":"python","has_manage_py":false,"main_file":"main.py","has_celery":false,"has_whitenoise":false},"start":"python main.py","dev":"python main.py"}],"env":[{"key":"DATABASE_URL","detected_by":["apps/worker/main.py"]}],"detected_by":["context:apps/worker"]}]}`;
const NEXT = `{"services":[{"name":"app","dir":".","runtimes":[{"language":"typescript","name":"node","version":"22","package_manager":{"name":"npm"},"framework":"next","install":"npm ci","build":"npm run build","start":"npm run start","dev":"npm run dev"}],"healthcheck":{"path":"/api/health"},"detected_by":["context:."]}]}`;

test("launch's output is read: the first runtime's language, and the first runtime that has each command", () => {
  const { services, warnings } = parseLaunch(LAUNCHPAD);
  assert.deepEqual(services.map(service => [service.name, service.dir, service.language, service.packageManager, service.start, service.dev]), [
    ["api", "apps/api", "javascript", "npm", "npm run start", undefined],
    ["web", "apps/web", "javascript", "npm", "npm run start", undefined],
    ["worker", "apps/worker", "python", "pip", "python main.py", "python main.py"],
  ]);
  assert.deepEqual(services[1]!.env, ["API_URL"]);
  assert.deepEqual(warnings, []);
  assert.equal(serviceAt(parseLaunch(LAUNCHPAD), "./apps/web/")?.name, "web");
  assert.equal(serviceAt(parseLaunch(LAUNCHPAD)), undefined, "launchpad's root is not itself a service");

  const next = serviceAt(parseLaunch(NEXT))!;
  assert.deepEqual([next.framework, next.install, next.build, next.dev, next.healthcheck], ["next", "npm ci", "npm run build", "npm run dev", { path: "/api/health" }]);

  const two = parseLaunch(`{"services":[{"name":"app","dir":".","runtimes":[{"language":"ruby","name":"ruby","start":"bin/rails s"},{"language":"javascript","name":"node","framework":"vite","dev":"npm run dev","package_manager":{"name":"pnpm","version":"9"}}]}]}`).services[0]!;
  assert.deepEqual([two.language, two.framework, two.packageManager, two.start, two.dev], ["ruby", "vite", "pnpm", "bin/rails s", "npm run dev"]);
});

test("what is not launch's output is refused, and nothing found is an empty list", () => {
  assert.deepEqual(parseLaunch(`{"services":[]}`), { services: [], warnings: [] });
  assert.throws(() => parseLaunch("error: no such file"), /not JSON/);
  assert.throws(() => parseLaunch(`{"service":[]}`), /no services list/);
  assert.throws(() => parseLaunch("[]"), /no services list/);
});

test("the binary is the one named or the cached one, never one on PATH", () => {
  const home = temp();
  assert.equal(findLaunch({}, home), undefined);
  assert.equal(findLaunch({ RLOCAL_LAUNCH: join(home, "absent") }, home), undefined, "a named binary that is not there is not replaced by another");
  const cached = launchCachePath(undefined, home);
  assert.equal(cached, join(home, ".cache", "railway-local", "bin", `launch-v${LAUNCH_VERSION}`, `${process.platform}-${process.arch}`, "launch"));
  mkdirSync(join(cached, ".."), { recursive: true });
  writeFileSync(cached, "");
  assert.equal(findLaunch({}, home), cached);
});

test("discover never throws: no binary, no directory, a failing binary and a lying one each say why", () => {
  const dir = temp();
  const script = (name: string, body: string): string => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const echo = script("echo-launch", `[ "$2" = "--format" ] && [ "$3" = "json" ] || exit 9\nprintf '%s' '${NEXT}'`);
  const found = discover(dir, { binary: echo });
  assert.ok(found.ok && found.discovery.services[0]!.dev === "npm run dev", JSON.stringify(found));

  assert.deepEqual(discover(join(dir, "absent"), { binary: echo }), { ok: false, reason: "not-a-directory", detail: join(dir, "absent") });
  const failed = discover(dir, { binary: script("fail-launch", "echo 'Error: boom' >&2; echo more >&2; exit 1") });
  assert.deepEqual(failed, { ok: false, reason: "failed", detail: "Error: boom" });
  const lying = discover(dir, { binary: script("lying-launch", "echo hello") });
  assert.deepEqual(lying, { ok: false, reason: "failed", detail: "launch: output is not JSON" });
  const gone = discover(dir, { binary: join(dir, "no-such-binary") });
  assert.ok(!gone.ok && gone.reason === "failed");
});

test("a download is kept only when its bytes are the pinned ones", async () => {
  const home = temp();
  await assert.rejects(ensureLaunch("win32-x64", { home }), /no build for win32-x64/);
  const wrong = (async () => new Response("not the archive")) as typeof fetch;
  await assert.rejects(ensureLaunch("linux-x64", { home, fetch: wrong }), /checksum mismatch/);
  const missing = (async () => new Response("", { status: 404 })) as typeof fetch;
  await assert.rejects(ensureLaunch("linux-x64", { home, fetch: missing }), /HTTP 404/);
  assert.equal(findLaunch({}, home), undefined);
  for (const { asset, sha256 } of Object.values(LAUNCH_ASSETS)) assert.match(`${asset} ${sha256}`, /^launch-[a-z0-9_-]+\.tar\.gz [0-9a-f]{64}$/);

  // An archive given as RLOCAL_LAUNCH_ARCHIVE (the release asset for this machine, already on disk) is unpacked for real.
  const archive = process.env.RLOCAL_LAUNCH_ARCHIVE;
  if (!archive) return;
  const bytes = readFileSync(archive);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), LAUNCH_ASSETS[`${process.platform}-${process.arch}`]!.sha256);
  const binary = await ensureLaunch(undefined, { home, fetch: (async () => new Response(bytes)) as typeof fetch });
  assert.equal(spawnSync(binary, ["--help"], { encoding: "utf8" }).status, 0);
  const real = discover(join(import.meta.dirname, "..", "launchpad"), { binary });
  assert.ok(real.ok);
  assert.deepEqual(real.discovery.services.map(service => [service.dir, service.start, service.dev]), [["apps/api", "npm run start", undefined], ["apps/web", "npm run start", undefined], ["apps/worker", "python main.py", "python main.py"]]);
});
