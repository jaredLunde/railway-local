// Ledger G12 (door A's lifetime, by the design's rule: work in hand holds a sandbox, an open host does not). This
// file runs nothing in a sandbox: it reads what three stages of test/door-a/idle.ts recorded in one run and writes
// them as one report, test/reports/door-a-keepalive.json.
//
//   fork      a small fork of the home with a short idle timeout (6 minutes: one linger is 3)
//   think2    left quiet with its door attached, the counted session ends by itself; then a turn is started, the
//             agent is stopped mid-turn (no CPU, no file change), the laptop side goes, and nothing touches the
//             sandbox for one and a half idle timeouts: it must still be there; continued, the turn completes
//   idleout   with the turn over and nothing asked of it, the platform must stop listing it
//
// Every check of those stages is in the report word for word, under its stage. Two lines are added that say, in
// the row's terms, what the stages showed together; each passes only when the stage checks it names passed.
//
//   up.ts --label keepalive; door.ts --label keepalive …; lock;
//   idle.ts fork --label keepalive --facts keepalive.json; door.ts --label keepalive --sandbox <fork> --name idle-1 …;
//   idle.ts think2 --label keepalive --facts keepalive.json; idle.ts idleout --label keepalive --facts keepalive.json; then
//   node --experimental-strip-types --disable-warning=ExperimentalWarning test/door-a/keepalive.ts --label keepalive --facts keepalive.json
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, evidenceDir, loadState, option, redact, treeFacts } from "./lib.ts";

type Check = { name: string; result: "PASS" | "FAIL"; detail: string };
const label = option("--label", "keepalive");
const state = loadState(label);
const factsFile = join(evidenceDir(state), option("--facts", "keepalive.json"));
const facts: Record<string, any> = existsSync(factsFile) ? JSON.parse(readFileSync(factsFile, "utf8")) : {};
const STAGES = ["fork", "think2", "idleout"] as const;
const checks: Check[] = [];
for (const stage of STAGES) {
  const made: Check[] = facts[stage]?.checks ?? [];
  if (!made.length) checks.push({ name: `${stage}: the stage ran`, result: "FAIL", detail: `no record of stage ${stage} in ${option("--facts", "keepalive.json")}` });
  for (const check of made) checks.push({ name: `${stage}: ${check.name}`, result: check.result, detail: check.detail });
}
const of = (stage: string, pattern: RegExp): Check | undefined => (facts[stage]?.checks as Check[] | undefined)?.find(check => pattern.test(check.name));
const passed = (...found: Array<Check | undefined>): boolean => found.every(check => check?.result === "PASS");

const idleMinutes = Number(facts.fork?.idleMinutes ?? NaN);
const there = of("think2", /the sandbox is still there/);
const held = of("think2", /^what held it/);
const noClient = of("think2", /count of attached clients at the end of the wait is zero/);
const doorGone = of("think2", /the laptop side is gone/);
const stopped = of("think2", /the agent's process is stopped/);
const went = of("think2", /the turn completed and did its work/);
checks.push({
  name: "door A: with a turn in flight and nothing else holding it (the agent stopped mid-turn, the laptop side gone, no client attached, no keeper, no hold), the sandbox was kept alive past its idle timeout: not reaped, and the turn completed when it went on",
  result: passed(stopped, doorGone, there, held, noClient, went) ? "PASS" : "FAIL",
  detail: `idle timeout ${idleMinutes} min; the platform's list, minute by minute: ${there?.detail ?? "not recorded"}; the daemon's account of work in hand at the end of the wait: ${held?.detail ?? "not recorded"}`,
});
const quiet = of("think2", /left quiet with the door attached, the counted session ended by itself/);
const gone = of("idleout", /the sandbox idled out/);
checks.push({
  name: "door A: quiet, it is not held: left quiet with its door attached the counted session ended by itself after one linger, and once the turn was over with nothing asked of it the sandbox idled out (the platform stopped listing it)",
  result: passed(quiet, gone) ? "PASS" : "FAIL",
  detail: `the session's own record of its end: ${quiet?.detail ?? "not recorded"}; after the turn: ${gone?.detail ?? "not recorded"}`,
});

const failed = checks.filter(check => check.result === "FAIL");
const startedAt = String(facts.fork?.midTurn?.requestedAt ?? state.startedAt);
const endedAt = String(facts.idleout?.at ?? facts.think2?.at ?? new Date().toISOString());
// What the daemon listed as work at the end of the wait: when it lists more than the turn, the run shows the turn
// counted while the sandbox was held, not that the turn alone is enough (test/door-a/runs/s1/think2.limit.txt).
const work = /\/alive (\{.*)$/.exec(held?.detail ?? "")?.[1] ?? "";
const report = {
  suite: "door-a-keepalive",
  startedAt,
  durationMs: Date.parse(endedAt) - Date.parse(startedAt),
  result: failed.length ? "FAIL" : "PASS",
  passed: checks.length - failed.length,
  total: checks.length,
  door: "A",
  workspace: "sandbox",
  run: `door-a-keepalive-${startedAt.replace(/[-:]/g, "").slice(0, 15)}Z`,
  target: "raildev: a small fork of a door A home, in the real app's production fixture environment",
  rule: "docs/design/workspace.md, the core, 6: lifetime is decided from inside the sandbox and held through a session only a client outside can start; work in hand keeps it alive, an open host does not",
  label,
  commit: treeFacts().commit,
  tree: { commitAtUp: state.commit, gitStatusAtUp: state.gitStatus, atEachStage: Object.fromEntries(STAGES.map(stage => [stage, facts[stage]?.tree ?? null])) },
  home: state.sandbox,
  fork: { id: facts.fork?.id, name: facts.fork?.name, idleMinutes, lingerMinutes: idleMinutes / 2 },
  threads: facts.think?.threadId ? 1 : 0,
  numbers: {
    stoppedSeconds: facts.think?.stoppedSeconds ?? null,
    listedWhileUntouched: facts.think?.seen ?? null,
    goneSecondsAfterTheTurn: facts.idleout?.goneSeconds ?? null,
    measured: "the platform's list of live sandboxes, read once a minute during the wait and every 30 s after the turn (so the time to idle out is an upper bound); one run",
  },
  limits: /commands? (is|are) running/.test(work)
    ? ["At the end of the wait the daemon listed more than the turn as work in hand (commands under the host's server: the stopped agent's shell children). So this run shows the turn in flight counted while the sandbox was held, not that the turn alone is enough."]
    : [],
  stages: Object.fromEntries(STAGES.map(stage => [stage, { at: facts[stage]?.at ?? null }])),
  checks,
};
// Redacted value by value (not as JSON text, where a name next to an escaped line end would break the escape).
const clean = (value: unknown): unknown => (typeof value === "string" ? redact(value) : Array.isArray(value) ? value.map(clean) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, clean(inner)])) : value);
const file = option("--out", join(REPO, "test", "reports", "door-a-keepalive.json"));
writeFileSync(file, `${JSON.stringify(clean(report), null, 2)}\n`);
for (const check of checks) console.log(`${check.result}  ${check.name}  ::  ${check.detail.replace(/\s+/g, " ").slice(0, 300)}`);
console.log(`\n${report.result}  ${report.passed}/${report.total} checks passed  (report: test/reports/door-a-keepalive.json)`);
process.exit(failed.length ? 1 : 0);
