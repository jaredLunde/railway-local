// The probe's in-sandbox helper (docs/design/workspace.md 7.2; build step 2). A PROTOTYPE of the
// daemon's workspace routes, not the daemon: one process, started over one held-open exec stream,
// reading one JSON request per line on stdin and answering one JSON line on stdout.
//
//   node helper.cjs <workspace dir> <sandbox id> <tool dir>
//
// It implements read, edit (write is an edit), search, list, run and the barrier (`wait`) against
// the git repository at <workspace dir>. Every reply names the sandbox, the branch, and the
// generation; the generation is persisted beside the workspace and raised on every change this
// process makes or finds. After a change it asks rlocal's own apply server to rebuild
// (`<tool dir>/bin/rlocal up --reapply`, which asks `rlocal up --serve`), and records which
// generation is applied.
//
// What it is not: there is no file watcher (a change made by a `run` is found by comparing the
// tree after the command; a change by anything else is found at the next request), no lock, no
// snapshot, no export, no once-claims. Plain CommonJS with no dependency, so it runs on the
// sandbox image's node as it is.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(process.argv[2] || process.cwd());
const SANDBOX = process.argv[3] || process.env.RAILWAY_SANDBOX_ID || "unknown";
const TOOL = process.argv[4] || "/opt/rlocal";
const STATE_DIR = process.env.PROBE_STATE_DIR || path.join(path.dirname(ROOT), ".rlocal-probe");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const APPLY = process.env.PROBE_APPLY || `${TOOL}/bin/rlocal up --reapply`;
const MAX_READ = 256 * 1024;
const MAX_OUT = 24 * 1024;

fs.mkdirSync(STATE_DIR, { recursive: true });
let state = { generation: 1, applied: 1, failed: null, tree: "", log: [] };
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) };
} catch {}
const persist = () => {
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state));
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
};

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const sha = data => crypto.createHash("sha256").update(data).digest("hex").slice(0, 12);
const git = (...args) => spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const branch = () => (git("rev-parse", "--abbrev-ref", "HEAD").stdout || "").trim() || "?";

/** A fingerprint of the working tree: the tree a commit of everything not ignored would have. HEAD and the index are not touched. */
function treeOf() {
  const index = path.join(STATE_DIR, `index-${process.pid}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    spawnSync("git", ["-C", ROOT, "read-tree", "HEAD"], { env });
    spawnSync("git", ["-C", ROOT, "add", "-A"], { env });
    return (spawnSync("git", ["-C", ROOT, "write-tree"], { env, encoding: "utf8" }).stdout || "").trim();
  } finally {
    fs.rmSync(index, { force: true });
  }
}

/** Where a request's path lands, or an error: nothing outside the workspace, nothing in .git. */
function inside(relative) {
  const full = path.resolve(ROOT, String(relative || ""));
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) throw new Error(`${relative}: outside the workspace`);
  if (full === path.join(ROOT, ".git") || full.startsWith(path.join(ROOT, ".git") + path.sep)) throw new Error(`${relative}: inside .git`);
  return full;
}
const rel = full => path.relative(ROOT, full) || ".";

// ---- generation, apply, barrier ----------------------------------------------------------------

let applying = null; // { generation, startedAt }
let waiters = [];
const where = () => ({ sandbox: SANDBOX, branch: branch(), generation: state.generation, applied: state.applied, building: applying ? applying.generation : null, failed: state.failed });

function changed(why, files) {
  state.generation += 1;
  state.tree = treeOf();
  state.log.push({ at: Date.now(), event: "generation", generation: state.generation, why, files: (files || []).slice(0, 20) });
  if (state.log.length > 400) state.log = state.log.slice(-400);
  persist();
  send({ event: "generation", generation: state.generation, why, files: (files || []).slice(0, 20) });
  apply();
  return state.generation;
}

/** Finds a change nothing told this process about (a command it ran, a write by another process). */
function noticeChanges(why) {
  const tree = treeOf();
  if (!state.tree) {
    state.tree = tree;
    persist();
    return null;
  }
  if (tree === state.tree) return null;
  const files = (spawnSync("git", ["-C", ROOT, "diff", "--name-only", state.tree, tree], { encoding: "utf8" }).stdout || "").trim().split("\n").filter(Boolean);
  return changed(why, files);
}

function apply() {
  if (applying) return; // The running apply is followed by another when the generation moved meanwhile.
  const generation = state.generation;
  applying = { generation, startedAt: Date.now() };
  let output = "";
  let live = false;
  const done = (ok, code) => {
    const ms = Date.now() - applying.startedAt;
    const summary = (output.split("\n").find(line => /live in |nothing to replace/.test(line)) || "").replace(/^\s*[^\w]*\s*/, "").trim();
    if (ok) {
      state.applied = Math.max(state.applied, generation);
      if (state.failed && state.failed.generation <= generation) state.failed = null;
    } else {
      state.failed = { generation, exit: code, tail: output.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-25).join("\n") };
    }
    state.log.push({ at: Date.now(), event: ok ? "applied" : "failed", generation, ms, summary });
    persist();
    send({ event: ok ? "applied" : "failed", generation, ms, summary });
    applying = null;
    for (const waiter of waiters.splice(0)) waiter();
    if (state.generation > generation) apply();
  };
  const scale = (() => {
    const n = require("os").cpus().length;
    return n >= 4 ? "2" : n >= 2 ? "3" : "6";
  })();
  const child = spawn("sh", ["-c", APPLY], { cwd: ROOT, env: { ...process.env, NO_COLOR: "1", RLOCAL_START_TIMEOUT_SCALE: process.env.RLOCAL_START_TIMEOUT_SCALE || scale }, stdio: ["ignore", "pipe", "pipe"] });
  const onText = chunk => {
    output += chunk;
    // rlocal says the moment the change is live (`@applied`, src/cli.ts); what it does after is housekeeping.
    if (!live && /(^|\n)\s*@applied /.test(output)) live = true;
  };
  child.stdout.on("data", onText);
  child.stderr.on("data", onText);
  child.on("error", error => {
    output += String(error);
    done(false, 127);
  });
  child.on("close", code => done(code === 0, code));
}

/** The flush barrier: resolves when the current generation is applied, or its build failed, or the time is up. */
function barrier(timeoutMs) {
  noticeChanges("found before a read of running code");
  return new Promise(resolve => {
    const began = Date.now();
    const check = () => {
      if (state.applied >= state.generation) return resolve({ waitedMs: Date.now() - began, ok: true });
      if (!applying && state.failed && state.failed.generation >= state.generation) return resolve({ waitedMs: Date.now() - began, ok: false, failed: state.failed });
      if (Date.now() - began >= timeoutMs) return resolve({ waitedMs: Date.now() - began, ok: false, timedOut: true });
      if (!applying) apply();
      waiters.push(check);
    };
    const timer = setInterval(() => {
      if (Date.now() - began >= timeoutMs) {
        clearInterval(timer);
        check();
      }
    }, 500);
    const finish = resolve;
    resolve = value => {
      clearInterval(timer);
      finish(value);
    };
    check();
  });
}

// ---- the tools -----------------------------------------------------------------------------------

function read(request) {
  const files = [];
  for (const item of request.files || []) {
    const want = typeof item === "string" ? { path: item } : item;
    try {
      const full = inside(want.path);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) throw new Error("is a directory (use list)");
      const bytes = fs.readFileSync(full);
      if (bytes.includes(0)) throw new Error("binary file");
      const text = bytes.toString("utf8");
      const lines = text.split("\n");
      const start = Math.max(1, Number(want.start) || 1);
      const end = Math.min(lines.length, Number(want.end) || lines.length);
      const part = start === 1 && end === lines.length ? text : lines.slice(start - 1, end).join("\n");
      if (Buffer.byteLength(part) > MAX_READ) throw new Error(`over ${MAX_READ / 1024} KiB in one call; ask for a line range (the file has ${lines.length} lines)`);
      files.push({ path: rel(full), hash: sha(bytes), lines: lines.length, start, end, content: part });
    } catch (error) {
      files.push({ path: String(want.path), error: error.code === "ENOENT" ? "missing" : error.message });
    }
  }
  return { files };
}

/** The lines of the file that most resemble the start of a text that was not found, exactly as they are, with their numbers. */
function nearestText(text, old) {
  const lines = text.split("\n");
  const wanted = old.split("\n").map(line => line.trim()).filter(Boolean);
  if (!wanted.length) return undefined;
  let at = -1;
  for (const want of wanted.slice(0, 3)) {
    at = lines.findIndex(line => line.trim() === want);
    if (at === -1) at = lines.findIndex(line => want.length >= 12 && line.includes(want.slice(0, Math.min(40, want.length))));
    if (at !== -1) break;
  }
  if (at === -1) return undefined;
  const from = Math.max(0, at - 1);
  const to = Math.min(lines.length, at + Math.min(12, old.split("\n").length + 2));
  return { from: from + 1, lines: lines.slice(from, to) };
}

/** One edit request: operations across files, all or none. Compare, then write temporary files and rename. */
function edit(request) {
  const operations = request.operations || [];
  const next = new Map(); // full path -> Buffer | null (deleted)
  const current = full => (next.has(full) ? next.get(full) : fs.existsSync(full) ? fs.readFileSync(full) : null);
  const refuse = (index, operation, why, extra) => ({ refused: { index, op: operation.op, path: operation.path, why, ...extra } });
  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index];
    let full;
    try {
      full = inside(operation.path);
    } catch (error) {
      return refuse(index, operation, error.message);
    }
    const now = current(full);
    if (operation.hash && now && sha(now) !== operation.hash) return refuse(index, operation, "the file changed since you read it (stale hash); read it again", { currentHash: sha(now) });
    if (operation.op === "write") {
      if (operation.create_only && now) return refuse(index, operation, "the file exists already", { currentHash: sha(now) });
      next.set(full, Buffer.from(String(operation.content ?? ""), "utf8"));
    } else if (operation.op === "replace") {
      if (!now) return refuse(index, operation, "no such file");
      const text = now.toString("utf8");
      const old = String(operation.old ?? "");
      if (!old) return refuse(index, operation, "old is empty");
      const count = text.split(old).length - 1;
      if (count === 0) return refuse(index, operation, "old was not found in the file, exactly as given (check whitespace; read the lines again)", { currentHash: sha(now), ...(request.nearest ? { nearest: nearestText(text, old) } : {}) });
      if (count > 1 && !operation.all) return refuse(index, operation, `old occurs ${count} times; give more surrounding text so it occurs once, or set all`, { currentHash: sha(now) });
      next.set(full, Buffer.from(operation.all ? text.split(old).join(String(operation.new ?? "")) : text.replace(old, () => String(operation.new ?? "")), "utf8"));
    } else if (operation.op === "delete") {
      if (!now) return refuse(index, operation, "no such file");
      next.set(full, null);
    } else if (operation.op === "rename") {
      if (!now) return refuse(index, operation, "no such file");
      let to;
      try {
        to = inside(operation.to);
      } catch (error) {
        return refuse(index, operation, error.message);
      }
      if (current(to)) return refuse(index, operation, `${operation.to} exists already`);
      next.set(to, now);
      next.set(full, null);
    } else return refuse(index, operation, `unknown operation "${operation.op}"`);
  }
  // Nothing was refused: write every file beside its place, then rename each into it.
  const staged = [];
  for (const [full, bytes] of next) {
    if (bytes === null) continue;
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const temporary = `${full}.rlocal-${process.pid}.tmp`;
    let mode;
    try {
      mode = fs.statSync(full).mode;
    } catch {}
    fs.writeFileSync(temporary, bytes, mode ? { mode } : {});
    staged.push([temporary, full]);
  }
  for (const [temporary, full] of staged) fs.renameSync(temporary, full);
  for (const [full, bytes] of next) if (bytes === null) fs.rmSync(full, { force: true });
  const files = [...next].map(([full, bytes]) => ({ path: rel(full), ...(bytes === null ? { deleted: true } : { hash: sha(bytes), bytes: bytes.length }) }));
  const before = state.tree || treeOf();
  const tree = treeOf();
  if (tree === before && state.tree) return { files, unchanged: true };
  const generation = changed("edit", files.map(file => file.path));
  return { files, produced: generation };
}

function search(request) {
  const context = Math.max(0, Math.min(10, Number(request.context ?? 2)));
  const globs = [].concat(request.globs || request.glob || []).filter(Boolean);
  const pattern = String(request.pattern || "");
  if (!pattern) throw new Error("pattern is empty");
  const hasRg = spawnSync("sh", ["-c", "command -v rg"], { encoding: "utf8" }).status === 0;
  const ran = hasRg
    ? spawnSync("rg", ["-n", "--no-heading", "--color", "never", "-C", String(context), ...(request.fixed ? ["-F"] : []), ...(request.ignore_case ? ["-i"] : []), "-g", "!.git", ...globs.flatMap(glob => ["-g", glob]), "-e", pattern, "."], { cwd: ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
    : spawnSync("git", ["-C", ROOT, "grep", "-n", "-I", "--untracked", "-C", String(context), ...(request.fixed ? ["-F"] : ["-E"]), ...(request.ignore_case ? ["-i"] : []), "-e", pattern, "--", ...(globs.length ? globs.map(glob => `:(glob)${glob.includes("/") ? glob : `**/${glob}`}`) : ["."])], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const out = (ran.stdout || "").replace(/^\.\//gm, "");
  const matches = out.split("\n").filter(line => /^[^:\n]+:\d+:/.test(line)).length;
  return { engine: hasRg ? "rg" : "git grep", matches, text: out.length > MAX_OUT ? `${out.slice(0, MAX_OUT)}\n… (cut at ${MAX_OUT / 1024} KiB: narrow the pattern or the globs)` : out, ...(ran.status > 1 ? { error: (ran.stderr || "").trim().slice(0, 400) } : {}) };
}

function list(request) {
  const target = String(request.path || ".");
  if (/[*?[]/.test(target)) {
    const ran = git("ls-files", "-co", "--exclude-standard", "--", `:(glob)${target}`);
    const names = (ran.stdout || "").split("\n").filter(Boolean);
    return { entries: names.slice(0, 500).map(name => ({ path: name, type: "file", size: (() => { try { return fs.statSync(path.join(ROOT, name)).size; } catch { return 0; } })() })), more: Math.max(0, names.length - 500) };
  }
  const full = inside(target);
  const stat = fs.statSync(full);
  if (!stat.isDirectory()) return { entries: [{ path: rel(full), type: "file", size: stat.size }], more: 0 };
  const depth = Math.max(1, Math.min(6, Number(request.depth) || 1));
  const entries = [];
  const walk = (dir, level) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".rlocal-sync") continue;
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        entries.push({ path: `${rel(at)}/`, type: "dir" });
        if (level < depth && rel(at) !== ".railway/local") walk(at, level + 1);
      } else entries.push({ path: rel(at), type: entry.isSymbolicLink() ? "link" : "file", size: (() => { try { return fs.statSync(at).size; } catch { return 0; } })() });
    }
  };
  walk(full, 1);
  return { entries: entries.slice(0, 800), more: Math.max(0, entries.length - 800) };
}

function containerOf(service) {
  const names = (spawnSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf8" }).stdout || "").split("\n").filter(Boolean);
  return names.filter(name => new RegExp(`-${service.replace(/[^A-Za-z0-9_-]/g, "")}-\\d+$`).test(name)).sort()[0];
}

async function run(request) {
  let edited;
  if (request.operations && request.operations.length) {
    edited = edit({ operations: request.operations, nearest: request.nearest });
    if (edited.refused) return { edited, notRun: "the edit was refused, so the command was not run" };
  }
  const place = String(request.where || "workspace");
  const waited = await barrier(Math.max(1, Number(request.wait_seconds ?? 900)) * 1000);
  if (!waited.ok && waited.failed) return { ...(edited ? { edited } : {}), barrier: waited, notRun: `generation ${waited.failed.generation} failed to build, so the command was not run against an older build` };
  const ranOn = state.applied;
  let command;
  let args;
  let options = { stdio: ["ignore", "pipe", "pipe"] };
  if (place === "workspace") {
    command = "bash";
    args = ["-lc", String(request.command)];
    options = { ...options, cwd: ROOT };
  } else {
    const container = containerOf(place);
    if (!container) return { barrier: waited, notRun: `no running container for a service named "${place}" (railway_status lists the services)` };
    command = "docker";
    args = ["exec", container, "sh", "-c", String(request.command)];
  }
  const began = Date.now();
  const timeoutMs = Math.max(1, Math.min(900, Number(request.timeout_seconds) || 120)) * 1000;
  const result = await new Promise(resolve => {
    const child = spawn(command, args, options);
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      output += `\n(killed: no exit in ${timeoutMs / 1000} s)`;
    }, timeoutMs);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("error", error => {
      clearTimeout(timer);
      resolve({ exit: 127, output: String(error) });
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ exit: code ?? 137, output });
    });
  });
  const lines = result.output.split("\n");
  let output = lines.length > 200 ? `… (${lines.length - 200} earlier lines not shown)\n${lines.slice(-200).join("\n")}` : result.output;
  if (output.length > MAX_OUT) output = `… (cut)\n${output.slice(-MAX_OUT)}`;
  const produced = place === "workspace" ? noticeChanges("a command changed files") : null;
  return { ...(edited ? { edited } : {}), barrier: waited, where: place, exit: result.exit, ms: Date.now() - began, ranOn, output, ...(produced ? { produced } : {}) };
}

// ---- the request loop -----------------------------------------------------------------------------

async function handle(request) {
  switch (request.op) {
    case "hello":
      if (!state.tree) {
        state.tree = treeOf();
        persist();
      }
      return { pid: process.pid, root: ROOT, head: (git("rev-parse", "HEAD").stdout || "").trim(), rg: spawnSync("sh", ["-c", "command -v rg"]).status === 0 };
    case "read":
      return read(request);
    case "edit":
      return edit(request);
    case "search":
      return search(request);
    case "list":
      return list(request);
    case "run":
      return run(request);
    case "wait":
      return { barrier: await barrier(Math.max(0, Number(request.timeout_seconds ?? 900)) * 1000) };
    case "apply": {
      // Asked for explicitly (a railway_up on a sandbox that is already up): apply the tree as it is, whether or not the generation moved.
      noticeChanges("found before an apply");
      if (!applying && state.applied >= state.generation && request.force) {
        state.applied = state.generation - 1;
        apply();
      }
      return { barrier: await barrier(Math.max(0, Number(request.timeout_seconds ?? 900)) * 1000) };
    }
    case "status": {
      const changes = (git("status", "--porcelain", "--untracked-files=all").stdout || "").split("\n").filter(Boolean);
      return { head: (git("rev-parse", "--short", "HEAD").stdout || "").trim(), changes, log: state.log.slice(-(Number(request.log) || 20)) };
    }
    case "log":
      return { log: state.log };
    default:
      throw new Error(`unknown op "${request.op}"`);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const at = buffer.indexOf("\n");
    if (at === -1) break;
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      send({ error: "not JSON" });
      continue;
    }
    // Requests are answered as they finish, not in order: a read is not held behind a run that waits for a build.
    Promise.resolve()
      .then(() => handle(request))
      .then(
        result => send({ id: request.id, ...where(), ...result }),
        error => send({ id: request.id, ...where(), error: String(error && error.message ? error.message : error) }),
      );
  }
});
process.stdin.on("end", () => process.exit(0));
send({ event: "ready", ...where(), pid: process.pid });
