// Builds docs/status/index.html: one page that says where the project stands.
// Run: node --experimental-strip-types docs/status/build.ts
// Reads only files in this repository and `git`. No network, nothing on raildev.
// Every figure on the page is read from a file at build time. A figure that is typed here (the
// speed table's wording) is printed only if the source file still contains it.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const at = (p: string) => join(root, p);
const has = (p: string) => existsSync(at(p));
const text = (p: string) => (has(p) ? readFileSync(at(p), "utf8") : "");
const flat = (p: string) => text(p).replace(/\s+/g, " ");
const json = (p: string): any => {
  try {
    return JSON.parse(text(p));
  } catch {
    return null;
  }
};
const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).trim();
  } catch {
    return "";
  }
};
const esc = (s: unknown) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const utc = (iso: string | undefined | null) => {
  if (!iso) return "no record";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "no record" : d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
};
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const num = (n: number) => n.toLocaleString("en-US");
const secs = (ms: number) => (ms / 1000).toFixed(1);

// ---------------------------------------------------------------- 2. the grid

const JOBS: [string, string][] = [
  ["S1", "Iterate on a change"],
  ["S2", "Verify a migration several ways"],
  ["S3", "Build through failures"],
  ["S4", "Ship"],
  ["S5", "Debug"],
  ["S6", "Review a teammate's branch"],
  ["S7", "Resume earlier work"],
  ["S8", "Run locally with no Railway file"],
  ["S9", "Try several approaches at once"],
];

type Run = {
  file: string;
  started: string | null;
  seconds: number | null;
  threadSeconds: number | null;
  passed: number | null;
  total: number | null;
  result: string;
  commit: string | null;
  film: string | null;
  filmNote: string | null;
  crashed: string | null;
  threads: number | null;
  label: string | null;
  failing: string[];
};

const listedFilms: { file: string; report: string }[] = json("docs/video/films.json")?.films ?? [];

function readRun(file: string): Run | null {
  const j = json(file);
  if (!j || typeof j !== "object") return null;
  // The reports' real shape (read 2026-12-06): result, passed, total, startedAt, durationMs,
  // commit | tree.commit | tree.commitAtUp, film.file | film.path | evidence.film (words),
  // crashed, threads, label, numbers.threadWallSeconds, checks[{name,result}].
  let film: string | null = null;
  let filmNote: string | null = null;
  const f = j.film?.file ?? j.film?.path ?? listedFilms.find((x) => x.report === file)?.file ?? null;
  if (typeof f === "string" && /\.mp4$/.test(f)) {
    if (has(f)) film = f;
    else filmNote = `the report names ${f}, which is not on disk`;
  } else if (typeof j.evidence?.film === "string") filmNote = cut(j.evidence.film.split(";")[0], 80);
  const checks: any[] = Array.isArray(j.checks) ? j.checks : [];
  return {
    file,
    started: j.startedAt ?? null,
    seconds: typeof j.durationMs === "number" ? Math.round(j.durationMs / 1000) : null,
    threadSeconds: typeof j.numbers?.threadWallSeconds === "number" ? j.numbers.threadWallSeconds : null,
    passed: typeof j.passed === "number" ? j.passed : null,
    total: typeof j.total === "number" ? j.total : null,
    result: String(j.result ?? ""),
    commit: j.commit ?? j.tree?.commit ?? j.tree?.commitAtUp ?? null,
    film,
    filmNote,
    crashed: typeof j.crashed === "string" ? j.crashed : null,
    threads: typeof j.threads === "number" ? j.threads : null,
    label: typeof j.label === "string" && /baseline/i.test(j.label) ? j.label.split(":")[0] : null,
    failing: checks.filter((c) => !/^pass$/i.test(String(c.result))).map((c) => String(c.name)),
  };
}

type Status = "green" | "passed-no-film" | "not-green" | "failed" | "not-run";
function statusOf(r: Run | undefined): Status {
  if (!r) return "not-run";
  const all = r.passed !== null && r.total !== null && r.passed === r.total;
  if (/^pass/i.test(r.result) && all) return r.film ? "green" : "passed-no-film";
  if (r.crashed || r.threads === 0 || r.result === "failed") return "failed";
  return "not-green";
}
const nOfM = (r: Run) => (r.passed !== null && r.total !== null ? `${r.passed} of ${r.total} checks` : "no count");
const STATUS_WORDS: Record<Status, string> = {
  green: "Green, with film",
  "passed-no-film": "Passed, no film",
  "not-green": "Ran, not green",
  failed: "Failed",
  "not-run": "Not run",
};

const reportFiles = has("test/reports") ? readdirSync(at("test/reports")) : [];
function runsFor(n: number, door: "a" | "b"): Run[] {
  const re = new RegExp(`^s${n}-door-${door}(\\..+)?\\.json$`);
  const seen = new Map<string, Run>();
  for (const name of reportFiles.filter((f) => re.test(f)).sort()) {
    const r = readRun(`test/reports/${name}`);
    if (!r) continue;
    const key = r.started ?? name; // the same run is sometimes kept under two names
    const prev = seen.get(key);
    if (!prev || name.length < prev.file.length - "test/reports/".length) seen.set(key, r);
  }
  return [...seen.values()].sort((x, y) => String(y.started).localeCompare(String(x.started)));
}

const grid = JOBS.map(([id, name], i) => {
  const a = runsFor(i + 1, "a");
  const b = runsFor(i + 1, "b");
  return { id, name, a, b };
});

function cell(runs: Run[], door: string): string {
  const r = runs[0];
  const st = statusOf(r);
  let h = `<div class="cell st-${st}"><div class="door">${door}</div><div class="status"><span class="dot"></span>${STATUS_WORDS[st]}`;
  if (r && st !== "green" && st !== "not-run") h += ` (${esc(nOfM(r))})`;
  if (r && st === "green") h += ` (${esc(nOfM(r))})`;
  h += `</div>`;
  if (!r) return h + `<div class="meta">No report file for this run.</div></div>`;
  const dur = r.seconds !== null ? `${num(r.seconds)} s whole run` : "duration: no record";
  const thr = r.threadSeconds !== null ? `, ${num(r.threadSeconds)} s of agent thread` : "";
  h += `<div class="meta">${esc(utc(r.started))}; ${dur}${thr}</div>`;
  h += `<div class="meta">Ran on commit ${r.commit ? `<code>${esc(r.commit)}</code>` : "no record"}</div>`;
  h += `<div class="meta">Film: ${r.film ? `<code>${esc(r.film)}</code>` : esc(r.filmNote ? `none (${r.filmNote})` : "none")}</div>`;
  if (st !== "green" && (r.crashed || r.failing.length)) {
    const why = r.failing.slice(0, 3).map((s) => `<li>${esc(cut(s, 150))}</li>`).join("");
    const more = r.failing.length > 3 ? `<li>and ${r.failing.length - 3} more</li>` : "";
    h += `<details><summary>What did not pass</summary>${r.crashed ? `<p>${esc(cut(r.crashed, 160))}</p>` : ""}<ul>${why}${more}</ul></details>`;
  }
  if (runs.length > 1) {
    const earlier = runs
      .slice(1)
      .map((e) => `${utc(e.started).slice(11)} ${nOfM(e)}${e.label ? ` (${e.label.toLowerCase()})` : ""}`)
      .join("; ");
    h += `<div class="meta">${runs.length - 1} earlier run${runs.length > 2 ? "s" : ""}: ${esc(earlier)}</div>`;
  }
  h += `<div class="meta src">Report: <code>${esc(r.file)}</code></div>`;
  return h + `</div>`;
}

const tally: Record<Status, number> = { green: 0, "passed-no-film": 0, "not-green": 0, failed: 0, "not-run": 0 };
for (const g of grid) {
  tally[statusOf(g.a[0])]++;
  tally[statusOf(g.b[0])]++;
}

// ---------------------------------------------------------------- 3. speed

// A row is printed with its numbers only if every needle is still in its source file.
type Speed = {
  what: string;
  before: string;
  after: string;
  verdict: string;
  who: string;
  kind: "measured" | "arithmetic";
  src: string;
  needles: [string, string][]; // [file, text that must be in it]
};
const SPEED: Speed[] = [
  {
    what: "An edit inside the sandbox, of a file no service is built from (median of 20)",
    before: "1,568 ms (p95 2,130 ms)",
    after: "16 ms (p95 63 ms)",
    verdict: "Faster",
    who: "Before: the hosted-tools agent's run. After: the daemon's owner, in one small sandbox.",
    kind: "measured",
    src: "docs/speed/loop.md",
    needles: [
      ["docs/speed/loop.md", "| 1,568 ms | 2,130 ms |"],
      ["docs/speed/loop.md", "| 16 ms | 63 ms |"],
    ],
  },
  {
    what: "An edit of a service's own source while that service builds (20 edits, 500 ms apart)",
    before: "median 388 ms, p95 3,620 ms",
    after: "", // filled below if a record exists
    verdict: "",
    who: "The daemon's owner, in one small sandbox.",
    kind: "measured",
    src: "docs/speed/loop.md",
    needles: [["docs/speed/loop.md", "median 388 ms, p95 3,620 ms"]],
  },
  {
    what: "Unseal: time until the sandbox answers that it is open again",
    before: "29.6 s",
    after: "1.2 s",
    verdict: "Faster to answer. The services were not back sooner: a held request passed 41.1 s after it was sent (29.6 s before). One run each, on a loaded machine.",
    who: "The daemon's owner, in one small sandbox.",
    kind: "measured",
    src: "docs/speed/loop.md",
    needles: [
      ["docs/speed/loop.md", "| before | 6.7 s | 6.1 s | 29.6 s |"],
      ["docs/speed/loop.md", "| 1.2 s (`open` 1 ms) |"],
      ["docs/speed/loop.md", "200, 41.1 s after it was sent"],
    ],
  },
  {
    what: "Resume a sandbox by its name, whole command",
    before: "395.3 s (run 12: only exported refs, everything rebuilt); 245.5 s (run 8: from a teardown capture)",
    after: "99.7 s (run 16: from a named save)",
    verdict: "Faster. One sample each, and the three runs are three different cases, so this is not a strict like for like.",
    who: "The client's owner, harness runs 8, 12 and 16.",
    kind: "measured",
    src: "docs/speed/sandbox.md",
    needles: [
      ["docs/speed/sandbox.md", "exit 0 in 395.3 s, everything rebuilt"],
      ["docs/speed/sandbox.md", "exit 0 in 245.5 s"],
      ["docs/speed/sandbox.md", "from that save, whole command | 99.7 |"],
    ],
  },
  {
    what: "Bring-up from another sandbox's automatic template, against the same base from nothing",
    before: "426.5 s from nothing",
    after: "216.6 s from a template",
    verdict: "Faster",
    who: "The client's owner, harness run 14.",
    kind: "measured",
    src: "docs/speed/sandbox.md",
    needles: [["docs/speed/sandbox.md", "exit 0 in 216.6 s against 426.5 s"]],
  },
  {
    what: "Each fork's ready step when it starts nothing itself",
    before: "34.6 to 35.9 s",
    after: "3.3 to 4.6 s, then 1.5 to 1.9 s in run 13",
    verdict: "Faster, but the whole sweep did not get faster (see the sweep row).",
    who: "The client's owner, in its four-fork sweeps.",
    kind: "measured",
    src: "docs/speed/loop.md, docs/decisions.md",
    needles: [
      ["docs/speed/loop.md", "3.3 to 4.6 s per fork against 34.6 to 35.9 s"],
      ["docs/decisions.md", "200 in 1.5 to 1.9 s (was 3.3 to 4.6"],
    ],
  },
  {
    what: "A read through Railway's hosted tools: one exec per call, against one held stream (median of 20)",
    before: "1,797 ms (p95 15,582 ms)",
    after: "945 ms (p95 1,002 ms)",
    verdict: "Faster",
    who: "The hosted-tools agent, on raildev.",
    kind: "measured",
    src: "docs/decisions.md",
    needles: [
      ["docs/decisions.md", "read 1,797 ms exec against 945 ms held"],
      ["docs/decisions.md", "read p95 1,002 ms held against 15,582 ms exec"],
    ],
  },
];

const missing: string[] = [];
const speedRows: string[] = [];
const kindTag = (k: string) => `<span class="tag ${k === "measured" ? "" : "est"}">${k === "measured" ? "Measured" : "Arithmetic, not measured"}</span>`;
function speedRow(what: string, before: string, after: string, verdict: string, who: string, kind: string, src: string) {
  speedRows.push(
    `<tr><th scope="row">${esc(what)}</th><td data-l="Before">${before}</td><td data-l="After">${after}</td><td data-l="Result">${verdict}</td><td data-l="Who measured">${kindTag(kind)} ${esc(who)} <span class="src">Source: <code>${esc(src)}</code></span></td></tr>`,
  );
}
for (const s of SPEED) {
  const gone = s.needles.filter(([f, n]) => !flat(f).includes(n));
  if (gone.length) {
    missing.push(`${s.what}: ${gone.map(([f]) => f).join(", ")} no longer says this`);
    speedRow(s.what, "no record", "no record", "The source no longer carries these figures.", s.who, s.kind, s.src);
    continue;
  }
  let after = esc(s.after);
  let verdict = esc(s.verdict);
  if (s.what.startsWith("An edit of a service's own source")) {
    // Is there an after figure? Look for a later sentence with a p95 beside "while ... builds".
    const m = flat("docs/speed/loop.md").match(/median (\d[\d,]*(?: to \d[\d,]*)?) ms, p95 (\d[\d,]*) ms(?![^.]*3,642)/g);
    const later = (m ?? []).filter((x) => !x.includes("388"));
    if (later.length) {
      after = esc(later[later.length - 1]);
      verdict = "See the source for the conditions.";
    } else {
      after = "no record";
      verdict = "Not cut on record. The source says the remaining cut is making the daemon's Docker calls asynchronous. Commits doing that exist; no after figure is written down yet.";
    }
  }
  speedRow(s.what, esc(s.before), after, verdict, s.who, s.kind, s.src);
}

// Seal by stop against freeze: straight from the report.
const seal = json("test/reports/seal-freeze.json");
{
  const t = seal?.table;
  const d = flat("docs/decisions.md");
  if (t?.sealAnsweredMs?.length === 3 && t.baseServicesBackAfterUnsealMs) {
    const [stop, f1, f2] = t.sealAnsweredMs;
    const back = t.baseServicesBackAfterUnsealMs;
    const range = d.includes("the base's services back 31 to 36 s after the unseal by the stop")
      ? "31 to 36 s (decisions file); the report holds one sample, " + secs(back.stop) + " s"
      : secs(back.stop) + " s";
    speedRow(
      "Seal before a fork: stop the workload, against freeze it",
      `Stop: seal answered in ${secs(stop)} s. The base's services back ${range} after the unseal.`,
      `Freeze: seal answered in ${secs(f1)} s and ${secs(f2)} s. The base's services back ${back.freeze.map((x: number) => secs(x)).join(" s and ")} s after the unseal.`,
      "Faster. Freeze is still behind a switch and is not the default yet.",
      `The daemon's owner, one small sandbox under load (${seal.run?.loadAverage ?? "load: no record"}), one fork at a time.`,
      "measured",
      "test/reports/seal-freeze.json, docs/decisions.md",
    );
  } else {
    missing.push("Seal by stop against freeze: test/reports/seal-freeze.json has no table");
    speedRow("Seal before a fork: stop the workload, against freeze it", "no record", "no record", "", "", "measured", "test/reports/seal-freeze.json");
  }
}

// The four-fork sweep, per run.
type Sweep = { label: string; model: string; s: number; when: string | null; src: string };
const sweeps: Sweep[] = [];
{
  const sb = flat("docs/speed/sandbox.md");
  const reportTime = (v: number) => {
    for (const f of reportFiles.filter((x) => /^workspace.*\.json$/.test(x))) {
      const j = json(`test/reports/${f}`);
      if (j?.timings?.sweepForkS === v) return { when: j.startedAt as string, src: `test/reports/${f}` };
    }
    return { when: null, src: "docs/speed/sandbox.md" };
  };
  let m = sb.match(/\*\*([\d.]+) s, 4 of 4 ready\*\* \(before: ([\d.]+) s median/);
  if (m) {
    sweeps.push({ label: "First model, before its cuts (median)", model: "first", s: Number(m[2]), when: null, src: "docs/speed/sandbox.md" });
    sweeps.push({ label: "First model, after its cuts", model: "first", s: Number(m[1]), when: null, src: "docs/speed/sandbox.md" });
  }
  m = sb.match(/`sandbox fork --labels a,b,c,d`: ([\d.]+) s, four of four ready/);
  if (m) sweeps.push({ label: "New model, run 10", model: "new", s: Number(m[1]), ...reportTime(Number(m[1])) });
  for (const x of sb.matchAll(/Four forks ready in ([\d.]+) s \(run (\d+): [\d.]+ s/g)) {
    const run = Number(x[2]) === 10 ? 11 : Number(x[2]) === 11 ? 13 : null; // the sentence names the run before it
    const head = sb.slice(0, x.index).match(/\(run (\d+)\)(?![\s\S]*\(run \d+\) )/);
    const n = head ? Number(head[1]) : run;
    sweeps.push({ label: `New model, run ${n ?? "?"}`, model: "new", s: Number(x[1]), ...reportTime(Number(x[1])) });
  }
}
const firstModel = sweeps.find((s) => s.label === "First model, after its cuts");
const newModel = sweeps.filter((s) => s.model === "new");
const bestNew = newModel.length ? Math.min(...newModel.map((s) => s.s)) : null;
const sweepBeaten = firstModel && bestNew !== null ? bestNew < firstModel.s : null;
if (firstModel && newModel.length) {
  speedRow(
    "Four forks of one base, all ready (the sweep)",
    `First model: ${firstModel.s} s`,
    `New model: ${newModel.map((s) => s.s).join(", ")} s`,
    sweepBeaten
      ? "The new model is now faster."
      : `<strong>Not beaten.</strong> The new model is ${(bestNew! - firstModel.s).toFixed(1)} s slower at best, and each run was slower than the one before.`,
    "The client's owner, harness runs 10, 11 and 13, small sandboxes, other sandboxes running beside them.",
    "measured",
    "docs/speed/sandbox.md",
  );
} else missing.push("The four-fork sweep: docs/speed/sandbox.md no longer carries the run figures");

// Estimates that are in the files, shown as estimates.
for (const [what, value, needle, src] of [
  ["Four forks by the chain, with the gains of run 13 added up", "82 to 88 s", "sums to 82 to 88 s", "docs/decisions.md"],
  ["The review story's teammate bring-up, had it started from a template", "about 215 s (it took 667 s from nothing, measured)", "S6 would have taken about 215 s", "docs/decisions.md"],
] as const) {
  if (flat(src).includes(needle)) speedRow(what, "", esc(value), "An estimate. Nobody has run it.", "The client's owner's sum.", "arithmetic", src);
}

// ---------------------------------------------------------------- 4. the hill climb

const ledgerTotal: number = json("docs/ledger.json")?.rows?.length ?? 0;
const ledgerPoints: { at: string; verified: number; changed: number; commit: string }[] = [];
{
  const state = new Map<string, string>();
  const lines = text("docs/ledger-log.jsonl").split("\n").filter(Boolean);
  let cur = "";
  for (const l of lines) {
    let e: any;
    try {
      e = JSON.parse(l);
    } catch {
      continue;
    }
    if (e.at !== cur) {
      cur = e.at;
      ledgerPoints.push({ at: e.at, verified: 0, changed: 0, commit: String(e.commit ?? "").slice(0, 7) });
    }
    state.set(e.row, e.result);
    const p = ledgerPoints[ledgerPoints.length - 1];
    p.changed++;
    p.verified = [...state.values()].filter((v) => v === "verified").length;
  }
}
function ledgerChart(): string {
  if (ledgerPoints.length < 2 || !ledgerTotal) return "";
  const W = 640, H = 220, L = 40, R = 16, T = 14, B = 34;
  const t0 = Date.parse(ledgerPoints[0].at), t1 = Date.parse(ledgerPoints[ledgerPoints.length - 1].at);
  const x = (iso: string) => L + ((Date.parse(iso) - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v: number) => T + (1 - v / ledgerTotal) * (H - T - B);
  let d = "";
  ledgerPoints.forEach((p, i) => {
    d += i === 0 ? `M${x(p.at).toFixed(1)},${y(p.verified).toFixed(1)}` : ` H${x(p.at).toFixed(1)} V${y(p.verified).toFixed(1)}`;
  });
  const ticks = [0, Math.round(ledgerTotal / 2), ledgerTotal];
  const last = ledgerPoints[ledgerPoints.length - 1];
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Ledger rows verified over time: ${last.verified} of ${ledgerTotal} at ${esc(utc(last.at))}">
${ticks.map((v) => `<line class="gl" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`).join("")}
<text class="ax" x="${L}" y="${H - 10}">${esc(utc(ledgerPoints[0].at))}</text>
<text class="ax" x="${W - R}" y="${H - 10}" text-anchor="end">${esc(utc(last.at))}</text>
<path class="line" d="${d}"/>
${ledgerPoints.map((p) => `<circle class="pt" cx="${x(p.at).toFixed(1)}" cy="${y(p.verified).toFixed(1)}" r="4"><title>${esc(utc(p.at))}: ${p.verified} of ${ledgerTotal} verified</title></circle>`).join("")}
<text class="lab" x="${W - R - 8}" y="${y(last.verified) - 10}" text-anchor="end">${last.verified} of ${ledgerTotal} verified</text>
</svg>`;
}

// ---------------------------------------------------------------- 5. open problems

type Problem = { when: string; text: string; src: string };
const problems: Problem[] = [];
for (const g of grid) {
  const r = g.b[0];
  const st = statusOf(r);
  if (!r || st === "green") continue;
  const why = r.crashed ?? r.failing[0] ?? "no failing check recorded";
  problems.push({
    when: r.started ?? "",
    text: `${g.id} (${g.name.toLowerCase()}) through door B is not green: ${nOfM(r)} in its latest run. First thing that did not pass: ${cut(why, 170)}`,
    src: r.file,
  });
}
// Curated problems: each is printed only while its source still says it.
const CURATED: { when: string; text: string; src: string; needle: string }[] = [
  {
    when: "2026-12-06T05:54:00Z",
    text: "A small sandbox (1 vCPU) crawls: the review story's third run never reached its agent because the teammate's sandbox did not come up in 35 minutes. The cause named is the health checks' process churn on one vCPU. The daemon's owner is fixing it, and the review story waits for that fix. (How much CPU the health checks take is not written down in a file.)",
    src: "docs/speed/probe.md",
    needle: "health checks' process churn on one vCPU",
  },
  {
    when: "2026-12-06T05:55:00Z",
    text: "The ship story now has to run the full loop (merge, deploy into the ship copy, verify, reset), on the owner's instruction. It has no run on record yet through either door.",
    src: "docs/decisions.md",
    needle: "`s4-ship-copy-2`: S4 runs the FULL ship loop",
  },
  {
    when: "2026-12-06T05:13:00Z",
    text: "Freezing the workload for a seal is faster than stopping it, but it is still behind a switch. Not yet shown: a named save under the freeze, twelve forks, and other kinds of data store.",
    src: "docs/decisions.md",
    needle: "until then it stays behind `RLOCAL_SEAL=freeze`",
  },
  {
    when: "2026-12-06T04:35:00Z",
    text: "Templates: saving one used to delete every other automatic template of the project, so the review story started from nothing (667 s). One template per slice is now kept; the nearest-template fallback is behind a switch until it has a live test.",
    src: "docs/decisions.md",
    needle: "`template-per-slice`",
  },
  {
    when: "2026-12-06T04:10:00Z",
    text: "The four-fork sweep on the new model has not beaten the first model. Whether to take the copies as a chain or all at once is open until one clean run measures both on the same base.",
    src: "docs/decisions.md",
    needle: "chain against together is OPEN",
  },
  {
    when: "2026-12-06T03:45:00Z",
    text: "An edit of a service's own source while that service builds can still wait seconds (p95 3,620 ms on record). No after figure is recorded.",
    src: "docs/speed/loop.md",
    needle: "The cut that is left is making those calls asynchronous",
  },
];
for (const c of CURATED) if (flat(c.src).includes(c.needle)) problems.push(c);
const doorANotRun = grid.filter((g) => !g.a.length).map((g) => g.id);
const doorBNotRun = grid.filter((g) => !g.b.length).map((g) => g.id);
problems.sort((p, q) => q.when.localeCompare(p.when));

const commits = git("log", "--format=%h%x09%cI%x09%s", "-60")
  .split("\n")
  .filter(Boolean)
  .map((l) => {
    const [h, d, ...s] = l.split("\t");
    return { h, d, s: s.join("\t") };
  });

// ---------------------------------------------------------------- 6. decisions

const decisions: { date: string; name: string; first: string }[] = [];
for (const line of text("docs/decisions.md").split("\n")) {
  let m = line.match(/^- (\d{4}-\d\d-\d\d) ([\w-]+): (.*)$/);
  if (m) {
    const s = m[3].match(/^(.*?[.!?])(?=\s+(?:[A-Z(]|$))/);
    decisions.push({ date: m[1], name: m[2], first: cut(s ? s[1] : m[3], 330) });
    continue;
  }
  m = line.match(/^\*\*(\d{4}-\d\d-\d\d) `([\w-]+)`: (.*?)\*\*/);
  if (m) decisions.push({ date: m[1], name: m[2], first: cut(m[3], 330) });
}
const recent = decisions.filter((d) => d.date >= "2026-12-06").reverse();

// ---------------------------------------------------------------- 8. where things are

const old = ["docs/proof/index.html", "docs/storyboards/index.html"].map((p) => {
  const t = text(p);
  return {
    p,
    exists: has(p),
    superseded: (t.match(/superseded/gi) ?? []).length,
    synced: (t.match(/sync(?:ed|s)? in(?:to)?\b/gi) ?? []).length,
    banner: /aria-label="Superseded">Superseded\. This page shows the first model/.test(t),
    last: git("log", "-1", "--format=%cI", "--", p),
  };
});

// ---------------------------------------------------------------- the page

const head = git("rev-parse", "--short", "HEAD") || "no record";
const headDate = git("log", "-1", "--format=%cI");
const dirty = git("status", "--porcelain").split("\n").filter(Boolean).length;
const built = new Date().toISOString();
const lastLedger = ledgerPoints[ledgerPoints.length - 1];
const maxSweep = Math.max(1, ...sweeps.map((s) => s.s));

const css = `
:root{--bg:#fbfaf7;--card:#fff;--ink:#1c1b19;--mute:#625f58;--line:#dedad2;--accent:#2f5d8a;
--good:#1f7a45;--goodbg:#e6f3ea;--warn:#8a5a00;--warnbg:#fbf0d6;--bad:#a8321f;--badbg:#fae5e0;--none:#6b6860;--nonebg:#eeece6}
@media (prefers-color-scheme:dark){:root{--bg:#151513;--card:#1e1e1b;--ink:#eceae4;--mute:#a5a198;--line:#34332e;--accent:#8db8e0;
--good:#6fcf97;--goodbg:#173323;--warn:#e6b450;--warnbg:#3a2e12;--bad:#f08a78;--badbg:#3d1d17;--none:#a5a198;--nonebg:#2a2925}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:1.5rem;margin:0 0 4px;text-wrap:balance}
h2{font-size:1.15rem;margin:40px 0 6px;padding-top:14px;border-top:1px solid var(--line)}
p{margin:6px 0;max-width:75ch}
.lede{color:var(--mute)}
code{font:0.85em ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
.tally{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
.tally span{padding:4px 10px;border-radius:999px;border:1px solid var(--line);background:var(--card);font-variant-numeric:tabular-nums}
.grid{display:grid;grid-template-columns:minmax(150px,1fr) 2fr 2fr;gap:8px;margin-top:10px}
.gh{font-size:.8rem;color:var(--mute);text-transform:uppercase;letter-spacing:.04em;padding:0 4px}
.job{padding:10px 4px}.job b{display:block}.job span{color:var(--mute);font-size:.9rem}
.cell{background:var(--card);border:1px solid var(--line);border-left:5px solid var(--none);border-radius:6px;padding:10px 12px;min-width:0}
.cell .door{display:none;font-size:.75rem;color:var(--mute);text-transform:uppercase;letter-spacing:.04em}
.status{font-weight:600}
.dot{display:inline-block;width:.65em;height:.65em;border-radius:50%;background:var(--none);margin-right:.45em}
.st-green{border-left-color:var(--good);background:var(--goodbg)}.st-green .dot{background:var(--good)}
.st-passed-no-film,.st-not-green{border-left-color:var(--warn);background:var(--warnbg)}.st-passed-no-film .dot,.st-not-green .dot{background:var(--warn)}
.st-failed{border-left-color:var(--bad);background:var(--badbg)}.st-failed .dot{background:var(--bad)}
.st-not-run{background:var(--nonebg)}.st-not-run .status{color:var(--none);font-weight:500}
.meta{font-size:.85rem;color:var(--mute);margin-top:2px;overflow-wrap:anywhere}
details{font-size:.85rem;margin-top:4px}summary{cursor:pointer;color:var(--accent)}
details ul{margin:4px 0;padding-left:18px}
table{border-collapse:collapse;width:100%;margin-top:10px;font-size:.92rem}
th,td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid var(--line)}
thead th{font-size:.78rem;color:var(--mute);text-transform:uppercase;letter-spacing:.04em}
tbody th{font-weight:600}
td{font-variant-numeric:tabular-nums}
.tag{display:inline-block;font-size:.75rem;border:1px solid var(--line);border-radius:4px;padding:0 6px;background:var(--card)}
.tag.est{border-color:var(--warn);color:var(--warn)}
.src{display:block;color:var(--mute);font-size:.8rem}
.bar{height:10px;border-radius:0 4px 4px 0;background:var(--accent);min-width:2px}
.bar.old{background:var(--mute)}
svg{width:100%;height:auto;max-width:640px;display:block;margin-top:8px}
svg .gl{stroke:var(--line);stroke-width:1}svg .ax{fill:var(--mute);font-size:11px}
svg .line{fill:none;stroke:var(--accent);stroke-width:2}svg .pt{fill:var(--accent);stroke:var(--bg);stroke-width:2}
svg .lab{fill:var(--ink);font-size:12px;font-weight:600}
ul.plain{padding-left:20px;margin:8px 0}ul.plain li{margin:8px 0;max-width:85ch}
.when{color:var(--mute);font-size:.85rem;font-variant-numeric:tabular-nums}
.wrap{overflow-x:auto}
@media (max-width:760px){
 .grid{grid-template-columns:1fr}.gh{display:none}.job{padding:14px 0 0}.cell .door{display:block}
 table.stack thead{display:none}table.stack tr{display:block;padding:10px 0;border-bottom:1px solid var(--line)}
 table.stack th,table.stack td{display:block;border:0;padding:2px 0}
 table.stack td:not(:empty)::before{content:attr(data-l) ": ";color:var(--mute);font-size:.8rem}
}`;

let page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>UberSandbox: where it stands</title><style>${css}</style></head><body><main>
<h1>UberSandbox: where it stands</h1>
<p class="lede">The state of the rlocal sandbox workspace project, read from the files in the repository. Built ${esc(utc(built))} from commit <code>${esc(head)}</code> (committed ${esc(utc(headDate))}), with ${dirty} file${dirty === 1 ? "" : "s"} changed or new in the tree and not yet committed.</p>

<h2>The nine jobs, through both doors</h2>
<p>Each job has to work two ways. Door A: the agent runs inside the sandbox. Door B: the agent runs on the person's machine and works on the sandbox through six tools. A run is done when it is green and has a film. That makes 18 runs.</p>
<div class="tally"><span><b>${tally.green}</b> of 18 green with film</span>${tally["passed-no-film"] ? `<span><b>${tally["passed-no-film"]}</b> passed, no film</span>` : ""}<span><b>${tally["not-green"]}</b> ran, not green</span><span><b>${tally.failed}</b> failed</span><span><b>${tally["not-run"]}</b> not run</span></div>
<div class="grid"><div class="gh">Job</div><div class="gh">Door A: agent inside the sandbox</div><div class="gh">Door B: agent outside, six tools</div>
${grid.map((g) => `<div class="job"><b>${esc(g.name)}</b><span>${g.id}</span></div>${cell(g.a, "Door A: agent inside the sandbox")}${cell(g.b, "Door B: agent outside, six tools")}`).join("\n")}
</div>
<p class="meta">"Failed" means the run crashed, its agent thread never started, or a turn never ended. "Ran, not green" means the agent finished and some checks did not pass. Times are the start of the latest run.</p>

<h2>Speed, before and after</h2>
<p>Every figure below was found in the named file when this page was built. All were measured on the development platform, mostly in one small sandbox and often with one sample, so read them as readings and not as guarantees.</p>
<div class="wrap"><table class="stack"><thead><tr><th>What</th><th>Before</th><th>After</th><th>Result</th><th>Who measured it</th></tr></thead><tbody>
${speedRows.join("\n")}
</tbody></table></div>

<h2>The climb</h2>
<p><b>Ledger rows verified.</b> The ledger has ${ledgerTotal || "no record of"} rows, one per thing asked for. A row is verified only when its checks pass. ${lastLedger ? `At the last recorded check (${esc(utc(lastLedger.at))}) ${lastLedger.verified} of ${ledgerTotal} were verified.` : "No log entries on record."}</p>
${ledgerChart()}
<details><summary>The same as a table (${ledgerPoints.length} entries)</summary><table><thead><tr><th>Time</th><th>Verified</th><th>Rows whose result changed</th><th>Commit</th></tr></thead><tbody>
${ledgerPoints.map((p) => `<tr><td>${esc(utc(p.at))}</td><td>${p.verified} of ${ledgerTotal}</td><td>${p.changed}</td><td><code>${esc(p.commit)}</code></td></tr>`).join("")}
</tbody></table></details>
<p style="margin-top:22px"><b>Four forks ready, per run.</b> Shorter is better. ${sweepBeaten === false ? "The new model has not beaten the first model." : sweepBeaten ? "The new model is now faster than the first." : "No record."}</p>
<table><thead><tr><th>Run</th><th>Seconds</th><th></th><th>When</th></tr></thead><tbody>
${sweeps.map((s) => `<tr><td>${esc(s.label)}</td><td>${s.s} s</td><td style="width:40%"><div class="bar ${s.model === "first" ? "old" : ""}" style="width:${((s.s / maxSweep) * 100).toFixed(1)}%"></div></td><td>${s.when ? esc(utc(s.when)) : "no record of the time"} <span class="src"><code>${esc(s.src)}</code></span></td></tr>`).join("")}
</tbody></table>

<h2>Open problems right now</h2>
<ul class="plain">
${problems.map((p) => `<li><span class="when">${esc(utc(p.when))}</span><br>${esc(p.text)} <span class="src">Source: <code>${esc(p.src)}</code></span></li>`).join("\n")}
<li>No run on record yet. Door A: ${esc(doorANotRun.join(", ") || "none")}. Door B: ${esc(doorBNotRun.join(", ") || "none")}.</li>
</ul>
<details><summary>What was worked on most recently: the last ${commits.length} commit subjects</summary><table><tbody>
${commits.map((c) => `<tr><td class="when" style="white-space:nowrap">${esc(utc(c.d))}</td><td><code>${esc(c.h)}</code></td><td>${esc(cut(c.s, 240))}</td></tr>`).join("")}
</tbody></table></details>

<h2>Decisions made without the owner</h2>
<p>From 2026-12-06, newest first. Each is recorded with its reason in <code>docs/decisions.md</code>. A recorded decision is not the owner's agreement. ${recent.length} entries.</p>
<ul class="plain">
${recent.map((d) => `<li><b>${esc(d.name)}</b> <span class="when">${esc(d.date)}</span><br>${esc(d.first)}</li>`).join("\n") || "<li>no record</li>"}
</ul>

<h2>What only the owner can decide</h2>
<ul class="plain">
<li>Nothing is blocked waiting for a decision.</li>
<li>Nothing has been pushed off the machine. Before any push, the git history needs a scrub of personal details, and that rewrite needs the owner's go-ahead.</li>
</ul>

<h2>Where things are</h2>
<ul class="plain">
${[
  ["docs/design/workspace.md", "The design: the sandbox is the workspace"],
  ["docs/ARCHITECTURE.md", "The architecture, in one place"],
  ["docs/LEDGER.md", "Everything asked for, one row each, with its checks"],
  ["docs/decisions.md", "Decisions made without the owner, with reasons"],
  ["docs/speed/", "Speed measurements, per area"],
  ["docs/video/", "Films"],
  ["docs/DIRECTIVES.md", "The owner's standing instructions"],
]
  .map(([p, w]) => `<li><code>${p}</code> ${esc(w)}${has(p) ? "" : " (not found)"}</li>`)
  .join("\n")}
${old
  .map((o) =>
    o.exists
      ? `<li><code>${o.p}</code> describes the first, superseded model (a local checkout synced into the sandbox). Checked at build: ${o.banner ? "it carries a banner that says so" : "it carries NO banner saying so"}; the word "superseded" appears ${o.superseded} times and "synced in" or a variant ${o.synced} times; last changed ${esc(utc(o.last))}. To be rebuilt when the stories are green.</li>`
      : `<li><code>${o.p}</code>: not found.</li>`,
  )
  .join("\n")}
</ul>
<p class="meta">Rebuild: <code>node --experimental-strip-types docs/status/build.ts</code></p>
</main></body></html>
`;

// ---------------------------------------------------------------- privacy

// Nothing that names the person or the machine goes on the page. The words are read from the
// machine at build time, so none of them is written in this file.
const words = new Set<string>();
const add = (s: string) => s && s.length >= 3 && words.add(s);
add(userInfo().username);
add(homedir());
add(hostname());
add(hostname().split(".")[0]);
for (const w of git("config", "user.name").split(/\s+/)) add(w);
add(git("config", "user.email"));
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const patterns = [
  /\/(?:private\/)?tmp\/claude[^\s"'<)]*/gi,
  /\/Users\/[^\s"'<)]*/g,
  /\/home\/[^\s"'<)]*/g,
  /[\w.-]*MacBook[\w.-]*/gi,
  /[\w.+-]*@railway[\w.-]*/gi,
  ...[...words].sort((a, b) => b.length - a.length).map((w) => new RegExp(`[\\w.-]*${reEsc(w)}[\\w.-]*`, "gi")),
];
let removed = 0;
for (const re of patterns) page = page.replace(re, () => (removed++, "[removed]"));
for (const re of patterns) {
  re.lastIndex = 0;
  if (re.test(page)) {
    console.error("privacy check failed; page not written");
    process.exit(1);
  }
}

writeFileSync(join(here, "index.html"), page);

// A text summary for whoever ran this.
console.log(`wrote docs/status/index.html (${page.length} bytes) at ${built} from ${head}; ${dirty} uncommitted`);
console.log(`privacy: ${removed} span(s) removed before writing`);
for (const g of grid) {
  const f = (runs: Run[]) => {
    const r = runs[0];
    return r ? `${STATUS_WORDS[statusOf(r)]} (${nOfM(r)}; ${utc(r.started)}; ${r.seconds ?? "?"} s; ${r.commit ?? "no commit"}; film ${r.film ?? "none"}; ${runs.length - 1} earlier)` : "Not run";
  };
  console.log(`${g.id} ${g.name}\n   A: ${f(g.a)}\n   B: ${f(g.b)}`);
}
console.log(`ledger: ${lastLedger?.verified ?? "?"} of ${ledgerTotal}; sweeps: ${sweeps.map((s) => `${s.label}=${s.s}`).join("; ")}`);
if (missing.length) console.log("no record for:\n  " + missing.join("\n  "));
