// The dev command of a service (decisions dev-command-is-found-not-asked, detection-is-launch): the platform's rules
// are launch's answer (src/launch.ts, tested in test/launch.test.ts); here, what rlocal adds to it in
// src/dev-command.ts: the watch form of the declared start command, how each dev command reloads, and the order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { detectDev, findDevCommand, reloadClass, watchFormOf, type DevFiles, type LaunchSaid } from "../src/dev-command.ts";
import { parseLaunch, serviceAt } from "../src/launch.ts";

const tree = (files: Record<string, string>): DevFiles => ({ exists: path => path in files, read: path => files[path] });
const pkg = (body: Record<string, unknown>) => JSON.stringify(body);
/** launch's answer for a root, from its own JSON shape. */
const launch = (runtime: Record<string, unknown>): LaunchSaid => ({ ok: true, service: serviceAt(parseLaunch(JSON.stringify({ services: [{ name: "app", dir: ".", runtimes: [{ language: "javascript", name: "node", ...runtime }] }] })))! });
const nothing: LaunchSaid = { ok: true, service: serviceAt(parseLaunch(JSON.stringify({ services: [{ name: "app", dir: ".", runtimes: [{ language: "javascript", name: "node", start: "npm run start" }] }] })))! };

test("ours: the runtime's own watch form of the DECLARED start command, for a plain entry point", () => {
  const api = { "package.json": pkg({ scripts: { start: "bun run src/index.ts" } }), "src/index.ts": "" };
  const form = (files: Record<string, string>, start: string) => watchFormOf(start, tree(files))?.command;
  assert.equal(form(api, "bun run src/index.ts"), "bun --watch run src/index.ts");
  assert.equal(form(api, "bun src/index.ts"), "bun --watch run src/index.ts");
  assert.equal(form(api, "bun run start"), "bun --watch run src/index.ts", "the package manager's start is read through the start script");
  assert.equal(form({ "package.json": pkg({}), "server.js": "" }, "node server.js"), "node --watch server.js");
  assert.equal(form({ "server.mjs": "" }, "exec node --enable-source-maps ./server.mjs"), "node --watch --enable-source-maps ./server.mjs");
  assert.equal(form({ "main.ts": "" }, "deno run -A main.ts"), "deno run --watch -A main.ts");
  assert.deepEqual(watchFormOf("node server.js", tree({ "server.js": "" })), { command: "node --watch server.js", reload: "watches", rule: "node's own watch form of the start command (node server.js)", by: "ours" });
  // Not a plain entry point, or already a watcher, or a file that is not there: nothing of ours.
  for (const start of ["node server.js && echo done", "node --watch server.js", "bun --hot src/index.ts", "node missing.js", "npm run build", "./bin/server", "python main.py", ""]) assert.equal(watchFormOf(start, tree({ "server.js": "", "src/index.ts": "", "main.py": "" })), undefined, start);
});

test("how a dev command reloads: by its own words, through the script it runs, by the framework; a script called dev is taken to watch; anything else does not notice a change", () => {
  // Its own words.
  for (const command of ["npx next dev", "pnpm exec vite dev", "vite", "bundle exec bin/rails server", "php artisan serve", "php -S 0.0.0.0:8000 -t public", "mix phx.server", "mvn quarkus:dev", "streamlit run app.py"]) assert.equal(reloadClass(command), "on-request", command);
  for (const command of ["node --watch server.js", "bun --hot src/index.ts", "uvicorn main:app --reload --host 0.0.0.0", "flask run --debug", "python manage.py runserver", "nest start --watch", "nodemon server.js", "tsx watch src/index.ts"]) assert.equal(reloadClass(command), "watches", command);
  for (const command of ["python main.py", "go run .", "cargo run", "bundle exec ruby app.rb", "./gradlew bootRun", "mix run --no-halt", "vitest", "next build"]) assert.equal(reloadClass(command), "none", command);
  // Through the script the package manager runs.
  const scripts = (dev: string) => tree({ "package.json": pkg({ scripts: { dev, start: "node server.js" } }) });
  assert.equal(reloadClass("npm run dev", undefined, scripts("vite --port 3000")), "on-request");
  assert.equal(reloadClass("pnpm run dev", undefined, scripts("tsx watch src/index.ts")), "watches");
  assert.equal(reloadClass("deno task dev", undefined, tree({ "deno.json": pkg({ tasks: { dev: "deno run --watch main.ts" } }) })), "watches");
  // The script says nothing of it: the framework, then the name.
  assert.equal(reloadClass("npm run dev", "next", scripts("node scripts/dev.js")), "on-request");
  assert.equal(reloadClass("npm run dev", undefined, scripts("node scripts/dev.js")), "watches", "a script called dev is taken to be a dev server");
  assert.equal(reloadClass("turbo run dev --filter=web"), "none");
  assert.equal(reloadClass("npm run start", undefined, scripts("x")), "none");
});

test("the order: launch's dev command when it reloads by itself, then the watch form of the declared start, then launch's dev command that does not reload; no launch, no second rule set", () => {
  const web = tree({ "package.json": pkg({ scripts: { dev: "next dev", start: "node server.js" } }), "server.js": "" });
  const seen = detectDev(launch({ framework: "next", start: "npm run start", dev: "npm run dev", package_manager: { name: "pnpm" } }), web, "node server.js");
  assert.deepEqual(seen.candidates, [
    { command: "npm run dev", reload: "on-request", rule: "launch's dev command (framework next)", by: "launch" },
    { command: "node --watch server.js", reload: "watches", rule: "node's own watch form of the start command (node server.js)", by: "ours" },
  ]);
  // launch's whole answer is kept, and its start and package manager change nothing: the declared start is what is said and used.
  assert.deepEqual([seen.launch?.framework, seen.launch?.packageManager, seen.launch?.start, seen.start, seen.launchSaid], ["next", "pnpm", "npm run start", "node server.js", undefined]);
  // A dev command that does not reload comes after ours.
  assert.deepEqual(detectDev(launch({ language: "python", dev: "python main.py" }), tree({ "server.js": "" }), "node server.js").candidates.map(each => [each.command, each.reload]), [["node --watch server.js", "watches"], ["python main.py", "none"]]);
  assert.deepEqual(findDevCommand(launch({ language: "python", dev: "python main.py" }), tree({ "main.py": "" }), "python main.py"), { command: "python main.py", reload: "none", rule: "launch's dev command", by: "launch" });
  // launch gives no dev command (the fixture app's api and web): ours alone; and with no plain entry point, nothing.
  assert.deepEqual(detectDev(nothing, tree({ "server.js": "" }), "node server.js").candidates.map(each => each.by), ["ours"]);
  assert.deepEqual(detectDev(nothing, tree({ "run.sh": "" }), "./run.sh").candidates, []);
  // The same command from both is one candidate.
  assert.equal(detectDev(launch({ dev: "node --watch server.js" }), tree({ "server.js": "" }), "node server.js").candidates.length, 1);
  // launch not installed, failed, or no service at this root: no second rule set, and the reason is kept to be said.
  const absent = detectDev({ ok: false, reason: "launch v0.3.2 is not installed here, so only rlocal's own watch form was looked for" }, tree({ "server.js": "" }), "node server.js");
  assert.deepEqual([absent.candidates.map(each => each.command), absent.launch, absent.launchSaid], [["node --watch server.js"], undefined, "launch v0.3.2 is not installed here, so only rlocal's own watch form was looked for"]);
  assert.equal(detectDev({ ok: true, service: undefined }, tree({}), "./run.sh").launchSaid, "launch found no service at this service's root");
});
