// The dev command of a service, found from its source: nobody is asked for it (decision dev-command-is-found-not-asked).
//
// The rules are the platform's own: express-agent's magicpack, read at monorepo commit 6f6c85bcf0 and ported by hand,
// the dev-command rules only (and the language, package manager and framework they need). Nothing of express-agent is
// called. Sources, under packages/express-agent/src/magicpack:
//   signals/package/node.rs       :96 `<pm> run <script>`, :114-118 a `dev` script, else :874-895 infer_node_dev_command;
//                                 :63-81 the framework by dependency name (a substring match, in this order);
//                                 :680-698 the package manager by lockfile
//   signals/package/deno.rs       :74 `deno task dev`
//   signals/package/python.rs     :61-72 the framework by dependency, :615 the main file, :840 infer_python_dev_command
//   signals/package/ruby.rs       :64-69 the framework by gem, :406 infer_ruby_dev_command
//   signals/package/php.rs        :54-69 the framework, :79 the dev command
//   signals/package/elixir.rs     :91   go.rs :89-92   java.rs :121-136   rust_lang.rs :97
//   signals/framework.rs          :21-84 the table of configuration files (applied here when the package rules give none;
//                                 the signals run package then framework, docs/magicpack.md :51; how the two merge in
//                                 express-agent was not read further than that)
// Where their rules give nothing for a plain entry point (`bun run src/index.ts`, `node server.js`), OURS add the
// runtime's own watch form of the SAME start command. Each rule says whose it is (`by`).
//
// A found command is a guess: the daemon tries it (healthy within the service's start bound) and falls back to the
// production start command on the mounted tree when it does not come up. `reload` says what an edit needs:
//   "watches"     the command restarts or reloads itself on a change, and says so in its output: an edit is live when
//                 output is seen after the write and the service is healthy; none seen, and it is restarted
//   "on-request"  the next request is served from the files as they are (a dev server that compiles on demand, PHP):
//                 nothing to wait for and nothing to see
//   "none"        the command does not notice a change: the container is restarted on an edit
// Pure: reads only through the `files` it is given.

export interface DevFiles {
  exists(path: string): boolean;
  read(path: string): string | undefined;
}

export type DevReload = "watches" | "on-request" | "none";

export interface DevCommand {
  command: string;
  reload: DevReload;
  /** The rule that gave it, in words: "package.json has a dev script", "framework next (a dependency)". */
  rule: string;
  /** Whose rule: the platform's (express-agent's magicpack) or rlocal's own addition. */
  by: "platform" | "ours";
}

type Json = Record<string, unknown>;
const json = (text: string | undefined): Json | undefined => {
  try {
    const parsed = JSON.parse(text ?? "") as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Json) : undefined;
  } catch {
    return undefined;
  }
};
const keysOf = (value: unknown): string[] => (value && typeof value === "object" ? Object.keys(value as Json) : []);

/** node.rs :680: the package manager by lockfile; npm when none says. */
export function nodePackageManager(files: DevFiles): "npm" | "pnpm" | "yarn" | "yarn-classic" | "bun" {
  if (files.exists("package-lock.json")) return "npm";
  if (files.exists("pnpm-lock.yaml")) return "pnpm";
  if (files.exists("yarn.lock")) return files.exists(".yarnrc.yml") ? "yarn" : "yarn-classic";
  if (files.exists("bun.lockb") || files.exists("bun.lock") || files.exists(".bun-version")) return "bun";
  return "npm";
}

/** common.rs :224: the first pattern that is a substring of any dependency's name. */
const frameworkOf = (deps: string[], patterns: Array<[string, string]>): string | undefined => patterns.find(([pattern]) => deps.some(dep => dep.includes(pattern)))?.[1];

const NODE_FRAMEWORKS: Array<[string, string]> = [
  ["next", "next"], ["nuxt", "nuxt"], ["@remix-run/", "remix"], ["@react-router/dev", "react-router"], ["@tanstack/start", "tanstack-start"],
  ["@sveltejs/kit", "sveltekit"], ["@sveltejs/adapter-node", "sveltekit"], ["astro", "astro"], ["gatsby", "gatsby"], ["hono", "hono"],
  ["elysia", "elysia"], ["vite", "vite"], ["@angular/core", "angular"], ["@angular/cli", "angular"], ["vue", "vue"], ["react", "react"],
];
/** node.rs :874 infer_node_dev_command. */
const NODE_DEV: Record<string, string> = { next: "next dev", nuxt: "nuxt dev", remix: "remix dev", "react-router": "remix dev", sveltekit: "vite dev", astro: "astro dev", gatsby: "gatsby develop", vite: "vite dev", angular: "ng serve", "tanstack-start": "vinxi dev" };
const NODE_EXEC: Record<string, string> = { bun: "bunx", pnpm: "pnpm exec", yarn: "yarn exec", "yarn-classic": "yarn exec", npm: "npx" };

/** framework.rs :21-84: a configuration file's name -> the framework and its dev command. Only rows that have one. */
export const FRAMEWORK_FILES: Record<string, { id: string; dev: string; reload: DevReload }> = Object.fromEntries(
  (
    [
      [["next.config.js", "next.config.mjs", "next.config.ts"], "nextjs", "next dev", "on-request"],
      [["nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs"], "nuxt", "nuxt dev", "on-request"],
      [["svelte.config.js"], "sveltekit", "vite dev", "on-request"],
      [["astro.config.mjs", "astro.config.ts", "astro.config.js"], "astro", "astro dev", "on-request"],
      [["gatsby-config.js", "gatsby-config.ts"], "gatsby", "gatsby develop", "on-request"],
      [["remix.config.js", "remix.config.ts"], "remix", "remix vite:dev", "on-request"],
      [["solidstart.config.ts", "solidstart.config.js"], "solid-start", "vinxi dev", "on-request"],
      [["redwood.toml"], "redwoodjs", "rw dev", "on-request"],
      [["blitz.config.ts", "blitz.config.js"], "blitzjs", "blitz dev", "on-request"],
      [["angular.json"], "angular", "ng serve", "on-request"],
      [["vite.config.js", "vite.config.ts", "vite.config.mjs"], "vite", "vite", "on-request"],
      [["nest-cli.json"], "nestjs", "nest start --watch", "watches"],
      [["quasar.config.js"], "quasar", "quasar dev", "on-request"],
      [["ionic.config.json"], "ionic", "ionic serve", "on-request"],
      [["stencil.config.ts", "stencil.config.js"], "stencil", "stencil build --dev --watch --serve", "watches"],
      [["hugo.toml", "hugo.yaml", "hugo.json"], "hugo", "hugo server -D", "on-request"],
      [[".eleventy.js", "eleventy.config.js", "eleventy.config.mjs", "eleventy.config.cjs"], "eleventy", "eleventy --serve", "watches"],
      [["docusaurus.config.js", "docusaurus.config.ts"], "docusaurus", "docusaurus start", "on-request"],
      [["gridsome.config.js"], "gridsome", "gridsome develop", "on-request"],
      [["mkdocs.yml"], "mkdocs", "mkdocs serve", "watches"],
      [["sanity.config.ts", "sanity.config.js", "sanity.json"], "sanity", "sanity dev", "on-request"],
      [["payload.config.ts", "payload.config.js"], "payload", "payload dev", "on-request"],
      [["keystone.ts", "keystone.js"], "keystone", "keystone dev", "on-request"],
      [["manage.py"], "django", "python manage.py runserver", "watches"],
      [["pelicanconf.py"], "pelican", "pelican --listen --autoreload", "watches"],
      [["config/environment.rb"], "rails", "rails server", "on-request"],
      [["artisan"], "laravel", "php artisan serve", "on-request"],
      [["symfony.lock"], "symfony", "symfony serve", "on-request"],
    ] as Array<[string[], string, string, DevReload]>
  ).flatMap(([names, id, dev, reload]) => names.map(name => [name, { id, dev, reload }])),
);

/** The JS frameworks whose dev server serves the next request from the files as they are. */
const NODE_ON_REQUEST = new Set(Object.keys(NODE_DEV));

function nodeDev(files: DevFiles): DevCommand | undefined {
  const pkg = json(files.read("package.json"));
  if (!pkg) return undefined;
  const pm = nodePackageManager(files);
  if (typeof (pkg.scripts as Json | undefined)?.dev === "string") return { command: `${pm === "yarn-classic" ? "yarn" : pm} run dev`, reload: "watches", rule: "package.json has a dev script", by: "platform" };
  const deps = [...keysOf(pkg.dependencies), ...keysOf(pkg.devDependencies), ...keysOf(pkg.peerDependencies), ...keysOf(pkg.optionalDependencies)];
  const framework = frameworkOf(deps, NODE_FRAMEWORKS);
  const dev = framework ? NODE_DEV[framework] : undefined;
  return dev ? { command: `${NODE_EXEC[pm]} ${dev}`, reload: NODE_ON_REQUEST.has(framework!) ? "on-request" : "watches", rule: `framework ${framework} (a dependency in package.json)`, by: "platform" } : undefined;
}

function denoDev(files: DevFiles): DevCommand | undefined {
  const config = json(files.read("deno.json")) ?? json(files.read("deno.jsonc"));
  return config && typeof (config.tasks as Json | undefined)?.dev === "string" ? { command: "deno task dev", reload: "watches", rule: "deno.json has a dev task", by: "platform" } : undefined;
}

/** Dependency names a Python project declares, lower case: requirements.txt lines and the quoted names in pyproject.toml / Pipfile. */
export function pythonDeps(files: DevFiles): string[] {
  const names = new Set<string>();
  for (const line of (files.read("requirements.txt") ?? "").split("\n")) {
    const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line)?.[1];
    if (name && !line.trim().startsWith("#")) names.add(name.toLowerCase());
  }
  for (const text of [files.read("pyproject.toml") ?? "", files.read("Pipfile") ?? ""]) {
    for (const match of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~^].*?)?["']/g)) names.add(match[1]!.toLowerCase());
    for (const match of text.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*["'{]/gm)) names.add(match[1]!.toLowerCase());
  }
  return [...names];
}

const PYTHON_FRAMEWORKS: Array<[string, string]> = [["django", "django"], ["flask", "flask"], ["fastapi", "fastapi"], ["starlette", "starlette"], ["tornado", "tornado"], ["sanic", "sanic"], ["streamlit", "streamlit"], ["gradio", "gradio"], ["python-fasthtml", "fasthtml"]];
const PYTHON_MAIN = ["main.py", "app.py", "start.py", "bot.py", "hello.py", "server.py", "wsgi.py", "asgi.py"];

/** python.rs :840 infer_python_dev_command. */
function pythonDev(files: DevFiles): DevCommand | undefined {
  if (!["requirements.txt", "pyproject.toml", "Pipfile", "setup.py", "uv.lock", ...PYTHON_MAIN].some(name => files.exists(name))) return undefined;
  const deps = pythonDeps(files);
  const framework = frameworkOf(deps, PYTHON_FRAMEWORKS);
  const main = PYTHON_MAIN.find(name => files.exists(name));
  const uvicorn = deps.includes("uvicorn");
  const module = (main ?? "main.py").replace(/\.py$/, "");
  const serve = `uvicorn ${module}:app --reload --host 0.0.0.0 --port \${PORT:-8000}`;
  if (framework === "django") return { command: "python manage.py runserver", reload: "watches", rule: "framework django", by: "platform" };
  if ((framework === "fastapi" || framework === "fasthtml" || framework === "starlette") && uvicorn) return { command: serve, reload: "watches", rule: `framework ${framework} with uvicorn`, by: "platform" };
  if (framework === "flask") return { command: "flask run --debug", reload: "watches", rule: "framework flask", by: "platform" };
  if (framework === "streamlit") return { command: `streamlit run ${main ?? "app.py"}`, reload: "on-request", rule: "framework streamlit", by: "platform" };
  if (framework === "gradio") return { command: `python ${main ?? "app.py"}`, reload: "none", rule: "framework gradio", by: "platform" };
  if (!main) return undefined;
  return uvicorn ? { command: serve, reload: "watches", rule: `uvicorn and ${main}`, by: "platform" } : { command: `python ${main}`, reload: "none", rule: `a Python main file (${main})`, by: "platform" };
}

/** ruby.rs :406 infer_ruby_dev_command. */
function rubyDev(files: DevFiles): DevCommand | undefined {
  const gemfile = files.read("Gemfile");
  if (gemfile === undefined) return undefined;
  const gems = [...gemfile.matchAll(/gem[ \t]+['"]([^'"]+)['"]/g)].map(match => match[1]!);
  const framework = frameworkOf(gems, [["rails", "rails"], ["sinatra", "sinatra"], ["hanami", "hanami"]]);
  if (framework === "rails") return { command: "bundle exec bin/rails server", reload: "on-request", rule: "framework rails", by: "platform" };
  if (framework === "sinatra") return { command: "bundle exec ruby app.rb", reload: "none", rule: "framework sinatra", by: "platform" };
  if (framework === "hanami") return { command: "bundle exec hanami server", reload: "none", rule: "framework hanami", by: "platform" };
  return files.exists("config.ru") ? { command: "bundle exec rackup config.ru", reload: "none", rule: "a config.ru", by: "platform" } : undefined;
}

/** php.rs :54-83. */
function phpDev(files: DevFiles): DevCommand | undefined {
  const composer = json(files.read("composer.json"));
  if (!composer && !files.exists("index.php") && !files.exists("artisan")) return undefined;
  const deps = [...keysOf(composer?.require), ...keysOf(composer?.["require-dev"])];
  const framework = frameworkOf(deps, [["laravel/framework", "laravel"], ["symfony/framework-bundle", "symfony"], ["slim/slim", "slim"], ["cakephp/cakephp", "cakephp"], ["codeigniter4/framework", "codeigniter"]]) ?? (files.exists("artisan") ? "laravel" : undefined);
  if (framework === "laravel") return { command: "php artisan serve", reload: "on-request", rule: "framework laravel", by: "platform" };
  if (framework) return { command: "php -S 0.0.0.0:8000 -t public", reload: "on-request", rule: `framework ${framework}`, by: "platform" };
  return { command: "php -S 0.0.0.0:8000", reload: "on-request", rule: "a PHP project", by: "platform" };
}

/** elixir.rs :91. */
function elixirDev(files: DevFiles): DevCommand | undefined {
  const mix = files.read("mix.exs");
  if (mix === undefined) return undefined;
  return /\{\s*:phoenix\s*,/.test(mix) ? { command: "mix phx.server", reload: "on-request", rule: "phoenix in mix.exs", by: "platform" } : { command: "mix run --no-halt", reload: "none", rule: "a mix project", by: "platform" };
}

/** go.rs :89: `go run .` (their binary target, when there is one under cmd/, is not ported: the try decides). */
function goDev(files: DevFiles): DevCommand | undefined {
  return files.exists("go.mod") ? { command: "go run .", reload: "none", rule: "a Go module", by: "platform" } : undefined;
}

/** java.rs :121-136. */
function javaDev(files: DevFiles): DevCommand | undefined {
  const maven = files.exists("pom.xml");
  const gradleFile = ["build.gradle", "build.gradle.kts"].find(name => files.exists(name));
  if (!maven && !gradleFile) return undefined;
  const content = files.read(maven ? "pom.xml" : gradleFile!) ?? "";
  const framework = frameworkOf([content], [["spring-boot", "spring-boot"], ["org.springframework.boot", "spring-boot"], ["quarkus", "quarkus"], ["micronaut", "micronaut"], ["vertx", "vertx"], ["grails", "grails"]]);
  const prefix = maven ? (files.exists("mvnw") ? "./mvnw" : "mvn") : files.exists("gradlew") ? "./gradlew" : "gradle";
  const goal = maven ? (framework === "spring-boot" ? "spring-boot:run" : framework === "quarkus" ? "quarkus:dev" : framework === "micronaut" ? "mn:run" : "compile exec:java") : framework === "spring-boot" || framework === "grails" ? "bootRun" : framework === "quarkus" ? "quarkusDev" : "run";
  return { command: `${prefix} ${goal}`, reload: framework === "quarkus" ? "on-request" : "none", rule: framework ? `framework ${framework} (${maven ? "maven" : "gradle"})` : `a ${maven ? "maven" : "gradle"} project`, by: "platform" };
}

/** rust_lang.rs :97. */
function rustDev(files: DevFiles): DevCommand | undefined {
  return files.exists("Cargo.toml") ? { command: "cargo run", reload: "none", rule: "a Cargo project", by: "platform" } : undefined;
}

function frameworkFileDev(files: DevFiles): DevCommand | undefined {
  for (const [name, row] of Object.entries(FRAMEWORK_FILES)) if (files.exists(name)) return { command: row.dev, reload: row.reload, rule: `framework ${row.id} (${name})`, by: "platform" };
  return undefined;
}

/**
 * OURS: the runtime's own watch form of the same start command, for a plain entry point. `bun [run] <file>` becomes
 * `bun --watch run <file>`; `node <file>` becomes `node --watch <file>`; `deno run ... <file>` gains `--watch`.
 * `<pm> start` / `<pm> run start` is read through package.json's start script once. A start command with a shell
 * operator, a flag before the file that is not understood, or a script that is not a file: nothing.
 */
export function watchFormOf(start: string | undefined, files: DevFiles): DevCommand | undefined {
  let command = (start ?? "").trim().replace(/^exec\s+/, "");
  const script = /^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+start$/.exec(command);
  if (script) command = String((json(files.read("package.json"))?.scripts as Json | undefined)?.start ?? "").trim();
  if (!command || /[;&|<>()`$]/.test(command)) return undefined;
  const words = command.split(/\s+/);
  const entry = (word: string | undefined) => Boolean(word && /\.(?:[cm]?[jt]sx?)$/.test(word) && files.exists(word.replace(/^\.\//, "")));
  if (words[0] === "bun" && !words.includes("--watch") && !words.includes("--hot")) {
    const rest = words[1] === "run" ? words.slice(2) : words.slice(1);
    if (entry(rest[0])) return { command: `bun --watch run ${rest.join(" ")}`, reload: "watches", rule: `bun's own watch form of the start command (${command})`, by: "ours" };
  }
  if (words[0] === "node" && !words.some(word => word.startsWith("--watch"))) {
    const at = words.findIndex((word, index) => index > 0 && !word.startsWith("-"));
    if (at > 0 && entry(words[at])) return { command: ["node", "--watch", ...words.slice(1)].join(" "), reload: "watches", rule: `node's own watch form of the start command (${command})`, by: "ours" };
  }
  if (words[0] === "deno" && words[1] === "run" && !words.includes("--watch") && entry(words[words.length - 1])) return { command: ["deno", "run", "--watch", ...words.slice(2)].join(" "), reload: "watches", rule: `deno's own watch form of the start command (${command})`, by: "ours" };
  return undefined;
}

/**
 * The dev command of the service whose source `files` reads and whose production start command is `start`, or
 * undefined when no rule gives one (the service then runs its production start command on the mounted tree and is
 * restarted on an edit). The platform's rules first, in its order (node, deno, python, ruby, php, elixir, go, java,
 * rust, then the configuration-file table); ours after them, and ours also in place of a platform rule that only
 * re-runs the entry point without watching it (`python main.py`-like: reload "none") when a watch form exists.
 */
export function findDevCommand(files: DevFiles, start?: string): DevCommand | undefined {
  return detectDev(files, start).candidates[0];
}

/** The monorepo commit the platform's rules were read at; test/dev-command-drift.test.ts runs this port over magicpack's own test cases at it. */
export const MAGICPACK_COMMIT = "6f6c85bcf0";

const PLATFORM_RULES: Array<[string, (files: DevFiles) => DevCommand | undefined]> = [["node", nodeDev], ["deno", denoDev], ["python", pythonDev], ["ruby", rubyDev], ["php", phpDev], ["elixir", elixirDev], ["go", goDev], ["java", javaDev], ["rust", rustDev], ["", frameworkFileDev]];

/** The platform's rules alone, in its order: what express-agent's magicpack gives as the dev command, as ported. */
export function platformDevCommand(files: DevFiles): DevCommand | undefined {
  for (const [, rule] of PLATFORM_RULES) {
    const found = rule(files);
    if (found) return found;
  }
  return undefined;
}

/** What was read of a service's source to find its dev command, for whoever must choose one when the found one fails. */
export interface DevDetection {
  /** By the manifest present: node, deno, python, ruby, php, elixir, go, java, rust. */
  language?: string;
  framework?: string;
  /** Node only: by lockfile. */
  packageManager?: string;
  /** package.json's scripts (or deno.json's tasks), as written; long ones cut. */
  scripts?: Record<string, string>;
  /** Files that are a way in: the start command's own file, and the main files the rules look for. */
  entryPoints?: string[];
  /** The production start command the watch form is made from. */
  start?: string;
  /** Every command a rule gives, the preferred first (what `findDevCommand` returns). */
  candidates: DevCommand[];
}

const LANGUAGE_FILES: Array<[string, string[]]> = [["node", ["package.json"]], ["deno", ["deno.json", "deno.jsonc"]], ["python", ["requirements.txt", "pyproject.toml", "Pipfile", "setup.py", "uv.lock", ...PYTHON_MAIN]], ["ruby", ["Gemfile"]], ["php", ["composer.json", "index.php", "artisan"]], ["elixir", ["mix.exs"]], ["go", ["go.mod"]], ["java", ["pom.xml", "build.gradle", "build.gradle.kts"]], ["rust", ["Cargo.toml"]]];
const ENTRY_NAMES = ["index.js", "index.mjs", "index.ts", "server.js", "server.ts", "app.js", "app.ts", "main.js", "main.ts", "src/index.js", "src/index.ts", "src/server.js", "src/server.ts", "src/main.ts", "src/main.rs", "main.go", "app.rb", "config.ru", "index.php", "manage.py", ...PYTHON_MAIN];

/**
 * Everything the rules see and give for one service: the facts, and every candidate command with its rule. The
 * first candidate is the one chosen: the platform's first rule that gives a command that reloads; else rlocal's
 * watch form of the start command; else the platform's command that does not reload. The others follow, each
 * once. Pure.
 */
export function detectDev(files: DevFiles, start?: string): DevDetection {
  const given = PLATFORM_RULES.map(([, rule]) => rule(files)).filter((found): found is DevCommand => found !== undefined);
  const platform = given[0];
  const watch = watchFormOf(start, files);
  const ordered = platform && platform.reload !== "none" ? [platform, watch, ...given.slice(1)] : [watch, ...given];
  const candidates: DevCommand[] = [];
  for (const each of ordered) if (each && !candidates.some(known => known.command === each.command)) candidates.push(each);
  const language = LANGUAGE_FILES.find(([, names]) => names.some(name => files.exists(name)))?.[0];
  const pkg = json(files.read("package.json"));
  const deno = json(files.read("deno.json")) ?? json(files.read("deno.jsonc"));
  const written = (pkg?.scripts ?? deno?.tasks) as Json | undefined;
  const scripts = Object.fromEntries(Object.entries(written ?? {}).filter(([, value]) => typeof value === "string").slice(0, 24).map(([name, value]) => [name, String(value).length > 200 ? `${String(value).slice(0, 197)}...` : String(value)]));
  const framework =
    (pkg ? frameworkOf([...keysOf(pkg.dependencies), ...keysOf(pkg.devDependencies), ...keysOf(pkg.peerDependencies), ...keysOf(pkg.optionalDependencies)], NODE_FRAMEWORKS) : undefined) ??
    (language === "python" ? frameworkOf(pythonDeps(files), PYTHON_FRAMEWORKS) : undefined) ??
    Object.entries(FRAMEWORK_FILES).find(([name]) => files.exists(name))?.[1].id;
  const startFile = (start ?? "").split(/\s+/).find(word => /\.(?:[cm]?[jt]sx?|py|rb|php)$/.test(word) && files.exists(word.replace(/^\.\//, "")));
  const entryPoints = [...new Set([...(startFile ? [startFile.replace(/^\.\//, "")] : []), ...ENTRY_NAMES.filter(name => files.exists(name))])];
  return {
    ...(language ? { language } : {}),
    ...(framework ? { framework } : {}),
    ...(pkg ? { packageManager: nodePackageManager(files) } : {}),
    ...(Object.keys(scripts).length ? { scripts } : {}),
    ...(entryPoints.length ? { entryPoints } : {}),
    ...(start ? { start } : {}),
    candidates,
  };
}
