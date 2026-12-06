// Ledger A16: door A (remote environment) at its smallest. One real T3 Code thread whose agent runs IN the sandbox,
// attached from the desktop app on this Mac as a remote environment, asked to read, search, edit and run a command
// in the workspace it lives in. The run writes test/reports/attach-door-a.json, kept as test/reports/door-a-attach.json; its number is the median time of the
// agent's own tool calls there, read from the host's own rows (each item's first and last write).
//
//   up.ts --label attach ...; door.ts --label attach ...; lock; gate 1; then
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/attach.ts --label attach
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { execInSandbox, inputText, quote } from "./lib.ts";
import { ownKind, openStoryA, sequenceOf } from "./story.ts";

const MARK = "health: liveness and what the api depends on";
const PROMPT = `Four small things in this repository, in this order. 1) Read apps/api/src/index.ts and tell me the line number where GET /health is answered. 2) Search the whole repository for handle_renames and tell me how many files mention it. 3) Put a one-line comment directly above the /health handler in apps/api/src/index.ts that says exactly "// ${MARK}". 4) Run git diff --stat and show me its output. Do not commit, and do not restart anything.`;
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
const story = await openStoryA("attach");
if (story) {
  const { run, state } = story;
  try {
    const done = await story.turn("turn 1 read, search, edit, command", PROMPT, 15);
    const own = done.steps.filter(step => ownKind(step));
    run.note("what it called", sequenceOf(done.steps));
    const where = await story.box.sh(`cat /root/.t3/userdata/environment-id; echo; hostname; grep -c ${quote(MARK)} /work/${state.slug}/apps/api/src/index.ts`);
    const onLaptop = spawnSync("grep", ["-c", MARK, join(state.copy!.project, "apps", "api", "src", "index.ts")], { encoding: "utf8" }).stdout.trim();
    run.check("the agent runs in the sandbox, attached from the desktop app as a remote environment: the thread's rows are in the host's own database there, and its edit is in the sandbox's repository and not in the checkout on this Mac", own.length > 0 && where.output.trim().split("\n").at(-1) === "1" && onLaptop === "0", `${own.length} own tool call(s) recorded in the sandbox; the comment in the sandbox's file: ${where.output.trim().split("\n").at(-1)}; in the laptop's: ${onLaptop}`);
    const reads = own.filter(step => /^Read$/i.test(step.tool) || (ownKind(step) === "shell" && /\b(cat|sed -n|head|tail|nl)\b/.test(inputText(step))));
    run.check("read: it read the file in the workspace with its own tools, and says the line", reads.length > 0 && /\b\d{2,4}\b/.test(done.reply), `${reads.length} read(s): ${reads.slice(0, 3).map(step => `${step.tool} ${inputText(step).slice(0, 70)}`).join(" | ")}`);
    const searches = own.filter(step => /^(Grep|Glob)$/i.test(step.tool) || (ownKind(step) === "shell" && /\b(grep|rg|git grep)\b/.test(inputText(step))));
    run.check("search: it searched the workspace with its own tools, and says how many files", searches.length > 0 && /\b\d+\b[^.\n]{0,40}files?|files?[^.\n]{0,40}\b\d+\b/i.test(done.reply), `${searches.length} search(es): ${searches.slice(0, 3).map(step => `${step.tool} ${inputText(step).slice(0, 70)}`).join(" | ")}`);
    const changed = await story.repoChanged();
    run.check("edit: it edited the file in the workspace with its own tools: the comment is there, uncommitted, in that one file", where.output.trim().split("\n").at(-1) === "1" && changed.join(",") === "apps/api/src/index.ts", `changed in the sandbox's repository: ${changed.join(", ") || "nothing"}; ${own.filter(step => ownKind(step) === "write").length} own write(s)`);
    const commands = own.filter(step => ownKind(step) === "shell" && /git diff/.test(inputText(step)));
    run.check("command: it ran the command in the workspace and shows its output", commands.length > 0 && /index\.ts\s*\|\s*1|1 file changed|1 insertion/.test(done.reply + commands.map(step => step.output).join("\n")), `${commands.length} command(s): ${commands.slice(0, 2).map(step => `${inputText(step).slice(0, 60)} => ${run.oneLine(step.output, 90)}`).join(" | ")}`);
    // Interactive speed (the ledger's reading: a median of at most 1000 ms per tool call). T3's own rows have no start
    // time, so each call's time is taken from the provider's session log in the sandbox: the tool_use line's
    // timestamp to its tool_result's.
    const script = `const fs=require("fs"),path=require("path");const root="/root/.claude/projects";const files=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(p.endsWith(".jsonl"))files.push(p)}};try{walk(root)}catch{};files.sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs);const use={},out=[];for(const line of fs.readFileSync(files[0],"utf8").split("\\n")){let r;try{r=JSON.parse(line)}catch{continue}const t=Date.parse(r.timestamp);for(const c of (Array.isArray(r.message?.content)?r.message.content:[])){if(c.type==="tool_use")use[c.id]={name:c.name,t};if(c.type==="tool_result"&&use[c.tool_use_id]&&Number.isFinite(t)&&!use[c.tool_use_id].done&&(use[c.tool_use_id].done=true))out.push({name:use[c.tool_use_id].name,ms:t-use[c.tool_use_id].t})}}console.log("__calls "+Buffer.from(JSON.stringify(out)).toString("base64"))`;
    const read = await execInSandbox(state, `node -e ${quote(script)} 2>&1 | tail -n 1`, 60_000);
    const calls = JSON.parse(Buffer.from(/^__calls (\S+)$/m.exec(read.output)?.[1] ?? "W10=", "base64").toString("utf8")) as Array<{ name: string; ms: number }>;
    const mine = calls.filter(call => !/^mcp__|^ToolSearch$/.test(call.name)).map(call => call.ms).sort((a, b) => a - b);
    const median = mine.length ? mine[Math.floor((mine.length - 1) / 2)]! : null;
    run.numbers = { ...run.numbers, toolCallMedianMs: median, toolCalls: mine.length, toolCallMaxMs: mine.at(-1) ?? null, toolCallsByName: Object.fromEntries([...new Set(calls.map(call => call.name))].map(name => [name, calls.filter(call => call.name === name).map(call => call.ms)])), measuredHow: "the provider's own session log in the sandbox: from the line that holds a tool call to the line that holds its result, by their timestamps (ms); the agent's own file tools and shell, not the railway tools; one thread, one run" };
    run.check("interactive speed: the median of the agent's own tool calls in the sandbox is at most 1000 ms", median !== null && median <= 1000, `${mine.length} call(s); median ${median} ms; max ${mine.at(-1) ?? "?"} ms`);
    outcome.toolCallMedianMs = median;
    await story.standardChecks({});
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    run.check("run reached the end", false, run.oneLine(crashed, 400));
  }
  await story.finish("A16 Door A attach: the host's agent runs in the sandbox, on the same workspace", outcome, crashed);
}
