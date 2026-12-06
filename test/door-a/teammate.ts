// The teammate of story S6, for door A: ANOTHER person's sandbox, brought up exactly as door B's story brings it up
// (test/probe/s6.ts teammate(): the CLI on the workspace path, from THEIR checkout, their branch, api and web, db on
// a fork of production's volume, small), never through the reviewer's thread. Its id is added to the run's list of
// sandboxes to destroy, and what the story needs to know of it is written to runs/<label>/teammate.json.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/teammate.ts --label s6
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { fixture, git, prepareCopy, recordOf } from "../loops/lib.ts";
import { REPO, aimAtRaildev, evidenceDir, loadState, option, redact, saveState } from "./lib.ts";
import { STAGES } from "./stages.ts";

const state = loadState(option("--label", "s6"));
const facts = fixture();
await aimAtRaildev();
const author = prepareCopy(`door-a-${state.label}-author`);
const staged = STAGES.s6!(author);
const args = ["sandbox", "up", "--target", "raildev", "--railway-project", facts.projectId, "--railway-environment", facts.environmentId, "--size", option("--size", "small"), "--idle-minutes", "90", "--volume", "db=fork", "--only", "api,web", "--no-watch"];
const began = Date.now();
const progress = join(evidenceDir(state), "teammate-up.log");
writeFileSync(progress, `# ${new Date().toISOString()} load ${loadavg().map(value => value.toFixed(1)).join(" ")}; rlocal ${args.join(" ")} (RLOCAL_AUTO_TEMPLATE=${process.env.RLOCAL_AUTO_TEMPLATE ?? "unset"})\n`);
/** The run's state is re-read before each write: the home's bring-up (up.ts) may be writing it at the same time. */
const note = (id: string): void => {
  const now = loadState(state.label);
  if (!now.created.includes(id)) {
    now.created.push(id);
    saveState(now);
  }
};
const track = setInterval(() => {
  const record = recordOf(author.project);
  if (record?.id) note(record.id);
}, 3000);
const up = await new Promise<{ status: number; output: string }>(resolve => {
  const child = spawn(join(REPO, "bin", "rlocal"), args, { cwd: author.project, stdio: ["ignore", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "", RLOCAL_WORKSPACE: "1" }).filter(([name]) => name !== "FORCE_COLOR")) as NodeJS.ProcessEnv });
  let output = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), 35 * 60_000);
  const take = (chunk: Buffer) => {
    output += chunk;
    writeFileSync(progress, redact(String(chunk)), { flag: "a" });
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  child.on("close", code => {
    clearTimeout(timer);
    resolve({ status: code ?? 1, output });
  });
});
clearInterval(track);
const box = recordOf(author.project);
if (box?.id) note(box.id);
const plain = up.output.replace(/\u001b\[[0-9;]*m/g, "");
const ok = up.status === 0 && Boolean(box?.id && box.name) && /Ready in/.test(plain);
const told = { ok, seconds: Math.round((Date.now() - began) / 1000), staged, branch: git(author.project, "rev-parse", "--abbrev-ref", "HEAD").trim(), project: author.project, temp: author.temp, sandbox: box?.id ?? null, name: box?.name ?? null, fromTemplate: /started from the automatic template (\S+)/.exec(plain)?.[1] ?? null, readyIn: /Ready in ([^\n]*)/.exec(plain)?.[1]?.trim() ?? null, loadAtEnd: loadavg().map(value => Number(value.toFixed(1))) };
writeFileSync(join(evidenceDir(state), "teammate.json"), `${JSON.stringify(told, null, 2)}\n`);
console.log(JSON.stringify({ ...told, project: "(the teammate's checkout)", temp: undefined }));
process.exit(ok ? 0 : 1);
