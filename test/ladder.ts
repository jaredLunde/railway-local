import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO, REPORTS, TRACKER, capture, duration, mtime, parseLog, readJson, rel, trackerRungs, writeJson, fromHarnessReport, fromT3Report } from "./ladder/lib.ts";
import type { Check, Status, SuiteResult } from "./ladder/lib.ts";
import { BOARDS, RUNGS, SUITES, SUPPORTING } from "./ladder/rungs.ts";
import type { Part, Suite } from "./ladder/rungs.ts";

// The proof ladder: one command, one report.
//
//   node --experimental-strip-types test/ladder.ts [--only 0,3,6] [--suites raildev,story] [--from-reports] [--skip-slow] [--pass-since <ISO time>]
//
// Each rung of docs/ubersandbox-scope.md's ladder is an adapter over a suite
// that already exists. The ladder runs the suite (or, with --from-reports,
// reads the report its last run left), turns its output into checks, and
// writes test/reports/ladder.json. A suite that does not exist yet makes its
// rung `not-built`; it is never skipped silently.
//
//   --only <rung,…>   run only these rungs' suites; every other rung is ingested from its last report
//   --from-reports    run nothing; ingest every suite's latest report
//   --skip-slow       do not run suites that start sandboxes, VMs or agent threads; ingest those
//   --suites <id,…>   run exactly these suites (those the ladder can start); every other suite is ingested
//   --pass-since <t>  a verification pass made of several runs began at <t>: a suite whose report says it ran at or after
//                     <t> is marked "live in this pass" (run by this ladder, by an earlier ladder run, or directly);
//                     everything older is "ingested", with its report's own time. Without it, only what this run executed is live.
//
// Besides the rungs, the report carries the storyboards (BOARDS in test/ladder/rungs.ts): full jobs, each backed by suites.
//
// Environment for the suites that run in the monorepo:
//   LADDER_MONOREPO (or RLOCAL_RAILDEV_ROOT)   the checkout; default ~/Code/monorepo
//   RAILDEV_VALIDATION_USER_EMAIL              your raildev dev user, for the Backboard validators
//   LADDER_FACTORYVM_IMAGE, LADDER_FACTORYVM_STACKER [, _REGION, _OTHER_REGION]   for the Go e2e
//
// Exit code 1 if any rung or board failed. Tokens are never printed or stored.

const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const fromReports = args.includes("--from-reports");
const skipSlow = args.includes("--skip-slow");
const only = option("only")
  ?.split(",")
  .map(value => Number(value.trim()))
  .filter(Number.isFinite);
const onlySuites = option("suites")
  ?.split(",")
  .map(value => value.trim())
  .filter(Boolean);
const passSince = option("pass-since");
const VALUED = ["--only", "--suites", "--pass-since"];
const unknown = args.filter((arg, index) => arg.startsWith("--") && !["--from-reports", "--skip-slow", ...VALUED].includes(arg) && !VALUED.includes(args[index - 1] ?? ""));
const strangers = (onlySuites ?? []).filter(id => !SUITES.some(suite => suite.id === id));
if (unknown.length || strangers.length || (passSince !== undefined && !Number.isFinite(Date.parse(passSince)))) {
  console.error(`${unknown.length ? `unknown option ${unknown.join(", ")}` : strangers.length ? `unknown suite ${strangers.join(", ")}` : `--pass-since needs an ISO time, got ${passSince}`}\nusage: test/ladder.ts [--only <rung,…>] [--suites <id,…>] [--from-reports] [--skip-slow] [--pass-since <ISO time>]`);
  process.exit(2);
}

mkdirSync(REPORTS, { recursive: true });

/** Group of a check about the suite as a whole (it exited non-zero, wrote no report), not one of its assertions. */
const SUITE_LEVEL = "the suite itself";

const base = (suite: Suite): SuiteResult => {
  const invocation = suite.invocation?.();
  const suiteFile = suite.suiteFiles.find(existsSync) ?? suite.suiteFiles[0]!;
  return {
    id: suite.id,
    title: suite.title,
    suiteFile: rel(suiteFile),
    status: "not-run",
    mode: "none",
    via: "",
    reason: "",
    command: invocation?.display ?? suite.manual ?? "",
    cwd: invocation ? rel(invocation.cwd) : "",
    report: rel(suite.reports.find(existsSync) ?? suite.reports[0]!),
    ranAt: "",
    durationMs: null,
    attempts: 0,
    checks: [],
    screenshots: [],
  };
};

/** Reads whatever the suite's last run left behind. */
function ingest(suite: Suite): SuiteResult {
  const result = base(suite);
  const built = suite.suiteFiles.some(existsSync);
  const report = suite.reports.find(existsSync);
  if (!report) {
    result.status = built ? "not-run" : "not-built";
    result.reason = built ? `no report yet at ${rel(suite.reports[0]!)}` : `no suite at ${suite.suiteFiles.map(rel).join(" or ")}`;
    return result;
  }
  result.mode = "ingested";
  if (suite.kind === "log" || suite.kind === "status") {
    const text = readFileSync(report, "utf8");
    const parsed = parseLog(text);
    result.checks = parsed.checks;
    if (suite.kind === "status") {
      // One JSON object on stdout: { healthy, checks: { "what": "observed" } }. `healthy` is the suite's own verdict.
      const attempt = text.slice(text.lastIndexOf("# ladder begin"));
      let status: { healthy?: boolean; checks?: Record<string, string> } | undefined;
      try {
        status = JSON.parse(attempt.slice(attempt.indexOf("\n{\n") + 1, attempt.lastIndexOf("\n}\n") + 2));
      } catch {
        status = undefined;
      }
      const looksBad = (observed: string) => /^(NO\b|DIFFERS|not |none|no domain|FAILED|CRASHED|REMOVED|[45]\d\d$)/.test(observed);
      result.checks = Object.entries(status?.checks ?? {}).map(([name, observed]) => ({
        group: name.split(" ")[0] === "deployment" ? "deployments" : name.split(" ")[0] === "volume" ? "volumes" : "the running project",
        name,
        ok: status?.healthy === true || !looksBad(String(observed)),
        detail: `${observed}${status?.healthy === true && looksBad(String(observed)) ? " (outside the fixture's own health rule)" : ""}`,
      }));
      if (status) result.checks.push({ group: "verdict", name: "the fixture's own verdict is healthy", ok: status.healthy === true, detail: `healthy: ${status.healthy}` });
      parsed.verdict = status?.healthy === true ? "pass" : status ? "fail" : "none";
    }
    result.ranAt = parsed.footer.finishedAt ?? parsed.header.startedAt ?? mtime(report);
    result.durationMs = parsed.footer.durationMs ? Number(parsed.footer.durationMs) : null;
    result.attempts = Number(parsed.header.attempt ?? 1);
    result.via = parsed.header.suite ? "ladder" : "direct";
    const exit = parsed.footer.exit === undefined ? null : Number(parsed.footer.exit);
    if (parsed.verdict !== "pass" || exit !== 0) {
      // Every assertion may have passed and the suite still not be clean (a cleanup that threw, a timeout): that is a failure of the suite, shown beside the checks.
      if (!parsed.checks.some(check => !check.ok)) {
        result.checks.push({
          group: SUITE_LEVEL,
          name: "the suite exited 0 and printed its closing verdict",
          ok: false,
          detail: exit === null ? "the log has no closing line: the run was interrupted" : `exit ${exit}, no closing verdict${parsed.lastError ? `: ${parsed.lastError}` : ""}; full output in ${rel(report)}`,
        });
      }
    }
  } else {
    const json = readJson(report);
    if (!json) {
      result.status = "failed";
      result.reason = `${rel(report)} is not valid JSON`;
      result.checks = [{ group: SUITE_LEVEL, name: "the report is readable", ok: false, detail: result.reason }];
      return result;
    }
    const parsed = Array.isArray(json.checks) && json.checks.some((check: any) => "result" in check) ? fromT3Report(json) : fromHarnessReport(json);
    if (!json.startedAt && !json.finishedAt && typeof json.at === "string") parsed.ranAt = json.at;
    Object.assign(result, parsed);
    if (!result.ranAt) result.ranAt = mtime(report);
    // A ladder run of this suite leaves ladder-<suite>.log; if it closed just after the report was written, the report is that run's.
    const log = join(REPORTS, `ladder-${suite.id}.log`);
    const own = existsSync(log) ? parseLog(readFileSync(log, "utf8")) : undefined;
    const closed = Date.parse(own?.footer.finishedAt ?? "");
    const written = Date.parse(mtime(report));
    result.via = Number.isFinite(closed) && closed >= written && closed - written < 5 * 60_000 ? "ladder" : "direct";
    if (result.via === "ladder") result.attempts = Number(own!.header.attempt ?? 1);
  }
  // Paths under the home directory are shown as ~: the report is published.
  result.checks = result.checks.map(check => ({ ...check, name: check.name.replaceAll(homedir(), "~"), detail: check.detail.replaceAll(homedir(), "~") }));
  const failed = result.checks.filter(check => !check.ok).length;
  result.status = failed || result.checks.length === 0 ? "failed" : "proven";
  if (result.checks.length === 0) result.reason = "the report holds no checks";
  return result;
}

/** Runs the suite the way its owner documented, then reads what it left. */
async function execute(suite: Suite): Promise<SuiteResult> {
  if (!suite.suiteFiles.some(existsSync) || !suite.invocation) return ingest(suite);
  const invocation = suite.invocation();
  if (invocation.missing) {
    const previous = ingest(suite);
    previous.reason = `not run now: ${invocation.missing}${previous.mode === "ingested" ? "; showing the last report" : ""}`;
    return previous;
  }
  const log = suite.kind === "json" ? join(REPORTS, `ladder-${suite.id}.log`) : suite.reports[0]!;
  writeFileSync(log, "");
  let attempts = 0;
  let last = { exit: 1, ms: 0 };
  while (attempts < (suite.retry ? 2 : 1)) {
    attempts++;
    const startedAt = new Date().toISOString();
    console.log(`    $ ${invocation.display}${attempts > 1 ? "   (second attempt)" : ""}`);
    const quiet = suite.kind === "status";
    appendFileSync(log, `# ladder begin suite=${suite.id} attempt=${attempts} startedAt=${startedAt}\n# $ ${invocation.display}\n`);
    const ran = await capture(invocation.command, invocation.args, { cwd: invocation.cwd, env: invocation.env, timeoutMs: suite.timeoutMs, quiet });
    appendFileSync(log, `${ran.text.replace(/\n*$/, "\n")}# ladder end exit=${ran.exit} durationMs=${Math.round(ran.ms)} finishedAt=${new Date().toISOString()}\n`);
    last = ran;
    if (ran.exit === 0) break;
  }
  const result = ingest(suite);
  result.mode = "executed";
  result.attempts = attempts;
  if (suite.kind === "json") {
    // The suite's own report is the evidence; make sure it is this run's, not a stale one.
    const report = suite.reports.find(existsSync);
    const fresh = report && Date.parse(mtime(report)) >= Date.now() - last.ms - 5_000;
    if (!fresh) {
      result.status = "failed";
      result.checks = [{ group: SUITE_LEVEL, name: "the suite wrote its report", ok: false, detail: `exit ${last.exit}; no fresh report at ${rel(suite.reports[0]!)}; output in ${rel(log)}` }];
    } else if (last.exit !== 0 && result.status === "proven") {
      result.status = "failed";
      result.checks.push({ group: SUITE_LEVEL, name: "the suite exited 0", ok: false, detail: `exit ${last.exit}; output in ${rel(log)}` });
    }
  }
  return result;
}

const tracker = trackerRungs();
const results = new Map<string, SuiteResult>();
// With --suites, exactly those run. Otherwise a rung's suites run (all rungs, or those of --only); a storyboard's suites are only ever run by name.
const wanted = (rung: number | string, suite: Suite) => !fromReports && (onlySuites ? onlySuites.includes(suite.id) : typeof rung === "number" && (!only || only.includes(rung)));

console.log(`proof ladder${fromReports ? " (from reports: nothing is run)" : skipSlow ? " (--skip-slow: slow suites are ingested)" : ""}`);
for (const spec of [...RUNGS, ...BOARDS]) {
  for (const part of spec.parts) {
    if (results.has(part.suite)) continue;
    const suite = SUITES.find(candidate => candidate.id === part.suite);
    if (!suite) throw new Error(`${typeof spec.id === "number" ? "rung" : "board"} ${spec.id} names an unknown suite ${part.suite}`);
    const run = wanted(spec.id, suite) && !(skipSlow && suite.slow);
    if (run && suite.suiteFiles.some(existsSync) && suite.invocation) console.log(`\n  ${typeof spec.id === "number" ? "rung" : "board"} ${spec.id}: running ${suite.id}`);
    results.set(suite.id, run ? await execute(suite) : ingest(suite));
  }
}
const unplaced = SUITES.filter(suite => !results.has(suite.id));
if (unplaced.length) throw new Error(`suite(s) ${unplaced.map(suite => suite.id).join(", ")} stand behind no rung and no board: they would be left off the report`);

/** Live in this pass: this run executed it, or its own report says it ran at or after --pass-since. */
const since = passSince === undefined ? Number.NaN : Date.parse(passSince);
const liveNow = (suite: SuiteResult) => suite.mode === "executed" || (suite.mode === "ingested" && Number.isFinite(since) && Date.parse(suite.ranAt) >= since);

const shotFiles = existsSync(join(REPO, "docs", "shots")) ? readdirSync(join(REPO, "docs", "shots")).sort() : [];

function assemble(specParts: Part[]) {
  const parts = specParts.map(part => {
    const suite = results.get(part.suite)!;
    const own: Check[] = part.pick ? suite.checks.filter(check => check.group !== SUITE_LEVEL && part.pick!(check)) : suite.checks.filter(check => check.group !== SUITE_LEVEL);
    // A suite-level failure counts against every part the suite has checks for: a rung is not proven by a run that did not end clean.
    const suiteLevel = suite.checks.filter(check => check.group === SUITE_LEVEL);
    const checks: Check[] = own.length || !part.absent ? [...own, ...suiteLevel] : own;
    const failed = checks.filter(check => !check.ok);
    let status: Exclude<Status, "partial">;
    let reason = suite.reason;
    if (suite.status === "not-built" || suite.status === "not-run") status = suite.status;
    else if (!own.length && part.absent) status = "not-built";
    else if (failed.length) status = "failed";
    else if (checks.length) status = "proven";
    else if (suite.status === "failed") {
      status = "failed";
      reason = `the suite failed before reaching this part (${suite.checks.filter(check => !check.ok)[0]?.name ?? "no checks"})`;
    } else {
      status = "not-built";
      reason = part.absent ?? "the suite has no checks for this part yet";
    }
    if (status === "not-built" && part.absent) reason = part.absent;
    if (status === "failed" && own.length && own.every(check => check.ok)) reason = `all ${own.length} assertions behind this part passed, but the suite did not end clean: ${suiteLevel[0]?.detail ?? ""}`;
    // "suite": every assertion behind this part passed and only the suite's own exit was unclean. "assertion": a check failed.
    const failure = status !== "failed" ? ("" as const) : own.length && own.every(check => check.ok) ? ("suite" as const) : ("assertion" as const);
    return {
      title: part.title,
      failure,
      suite: suite.id,
      suiteTitle: suite.title,
      status,
      mode: status === "not-built" ? ("none" as const) : suite.mode,
      via: status === "not-built" ? ("" as const) : suite.via,
      live: status !== "not-built" && liveNow(suite),
      reason,
      passed: checks.length - failed.length,
      total: checks.length,
      ranAt: status === "not-built" ? "" : suite.ranAt,
      durationMs: status === "not-built" ? null : suite.durationMs,
      attempts: suite.attempts,
      command: suite.command,
      suiteFile: suite.suiteFile,
      report: status === "not-built" || suite.mode === "none" ? "" : suite.report,
      checks,
    };
  });
  const states = parts.map(part => part.status);
  const status: Status = states.includes("failed")
    ? "failed"
    : states.every(state => state === "proven")
      ? "proven"
      : states.includes("proven")
        ? "partial"
        : states.every(state => state === "not-built")
          ? "not-built"
          : "not-run";
  const ran = parts.map(part => part.ranAt).filter(Boolean).sort();
  const modes = parts.filter(part => part.mode !== "none");
  return {
    status,
    failure: status !== "failed" ? ("" as const) : parts.filter(part => part.status === "failed").every(part => part.failure === "suite") ? ("suite" as const) : ("assertion" as const),
    passed: parts.reduce((sum, part) => sum + part.passed, 0),
    total: parts.reduce((sum, part) => sum + part.total, 0),
    executed: parts.some(part => part.mode === "executed"),
    /** "live": every part with a result ran in this pass. "ingested": none did. "mixed": some did. */
    how: !modes.length ? ("" as const) : modes.every(part => part.live) ? ("live" as const) : modes.some(part => part.live) ? ("mixed" as const) : ("ingested" as const),
    ranAt: ran.at(-1) ?? "",
    oldestRanAt: ran[0] ?? "",
    durationMs: [...new Set(parts.filter(part => part.durationMs !== null).map(part => part.suite))].reduce((sum, id) => sum + (results.get(id)!.durationMs ?? 0), 0) || null,
    parts,
  };
}

const rungs = RUNGS.map(spec => {
  const stated = tracker.find(rung => rung.id === spec.id);
  const built = assemble(spec.parts);
  const { parts } = built;
  const screenshots = [...new Set([...parts.flatMap(part => (part.status === "not-built" ? [] : results.get(part.suite)!.screenshots)), ...shotFiles.filter(file => spec.shots.some(pattern => pattern.test(file))).map(file => `docs/shots/${file}`)])].filter(file =>
    existsSync(join(REPO, file)),
  );
  return {
    id: spec.id,
    label: stated?.label ?? String(spec.id),
    claim: stated?.claim ?? "",
    ...built,
    tracker: { status: stated?.trackerStatus ?? "", evidence: stated?.trackerEvidence ?? "" },
    screenshots,
  };
});

// The storyboards: the job is the tracker's own wording (section N's table) when it has a row for the board.
const jobs = new Map<string, string>();
for (const line of readFileSync(TRACKER, "utf8").split("\n")) {
  const row = /^\| (S\d+) \| "([^"|]+)" \|/.exec(line);
  if (row && !jobs.has(row[1]!)) jobs.set(row[1]!, row[2]!);
}
const boards = BOARDS.map(spec => ({ id: spec.id, job: jobs.get(spec.id) ?? spec.title, ...assemble(spec.parts) }));
const missing = tracker.filter(stated => !RUNGS.some(spec => spec.id === stated.id));
if (missing.length) console.log(`\n  note: the tracker lists rung(s) ${missing.map(rung => rung.id).join(", ")} that test/ladder/rungs.ts does not know`);

// Reports that stand beside the ladder: the proof of rlocal itself and the skill work, plus anything new in test/reports.
const claimed = new Set([...SUITES.flatMap(suite => suite.reports.map(file => file.split("/").pop()!)), ...SUPPORTING.map(entry => entry.file), "ladder.json", "summary.json", "mutation.json"]);
const strays = readdirSync(REPORTS).filter(file => file.endsWith(".json") && !claimed.has(file));
const supporting = [...SUPPORTING, ...strays.map(file => ({ file, what: "a report that stands behind no rung and no storyboard" }))]
  .filter(entry => existsSync(join(REPORTS, entry.file)))
  .map(entry => {
    const json = readJson(join(REPORTS, entry.file)) ?? {};
    // Only checks that carry a verdict are counted one by one; a list of names beside its own totals (the Go e2e's report) is read through those totals.
    const listed: any[] = Array.isArray(json.checks) ? json.checks : [];
    const checks: any[] = listed.some(check => "ok" in check || "result" in check) ? listed : [];
    // An earlier run of a suite whose current report stands behind a rung or a board: kept on disk, superseded.
    const earlier = /^(.+?)-run-?[0-9a-z]+\.json$/.exec(entry.file);
    const superseded = Boolean(earlier && SUITES.some(suite => suite.reports.some(file => file.endsWith(`/${earlier[1]}.json`))));
    // A report with no checks and no counts is a record of what happened (its own verdict in words), not a pass or a failure.
    const counted = checks.length > 0 || typeof json.caught === "number" || typeof json.passed === "number" || typeof json.failed === "number" || json.passed === false || json.result === "FAIL" || json.result === "PASS";
    // A check its harness marks `required: false` is an observation: it is listed, but does not fail the report.
    const ok = (check: any) => check.ok === true || check.result === "PASS" || check.required === false;
    const passed = checks.length ? checks.filter(ok).length : typeof json.caught === "number" ? json.caught : Number(json.passed === true ? 0 : (json.passed ?? 0));
    // The Go e2e writes `failed` as a sentence when a section failed.
    const failedCount = typeof json.failed === "number" ? json.failed : typeof json.failed === "string" && json.failed ? 1 : 0;
    const failed = checks.length ? checks.filter(check => !ok(check)).length : typeof json.survived === "number" ? json.survived : failedCount;
    const verdictFailed = failed > 0 || json.passed === false || json.result === "FAIL";
    return {
      report: `test/reports/${entry.file}`,
      what: entry.what,
      superseded,
      status: !counted ? ("not-run" as const) : verdictFailed ? ("failed" as const) : ("proven" as const),
      passed,
      total: passed + failed,
      ranAt: String(json.finishedAt ?? json.startedAt ?? mtime(join(REPORTS, entry.file))),
      failures: checks.length ? checks.filter(check => !ok(check)).map(check => ({ name: String(check.name), detail: String(check.detail ?? "") })) : typeof json.failed === "string" && json.failed ? [{ name: "the run's own verdict", detail: json.failed }] : [],
      observations: checks.filter(check => check.required === false && check.ok !== true && check.result !== "PASS").map(check => ({ name: String(check.name), detail: String(check.detail ?? "") })),
      note: typeof json.note === "string" ? json.note : !counted && typeof json.verdict === "string" ? `No checks; its own verdict: ${json.verdict}` : "",
    };
  });

const count = (status: Status) => rungs.filter(rung => rung.status === status).length;
const ladder = {
  generatedAt: new Date().toISOString(),
  command: `node --experimental-strip-types test/ladder.ts${args.length ? ` ${args.join(" ")}` : ""}`,
  mode: { fromReports, skipSlow, only: only ?? null, suites: onlySuites ?? null },
  /** The verification pass this report closes: suites that ran at or after `since` are live, the rest are ingested from older reports. */
  pass: { since: Number.isFinite(since) ? new Date(since).toISOString() : "", live: [...results.values()].filter(liveNow).map(suite => suite.id), ingested: [...results.values()].filter(suite => suite.mode !== "none" && !liveNow(suite)).map(suite => suite.id) },
  tracker: { file: rel(TRACKER), modifiedAt: mtime(TRACKER) },
  summary: {
    rungs: rungs.length,
    proven: count("proven"),
    partial: count("partial"),
    failed: count("failed"),
    failedUnclean: rungs.filter(rung => rung.failure === "suite").length,
    notRun: count("not-run"),
    notBuilt: count("not-built"),
    boards: boards.length,
    boardsProven: boards.filter(board => board.status === "proven").length,
    boardsFailed: boards.filter(board => board.status === "failed").length,
    checksPassed: [...results.values()].reduce((sum, suite) => sum + suite.checks.filter(check => check.ok).length, 0),
    checksTotal: [...results.values()].reduce((sum, suite) => sum + suite.checks.length, 0),
  },
  rungs,
  boards,
  suites: [...results.values()].map(suite => ({ ...suite, live: liveNow(suite), passed: suite.checks.filter(check => check.ok).length, total: suite.checks.length, checks: undefined })),
  supporting,
};
const file = join(REPORTS, "ladder.json");
writeJson(file, ladder);

const mark: Record<Status, string> = { proven: "✓", partial: "◐", failed: "✗", "not-run": "·", "not-built": "○" };
console.log("");
for (const rung of [...rungs.map(rung => ({ ...rung, name: `rung ${rung.id}`, words: rung.claim })), ...boards.map(board => ({ ...board, name: `board ${board.id}`.padEnd(8), words: board.job }))]) {
  console.log(`  ${mark[rung.status]}  ${rung.name}  ${(rung.failure === "suite" ? "unclean" : rung.status).padEnd(9)}  ${String(rung.total ? `${rung.passed}/${rung.total}` : "").padEnd(7)}  ${rung.how.padEnd(8)}  ${rung.words.slice(0, 80)}`);
  for (const part of rung.parts) {
    if (rung.parts.length > 1 || part.status !== "proven") console.log(`        ${mark[part.status]} ${(part.failure === "suite" ? "unclean" : part.status).padEnd(9)} ${String(part.total ? `${part.passed}/${part.total}` : "").padEnd(7)} ${(part.mode === "none" ? "" : part.live ? "live" : "ingested").padEnd(8)} ${part.ranAt.slice(0, 16).padEnd(16)} ${part.suite.padEnd(17)} ${part.title.slice(0, 60)}${part.reason && part.status !== "proven" ? `\n            ${part.reason}` : ""}`);
    for (const check of part.checks.filter(check => !check.ok)) console.log(`            ✗ ${check.group && !check.name.startsWith(check.group) ? `${check.group}: ` : ""}${check.name}  ${check.detail.slice(0, 200)}`);
  }
}
const took = [...results.values()].filter(suite => suite.mode === "executed").reduce((sum, suite) => sum + (suite.durationMs ?? 0), 0);
console.log(
  `\n${ladder.summary.proven} of ${rungs.length} rungs proven, ${ladder.summary.partial} partly, ${ladder.summary.failed} failed${ladder.summary.failedUnclean ? ` (${ladder.summary.failedUnclean} of them "unclean": every assertion passed, the suite did not exit 0)` : ""}, ${ladder.summary.notRun} not run, ${ladder.summary.notBuilt} not built; ${ladder.summary.boardsProven} of ${boards.length} boards proven, ${ladder.summary.boardsFailed} failed; ${ladder.summary.checksPassed}/${ladder.summary.checksTotal} checks${took ? `; suites run now took ${duration(took)}` : ""}  (${rel(file)})`,
);
process.exit(ladder.summary.failed || ladder.summary.boardsFailed ? 1 : 0);
