// The probe server driven directly, with no model: one sandbox on the real app's fixture, the
// workspace seeded, each of the six tools called, an edit proven live through the barrier. This
// is the prototype's own check and its transport measurement; the real threads are test/probe/s1.ts.
//
//   test/probe/locked.sh slot "probe smoke" node --experimental-strip-types --use-system-ca test/probe/smoke.ts
//
// Destroys, by id, only the sandbox it created.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { destroySandbox, liveSandboxes, mintToken } from "../../src/raildev.ts";
import { useTarget } from "../../src/sandbox.ts";
import { REPO, fixture, httpsGet, prepareCopy, recordOf, sleep } from "../loops/lib.ts";
import { rmSync, writeFileSync } from "node:fs";

const facts = fixture();
const keep = process.argv.includes("--keep");
process.env.RLOCAL_RAILDEV_TOKEN = await mintToken();
await useTarget("raildev");
const liveBefore = new Set((await liveSandboxes(facts.environmentId)).map(sandbox => sandbox.id));
const copy = prepareCopy("probe-smoke");
const trace = join(copy.temp, "probe-trace.jsonl");
const { RLOCAL_RAILDEV_TOKEN: _token, ...env } = process.env;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--use-system-ca", join(REPO, "test", "probe", "server.ts")],
  cwd: copy.project,
  env: { ...(env as Record<string, string>), PROBE_SEED: copy.project, PROBE_LOCAL: copy.project, PROBE_TRACE: trace, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90" },
  stderr: "inherit",
});
const client = new Client({ name: "probe-smoke", version: "1" });
await client.connect(transport);

let failed = 0;
const call = async (name: string, args: Record<string, unknown> = {}, show = 900): Promise<string> => {
  const began = Date.now();
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 1_800_000 })) as any;
  const text = String(result.content?.[0]?.text ?? "");
  console.log(`\n=== ${name} ${JSON.stringify(args).slice(0, 160)}  (${Date.now() - began} ms${result.isError ? ", ERROR" : ""})\n${text.slice(0, show)}`);
  return text;
};
const expect = (what: string, ok: boolean, detail = ""): void => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}  ${detail}`);
};

try {
  await call("railway_up", { target: "sandbox", only: ["api", "web"], volumes: { db: "fork", cache: "fork" }, size: process.argv.includes("--large") ? "large" : "small" });
  const status = await call("railway_status", {}, 3000);
  expect("status reached READY and names the workspace", /: READY\./.test(status) && /^Your workspace is sandbox [0-9a-f-]{36}/.test(status), status.split("\n").slice(0, 2).join(" | "));
  const saved = recordOf(copy.project);
  const web = (saved?.domains?.web ?? "").split("@")[0];
  await call("railway_list", { path: ".", depth: 2 }, 1500);
  await call("railway_run", { command: "git status --porcelain --untracked-files=all | head; git log --oneline | head -3; git branch -a" });
  const found = await call("railway_search", { pattern: "class=\"foot\"", globs: ["apps/web/**"] }, 1500);
  expect("search finds the footer with context", /apps\/web\/views\.js:\d+:/.test(found));
  const read = await call("railway_read", { files: [{ path: "apps/web/views.js", start: 240, end: 252 }, { path: "apps/api/package.json" }] }, 2500);
  expect("read returns two files with hashes", (read.match(/\(hash [0-9a-f]{12}/g) ?? []).length === 2);
  const beforePage = httpsGet(`https://${web}/`);
  const marker = `probe-smoke-${Date.now()}`;
  const editAt = Date.now();
  const edited = await call("railway_edit", { edits: [{ path: "apps/web/views.js", old: '<footer class="foot">', new: `<footer class="foot" data-probe="${marker}">` }] });
  expect("edit produced a generation", /generation \d+/.test(edited) && !/REFUSED/.test(edited), edited.split("\n")[0]);
  const ran = await call("railway_run", { service: "web", command: `(command -v curl >/dev/null && curl -s localhost:$PORT/ || node -e "fetch('http://localhost:'+process.env.PORT+'/').then(r=>r.text()).then(t=>console.log(t))") | grep -o 'data-probe="[^"]*"'` });
  expect("run in the web container waited for the build and sees the edit", ran.includes(marker), `${Date.now() - editAt} ms from the edit to the verified answer`);
  const page = httpsGet(`https://${web}/`);
  expect("the preview over HTTPS from this Mac shows the edit", beforePage.status === 200 && page.status === 200 && page.body.includes(marker) && !beforePage.body.includes(marker), `HTTP ${page.status}`);
  const sql = await call("railway_run", { service: "db", command: "psql -U postgres -d railway -Atc 'select count(*) from users'" });
  expect("run in the db container reads the fork", /\n\d{3,}\s*$/.test(sql.trim()));
  // A local file changes: the note appears on status, run and check; nothing is refused.
  writeFileSync(join(copy.project, "apps", "web", "local-only.txt"), "x\n");
  const noted = await call("railway_run", { command: "ls apps/web | head -3" });
  expect("run carries the local-change note", /not in the workspace/.test(noted));
  const refused = await call("railway_edit", { edits: [{ path: "apps/web/views.js", old: "no such text anywhere", new: "x" }] });
  expect("a replacement that does not match is refused", /^REFUSED/m.test(refused));
  const up = await call("railway_up", { target: "sandbox" });
  expect("railway_up after the workspace exists does not sync", /Already up/.test(up));
  const check = await call("railway_check", {}, 1200);
  expect("check names the generation and passes", /generation \d+: built and running/.test(check) && /Wiring: all \d+ checks passed/.test(check));
  // Transport: twenty reads one after another, and twenty at once.
  const times: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    const began = performance.now();
    await client.callTool({ name: "railway_read", arguments: { files: [{ path: "apps/api/package.json" }] } });
    times.push(performance.now() - began);
  }
  times.sort((a, b) => a - b);
  const began = performance.now();
  await Promise.all(Array.from({ length: 20 }, () => client.callTool({ name: "railway_read", arguments: { files: [{ path: "apps/api/package.json" }] } })));
  console.log(`\nTRANSPORT  one railway_read: median ${times[10]!.toFixed(0)} ms, min ${times[0]!.toFixed(0)}, max ${times[19]!.toFixed(0)} (n=20); twenty at once: ${(performance.now() - began).toFixed(0)} ms in all`);
} catch (error) {
  failed += 1;
  console.log(`CRASH ${error instanceof Error ? error.stack : error}`);
} finally {
  await client.close().catch(() => {});
  const saved = recordOf(copy.project);
  console.log(`\ntrace: ${trace}`);
  if (keep) console.log(`kept sandbox ${saved?.id}; copy ${copy.project}`);
  else {
    if (saved?.id && !liveBefore.has(saved.id)) {
      for (let round = 0; round < 10; round += 1) {
        await destroySandbox(saved.id, facts.environmentId).catch(() => {});
        await sleep(6000);
        const live = await liveSandboxes(facts.environmentId).catch(() => undefined);
        if (live && !live.some(sandbox => sandbox.id === saved.id)) {
          console.log(`destroyed sandbox ${saved.id}`);
          break;
        }
      }
    }
    try {
      const { readFileSync } = await import("node:fs");
      console.log(readFileSync(trace, "utf8").split("\n").filter(line => line.includes('"attached"') || line.includes('"attachFailed"') || line.includes('"helper"')).slice(0, 30).join("\n"));
    } catch {}
    rmSync(copy.temp, { recursive: true, force: true });
  }
}
console.log(failed ? `\nFAIL (${failed})` : "\nPASS");
process.exit(failed ? 1 : 0);
