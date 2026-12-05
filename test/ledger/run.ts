import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { LEDGER_MD, LOCK, LOG, isSuperseded, supersededBy, definitionOf, describe, evaluate, firstFailing, head, loadLedger, lockIds, render, totals, validate } from "./lib.ts";
import type { Run } from "./lib.ts";

// The ledger, computed.
//
//   npm run ledger                  run every check; print the table; rewrite docs/LEDGER.md; append changes to
//                                   docs/ledger-log.jsonl; exit 1 while any row that is not the owner's is red
//   npm run ledger -- --row A8      one row: each check, its result and its output (writes nothing)
//   npm run ledger -- --fast        cheap checks only (no tests, no commands); writes nothing
//   npm run ledger -- --no-write    every check, table only
//
// Rows and checks are in docs/ledger.json. This program never changes anything but its own three files
// (docs/LEDGER.md, docs/ledger-log.jsonl, docs/ledger.rows.lock); a `command` check is refused unless it is read-only.

const args = process.argv.slice(2);
const option = (name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = option("--row")?.split(",").map(id => id.trim()).filter(Boolean);
const fast = args.includes("--fast");
const write = !fast && !only && !args.includes("--no-write");

const ledger = loadLedger();
const problems = validate(ledger);
if (problems.length) {
  console.error(`docs/ledger.json is not valid:\n${problems.map(problem => `  ${problem}`).join("\n")}`);
  process.exit(2);
}
const unknown = (only ?? []).filter(id => !ledger.rows.some(row => row.id === id));
if (unknown.length) {
  console.error(`no row ${unknown.join(", ")}`);
  process.exit(2);
}

const at = new Date();
const here = head();
const rows = await evaluate(ledger, { fast, only, now: at });
const run: Run = { at: at.toISOString().replace(/\.\d+Z$/, "Z"), commit: here.commit, branch: here.branch, dirty: here.dirty, rows };

if (only) {
  for (const id of only) {
    const row = ledger.rows.find(item => item.id === id)!;
    const result = rows[id]!;
    console.log(`\n${row.id}  ${row.statement}`);
    if (row.evidence) console.log(`evidence required: ${row.evidence}`);
    console.log(`status: ${isSuperseded(row) ? `superseded by ${supersededBy(row).join(", ")}` : result.status}  (commit ${run.commit}${run.dirty ? `, ${run.dirty} uncommitted file(s)` : ""}, ${run.at})\n`);
    row.checks.forEach((check, index) => {
      const outcome = result.checks[index];
      console.log(`  ${row.id}.${index + 1}  ${(outcome?.result ?? "not run").toUpperCase().padEnd(8)}${describe(check)}`);
      if (outcome) console.log(`            → ${outcome.why}`);
    });
  }
  console.log("");
  process.exit(only.some(id => rows[id]!.status === "failing" || rows[id]!.status === "not re-run") ? 1 : 0);
}

// ---- the table ----------------------------------------------------------------------------------------------------------------

const width = Math.max(100, Math.min(process.stdout.columns ?? 160, 200));
console.log(`\nLedger at commit ${run.commit} (${run.branch}${run.dirty ? `, ${run.dirty} uncommitted file(s)` : ", clean"}), ${run.at}${fast ? "  [fast: tests and commands not re-run]" : ""}\n`);
console.log(`${"row".padEnd(5)}${"status".padEnd(18)}first failing check`);
for (const row of ledger.rows) {
  const result = rows[row.id]!;
  const first = firstFailing(row, result);
  const status = isSuperseded(row) ? `superseded → ${supersededBy(row).join(", ")}` : result.status;
  const why = result.status === "verified" || isSuperseded(row) ? "" : first ? `${row.id}.${first.index + 1} ${first.check.kind}: ${first.why}` : "";
  const line = `${row.id.padEnd(5)}${status.padEnd(18)}${why}`;
  console.log(line.length > width ? `${line.slice(0, width - 1)}…` : line);
}
console.log("");
const sum = totals(ledger, run);
for (const item of sum) console.log(`${`${item.section.id}. ${item.section.title}`.padEnd(52).slice(0, 52)} ${String(item.verified).padStart(2)} verified  ${String(item.failing).padStart(2)} failing  ${String(item.waiting).padStart(2)} waiting on owner  ${String(item.uncheckable).padStart(2)} not checkable  (of ${item.rows})`);
const failing = sum.reduce((total, item) => total + item.failing, 0);
const verified = sum.reduce((total, item) => total + item.verified, 0);
const waiting = sum.reduce((total, item) => total + item.waiting, 0);
const uncheckable = sum.reduce((total, item) => total + item.uncheckable, 0);
console.log(`\n${verified} verified, ${failing} failing, ${waiting} waiting on owner, ${uncheckable} not checkable, of ${ledger.rows.length} rows. One row in full: npm run ledger -- --row <id>\n`);

// ---- the files -----------------------------------------------------------------------------------------------------------------

if (write) {
  writeFileSync(LEDGER_MD, render(ledger, run));

  // The lock only grows.
  const locked = existsSync(LOCK) ? lockIds(readFileSync(LOCK, "utf8")) : [];
  const fresh = ledger.rows.map(row => row.id).filter(id => !locked.includes(id));
  if (!existsSync(LOCK)) writeFileSync(LOCK, "# Every ledger row id ever created. Lines are only added. test/ledger.test.ts fails if an id listed here, now or in any\n# commit, is missing from docs/ledger.json. A row that was wrong is marked supersededBy there; it is not removed.\n");
  if (fresh.length) appendFileSync(LOCK, `${fresh.join("\n")}\n`);

  // The log gets a line when a row's result, its first failing check, or its definition changes.
  const last = new Map<string, any>();
  if (existsSync(LOG)) {
    for (const line of readFileSync(LOG, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        last.set(entry.row, entry);
      } catch {
        // a damaged line is left alone; the next result for that row is logged again
      }
    }
  }
  const lines: string[] = [];
  for (const row of ledger.rows) {
    const result = rows[row.id]!;
    const first = firstFailing(row, result);
    const entry = {
      at: run.at,
      commit: run.commit,
      dirty: run.dirty,
      row: row.id,
      result: isSuperseded(row) ? `superseded by ${supersededBy(row).join(", ")}` : result.status,
      ...(first && !isSuperseded(row) ? { check: `${row.id}.${first.index + 1}`, why: first.why } : {}),
      definition: definitionOf(row),
    };
    const before = last.get(row.id);
    if (!before || before.result !== entry.result || before.check !== (entry as any).check || before.definition !== entry.definition) lines.push(JSON.stringify(entry));
  }
  if (lines.length) appendFileSync(LOG, `${lines.join("\n")}\n`);
  console.log(`wrote docs/LEDGER.md${lines.length ? `; ${lines.length} change(s) appended to docs/ledger-log.jsonl` : "; no row changed"}${fresh.length ? `; ${fresh.length} new id(s) locked` : ""}\n`);
}

process.exit(failing > 0 ? 1 : 0);
