// Live, functional (a raildev slot; small sandboxes; everything created is destroyed): decision verified-is-the-last-check,
// run jointly with the daemon's owner. One small base (api on a forked db) and two forks. At each step the tools' words
// (railway_check, railway_status, railway_ship's refusal) are set beside what the sandbox's daemon itself says: the
// check standing in /state and /git (exactly one of verified, lastCheckFailed, verifiedInSource) and the fields of its
// record file.
//
//   1. the check passes on the base                       -> verified
//   2. the db's container is stopped, check fresh=true    -> lastCheckFailed; status and ship say the last check failed
//   6. a fork made while the base's last check is failed  -> none of the three in the fork
//   3. the container is started again, check fresh=true   -> verified again, newer, same generation
//   5. a plain check with nothing done in between         -> answered from the record, verified at step 3's time
//   4. a fork made now                                    -> verifiedInSource names the base; its own check gives it verified
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/mcp/lastcheck-live.ts [--evidence <dir>]
//
// A live harness is never a unit test: under the test runner it leaves at once.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, newRun, prepareCopy, recordOf, sleep } from "../loops/lib.ts";
import { redactHome } from "./redact.ts";

const REPO = join(import.meta.dirname, "..", "..");
// Every line of the report goes through the run's redaction: an absolute path under the home directory is written with ~.
const run = redactHome(newRun("mcp-last-check"));
const flag = (name: string): string | undefined => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const EVIDENCE = flag("--evidence") ?? mkdtempSync(join(tmpdir(), "mcp-last-check-"));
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
        writeFileSync(join(candidate, "owner"), `mcp agent (test/mcp/lastcheck-live.ts): the last check is the answer, joint with the daemon (functional; one small sandbox and two small forks)\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
        console.log(`      holding ${candidate} after ${Math.round((Date.now() - began) / 1000)}s`);
        break;
      } catch {
        // Held by someone else.
      }
    }
  }
  if (!slot) await sleep(5000);
}

const { mintToken, liveSandboxes, destroySandbox } = await import("../../src/raildev.ts");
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
  const home = prepareCopy("mcplast-home");
  delete process.env.RAILWAY_MCP_TARGET;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: home.project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "60", RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1" });
  process.env.RAILWAY_MCP_TRACE = join(EVIDENCE, "mcp-trace.jsonl");
  track = (): void => {
    const record = recordOf(home.project);
    created = [...new Set([...created, record?.id, ...(record?.forks ?? []).map(fork => fork.id)].filter((id): id is string => Boolean(id)))];
  };
  run.numbers.commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
  // A ship that got past its refusal would push: the only remote this checkout has is a bare repository in its own temp directory.
  const origin = join(home.project, "..", "origin.git");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  spawnSync("git", ["remote", "add", "origin", origin], { cwd: home.project });
  spawnSync("git", ["push", "-q", "-u", "origin", "main"], { cwd: home.project });
  const server = await import("../../mcp/server.ts");
  const remote = await import("../../mcp/remote.ts");
  let said = 0;
  const call = async (name: string, tool: string, input: Record<string, unknown>, expect: RegExp): Promise<string> => {
    const began = Date.now();
    let text = words((await server.callTool(tool, input).catch(error => ({ content: [{ type: "text", text: `${tool} threw: ${error instanceof Error ? error.message : String(error)}` }] }))) as { content: Array<{ text: string }> });
    for (let again = 0; tool === "railway_status" && text.includes("RETURNED BECAUSE THE START HAS GONE QUIET") && again < 10; again += 1) text = words((await server.callTool(tool, input)) as { content: Array<{ text: string }> });
    track();
    run.timings[name] = Date.now() - began;
    const ok = expect.test(text);
    run.check(name, ok, `${Date.now() - began} ms: ${ok && text.length > 1100 ? `${text.slice(0, 400)}\n… (${text.length - 1000} characters left out) …\n${text.slice(-600)}` : text.slice(0, 2400)}`);
    said += 1;
    writeFileSync(join(EVIDENCE, `said-${String(said).padStart(2, "0")}-${tool}.txt`), run.redact(`${name}\n${JSON.stringify(input)}\n\n${text}\n`));
    return text;
  };

  await othersQuiet();
  await call("setup: railway_up starts a small sandbox (api on a forked db)", "railway_up", { target: "sandbox", only: ["api"], volumes: { db: "fork" }, size: "small" }, /Started in the background/);
  await call("setup: one railway_status waits to READY", "railway_status", {}, /: READY/);
  const base = recordOf(home.project)!;
  const site = remote.siteFor({ cwd: home.project } as never);
  type Standing = { verified?: { generation: number; head: string; tree: string; at: string }; lastCheckFailed?: { generation: number; head: string; tree: string; at: string; failures?: unknown[] }; verifiedInSource?: { sandbox?: string; generation: number; head: string; tree: string; at: string }; checkRecordLost?: unknown };
  type Raw = { state: Standing | null; git: Standing | null; file: Record<string, unknown> };
  const raws: Record<string, Raw | { error: string }> = {};
  run.numbers.raw = raws;
  /** What the sandbox's daemon itself says, asked inside the sandbox: the check standing in /state and /git, and its record file's fields. */
  const raw = async (step: string, fork?: string): Promise<Raw | undefined> => {
    const script = `const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const { readFileSync } = await import("node:fs"); const pick = r => (r ? Object.fromEntries(["verified", "lastCheckFailed", "verifiedInSource", "checkRecordLost"].filter(k => k in r).map(k => [k, r[k]])) : null); const dir = process.cwd() + "/.railway/local"; const s = await requestServer(dir, "/state", {}, "lc-s-" + Date.now()); const g = await requestServer(dir, "/git", {}, "lc-g-" + Date.now()); let file; try { const j = JSON.parse(readFileSync(dir + "/workspace/verified.json", "utf8")); file = { fields: Object.keys(j), sandbox: j.sandbox, failed: j.failed, failures: Array.isArray(j.failures) ? j.failures.slice(0, 5) : j.failures, containers: j.containers === undefined ? undefined : Array.isArray(j.containers) ? j.containers.length : Object.keys(j.containers).length, check: "check" in j, generation: j.generation, head: typeof j.head === "string" ? j.head.slice(0, 8) : j.head, tree: typeof j.tree === "string" ? j.tree.slice(0, 8) : j.tree, at: j.at }; } catch (e) { file = { error: String(e && e.message) }; } console.log("__raw " + JSON.stringify({ state: pick(s && s.reply), git: pick(g && g.reply), file })); process.exit(0);`;
    const ran = await remote.shellIn(site, remote.boxOf(site, fork ?? "base")!, `cd /work/${site.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e '${script}' 2>&1 | tail -n 4`, 90_000).catch(error => ({ status: -1, output: String(error) }));
    const line = ran.output.split("\n").find(each => each.startsWith("__raw "));
    if (!line) {
      raws[step] = { error: run.redact(ran.output.slice(-600)) };
      run.note(`raw, ${step}: not read`, ran.output.slice(-600));
      return undefined;
    }
    const got = JSON.parse(line.slice(6)) as Raw;
    raws[step] = got;
    run.note(`raw, ${step}`, JSON.stringify(got).slice(0, 1400));
    return got;
  };
  const THREE = ["verified", "lastCheckFailed", "verifiedInSource"] as const;
  const has = (standing: Standing | null | undefined): string[] => THREE.filter(key => standing && key in standing);
  const only = (step: string, got: Raw | undefined, want: string[]): void => {
    run.check(`${step}: the daemon's /state and /git each carry ${want.length ? `${want.join(", ")} and neither of the other two` : "none of verified, lastCheckFailed, verifiedInSource"}, and no checkRecordLost`, Boolean(got) && JSON.stringify(has(got!.state)) === JSON.stringify(want) && JSON.stringify(has(got!.git)) === JSON.stringify(want) && !(got!.state && "checkRecordLost" in got!.state) && !(got!.git && "checkRecordLost" in got!.git), got ? `/state: ${has(got.state).join(", ") || "none"}; /git: ${has(got.git).join(", ") || "none"}; file: ${JSON.stringify(got.file).slice(0, 500)}` : "not read");
  };
  const shell = async (command: string, seconds = 120): Promise<string> => (await remote.shellIn(site, remote.boxOf(site, "base")!, command, seconds * 1000).catch(error => ({ status: -1, output: String(error) }))).output.trim();

  // ---- 1. the check passes on the base ------------------------------------------------------------------------------------
  await call("step 1: railway_check on the base is run by the daemon and passes", "railway_check", {}, /Wiring: all \d+ checks passed[\s\S]*Every probe was RUN NOW by the sandbox's own daemon/);
  const one = await raw("step 1 (base, after a pass)");
  only("step 1", one, ["verified"]);
  run.check("step 1: the record file has check and containers, and is this sandbox's", Boolean(one) && one!.file.check === true && one!.file.containers !== undefined && one!.file.sandbox === base.id && !one!.file.failed, JSON.stringify(one?.file ?? null).slice(0, 500));

  // ---- 2. the db's container is stopped; the next check fails ----------------------------------------------------------------
  const names = await shell(`docker ps --format '{{.Names}}'`);
  const db = names.split("\n").map(each => each.trim()).find(each => /(^|[-_.])db([-_.]|$)/.test(each)) ?? "";
  run.check("step 2: the db's container is found in the sandbox", Boolean(db), `containers: ${names.replaceAll("\n", ", ").slice(0, 400)}`);
  if (!db) throw new Error("no db container to stop");
  run.note("step 2: docker stop of the db's container", await shell(`docker stop ${db} 2>&1 | tail -n 1; docker ps -a --filter name=${db} --format '{{.Names}} {{.Status}}'`));
  const failedSaid = await call("step 2: railway_check fresh=true with the db stopped FAILS and names what failed", "railway_check", { fresh: true }, /Wiring: \d+ of \d+ checks FAILED/);
  run.note("step 2: the failing rows", failedSaid.split("\n").filter(line => /FAIL|failed|NO ANSWER/i.test(line)).slice(0, 8).join(" | ").slice(0, 1200));
  const two = await raw("step 2 (base, after a failed check)");
  only("step 2", two, ["lastCheckFailed"]);
  run.check("step 2: lastCheckFailed names the failures and is of the current generation, commit and tree", Boolean(two?.state?.lastCheckFailed) && Array.isArray(two!.state!.lastCheckFailed!.failures) && two!.state!.lastCheckFailed!.failures!.length > 0 && two!.state!.lastCheckFailed!.generation === one?.state?.verified?.generation && two!.state!.lastCheckFailed!.head === one?.state?.verified?.head && two!.state!.lastCheckFailed!.tree === one?.state?.verified?.tree, JSON.stringify(two?.state?.lastCheckFailed ?? null).slice(0, 900));
  run.check("step 2: the record file says failed, with failures, and has neither check nor containers", Boolean(two) && two!.file.failed === true && two!.file.check === false && two!.file.containers === undefined, JSON.stringify(two?.file ?? null).slice(0, 600));
  // Status speaks of "this sandbox"; ship names it by id.
  const FAILED = /The last check of (this sandbox|sandbox [0-9a-f]{8}) FAILED at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d[^\n]*\(generation \d+, commit [0-9a-f]{8}\): not shippable until one passes\. An earlier pass does not count: the last check is the answer\./;
  await call("step 2: railway_status says the last check FAILED and that the earlier pass does not count", "railway_status", { wait_seconds: 0 }, FAILED);
  await call("step 2: railway_ship is refused in the same words, and nothing is pushed", "railway_ship", {}, FAILED);
  run.check("step 2: the remote has no branch but main after the refused ship", spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: origin, encoding: "utf8" }).stdout.trim() === "refs/heads/main", spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: origin, encoding: "utf8" }).stdout.trim().replaceAll("\n", ", "));

  // ---- 6. a fork made while the base's last check is failed ------------------------------------------------------------------
  await othersQuiet();
  await call("step 6: a fork is made while the base's last check is failed", "railway_fork", { labels: ["f-failed"], size: "small" }, /Forking sandbox/);
  await call("step 6: railway_status waits for it", "railway_status", {}, /f-failed/);
  const six = await raw("step 6 (fork of a base whose last check failed)", "f-failed");
  only("step 6", six, []);
  const sixSaid = await call("step 6: railway_status of that fork claims no pass, here or in its source", "railway_status", { fork: "f-failed", wait_seconds: 0 }, /^(?![\s\S]*verified in sandbox)[\s\S]+$/);
  run.note("step 6: the fork's status lines that speak of a check", sixSaid.split("\n").filter(line => /verified|last check|railway_check/i.test(line)).join(" | ").slice(0, 900) || "(none)");
  await call("step 6: that fork is deleted", "railway_down", { fork: "f-failed" }, /deleted/);

  // ---- 3. the container is started again; the check passes again ---------------------------------------------------------------
  run.note("step 3: docker start of the same container", await shell(`docker start ${db} 2>&1 | tail -n 1; for i in $(seq 1 30); do s=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' ${db}); [ "$s" = healthy ] || [ "$s" = running ] && break; sleep 2; done; docker ps -a --filter name=${db} --format '{{.Names}} {{.Status}}'`, 150));
  let passedSaid = "";
  let tries = 0;
  for (; tries < 4; tries += 1) {
    passedSaid = words((await server.callTool("railway_check", { fresh: true })) as { content: Array<{ text: string }> });
    if (/Wiring: all \d+ checks passed/.test(passedSaid)) break;
    await sleep(20_000);
  }
  run.numbers.step3Tries = tries + 1;
  run.check("step 3: with the container started again, railway_check fresh=true passes", /Wiring: all \d+ checks passed[\s\S]*Every probe was RUN NOW/.test(passedSaid), `try ${tries + 1} of 4: ${passedSaid.slice(0, 700)}`);
  const three = await raw("step 3 (base, after the pass that followed)");
  only("step 3", three, ["verified"]);
  run.check("step 3: verified is newer than step 1's and of the same generation", Boolean(three?.state?.verified && one?.state?.verified) && three!.state!.verified!.at > one!.state!.verified!.at && three!.state!.verified!.generation === one!.state!.verified!.generation, `step 1: ${JSON.stringify(one?.state?.verified ?? null)}; step 3: ${JSON.stringify(three?.state?.verified ?? null)}`);
  run.check("step 3: the record file has check and containers again and no failure", Boolean(three) && three!.file.check === true && three!.file.containers !== undefined && !three!.file.failed, JSON.stringify(three?.file ?? null).slice(0, 500));
  await call("step 3: railway_status no longer says the last check failed", "railway_status", { wait_seconds: 0 }, /^(?![\s\S]*The last check of this sandbox FAILED)[\s\S]+$/);

  // ---- 5. a plain check, nothing done in between --------------------------------------------------------------------------------
  const again = await call("step 5: a plain railway_check with nothing done in between is answered from the daemon's record", "railway_check", {}, /NOT RUN AGAIN: the sandbox's daemon answered from its own record, verified at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/);
  const five = await raw("step 5 (base, after the check answered from the record)");
  const saidAt = /verified at (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC/.exec(again);
  run.check("step 5: the time it names is step 3's verified.at, and the record is unchanged", Boolean(saidAt && three?.state?.verified) && three!.state!.verified!.at.slice(0, 19) === `${saidAt![1]}T${saidAt![2]}` && five?.state?.verified?.at === three!.state!.verified!.at, `said ${saidAt ? `${saidAt[1]}T${saidAt[2]}` : "(a real run, or no time)"}; step 3 at ${three?.state?.verified?.at}; now ${five?.state?.verified?.at}`);

  // ---- 4. a fork made after the pass --------------------------------------------------------------------------------------------
  await othersQuiet();
  await call("step 4: a fork is made after the pass", "railway_fork", { labels: ["f-pass"], size: "small" }, /Forking sandbox/);
  await call("step 4: railway_status waits for it", "railway_status", {}, /f-pass/);
  const forkBefore = await raw("step 4 (fork, before its own check)", "f-pass");
  only("step 4, before the fork's own check", forkBefore, ["verifiedInSource"]);
  const inSource = forkBefore?.state?.verifiedInSource;
  const basePass = three?.state?.verified;
  run.check("step 4: verifiedInSource names the base and carries the base's generation, commit and tree", Boolean(inSource && basePass) && inSource!.sandbox === base.id && inSource!.generation === basePass!.generation && inSource!.head === basePass!.head && inSource!.tree === basePass!.tree, `fork: ${JSON.stringify(inSource ?? null)}; base: ${JSON.stringify(basePass ?? null)}`);
  run.check("step 4: the fork's record file is the base's (its sandbox field is the base's id)", forkBefore?.file.sandbox === base.id, JSON.stringify(forkBefore?.file ?? null).slice(0, 500));
  const COPY = new RegExp(`is a copy, and its record is its source's: verified in sandbox ${base.id.slice(0, 8)} at [^\\n]*not here\\. No check has run in this sandbox, on its own data: run railway_check in this sandbox first, then ship\\.`);
  await call("step 4: railway_status of the fork says it is a copy whose record is its source's, and that no check has run there", "railway_status", { fork: "f-pass", wait_seconds: 0 }, COPY);
  await call("step 4: railway_ship from the fork is refused in the same words, and nothing is pushed", "railway_ship", { fork: "f-pass" }, COPY);
  await call("step 4: railway_check in the fork runs there and passes", "railway_check", { fork: "f-pass" }, /Wiring: all \d+ checks passed[\s\S]*Every probe was RUN NOW by the sandbox's own daemon/);
  const forkAfter = await raw("step 4 (fork, after its own check)", "f-pass");
  only("step 4, after the fork's own check", forkAfter, ["verified"]);
  const fork = recordOf(home.project)?.forks?.find(each => each.label === "f-pass");
  run.check("step 4: the fork's record file is now its own", Boolean(fork) && forkAfter?.file.sandbox === fork!.id && forkAfter?.file.check === true, JSON.stringify(forkAfter?.file ?? null).slice(0, 500));
  const baseAfter = await raw("step 4 (base, after the fork's check)");
  run.check("step 4: the base's standing is unchanged by the fork's check", Boolean(baseAfter?.state?.verified) && JSON.stringify(baseAfter!.state) === JSON.stringify(five?.state ?? three?.state), `now ${JSON.stringify(baseAfter?.state ?? null)}`);
  run.check("no ship got past its refusal: the remote still has no branch but main", spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: origin, encoding: "utf8" }).stdout.trim() === "refs/heads/main", spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: origin, encoding: "utf8" }).stdout.trim().replaceAll("\n", ", "));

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
run.finish({ commit: typeof run.numbers.commit === "string" && run.numbers.commit ? run.numbers.commit : undefined, target: "raildev sandbox, in the real app's fixture environment", workspace: "sandbox", door: "the tools from the person's machine (B), with the daemon's own /state, /git and record file read beside each step" }, crashed);
