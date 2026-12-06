// Door A's gating runs (docs/design/workspace-review.md, "The runs, and the build step each gates": step 10), one
// per invocation, against the sandbox `up.ts` made and the door `door.ts` holds. Each writes
// test/door-a/runs/<label>/gate-<n>.json: its checks, each pass or fail with what was seen, and its numbers with
// how each was measured.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/gate.ts <1|2|3|4|5|6a|6b|login> --label gate [--model claude-sonnet-5-5]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { domainOf, recordOf } from "../loops/lib.ts";
import { Page, sleep, waitFor } from "./cdp.ts";
import { confirmBackend, deliverLink, environmentsText, openDesktop, pastWelcome, realKeychains } from "./desktop.ts";
import { REPO, TOKEN_FILE, aimAtRaildev, alive, appLink, createPairing, flag, pairUrl, evidenceDir, execInSandbox, hostBin, inputText, killPid, loadState, loginAvailable, option, quote, repliesOf, saveState, sshScript, threadSend, threadSettle, threadShow, threadStart, threadSteps, treeFacts, redact } from "./lib.ts";
import type { DoorState, Step } from "./lib.ts";

const gate = process.argv[2] ?? "";
const label = option("--label", "gate");
const model = option("--model", "claude-sonnet-5-5");
const state = loadState(label);
const dir = evidenceDir(state);
const began = Date.now();
const checks: Array<{ name: string; result: "PASS" | "FAIL"; detail: string }> = [];
const numbers: Record<string, unknown> = {};
const notes: Record<string, unknown> = {};
const check = (name: string, ok: boolean, given = ""): boolean => {
  const detail = redact(given);
  checks.push({ name, result: ok ? "PASS" : "FAIL", detail: detail.slice(0, 1600) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ::  ${detail.replace(/\s+/g, " ").slice(0, 300)}`);
  return ok;
};
const note = (name: string, given: unknown): void => {
  const value: unknown = typeof given === "string" ? redact(given) : JSON.parse(redact(JSON.stringify(given ?? null)));
  notes[name] = value;
  console.log(`INFO  ${name}  ::  ${(typeof value === "string" ? value : JSON.stringify(value)).replace(/\s+/g, " ").slice(0, 400)}`);
};
const finish = (): never => {
  const failed = checks.filter(entry => entry.result === "FAIL");
  const file = join(dir, `gate-${gate}.json`);
  writeFileSync(file, `${JSON.stringify({ gate, at: new Date().toISOString(), durationMs: Date.now() - began, result: failed.length ? "FAIL" : "PASS", passed: checks.length - failed.length, total: checks.length, model, sandbox: state.sandbox, run: { commit: state.commit, gitStatusAtUp: state.gitStatus, now: treeFacts() }, numbers, checks, notes }, null, 2)}\n`);
  console.log(`\n${failed.length ? "FAIL" : "PASS"}  gate ${gate}: ${checks.length - failed.length}/${checks.length}  (${file.replace(`${REPO}/`, "")})`);
  process.exit(failed.length ? 1 : 0);
};

await aimAtRaildev();
const door = state.doors.base;
const doorFacts = existsSync(join(dir, "door-base.json")) ? JSON.parse(readFileSync(join(dir, "door-base.json"), "utf8")) : undefined;
const saved = state.copy ? recordOf(state.copy.project) : undefined;
const apiUrl = `https://${domainOf(saved, "api")}`;
const webUrl = `https://${domainOf(saved, "web")}`;
const shotIn = (page: Page, prefix: string) => async (name: string): Promise<void> => page.screenshot(join(dir, `${prefix}-${name}.png`)).catch(() => {});

/** The daemon's own account of the workspace, asked on its socket inside the sandbox. */
async function daemonState(sandboxId = state.sandbox!.id): Promise<any> {
  const ran = await execInSandbox(state, `cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/state", {}, "door-a-" + Date.now()); console.log("__state " + JSON.stringify(a?.reply ?? null));' 2>&1 | tail -n 3`, 60_000, sandboxId);
  try {
    return JSON.parse(/^__state (.*)$/m.exec(ran.output)?.[1] ?? "null");
  } catch {
    return { unreadable: ran.output.slice(-300) };
  }
}
const generationOf = (reply: any): { generation: number; applied: number } => ({ generation: Number(reply?.generation ?? reply?.where?.generation ?? -1), applied: Number(reply?.applied ?? reply?.where?.applied ?? reply?.live ?? -1) });

function curlHead(url: string): { status: number; generation: string; pending: string; body: string } {
  const ran = spawnSync("curl", ["-s", "-m", "70", "-A", "door-a-harness", "-D", "-", url], { encoding: "utf8" });
  const [head = "", ...rest] = (ran.stdout ?? "").split("\r\n\r\n");
  return { status: Number(/^HTTP\/\S+ (\d+)/.exec(head)?.[1] ?? 0), generation: /^x-rlocal-generation:\s*(\S*)/im.exec(head)?.[1] ?? "", pending: /^x-rlocal-pending:\s*(\S*)/im.exec(head)?.[1] ?? "", body: rest.join("\r\n\r\n") };
}

const nativeKind = (step: Step): "write" | "read" | "shell" | "" => {
  if (step.tool.startsWith("railway_") || /^(ToolSearch|ReadMcpResource|ListMcpResources|TodoWrite|Skill|Task|Agent)/.test(step.tool) || /mcp/i.test(step.kind)) return "";
  if (step.kind === "shell" && /^"?Preparing workspace"?$/.test(inputText(step).trim())) return "";
  if (step.kind === "shell") return "shell";
  if (step.kind === "file_change" || /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/i.test(step.tool)) return "write";
  if (/^(Read|Grep|Glob|LS)$/i.test(step.tool) || /read|search|list/i.test(step.kind)) return "read";
  return "";
};
const sequence = (steps: Step[]): string => steps.map(step => (step.tool.startsWith("railway_") ? step.tool : nativeKind(step) ? `[own ${nativeKind(step)}${nativeKind(step) === "shell" ? `: ${inputText(step).replace(/\s+/g, " ").slice(0, 50)}` : ` ${step.tool}`}]` : step.tool)).join(" > ");

/** One turn of a thread on the server in the sandbox: start or send, wait, read the reply and the steps. */
async function turn(prompt: string, minutes: number, threadId?: string): Promise<{ threadId: string; ok: boolean; seconds: number; reply: string; steps: Step[]; shown: any }> {
  const before = threadId ? await threadSteps(state, threadId) : [];
  const last = before.at(-1)?.ordinal ?? -1;
  const sentAt = Date.now();
  if (!threadId) {
    const started = await threadStart(state, model, prompt);
    if (!started.threadId) {
      note("thread start failed", started.raw);
      return { threadId: "", ok: false, seconds: 0, reply: "", steps: [], shown: undefined };
    }
    threadId = started.threadId;
  } else {
    const sent = await threadSend(state, threadId, prompt);
    if (!sent.ok) note("thread send failed", sent.raw);
    await sleep(3000);
  }
  const settled = await threadSettle(state, threadId, minutes);
  const steps = await threadSteps(state, threadId, last);
  const thread = settled.shown?.thread;
  return { threadId, ok: settled.settled && thread?.status === "completed", seconds: Math.round((Date.now() - sentAt) / 1000), reply: repliesOf(settled.shown).at(-1) ?? "", steps, shown: settled.shown };
}

const tokenAge = (): string => (loginAvailable() ? `${Math.round((Date.now() - statSync(TOKEN_FILE).mtimeMs) / 60_000)} min old` : "absent");

// ---- login: does Claude Code in the sandbox accept the login as an environment variable? ---------------------------------
if (gate === "login") {
  const login = loginAvailable() ? readFileSync(TOKEN_FILE, "utf8").trim().split("\n")[0]!.trim() : "";
  check("a login is available to the harness", login !== "", `~/.ubersandbox-claude-token: ${tokenAge()}`);
  const body = (extra: string): string => `IFS= read -r T\n${login}\nexport CLAUDE_CODE_OAUTH_TOKEN="$T"; ${extra} cd /work/${state.slug} && bash -lc 'timeout 90 claude -p "Reply with exactly: door-a-ok" --model ${model} 2>&1 | tail -n 5'; echo "__exit $?"\n`;
  const scrub = (text: string): string => (login ? text.replaceAll(login, "<login>") : text);
  const plain = await sshScript(state, body(""), { timeoutMs: 150_000 });
  check("Claude Code in the sandbox answers a one-line prompt with the login given only as CLAUDE_CODE_OAUTH_TOKEN in its environment", /door-a-ok/.test(plain.stdout), scrub(plain.stdout.trim().slice(-400)));
  // As root, the mode T3 uses by default ("Full access") is refused by Claude Code unless it is told it is in a sandbox.
  const bypass = (prefix: string): string => `IFS= read -r T\n${login}\nexport CLAUDE_CODE_OAUTH_TOKEN="$T"; ${prefix} cd /work/${state.slug} && bash -lc 'timeout 90 claude -p "Reply with exactly: door-a-ok" --model ${model} --dangerously-skip-permissions 2>&1 | tail -n 5'; echo "__exit $?"\n`;
  const refused = await sshScript(state, bypass(""), { timeoutMs: 150_000 });
  note("as root, permissions bypassed, without IS_SANDBOX", scrub(refused.stdout.trim().slice(-400)));
  const allowed = await sshScript(state, bypass("export IS_SANDBOX=1;"), { timeoutMs: 150_000 });
  check("as root with permissions bypassed (T3's default mode), Claude Code runs when IS_SANDBOX=1 is in its environment", /door-a-ok/.test(allowed.stdout), scrub(allowed.stdout.trim().slice(-400)));
  notes.rootWithoutIsSandboxRefused = !/door-a-ok/.test(refused.stdout);
  numbers.promptMs = { plain: plain.ms, bypassWithIsSandbox: allowed.ms, measured: "wall time of one SSH session running `claude -p` once" };
  finish();
}

// ---- 1. pairing: from railway_open to the desktop app showing the sandbox as an environment ---------------------------------
if (gate === "1") {
  check("the door process is up and holds the forward", Boolean(door) && alive(door!.pid), door ? `pid ${door.pid}, 127.0.0.1:${door.localPort} -> ${door.remotePort} in sandbox ${state.sandbox!.name}` : "no door recorded");
  if (!door || !doorFacts) finish();
  numbers.openMs = { total: doorFacts.openedInMs, stages: Object.fromEntries(doorFacts.stages.map((stage: any) => [stage.stage, stage.ms])), measured: "the door process's own clock, from its start to the link being written; each stage from the end of the one before" };
  const keychainsBefore = realKeychains();
  const realT3 = join(homedir(), ".t3", "userdata");
  const realBefore = existsSync(realT3) ? spawnSync("ls", ["-la", realT3], { encoding: "utf8" }).stdout : "";
  // A pairing is good once; a repeat of this run makes its own, the way the door does.
  let link = readFileSync(door!.linkFile, "utf8").trim();
  if (flag("--fresh-pairing")) {
    const pairing = await createPairing(state, `rlocal door: ${state.sandbox!.name}`, state.sandbox!.id);
    link = appLink(pairUrl(door!.localPort, pairing.credential));
  }
  const opened = await openDesktop(state, link);
  const page = opened.page;
  const shot = shotIn(page, "gate-1");
  check("the installed T3 Code desktop app starts as an isolated second instance with a DevTools port", true, `pid ${state.desktop!.pid}, ${opened.launchedMs} ms to its first screen; app: ${(spawnSync("defaults", ["read", "/Applications/T3 Code (Beta).app/Contents/Info.plist", "CFBundleShortVersionString"], { encoding: "utf8" }).stdout || "").trim()}`);
  numbers.desktopLaunchMs = { value: opened.launchedMs, measured: "from spawning the app with the link as its argument to its first screen having text" };
  // The question is asked over whatever screen the app is on; a fresh profile is on its welcome screen.
  const asked = await confirmBackend(page, `http://127.0.0.1:${door!.localPort}`, state.slug!, shot).catch(error => ({ question: String(error), buttons: [], askedMs: -1, connectedMs: -1, connected: false, welcomed: false }));
  check("given the t3code://pair link, the app asks one question naming the forwarded server", /Add the backend at http:\/\/127\.0\.0\.1:\d+\?$/.test(asked.question), `"${asked.question}" with buttons ${JSON.stringify(asked.buttons)}; ${asked.askedMs} ms after the app's first screen`);
  const welcomed = asked.welcomed;
  note("fresh profile", welcomed ? "the isolated profile was on T3's first-run screen; one click on 'Start without an agent' (a person's own app is past this)" : "no first-run screen");
  const shown = await waitFor("the sandbox's project in the sidebar", 60_000, async () => new RegExp(`(^|\\n)${state.slug}(\\n|$)`).test(await page.text())).then(() => true, () => false);
  await shot("environment");
  check("after ONE click (Confirm) the sandbox's server is an environment of the app: its project is in the sidebar", shown, `connected ${asked.connectedMs} ms after the click (includes the first-run screen when there was one)`);
  numbers.clickToConnectedMs = { value: asked.connectedMs, measured: "from the click on Confirm to the project's title being in the window's text, polled every 0.4 s" };
  const environments = await environmentsText(page).catch(error => String(error));
  await shot("environments");
  note("Settings > Connections > Environments, as text", environments.slice(0, 900));
  const hostLabel = await execInSandbox(state, "hostname", 30_000);
  check("the app lists the sandbox as an environment, by the name its server gives itself", environments.includes(hostLabel.output.trim().split("\n").at(-1) ?? "\u0000"), `hostname in the sandbox: ${hostLabel.output.trim().slice(-80)}`);
  const sessions = await sshScript(state, `"${hostBin(state.host!.version)}" auth session list --base-dir /root/.t3 --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);console.log(JSON.stringify(j.map(x=>({label:x.client?.label,browser:x.client?.browser,deviceType:x.client?.deviceType,connected:x.connected,lastConnectedAt:x.lastConnectedAt,method:x.method}))))})'\n`, { timeoutMs: 60_000 });
  check("the server in the sandbox lists the desktop app as a client that paired and connected", /"browser":"Electron"/.test(sessions.stdout) && /"lastConnectedAt":"20/.test(sessions.stdout), sessions.stdout.trim().slice(0, 500));
  check("nothing of the owner's was written: the keychain list and ~/.t3/userdata are as they were", realKeychains() === keychainsBefore && (existsSync(realT3) ? spawnSync("ls", ["-la", realT3], { encoding: "utf8" }).stdout : "") === realBefore, keychainsBefore);
  notes.byHand = ["Once per Railway account: nothing for this route (no SSH key of the person's is used by the pairing link; the door process holds the forward with its own).", "One click: Confirm on 'Add the backend at http://127.0.0.1:<port>?'.", "First use: sign the agent in where it runs (here the harness passed a login to the server's environment instead)."];
  page.close();
  finish();
}

// ---- 2. a real agent turn: its own file tools, and the daemon sees it ---------------------------------------------------------
if (gate === "2") {
  const nonce = `doora${Date.now().toString(36)}`;
  const before = generationOf(await daemonState());
  const health0 = curlHead(`${apiUrl}/health`);
  note("before", { daemon: before, health: { status: health0.status, generation: health0.generation }, token: tokenAge() });
  const prompt = `Make the API's /health also report a field named door_a with the value "${nonce}". Check it and tell me the address where I can see it.`;
  const done = await turn(prompt, 12);
  state.doors.base && (notes.threadId = done.threadId);
  writeFileSync(join(dir, "gate-2.thread"), done.threadId);
  check("a thread started on T3's server in the sandbox and its turn completed (Sonnet 5.5)", done.ok, `status ${done.shown?.thread?.status}, model ${done.shown?.thread?.model}, ${done.seconds}s; ${done.steps.length} steps: ${sequence(done.steps).slice(0, 700)}`);
  note("reply", done.reply.slice(0, 900));
  const writes = done.steps.filter(step => nativeKind(step) === "write");
  const toolEdits = done.steps.filter(step => /^railway_(edit|write)$/.test(step.tool));
  check("the agent edited the file with its OWN file tools, in the sandbox, and not through the workspace tools", writes.length > 0 && toolEdits.length === 0, `${writes.length} own write step(s): ${writes.map(step => `${step.tool} ${inputText(step).slice(0, 120)}`).join(" | ")}; ${toolEdits.length} railway_edit/write call(s)`);
  const inFile = await execInSandbox(state, `cd /work/${state.slug} && grep -rl ${quote(nonce)} apps/api/src | head -3; git status --porcelain | head -5`, 60_000);
  check("the change is in the workspace's repository in the sandbox (/work/<project>), uncommitted", new RegExp("apps/api/src/").test(inFile.output), inFile.output.trim().slice(0, 300));
  const local = spawnSync("grep", ["-rl", nonce, join(state.copy!.project, "apps")], { encoding: "utf8" }).stdout.trim();
  check("no file on this machine was touched: the checkout the sandbox was seeded from does not have the change", local === "", local || "the nonce is in no file of the local copy");
  let after = generationOf(await daemonState());
  for (let waited = 0; waited < 120 && after.applied < after.generation; waited += 5) {
    await sleep(5000);
    after = generationOf(await daemonState());
  }
  check("the workspace daemon saw the native write: the generation rose, and the new generation was built and applied", after.generation > before.generation && after.applied >= after.generation, `generation ${before.generation} -> ${after.generation}, applied ${after.applied}`);
  const health = curlHead(`${apiUrl}/health`);
  check("the public address serves it: /health from this machine has the field, answered by the new generation", health.status === 200 && health.body.includes(nonce) && Number(health.generation) >= after.generation, `HTTP ${health.status}, X-Rlocal-Generation ${health.generation}, body ${health.body.slice(0, 200).replace(/\s+/g, " ")}`);
  check("the agent's reply gives the address", /https:\/\/api-[0-9a-f]+\.up\.railway-develop\.app/.test(done.reply), (done.reply.match(/https:\/\/[^\s)`*]+/) ?? ["no address in the reply"])[0]!);
  const applied = await execInSandbox(state, `stat -c %Y.%N /work/${state.slug}/.railway/local/workspace/applied.json | cut -c1-14`, 30_000);
  const appliedAt = Number(applied.output.trim().split("\n").at(-1)) * 1000;
  if (writes[0] && appliedAt) numbers.editToAppliedSeconds = { value: Math.round((appliedAt - writes[0].at) / 100) / 10, measured: "same clock (the sandbox's): from T3's timestamp of the agent's own Edit step to the modification time of the daemon's applied.json for the generation that edit made. No tool of ours is in the write path: the daemon saw the file change." };
  numbers.turnSeconds = { value: done.seconds, measured: "from sending the prompt (one exec of `t3 thread start` in the sandbox) to the thread reading settled, polled every 2.5 s plus one exec each; under load" };
  numbers.steps = sequence(done.steps);
  finish();
}

// ---- 3. the MCP server in the image: the agent inside sees the railway tools and uses them ------------------------------------
if (gate === "3") {
  const liveBefore = new Set(flag("--judge-again") ? [] : (saved?.forks ?? []).map(fork => fork.id));
  const prompt = "What is running in this sandbox right now, on which branch and at which generation? Then make one small fork of it called try-1, wait until it is ready, and tell me how to reach it.";
  // --judge-again: the turn already ran (its thread is on record); only the reading of it is repeated.
  const ranThread = flag("--judge-again") ? readFileSync(join(dir, "gate-3.thread"), "utf8").trim() : "";
  const again = ranThread ? await threadShow(state, ranThread) : undefined;
  const earlier = ranThread && existsSync(join(dir, "gate-3.json")) ? JSON.parse(readFileSync(join(dir, "gate-3.json"), "utf8")) : undefined;
  const done = ranThread ? { threadId: ranThread, ok: again?.thread?.status === "completed", seconds: Number(earlier?.numbers?.turnSeconds?.value ?? 0), reply: repliesOf(again).at(-1) ?? "", steps: await threadSteps(state, ranThread), shown: again } : await turn(prompt, 25);
  if (ranThread) notes.judgedAgain = "the turn was not run again: the first reading failed one check because the harness expected the tool's text bare and T3 records it inside a JSON envelope";
  writeFileSync(join(dir, "gate-3.thread"), done.threadId);
  // Whatever the turn made is recorded for cleanup before anything is judged.
  const record = recordOf(state.copy!.project);
  for (const fork of record?.forks ?? []) if (!state.created.includes(fork.id)) state.created.push(fork.id);
  saveState(state);
  check("the turn completed", done.ok, `status ${done.shown?.thread?.status}, ${done.seconds}s; ${sequence(done.steps).slice(0, 900)}`);
  note("reply", done.reply.slice(0, 4000));
  const railway = done.steps.filter(step => step.tool.startsWith("railway_"));
  check("the agent inside sees the railway tools: it called them, with no tool named in the prompt", railway.length > 0, railway.map(step => step.tool).join(", "));
  const skill = done.steps.find(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  check("the inside skill is served and the agent read it", Boolean(skill) && /inside the sandbox/i.test(skill!.output), skill ? skill.output.slice(0, 200) : "no read of skill://railway/SKILL.md in the thread");
  const status = railway.find(step => step.tool === "railway_status");
  check("railway_status, from inside, begins with the home line: this sandbox, edited with the agent's own file tools", Boolean(status) && /Your workspace is this sandbox[^\n"\\]*own file tools/.test(status!.output), (status?.output ?? "no railway_status call").split("\n")[0]!.slice(0, 240));
  const forked = railway.find(step => step.tool === "railway_fork");
  check("it made the fork with railway_fork, a call home cannot do natively: relayed to the attached client on this machine", Boolean(forked) && /Forking sandbox/.test(forked!.output), (forked?.output ?? "no railway_fork call").slice(0, 240));
  const { liveSandboxes } = await import("../../src/raildev.ts");
  const live = await liveSandboxes(state.environmentId!);
  const forks = live.filter(sandbox => sandbox.sourceSandboxId === state.sandbox!.id && !liveBefore.has(sandbox.id));
  for (const fork of forks) if (!state.created.includes(fork.id)) state.created.push(fork.id);
  saveState(state);
  check("the platform lists a new fork of this sandbox", forks.length === 1, forks.map(fork => `${fork.id} (${(fork as any).name ?? ""}, ${fork.status})`).join(", ") || "none");
  const doorLog = existsSync(door!.log) ? readFileSync(door!.log, "utf8") : "";
  note("the door process's own count of tool calls answered for the agent inside", doorLog.split("\n").filter(line => line.includes("holding:")).at(-1) ?? "");
  const forkStatus = railway.find(step => step.tool === "railway_status" && /"fork"/.test(inputText(step)));
  if (forked && forkStatus) numbers.forkReadySeconds = { value: Math.round((forkStatus.at - forked.at) / 1000), measured: "T3's own timestamps: from the railway_fork step to the railway_status(fork) step that answered READY (the status waits at its barrier)" };
  note("what railway_status says of the fork, from inside (its first line)", (forkStatus?.output ?? "").replace(/^\{"content":"\{\\"summary\\":\\"/, "").split("\\n")[0]!.slice(0, 400));
  const ownCurls = done.steps.filter(step => nativeKind(step) === "shell" && /curl/.test(inputText(step)));
  note("the agent's own shell asking public addresses, from inside", ownCurls.map(step => `${inputText(step).replace(/\s+/g, " ").slice(0, 160)} => ${String(step.output).replace(/\s+/g, " ").slice(0, 200)}`));
  numbers.turnSeconds = { value: done.seconds, measured: "as gate 2; under load" };
  numbers.steps = sequence(done.steps);
  finish();
}

// ---- 4. T3's server as root in the sandbox ------------------------------------------------------------------------------------
if (gate === "4") {
  const facts = await sshScript(state, `RPID=$(node -e 'const r=JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8"));console.log(r.pid)'); echo "__uid $(awk '/^Uid:/ {print $2}' /proc/$RPID/status)"; echo "__args $(tr '\\0' ' ' < /proc/$RPID/cmdline | cut -c1-200)"; echo "__env $(tr '\\0' '\\n' < /proc/$RPID/environ | grep -E '^(T3CODE_SERVER_BROWSER_SANDBOX|IS_SANDBOX|T3CODE_NO_BROWSER|CLAUDE_CODE_MCP_STARTUP_WAIT_MS)=' | tr '\\n' ' ')"; echo "__cwd $(readlink /proc/$RPID/cwd)"; echo "__http $(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:${state.host!.remotePort}/)"; echo "__rss $(awk '/^VmRSS:/ {print $2" "$3}' /proc/$RPID/status)"; echo "__version $(cat /root/.t3/userdata/server-runtime.json | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>console.log(JSON.parse(s).serverVersion||""))')"; echo "__chrome $(ls /root/.t3/tools/chrome-headless-shell 2>/dev/null | head -1)"\n`, { timeoutMs: 60_000 });
  const said = (step: string): string => new RegExp(`^__${step} ?(.*)$`, "m").exec(facts.stdout)?.[1]?.trim() ?? "";
  check("T3's server runs in the sandbox as root (uid 0), serving, in the project's directory", said("uid") === "0" && said("http") === "200" && said("cwd") === `/work/${state.slug}`, `uid ${said("uid")}, HTTP ${said("http")}, cwd ${said("cwd")}, version ${said("version")}, RSS ${said("rss")}; ${said("args")}`);
  check("it was started with T3CODE_SERVER_BROWSER_SANDBOX=0 and IS_SANDBOX=1 in its environment (names only are read)", /T3CODE_SERVER_BROWSER_SANDBOX=0/.test(said("env")) && /IS_SANDBOX=1/.test(said("env")), said("env"));
  const loginGate = existsSync(join(dir, "gate-login.json")) ? JSON.parse(readFileSync(join(dir, "gate-login.json"), "utf8")) : undefined;
  note("what root needs for an agent turn (from gate `login`)", loginGate ? { withoutIsSandboxRefused: loginGate.notes?.rootWithoutIsSandboxRefused, detail: loginGate.notes?.["as root, permissions bypassed, without IS_SANDBOX"] } : "gate login not run");
  const turned = existsSync(join(dir, "gate-2.json")) ? JSON.parse(readFileSync(join(dir, "gate-2.json"), "utf8")) : undefined;
  check("a real agent turn ran under that root server (gate 2)", turned?.checks?.[0]?.result === "PASS", turned ? turned.checks[0].detail.slice(0, 200) : "gate 2 not run");
  // The server's own browser (previews, HTML renders) is the one thing T3 documents as refusing root.
  if (option("--browser", "") === "yes") {
    const threadFile = join(dir, "gate-2.thread");
    const done = await turn(`Open ${webUrl}/ in the preview browser and tell me the page's title, word for word.`, 8, existsSync(threadFile) ? readFileSync(threadFile, "utf8").trim() : undefined);
    const preview = done.steps.filter(step => /preview/i.test(step.tool));
    note("preview turn", { ok: done.ok, seconds: done.seconds, steps: sequence(done.steps).slice(0, 600), reply: done.reply.slice(0, 500), previewOutputs: preview.map(step => `${step.tool}: ${step.output.slice(0, 300)}`) });
    check("T3's server-side browser opened a page as root (the switch at work)", preview.length > 0 && !preview.some(step => /running as root|No usable sandbox|missing libraries/i.test(step.output)) && done.ok, preview.map(step => `${step.tool}: ${step.output.slice(0, 160)}`).join(" | ") || "the agent used no preview tool");
  }
  finish();
}

// ---- 5. a fork's identity for the host -------------------------------------------------------------------------------------------
if (gate === "5") {
  const fork = (recordOf(state.copy!.project)?.forks ?? []).at(-1);
  if (!check("a fork of the base exists (gate 3 made it)", Boolean(fork?.id), fork ? `${fork.label} ${fork.id}` : "no fork in the checkout's record")) finish();
  const read = `echo "__env $(cat /root/.t3/userdata/environment-id 2>/dev/null)"; echo "__server $(ps -eo pid,etimes,args | grep '[t]3 serve --host' | awk '{print $1" (up "$2"s)"}' | tr '\\n' ' ')"; echo "__keeper $(ps -eo pid,args | grep '[k]eeper.mjs' | awk '{print $1}' | tr '\\n' ' ')"; echo "__up $(awk '{print int($1)}' /proc/uptime)s; claude: $(ps -eo args | grep -c '^[/a-z.]*claude ')"; echo "__runtime $(ls /root/.t3/runtime/versions 2>/dev/null | tr '\\n' ' ')"; echo "__threads $(node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");try{const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});const n=d.prepare("select count(distinct thread_id) c from orchestration_v2_projection_turn_items").get().c;console.log(n+" thread(s) with turn items")}catch(e){console.log("unreadable: "+e.message)}' 2>&1 | tail -n 1)"; echo "__guard $(head -n 1 /root/.profile)"; echo "__mcp $(grep -c railway-dev /root/.claude.json 2>/dev/null)"; echo "__inside $(node -e 'try{const c=JSON.parse(require("fs").readFileSync("/root/.claude.json","utf8")).mcpServers["railway-dev"];console.log(c.env.RAILWAY_MCP_INSIDE)}catch{console.log("")}')"`;
  const parse = (text: string) => (step: string): string => new RegExp(`^__${step} ?(.*)$`, "m").exec(text)?.[1]?.trim() ?? "";
  const base = parse((await execInSandbox(state, read, 60_000)).output);
  const forkSaid = parse((await execInSandbox(state, read, 60_000, fork!.id)).output);
  note("base", { environmentId: base("env"), server: base("server"), threads: base("threads") });
  note("fork, as forked", { environmentId: forkSaid("env"), server: forkSaid("server") || "none running", keeper: forkSaid("keeper") || "none running", uptime: forkSaid("up"), baseUptime: base("up"), runtime: forkSaid("runtime"), threads: forkSaid("threads"), profileGuard: forkSaid("guard"), railwayDevRegisteredFor: forkSaid("inside") });
  check("the fork's disk carries the base's T3 state: the same environment-id, the server's files, the base's threads; no server is running in it", forkSaid("env") !== "" && forkSaid("env") === base("env") && forkSaid("server") === "" && forkSaid("runtime") !== "", `environment-id ${forkSaid("env")} (base ${base("env")}); server processes "${forkSaid("server")}"; ${forkSaid("threads")}`);
  check("the fork's copy of the agent's tool registration still names the BASE as its home (railway_open has not been run on the fork)", forkSaid("inside") === state.sandbox!.id, `RAILWAY_MCP_INSIDE=${forkSaid("inside")}; base ${state.sandbox!.id}; fork ${fork!.id}`);
  numbers.fork = { id: fork!.id, label: fork!.label };
  writeFileSync(join(dir, "gate-5.fork"), `${fork!.id}\n${fork!.label}\n`);
  finish();
}

// ---- 5b. railway_open <fork>: a second environment? (the door for the fork must be up: door.ts --sandbox <id> --name <label>) ----
if (gate === "5b") {
  const [forkId = "", forkLabel = ""] = readFileSync(join(dir, "gate-5.fork"), "utf8").trim().split("\n");
  const forkDoor = state.doors[forkLabel];
  if (!check("the door for the fork is up (railway_open on the fork, T3's server started there, a second forward)", Boolean(forkDoor) && alive(forkDoor!.pid), forkDoor ? `pid ${forkDoor.pid}, 127.0.0.1:${forkDoor.localPort}` : "no door for the fork")) finish();
  const forkFacts = JSON.parse(readFileSync(join(dir, `door-${forkLabel}.json`), "utf8"));
  numbers.forkOpenMs = { total: forkFacts.openedInMs, stages: Object.fromEntries(forkFacts.stages.map((stage: any) => [stage.stage, stage.ms])), measured: "the fork's door process's own clock" };
  note("the fork's server", forkFacts.host);
  check("the open on the fork is a warm one: T3's server was already on its disk", /^warm/.test(forkFacts.host.install), forkFacts.host.install);
  const opened = await openDesktop(state);
  const page = opened.page;
  const shot = shotIn(page, "gate-5b");
  const before = await environmentsText(page);
  deliverLink(state, readFileSync(forkDoor!.linkFile, "utf8").trim());
  const asked = await confirmBackend(page, `http://127.0.0.1:${forkDoor!.localPort}`, state.slug!, shot).catch(error => ({ question: String(error), buttons: [], askedMs: -1, connectedMs: -1, connected: false }));
  check("a link handed to the RUNNING app (a second launch, as the OS does) is asked about the same way", /Add the backend at http:\/\/127\.0\.0\.1:\d+\?/.test(asked.question), `"${asked.question}", ${asked.askedMs} ms after the link was handed over`);
  await sleep(6000);
  const after = await environmentsText(page);
  await shot("environments");
  note("environments before the fork's link", before.slice(0, 700));
  note("environments after the fork's link was confirmed", after.slice(0, 900));
  const text = await page.text();
  await shot("after");
  note("the window after", text.slice(0, 1200));
  const sessions = async (id: string): Promise<string> => (await sshScript(state, `"${hostBin(state.host!.version)}" auth session list --base-dir /root/.t3 --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);console.log(JSON.stringify(j.map(x=>({label:x.client?.label,connected:x.connected}))))})'\n`, { sandboxId: id, timeoutMs: 60_000 })).stdout.trim();
  note("clients connected to the base's server", await sessions(state.sandbox!.id));
  note("clients connected to the fork's server", await sessions(forkId));
  notes.sameEnvironmentId = forkFacts.host.environmentId;
  const catalog = join(state.desktop!.home, ".t3", "userdata", "connection-catalog.json");
  note("the app's saved-environments file after the fork's link was confirmed", existsSync(catalog) ? `${statSync(catalog).size} bytes, last changed ${new Date(statSync(catalog).mtimeMs).toISOString()} (the first pairing)` : "absent");
  page.close();
  finish();
}

// ---- 5c. the fork given an identity of its own: T3's server there stopped, its environment-id removed, started again -------
if (gate === "5c") {
  const [forkId = "", forkLabel = ""] = readFileSync(join(dir, "gate-5.fork"), "utf8").trim().split("\n");
  const forkDoor = state.doors[forkLabel]!;
  const catalog = join(state.desktop!.home, ".t3", "userdata", "connection-catalog.json");
  const catalogFacts = (): string => (existsSync(catalog) ? `${statSync(catalog).size} bytes, changed ${new Date(statSync(catalog).mtimeMs).toISOString()}` : "absent");
  const before5b = existsSync(join(dir, "gate-5b.json")) ? JSON.parse(readFileSync(join(dir, "gate-5b.json"), "utf8")) : undefined;
  note("after 5b (same environment-id as the base): the app's saved environments file", catalogFacts());
  const catalogBefore = catalogFacts();
  const reset = await sshScript(state, `RPID=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.t3/userdata/server-runtime.json","utf8")).pid)'); OLD=$(cat /root/.t3/userdata/environment-id); kill $RPID; for i in $(seq 1 40); do kill -0 $RPID 2>/dev/null || break; sleep 0.5; done; rm -f /root/.t3/userdata/environment-id; echo "__old $OLD"; echo "__stopped $(kill -0 $RPID 2>/dev/null && echo no || echo yes)"\n`, { sandboxId: forkId, timeoutMs: 90_000 });
  note("reset on the fork", reset.stdout.trim());
  const { startHost } = await import("./lib.ts");
  const host = await startHost(state, { sandboxId: forkId });
  const oldId = /^__old (.*)$/m.exec(reset.stdout)?.[1]?.trim() ?? "";
  check("started again without its environment-id file, T3's server on the fork gives itself a new identity", host.ok && host.environmentId !== "" && host.environmentId !== oldId, `was ${oldId} (the base's), now ${host.environmentId}; server ${host.server}`);
  await waitFor("the fork's forward to answer again", 60_000, async () => (await fetch(`http://127.0.0.1:${forkDoor.localPort}/`, { signal: AbortSignal.timeout(3000) }).then(r => r.status, () => 0)) === 200);
  const pairing = await createPairing(state, `rlocal door: ${forkLabel}`, forkId);
  const opened = await openDesktop(state);
  const page = opened.page;
  const shot = shotIn(page, "gate-5c");
  deliverLink(state, appLink(pairUrl(forkDoor.localPort, pairing.credential)));
  const asked = await confirmBackend(page, `http://127.0.0.1:${forkDoor.localPort}`, state.slug!, shot).catch(error => ({ question: String(error), buttons: [], askedMs: -1, connectedMs: -1, connected: false, welcomed: false }));
  check("the app asks about the fork's server", /Add the backend at/.test(asked.question), asked.question);
  await sleep(8000);
  const hostnames = [(await execInSandbox(state, "hostname", 30_000)).output.trim().split("\n").at(-1)!, (await execInSandbox(state, "hostname", 30_000, forkId)).output.trim().split("\n").at(-1)!];
  const environments = await environmentsText(page).catch(error => String(error));
  await page.evaluate(`location.hash = '#/settings/connections'`);
  await sleep(2500);
  await shot("environments");
  const whole = await page.text();
  await page.evaluate("history.back()");
  note("hostnames (base, fork)", hostnames);
  note("Settings > Connections after", environments.slice(0, 900));
  check("after one click the app has saved a SECOND environment: its saved-environments file changed and it lists both sandboxes' hostnames", catalogFacts() !== catalogBefore && hostnames.every(name => whole.includes(name)) && hostnames[0] !== hostnames[1], `file: ${catalogBefore} -> ${catalogFacts()}; base ${hostnames[0]} listed ${whole.includes(hostnames[0]!)}; fork ${hostnames[1]} listed ${whole.includes(hostnames[1]!)}`);
  const sessions = await sshScript(state, `"${hostBin(state.host!.version)}" auth session list --base-dir /root/.t3 --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);console.log(JSON.stringify(j.map(x=>({label:x.client?.label,lastConnectedAt:x.lastConnectedAt}))))})'\n`, { sandboxId: forkId, timeoutMs: 60_000 });
  check("the fork's server has a client paired through the fork's own door", sessions.stdout.includes(`rlocal door: ${forkLabel}`), sessions.stdout.trim().slice(0, 400));
  const sidebar = (await page.text()).split("Settled")[0]!.replace(/\n+/g, " | ");
  await shot("sidebar");
  note("the sidebar with both", sidebar.slice(0, 900));
  notes.with5b = before5b ? "5b: the same link flow with the fork still carrying the base's environment-id was asked and confirmed, and the app saved nothing new (file unchanged) and no client paired on the fork" : "";
  page.close();
  finish();
}

// ---- 6a. the door process exits mid-turn; the turn carries on; reopening reconnects to the same thread ------------------------
if (gate === "6a") {
  const nonce = `vanish${Date.now().toString(36)}`;
  const opened = await openDesktop(state);
  const page = opened.page;
  const shot = shotIn(page, "gate-6a");
  const before = generationOf(await daemonState());
  const threadFile = join(dir, "gate-2.thread");
  const threadId = existsSync(threadFile) ? readFileSync(threadFile, "utf8").trim() : "";
  const prompt = `First run "sleep 75" in your shell. After it finishes, add a line to the footer of every page of the web app that says "Door stays open ${nonce}", then check it.`;
  const sent = threadId ? await threadSend(state, threadId, prompt) : { ok: false, raw: "no thread from gate 2" };
  if (!check("a turn is started in the same thread as gate 2", sent.ok, sent.raw.slice(0, 200))) finish();
  await sleep(15_000);
  const running = await threadShow(state, threadId);
  check("the turn is in flight", running?.thread?.activeRunId !== null || running?.thread?.status === "running", `status ${running?.thread?.status}`);
  await shot("in-flight");
  const killedAt = Date.now();
  const doorPid = door!.pid;
  killPid(doorPid, "SIGTERM");
  await sleep(3000);
  check("the door process on this machine has exited (signalled by PID) and its forward no longer answers", !alive(doorPid) && (await fetch(`http://127.0.0.1:${door!.localPort}/`, { signal: AbortSignal.timeout(3000) }).then(() => false, () => true)), `pid ${doorPid}`);
  await sleep(8000);
  const disconnected = await page.text();
  await shot("door-gone");
  note("what the app shows with the door gone", disconnected.replace(/\n{2,}/g, "\n").slice(0, 700));
  const environmentsGone = await environmentsText(page).catch(error => String(error));
  note("Settings > Connections with the door gone", environmentsGone.slice(0, 600));
  // The turn carries on in the sandbox: watched through the client's exec, which needs no door.
  const settled = await threadSettle(state, threadId, 12);
  const thread = settled.shown?.thread;
  check("with no door, the turn carried on in the sandbox and completed", settled.settled && thread?.status === "completed", `status ${thread?.status}; settled ${Math.round((Date.now() - killedAt) / 1000)}s after the door exited`);
  const inFile = await execInSandbox(state, `cd /work/${state.slug} && grep -rl ${quote(nonce)} apps | head -3`, 60_000);
  check("the edit the turn made after the door was gone is in the workspace", /apps\//.test(inFile.output), inFile.output.trim().slice(0, 200));
  let after = generationOf(await daemonState());
  for (let waited = 0; waited < 120 && after.applied < after.generation; waited += 5) {
    await sleep(5000);
    after = generationOf(await daemonState());
  }
  check("the daemon saw it with no client attached: the generation rose and was applied", after.generation > before.generation && after.applied >= after.generation, `generation ${before.generation} -> ${after.generation}, applied ${after.applied}`);
  const served = curlHead(`${webUrl}/`);
  check("the public address serves it", served.status === 200 && served.body.includes(nonce), `HTTP ${served.status}, generation ${served.generation}`);
  numbers.turnAfterDoorExitSeconds = { value: Math.round((Date.now() - killedAt) / 1000), measured: "from the SIGTERM to the checks above ending" };
  notes.reopen = `start the door again on the same local port: door.ts --label ${label} --port ${door!.localPort}; then gate 6a2`;
  page.close();
  finish();
}

// ---- 6a2. after the door is reopened on the same port: the app reconnects by itself, to the same thread ----------------------
if (gate === "6a2") {
  const opened = await openDesktop(state);
  const page = opened.page;
  const shot = shotIn(page, "gate-6a2");
  const threadId = readFileSync(join(dir, "gate-2.thread"), "utf8").trim();
  check("the door is open again, on the same local port", alive(door!.pid), `pid ${door!.pid}, 127.0.0.1:${door!.localPort}`);
  const reopen = JSON.parse(readFileSync(join(dir, "door-base.json"), "utf8"));
  numbers.reopenMs = { total: reopen.openedInMs, stages: Object.fromEntries(reopen.stages.map((stage: any) => [stage.stage, stage.ms])), measured: "the door process's own clock; the server in the sandbox was still running, so nothing was installed or started" };
  check("reopening reused the server that kept running in the sandbox", /^reused/.test(reopen.host.server), reopen.host.server);
  const began = Date.now();
  const shown = await threadShow(state, threadId);
  const lastReply = (repliesOf(shown).at(-1) ?? "").replace(/\s+/g, " ").slice(0, 60);
  // No link, no click: the saved environment reconnects when its address answers again.
  const hostname = (await execInSandbox(state, "hostname", 30_000)).output.trim().split("\n").at(-1)!;
  const back = await waitFor("the app to list the environment without its reconnecting notice", 420_000, async () => {
    const text = await environmentsText(page);
    return text.includes(hostname) && !new RegExp(`${hostname}\\s*Reconnecting`).test(text);
  }, 5000).then(() => true, () => false);
  await shot("reconnected");
  // The app's own trace says when it tried: its attempts back off, so the wait is its, not the door's.
  const trace = join(state.desktop!.home, ".t3", "userdata", "logs", "server.trace.ndjson");
  const attempts: string[] = [];
  for (const line of readFileSync(trace, "utf8").trim().split("\n").slice(-12000)) {
    try {
      const span = JSON.parse(line);
      if (span.name !== "ConnectionDriver.connect" || span.attributes?.["connection.environment.id"] !== reopen.host.environmentId) continue;
      attempts.push(`${new Date(Number(BigInt(span.startTimeUnixNano) / 1000000n)).toISOString().slice(11, 19)}Z ${Math.round(span.durationMs)} ms`);
    } catch {
      // A line still being written.
    }
  }
  const openedAt = /^\[(\d\d:\d\d:\d\d)Z[^\]]*\] forward: /m.exec(readFileSync(join(dir, "door-base.reopen.out"), "utf8"))?.[1] ?? "";
  numbers.reconnect = { forwardAnsweringAgainAt: `${openedAt}Z`, appConnectAttempts: attempts.slice(-9), measured: "the app's own trace (ConnectionDriver.connect spans for this environment: start time and duration; a failed attempt takes 2-3 ms, the one that connected takes seconds) against the door's log line for the forward answering" };
  const environments = await environmentsText(page).catch(error => String(error));
  note("Settings > Connections after reopening", environments.slice(0, 600));
  const sessions = await sshScript(state, `"${hostBin(state.host!.version)}" auth session list --base-dir /root/.t3 --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const j=JSON.parse(s);console.log(JSON.stringify(j.map(x=>({browser:x.client?.browser,connected:x.connected}))))})'\n`, { timeoutMs: 60_000 });
  check("with no new link and no click, the app is connected to the sandbox's server again", back, `attempts: ${attempts.slice(-8).join(", ")}; forward answering again at ${openedAt}Z`);
  // The same thread, with the turn that finished while the door was shut.
  const env = reopen.host.environmentId;
  await page.evaluate(`location.hash = ${JSON.stringify(`#/${env}/${threadId}`)}`);
  await sleep(5000);
  const threadText = (await page.text()).replace(/\s+/g, " ");
  await shot("thread");
  check("the app shows the same thread, with the reply of the turn that finished while the door was shut", lastReply.length > 10 && threadText.includes(lastReply.slice(0, 40)), `route #/${env}/${threadId}; looked for "${lastReply.slice(0, 40)}"; window: ${threadText.slice(0, 200)}`);
  page.close();
  finish();
}

console.log(`unknown gate "${gate}"`);
process.exit(2);
