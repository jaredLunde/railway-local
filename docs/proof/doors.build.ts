// Builds docs/proof/doors.html: the proof of the nine jobs through both doors, as of the reports in
// test/reports when it is run. One HTML fragment (title, style, body), like the other pages here.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning docs/proof/doors.build.ts [--text]
//
// --text also prints the two-minute page as plain text.
//
// It reads; it runs nothing against a sandbox. A report that is not green stops the build. Every
// number taken from a report or from films.json is listed in docs/proof/doors.sources.json. The
// prose (caveats, the red runs' history, the by-hand steps, what is owed) is written by hand in
// doors.data.ts and below, each part from the document it names.
//
// docs/proof/index.html and build.ts beside this file are the FIRST model's proof (superseded, kept
// as they were). This page is the current one.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOOR, LATER_RULES, REPO, RUNS, STORIES, assertNothingPersonal, cite, code, esc, headCommit, prose, redRuns, runOf, secs, sources } from "./doors.data.ts";
import type { Run } from "./doors.data.ts";

const HERE = import.meta.dirname;
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const tag = (kind: "ok" | "warn" | "no" | "info", text: string) => `<span class="tag ${kind}">${esc(text)}</span>`;
const li = (items: string[]) => `<ul>${items.map(item => `<li>${item}</li>`).join("")}</ul>`;

// ---------- totals, computed from the reports ----------
const inside = RUNS.filter(run => run.door === "a");
const outside = RUNS.filter(run => run.door === "b");
const checks = (runs: Run[]) => runs.reduce((sum, run) => sum + run.total, 0);
if (RUNS.length !== 17 || inside.length !== 8 || outside.length !== 9) throw new Error(`expected 17 green runs (8 inside, 9 outside); found ${RUNS.length} (${inside.length}, ${outside.length})`);
const models = [...new Set(RUNS.map(run => run.model))];
const prodKept = RUNS.filter(run => run.productionUnchanged === true).length;
if (RUNS.some(run => run.productionUnchanged === false)) throw new Error("a green report says production changed");
if (outside.some(run => run.localTouches !== 0)) throw new Error("a green outside-door report has a local touch");
const timed = outside.filter(run => run.e2v);
const edits = timed.reduce((sum, run) => sum + run.e2v!.n, 0);
const fastest = Math.min(...timed.map(run => run.e2v!.min));
const slowest = Math.max(...timed.map(run => run.e2v!.max));
const best = timed.reduce((top, run) => (run.e2v!.n > top.e2v!.n ? run : top));
const ready = (kind: RegExp) => outside.flatMap(run => run.starts.filter(item => kind.test(item.how) && item.ready).map(item => ({ run, text: item.ready! })));
const toSeconds = (text: string) => { const m = text.match(/^(?:(\d+)m)?([\d.]+)s$/); if (!m) throw new Error(`cannot read "${text}" as a time`); return Number(m[1] ?? 0) * 60 + Number(m[2]); };
const fromTemplate = ready(/^from an automatic template/).map(item => ({ ...item, s: toSeconds(item.text) })).sort((x, y) => x.s - y.s);
const fromNothing = ready(/^from nothing/).map(item => ({ ...item, s: toSeconds(item.text) })).sort((x, y) => x.s - y.s);
const fromSave = ready(/^from the named save/).map(item => ({ ...item, s: toSeconds(item.text) }));
if (!fromTemplate.length || !fromNothing.length || fromSave.length !== 1) throw new Error("the outside-door reports no longer hold the start lines this page quotes");
const s4a = runOf(STORIES[3]!, "a")!, s4b = runOf(STORIES[3]!, "b")!, s7a = runOf(STORIES[6]!, "a")!, s7b = runOf(STORIES[6]!, "b")!, s9b = runOf(STORIES[8]!, "b")!;
const fact = (run: Run, start: string) => { const found = run.numbers.find(item => item.startsWith(start)); if (!found) throw new Error(`${run.report}: no "${start}" number`); return found; };
const shortName = (run: Run) => `${run.story.name.toLowerCase()}, ${DOOR[run.door].long}`;

// ---------- other documents, read for the lines this page quotes ----------
const review = read("docs/design/workspace-review.md");
const verdict = review.trim().split("\n").filter(line => /^\*\*2026-\d\d-\d\d verdict on v\d+/.test(line)).pop();
if (!verdict) throw new Error("docs/design/workspace-review.md no longer ends with a verdict line");
const verdictText = verdict.replace(/\*\*/g, "").replace(/`/g, "");
const decisions = read("docs/decisions.md");
const decisionCount = decisions.split("\n").filter(line => /^(- |\*\*)2026-\d\d-\d\d /.test(line)).length;
for (const id of ["s8-inside-door", "seal-freeze-shown-so-far", "guard-at-start", "verified-is-the-last-check", "hosted-ship-follows-destructive-rule", "ship-confirmation-one-rule", "check-at-generation", "host-pace-2"]) if (!decisions.includes(id)) throw new Error(`docs/decisions.md has no decision ${id}`);
const sandboxDoc = read("docs/speed/sandbox.md");
if (!sandboxDoc.includes("69.8 s")) throw new Error("docs/speed/sandbox.md no longer holds the first model's 69.8 s");
const sweepWritten = /(^|[^\d.])91\.2 s/m.test(sandboxDoc);
const SWEEP_SOURCE = sweepWritten
  ? "reported: docs/speed/sandbox.md, the sweep's newest section"
  : "reported by the coordinator today; the run is recorded in docs/decisions.md under seal-freeze-shown-so-far (run 30-A, tree cbb25ae, healthy host, 50 of 50 checks), but the 91.2 s figure itself is not yet in docs/speed/sandbox.md or in a report file";

// ---------- 1. the two-minute page ----------
const proven: string[] = [
  `<b>All nine jobs ran green as filmed stories</b>, with a real agent (${esc(models.join(", "))}) in T3 Code. ${cite(RUNS.length, "test/reports/s*-door-*.json", "count of green reports")} runs: eight jobs through both doors, and “local, with no Railway file” with the agent outside only (decision ${code("s8-inside-door")}). ${cite(checks(RUNS), "test/reports/s*-door-*.json", "sum of total")} checks passed of ${checks(RUNS)}: ${checks(inside)} with the agent inside, ${checks(outside)} with the agent outside. ${tag("ok", "measured, one sample each")}`,
  `<b>No report says production changed.</b> ${prodKept} of the 17 record production's counts and checksums as unchanged. The other ${17 - prodKept} do not carry that field; among them the ship story ships into a copy made for it, which was reset before and after with no difference. ${tag("ok", "measured where recorded")}`,
  `<b>With the agent outside, nothing was edited on the person's machine</b>: local touches 0 and stale reads 0 in all ${outside.length} green runs. ${tag("ok", "measured")}`,
  `<b>Edit to verified, agent outside</b>: ${fastest} to ${secs(slowest)} over ${edits} edits in ${timed.length} runs. The best-sampled run is ${esc(best.story.name.toLowerCase())}: ${esc(best.editToVerified!)}. ${tag("ok", "measured")} ${tag("warn", "most runs have 1 to 3 edits")}`,
  `<b>Start time</b>, agent outside: from an automatic template, Ready in ${fromTemplate.map(item => item.text).join(" and ")} (${fromTemplate.length} starts); from nothing, ${fromNothing[0]!.text} (4 vCPU) to ${fromNothing[fromNothing.length - 1]!.text} (small). ${tag("ok", "measured")} ${tag("warn", "sizes differ; under load")}`,
  `<b>Ship</b>: through both doors the merged tree equals the verified tree. Agent outside: ${esc(fact(s4b, "merge to live"))}. Agent inside: ${esc(fact(s4a, "the ship turn"))}. ${tag("ok", "measured, one sample each")} ${tag("warn", "deploy on merge is a stand-in, into a ship copy")}`,
  `<b>Resume the next day</b>: code and data came back as left through both doors. Agent outside: ${esc(fact(s7b, "resume"))} (that start: Ready in ${fromSave[0]!.text}). Agent inside: ${esc(fact(s7a, "home back"))}. ${tag("ok", "measured, one sample each")}`,
  `<b>Forks at once</b>: ${esc(fact(s9b, "4 forks"))} in the try-it-several-ways story, three in the migration story, through both doors. With the agent inside, the home was sealed 37.4 s for four forks (host healthy) and 60.7 s for three (host slow). ${tag("ok", "measured, one sample each")}`,
  `<b>The design</b>: ${esc(verdictText)} ${tag("info", "reviewed, not run")} The reviewer ran nothing; the pass has live runs owed as conditions (right column).`,
];
const notProven: string[] = [
  `<b>The first model's 69.8 s for four forks is NOT beaten.</b> Today's headline sweep: four forks ready in 91.2 s on its best clean pass. ${tag("no", "not beaten")} ${tag("info", SWEEP_SOURCE.startsWith("reported: ") ? "reported" : "reported; figure not yet in the write-up")}`,
  `<b>The freeze as the default seal is decided and shown in part</b>: six of its ten conditions (1, 2, 3, 5, 6, 7) by the headline sweep; 4, 8, 9 and 10 are owed. ${tag("warn", "decided, shown in part")}`,
  `<b>Unit tested only, not seen live</b>: the guard installed at the daemon's start; the last-check rule (a failed check withdraws a pass; a copy cannot ship on its source's pass); a check asked from the laptop and run by the daemon; the sweep fixes after ${code("90eadb8")} (${code("3712895")}); the look at production from inside (${code("f1edae3")}). ${tag("warn", "unit only")}`,
  `<b>Whose save is whose across doors</b>: one red run resumed from the other door's save. The green run had no second save to choose from. ${tag("no", "open")}`,
  `<b>The hosted ship rule</b> (a hosted ship's merge is gated like any destructive tool): ${tag("info", "decided, not built")}`,
  `<b>The inside door itself is not built.</b> A stand-in script starts the agent host in the sandbox, holds the forward and makes the pairing. The agent's model login inside has no product answer. ${tag("no", "not built")}`,
  `<b>The slow first copy of a fresh base</b>: cause unknown; it is the platform's. ${tag("info", "reported; cause unknown")}`,
  `<b>Every green run is one sample.</b> Two are marked host slow (the migration story with the agent inside; build-through-failures with the agent outside, under an older rule): their outcomes stand, their times do not. A third report (resume, agent outside) says host slow by the same older rule; its start marks were healthy. Several green runs are on trees older than later rules; the table names each run's tree. ${tag("warn", "one sample")}`,
];
const twoMinute = `<section class="two" id="two-minutes">
  <p class="sub">Two minutes. Each line says how it is known.</p>
  <div class="big">
    <div><b>${RUNS.length} of 17</b><span>story runs green: 8 jobs × 2 doors, plus 1 job outside only</span></div>
    <div><b>${checks(RUNS)} / ${checks(RUNS)}</b><span>checks passed across those runs</span></div>
    <div><b>${secs(best.e2v!.median)}</b><span>median edit to verified, agent outside, ${best.e2v!.n} edits in one run (${esc(best.story.name.toLowerCase())})</span></div>
    <div><b>91.2 s vs 69.8 s</b><span>four forks ready, today against the first model: not beaten</span></div>
  </div>
  <div class="cols">
    <div><h3>Proven</h3>${li(proven)}</div>
    <div><h3>Not proven, or still owed</h3>${li(notProven)}</div>
  </div>
</section>`;

// ---------- 2. story by door ----------
const runCell = (run: Run | undefined, story: (typeof STORIES)[number]) => {
  if (!run) return `<td colspan="1"><span class="score grey">no run</span><small>${story.n === 8 ? `By decision ${code("s8-inside-door")}: this job's subject is the laptop's own Docker with no sandbox. Listed as a product question, not a failed run.` : "No report."}</small></td>`;
  const turns = run.turns.map(turn => turn.seconds).join(", ");
  return `<td>
    <span class="score">${run.passed}/${run.total}</span>${run.hostSlow ? tag("warn", run.hostSlow) : ""}${tag("warn", "one sample")}
    <small><b>Tree</b> ${code(run.commit)}: ${esc(run.treeState)}. Started ${esc(run.startedAt.slice(11, 16))} UTC; the whole run ${run.runSeconds} s.</small>
    <small><b>Turns (s)</b> ${esc(turns)}; in all ${run.threadSeconds} s.</small>
    <small><b>Start</b> ${esc(run.start)}.</small>
    ${run.editToVerified ? `<small><b>Edit to verified</b> ${esc(run.editToVerified)}.</small>` : run.door === "a" ? `<small><b>Edit to verified</b> not measured through this door: the agent edits with its own tools at home.</small>` : ""}
    <small><b>Numbers</b> ${esc(run.numbers.join("; "))}.</small>
    <small><b>Caveats</b> ${esc(run.caveats.join(" "))}</small>
    <small><b>Later rules not in this tree</b> ${run.lacks.length ? esc(run.lacks.join("; ")) : "none of those listed below"}.</small>
    <small><b>Report</b> ${code(run.report)}<br><b>Film</b> ${code(run.film.file)}, ${run.film.megabytes} MB<br><span class="sha">sha256 ${run.film.sha256}</span><br>(${esc(run.film.shaNote)})</small>
  </td>`;
};
const storyTable = `<div class="scroll"><table>
  <thead><tr><th style="width:16%">Job</th><th style="width:42%">${DOOR.a.short} the sandbox</th><th style="width:42%">${DOOR.b.short}, on your machine</th></tr></thead>
  <tbody>${STORIES.map(story => `<tr><td><b>${esc(story.name)}</b><small>${esc(story.ask)}</small><small>${code(`S${story.n}`)} in the reports</small></td>${runCell(runOf(story, "a"), story)}${runCell(runOf(story, "b"), story)}</tr>`).join("")}</tbody>
</table></div>`;

// ---------- 3. by hand ----------
const byHandA: [string, string, string][] = [
  ["Sandbox up", "Nothing: the product's own start.", "The same."],
  ["Open it in T3 Code", "Everything after the product's open step: start T3's server in the sandbox, hold a forward, make a pairing, open the link.", "One command (the stand-in), then one click to confirm."],
  ["A turn at home", "Nothing.", "Nothing."],
  ["A fork asked from inside", "Nothing, but the client on the laptop must be running: it is what answers.", "The stand-in is that client."],
  ["Open a fork", "The same as opening the base; one more click.", "One command, one click; the app lists a second environment."],
  ["Laptop gone mid-turn", "Nothing; the turn goes on.", "Nothing."],
  ["Back again, sandbox still up", "Start the door again; the app reconnects by itself, after its own backoff (up to minutes).", "One command."],
  ["Back again, sandbox idled out", "Resume by name, open it, one click. It is a new environment in the app.", "Two commands, one click."],
  ["The dead entry in the app", "Removed by hand in the app's connection settings.", "The same."],
];
const gapsA = [
  "No product command opens the door. A stand-in script starts the host's server over SSH, holds the forward, makes the pairing and the link.",
  "The attached client is the door: a fork or another sandbox's status asked from inside is relayed to the stand-in's process on the laptop. With no door running, nobody answers.",
  "What the product's open step and the daemon now do that the stand-in did first: the login files, the counted session, registering the host, settling a copy.",
  "The agent's model login inside: a token handed to the server's process, good for hours. The product has no answer yet.",
  "The app's reconnect is the app's own backoff; nothing of ours shortens it.",
  "Public addresses do not connect from inside the sandbox on the dev platform; the in-sandbox names do.",
  "The product holds no forward and opens no door. Every forward, pairing and link is the stand-in's.",
  "Which local port a copy gets: the rule exists and the stand-in uses it; nothing in the product applies it.",
  "The agent at home has no browser; it checks pages as HTML.",
  "A home has a size floor and a small sandbox is under it. When the platform restarts a home's workload, nothing of the home comes back by itself.",
  "A home could not be saved from inside it. Fixed; saved from inside in 46 to 49 s in two runs. Left: the save's own turn reads as an orphan on the resumed home.",
  "Coming back is a laptop step: after a night the start from the save and the door are run by the person, or an agent on the laptop.",
  "An agent with no railway tools works on, silently. The open step now counts the tools; a host that later loses them still tells nobody.",
  "The api's public address answered 503 from outside while the old container still listened, after an apply: untraced.",
  "A home whose checkout has no Railway file: not run (the local job's decision).",
  "A check passed inside the home could not be shipped. Fixed and shown (ship story, runs 2 and 3).",
  "From inside, the data line did not say the database is a fork of the real volume (ship story, run 1). Sent to the tools' owner.",
  "After a keep, “home” names two sandboxes. Decided since (home-is-where-you-run); sent to the tools' owner.",
  "Forking seals the home: 60.7 s for three small forks (host slow), 37.4 s for four (host healthy). The agent's own services are down that long.",
];
const byHandB = [
  "<b>In the nine green stories the person only talks.</b> Prompts are in a person's words with no tool names. The agent starts the sandbox, edits in it, checks, forks, saves and ships with the railway tools.",
  "<b>The tools' server on the laptop is a stand-in.</b> It is the prototype's local server, standing in for the Railway command line and Railway's hosted tools. Their production home is decided (hosted, over a held stream) and measured on the dev platform, not shipped.",
  "<b>Approving tool calls</b> in the agent host is the person's. A ship merges on that approval; there is no second question.",
  "<b>Ship</b>: the deploy on merge is a stand-in hook on a local repository, and the target is a ship copy. The harness resets the copy before and after.",
  "<b>Resume</b>: the agent finds and starts the save itself. With two like-named saves in the environment it picked the other door's (run 3). Nothing tells it which save is this checkout's own. Open.",
  "<b>Review</b>: the teammate's sandbox is brought up by the harness from their checkout. The reviewer's agent is given only its name.",
  "<b>Sizes</b>: several prompts ask for a small sandbox. That is the rig's limit, not the story's.",
  "<b>Seen and not scored</b>: with a local copy of the code present, an earlier thread read the code locally and edited in the sandbox. Nothing went wrong, and no count catches it.",
  "<b>Not run</b>: any host but Claude in T3 Code.",
];

// ---------- 4. the red runs ----------
const reds = redRuns();
const redTable = `<div class="scroll"><table>
  <thead><tr><th style="width:17%">Run</th><th style="width:8%">Checks</th><th>What failed</th><th style="width:22%">What fixed it</th><th style="width:20%">Seen live after</th></tr></thead>
  <tbody>${STORIES.map(story => { const rows = reds.filter(run => run.story === story); return rows.length ? `<tr class="story"><td colspan="5">${esc(story.name)}</td></tr>` + rows.map(run => `<tr><td>${esc(DOOR[run.door].short.toLowerCase())}<small>${code(run.file.replace("test/reports/", ""))}</small><small>tree ${run.commit === "not recorded" ? "not recorded in the report" : code(run.commit)}, ${esc(run.started)} UTC</small><small>film: ${run.film === "none kept" ? "none kept" : code(run.film)}</small></td><td class="num"><span class="score ${run.green ? "grey" : "red"}">${run.score}</span><small>${esc(run.result)}</small></td><td>${prose(run.note.failed)}</td><td>${prose(run.note.fix)}</td><td>${prose(run.note.seen)}</td></tr>`).join("") : ""; }).join("")}</tbody>
</table></div>`;
const redCount = reds.filter(run => !run.green).length;

// ---------- 5. not proven, still owed ----------
const owed: [string, string, string][] = [
  ["Four forks faster than the first model", `Not beaten: 91.2 s on the best clean pass today against 69.8 s. Earlier passes in ${code("docs/speed/sandbox.md")}: 95.9 s, 98.8 s, 106.1 s. The first model's number was taken with no host steal recorded.`, SWEEP_SOURCE],
  ["The freeze as the default seal", "Decided; shown in part. Conditions 1, 2, 3, 5, 6 and 7 are shown by the headline sweep (three passes under the default freeze, one under the stop, on one base). Conditions 4, 8, 9 and 10 are owed in the daemon owner's live slot. Condition 9 failing would be a major.", "docs/decisions.md seal-freeze-shown-so-far; the reviewer's table"],
  ["The guard at the daemon's start", "Decided and built; unit only. A container started before the guard is verified would be a major.", "docs/decisions.md guard-at-start; the reviewer's table"],
  ["The last-check rule", "Built; unit only, no part seen live. Owed live: a pass withdrawn by a failure; a ship refused on a fork, on a start from a save and on a resume; a real run forced by a command, a death, an unhealthy container and a registered host; one answer from the record. Both green ship runs are on trees before the rule.", "docs/decisions.md verified-is-the-last-check; the reviewer's table"],
  ["A check asked from the laptop and run by the daemon", "Not seen live. (A check asked from inside and run by the daemon was seen once, in the ship story with the agent inside.)", "the reviewer's table; docs/design/workspace.md, the further pass"],
  ["A first save under a new name", "The save's name is now decided by the platform's own list. Its first live success is owed; a failure would be a major on named saves.", "the reviewer's table"],
  [`The sweep fixes after ${"90eadb8"}`, `${code("90eadb8")} (the measure is tried in the base first; unused forks are reused) was seen once, in the green try-it-several-ways run with the agent outside. ${code("3712895")} (a sweep waits for all the forks it makes, remakes what failed, names every fork) came after that run's tree and is not shown.`, "git; docs/speed/probe.md"],
  ["The look at production from inside", `${code("f1edae3")}: a ship asked from inside has the person's machine ask production. Unit only. In the green ship run with the agent inside, the agent made no request of its own to production.`, "docs/design/workspace.md; docs/speed/door-a.md 4a"],
  ["Whose save is whose, across doors", "Open. One red run resumed from the other door's save; the green rerun had no second save to choose from.", "docs/speed/probe.md, the resume story, runs 3 and 4"],
  ["The hosted ship rule", "Decided, not built: a hosted ship's merge is gated exactly as the platform already gates a destructive tool.", "docs/decisions.md hosted-ship-follows-destructive-rule"],
  ["The inside door as a product", "Not built. A stand-in forwards. See “By hand” above, items 1, 2, 4 and 7.", "docs/speed/door-a.md 5"],
  ["The local job with the agent inside", "No run, by decision. A home whose checkout has no Railway file is a product question.", "docs/decisions.md s8-inside-door"],
  ["The slow first copy of a fresh base", "Cause unknown. It is the platform's, not this project's to change.", "reported by the coordinator; not traced in a document read for this page"],
  ["Repeat runs", "None. Every green run is one sample. Nothing here is a rate.", "the reports"],
  ["The reviewer's four minors on the design", "e1 to e4 of round 20. Decisions after the review answer e1 (a ship from the laptop's file copy never merges) and e2, e3 (the record's limits named and narrowed); those are unit only.", "docs/design/workspace-review.md; docs/decisions.md file-copy-never-merges, record-limits-named"],
];

// ---------- the page ----------
const built = new Date().toISOString().slice(0, 16).replace("T", " ");
const page = `<title>UberSandbox Proof: nine jobs, two doors</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>
${readFileSync(join(HERE, "doors.css"), "utf8")}</style>
<div class="page">
<p class="eyebrow">UberSandbox · proof · built ${built} UTC from the tree at ${code(headCommit())}</p>
<h1>Nine jobs, a real agent, two doors: what is proven today and what is not.</h1>
<p class="lede">A coding agent works in a Railway sandbox that runs a slice of an environment on copy-on-write forks of production's volumes. Each job was run as a filmed story in T3 Code through two doors: the <b>${DOOR.a.long}</b>, and the <b>${DOOR.b.long}</b> with the railway tools.</p>
${twoMinute}

<h2 id="stories">Each job through each door</h2>
<p>One row per job. Each cell is one green run: its checks, the commit and tree it ran on, its turn times, the numbers that matter, and its caveats. Times are wall clock, under load, on a development platform.</p>
${storyTable}
<p class="sub">Later rules a tree is checked for, by asking git whether the rule's commit is an ancestor of the run's tree: ${LATER_RULES.map(rule => `${code(rule.commit)} ${esc(rule.rule)}`).join("; ")}. A green run does not show a rule its tree does not hold.</p>
<div class="note"><b>About edit to verified.</b> Before ${code("20f6109")} the harness could miss edits the agent made two at once. A replay found undercounts in exactly two reports, neither of them green: ${code("s1-door-b.run1.json")} and ${code("s8-door-b.run2.json")}. The green numbers above stand as reported.</div>

<h2 id="by-hand">What a person does by hand today</h2>
<h3>${DOOR.a.short} the sandbox</h3>
<p>The real door is not built. A stand-in script forwards. From ${code("docs/speed/door-a.md")} section 5, measured in the runs it names.</p>
<div class="scroll"><table><thead><tr><th style="width:22%">Step</th><th>By hand today</th><th style="width:30%">With the stand-in</th></tr></thead>
<tbody>${byHandA.map(row => `<tr><td><b>${esc(row[0])}</b></td><td>${esc(row[1])}</td><td>${esc(row[2])}</td></tr>`).join("")}</tbody></table></div>
<p>The person's own SSH key is never used on this route; the stand-in makes a key for the run.</p>
<h3>What the product lacks for the inside door (gaps 1 to 19)</h3>
<ol>${gapsA.map(item => `<li>${prose(item)}</li>`).join("")}</ol>
<h3>${DOOR.b.short}, on your machine</h3>
<p>From ${code("docs/speed/probe.md")} and ${code("docs/decisions.md")}.</p>
${li(byHandB)}

<h2 id="red">The runs that were not green</h2>
<p>${redCount} kept runs were not green, and one passed on a tree that does not count. Each is an honest record, kept beside the green report. None is a pass. One more has no report file: the debug story with the agent inside first ran on a small home, which stalled under load and was restarted by the platform (${code("docs/speed/door-a.md")} 4a); the green run used a medium home.</p>
${redTable}

<h2 id="owed">Not proven, or still owed</h2>
<p>From the reviewer's table of owed runs (${code("docs/design/workspace-review.md")}, the end of round 20) and ${code("docs/decisions.md")} (${cite(decisionCount, "docs/decisions.md", "count of dated decision lines")} decisions).</p>
<div class="scroll"><table><thead><tr><th style="width:22%">What</th><th>Where it stands</th><th style="width:26%">Source</th></tr></thead>
<tbody>${owed.map(row => `<tr><td><b>${esc(row[0])}</b></td><td>${row[1]}</td><td><small>${esc(row[2])}</small></td></tr>`).join("")}</tbody></table></div>

<p class="foot">Built by ${code("docs/proof/doors.build.ts")} from ${code("test/reports/s*-door-*.json")}, ${code("docs/video/films.json")} and the documents named in each section. Counts of checks, times, commits, tree states and film hashes are read from those files when the page is built and listed in ${code("docs/proof/doors.sources.json")}. The prose is written by hand from the documents named. The films are local files, kept out of git on purpose; they do not play from this page. The storyboards for the same runs are ${code("docs/storyboards/doors.html")}. The first model's proof (${code("docs/proof/index.html")}) is superseded and left as it was.</p>
</div>
`;
assertNothingPersonal("docs/proof/doors.html", page);
writeFileSync(join(HERE, "doors.html"), page);
writeFileSync(join(HERE, "doors.sources.json"), JSON.stringify(sources, null, 1) + "\n");
assertNothingPersonal("docs/proof/doors.sources.json", JSON.stringify(sources));
console.log(`docs/proof/doors.html ${(Buffer.byteLength(page) / 1024).toFixed(0)} KB; ${RUNS.length} green runs, ${checks(RUNS)} checks; ${reds.length} kept runs listed; ${sources.length} sourced values -> docs/proof/doors.sources.json`);
if (process.argv.includes("--text")) {
  const text = (html: string) => html.replace(/<span class="tag \w+">([^<]*)<\/span>/g, " [$1]").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
  console.log(`\nPROVEN\n${proven.map(item => `- ${text(item)}`).join("\n")}\n\nNOT PROVEN, OR STILL OWED\n${notProven.map(item => `- ${text(item)}`).join("\n")}`);
}
