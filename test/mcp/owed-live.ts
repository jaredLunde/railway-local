// Live, functional (a raildev slot; small sandboxes; everything created is destroyed): what the MCP tools owed a live
// run after the unit stage, on ONE base sandbox started by the CLI (not by this server) with no RAILWAY_MCP_TARGET set:
//
//   1. no target: railway_status and railway_fork follow the checkout's sandbox record (b27fdb8).
//   2. the fork's start: the waits between the railway_fork call and the job's cli:start, from the trace's marks and the
//      job's own timing mark, beside the room check timed alone (14dd999); the job borrows this server's stream.
//   3. railway_sweep: a measure that does not run makes no fork; an unused fork is reused and only the lacking one is
//      made, each fork named (90eadb8, 3712895).
//   4. railway_check: run by the sandbox's daemon, answered from its record the second time, run again with fresh=true (d42da5d).
//   5. the app's Keep: the comparison of that sweep drawn in a real browser frame by a page that plays the host, the
//      button pressed twice with the mouse, the frame's own tools/call (railway_down keep=<fork>) carried to this server.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/mcp/owed-live.ts [--evidence <dir>]
//
// A live harness is never a unit test: under the test runner it leaves at once.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture, newRun, prepareCopy, recordOf, sleep } from "../loops/lib.ts";
import { redactHome } from "./redact.ts";

const REPO = join(import.meta.dirname, "..", "..");
// Every line of the report goes through the run's redaction: an absolute path under the home directory is written with ~.
const run = redactHome(newRun("mcp-owed"));
const flag = (name: string): string | undefined => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const EVIDENCE = flag("--evidence") ?? mkdtempSync(join(tmpdir(), "mcp-owed-"));
mkdirSync(EVIDENCE, { recursive: true });
process.env.T3_RECORD = "0";
process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const QUIET_FILE = "/tmp/raildev-quiet";
// The quiet file is whoever made it's: its content says who (an agent id and a UTC time). This harness removes it only
// when the content is its own, never overwrites another's, and starts no sandbox or browser while another's exists.
const QUIET_MINE = `mcp agent a01ee5ed4d3348bb9 pid ${process.pid}`;
const quietIsMine = (): boolean => {
  try {
    return readFileSync(QUIET_FILE, "utf8").startsWith(QUIET_MINE);
  } catch {
    return false;
  }
};
const releaseQuiet = (): void => {
  if (quietIsMine()) rmSync(QUIET_FILE, { force: true });
};
const othersQuiet = async (): Promise<void> => {
  for (let waited = 0; existsSync(QUIET_FILE) && !quietIsMine(); waited += 5) {
    if (waited % 60 === 0) console.log(`      waiting: ${QUIET_FILE} is another's (${waited} s)`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
};
const takeQuiet = async (what: string): Promise<void> => {
  for (;;) {
    await othersQuiet();
    try {
      writeFileSync(QUIET_FILE, `${QUIET_MINE} ${what} ${new Date().toISOString()}\n`, { flag: "wx" });
      return;
    } catch {
      // Made by another between the look and the write: wait for it.
    }
  }
};

let slot: string | undefined;
function releaseSlot(): void {
  if (!slot) return;
  rmSync(join(slot, "owner"), { force: true });
  try {
    rmdirSync(slot);
  } catch {}
  slot = undefined;
}
process.on("exit", releaseSlot);
let stopped: () => void = () => process.exit(143);
process.on("SIGTERM", () => stopped());
for (const began = Date.now(); !slot; ) {
  // The hold is the coordinator's: nothing is started while it is there.
  if (!existsSync("/tmp/raildev-hold")) {
    for (const candidate of ["/tmp/raildev-slot-1", "/tmp/raildev-slot-2"]) {
      try {
        mkdirSync(candidate);
        slot = candidate;
        writeFileSync(join(candidate, "owner"), `mcp agent (test/mcp/owed-live.ts): the tools' owed live legs and the app's Keep press (functional; one small sandbox and two small forks)\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
        console.log(`      holding ${candidate} after ${Math.round((Date.now() - began) / 1000)}s`);
        break;
      } catch {
        // Held by someone else.
      }
    }
  }
  if (!slot) await sleep(5000);
}

const { mintToken, liveSandboxes, destroySandbox, sandboxRoom } = await import("../../src/raildev.ts");
const { useTarget } = await import("../../src/sandbox.ts");
const facts = fixture();
let created: string[] = [];
let crashed: string | undefined;
const words = (result: { content?: Array<{ text: string }> }): string => (result.content ?? []).map(part => part.text).join("\n");
let track: () => void = () => {};
stopped = () => {
  void (async () => {
    releaseQuiet();
    track();
    for (const id of created) await destroySandbox(id, facts.environmentId).catch(() => {});
    console.log(`STOPPED: asked the platform to destroy ${created.join(", ") || "nothing (none created)"}`);
    process.exit(143);
  })();
};

try {
  process.env.RLOCAL_RAILDEV_TOKEN = await mintToken();
  await useTarget("raildev");
  const home = prepareCopy("mcpowed-home");
  delete process.env.RAILWAY_MCP_TARGET;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: home.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1" });
  const traceFile = join(EVIDENCE, "mcp-trace.jsonl");
  rmSync(traceFile, { force: true });
  process.env.RAILWAY_MCP_TRACE = traceFile;
  const timing = join(EVIDENCE, "fork-timing.jsonl");
  rmSync(timing, { force: true });
  track = (): void => {
    const record = recordOf(home.project);
    const marked = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(Boolean).map(line => (JSON.parse(line) as { box?: unknown }).box).filter((box): box is string => typeof box === "string" && /^[0-9a-f-]{36}$/.test(box)) : [];
    created = [...new Set([...created, record?.id, ...(record?.forks ?? []).map(fork => fork.id), ...marked].filter((id): id is string => Boolean(id)))];
  };
  run.numbers.commit = (await import("node:child_process")).spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();

  // ---- the base: started by the CLI, as a person does in a terminal; this server has started nothing ---------------------
  await othersQuiet();
  const upLog = join(EVIDENCE, "cli-up.log");
  const upBegan = Date.now();
  const upExit = await new Promise<number | null>(resolve => {
    const child = spawn("/bin/sh", ["-c", '"$0" "$@" > "$UP_LOG" 2>&1', join(REPO, "bin", "rlocal"), "sandbox", "up", "--target", "raildev", "--idle-minutes", "60", "--railway-project", facts.projectId, "--railway-environment", facts.environmentId, "--volume", "db=fork", "--size", "small", "--only", "api"], { cwd: home.project, stdio: "ignore", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "", UP_LOG: upLog } });
    const watch = setInterval(track, 5000);
    const limit = setTimeout(() => child.kill("SIGTERM"), 20 * 60_000);
    child.on("exit", code => {
      clearInterval(watch);
      clearTimeout(limit);
      resolve(code);
    });
  });
  track();
  const base = recordOf(home.project);
  run.check("setup: `rlocal sandbox up` in a terminal brings up a small sandbox (api on a forked db) and records it for the checkout", upExit === 0 && Boolean(base?.id), `exit ${upExit} in ${Math.round((Date.now() - upBegan) / 1000)} s; record ${base?.id ?? "(none)"}; log tail: ${existsSync(upLog) ? readFileSync(upLog, "utf8").trim().split("\n").slice(-3).join(" | ").slice(0, 400) : "(no log)"}`);
  if (!base?.id) throw new Error("no base sandbox: nothing else can run");

  const server = await import("../../mcp/server.ts");
  const call = async (name: string, tool: string, input: Record<string, unknown>, expect: RegExp): Promise<{ said: string; raw: { content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean } }> => {
    const began = Date.now();
    let raw = (await server.callTool(tool, input).catch(error => ({ content: [{ type: "text", text: `${tool} threw: ${error instanceof Error ? error.message : String(error)}` }], isError: true }))) as { content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
    let said = words(raw);
    for (let again = 0; tool === "railway_status" && said.includes("RETURNED BECAUSE THE START HAS GONE QUIET") && again < 10; again += 1) {
      raw = (await server.callTool(tool, input)) as typeof raw;
      said = words(raw);
    }
    track();
    run.timings[name] = Date.now() - began;
    const ok = expect.test(said);
    run.check(name, ok, `${Date.now() - began} ms: ${ok && said.length > 1100 ? `${said.slice(0, 400)}\n… (${said.length - 1000} characters left out) …\n${said.slice(-600)}` : said.slice(0, 2200)}`);
    writeFileSync(join(EVIDENCE, `said-${Object.keys(run.timings).length.toString().padStart(2, "0")}-${tool}.txt`), run.redact(`${name}\n${JSON.stringify(input)}\n\n${said}\n`));
    return { said, raw };
  };

  // ---- 1. no target, no start by this server: the checkout's sandbox record decides (b27fdb8) ----------------------------
  run.check("no target: RAILWAY_MCP_TARGET is not set and this server started nothing", process.env.RAILWAY_MCP_TARGET === undefined, "unset");
  await call("no target: railway_status with no target, on a sandbox the CLI started, answers for the sandbox (the checkout's record), READY", "railway_status", {}, /(^|\n)Your workspace is sandbox [^\n]*\n[^\n]*: READY/);

  let sweepArgs: Record<string, unknown> | undefined;
  let comparison: Awaited<ReturnType<typeof call>> | undefined;
  try {
    // ---- 2. the fork's start (14dd999) ------------------------------------------------------------------------------------
    const roomBegan = Date.now();
    const room = await sandboxRoom(facts.environmentId, facts.projectId).catch(() => undefined);
    run.numbers.roomCheckAloneMs = Date.now() - roomBegan;
    run.note("fork start: the room check timed alone (its two questions to the platform, from this process)", `${run.numbers.roomCheckAloneMs} ms: ${room ? `${room.live.length} live, limit ${room.limit ?? "(none given)"}` : "no answer"}`);
    const relay = server.relayOf(base.id);
    const attached = relay ? await Promise.race([relay.attached, sleep(60_000).then(() => false)]) : false;
    const carriedBefore = await server.lentCarried(base.id);
    run.check("fork start: this server is attached to the base and lends its stream before the fork is asked (the status above attached it)", attached === true && carriedBefore !== undefined, `relay ${relay ? `attached ${attached}` : "never started"}; lending ${carriedBefore === undefined ? "not listening" : `listening, ${carriedBefore} carried so far`}`);
    await takeQuiet("a timed railway_fork");
    let forkBegan = 0;
    let forked: Awaited<ReturnType<typeof call>>;
    try {
      process.env.RLOCAL_TIMING_FILE = timing;
      forkBegan = Date.now();
      forked = await call("no target: railway_fork with no target forks the checkout's sandbox (one small fork)", "railway_fork", { labels: ["t-1"], size: "small" }, /Forking sandbox [0-9a-f-]+/);
      await call("fork start: one railway_status waits for the fork", "railway_status", {}, /t-1/);
    } finally {
      delete process.env.RLOCAL_TIMING_FILE;
      releaseQuiet();
    }
    track();
    const traced = readFileSync(traceFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { fork?: { beforeStart?: Record<string, number | string> } });
    const marks = traced.map(entry => entry.fork?.beforeStart).filter(Boolean).at(-1);
    const jobMarks = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { ts: number; pid: number; phase: string; sinceProcessStartMs?: number }) : [];
    const cliStart = jobMarks.find(entry => entry.phase === "cli:start" && entry.pid !== process.pid);
    run.numbers.forkBeforeStart = marks ?? null;
    run.numbers.forkCallToCliStartMs = cliStart ? cliStart.ts - forkBegan : null;
    run.numbers.forkJobNodeStartMs = cliStart?.sinceProcessStartMs ?? null;
    run.check("fork start: the trace marks each wait between the tool call and the job's start", Boolean(marks) && ["siteMs", "connectMs", "roomMs", "earlierForksMs", "spawnMs", "totalMs"].every(key => typeof marks![key] === "number"), JSON.stringify(marks ?? null));
    run.check("fork start: a status came first, so the room check ran beside the job's start and not before it", marks?.room === "beside the job's start", String(marks?.room));
    run.check("fork start: from the railway_fork call to the job's cli:start, measured by the job's own mark (run 33-B2: 4.1 s)", typeof run.numbers.forkCallToCliStartMs === "number" && (run.numbers.forkCallToCliStartMs as number) < 4100, `${run.numbers.forkCallToCliStartMs} ms (the job's node start ${run.numbers.forkJobNodeStartMs} ms of it)`);
    const carriedAfter = await server.lentCarried(base.id);
    run.numbers.lentCarried = { before: carriedBefore ?? null, after: carriedAfter ?? null };
    run.check("lent stream: the fork job borrowed this server's stream to the base (the lender carried requests for it)", carriedBefore !== undefined && carriedAfter !== undefined && carriedAfter > carriedBefore, `carried ${carriedBefore} before, ${carriedAfter} after`);
    run.check("fork: the fork this call made is named in its result", /t-1/.test(forked.said), forked.said.split("\n").find(line => line.includes("t-1"))?.slice(0, 300) ?? "(not named)");

    // ---- 3. railway_sweep (90eadb8, 3712895) ------------------------------------------------------------------------------
    // Each candidate reports a time as its last line, so the comparison has a best one to offer to keep.
    const CANDIDATES = { plain: `echo '{"ok":true,"migrate_ms":120}'`, slow: `sleep 2; echo '{"ok":true,"migrate_ms":2300}'` };
    await othersQuiet();
    const forksBefore = (recordOf(home.project)?.forks ?? []).map(fork => fork.label);
    await call("sweep: a measure that does not run in the base makes no fork and runs nothing, and says so", "railway_sweep", { service: "api", candidates: CANDIDATES, measure: "echo this measure fails >&2; exit 3", question: "Which way keeps the rows?" }, /NO FORK WAS MADE and no candidate was run\. The measure command was tried once first, in the base[\s\S]*exit 3/);
    run.check("sweep: after the refused sweep the checkout has the forks it had", JSON.stringify((recordOf(home.project)?.forks ?? []).map(fork => fork.label)) === JSON.stringify(forksBefore), `${forksBefore.join(", ")} before; ${(recordOf(home.project)?.forks ?? []).map(fork => fork.label).join(", ")} after`);
    sweepArgs = { service: "api", candidates: CANDIDATES, measure: "echo rows 3", question: "Which way keeps the rows?" };
    comparison = await call("sweep: one call reuses the unused fork, makes the one it lacks, runs both candidates and names every fork", "railway_sweep", sweepArgs, /Forks: [^\n]*t-1 reused[^\n]*made by this call[\s\S]*|Forks: [^\n]*made by this call[^\n]*t-1 reused/);
    run.check("sweep: both candidates passed, each in its own fork", /PASS +plain +fork \S+[\s\S]*PASS +slow +fork \S+|PASS +slow +fork \S+[\s\S]*PASS +plain +fork \S+/.test(comparison.said), comparison.said.split("\n").filter(line => /^\s*(PASS|FAIL|Not run)/.test(line)).join(" | ").slice(0, 500) || "(no rows)");
    const madeLabel = /Forks: [^\n]*?(\S+) made by this call/.exec(comparison.said)?.[1] ?? "";
    run.check("sweep: the fork this call made is named in the result by the label it has on the checkout's record", Boolean(madeLabel) && (recordOf(home.project)?.forks ?? []).some(fork => fork.label === madeLabel) && new RegExp(`fork ${madeLabel}\\b`).test(comparison.said), `made: ${madeLabel || "(not named)"}; on record: ${(recordOf(home.project)?.forks ?? []).map(fork => `${fork.label} (${fork.id.slice(0, 8)})`).join(", ")}`);

    // ---- 4. railway_check (d42da5d) ---------------------------------------------------------------------------------------
    const checked = await call("check: railway_check is run by the sandbox's own daemon, and says so", "railway_check", { fork: "base" }, /Every probe was RUN NOW by the sandbox's own daemon at generation \d+,/);
    run.note("check: the rows of the first check", checked.said.split("\n").filter(line => /^\s+(ok|FAIL|PASS|✓|✗|pass|fail)\b|Wiring:/.test(line)).slice(0, 12).join(" | ").slice(0, 900) || checked.said.slice(0, 900));
    const probes = (checked.raw.structuredContent as { check?: { probes?: unknown[] }; probes?: unknown[] } | undefined);
    run.note("check: what the view is given (keys)", Object.keys(probes ?? {}).join(", "));
    await call("check: asked again with nothing changed, the daemon answers from its record and the result says it was NOT run again", "railway_check", { fork: "base" }, /NOT RUN AGAIN: the sandbox's daemon answered from its own record, verified at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC at generation \d+/);
    await call("check: fresh=true runs every probe again, and says that fresh asked for it", "railway_check", { fork: "base", fresh: true }, /Every probe was RUN NOW by the sandbox's own daemon at generation \d+ \(fresh=true asked for it\)/);
    const standing = await call("check: railway_status after the passing check", "railway_status", { wait_seconds: 0 }, /READY/);
    run.note("check: the status lines that speak of the check", standing.said.split("\n").filter(line => /verified|last check|railway_check/i.test(line)).join(" | ").slice(0, 900) || "(none)");
  } catch (error) {
    run.check("the owed legs ran to their end", false, error instanceof Error ? (error.stack ?? error.message).slice(0, 900) : String(error));
  }

  // ---- 5. the app's Keep, pressed in a browser frame ---------------------------------------------------------------------
  if (comparison?.raw.structuredContent) {
    const { appDocument } = await import("../../mcp/app/document.ts");
    const { Browser, findChrome } = await import("../t3/cdp.ts");
    const embed = (value: unknown): string => JSON.stringify(value).replaceAll("<", "\\u003c");
    const chrome = findChrome();
    run.check("keep: a headless Chrome is on this machine", Boolean(chrome), chrome ? "found under ~/.t3/tools" : "none found; set T3_PROOF_CHROME");
    if (chrome) {
      const page = `<!doctype html><html><head><meta charset="utf-8"><style>body { margin: 0; background: #09090b; } iframe { border: 0; display: block; }</style></head><body>
<script>
const APP = ${embed(appDocument())};
const RESULT = ${embed({ content: comparison.raw.content, structuredContent: comparison.raw.structuredContent })};
window.__calls = []; window.__seen = [];
const iframe = document.createElement("iframe");
iframe.setAttribute("sandbox", "allow-scripts allow-forms");
iframe.width = 644; iframe.height = 320; iframe.srcdoc = APP;
document.body.append(iframe);
const send = payload => iframe.contentWindow.postMessage({ jsonrpc: "2.0", ...payload }, "*");
window.__answer = (id, result) => send({ id, result });
window.addEventListener("message", event => {
  if (event.source !== iframe.contentWindow) return;
  const message = event.data;
  window.__seen.push(message.method || "reply");
  if (message.method === "ui/initialize") send({ id: message.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "owed-live", version: "0" }, hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext: { theme: "dark", displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] } } });
  if (message.method === "ui/notifications/initialized") {
    send({ method: "ui/notifications/tool-input", params: { arguments: ${embed(sweepArgs)} } });
    send({ method: "ui/notifications/tool-result", params: RESULT });
    setTimeout(() => { document.body.dataset.done = "1"; }, 600);
  }
  if (message.method === "tools/call") window.__calls.push({ id: message.id, params: message.params });
  if (message.method === "ui/notifications/size-changed") iframe.height = Math.round(message.params.height);
});
</script></body></html>`;
      const file = join(EVIDENCE, "keep-host.html");
      writeFileSync(file, page);
      await othersQuiet();
      const browser = await Browser.launch(chrome, { width: 700, height: 1000 });
      const carried: Array<{ name: string; arguments: Record<string, unknown>; ms: number; isError: boolean; said: string; answered: string; given: string }> = [];
      let pumping = true;
      const pump = (async () => {
        while (pumping) {
          const pending = JSON.parse(await browser.evaluate<string>("JSON.stringify((window.__calls || []).splice(0))").catch(() => "[]")) as Array<{ id: unknown; params: { name: string; arguments?: Record<string, unknown> } }>;
          // Each call is answered when it ends, beside the others, as a host does: the frame's own poll is not held behind a keep.
          for (const asked of pending) {
            const began = Date.now();
            const entry = { name: asked.params.name, arguments: asked.params.arguments ?? {}, ms: -1, isError: false, said: "", answered: "", given: "" };
            carried.push(entry);
            void server.callTool(asked.params.name, asked.params.arguments ?? {}).catch(error => ({ content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true })).then(async given => {
              const result = given as { content: Array<{ text: string }>; isError?: boolean; structuredContent?: { view?: unknown; tool?: unknown; forkTree?: { forks?: Array<{ label: string; state: string; kept?: boolean; result?: { candidate?: string; verdict?: string } }> } } };
              track();
              // What the frame is given to draw from: the tree's forks as the server names them.
              const tree = result.structuredContent?.forkTree?.forks?.map(fork => `${fork.label} ${fork.state}${fork.kept ? " KEPT" : ""}${fork.result ? ` (${fork.result.candidate} ${fork.result.verdict})` : ""}`);
              Object.assign(entry, { ms: Date.now() - began, isError: result.isError === true, said: words(result), given: `view ${String(result.structuredContent?.view)}, tool ${String(result.structuredContent?.tool)}, forks: ${tree ? tree.join("; ") || "none" : "(no fork tree)"}` });
              entry.answered = await browser.evaluate(`(window.__answer(${JSON.stringify(asked.id)}, ${embed(result)}), "given to the frame")`).then(String, error => `NOT given to the frame: ${String(error).slice(0, 200)}`);
            });
          }
          await sleep(200);
        }
      })();
      try {
        await browser.goto(pathToFileURL(file).href);
        for (let waited = 0; waited < 30_000 && (await browser.evaluate<string>("(document.body && document.body.dataset.done) || ''")) !== "1"; waited += 200) await sleep(200);
        await sleep(800);
        const shown = async (): Promise<{ text: string; kept: string; refresh: string; button: { x: number; y: number; w: number; h: number; text: string; keep: string; others: string; disabled: boolean } | null }> =>
          (await browser.frameEvaluate<{ text: string; kept: string; refresh: string; button: { x: number; y: number; w: number; h: number; text: string; keep: string; others: string; disabled: boolean } | null }>("about:srcdoc", `(() => { const b = [...document.querySelectorAll('[data-keep]')].find(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || document.querySelector('[data-keep]'); const r = b && b.getBoundingClientRect(); return { text: document.body.innerText, kept: document.body.dataset.kept || '', refresh: document.body.dataset.refresh || '', button: b ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, text: b.textContent, keep: b.dataset.keep, others: b.dataset.others || '', disabled: b.disabled } : null }; })()`))[0]!;
        const picture = async (name: string): Promise<void> => writeFileSync(join(EVIDENCE, name), await browser.screenshot());
        const frameAt = async (): Promise<{ x: number; y: number }> => browser.evaluate<{ x: number; y: number }>("(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return { x: r.x, y: r.y }; })()");
        const press = async (button: { x: number; y: number }): Promise<void> => {
          const origin = await frameAt();
          await browser.click(origin.x + button.x, origin.y + button.y);
        };
        const first = await shown();
        await picture("keep-1-comparison.png");
        writeFileSync(join(EVIDENCE, "keep-1-comparison.txt"), first.text);
        run.check("keep: the frame draws the comparison with the question and a Keep button on the candidate that passed with the lowest time", Boolean(first.button) && first.text.includes("Which way keeps the rows?") && /Keep/.test(first.button?.text ?? ""), `button "${first.button?.text ?? "(none)"}" for ${first.button?.keep ?? "?"}, ${first.button?.w}x${first.button?.h}; frame: ${run.oneLine(first.text, 500)}`);
        if (first.button) {
          const label = first.button.keep;
          await press(first.button);
          await sleep(400);
          const armed = await shown();
          await picture("keep-2-first-press.png");
          writeFileSync(join(EVIDENCE, "keep-2-first-press.txt"), armed.text);
          run.check("keep: the first press deletes nothing and the button says what the second will delete", /^Delete 1 other\?$/.test(armed.button?.text ?? "") && carried.every(entry => entry.name !== "railway_down") && (recordOf(home.project)?.forks ?? []).length === 2, `button now "${armed.button?.text ?? "(none)"}"; calls carried so far: ${carried.map(entry => entry.name).join(", ") || "none"}; forks on record: ${(recordOf(home.project)?.forks ?? []).map(fork => fork.label).join(", ")}`);
          if (armed.button) await press(armed.button);
          await sleep(300);
          const during = await shown();
          await picture("keep-3-second-press.png");
          run.note("keep: the button right after the second press", `"${during.button?.text ?? "(gone)"}"${during.button?.disabled ? " (disabled)" : ""}`);
          let after = during;
          for (let waited = 0; waited < 170_000 && !after.kept; waited += 1000) {
            await sleep(1000);
            after = await shown();
          }
          run.check("keep: as soon as the keep has ended the frame says Kept and offers no Keep, whatever picture it had asked for meanwhile", !after.button && /Kept/.test(after.text), `button ${after.button ? `"${after.button.text}"` : "none"}; frame: ${run.oneLine(after.text, 400)}`);
          await picture("keep-4-kept-before-the-refresh.png");
          writeFileSync(join(EVIDENCE, "keep-4-kept-before-the-refresh.txt"), after.text);
          // The frame then asks for the picture again (its own refresh): what it shows once that has answered is what the person is left with.
          // A status asked before the keep ended still lists both forks; the one asked after it names the kept fork.
          for (let waited = 0; waited < 90_000 && !carried.some(entry => entry.answered && entry.given.includes("KEPT")); waited += 500) await sleep(500);
          await sleep(1500);
          after = await shown();
          await picture("keep-5-after-the-refresh.png");
          writeFileSync(join(EVIDENCE, "keep-5-after-the-refresh.txt"), after.text);
          const asked = carried.filter(entry => entry.name !== "railway_down").map(entry => `${entry.name} ${JSON.stringify(Object.fromEntries(Object.entries(entry.arguments).filter(([key]) => key !== "cwd")))} ${entry.ms} ms${entry.isError ? " (error)" : ""}, ${entry.answered || "not answered yet"}${entry.given ? ` [${entry.given}]` : ""}`);
          run.check("keep: after the keep the frame asks for the picture again, and what it then shows names the kept fork, says the other is deleted and offers no Keep", carried.some(entry => entry.given.includes("KEPT")) && after.refresh === "ok" && !after.button && /Kept/.test(after.text) && /deleted/i.test(after.text), `the frame asked: ${asked.join("; ") || "nothing"}; refresh "${after.refresh}"; button ${after.button ? `"${after.button.text}"${after.button.disabled ? " (disabled)" : ""}` : "none"}; frame: ${run.oneLine(after.text, 600)}`);
          const down = carried.find(entry => entry.name === "railway_down");
          run.numbers.keepPress = { label, down: down ? { arguments: down.arguments, ms: down.ms, isError: down.isError } : null, carried: carried.map(entry => `${entry.name} ${entry.ms} ms${entry.isError ? " (error)" : ""}`), hostSaw: await browser.evaluate<string[]>("window.__seen") };
          run.check("keep: the second press makes the frame call railway_down keep=<that fork>, and nothing else is deleted by name", Boolean(down) && down!.arguments.keep === label && !down!.isError, down ? `${JSON.stringify(down.arguments)} in ${down.ms} ms: ${run.oneLine(down.said, 600)}` : "no railway_down was carried");
          run.check("keep: the frame says it kept that fork", after.kept === label, `body.dataset.kept = "${after.kept}"; frame: ${run.oneLine(after.text, 600)}`);
          const left = (recordOf(home.project)?.forks ?? []).map(fork => fork.label);
          run.check("keep: the checkout's record has the kept fork and not the other", left.length === 1 && left[0] === label, `forks on record: ${left.join(", ") || "none"}`);
          const listed = await liveSandboxes(facts.environmentId).catch(() => undefined);
          const other = created.filter(id => id !== base.id && !(recordOf(home.project)?.forks ?? []).some(fork => fork.id === id));
          run.check("keep: the other fork is gone from the platform's list (or going)", listed !== undefined && other.length === 1, `other fork ${other.join(", ") || "(none known)"}: ${listed === undefined ? "the list could not be read" : listed.some(sandbox => other.includes(sandbox.id)) ? "still listed just after the call" : "not listed"}`);
          writeFileSync(join(EVIDENCE, "keep-calls.json"), run.redact(JSON.stringify(carried, null, 2)));
        }
      } finally {
        pumping = false;
        await pump.catch(() => {});
        await browser.close().catch(() => {});
      }
    }
  } else run.check("keep: there is a comparison to draw", false, "the sweep gave no view data");

  await call("left: railway_down destroy=true deletes the sandbox and its fork", "railway_down", { destroy: true }, /deleted/);
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH ${crashed}`);
} finally {
  releaseQuiet();
  track();
  let left: string[] = created;
  for (let attempt = 0; attempt < 50 && left.length; attempt += 1) {
    // A list that could not be read is not an empty list.
    const listed = await liveSandboxes(facts.environmentId).catch(() => undefined);
    if (!listed) {
      await sleep(4000);
      continue;
    }
    const live = new Set(listed.map(sandbox => sandbox.id));
    left = created.filter(id => live.has(id));
    if (!left.length) break;
    if (attempt % 5 === 0) for (const id of left) await destroySandbox(id, facts.environmentId).catch(() => {});
    await sleep(4000);
  }
  run.check("cleanup: every sandbox this run created is gone from the platform's list", left.length === 0, left.length ? `still listed: ${left.join(", ")}` : `${created.length} destroyed by id`);
  run.note("evidence", `the directory given with --evidence (its name: ${EVIDENCE.split("/").at(-1)})`);
  releaseSlot();
}
// The commit the run was on, at the report's top level: where the ledger reads it (test/ledger/lib.ts, report.commit).
run.finish({ commit: typeof run.numbers.commit === "string" && run.numbers.commit ? run.numbers.commit : undefined, target: "raildev sandbox, in the real app's fixture environment", workspace: "sandbox", door: "the tools from the person's machine (B), on a sandbox the CLI started; the app's frame in a headless browser" }, crashed);
