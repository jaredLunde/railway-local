// The dev command of a service, found from its source: nobody is asked for it (decisions
// dev-command-is-found-not-asked, detection-is-launch).
//
// The platform's rules are not here: they are `launch` (src/launch.ts), run on the service's own root, and its `dev`
// is taken as it is. What is here is what launch does not say:
//   - `watchFormOf`: the runtime's own watch form of the DECLARED start command, for a plain entry point
//     (`bun run src/index.ts`, `node server.js`), where launch gives no dev command at all;
//   - `reloadClass`: what an edit needs under a given dev command (launch gives the command, not how it reloads);
//   - `detectDev`: the candidates in the order they are preferred.
// launch's `start` and package manager never replace the definition's: only its `dev` is used.
//
// A found command is a guess: the daemon tries it (healthy within the service's start bound) and falls back to the
// production start command on the mounted tree when it does not come up. `reload` says what an edit needs:
//   "watches"     the command restarts or reloads itself on a change, and says so in its output: an edit is live when
//                 a reload is seen after the write and the service is healthy
//   "on-request"  the next request is served from the files as they are (a dev server that compiles on demand, PHP):
//                 nothing to wait for and nothing to see
//   "none"        the command does not notice a change: the container is restarted on an edit
// Pure: reads only through the `files` and the launch answer it is given.
import type { LaunchService } from "./launch.ts";

export interface DevFiles {
  exists(path: string): boolean;
  read(path: string): string | undefined;
}

export type DevReload = "watches" | "on-request" | "none";

export interface DevCommand {
  command: string;
  reload: DevReload;
  /** The rule that gave it, in words. */
  rule: string;
  /** Whose: launch's answer, or rlocal's own addition. */
  by: "launch" | "ours";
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

/** Commands whose server serves the next request from the files as they are: nothing is printed on an edit, nothing is waited for. */
const ON_REQUEST = /\b(?:next dev|nuxt dev|vite(?: dev)?|astro dev|remix (?:vite:)?dev|gatsby develop|ng serve|vinxi dev|rw dev|blitz dev|quasar dev|ionic serve|hugo server|docusaurus start|gridsome develop|sanity dev|payload dev|keystone dev|streamlit run|php artisan serve|php -S|symfony serve|rails s(?:erver)?|mix phx\.server|quarkus:dev|quarkusDev)(?![\w-])/;
/** Commands that restart or reload themselves on a change, and print when they do. */
const WATCHES = /(?:--watch\b|--reload\b|--hot\b|--autoreload\b|\bnodemon\b|\btsx watch\b|\bts-node-dev\b|\bflask run --debug\b|\bmanage\.py runserver\b|\bmkdocs serve\b|\beleventy --serve\b|\bcargo watch\b|\bwatchexec\b)/;
/** Frameworks whose dev script is a server that compiles on request, whatever the script is called through. */
const ON_REQUEST_FRAMEWORKS = new Set(["next", "nextjs", "nuxt", "remix", "react-router", "sveltekit", "astro", "gatsby", "vite", "angular", "tanstack-start", "solid-start", "docusaurus", "rails", "laravel", "symfony", "phoenix", "streamlit"]);

/**
 * What an edit needs under `command` (see the file's head). The command's own words decide first; a script run
 * through a package manager (`npm run dev`, `deno task dev`) is read through to what it runs; then the framework; a
 * script called `dev` that says nothing more is taken to be a dev server that watches (if it is not, the edit is said
 * "synced, reload not confirmed", never called live on its word); anything else does not notice a change. Pure.
 */
export function reloadClass(command: string, framework?: string, files?: DevFiles): DevReload {
  const told = (text: string): DevReload | undefined => (WATCHES.test(text) ? "watches" : ON_REQUEST.test(text) ? "on-request" : undefined);
  const own = told(command);
  if (own) return own;
  const script = /^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+([\w:.-]+)$/.exec(command.trim())?.[1] ?? /^deno\s+task\s+([\w:.-]+)$/.exec(command.trim())?.[1];
  if (script) {
    const scripts = (json(files?.read("package.json"))?.scripts ?? (json(files?.read("deno.json")) ?? json(files?.read("deno.jsonc")))?.tasks) as Json | undefined;
    const through = typeof scripts?.[script] === "string" ? told(String(scripts[script])) : undefined;
    if (through) return through;
    if (framework && ON_REQUEST_FRAMEWORKS.has(framework)) return "on-request";
    return /^dev(?::|$)|^(?:watch|serve)$/.test(script) ? "watches" : "none";
  }
  return "none";
}

/**
 * OURS: the runtime's own watch form of the declared start command, for a plain entry point. `bun [run] <file>`
 * becomes `bun --watch run <file>`; `node <file>` becomes `node --watch <file>`; `deno run ... <file>` gains
 * `--watch`. `<pm> start` / `<pm> run start` is read through package.json's start script once. A start command with
 * a shell operator, a flag before the file that is not understood, or a script that is not a file: nothing.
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
 * The install of a service's dependencies as it can run in its dev container, where the source is mounted read-only
 * and the dependency directory is the container's own: the same install with the lockfile left unwritten. `install`
 * is launch's; `runs` is the command the service runs (its dev command, else the declared start): a service that
 * runs on bun installs with bun, whatever lockfile launch went by. Undefined for a form not known to work that way:
 * a manifest change is then a real image build, as before. Pure.
 */
export function installInPlace(install: string | undefined, runs?: string): string | undefined {
  const text = (install ?? "").trim();
  const node = /^(?:npm|pnpm|yarn|bun)\b/.test(text);
  if (node && /^(?:exec\s+)?bun\b/.test((runs ?? "").trim())) return "bun install --no-save";
  if (/^npm (?:install|ci|i)\b/.test(text)) return "npm install --no-package-lock --no-audit --no-fund";
  // pnpm, with no store named, opens a temporary file in the project directory to learn whether it can link from
  // its store (seen live: EROFS on the read-only source mount, and every dependency change became an image build).
  // A store that is named is taken as it is: the one here is inside node_modules, which is the container's own and
  // writable, so nothing is written to the source. The modules the image was built with are linked from another
  // store; pnpm replaces them from this one the first time, without asking (confirmModulesPurge).
  if (/^pnpm (?:install|i)\b/.test(text)) return "pnpm install --no-lockfile --store-dir node_modules/.pnpm-store --config.confirmModulesPurge=false";
  if (/^yarn(?: install)?\b/.test(text)) return "yarn install --no-lockfile --non-interactive";
  if (/^bun (?:install|i)\b/.test(text)) return "bun install --no-save";
  if (/^pip install -r [\w./-]+$/.test(text)) return text;
  return undefined;
}

/** What launch said of a service's root, or why it said nothing. */
export type LaunchSaid = { ok: true; service: LaunchService | undefined; ms?: number } | { ok: false; reason: string };

/** Everything found for one service: launch's answer, and every candidate command with its rule, the preferred first. */
export interface DevDetection {
  /** launch's whole answer for the service's root; absent when it found no service there or was not run. */
  launch?: LaunchService;
  /** Why there is no answer of launch's: it is not installed, it failed, or it found no service at this root. One sentence. */
  launchSaid?: string;
  /** The declared start command the watch form is made from. */
  start?: string;
  candidates: DevCommand[];
  /** launch's install command for the service, when there is one: what a manifest change runs in the dev container (`installInPlace` makes its form). */
  install?: string;
}

/**
 * The candidates for one service, in order: launch's dev command when it reloads by itself; rlocal's watch form of
 * the declared start command; launch's dev command that does not reload (the service is then restarted on an edit).
 * With no answer from launch there is no second rule set: the watch form if there is one, else nothing. Pure.
 */
export function detectDev(said: LaunchSaid, files: DevFiles, start?: string): DevDetection {
  const service = said.ok ? said.service : undefined;
  const dev = service?.dev;
  const theirs: DevCommand | undefined = dev ? { command: dev, reload: reloadClass(dev, service!.framework, files), rule: `launch's dev command${service!.framework ? ` (framework ${service!.framework})` : ""}`, by: "launch" } : undefined;
  const watch = watchFormOf(start, files);
  const ordered = theirs && theirs.reload !== "none" ? [theirs, watch] : [watch, theirs];
  const candidates: DevCommand[] = [];
  for (const each of ordered) if (each && !candidates.some(known => known.command === each.command)) candidates.push(each);
  return {
    ...(service ? { launch: service } : {}),
    ...(!said.ok ? { launchSaid: said.reason } : !service ? { launchSaid: "launch found no service at this service's root" } : {}),
    ...(start ? { start } : {}),
    candidates,
    ...(service?.install ? { install: service.install } : {}),
  };
}

/** The dev command chosen for a service, or undefined when nothing gives one (see `detectDev`). */
export function findDevCommand(said: LaunchSaid, files: DevFiles, start?: string): DevCommand | undefined {
  return detectDev(said, files, start).candidates[0];
}
