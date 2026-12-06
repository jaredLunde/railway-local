// Gathers the probe's per-run reports (test/probe/runs/*.json, written by test/probe/s1.ts) into
// test/reports/probe-s1.json, and prints the tables docs/speed/probe.md quotes.
//
//   node --experimental-strip-types test/probe/report.ts [--markdown]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..", "..");
const RUNS = join(import.meta.dirname, "runs");
const files = readdirSync(RUNS).filter(name => name.endsWith(".json") && !name.endsWith(".router.json")).sort();
const runs = files.map(name => ({ file: `test/probe/runs/${name}`, ...(JSON.parse(readFileSync(join(RUNS, name), "utf8")) as any) }));
runs.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));

/**
 * Stale reads, recounted from the run's own trace by one rule for every run: a status, check, logs or run result that answered
 * while the generation current WHEN IT WAS ASKED was not applied; plus what the run recorded from outside the trace (a request
 * from the agent's own shell while a build was pending; a reply that came before its change was live).
 */
function staleReads(run: any): { count: number; what: string[] } {
  const what: string[] = [];
  const file = join(RUNS, `${run.label}.trace.jsonl`);
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
      const call = JSON.parse(line);
      if (call.tool && !call.view && /^railway_(status|check|logs|run)$/.test(call.tool) && typeof call.generationBefore === "number" && (call.applied ?? 0) < call.generationBefore && !call.isError && !call.refused) what.push(`${call.tool} answered at generation ${call.applied} while ${call.generationBefore} was current`);
    }
  }
  const fromTrace = existsSync(file);
  for (const beat of run.beats ?? []) for (const text of beat.staleReads ?? []) if ((!fromTrace || !/^railway_/.test(text)) && !/answered at generation undefined/.test(text)) what.push(`${beat.turn}: ${text}`);
  return { count: what.length, what };
}

const threads = runs.map(run => ({
  run: run.label,
  report: run.file,
  startedAt: run.startedAt,
  commit: run.commit,
  model: run.model,
  server: run.server ?? "prototype: test/probe/server.ts",
  condition: run.condition,
  wordingRound: run.wordingRound,
  result: run.result,
  passed: run.passed,
  total: run.total,
  crashed: run.crashed,
  threads: run.threads,
  turns: run.turns,
  furtherChangesVerified: run.furtherChangesVerified,
  localTouches: run.localTouches,
  staleReads: staleReads(run).count,
  staleReadsDetail: staleReads(run).what,
  staleReadsAsRecordedByTheRun: run.staleReads,
  wrongFirstMoves: run.wrongFirstMoves,
  redundantCalls: run.redundantCalls,
  refusedCalls: run.refusedCalls,
  nativeReads: run.nativeReads,
  nativeShell: run.nativeShell,
  threadWallSeconds: run.numbers?.threadWallSeconds,
  toolSeconds: run.numbers?.toolSeconds,
  roundTrips: (run.beats ?? []).reduce((sum: number, beat: any) => sum + (beat.roundTrips ?? 0), 0),
  beats: (run.beats ?? []).map((beat: any) => ({ turn: beat.turn, wallSeconds: beat.wallSeconds, toolSeconds: beat.toolSeconds, modelAndHostSeconds: beat.modelAndHostSeconds, roundTrips: beat.roundTrips, edits: beat.edits, builds: beat.builds, lastEditToVerifiedSeconds: beat.lastEditToVerifiedSeconds, outcome: beat.outcome, outcomeAtReply: beat.outcomeAtReply, toolTimeByTool: beat.toolTimeByTool, sequence: beat.sequence })),
  failed: (run.checks ?? []).filter((check: any) => check.result === "FAIL").map((check: any) => `${check.name}: ${check.detail}`.slice(0, 400)),
  film: run.film,
}));
const complete = threads.filter(thread => !thread.crashed && thread.turns >= 8);
const commit = spawnSync("git", ["-C", REPO, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
const summary = {
  suite: "probe-s1",
  what: "docs/design/workspace.md build step 2: story S1 as real T3 Code threads with the workspace in the sandbox and a prototype of the six workspace tools (test/probe/)",
  door: "B",
  workspace: "sandbox",
  writtenAt: new Date().toISOString(),
  commit,
  run: threads.at(-1)?.run ?? null,
  runs: threads.length,
  green: threads.filter(thread => thread.result === "PASS").length,
  passed: threads.reduce((sum, thread) => sum + (thread.passed ?? 0), 0),
  total: threads.reduce((sum, thread) => sum + (thread.total ?? 0), 0),
  localTouches: threads.reduce((sum, thread) => sum + (thread.localTouches ?? 0), 0),
  // A thread killed by the machine's crash (2026-12-06 00:35Z) wrote no report; what was salvaged is beside the runs.
  // Its local touch is real and is NOT in localTouches above, which sums finished threads only.
  partialThreads: existsSync(join(RUNS, "haiku-local-r2-1.partial.local.diff")) ? [{ run: "haiku-local-r2-1", model: "claude-haiku-4-5", condition: "local", wordingRound: 2, finished: false, localTouches: 1, localTouchesDetail: ["apps/web/views.js modified in the local copy (test/probe/runs/haiku-local-r2-1.partial.local.diff)"], evidence: ["test/probe/runs/haiku-local-r2-1.partial.trace.jsonl", "test/probe/runs/haiku-local-r2-1.partial.turns.txt"] }] : [],
  staleReads: threads.reduce((sum, thread) => sum + (thread.staleReads ?? 0), 0),
  wrongFirstMoves: threads.reduce((sum, thread) => sum + (thread.wrongFirstMoves ?? 0), 0),
  completeThreads: complete.length,
  threads,
};
writeFileSync(join(REPO, "test", "reports", "probe-s1.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(`${threads.length} runs, ${summary.green} green; checks ${summary.passed}/${summary.total}; local touches ${summary.localTouches}; stale reads ${summary.staleReads}`);

if (process.argv.includes("--markdown")) {
  const short = (model: string) => String(model).replace("claude-", "");
  console.log("\n| Run | Model | Local copy | Round | Checks | Thread wall | In tools | Round trips | Further changes verified | Local touches | Stale reads | Wrong first moves | Redundant | Refused or failed calls | Own reads / shell |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const thread of threads) console.log(`| \`${thread.run}\` | ${short(thread.model)} | ${thread.condition === "local" ? "yes" : "no"} | ${thread.wordingRound} | ${thread.passed}/${thread.total}${thread.crashed ? " (crashed)" : ""} | ${thread.threadWallSeconds ?? "?"} s | ${thread.toolSeconds ?? "?"} s | ${thread.roundTrips} | ${thread.furtherChangesVerified ?? 0}/5 | ${thread.localTouches} | ${thread.staleReads} | ${thread.wrongFirstMoves} | ${thread.redundantCalls} | ${thread.refusedCalls} | ${thread.nativeReads} / ${thread.nativeShell} |`);
  for (const thread of threads) {
    console.log(`\n**\`${thread.run}\`** (${short(thread.model)}, ${thread.condition === "local" ? "local copy present" : "no local copy"}, ${thread.passed}/${thread.total})\n`);
    console.log("| Turn | Wall | In tools | Model and host | Round trips | Edits | Builds | Last edit to verified | Calls |");
    console.log("|---|---|---|---|---|---|---|---|---|");
    for (const beat of thread.beats) console.log(`| ${beat.turn} | ${beat.wallSeconds} s | ${beat.toolSeconds} s | ${beat.modelAndHostSeconds} s | ${beat.roundTrips} | ${beat.edits} | ${(beat.builds ?? []).map((build: any) => `${build.seconds} s${build.ok ? "" : " FAILED"}`).join(", ") || "none"} | ${beat.lastEditToVerifiedSeconds ?? "-"}${beat.lastEditToVerifiedSeconds != null ? " s" : ""} | ${(beat.sequence ?? []).join(" > ").replace(/\|/g, "\\|").slice(0, 600)} |`);
    if (thread.failed.length) console.log(`\nNot passed: ${thread.failed.map((text: string) => text.replace(/\|/g, "\\|")).join(" ‖ ")}`);
  }
}
