// The dev command of a service is found from its source (decision dev-command-is-found-not-asked): one test per rule
// of src/dev-command.ts, the platform's (express-agent's magicpack) and ours.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FRAMEWORK_FILES, detectDev, findDevCommand, nodePackageManager, platformDevCommand, pythonDeps, watchFormOf, type DevFiles } from "../src/dev-command.ts";

const tree = (files: Record<string, string>): DevFiles => ({ exists: path => path in files, read: path => files[path] });
const pkg = (body: Record<string, unknown>) => JSON.stringify(body);
const found = (files: Record<string, string>, start?: string) => {
  const dev = findDevCommand(tree(files), start);
  return dev ? `${dev.command} | ${dev.reload} | ${dev.by}` : undefined;
};

test("node: a dev script wins and is run through the package manager the lockfile names (node.rs :96, :114, :680)", () => {
  const scripts = { scripts: { dev: "vite", start: "node server.js" }, dependencies: { next: "15" } };
  assert.equal(found({ "package.json": pkg(scripts) }), "npm run dev | watches | platform");
  assert.equal(found({ "package.json": pkg(scripts), "pnpm-lock.yaml": "" }), "pnpm run dev | watches | platform");
  assert.equal(found({ "package.json": pkg(scripts), "yarn.lock": "" }), "yarn run dev | watches | platform");
  assert.equal(found({ "package.json": pkg(scripts), "bun.lock": "" }), "bun run dev | watches | platform");
  assert.equal(nodePackageManager(tree({ "package-lock.json": "", "bun.lock": "" })), "npm", "package-lock.json is looked for first");
  assert.equal(nodePackageManager(tree({ "yarn.lock": "", ".yarnrc.yml": "" })), "yarn");
  assert.equal(nodePackageManager(tree({ "yarn.lock": "" })), "yarn-classic");
  assert.equal(nodePackageManager(tree({ ".bun-version": "1" })), "bun");
});

test("node: with no dev script the framework found among the dependencies gives it, through the package manager's exec (node.rs :63-81, :874-895)", () => {
  const withDep = (dep: string, lock: Record<string, string> = {}) => found({ "package.json": pkg({ dependencies: { [dep]: "1" } }), ...lock });
  assert.equal(withDep("next"), "npx next dev | on-request | platform");
  assert.equal(withDep("nuxt", { "pnpm-lock.yaml": "" }), "pnpm exec nuxt dev | on-request | platform");
  assert.equal(withDep("@remix-run/node", { "yarn.lock": "" }), "yarn exec remix dev | on-request | platform");
  assert.equal(withDep("@react-router/dev"), "npx remix dev | on-request | platform");
  assert.equal(withDep("@tanstack/start"), "npx vinxi dev | on-request | platform");
  assert.equal(withDep("@sveltejs/kit", { "bun.lockb": "" }), "bunx vite dev | on-request | platform");
  assert.equal(withDep("astro"), "npx astro dev | on-request | platform");
  assert.equal(withDep("gatsby"), "npx gatsby develop | on-request | platform");
  assert.equal(withDep("vite"), "npx vite dev | on-request | platform");
  assert.equal(withDep("@angular/core"), "npx ng serve | on-request | platform");
  // Frameworks their table names and gives no dev command for: nothing from this rule.
  for (const dep of ["hono", "elysia", "vue", "react"]) assert.equal(withDep(dep), undefined, dep);
  // The first pattern in their order wins, by substring as theirs does.
  assert.equal(found({ "package.json": pkg({ dependencies: { vite: "1", react: "1" }, devDependencies: { next: "1" } }) }), "npx next dev | on-request | platform");
});

test("deno: a dev task (deno.rs :74)", () => {
  assert.equal(found({ "deno.json": pkg({ tasks: { dev: "deno run --watch main.ts" } }) }), "deno task dev | watches | platform");
  assert.equal(found({ "deno.json": pkg({ tasks: { start: "deno run main.ts" } }) }), undefined);
});

test("python: the framework among the dependencies and the main file (python.rs :61-72, :615, :840)", () => {
  assert.equal(found({ "requirements.txt": "Django==5.0\n", "manage.py": "" }), "python manage.py runserver | watches | platform");
  assert.equal(found({ "requirements.txt": "fastapi\nuvicorn[standard]>=0.30\n", "app.py": "" }), "uvicorn app:app --reload --host 0.0.0.0 --port ${PORT:-8000} | watches | platform");
  assert.equal(found({ "pyproject.toml": '[project]\ndependencies = ["starlette>=0.4", "uvicorn"]\n' }), "uvicorn main:app --reload --host 0.0.0.0 --port ${PORT:-8000} | watches | platform");
  assert.equal(found({ "requirements.txt": "flask\n" }), "flask run --debug | watches | platform");
  assert.equal(found({ "requirements.txt": "streamlit\n" }), "streamlit run app.py | on-request | platform");
  assert.equal(found({ "requirements.txt": "gradio\n", "main.py": "" }), "python main.py | none | platform");
  assert.equal(found({ "requirements.txt": "uvicorn\n", "server.py": "" }), "uvicorn server:app --reload --host 0.0.0.0 --port ${PORT:-8000} | watches | platform");
  assert.equal(found({ "main.py": "" }), "python main.py | none | platform", "a main file and nothing else: run again, never watched");
  assert.equal(found({ "requirements.txt": "fastapi\n", "main.py": "" }), "python main.py | none | platform", "fastapi without uvicorn falls to the main file");
  assert.equal(found({ "requirements.txt": "requests\n" }), undefined);
  assert.deepEqual(pythonDeps(tree({ "requirements.txt": "# c\nFlask==3\nuvicorn[standard]>=1\n" })).sort(), ["flask", "uvicorn"]);
});

test("ruby, php, elixir, go, java, rust: their dev commands (ruby.rs :406, php.rs :79, elixir.rs :91, go.rs :89, java.rs :121, rust_lang.rs :97)", () => {
  assert.equal(found({ Gemfile: 'gem "rails", "~> 8"\n' }), "bundle exec bin/rails server | on-request | platform");
  assert.equal(found({ Gemfile: "gem 'sinatra'\n" }), "bundle exec ruby app.rb | none | platform");
  assert.equal(found({ Gemfile: "gem 'hanami'\n" }), "bundle exec hanami server | none | platform");
  assert.equal(found({ Gemfile: "gem 'rack'\n", "config.ru": "" }), "bundle exec rackup config.ru | none | platform");
  assert.equal(found({ Gemfile: "gem 'rack'\n" }), undefined);
  assert.equal(found({ "composer.json": pkg({ require: { "laravel/framework": "11" } }) }), "php artisan serve | on-request | platform");
  assert.equal(found({ artisan: "" }), "php artisan serve | on-request | platform");
  assert.equal(found({ "composer.json": pkg({ require: { "slim/slim": "4" } }) }), "php -S 0.0.0.0:8000 -t public | on-request | platform");
  assert.equal(found({ "index.php": "" }), "php -S 0.0.0.0:8000 | on-request | platform");
  assert.equal(found({ "mix.exs": "defp deps do [{:phoenix, \"~> 1.7\"}] end" }), "mix phx.server | on-request | platform");
  assert.equal(found({ "mix.exs": "defp deps do [] end" }), "mix run --no-halt | none | platform");
  assert.equal(found({ "go.mod": "module x" }), "go run . | none | platform");
  assert.equal(found({ "pom.xml": "<artifactId>spring-boot-starter</artifactId>", mvnw: "" }), "./mvnw spring-boot:run | none | platform");
  assert.equal(found({ "pom.xml": "<artifactId>quarkus-core</artifactId>" }), "mvn quarkus:dev | on-request | platform");
  assert.equal(found({ "pom.xml": "<artifactId>micronaut</artifactId>" }), "mvn mn:run | none | platform");
  assert.equal(found({ "pom.xml": "<project/>" }), "mvn compile exec:java | none | platform");
  assert.equal(found({ "build.gradle": "id 'org.springframework.boot' // spring-boot", gradlew: "" }), "./gradlew bootRun | none | platform");
  assert.equal(found({ "build.gradle.kts": "quarkus" }), "gradle quarkusDev | on-request | platform");
  assert.equal(found({ "build.gradle": "application" }), "gradle run | none | platform");
  assert.equal(found({ "Cargo.toml": "[package]" }), "cargo run | none | platform");
});

test("the configuration-file table gives a dev command where the package rules give none (framework.rs :21-84)", () => {
  assert.equal(found({ "package.json": pkg({}), "nest-cli.json": "{}" }), "nest start --watch | watches | platform");
  assert.equal(found({ "hugo.toml": "" }), "hugo server -D | on-request | platform");
  assert.equal(found({ "mkdocs.yml": "" }), "mkdocs serve | watches | platform");
  assert.equal(found({ "vite.config.ts": "" }), "vite | on-request | platform");
  assert.equal(found({ "config/environment.rb": "" }), "rails server | on-request | platform");
  // Every file name of their table that has a dev command is here, and none without a command.
  assert.equal(Object.keys(FRAMEWORK_FILES).length, 51);
  for (const row of Object.values(FRAMEWORK_FILES)) assert.ok(row.dev && row.id);
});

test("ours: where their rules give nothing for a plain entry point, the runtime's own watch form of the SAME start command; and in place of a rule that only runs the entry point again", () => {
  const api = { "package.json": pkg({ scripts: { start: "bun run src/index.ts" } }), "src/index.ts": "" };
  assert.equal(found(api, "bun run src/index.ts"), "bun --watch run src/index.ts | watches | ours");
  assert.equal(found(api, "bun src/index.ts"), "bun --watch run src/index.ts | watches | ours");
  assert.equal(found(api, "bun run start"), "bun --watch run src/index.ts | watches | ours", "the package manager's start is read through the start script");
  assert.equal(found({ "package.json": pkg({}), "server.js": "" }, "node server.js"), "node --watch server.js | watches | ours");
  assert.equal(found({ "server.mjs": "" }, "exec node --enable-source-maps ./server.mjs"), "node --watch --enable-source-maps ./server.mjs | watches | ours");
  assert.equal(found({ "main.ts": "" }, "deno run -A main.ts"), "deno run --watch -A main.ts | watches | ours");
  // Not a plain entry point, or already a watcher, or a file that is not there: nothing of ours.
  for (const start of ["node server.js && echo done", "node --watch server.js", "bun --hot src/index.ts", "node missing.js", "npm run build", "./bin/server", ""]) assert.equal(watchFormOf(start, tree({ "server.js": "", "src/index.ts": "" })), undefined, start);
  // A platform rule that watches or serves on request is never replaced by ours.
  assert.equal(found({ "package.json": pkg({ scripts: { dev: "x" } }), "server.js": "" }, "node server.js"), "npm run dev | watches | platform");
  // Their python main-file rule only runs it again: with no watch form of ours for python it stands, and is restarted on edit.
  assert.equal(found({ "main.py": "" }, "python main.py"), "python main.py | none | platform");
  assert.equal(found({}, "python main.py"), undefined);
});

test("detection: what was read of the source and every candidate with its rule, the chosen one first", () => {
  const seen = detectDev(tree({ "package.json": pkg({ scripts: { start: "node server.js", build: "tsc" }, dependencies: { vite: "5" } }), "pnpm-lock.yaml": "", "server.js": "", "vite.config.ts": "" }), "node server.js");
  assert.deepEqual([seen.language, seen.framework, seen.packageManager, seen.scripts, seen.entryPoints, seen.start], ["node", "vite", "pnpm", { start: "node server.js", build: "tsc" }, ["server.js"], "node server.js"]);
  // The platform's rule that reloads is first; ours (the watch form of the start command) and the configuration file's follow.
  assert.deepEqual(seen.candidates.map(each => [each.command, each.by]), [["pnpm exec vite dev", "platform"], ["node --watch server.js", "ours"], ["vite", "platform"]]);
  assert.match(seen.candidates[0]!.rule, /framework vite/);
  assert.equal(findDevCommand(tree({ "package.json": pkg({ dependencies: { vite: "5" } }), "pnpm-lock.yaml": "" }))!.command, seen.candidates[0]!.command);
  // A platform rule that does not reload comes after ours; with nothing known, no candidate and only the facts.
  assert.deepEqual(detectDev(tree({ "main.py": "", "requirements.txt": "requests\n" })).candidates.map(each => each.command), ["python main.py"]);
  assert.deepEqual(detectDev(tree({ "run.sh": "" }), "./run.sh"), { start: "./run.sh", candidates: [] });
  assert.equal(platformDevCommand(tree({ "package.json": pkg({ scripts: { start: "node server.js" } }), "server.js": "" })), undefined, "the platform's rules alone give nothing for a plain entry point");
});
