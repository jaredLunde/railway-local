// Live, measured (a raildev slot; ONE large sandbox, destroyed at the end): what a check and a status cost in exchanges
// and in time, before and after "one exchange, carrying everything" (docs/speed/loop.md, bring-up items 2, 3 and 5;
// docs/speed/mcp.md, "A check and a status are one exchange with the daemon each").
//
// The sandbox is brought up from THIS checkout, so its daemon is this checkout's. Two servers then ask it the same
// things, turn about: the one at --before <repo> (the code before the change: it asks the old way and the new daemon
// answers it as an old one would be answered) and this checkout's. Each runs in a process of its own, so neither
// shares a connection, a cache or a note with the other.
//
//   - three checks each or more (--rounds; fresh: true, so the probes run every time), as many statuses each;
//   - per call: wall time, and the exchanges counted from the client's own marks (`stream:reply` by route, `exec`),
//     which load on the host cannot change;
//   - the two pictures compared (containers and their states, the data each service is on, the guard): the daemon's
//     look against the exec's;
//   - where the probes' time went, from the daemon's own stamps;
//   - railway_plan's line when the sandbox's Railway file differs from the checkout's.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/mcp/exchanges-live.ts --before <repo> [--evidence <dir>]
//
// A live harness is never a unit test: under the test runner it leaves at once.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const flag = (name: string): string | undefined => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const REPO = join(import.meta.dirname, "..", "..");
const words = (result: { content?: Array<{ text: string }> }): string => (result.content ?? []).map(part => part.text).join("\n");

/** What of a result the comparison reads: never a value of a variable. */
function pictureOf(structured: Record<string, unknown> | undefined): Record<string, unknown> {
  const canvas = (structured ?? {}) as { nodes?: Array<{ name?: string; state?: string; off?: boolean }>; data?: unknown; guard?: unknown; phase?: unknown; lookedBy?: unknown; pagesAsked?: unknown; timing?: unknown; promotion?: { ms?: number }; checks?: { passed?: number; failed?: number } };
  return {
    phase: canvas.phase,
    nodes: (canvas.nodes ?? []).map(node => `${node.name}:${node.off ? "off" : node.state}`).sort(),
    data: canvas.data,
    guard: canvas.guard,
    lookedBy: canvas.lookedBy,
    pagesAsked: canvas.pagesAsked,
    timing: canvas.timing,
    promotionMs: canvas.promotion?.ms,
    checks: canvas.checks ? { passed: canvas.checks.passed, failed: canvas.checks.failed } : undefined,
  };
}

// ---- the worker: one server, asked over stdin, one line per answer --------------------------------------------------
if (process.argv.includes("--worker")) {
  const server = (await import(join(flag("--worker")!, "mcp", "server.ts"))) as { callTool(name: string, input: unknown): Promise<{ content?: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }> };
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const asked = JSON.parse(line) as { tool: string; input: Record<string, unknown> };
    const began = Date.now();
    const result = await server.callTool(asked.tool, asked.input).catch(error => ({ content: [{ type: "text", text: `${asked.tool} threw: ${error instanceof Error ? error.message : String(error)}` }], isError: true as const, structuredContent: undefined }));
    process.stdout.write(`__reply ${JSON.stringify({ began, ended: Date.now(), isError: result.isError === true, text: words(result), picture: pictureOf(result.structuredContent) })}\n`);
  }
  process.exit(0);
}

// ---- the run ------------------------------------------------------------------------------------------------------
const { fixture, newRun, prepareCopy, recordOf, sleep } = await import("../loops/lib.ts");
const { redactHome } = await import("./redact.ts");
const { demoPackagesMissing, enterLive } = await import("../harness/live.ts");
const BEFORE = flag("--before");
if (!BEFORE || !existsSync(join(BEFORE, "mcp", "server.ts"))) {
  console.log("--before <repo>: the checkout whose server asks the old way (the commit before this change)");
  process.exit(2);
}
const missing = demoPackagesMissing(REPO);
if (missing) {
  console.log(missing);
  process.exit(2);
}
const run = redactHome(newRun("mcp-exchanges"));
const EVIDENCE = flag("--evidence") ?? mkdtempSync(join(tmpdir(), "mcp-exchanges-"));
mkdirSync(EVIDENCE, { recursive: true });
process.env.T3_RECORD = "0";
process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const room = await enterLive("mcp agent (test/mcp/exchanges-live.ts): a check and a status before and after one-exchange; ONE large sandbox, no forks", { slots: [Number(flag("--slot") ?? 1)] });

const { mintToken, liveSandboxes, destroySandbox } = await import("../../src/raildev.ts");
const { useTarget } = await import("../../src/sandbox.ts");
const facts = fixture();
let created: string[] = [];
let crashed: string | undefined;
let track: () => void = () => {};
const workers: ChildProcess[] = [];
room.onStop = async () => {
  for (const worker of workers) worker.kill("SIGTERM");
  track();
  for (const id of created) await destroySandbox(id, facts.environmentId).catch(() => {});
  console.log(`STOPPED: asked the platform to destroy ${created.join(", ") || "nothing (none created)"}`);
};

type Answer = { began: number; ended: number; isError: boolean; text: string; picture: Record<string, unknown> };
type Marks = { exchanges: Record<string, number>; execs: number; routes: Array<{ route: string; ms: number }>; execMs: number[] };
/** A server in a process of its own, with its own marks file: asked one call at a time. */
function workerFor(name: string, repo: string, env: NodeJS.ProcessEnv): { ask(tool: string, input: Record<string, unknown>): Promise<Answer & { ms: number; marks: Marks }>; stop(): void } {
  const marksFile = join(EVIDENCE, `marks-${name}.jsonl`);
  writeFileSync(marksFile, "");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", import.meta.filename, "--worker", repo], { env: { ...env, RLOCAL_TIMING_FILE: marksFile, RAILWAY_MCP_TRACE: join(EVIDENCE, `mcp-trace-${name}.jsonl`) }, stdio: ["pipe", "pipe", "pipe"] });
  workers.push(child);
  let stderr = "";
  child.stderr!.on("data", chunk => (stderr = (stderr + String(chunk)).slice(-4000)));
  const waiting: Array<(answer: Answer) => void> = [];
  createInterface({ input: child.stdout! }).on("line", line => {
    if (line.startsWith("__reply ")) waiting.shift()?.(JSON.parse(line.slice(8)) as Answer);
  });
  child.on("exit", code => {
    for (const waiter of waiting.splice(0)) waiter({ began: Date.now(), ended: Date.now(), isError: true, text: `the ${name} server's process ended (${code}): ${stderr.slice(-600)}`, picture: {} });
  });
  return {
    async ask(tool, input) {
      const answer = await new Promise<Answer>(resolve => {
        waiting.push(resolve);
        child.stdin!.write(`${JSON.stringify({ tool, input })}\n`);
      });
      // The marks this call made: by the worker's own clock on this machine, a moment's slack for a mark written as the call ended.
      await sleep(150);
      const rows = readFileSync(marksFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { ts: number; phase: string; route?: string; ms?: number }).filter(row => row.ts >= answer.began - 5 && row.ts <= answer.ended + 100);
      const replies = rows.filter(row => row.phase === "stream:reply");
      const execs = rows.filter(row => row.phase === "exec");
      const exchanges: Record<string, number> = {};
      for (const row of replies) exchanges[row.route ?? "?"] = (exchanges[row.route ?? "?"] ?? 0) + 1;
      return { ...answer, ms: answer.ended - answer.began, marks: { exchanges, execs: execs.length, routes: replies.map(row => ({ route: row.route ?? "?", ms: row.ms ?? 0 })), execMs: execs.map(row => row.ms ?? 0) } };
    },
    stop() {
      child.stdin!.end();
    },
  };
}
const spread = (values: number[]): string => (values.length ? `${Math.min(...values)} to ${Math.max(...values)} ms (median ${[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]}; ${values.join(", ")})` : "none");
const said = (name: string, text: string): void => writeFileSync(join(EVIDENCE, `said-${name.replace(/[^a-z0-9]+/gi, "-").slice(0, 80)}.txt`), run.redact(text));

try {
  process.env.RLOCAL_RAILDEV_TOKEN = await mintToken();
  await useTarget("raildev");
  const home = prepareCopy("mcpexch-home");
  delete process.env.RAILWAY_MCP_TARGET;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: home.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0" });
  track = (): void => {
    const record = recordOf(home.project);
    created = [...new Set([...created, record?.id].filter((id): id is string => Boolean(id)))];
  };
  const git = (repo: string, ...args: string[]): string => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).stdout.trim();
  run.numbers.commit = git(REPO, "rev-parse", "HEAD");
  run.numbers.before = git(BEFORE, "rev-parse", "HEAD");
  run.note("the two servers", `after: this checkout at ${String(run.numbers.commit).slice(0, 7)}; before: ${String(run.numbers.before).slice(0, 7)}`);
  const server = await import("../../mcp/server.ts");
  const remote = await import("../../mcp/remote.ts");
  const own = async (name: string, tool: string, input: Record<string, unknown>, expect: RegExp): Promise<string> => {
    const began = Date.now();
    let text = words((await server.callTool(tool, input).catch(error => ({ content: [{ type: "text", text: `${tool} threw: ${error instanceof Error ? error.message : String(error)}` }] }))) as { content: Array<{ text: string }> });
    for (let again = 0; tool === "railway_status" && /RETURNED BECAUSE THE START HAS GONE QUIET|: STARTING/.test(text) && again < 12; again += 1) text = words((await server.callTool(tool, input)) as { content: Array<{ text: string }> });
    track();
    const ok = expect.test(text);
    run.check(name, ok, `${Date.now() - began} ms: ${ok && text.length > 900 ? `${text.slice(0, 300)} … ${text.slice(-300)}` : text.slice(0, 2400)}`);
    said(name, text);
    return text;
  };

  // ---- the sandbox, from this checkout ----------------------------------------------------------------------------
  await room.quiet();
  await own("setup: railway_up starts ONE large sandbox (the whole slice, db forked)", "railway_up", { target: "sandbox", volumes: { db: "fork" }, size: "large" }, /Started in the background/);
  await own("setup: railway_status waits to READY", "railway_status", {}, /: READY/);
  // The first check puts the services on their production images: every check after it is of a sandbox on production.
  await own("setup: the first railway_check passes (it promotes; not measured)", "railway_check", {}, /Wiring: all \d+ checks passed/);

  const before = workerFor("before", BEFORE, process.env);
  const after = workerFor("after", REPO, process.env);
  // Each server's first calls mint its token and open its connection: not measured. The check also gives the new server its note.
  for (const [name, worker] of [["before", before], ["after", after]] as const) {
    const warmStatus = await worker.ask("railway_status", {});
    const warmCheck = await worker.ask("railway_check", { fresh: true });
    run.check(`warm-up (${name}): a status and a check answer`, !warmStatus.isError && /: READY/.test(warmStatus.text) && /Wiring: all \d+ checks passed/.test(warmCheck.text), `status ${warmStatus.ms} ms, check ${warmCheck.ms} ms${warmCheck.isError ? `: ${warmCheck.text.slice(0, 600)}` : ""}`);
  }

  // ---- three checks and three statuses each, turn about -------------------------------------------------------------
  type Row = Awaited<ReturnType<typeof before.ask>>;
  const rows: Record<string, Row[]> = { "check before": [], "check after": [], "status before": [], "status after": [] };
  const ROUNDS = Math.max(3, Number(flag("--rounds") ?? 3));
  for (let round = 1; round <= ROUNDS; round += 1) {
    for (const [name, worker] of [["before", before], ["after", after]] as const) {
      const row = await worker.ask("railway_check", { fresh: true });
      rows[`check ${name}`]!.push(row);
      said(`check-${name}-${round}`, row.text);
      run.check(`round ${round}: railway_check fresh=true (${name}) passes, every probe run now`, !row.isError && /Wiring: all \d+ checks passed/.test(row.text) && /RUN NOW/.test(row.text), `${row.ms} ms; exchanges ${JSON.stringify(row.marks.exchanges)}, execs ${row.marks.execs}; lookedBy ${row.picture.lookedBy ?? "(not said)"}; pages ${row.picture.pagesAsked ?? "(not said)"}${row.isError ? `: ${row.text.slice(0, 800)}` : ""}`);
    }
    for (const [name, worker] of [["before", before], ["after", after]] as const) {
      const row = await worker.ask("railway_status", {});
      rows[`status ${name}`]!.push(row);
      said(`status-${name}-${round}`, row.text);
      run.check(`round ${round}: railway_status (${name}) says READY`, !row.isError && /: READY/.test(row.text), `${row.ms} ms; exchanges ${JSON.stringify(row.marks.exchanges)}, execs ${row.marks.execs}; lookedBy ${row.picture.lookedBy ?? "(not said)"}${row.isError ? `: ${row.text.slice(0, 800)}` : ""}`);
    }
  }
  const total = (row: Row): number => Object.values(row.marks.exchanges).reduce((sum, count) => sum + count, 0);
  const figures: Record<string, unknown> = {};
  for (const [name, list] of Object.entries(rows)) {
    figures[name] = { at: list.map(row => `${new Date(row.began).toISOString().slice(11, 19)} to ${new Date(row.ended).toISOString().slice(11, 19)}Z`), ms: list.map(row => row.ms), daemonExchanges: list.map(total), byRoute: list.map(row => row.marks.exchanges), execs: list.map(row => row.marks.execs), routeMs: list.map(row => row.marks.routes), execMs: list.map(row => row.marks.execMs), lookedBy: list.map(row => row.picture.lookedBy ?? null), pagesAsked: list.map(row => row.picture.pagesAsked ?? null) };
    run.note(`${name}: wall time`, spread(list.map(row => row.ms)));
    run.note(`${name}: when each sample ran (UTC), for marking one that a disturbance fell in`, list.map(row => `${new Date(row.began).toISOString().slice(11, 19)}-${new Date(row.ended).toISOString().slice(11, 19)}`).join(", "));
    run.note(`${name}: exchanges with the daemon, and execs`, list.map(row => `${JSON.stringify(row.marks.exchanges)} + ${row.marks.execs} exec`).join(" | "));
  }
  run.numbers.figures = figures;
  const all = (name: string, test: (row: Row) => boolean): boolean => rows[name]!.length === ROUNDS && rows[name]!.every(test);
  run.check("after: every check is ONE exchange with the daemon (/run) and no exec", all("check after", row => total(row) === 1 && row.marks.exchanges["/run"] === 1 && row.marks.execs === 0), JSON.stringify(rows["check after"]!.map(row => [row.marks.exchanges, row.marks.execs])));
  run.check("after: every check's picture is from the daemon's look", all("check after", row => row.picture.lookedBy === "daemon"), JSON.stringify(rows["check after"]!.map(row => row.picture.lookedBy)));
  run.check("after: every status is ONE exchange with the daemon (/state) and no exec", all("status after", row => total(row) === 1 && row.marks.exchanges["/state"] === 1 && row.marks.execs === 0), JSON.stringify(rows["status after"]!.map(row => [row.marks.exchanges, row.marks.execs])));
  run.check("after: every status's picture is from the daemon's look", all("status after", row => row.picture.lookedBy === "daemon"), JSON.stringify(rows["status after"]!.map(row => row.picture.lookedBy)));
  run.check("before: a check was /wait, /run, an exec and /git; a status an exec, /git and /state twice", all("check before", row => row.marks.exchanges["/wait"] === 1 && row.marks.exchanges["/run"] === 1 && row.marks.exchanges["/git"] === 1 && row.marks.execs >= 1) && all("status before", row => row.marks.execs >= 1 && (row.marks.exchanges["/state"] ?? 0) >= 2), JSON.stringify({ check: rows["check before"]!.map(row => [row.marks.exchanges, row.marks.execs]), status: rows["status before"]!.map(row => [row.marks.exchanges, row.marks.execs]) }));
  run.note("after: the pages of each check were asked", rows["check after"]!.map(row => String(row.picture.pagesAsked ?? "(not said)")).join(", "));
  run.check("after: the pages went out beside the check at least once, and stood by the daemon's word", rows["check after"]!.some(row => row.picture.pagesAsked === "with the check"), JSON.stringify(rows["check after"]!.map(row => row.picture.pagesAsked)));

  // ---- the two pictures: the daemon's look against the exec's --------------------------------------------------------
  // The words on the data changed at 51b1668 (after a start from an automatic template the db is said to be a fork of
  // the environment's volume, which it is; before, of the data "saved in the template"). A before-commit older than that
  // says the old words by design: then what each service is ON is compared (fork, new, where it is mounted), with the
  // states, the guard and the cache, and the words on whose data it is are compared only from 51b1668 on.
  const DATA_WORDS_SINCE = "51b1668";
  const sameDataWords = spawnSync("git", ["-C", String(BEFORE), "merge-base", "--is-ancestor", DATA_WORDS_SINCE, "HEAD"], { encoding: "utf8" }).status === 0;
  run.note("the words on the data are compared", sameDataWords ? `yes: the before-commit is at or after ${DATA_WORDS_SINCE}` : `no: the before-commit is older than ${DATA_WORDS_SINCE}, which changed them by design; what each service is on (fork or new, its mount) is still compared`);
  const dataOf = (data: unknown): unknown => (sameDataWords || !Array.isArray(data) ? data : data.map(row => ({ service: (row as { service?: unknown }).service, on: (row as { on?: unknown }).on, mountPath: (row as { mountPath?: unknown }).mountPath })));
  const pictureKey = (row: Row): string => JSON.stringify({ phase: row.picture.phase, nodes: row.picture.nodes, data: dataOf(row.picture.data), guard: row.picture.guard });
  {
    const old = rows["check before"]!.at(-1)!;
    const now = rows["check after"]!.at(-1)!;
    run.check("the check's picture is the same by the daemon's look as by the exec: containers and states, the data each service is on, the guard", pictureKey(old) === pictureKey(now) && (now.picture.nodes as unknown[]).length > 0, `by exec: ${pictureKey(old).slice(0, 700)} || by the daemon: ${pictureKey(now).slice(0, 700)}`);
    run.check("the check's guard was read by both (it is in the picture, not absent)", old.picture.guard !== undefined && now.picture.guard !== undefined, `exec ${JSON.stringify(old.picture.guard)} | daemon ${JSON.stringify(now.picture.guard)}`);
  }
  {
    // A status's structured result is lean (no rows), so its words are compared: every service's line, the data, and the guard's sentence.
    const timeless = (text: string): string => text.replace(/\b\d+(\.\d+)? ?(ms|s|seconds?|minutes?)\b( ago)?/g, "<t>");
    // Without the same words on the data, the two lines that say whose data it is are left out of the word-for-word comparison (the picture above compares what each service is on).
    // So are the words after "data: fork of" on a service's row, and the fork's source in the PRODUCTION line.
    const plain = (text: string): string =>
      sameDataWords
        ? timeless(text)
        : timeless(text)
            .split("\n")
            .filter(line => !/^\s*(data|DATA): /.test(line))
            .map(line => line.replace(/(data: fork of ).*$/, "$1<whose>").replace(/(is a copy-on-write fork)( of volume instance [0-9a-f-]+, forked [^:]+(:\d\d)? UTC)?:/, "$1:"))
            .join("\n");
    const old = plain(rows["status before"]!.at(-1)!.text);
    const now = plain(rows["status after"]!.at(-1)!.text);
    const first = old.split("\n").findIndex((line, index) => line !== now.split("\n")[index]);
    run.check("the status says the same, word for word, by the daemon's look as by the exec: every service's state, the data, the guard", old === now && /cannot reach the envi/.test(now) && /healthy|running/.test(now), old === now ? `${now.split("\n").length} lines the same; the guard's sentence: ${now.split("\n").find(line => /cannot reach the envi/.test(line))?.slice(0, 300)}` : `first line that differs (${first + 1}): exec "${old.split("\n")[first]?.slice(0, 300)}" | daemon "${now.split("\n")[first]?.slice(0, 300)}"`);
  }

  // ---- where the probes' time went ----------------------------------------------------------------------------------
  const timings = rows["check after"]!.map(row => row.picture.timing as { checkMs?: number; probes?: Array<{ group: string; subject: string; what: string; ms: number }> } | undefined);
  run.numbers.probeTiming = timings;
  run.check("the daemon stamps every probe: each check's result carries checkMs and a row's ms per probe", timings.every(timing => typeof timing?.checkMs === "number" && (timing.probes?.length ?? 0) > 0), JSON.stringify(timings.map(timing => [timing?.checkMs, timing?.probes?.length])));
  for (const [index, timing] of timings.entries()) {
    const byGroup: Record<string, number[]> = {};
    for (const probe of timing?.probes ?? []) (byGroup[probe.group] ??= []).push(probe.ms);
    run.note(`probes, check ${index + 1}: the whole check ${timing?.checkMs} ms in the daemon; by group, when the answers were in`, Object.entries(byGroup).map(([group, list]) => `${group} ×${list.length}: ${Math.min(...list)} to ${Math.max(...list)} ms`).join("; "));
  }

  // ---- a look is a name: anything else is refused by the live daemon, and nothing runs ---------------------------------
  const site = remote.siteFor({ cwd: home.project } as never);
  const box = remote.boxOf(site, "base")!;
  const shell = async (command: string, seconds = 60): Promise<string> => (await remote.shellIn(site, box, command, seconds * 1000).catch(error => ({ status: -1, output: String(error) }))).output.trim();
  const refusal = await shell(`cd /work/${site.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const r = await requestServer(process.cwd() + "/.railway/local", "/state", { look: "touch /tmp/ran-by-a-look" }, "lk-" + Date.now()); console.log("__refused " + JSON.stringify((r && r.reply && r.reply.look) ?? null));' 2>&1 | tail -n 3; ls /tmp/ran-by-a-look 2>&1 | tail -n 1`);
  run.check("live: /state asked with a command for a look is refused in words by the daemon, and nothing is run", /__refused \{[^\n]*no look is named[^\n]*Nothing was run/.test(refusal) && /No such file/.test(refusal), refusal.slice(-700));

  // ---- railway_plan's line when the sandbox's Railway file differs ---------------------------------------------------
  const LINE = "This plan is drawn from the Railway file in your checkout. The sandbox plans from its own copy in the workspace, and that copy differs from yours";
  const same = await own("plan: with the same Railway file on both sides the line is not said", "railway_plan", { target: "sandbox" }, /Start it with railway_up/);
  run.check("plan: no line while the files are the same", !same.includes(LINE), same.slice(0, 400));
  run.note("plan: a comment is appended to the Railway file in the sandbox's workspace", await shell(`cd /work/${site.slug} && printf '\\n// changed in the sandbox only\\n' >> .railway/railway.ts && git status --porcelain | head -n 3`));
  await sleep(3000);
  const differs = await own("plan: with the sandbox's Railway file changed, the plan says the line", "railway_plan", { target: "sandbox" }, /Start it with railway_up/);
  run.check("plan: the line is said, after the plan's picture and before what railway_up would do", differs.includes(LINE) && differs.indexOf(LINE) < differs.indexOf("railway_up would start"), differs.split("\n").filter(line => line.startsWith("This plan is drawn") || line.startsWith("railway_up would")).join(" | ").slice(0, 700));

  before.stop();
  after.stop();
  await own("left: railway_down destroy=true deletes the sandbox", "railway_down", { destroy: true }, /deleted/);
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH ${crashed}`);
} finally {
  for (const worker of workers) worker.kill("SIGTERM");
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
  run.check("cleanup: the sandbox this run created is gone from the platform's list", left.length === 0, left.length ? `still listed: ${left.join(", ")}` : `${created.length} destroyed by id`);
  run.note("evidence", `the directory given with --evidence (its name: ${EVIDENCE.split("/").at(-1)})`);
  room.release();
}
run.finish({ commit: typeof run.numbers.commit === "string" && run.numbers.commit ? run.numbers.commit : undefined, target: "raildev sandbox, in the real app's fixture environment", workspace: "sandbox", door: "the tools from the person's machine" } as never, crashed);
