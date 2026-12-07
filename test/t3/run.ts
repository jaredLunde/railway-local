// Proves that an MCP server's "MCP App" UI renders inside T3 Code.
//
//   node --experimental-strip-types test/t3/run.ts [--model <slug>] [--provider <id>] [--keep]
//
// It starts its own T3 Code server (temp data dir, free port), points a temp
// project at test/t3/server.mjs through `.mcp.json`, has the agent call the
// `demo_canvas` tool in a real thread, then opens that thread in headless
// Chrome and reads the nonce out of the app's sandboxed iframe. The server a
// developer already has running is never touched. One short agent turn is
// billed to the machine's existing Claude Code login.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Browser, findChrome, waitFor } from "./cdp.ts";

const HERE = import.meta.dirname;
const OUT = join(HERE, "out");
const SCREENSHOT = join(OUT, "mcp-app.png");
const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const SERVER_NAME = "demo-canvas";
const TOOL = "demo_canvas";

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const provider = option("--provider", "claudeAgent");
const model = option("--model", "claude-sonnet-5-5");
const keep = args.includes("--keep");

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(62)}  ${detail}`);
  return ok;
}

/** Pairing tokens and signed asset URLs must not reach the terminal. */
const redact = (text: string): string => text.replace(/(token[=:"\s%A-Za-z0-9]{0,6}?[=:]\s*"?)[A-Za-z0-9._-]{6,}/gi, "$1<redacted>").replace(/\/api\/assets\/[^/\s"]+/g, "/api/assets/<signed>");
const oneLine = (text: string, max = 160): string => redact(text).replace(/\s+/g, " ").trim().slice(0, max);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** Runs `t3 <command words> --base-dir <base> <rest>` against the isolated server. */
function t3(base: string, cwd: string, command: string, ...rest: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(T3, [...command.split(" "), "--base-dir", base, ...rest], { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Speaks MCP to the demo server directly: what a host would see before any agent is involved. */
async function probeMcpServer(nonce: string): Promise<{ resourceUri?: string; mimeType?: string; html?: string; resultNonce?: string }> {
  const child = spawn(process.execPath, [join(HERE, "server.mjs")], { env: { ...process.env, DEMO_CANVAS_NONCE: nonce }, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, any>();
  let buffer = "";
  child.stdout.on("data", chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line) {
        const message = JSON.parse(line);
        if (message.id !== undefined) replies.set(message.id, message);
      }
    }
  });
  let id = 0;
  const call = async (method: string, params: object = {}): Promise<any> => {
    const mine = ++id;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`);
    const reply = await waitFor(`${method} reply`, 10_000, async () => replies.get(mine), 20);
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  };
  try {
    await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t3-proof", version: "0" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const tool = (await call("tools/list")).tools.find((candidate: any) => candidate.name === TOOL);
    const resourceUri: string | undefined = tool?._meta?.ui?.resourceUri;
    const content = resourceUri ? (await call("resources/read", { uri: resourceUri })).contents[0] : undefined;
    const result = await call("tools/call", { name: TOOL, arguments: {} });
    return { resourceUri, mimeType: content?.mimeType, html: content?.text, resultNonce: result.structuredContent?.nonce };
  } finally {
    child.kill();
  }
}

let server: ChildProcess | undefined;
let browser: Browser | undefined;
let temp: string | undefined;

async function stopServer(): Promise<void> {
  const child = server;
  server = undefined;
  if (!child || child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, name); // The server's process group: it also runs the provider and the MCP server.
    } catch {
      // Already gone.
    }
  };
  signal("SIGTERM");
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 8_000))]);
  if (child.exitCode === null) {
    signal("SIGKILL");
    await exited;
  }
}

async function main(): Promise<void> {
  const nonce = `nonce-${randomBytes(6).toString("hex")}`;
  const marker = `MCP APP RENDERED OK ${nonce}`;

  // ---- prerequisites -------------------------------------------------------
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return;
  const chrome = findChrome();
  if (!check("headless Chrome is available", chrome !== undefined, chrome ? chrome.replace(homedir(), "~") : "none under ~/.t3/tools; set T3_PROOF_CHROME")) return;
  if (!existsSync(join(HERE, "node_modules", "@modelcontextprotocol", "sdk"))) {
    const install = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--silent"], { cwd: HERE, encoding: "utf8" });
    if (install.status !== 0) {
      check("MCP SDK is installed", false, oneLine(install.stderr));
      return;
    }
  }

  // ---- the MCP server on its own ------------------------------------------
  const probed = await probeMcpServer(nonce);
  check("tool declares _meta.ui.resourceUri with a ui:// uri", probed.resourceUri?.startsWith("ui://") === true, probed.resourceUri ?? "missing");
  check("resource is served as text/html;profile=mcp-app", probed.mimeType === "text/html;profile=mcp-app", probed.mimeType ?? "missing");
  check("tool result carries the nonce in structuredContent", probed.resultNonce === nonce, probed.resultNonce ?? "missing");
  const htmlIsNonceFree = probed.html !== undefined && !probed.html.includes(nonce);
  check("app HTML does not contain the nonce", htmlIsNonceFree, "so the frame can only learn it from the host");

  // ---- an isolated T3 Code server -----------------------------------------
  temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-mcp-app-")));
  const base = join(temp, "base");
  const project = join(temp, "project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  mkdirSync(base);
  writeFileSync(join(project, "README.md"), "# mcp-app-proof\n");
  // Claude Code is the provider, so the server is configured the Claude Code
  // way: a project `.mcp.json`, approved and allowed in local settings so no
  // prompt can block the headless turn.
  writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [join(HERE, "server.mjs")], env: { DEMO_CANVAS_NONCE: nonce } } } }, null, 2)}\n`);
  // T3_PROOF_BARE=1 leaves the settings file out, to see whether `.mcp.json` alone is enough.
  if (!process.env.T3_PROOF_BARE) writeFileSync(join(project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}__${TOOL}`] } }, null, 2)}\n`);

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = "";
  server = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", project], { cwd: project, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout!.on("data", chunk => (log += chunk));
  server.stderr!.on("data", chunk => (log += chunk));
  const started = Date.now();
  const ready = await waitFor("server ready", 60_000, async () => log.includes("T3 Code server is ready") || server?.exitCode !== null, 200).then(() => server?.exitCode === null, () => false);
  if (!check("isolated T3 server starts", ready, ready ? `${origin}, ${((Date.now() - started) / 1000).toFixed(1)}s` : oneLine(log.slice(-400), 240))) return;

  const added = t3(base, project, "project add", "--title", "mcp-app-proof", project);
  if (!check("project is added over the CLI", added.status === 0, oneLine(added.stdout + added.stderr, 90))) return;

  // ---- a real thread -------------------------------------------------------
  const prompt = `Call the MCP tool ${TOOL} from the ${SERVER_NAME} server exactly once with no arguments, then reply with one short sentence. Do nothing else.`;
  const start = t3(base, project, "thread start", "--provider", provider, "--model", model, "--json", project, prompt);
  let threadId = "";
  try {
    threadId = JSON.parse(start.stdout).threadId ?? "";
  } catch {
    // Reported below.
  }
  if (!check("thread starts over the CLI", start.status === 0 && threadId !== "", threadId || oneLine(start.stdout + start.stderr))) return;

  const turnStarted = Date.now();
  let shown: any;
  const settled = await waitFor("thread to finish", 240_000, async () => {
    const show = t3(base, project, "thread show", "--json", threadId);
    if (show.status !== 0) return undefined;
    shown = JSON.parse(show.stdout);
    const { status, activeRunId, pendingRequestCount } = shown.thread;
    return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
  }, 1_500).then(() => true, () => false);
  const thread = shown?.thread;
  const reply: string = shown?.messages?.findLast?.((message: any) => message.role === "assistant")?.text ?? "";
  check("`t3 thread show` reports the turn completed", settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount} ${((Date.now() - turnStarted) / 1000).toFixed(1)}s provider=${thread?.providerInstanceId} model=${thread?.model}${shown?.error ? ` error=${oneLine(JSON.stringify(shown.error), 80)}` : ""}`);
  check("agent replied", reply.trim() !== "", oneLine(reply, 90));

  // T3 reads the ui:// resource once and stores it as a thread attachment.
  const attachments = join(base, "userdata", "attachments");
  const snapshots = existsSync(attachments) ? readdirSync(attachments).filter(name => name.endsWith(".html")) : [];
  const snapshot = snapshots.length === 1 ? readFileSync(join(attachments, snapshots[0]!), "utf8") : "";
  check("T3 snapshotted the app document as an attachment", snapshots.length === 1, `${snapshots.length} html file(s) in <base>/userdata/attachments`);
  check("snapshot has T3's injected CSP and no nonce", /http-equiv="Content-Security-Policy" content="default-src 'none'/.test(snapshot) && !snapshot.includes(nonce), snapshot ? `${snapshot.length} bytes` : "no snapshot");

  // ---- the web UI ----------------------------------------------------------
  const pairing = t3(base, project, "auth pairing create", "--base-url", origin, "--ttl", "5m", "--label", "mcp-app-proof", "--json");
  let pairUrl = "";
  try {
    pairUrl = JSON.parse(pairing.stdout).pairUrl ?? "";
  } catch {
    // Reported below.
  }
  if (!check("pairing link is minted over the CLI", pairing.status === 0 && pairUrl.startsWith(origin), pairing.status === 0 ? "t3 auth pairing create" : oneLine(pairing.stderr))) return;

  browser = await Browser.launch(chrome!);
  await browser.goto(pairUrl);
  const paired = await waitFor("pairing", 30_000, async () => browser!.evaluate<boolean>("!location.pathname.startsWith('/pair') && document.body.innerText.includes('mcp-app-proof')")).then(() => true, () => false);
  if (!check("headless browser pairs with the server", paired, paired ? "" : oneLine(await browser.evaluate<string>("document.body.innerText"), 120))) return;

  const environmentId = readFileSync(join(base, "userdata", "environment-id"), "utf8").trim();
  await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`);

  const frameInfo = await waitFor("app iframe", 30_000, async () =>
    browser!.evaluate<{ sandbox: string | null; src: string; width: number; height: number } | null>(
      "(() => { const f = [...document.querySelectorAll('iframe')].find(f => f.src.includes('/api/assets/')); if (!f) return null; f.scrollIntoView({ block: 'center' }); const r = f.getBoundingClientRect(); return { sandbox: f.getAttribute('sandbox'), src: f.src, width: Math.round(r.width), height: Math.round(r.height) }; })()",
    ),
  ).catch(() => null);
  check("thread page shows a sandboxed app iframe", frameInfo !== null && frameInfo.sandbox !== null && frameInfo.width > 0 && frameInfo.height > 0, frameInfo ? `sandbox="${frameInfo.sandbox}" ${frameInfo.width}x${frameInfo.height} src=${oneLine(new URL(frameInfo.src).pathname, 40)}` : "no iframe with an /api/assets/ src");

  let frameText = "";
  const rendered = await waitFor("nonce inside the frame", 30_000, async () => {
    const frame = (await browser!.frameTexts()).find(candidate => candidate.url.includes("/api/assets/"));
    frameText = frame?.text ?? frameText;
    return frameText.includes(marker);
  }).then(() => true, () => false);
  check("frame's own DOM contains the marker with the nonce", rendered, oneLine(frameText, 60) || "frame had no text");
  const cards = ["web", "api", "postgres"].filter(name => frameText.split("\n").includes(name));
  check("frame shows three service cards", cards.length === 3, cards.join(", "));
  const pageText = await browser.evaluate<string>("document.body.innerText");
  check("marker is absent from the page outside the frame", !pageText.includes(marker), "so the DOM read above is the frame, not the transcript");

  await new Promise(resolve => setTimeout(resolve, 500)); // Let the scroll and the frame's resize paint.
  mkdirSync(OUT, { recursive: true });
  const png = await browser.screenshot();
  writeFileSync(SCREENSHOT, png);
  check("screenshot saved", png.length > 20_000, `${SCREENSHOT} (${Math.round(png.length / 1024)} KB)`);
  if (browser.console.length > 0) console.log(`      page console errors: ${oneLine(browser.console.join(" | "), 300)}`);
}

let crashed = false;
try {
  await main();
} catch (error) {
  crashed = true;
  check("run reached the end", false, oneLine(error instanceof Error ? (error.stack ?? error.message) : String(error), 300));
} finally {
  await browser?.close().catch(() => {});
  await stopServer();
  if (temp && !keep) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  else if (temp) console.log(`      kept ${temp}`);
}

const failed = checks.filter(candidate => !candidate.ok);
console.log(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}  ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
