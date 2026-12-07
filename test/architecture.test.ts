import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

// Mechanical checks that keep the boundaries of docs/ARCHITECTURE.md real.
//
// Each pinned list below is the tree as it is. A test that fails here means a boundary moved: either undo the move,
// or change the list AND docs/ARCHITECTURE.md in the same commit (section 13 of that document). A violation the
// document already lists as "out of place today" (section 10) is pinned as a named known exception: it may shrink,
// it may not grow.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/architecture.test.ts

const ROOT = resolve(import.meta.dirname, "..");
const DOC = join(ROOT, "docs", "ARCHITECTURE.md");

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) found.push(path);
    }
  };
  if (existsSync(join(ROOT, dir))) walk(join(ROOT, dir));
  return found.sort();
}

const rel = (file: string): string => relative(ROOT, file).split("\\").join("/");
const read = (file: string): string => readFileSync(file, "utf8");
/** A file's text with comments taken out, so a rule is about code and not about what a comment mentions. */
/**
 * A file's text without its comments: block comments anywhere in the code, and lines that are only a `//` comment.
 * It reads strings, template literals and regular expressions as what they are, so a slash and a star inside one (a
 * shell line's glob under /data) is text and not the start of a comment. Before this it was two patterns over the raw
 * text, and everything from such a glob to the end of the file's next block comment was unseen by every test that
 * reads code.
 */
export function stripComments(text: string): string {
  let out = "";
  // What we are inside: a template's text, or the code of one of its `${ }` (with its open braces). Empty: plain code.
  const inside: Array<{ template: true } | { template: false; braces: number }> = [];
  const regexMayStart = (): boolean => {
    const before = out.trimEnd();
    return before === "" || /[(,=:[!&|?{};+\-*%<>~^]$/.test(before) || /\b(return|typeof|case|in|of|void|delete|throw)$/.test(before);
  };
  let at = 0;
  while (at < text.length) {
    const char = text[at]!;
    const next = text[at + 1];
    const top = inside.at(-1);
    if (top?.template) {
      if (char === "\\") (out += text.slice(at, at + 2)), (at += 2);
      else if (char === "`") inside.pop(), (out += char), (at += 1);
      else if (char === "$" && next === "{") inside.push({ template: false, braces: 0 }), (out += "${"), (at += 2);
      else (out += char), (at += 1);
      continue;
    }
    if (char === "/" && next === "*") {
      const end = text.indexOf("*/", at + 2);
      at = end < 0 ? text.length : end + 2;
    } else if (char === "/" && next === "/") {
      const end = text.indexOf("\n", at);
      const stop = end < 0 ? text.length : end;
      // A line that is only a comment goes; a comment after code stays, as it always did.
      if (out.slice(out.lastIndexOf("\n") + 1).trim() === "") out = out.slice(0, out.lastIndexOf("\n") + 1);
      else out += text.slice(at, stop);
      at = stop;
    } else if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < text.length && text[end] !== char && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1;
      out += text.slice(at, end + 1);
      at = end + 1;
    } else if (char === "`") {
      inside.push({ template: true });
      out += char;
      at += 1;
    } else if (char === "/" && regexMayStart()) {
      let end = at + 1;
      let inClass = false;
      while (end < text.length && text[end] !== "\n" && (inClass || text[end] !== "/")) {
        if (text[end] === "\\") end += 1;
        else if (text[end] === "[") inClass = true;
        else if (text[end] === "]") inClass = false;
        end += 1;
      }
      out += text.slice(at, end + 1);
      at = end + 1;
    } else {
      if (top && !top.template) {
        if (char === "{") top.braces += 1;
        else if (char === "}") {
          if (top.braces === 0) inside.pop();
          else top.braces -= 1;
        }
      }
      out += char;
      at += 1;
    }
  }
  return out;
}
const code = (file: string): string => stripComments(read(file));

interface Import {
  from: string;
  /** Repo-relative path the specifier resolves to; undefined for a package or a node: module. */
  to?: string;
  typeOnly: boolean;
  names: string[];
}

/** Every static and dynamic import of a file, relative ones resolved to repo paths. */
function importsOf(file: string): Import[] {
  const text = code(file);
  const found: Import[] = [];
  const target = (specifier: string) => (specifier.startsWith(".") ? rel(resolve(dirname(file), specifier)) : undefined);
  for (const match of text.matchAll(/\bimport\s+(type\s+)?(?:(\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+)?"([^"]+)"/g)) {
    const clause = match[2] ?? "";
    const names: string[] = [];
    let typeOnly = Boolean(match[1]);
    if (clause.startsWith("{")) {
      const parts = clause.slice(1, -1).split(",").map(part => part.trim()).filter(Boolean);
      for (const part of parts) if (!part.startsWith("type ")) names.push(part.split(/\s+as\s+/)[0]!);
      if (!typeOnly && parts.length > 0 && names.length === 0) typeOnly = true;
    } else if (clause) names.push(clause.replace(/\s+/g, " "));
    const to = target(match[3]!);
    found.push({ from: rel(file), ...(to ? { to } : {}), typeOnly, names: typeOnly ? [] : names });
  }
  for (const match of text.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g)) {
    const to = target(match[1]!);
    found.push({ from: rel(file), ...(to ? { to } : {}), typeOnly: false, names: ["<dynamic>"] });
  }
  return found;
}

const SRC = sourceFiles("src");
const MCP = sourceFiles("mcp");
const under = (path: string | undefined, dir: string): boolean => Boolean(path) && (path === dir || path!.startsWith(`${dir}/`));

// ---- the direction of dependencies ------------------------------------------------

test("rlocal (src/) never imports from the MCP server, a harness or the docs", () => {
  const wrong = SRC.flatMap(importsOf).filter(entry => under(entry.to, "mcp") || under(entry.to, "test") || under(entry.to, "docs"));
  assert.deepEqual(wrong.map(entry => `${entry.from} -> ${entry.to}`), []);
});

test("the MCP server (mcp/) never imports from a harness or the docs", () => {
  const wrong = MCP.flatMap(importsOf).filter(entry => under(entry.to, "test") || under(entry.to, "docs"));
  assert.deepEqual(wrong.map(entry => `${entry.from} -> ${entry.to}`), []);
});

test("nothing in src/ or mcp/ names a file under test/ as something to run or read", () => {
  // TOOL_EXCLUDES (src/sandbox.ts) names "./test" to keep it OUT of what is synced; that is the one mention allowed.
  const wrong = [...SRC, ...MCP].filter(file => /["'`](\.\.?\/)*test\/[\w./-]+["'`]/.test(code(file))).map(rel);
  assert.deepEqual(wrong, []);
});

// ---- the MCP server reaches rlocal through a pinned list of entry points ---------------

/**
 * Every VALUE the MCP server imports from rlocal, by module. Types are not pinned (they carry no behaviour), but the
 * modules they come from are (TYPE_ONLY_MODULES). Adding a name here is a decision: the function becomes part of
 * rlocal's interface to the MCP server (docs/ARCHITECTURE.md, section 3.6).
 */
const MCP_ENTRY_POINTS: Record<string, string[]> = {
  "src/apply-client.ts": ["requestServer"],
  "src/check.ts": ["check"],
  "src/connection.ts": ["connectionTo", "disconnect", "lendConnection", "lentPathFor", "startSession"],
  "src/diff.ts": ["diffApplied"],
  "src/docker.ts": ["LOOKS", "LOOK_MOUNTED", "LOOK_PS", "containerLogs", "dockerAvailable", "sleep"],
  "src/evaluate.ts": ["evaluate", "findConfigFile"],
  "src/graph.ts": ["projectSlug"],
  "src/link.ts": ["mapTrees", "projectRoot", "warmToken"],
  "src/load.ts": ["load"],
  "src/plan.ts": ["CRON_KEY", "ROUTER_KEY", "STORAGE_KEY"],
  "src/raildev.ts": ["heldToken", "listCaptures", "listTemplates", "liveSandboxes", "mintToken", "panelUrl", "sandboxRoom", "templateName"],
  "src/settle.ts": ["settleShellLine"],
  "src/sandbox.ts": ["MAX_FORKS", "SANDBOX_SIZES", "attachById", "autoTemplateName", "chooseStart", "describeTemplate", "execIn", "forkLabels", "loadForSandbox", "nearestWanted", "pickBox", "planInSandbox", "readRecord", "readTemplateRecords", "remoteRlocal", "sandboxExport", "sizeNameOf", "toSandboxSize", "useTarget"],
  // The path only: the MCP server reads the feed a sandbox publishes; it never writes one.
  "src/state-feed.ts": ["FEED_PATH", "FULL_FEED_FILE"],
  "src/state.ts": ["StateDir"],
  "src/ui.ts": ["mask"],
};

/** rlocal modules the MCP server may take types from without calling into them. */
const TYPE_ONLY_MODULES: string[] = [];

test("mcp/ calls into src/ only through the pinned entry points", () => {
  const seen: Record<string, Set<string>> = {};
  const typeModules = new Set<string>();
  for (const entry of MCP.flatMap(importsOf)) {
    if (!under(entry.to, "src")) continue;
    if (entry.typeOnly) typeModules.add(entry.to!);
    else for (const name of entry.names) (seen[entry.to!] ??= new Set()).add(name);
  }
  const actual = Object.fromEntries(Object.entries(seen).sort(([a], [b]) => (a < b ? -1 : 1)).map(([module, names]) => [module, [...names].sort()]));
  assert.deepEqual(actual, MCP_ENTRY_POINTS, "mcp/ imports a value from src/ that is not pinned (or no longer imports a pinned one): update MCP_ENTRY_POINTS and docs/ARCHITECTURE.md together");
  const typeOnly = [...typeModules].filter(module => !(module in MCP_ENTRY_POINTS)).sort();
  assert.deepEqual(typeOnly, [...TYPE_ONLY_MODULES].sort());
});

/** The files of mcp/ that start the rlocal CLI as a process (`bin/rlocal`), for work that outlives one tool call. */
const CLI_SPAWNERS = ["mcp/remote.ts", "mcp/server.ts"];

test("mcp/ starts the rlocal CLI from the pinned files only, and always as bin/rlocal", () => {
  const spawners = MCP.filter(file => /"bin",\s*"rlocal"|bin\/rlocal["'`]/.test(code(file))).map(rel);
  assert.deepEqual(spawners, CLI_SPAWNERS);
  const direct = MCP.filter(file => /src\/cli\.ts/.test(code(file))).map(rel);
  assert.deepEqual(direct, [], "the CLI is started through bin/rlocal, never by naming src/cli.ts");
});

// ---- known exceptions: out of place today, pinned so they cannot grow -------------------

/**
 * KNOWN EXCEPTION (ARCHITECTURE.md section 10, items M1 and M2): the MCP server talks to Docker and to the sandbox's
 * kernel itself in these places, where rlocal already has the function (compose.ps, containerLogs, guardState).
 * The count per file is today's; it may go down.
 */
const MCP_DIRECT_DOCKER: Record<string, number> = { "mcp/server.ts": 2 };
/** Where the guard's table is named in a command besides src/isolation.ts: the daemon's own look (`LOOK_MOUNTED`), which the MCP server takes from there. */
const GUARD_READ_BY_NAME = ["src/docker.ts"];

test("known exception: mcp/ runs docker itself only at the pinned sites", () => {
  const actual: Record<string, number> = {};
  for (const file of MCP) {
    const count = [...code(file).matchAll(/\bspawn(?:Sync)?\(\s*"docker"/g)].length;
    if (count) actual[rel(file)] = count;
  }
  for (const [file, count] of Object.entries(actual)) assert.ok(count <= (MCP_DIRECT_DOCKER[file] ?? 0), `${file} runs docker directly ${count} time(s); pinned: ${MCP_DIRECT_DOCKER[file] ?? 0}`);
});

test("known exception: the guard's table is read by name outside src/isolation.ts only in the pinned file, and never in mcp/", () => {
  const actual = [...SRC, ...MCP].filter(file => rel(file) !== "src/isolation.ts" && /\bnft\b[^\n]*rlocal_guard|rlocal_guard[^\n]*\bnft\b/.test(code(file))).map(rel);
  // Exactly the pinned file: the literal is seen where it is (a pin that matches nothing is a test that looks at nothing).
  assert.deepEqual(actual, GUARD_READ_BY_NAME);
  // The MCP server names the table nowhere: it takes the look's text from the daemon's source and reads its output.
  assert.deepEqual(MCP.filter(file => /rlocal_guard/.test(code(file))).map(rel), []);
  assert.ok(importsOf(join(ROOT, "mcp", "fanout.ts")).some(imported => imported.to === "src/docker.ts" && imported.names.includes("LOOK_MOUNTED")), "mcp/fanout.ts takes LOOK_MOUNTED from src/docker.ts");
});

test("the comment stripper reads a slash and a star inside a string as text: what follows it in the file is still seen", () => {
  const glob = 'const look = `for d in /data/*; do echo "$d"; done; nft list table inet rlocal_guard`;';
  assert.equal(stripComments(`${glob}\n/** A comment. */\nconst after = 1;\n`), `${glob}\n\nconst after = 1;\n`);
  assert.equal(stripComments('const a = "/*"; const b = \'*/\'; /* gone */ const c = /[/*]+/;\n  // gone too\nconst d = `${`/*${1 /* gone */}`}*/`; // kept\n'), 'const a = "/*"; const b = \'*/\';  const c = /[/*]+/;\n\nconst d = `${`/*${1 }`}*/`; // kept\n');
  // The line this was found on: the daemon's look is read whole.
  assert.match(code(join(ROOT, "src", "docker.ts")), /export const LOOK_MOUNTED = [^\n]*\/data\/\*[^\n]*nft list table inet rlocal_guard/);
});

/**
 * KNOWN EXCEPTION (section 10, item R3): `raildevGql` is exported "for the harness's fixture" and is also the client
 * src/environment.ts reads a raildev environment with. Product files that use it, pinned.
 */
const RAW_GQL_USERS = ["src/environment.ts"];

test("known exception: the raw raildev GraphQL client is used by the pinned product files only", () => {
  const users = [...SRC, ...MCP].filter(file => rel(file) !== "src/raildev.ts" && /\braildevGql\b/.test(code(file))).map(rel);
  assert.deepEqual(users, RAW_GQL_USERS);
});

// ---- invariants that can be read from the source -----------------------------------------

test("production is never written: every GraphQL mutation rlocal sends is in src/raildev.ts and is one of the pinned seven", () => {
  const MUTATIONS = ["projectCreate", "projectDelete", "sandboxCheckpointCreate", "sandboxCheckpointDelete", "sandboxCheckpointRename", "sandboxCreate", "sandboxDestroy"];
  const found = new Set<string>();
  for (const file of [...SRC, ...MCP]) {
    // A GraphQL document: the keyword, optional variables, then the first field.
    const mutations = [...read(file).matchAll(/[`"']\s*mutation\b\s*(?:\([^)]*\))?\s*\{\s*(\w+)/g)].map(match => match[1]!);
    if (mutations.length) assert.equal(rel(file), "src/raildev.ts", `${rel(file)} sends a GraphQL mutation (${mutations.join(", ")}); only src/raildev.ts may, and only to raildev`);
    for (const name of mutations) found.add(name);
  }
  assert.deepEqual([...found].sort(), MUTATIONS);
  // The client that can reach production's API (src/environment.ts) reads; it holds no mutation at all.
  assert.ok(!/\bmutation\b/.test(code(join(ROOT, "src", "environment.ts"))));
  // Every request src/raildev.ts sends goes through the one function that refuses a host that is not raildev.
  const raildev = code(join(ROOT, "src", "raildev.ts"));
  assert.equal([...raildev.matchAll(/\bfetch\(/g)].length, 1, "src/raildev.ts has one fetch, inside gql()");
  assert.match(raildev, /async function gql[\s\S]{0,200}assertRaildev\(ENDPOINT\)/);
});

test("production is never written, target `railway` included: there rlocal runs the railway CLI for sandbox create, exec and list only (a sandbox is destroyed through raildev's API), and its GraphQL client refuses a host that is not raildev before anything is sent", () => {
  // On target `railway` the only thing rlocal has that can write is the `railway` CLI. It is run from one file, and only for
  // a sandbox: made, listed, executed in. Nothing sets a variable, deploys, or touches a service or a volume.
  // (What the CLI itself does with those three commands is the CLI's and is not tested here.)
  const users = [...SRC, ...MCP].filter(file => /\bbackend\.bin\b/.test(code(file))).map(rel);
  assert.deepEqual(users, ["src/sandbox.ts"]);
  const client = code(join(ROOT, "src", "sandbox.ts"));
  // The helper passes its caller's arguments on; the two streaming execs name theirs.
  const spawns = [...client.matchAll(/\bspawn(?:Sync)?\(backend\.bin,\s*(\[[^\]]*?"(\w+)",\s*"(\w+)"|args\b)/g)];
  assert.equal(spawns.length, [...client.matchAll(/\bbackend\.bin\b/g)].length, "every use of the CLI's binary is a spawn this test can read");
  const helperCalls = [...client.matchAll(/(?<!function )\brailway\(\s*(\[\s*"(\w+)",\s*"(\w+)")?/g)];
  assert.ok(helperCalls.every(call => call[1]), "every call of railway() names its command in place");
  const commands = new Set([...spawns.filter(spawn => spawn[2]), ...helperCalls].map(match => `${match[2]} ${match[3]}`));
  // Destroy is no longer among them: a sandbox is destroyed through raildev's API only (target `railway` is refused before any command).
  assert.deepEqual([...commands].sort(), ["sandbox create", "sandbox exec", "sandbox list"]);
  // By default that CLI is not run at all: target `railway` has no workspace path, so every sandbox command aimed there
  // is refused before the project is read (decision no-workspace-means-refused). The commands above are in
  // src/sandbox.ts and reachable by no command.
  const cli = code(join(ROOT, "src", "cli.ts"));
  const refusedAt = cli.indexOf("const refused = noWorkspaceRefusal(target);\n  if (refused) throw new Error(refused);");
  assert.ok(refusedAt > 0 && refusedAt < cli.indexOf("loaded = loadForSandbox("), "the refusal comes before the project is loaded and before the target is used");
  assert.ok(refusedAt < cli.indexOf("await useTarget(target as Target)"));
  // No other file runs the CLI, but to ask its version.
  for (const file of [...SRC, ...MCP]) {
    for (const match of code(file).matchAll(/\bspawn(?:Sync)?\(\s*"railway"\s*,\s*\[([^\]]*)\]/g)) assert.equal(match[1]!.trim(), '"--version"', `${rel(file)} runs the railway CLI itself`);
  }
  // The GraphQL client that holds the mutations, pointed at production's API: each mutation is refused, and nothing is fetched.
  const script = `
    let fetched = 0;
    globalThis.fetch = async () => { fetched++; throw new Error("fetched"); };
    const raildev = await import(${JSON.stringify(join(ROOT, "src", "raildev.ts"))});
    const said = [];
    for (const send of [
      () => raildev.createSandbox({ environmentId: "e", idleTimeoutMinutes: 60, domains: [], volumes: [] }),
      () => raildev.destroySandbox("s", "e"),
      () => raildev.deleteTemplate("e", "t"),
      // What aims the SDK's streams (src/connection.ts) is refused the same way.
      () => raildev.streamOptions(),
    ]) said.push(await send().then(() => "sent", error => String(error.message)));
    console.log(JSON.stringify({ fetched, said }));
  `;
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, RLOCAL_RAILDEV_GQL: "https://backboard.railway.com/graphql/v2", RLOCAL_RAILDEV_TOKEN: "not-a-token", NODE_TEST_CONTEXT: undefined } as NodeJS.ProcessEnv,
  });
  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as { fetched: number; said: string[] };
  assert.equal(result.fetched, 0, "a request left for a host that is not raildev");
  for (const line of result.said) assert.match(line, /^https:\/\/backboard\.railway\.com\/graphql\/v2 is not a raildev backboard\./);
});

/**
 * Every call in `text` (comments already stripped) that makes an HTTP request with `fetch`, as the name of the
 * top-level function (or top-level constant) it is made in: one entry for each call, so two in one function are two.
 * The whole text is searched, not line by line: a call's bracket and its first argument may be on different lines,
 * and a space may stand before the bracket. What is found:
 *   - the global called by name, bare or as a member: `fetch(url)`, `fetch (url)`, `globalThis.fetch(url)`;
 *   - a fetch under another name, called by that name, bare or as a member. A name is taken for a fetch when it is
 *     typed as one (`fetcher?: typeof fetch`), bound to an expression that names it (`const ask = options.fetcher ??
 *     fetch`), given it as a default with no type (`go = fetch`), or taken by destructuring (`{ fetch: go }`);
 *   - `.call(`, `.apply(` and `.bind(` on any of those names;
 *   - a call of an expression that falls back to the global: `(options.fetch ?? fetch)(url)`, `(x || fetch)(url)`.
 * A call with no argument is not a request: a local function may be named `fetch` (mcp/remote.ts has one, which
 * reads containers), and `fetch()` asks for nothing.
 * A name may hold `$`; one with a letter outside ASCII in it is not taken.
 * Not found: a fetch reached by a name this cannot trace (handed in from another module with no `typeof fetch` on
 * it, `globalThis["fetch"]`, `Reflect.apply`).
 */
export function requestSites(text: string): string[] {
  const names = new Set<string>(["fetch"]);
  for (const found of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\??\s*:\s*typeof\s+fetch\b/g)) names.add(found[1]!);
  for (const found of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=[^;\n]*\bfetch\b/g)) names.add(found[1]!);
  for (const found of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*=\s*fetch\b(?!\s*[.(])/g)) names.add(found[1]!);
  for (const found of text.matchAll(/\bfetch\s*:\s*(?!typeof\b)([A-Za-z_$][\w$]*)/g)) names.add(found[1]!);
  const name = `(?<![\\w$])(?:${[...names].map(each => each.replace(/\$/g, "\\$")).join("|")})`;
  const forms = [
    new RegExp(`${name}\\s*!?\\s*(?:\\?\\.)?\\s*\\(\\s*(?!\\))`, "g"),
    new RegExp(`${name}\\s*(?:\\?\\.|\\.)\\s*(?:call|apply|bind)\\s*\\(`, "g"),
    /(?:\?\?|\|\|)\s*fetch\s*\)\s*\(/g,
  ];
  const at = forms.flatMap(form => [...text.matchAll(form)].map(found => found.index!)).sort((left, right) => left - right);
  // Where each top-level declaration begins, in order.
  const declared: Array<{ index: number; name: string }> = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const found = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)/.exec(line) ?? /^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=/.exec(line);
    if (found) declared.push({ index: offset, name: found[1]! });
    offset += line.length + 1;
  }
  return at.map(index => declared.filter(each => each.index <= index).at(-1)?.name ?? "(top level)");
}

/**
 * Another way to make a request than `fetch`, as found in `text` (comments already stripped): an HTTP or socket
 * module of Node's, or undici, named in a static import, an `import()` or a `require()`; a WebSocket, XMLHttpRequest
 * or EventSource; and `curl` or `wget` given as the command of a spawned process. Undefined when there is none.
 * Not found: a module loaded by a specifier that is computed; `curl` inside a shell line given to `sh -c`, or spawned
 * by a function imported under another name than Node's; and what
 * any other child process asks (mcp/ship.ts runs the person's `git` and `gh`, and the server runs rlocal: section 8, I11).
 */
export function otherClient(text: string): string | undefined {
  const module = "[\"'`](?:node:)?(?:http|https|http2|net|tls|dgram|undici)[\"'`]";
  return (
    new RegExp(`\\bfrom\\s*${module}|\\bimport\\s*${module}|\\bimport\\s*\\(\\s*${module}|\\brequire\\s*\\(\\s*${module}`).exec(text)?.[0] ??
    /\bnew\s+WebSocket\b|\bXMLHttpRequest\b|\bEventSource\b/.exec(text)?.[0] ??
    /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*["'`](?:[^"'`\s]*\/)?(?:curl|wget)["'`]/.exec(text)?.[0]
  );
}

/** The requests the MCP server makes itself, by file and function, one entry for each call. A fifth is a decision: it is added here and to section 8, I11. */
const MCP_REQUESTS: Record<string, string[]> = {
  "mcp/pages.ts": ["requestPages"],
  "mcp/remote.ts": ["feedOf"],
  "mcp/server.ts": ["answers"],
  "mcp/ship.ts": ["lookAt"],
};

test("the finder of the MCP server's requests sees each form of a fetch call it names (direct, across a line end, with a space, a member, a parameter, a bound name, an untyped default, a destructured name, call/apply, a default-fetch call), counts every call, and does not count a local function named fetch", () => {
  const sample = [
    "async function direct(url: string) {",
    "  return fetch(url);",
    "}",
    "async function nextLine(url: string) {",
    "  return fetch(",
    "    url,",
    "  );",
    "}",
    "async function spaced(url: string) {",
    "  return fetch (url);",
    "}",
    "export async function passed(url: string, fetcher: typeof fetch = fetch) {",
    "  return fetcher(url, { redirect: 'manual' });",
    "}",
    "async function bound(options: { fetcher?: typeof fetch }) {",
    "  const ask = options.fetcher ?? fetch;",
    "  return ask('https://example.test/');",
    "}",
    "export async function member(options: { fetch?: typeof fetch }) {",
    "  return options.fetch!(`https://${host}/`);",
    "}",
    "async function fallback(options: { fetch?: typeof fetch } = {}) {",
    "  return (options.fetch ?? fetch)(url, { method: 'GET' });",
    "}",
    "async function untyped(url: string, go = fetch) {",
    "  return go(url);",
    "}",
    "async function destructured(url: string) {",
    "  const { fetch: get } = globalThis;",
    "  return get(url);",
    "}",
    "async function called(url: string) {",
    "  return fetch.call(undefined, url);",
    "}",
    "async function applied(url: string) {",
    "  return fetch.apply(undefined, [url]);",
    "}",
    "async function twice(a: string, b: string) {",
    "  return [await fetch(a), await fetch(b)];",
    "}",
    "async function dollarTyped(url: string, $go: typeof fetch) {",
    "  return $go(url);",
    "}",
    "async function dollarAfter(url: string, go$: typeof fetch) {",
    "  return go$(url);",
    "}",
    "async function dollarBound(url: string) {",
    "  const $get = fetch;",
    "  return $get(url);",
    "}",
    "async function dollarBoundAfter(url: string, o: { f?: typeof fetch }) {",
    "  const get$ = o.f ?? fetch;",
    "  return get$(url);",
    "}",
    "async function dollarDefault(url: string, $ask = fetch) {",
    "  return $ask(url);",
    "}",
    "function local() {",
    "  const fetch = () => rows();",
    "  return fetch();",
    "}",
    "const handsOn = (ask: { fetcher?: typeof fetch }) => other(url, ask.fetcher);",
  ].join("\n");
  assert.deepEqual(requestSites(sample), ["direct", "nextLine", "spaced", "passed", "bound", "member", "fallback", "untyped", "destructured", "called", "applied", "twice", "twice", "dollarTyped", "dollarAfter", "dollarBound", "dollarBoundAfter", "dollarDefault"]);
  for (const client of [
    'import { request } from "node:https";',
    "import http from 'http';",
    'const https = await import("node:https");',
    'const https = require("https");',
    'const { request } = await import(\n  "undici"\n);',
    "const socket = new WebSocket(url);",
    'spawnSync("curl", ["-s", url]);',
    'spawn("/usr/bin/wget", [url]);',
    'execFileSync("curl", [url]);',
  ])
    assert.ok(otherClient(client), `not seen as a client: ${client}`);
  for (const none of ['import { join } from "node:path";', 'spawnSync("git", ["fetch", "--quiet"]);', 'const hint = `curl -i ${url}`;', 'const child = await import("node:child_process");']) assert.equal(otherClient(none), undefined, `seen as a client: ${none}`);
});

test("the MCP server holds no API client of its own: it calls fetch exactly four times, in four pinned functions (the feed, a check's pages, a silent sandbox's addresses, ship's look), loads no other HTTP or socket client, spawns no curl or wget, and holds no GraphQL document", () => {
  const found: Record<string, string[]> = {};
  for (const file of MCP.filter(file => file.endsWith(".ts"))) {
    const text = code(file);
    const sites = requestSites(text);
    if (sites.length) found[rel(file)] = sites;
    assert.equal(otherClient(text), undefined, `${rel(file)} holds a way to make a request other than fetch`);
    assert.ok(!/[`"']\s*(query|mutation)\s*(\([^)]*\))?\s*\{/.test(text), `${rel(file)} holds a GraphQL document`);
  }
  assert.deepEqual(found, MCP_REQUESTS, "the MCP server makes a request that is not one of the four pinned (or one of them is gone)");
  // The one in mcp/remote.ts is the state feed and nothing else.
  const remote = code(join(ROOT, "mcp", "remote.ts"));
  const feed = [...remote.matchAll(/(?<![\w$])fetch\s*\(\s*(?!\))[^\n]*/g)].map(found => found[0]);
  assert.equal(feed.length, 1);
  assert.match(feed[0]!, /\$\{FEED_PATH\}/, "mcp/remote.ts fetches a URL other than the feed");
});

test("the isolation guard is installed by one module, and `up` installs it before it starts or builds anything", () => {
  const callers = [...SRC, ...MCP].filter(file => /\bspawn(?:Sync)?\(\s*"nft"/.test(code(file))).map(rel);
  assert.deepEqual(callers, ["src/isolation.ts"]);
  const cli = read(join(ROOT, "src", "cli.ts"));
  const apply = cli.slice(cli.indexOf("async function apply("));
  const at = (needle: string) => {
    const index = apply.indexOf(needle);
    assert.ok(index >= 0, `src/cli.ts apply() no longer contains ${needle}: re-point this test at what replaced it`);
    return index;
  };
  const guard = at("ensureGuard(");
  for (const later of ["feed.serveEarly(", "reportDeployed(", "buildService(", "compose.start("]) assert.ok(guard < at(later), `ensureGuard must come before ${later} in apply()`);
});

test("the state feed has one writer: only src/state-feed.ts names the feed's files", () => {
  const writers = [...SRC, ...MCP].filter(file => /\b(FEED_FILE|CHANGES_FILE)\b/.test(code(file)) || /router\/site\/_rlocal/.test(code(file))).map(rel);
  assert.deepEqual(writers, ["src/state-feed.ts"]);
});

test("the sandbox record has one writer: only src/sandbox.ts writes sandbox.json / sandbox.raildev.json", () => {
  const namers = [...SRC, ...MCP].filter(file => /sandbox\.raildev\.json|"sandbox\.json"/.test(code(file))).map(rel);
  assert.deepEqual(namers, ["src/sandbox.ts"]);
});

// ---- how the repository reaches the sandbox ------------------------------------------------

test("the workspace is in the sandbox as a clone of the repository: a git bundle is the only way a tree travels (made in src/seed.ts and src/export.ts alone), uncommitted work rides in it as one labelled commit, and nothing in src/ or mcp/ copies a tree file by file", () => {
  // Ledger A4: the repo is cloned into the sandbox at create, at a known commit, with a dirty tree carried once.
  const all = [...SRC, ...MCP];
  const makers = all.filter(file => /bundle create|\["bundle", "create"/.test(code(file))).map(rel).sort();
  assert.deepEqual(makers, ["src/export.ts", "src/seed.ts"]);
  // No second road for a tree: no file-by-file copier is named anywhere.
  assert.deepEqual(all.filter(file => /\b(rsync|scp)\b/.test(code(file))).map(rel), []);
  // The dirty tree is one commit with one label, made in the seed and read back by the daemon.
  const seed = code(all.find(file => rel(file) === "src/seed.ts")!);
  assert.match(seed, /export const UNCOMMITTED_AT_SEED = "rlocal: uncommitted at seed"/);
  assert.match(seed, /"commit-tree", tree, "-p", head, "-m", UNCOMMITTED_AT_SEED/);
  // The seed states the commit it starts from: a clone at a known commit, never "whatever is there".
  assert.match(seed, /"rev-parse", "HEAD\^\{tree\}"/);
});

// ---- the workspace switch -----------------------------------------------------------------

test("there is no workspace switch: neither RLOCAL_WORKSPACE nor RAILWAY_MCP_WORKSPACE is named in src/ or mcp/", () => {
  // One path (decision workspace-is-the-only-path): the variables are neither read nor set for another process.
  assert.deepEqual([...SRC, ...MCP].filter(file => /RLOCAL_WORKSPACE|RAILWAY_MCP_WORKSPACE|\bworkspaceSwitch\b|\bescapeRefusal\b/.test(code(file))).map(rel), []);
});

test("no follower is started anywhere: the old path's way for an edit to travel is deleted, and `rlocal up --watch` is refused always", async () => {
  // The follower (it was src/watch.ts run as a script, started by `rlocal up` and `rlocal sandbox up`) is deleted. What
  // is pinned: nothing in src/ or mcp/ starts one or watches a tree to apply it; what is left in src/watch.ts only
  // reads and stops a follower that older code left behind.
  assert.deepEqual([...SRC, ...MCP].filter(file => /\bstartFollowing\b|\bfollowByDefault\b/.test(code(file))).map(rel), []);
  const watch = code(join(ROOT, "src", "watch.ts"));
  assert.doesNotMatch(watch, /\bspawn\(|fsWatch|process\.argv/, "src/watch.ts starts no process, watches nothing and is not a script");
  const cli = code(join(ROOT, "src", "cli.ts"));
  assert.doesNotMatch(cli, /\bwatchFiles\b|\bfsWatch\(/, "the foreground watcher of `rlocal up --watch` is deleted");
  // `rlocal sandbox up`: a follower left by an earlier version is stopped.
  assert.match(cli, /if \(workspacePath\(\)\) \{\n[^\n]*stopFollowing\([^\n]*\n      \}\n/, "sandbox up: a follower left by an earlier version is stopped");
  // `rlocal up`: refused with --watch before anything is started; after an apply a leftover follower is stopped.
  assert.match(cli, /async function up\(flags: Flags\): Promise<void> \{\n  if \(flags\.watch\) throw new Error\(WATCH_REFUSED\);/);
  assert.match(cli, /if \(flags\.reapply\) return;\n[^\n]*\n[^\n]*\n  watching\.stopFollowing\(loaded\.state\.dir, undefined, "the daemon watches the workspace"\);/);
  assert.match(code(join(ROOT, "src", "sandbox.ts")), /export const workspacePath = \(\): boolean => backend\.target === "raildev";/);
});

// ---- door A ---------------------------------------------------------------------------------

test("door A (the sandbox opened as a remote environment) lives in the MCP server alone, and what runs inside is the same server on the same workspace", async () => {
  // rlocal knows nothing of the door: it names neither the tool nor the mark of being inside. Its part is the hosts'
  // state on a copy (src/hosts.ts), which is the daemon's whichever door is used.
  assert.deepEqual(SRC.filter(file => /railway_open|RAILWAY_MCP_INSIDE/.test(read(file))).map(rel), [], "src/ names door A's tool or its mark");
  // One module prepares a sandbox to be opened, and only the server's one handler calls into it.
  const openers = MCP.filter(file => importsOf(file).some(imported => imported.to === "mcp/open.ts")).map(rel);
  assert.deepEqual(openers, ["mcp/server.ts"], "mcp/open.ts is imported by the server only");
  const server = code(join(ROOT, "mcp", "server.ts"));
  assert.equal(server.split('name === "railway_open"').length - 1, 1, "railway_open is dispatched at one place");
  assert.match(server, /if \(name === "railway_open"\) return toolOpen\(input\);/);
  // What the host needs of its login shell is written by that module and no other.
  assert.deepEqual([...SRC, ...MCP].filter(file => /\bIS_SANDBOX\b/.test(code(file))).map(rel), ["mcp/open.ts"]);
  // "I am inside" has one writer (the registration railway_open makes) and one reader.
  const marked = MCP.filter(file => /RAILWAY_MCP_INSIDE/.test(code(file))).map(rel).sort();
  assert.deepEqual(marked, ["mcp/inside.ts", "mcp/open.ts"]);
  assert.match(code(join(ROOT, "mcp", "open.ts")), /env: \{ RAILWAY_MCP_INSIDE: target\.sandboxId\b/);
  assert.match(code(join(ROOT, "mcp", "inside.ts")), /env\.RAILWAY_MCP_INSIDE\b/);
  // The inside end holds no client of its own: it imports nothing of rlocal, and reaches out by the daemon's one route.
  const inside = importsOf(join(ROOT, "mcp", "inside.ts"));
  assert.deepEqual(inside.filter(imported => under(imported.to, "src")).map(imported => imported.to), [], "mcp/inside.ts imports from src/");
  assert.doesNotMatch(code(join(ROOT, "mcp", "inside.ts")), /\bfetch\(|\bspawn(?:Sync)?\(/, "mcp/inside.ts fetches or starts nothing itself");

  // What railway_open registers inside is this same server, at home on the same workspace: not a second implementation.
  const { insideServerConfig } = await import("../mcp/open.ts");
  const { CLIENTS_WORK, TOOL_ROUTE, selfOf, travels } = await import("../mcp/inside.ts");
  const config = insideServerConfig({ sandboxId: "sbx-0001", environmentId: "env-1", name: "home", projectDir: "/work/app" });
  assert.equal(config.args.at(-1), "/opt/rlocal/mcp/server.ts");
  assert.equal(config.env.RAILWAY_MCP_CWD, "/work/app", "the server inside works on the sandbox's own workspace");
  const self = selfOf(config.env, join(ROOT, "no-such-seed.json"));
  assert.deepEqual(self, { id: "sbx-0001", name: "home" });
  // Home stays home (its files and commands are the local daemon's); another sandbox, a fork and the client's own
  // work travel up the one route to the client on the person's machine. Opening is the client's work.
  assert.equal(TOOL_ROUTE, "/tool");
  assert.ok(CLIENTS_WORK.has("railway_open"));
  for (const tool of ["railway_read", "railway_edit", "railway_search", "railway_run", "railway_status"]) {
    assert.equal(travels(tool, {}, self!), false, `${tool} on home stays in the sandbox`);
    assert.equal(travels(tool, { sandbox: "sbx-0001" }, self!), false, `${tool} naming home stays in the sandbox`);
    assert.equal(travels(tool, { sandbox: "sbx-0002" }, self!), true, `${tool} on another sandbox travels`);
    assert.equal(travels(tool, { fork: "a" }, self!), true, `${tool} on a fork travels`);
  }
  assert.equal(selfOf({}, join(ROOT, "no-such-seed.json")), undefined, "on a person's machine nothing says inside");
});

// ---- the document itself ------------------------------------------------------------------

const MONOREPO = process.env.LADDER_MONOREPO ?? process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo");

test("every file path cited in docs/ARCHITECTURE.md exists (and a cited line is within the file)", () => {
  assert.ok(existsSync(DOC), "docs/ARCHITECTURE.md is missing");
  const text = read(DOC);
  const missing: string[] = [];
  let checked = 0;
  for (const match of text.matchAll(/`([^`\s]+)`/g)) {
    const cited = match[1]!;
    const local = /^(src|mcp|test|docs|bin|scripts|demo)\//.test(cited) || cited === "package.json";
    const mono = cited.startsWith("packages/");
    if (!local && !mono) continue;
    // A pattern (`mcp/**`, `fork-<label>.json`) is not a path.
    if (/[*<>{}]|\.\.\./.test(cited)) continue;
    if (mono && !existsSync(MONOREPO)) continue;
    const [path = "", line] = cited.replace(/[.,;:]+$/, "").split(/:(?=\d)/);
    const file = join(mono ? MONOREPO : ROOT, path);
    checked += 1;
    if (!existsSync(file)) {
      missing.push(cited);
      continue;
    }
    const first = Number((line ?? "").split("-")[0]);
    if (first && statSync(file).isFile() && first > read(file).split("\n").length) missing.push(`${cited} (the file is shorter than that)`);
  }
  assert.deepEqual(missing, []);
  assert.ok(checked > 40, `only ${checked} paths were found in the document: the citation pattern no longer matches how it cites`);
});

test("every piece of code the document cites by line still exists (docs/architecture/anchors.json)", () => {
  // The line NUMBER may have moved (python3 docs/architecture/repin.py rewrites it); the code it stood for must be there.
  const anchors = JSON.parse(read(join(ROOT, "docs", "architecture", "anchors.json"))) as Array<[string, string, number]>;
  assert.ok(anchors.length > 100);
  const lost = anchors.filter(([file, text]) => !existsSync(join(ROOT, file)) || !read(join(ROOT, file)).includes(text)).map(([file, text]) => `${file}: ${text}`);
  assert.deepEqual(lost, [], "code the document cites is gone: read what replaced it, fix docs/ARCHITECTURE.md and the anchor");
});

test("docs/ARCHITECTURE.md keeps its thirteen sections, in order, and names every MCP tool the server offers", () => {
  const text = read(DOC);
  const headings = [...text.matchAll(/^## (\d+)\. /gm)].map(match => Number(match[1]));
  assert.deepEqual(headings, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  const tools = [...read(join(ROOT, "mcp", "server.ts")).matchAll(/^\s+name: "(railway_\w+)"/gm)].map(match => match[1]!);
  assert.ok(tools.length >= 12);
  for (const tool of tools) assert.ok(text.includes(tool), `the document does not name ${tool}`);
});

test("no source file calls a function of a module it imports from without importing that function (the repository has no type checker; a rebase once dropped such an import and every test stayed green)", async () => {
  // Found live: `linesSince` of src/docker.ts was used in src/cli.ts's follow() and no longer imported; nothing ran
  // that path, and an up in a sandbox ended "linesSince is not defined". This is not a type check: it sees only a
  // call `name(` of a name another of rlocal's own modules exports, in a file that imports something else from that
  // module, where the file neither imports nor declares the name.
  const { readdirSync, readFileSync: read } = await import("node:fs");
  const { dirname: up, join: at, resolve: full } = await import("node:path");
  const { fileURLToPath: path } = await import("node:url");
  const root = up(up(path(import.meta.url)));
  const files = ["src", "mcp"].flatMap(dir => readdirSync(at(root, dir)).filter(name => name.endsWith(".ts")).map(name => at(root, dir, name)));
  const text = new Map(files.map(file => [file, read(file, "utf8")]));
  const exported = (source: string) => new Set([...source.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)].map(match => match[1]!));
  const lost = (file: string, source: string): string[] => {
    const imported = new Set<string>();
    const modules = new Set<string>();
    for (const match of source.matchAll(/^import\s+(?:type\s+)?(?:\*\s+as\s+(\w+)|\{([^}]*)\})\s+from\s+"(\.[^"]+)"/gm)) {
      modules.add(full(up(file), match[3]!));
      if (match[1]) imported.add(match[1]);
      for (const part of (match[2] ?? "").split(",")) if (part.trim()) imported.add(part.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, ""));
    }
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const found: string[] = [];
    for (const module of modules) {
      for (const name of exported(text.get(module) ?? "")) {
        if (imported.has(name)) continue;
        const word = name.replace(/\$/g, "\\$");
        if (!new RegExp(`(?<![\\w$.'"\`])${word}\\(`).test(body)) continue;
        // Declared here (a local of the same name, a parameter, a method): not the other module's.
        if (new RegExp(`(?:const|let|var|function\\*?|class)\\s+${word}\\b|[(,{]\\s*${word}\\s*[,:)=}?]|\\b${word}\\s*=>|^\\s+(?:async\\s+)?${word}\\(`, "m").test(body)) continue;
        found.push(`${file.slice(root.length + 1)} calls ${name}() of ${module.slice(root.length + 1)} without importing it`);
      }
    }
    return found;
  };
  assert.deepEqual([...text].flatMap(([file, source]) => lost(file, source)), []);
  // The rule sees the fault it was written for.
  const cli = at(root, "src", "cli.ts");
  const dropped = text.get(cli)!.replace(/^(import \{[^}]*?)\blinesSince, /m, "$1");
  assert.notEqual(dropped, text.get(cli), "src/cli.ts no longer imports linesSince: point this at another name it uses");
  assert.deepEqual(lost(cli, dropped), ["src/cli.ts calls linesSince() of src/docker.ts without importing it"]);
});
