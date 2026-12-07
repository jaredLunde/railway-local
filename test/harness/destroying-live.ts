// Invariant I5, live on raildev: rlocal's record of a destroyed sandbox is closed only when the platform no longer has it.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/harness/destroying-live.ts
//
// One small base in a copy of launchpad against the fixture's environment (no data volume), `rlocal sandbox destroy`,
// then a later `rlocal sandbox up` in the same checkout, then a last destroy. Before and after each command the
// platform's own list of live sandboxes and the checkout's list of sandboxes being destroyed are read. No timing is
// claimed. Writes test/reports/destroying-live.json with a top-level `commit`. Destroys by id what it made.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const REPO = join(import.meta.dirname, "..", "..");
const RLOCAL = join(REPO, "bin", "rlocal");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const { fixture, prepareCopy, verifySourceRetried } = await import("../loops/lib.ts");
const { destroySandbox, liveSandboxes, mintToken } = await import("../../src/raildev.ts");
const { readDestroying, useTarget } = await import("../../src/sandbox.ts");

// ---- the slot: one of this agent's own, never another's ----------------------------------------------------------
let slot: string | undefined;
for (const waited = Date.now(); !slot; ) {
  for (const candidate of ["/tmp/raildev-slot-2", "/tmp/raildev-slot-3", "/tmp/raildev-slot-1"]) {
    try {
      mkdirSync(candidate);
      writeFileSync(join(candidate, "owner"), `sandbox-client agent (test/harness/destroying-live.ts): one small base, untimed\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
      slot = candidate;
      break;
    } catch {
      // Held by someone else.
    }
  }
  if (slot) break;
  if (Date.now() - waited > 60 * 60_000) {
    console.log("no slot came free in an hour: nothing was run");
    process.exit(3);
  }
  await sleep(5000);
}
const releaseSlot = (): void => {
  if (!slot) return;
  try {
    rmSync(join(slot, "owner"), { force: true });
    rmdirSync(slot);
  } catch {
    // Gone already.
  }
  slot = undefined;
};
process.on("exit", releaseSlot);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(130));

// ---- the run -------------------------------------------------------------------------------------------------------
const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const notes: Array<{ name: string; detail: string }> = [];
const check = (name: string, ok: boolean, detail: string): boolean => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail.replace(/\s+/g, " ").slice(0, 400)}`);
  return ok;
};
const note = (name: string, detail: string): void => {
  notes.push({ name, detail });
  console.log(`INFO  ${name}  ${detail.replace(/\s+/g, " ").slice(0, 400)}`);
};

const startedAt = new Date().toISOString();
const commit = (spawnSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout ?? "").trim();
const token = await mintToken();
process.env.RLOCAL_RAILDEV_TOKEN = token;
await useTarget("raildev");
const fx = fixture();
const copy = prepareCopy("destroying-live");
const stateDir = join(copy.project, ".railway", "local");
const where = ["--target", "raildev", "--railway-project", fx.projectId, "--railway-environment", fx.environmentId];
const made = new Set<string>();

function cli(args: string[], minutes = 20): Promise<{ status: number; output: string }> {
  return new Promise(resolve => {
    const child = spawn(RLOCAL, args, { cwd: copy.project, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "", RLOCAL_INSTANCE: "", RLOCAL_WORKSPACE: "1" } });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), minutes * 60_000);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, output: output.replaceAll(token, "<token>") });
    });
  });
}
const recorded = (): string | undefined => {
  try {
    return (JSON.parse(readFileSync(join(stateDir, "sandbox.raildev.json"), "utf8")) as { id?: string }).id || undefined;
  } catch {
    return undefined;
  }
};
/** The platform's own list, and this checkout's list of sandboxes being destroyed, at one moment. */
async function look(when: string): Promise<{ when: string; at: string; live: string[]; destroying: string[]; file: boolean }> {
  const live = (await liveSandboxes(fx.environmentId)).map(sandbox => sandbox.id).filter(id => made.has(id));
  const seen = { when, at: new Date().toISOString(), live, destroying: readDestroying(stateDir, "raildev").map(entry => entry.id), file: existsSync(join(stateDir, "sandbox.raildev.destroying.json")) };
  looks.push(seen);
  note(`look: ${when}`, `the platform lists ${live.length} of this run's sandboxes live (${live.map(id => id.slice(0, 8)).join(", ") || "none"}); this checkout lists as destroying: ${seen.destroying.map(id => id.slice(0, 8)).join(", ") || "none"}`);
  return seen;
}
const looks: Array<Awaited<ReturnType<typeof look>>> = [];
const destroyLines = (output: string): string => output.split("\n").filter(line => /destroy|record|closed|lists/i.test(line)).join(" | ");

let failed: string | undefined;
try {
  const before = await verifySourceRetried();
  if (!before.ok) throw new Error(`the fixture is not as recorded before anything was done: ${before.detail}`);

  // 1. One small base.
  const up1 = await cli(["sandbox", "up", ...where, "--size", "small", "--idle-minutes", "20", "--no-auto-template", "--only", "api", "--no-watch"]);
  const first = recorded();
  if (first) made.add(first);
  if (!check("a small base comes up and is on the checkout's record", up1.status === 0 && Boolean(first), `exit ${up1.status}; sandbox ${first ?? "none recorded"}${up1.status ? `: ${up1.output.trim().split("\n").slice(-3).join(" | ")}` : ""}`)) throw new Error("the base did not come up");
  const beforeDestroy = await look("before the destroy");
  check("before the destroy the platform lists the base live and nothing is listed as destroying", beforeDestroy.live.includes(first!) && beforeDestroy.destroying.length === 0, JSON.stringify({ live: beforeDestroy.live.length, destroying: beforeDestroy.destroying.length }));

  // 2. The destroy: it leaves an entry, or closes it at once. Which, from its own output and the file.
  const down1 = await cli(["sandbox", "destroy", ...where]);
  const afterDestroy = await look("just after the destroy returned");
  const saidKept = /kept as "destroying"/.test(down1.output);
  const saidClosed = /no longer lists it: its record is closed/.test(down1.output);
  note("the destroy's own words", destroyLines(down1.output));
  check("the destroy exits 0 and the checkout's record of what runs is gone", down1.status === 0 && recorded() === undefined, `exit ${down1.status}; record ${recorded() ?? "removed"}`);
  check("the destroy says which it did, and the file agrees: kept as destroying, or closed at once", (saidKept && afterDestroy.destroying.includes(first!)) || (saidClosed && !afterDestroy.destroying.includes(first!)), saidKept ? `KEPT as destroying (the file lists ${first!.slice(0, 8)})` : saidClosed ? "CLOSED at once (the file lists nothing)" : "it said neither");
  check("an entry is never closed while the platform still lists the sandbox live", !(afterDestroy.live.includes(first!) && !afterDestroy.destroying.includes(first!)), `platform live: ${afterDestroy.live.includes(first!)}; listed as destroying: ${afterDestroy.destroying.includes(first!)}`);

  // 3. A later `sandbox up` in the same checkout closes whatever was left (it asks beside its own work, never waiting).
  const leftBeforeUp = (await look("before the later up")).destroying;
  const up2 = await cli(["sandbox", "up", ...where, "--size", "small", "--idle-minutes", "20", "--no-auto-template", "--only", "api", "--no-watch"]);
  const second = recorded();
  if (second) made.add(second);
  check("a later sandbox up in the same checkout comes up as a new sandbox", up2.status === 0 && Boolean(second) && second !== first, `exit ${up2.status}; sandbox ${second ?? "none recorded"}`);
  const afterUp = await look("after the later up");
  const firstGone = !afterUp.live.includes(first!);
  check("after the later up, the first sandbox's entry is closed if and only if the platform no longer lists it", firstGone ? !afterUp.destroying.includes(first!) : afterUp.destroying.includes(first!), `the platform lists the first sandbox: ${!firstGone}; listed as destroying: ${afterUp.destroying.includes(first!)}; left before the up: ${leftBeforeUp.length}`);
  check("the later up closed what the destroy had left (or there was nothing left to close)", leftBeforeUp.length === 0 || (firstGone && !afterUp.destroying.includes(first!)), leftBeforeUp.length ? `left before: ${leftBeforeUp.map(id => id.slice(0, 8)).join(", ")}; after: ${afterUp.destroying.map(id => id.slice(0, 8)).join(", ") || "none"}` : "the destroy had closed it at once");

  // 4. The last destroy, and a destroy with nothing recorded, which asks again.
  const down2 = await cli(["sandbox", "destroy", ...where]);
  note("the second destroy's own words", destroyLines(down2.output));
  check("the second destroy exits 0", down2.status === 0, `exit ${down2.status}`);
  let last = await look("just after the second destroy");
  for (let attempt = 0; attempt < 40 && (last.live.length > 0 || last.destroying.length > 0); attempt += 1) {
    await sleep(15_000);
    const again = await cli(["sandbox", "destroy", ...where], 3);
    if (attempt === 0 || /Destroyed earlier/.test(again.output)) note("a destroy with nothing recorded asks again", destroyLines(again.output));
    last = await look(`after asking again (${attempt + 1})`);
    check("no entry is closed while the platform still lists its sandbox live", last.live.every(id => last.destroying.includes(id)), `live ${last.live.length}; destroying ${last.destroying.length}`);
  }
  check("in the end the platform lists none of this run's sandboxes and no record is left as destroying (the file is removed)", last.live.length === 0 && last.destroying.length === 0 && !last.file, `live ${last.live.length}; destroying ${last.destroying.length}; file ${last.file ? "there" : "removed"}`);
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
  check("the run reached its end", false, failed.split("\n")[0]!);
} finally {
  // By id, exactly what this run made; re-sent while one stays live.
  let left = [...made];
  for (const deadline = Date.now() + 10 * 60_000; left.length && Date.now() < deadline; ) {
    const live = await liveSandboxes(fx.environmentId).then(list => new Set(list.map(sandbox => sandbox.id)), () => undefined);
    if (live) left = left.filter(id => live.has(id));
    for (const id of left) await destroySandbox(id, fx.environmentId).catch(() => {});
    if (left.length) await sleep(10_000);
  }
  check("cleanup: every sandbox this run made is gone from the platform's list", left.length === 0, `${made.size} made${left.length ? `; STILL LIVE: ${left.join(", ")}` : ", none left"}`);
  const after = await verifySourceRetried();
  check("cleanup: the fixture is untouched", after.ok, after.detail);
  rmSync(copy.temp, { recursive: true, force: true, maxRetries: 3 });
  const passed = checks.filter(each => each.ok).length;
  mkdirSync(join(REPO, "test", "reports"), { recursive: true });
  writeFileSync(join(REPO, "test", "reports", "destroying-live.json"), `${JSON.stringify({ suite: "destroying-live", what: "Invariant I5 live on raildev: a destroyed sandbox's record is closed only when the platform no longer has it. Untimed.", commit, startedAt, finishedAt: new Date().toISOString(), passed, failed: checks.length - passed, total: checks.length, sandboxes: [...made], looks, checks, notes }, null, 1)}\n`);
  console.log(`\n${passed === checks.length ? "PASS" : "FAIL"}  ${passed}/${checks.length} checks passed  (report: test/reports/destroying-live.json)`);
  releaseSlot();
  process.exit(passed === checks.length ? 0 : 1);
}
