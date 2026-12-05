// Builds docs/speed/index.html, the speed scoreboard, from the history test/bench/boards.ts appends to
// test/reports/bench-boards.json (and, beside it, last night's real-thread numbers in bench-boards-model.json and any
// real-thread rounds in bench-boards-threads.json).
//
//   npm run speed
//
// Nothing here measures anything: every number on the page is read from those files. Baseline = the first history
// entry that holds the board; latest = the last one. With several runs the median is shown, with min and max.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const REPORTS = join(REPO, "test", "reports");
const read = (name: string): any => (existsSync(join(REPORTS, name)) ? JSON.parse(readFileSync(join(REPORTS, name), "utf8")) : undefined);
const file = read("bench-boards.json") ?? { history: [], specs: {} };
const model = read("bench-boards-model.json") ?? { boards: {} };
const threads = read("bench-boards-threads.json") ?? { history: [] };
// The detail on this page (measures, poles, residuals) is the local-edit model's; rounds taken through a door are
// kept apart and shown in each job's three-column table.
const allRounds: any[] = file.history ?? [];
const doorOf = (round: any): string => round?.door ?? "old";
const history: any[] = allRounds.filter(round => doorOf(round) === "old");
const specs: Record<string, any> = file.specs ?? {};
const ids = Object.keys(specs).sort();

const esc = (text: unknown): string => String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
};
const secs = (ms: number | undefined | null, digits = 1): string => (ms === undefined || ms === null || Number.isNaN(ms) ? "–" : `${(ms / 1000).toFixed(ms >= 100_000 ? 0 : digits)} s`);
const clock = (iso: string | undefined): string => (iso ? `${iso.slice(5, 10)} ${iso.slice(11, 16)} UTC` : "–");

// ---- who owns a step's residual ----------------------------------------------------------------------------------------

const AREAS: Record<string, { label: string; doc: string | null }> = {
  mcp: { label: "MCP tools and status waiting", doc: "docs/speed/mcp.md" },
  sandbox: { label: "Bring-up, templates and forks", doc: "docs/speed/sandbox.md" },
  loop: { label: "Edit loop, builds and check", doc: "docs/speed/loop.md" },
  backboard: { label: "Backboard: exec floor and requests", doc: "docs/speed/backboard.md" },
  nobody: { label: "Nobody's yet", doc: null },
};
function areaOf(step: any): string {
  if (step.recorded) return "nobody";
  if (["ship/apply", "panel/preview load", "local Docker", "setup"].includes(step.pole)) return "nobody";
  if (step.tool === "curl") return "nobody";
  if (step.tool === "railway_check") return "loop";
  if (["railway_status", "railway_plan", "railway_run", "railway_logs", "railway_sweep", "railway_env", "railway_show"].includes(step.tool)) return "mcp";
  if (step.pole === "edit→live") return "loop";
  if (step.pole === "waiting for ready" || step.pole === "verification" || step.pole === "sweep") return "mcp";
  return "sandbox";
}
/** A step's residual, split: what its exec sessions cost at Backboard's floor for one session, and the rest to the pole's owner. */
function residualOf(step: any, execFloorMs: number): Record<string, number> {
  const residual = Math.max(0, step.ms - step.floorMs);
  const area = areaOf(step);
  if (area === "nobody" || !execFloorMs) return { [area]: residual };
  const backboard = Math.min(residual, (step.execs ?? 0) * execFloorMs);
  return { backboard, [area]: residual - backboard };
}

// ---- one board in one history entry ---------------------------------------------------------------------------------

interface View {
  round: any;
  runs: any[];
  ok: number;
  total: (key: string) => { ms: number; floorMs: number; min: number; max: number; n: number; recordedMs: number } | undefined;
  totalMs: number;
  poles: Record<string, { ms: number; floorMs: number }>;
  areas: Record<string, number>;
  groups: Array<{ pole: string; tool: string; area: string; ms: number; floorMs: number; residualMs: number; example: string }>;
  commits: string;
}
function view(round: any, id: string): View | undefined {
  const all: any[] = round?.boards?.[id]?.runs ?? [];
  if (!all.length) return undefined;
  const good = all.filter(run => run.ok);
  const runs = good.length ? good : all.filter(run => (run.steps ?? []).length);
  if (!runs.length) return { round, runs: all, ok: 0, total: () => undefined, totalMs: 0, poles: {}, areas: {}, groups: [], commits: commitLine(all[0]) };
  const total = (key: string) => {
    const values = runs.map(run => run.measures?.[key]).filter(Boolean);
    if (!values.length) return undefined;
    const ms = values.map((value: any) => value.ms);
    return { ms: median(ms), floorMs: median(values.map((value: any) => value.floorMs)), min: Math.min(...ms), max: Math.max(...ms), n: ms.length, recordedMs: median(values.map((value: any) => value.recordedMs ?? 0)) };
  };
  const poleNames = [...new Set(runs.flatMap(run => Object.keys(run.poles ?? {})))];
  const poles = Object.fromEntries(poleNames.map(name => [name, { ms: median(runs.map(run => run.poles?.[name]?.ms ?? 0)), floorMs: median(runs.map(run => run.poles?.[name]?.floorMs ?? 0)) }]));
  const perRunAreas = runs.map(run => {
    const sums: Record<string, number> = {};
    for (const step of run.steps ?? []) for (const [area, ms] of Object.entries(residualOf(step, Number(run.facts?.execFloorMs ?? 0)))) sums[area] = (sums[area] ?? 0) + ms;
    return sums;
  });
  const areas = Object.fromEntries(Object.keys(AREAS).map(area => [area, median(perRunAreas.map(sums => sums[area] ?? 0))]));
  const perRunGroups = runs.map(run => {
    const groups = new Map<string, { pole: string; tool: string; area: string; ms: number; floorMs: number; residualMs: number; example: string }>();
    for (const step of run.steps ?? []) {
      if (step.pole === "setup" || step.pole === "teardown") continue;
      const tool = step.tool ?? (step.pole === "edit→live" ? "follower" : "–");
      for (const [area, residual] of Object.entries(residualOf(step, Number(run.facts?.execFloorMs ?? 0)))) {
        const key = `${step.pole}|${tool}|${area}`;
        const group = groups.get(key) ?? { pole: step.pole, tool, area, ms: 0, floorMs: 0, residualMs: 0, example: step.name };
        group.residualMs += residual;
        groups.set(key, group);
      }
    }
    return groups;
  });
  const keys = [...new Set(perRunGroups.flatMap(groups => [...groups.keys()]))];
  const groups = keys.map(key => {
    const found = perRunGroups.map(map => map.get(key)).filter(Boolean) as Array<{ pole: string; tool: string; area: string; ms: number; floorMs: number; residualMs: number; example: string }>;
    return { ...found[0]!, residualMs: median(perRunGroups.map(map => map.get(key)?.residualMs ?? 0)) };
  });
  return { round, runs, ok: good.length, total, totalMs: median(runs.map(run => run.totalMs ?? 0)), poles, areas, groups, commits: commitLine(runs.at(-1)) };
}
function commitLine(run: any): string {
  const one = (commit: any) => (commit ? `${commit.head}${commit.dirtyFiles ? ` + ${commit.dirtyFiles} uncommitted file${commit.dirtyFiles === 1 ? "" : "s"} (${commit.dirtyHash})` : ""}` : "?");
  return `railway-local ${one(run?.commits?.railwayLocal)}, monorepo ${one(run?.commits?.monorepo)}`;
}
const firstWith = (id: string): any => history.find(round => (round.boards?.[id]?.runs ?? []).some((run: any) => run.ok)) ?? history.find(round => round.boards?.[id]);
const lastWith = (id: string): any => [...history].reverse().find(round => round.boards?.[id]);

interface Row {
  id: string;
  spec: any;
  base?: View;
  last?: View;
}
const rows: Row[] = ids.map(id => ({ id, spec: specs[id], base: firstWith(id) ? view(firstWith(id), id) : undefined, last: lastWith(id) ? view(lastWith(id), id) : undefined }));

// ---- pieces ------------------------------------------------------------------------------------------------------------

function change(base: number | undefined, last: number | undefined, same: boolean): string {
  if (base === undefined || last === undefined) return `<span class="muted">–</span>`;
  if (same) return `<span class="muted">baseline</span>`;
  const delta = last - base;
  const percent = base ? Math.round((delta / base) * 100) : 0;
  const tone = Math.abs(percent) < 5 ? "muted" : delta < 0 ? "ok" : "bad";
  return `<span class="${tone}">${delta < 0 ? "−" : "+"}${secs(Math.abs(delta))} (${percent > 0 ? "+" : ""}${percent}%)</span>`;
}
function spread(total: { min: number; max: number; n: number } | undefined): string {
  return total && total.n > 1 ? `<small>${total.n} runs, ${secs(total.min)} to ${secs(total.max)}</small>` : total ? `<small>1 run</small>` : "";
}

function threadCell(id: string): string {
  const night = model.boards?.[id];
  const latest = [...(threads.history ?? [])].reverse().find((round: any) => round.boards?.[id])?.boards?.[id];
  const wall = night?.threadWallSeconds ?? night?.mergeToLiveSeconds ?? night?.harnessWallSeconds;
  const who = typeof night?.model === "string" ? night.model : night?.model ? Object.values(night.model).join(", then ") : "";
  const base = night ? `<b class="num">${wall ?? "–"} s</b> <small>last night, ${esc(night.checks)} checks${who && who !== "none" ? `, ${esc(who.replace(/claude-/g, ""))}` : ", no model"}${night.toolCalls ? `; ${night.toolCalls.railway} railway calls, ${night.toolCalls.railwayStatus} of them status polls` : ""}</small>` : `<span class="muted">–</span>`;
  const now = latest ? `<b class="num">${latest.threadWallSeconds} s</b> <small>${esc(clock(latest.startedAt))}, ${esc(latest.checks)} checks${latest.toolCalls ? `; ${latest.toolCalls.railway} railway calls, ${latest.toolCalls.railwayStatus} status polls` : ""}</small>` : `<span class="muted">not run yet today</span>`;
  return `<div class="pair"><div><span class="k">Real thread, baseline</span>${base}</div><div><span class="k">Real thread, latest</span>${now}</div></div>`;
}

const FILMS: Record<string, string> = { S1: "S1-iterate.mp4", S2: "S2-verify.mp4", S3: "S3-build.mp4", S4: "S4-ship.mp4", S5: "S5-debug.mp4", S6: "S6-review.mp4", S7: "S7-resume.mp4", S8: "S8-no-iac.mp4", S9: "S9-parallel.mp4" };
/** Old model, door A, door B: the same story by replay and by real thread, with pass count, local touches and film. */
function doorTable(row: Row): string {
  const storyKey = row.spec.measures[0].key;
  const line = (door: string, name: string): string => {
    const rounds = allRounds.filter(round => doorOf(round) === door && round.boards?.[row.id]);
    const first = rounds.find(round => round.boards[row.id].runs.some((run: any) => run.ok)) ?? rounds[0];
    const last = rounds.at(-1);
    const replay = (round: any) => (round ? view(round, row.id)?.total(storyKey)?.ms : undefined);
    const threadRounds = (threads.history ?? []).filter((round: any) => doorOf(round) === door && round.boards?.[row.id]);
    const night = door === "old" ? model.boards?.[row.id] : undefined;
    const thread = threadRounds.at(-1)?.boards?.[row.id];
    const nightWall = night?.threadWallSeconds ?? night?.mergeToLiveSeconds;
    const film = thread?.film ?? (door === "old" ? `docs/video/${FILMS[row.id]}` : null);
    const none = `<td class="muted" colspan="6">door not built yet: no replay, no thread, no film</td>`;
    if (door !== "old" && !rounds.length && !threadRounds.length) return `<tr><th>${name}</th>${none}</tr>`;
    return `<tr><th>${name}</th>
      <td class="num">${secs(replay(first))}</td><td class="num">${secs(replay(last))}</td>
      <td class="num">${nightWall !== undefined && nightWall !== null ? `${nightWall} s <small>${esc(night.checks)}</small>` : threadRounds[0] ? `${threadRounds[0].boards[row.id].threadWallSeconds} s <small>${esc(threadRounds[0].boards[row.id].checks)}</small>` : "–"}</td>
      <td class="num">${thread ? `${thread.threadWallSeconds} s <small class="${thread.green ? "ok" : "bad"}">${esc(thread.checks)}</small>` : `<span class="muted">not run today</span>`}</td>
      <td class="num">${thread?.localTouches ?? (night?.toolCalls ? night.toolCalls.shell + night.toolCalls.fileChanges + (night.toolCalls.byTool?.Read ?? 0) : "–")}</td>
      <td>${film ? `<code>${esc(film)}</code>` : `<span class="muted">none</span>`}</td></tr>`;
  };
  return `<div class="scroll inner"><table class="grid wide"><tr><th>How the agent reaches the workspace</th><th>Replay, baseline</th><th>Replay, latest</th><th>Real thread, baseline</th><th>Real thread, latest</th><th>Local touches</th><th>Film</th></tr>
    ${line("old", "Old model: local checkout, followed in")}${line("A", "Door A: the host's agent runs in the sandbox")}${line("B", "Door B: agent outside, workspace tools")}</table></div>
    <p class="floor">Whole story (replay: the first measure above; real thread: the sum of its turns, last night's being the one-edit story). Checks passed are under each thread time. Local touches: shell commands, file reads and file changes the thread made on this machine.</p>`;
}

function jobCard(row: Row): string {
  const { spec, base, last } = row;
  const same = Boolean(base && last && base.round.id === last.round.id);
  const measures = (spec.measures as any[])
    .map((measure, index) => {
      const b = base?.total(measure.key);
      const l = last?.total(measure.key);
      if (!b && !l) return "";
      const residual = l ? l.ms - l.floorMs : undefined;
      return `<div class="measure${index === 0 ? " head" : ""}">
        <p class="what">${esc(measure.label)}${l?.recordedMs ? ` <span class="tag warn">${secs(l.recordedMs)} of it recorded last night, not re-run</span>` : ""}</p>
        <dl>
          <div><dt>Baseline</dt><dd class="num">${secs(b?.ms)}</dd>${spread(b)}</div>
          <div><dt>Latest</dt><dd class="num">${secs(l?.ms)}</dd>${spread(l)}</div>
          <div><dt>Change</dt><dd class="num">${change(b?.ms, l?.ms, same)}</dd></div>
          <div><dt>Floor</dt><dd class="num">${secs(l?.floorMs)}</dd></div>
          <div><dt>Still ours</dt><dd class="num strong">${secs(residual)}</dd></div>
        </dl>
        <p class="floor">Floor: ${esc(measure.floor)}.</p>
      </div>`;
    })
    .join("");
  const poles = last
    ? Object.entries(last.poles)
        .filter(([name]) => name !== "setup" && name !== "teardown")
        .sort((a, b) => b[1].ms - a[1].ms)
        .slice(0, 3)
        .map(([name, pole]) => `<li><b>${esc(name)}</b> <span class="num">${secs(pole.ms)}</span> <small>floor ${secs(pole.floorMs)}</small></li>`)
        .join("")
    : "";
  const state = !last ? `<span class="tag">not measured yet</span>` : last.ok === 0 ? `<span class="tag bad">latest run failed</span>` : last.ok < last.round.boards[row.id].runs.length ? `<span class="tag warn">${last.ok} of ${last.round.boards[row.id].runs.length} runs clean</span>` : "";
  const failed = last ? [...new Set(last.round.boards[row.id].runs.flatMap((run: any) => [...(run.failedSteps ?? []), ...(run.crashed ? [`crashed: ${String(run.crashed).split("\n")[0]}`] : [])]))].slice(0, 4) : [];
  const runNotes = last ? [...new Set(last.round.boards[row.id].runs.flatMap((run: any) => run.notes ?? []))] : [];
  const facts = last?.runs.at(-1)?.facts ?? {};
  const extra: string[] = [];
  if (facts.editNotLive && !facts.beatCannotHappen) facts.beatCannotHappen = { beat: "then edit → live", since: String(last?.round.startedAt ?? "").slice(0, 10), why: "with no IaC file an edit to the api's source does not go live on local Docker after railway_up: the old /health body was still served 45 s later" };
  if (facts.beatCannotHappen) extra.push(`<b class="bad">Story beat cannot happen today (${esc(facts.beatCannotHappen.since)}):</b> "${esc(facts.beatCannotHappen.beat)}". ${esc(facts.beatCannotHappen.why)}. Routed to the owner of the watcher and apply code.`);
  if (facts.tenEdits) extra.push(`Loop length used: ten edits (${esc(facts.tenEdits.mix)}).`);
  if (facts.codeAlternatives) extra.push(`Code alternatives: ${esc(facts.codeAlternatives)}.`);
  if (facts.feed) extra.push(`What the panel needs from rlocal's feed: one document, <code>/_rlocal/state.json</code> on the sandbox's canvas address, ${Math.round(facts.feed.bytes / 1024)} kB, ${secs(facts.feed.medianMs, 2)} per read from this machine; ${facts["s6.open.requests"]?.feedPolls ?? "?"} read(s) before first paint of live state.`);
  if (facts.execFloorMs) extra.push(`One empty exec session in this run: ${secs(facts.execFloorMs, 2)}.`);
  return `<article class="job" id="${row.id.toLowerCase()}">
    <header><span class="id">${row.id}</span><div><h3>${esc(spec.title)} ${state}</h3><p class="sub">${esc(spec.job)}.</p></div></header>
    ${measures || `<p class="muted">No measurement yet.</p>`}
    ${doorTable(row)}
    ${threadCell(row.id)}
    ${poles ? `<div class="poles"><span class="k">Longest poles now</span><ol>${poles}</ol></div>` : ""}
    ${failed.length ? `<ul class="notes bad">${failed.map(line => `<li>${esc(line)}</li>`).join("")}</ul>` : ""}
    ${runNotes.length || extra.length ? `<ul class="notes">${[...extra, ...runNotes.map(esc)].map(line => `<li>${line}</li>`).join("")}</ul>` : ""}
    <p class="prov">Replay of ${esc(spec.replayedFrom)}. Latest: ${last ? `${esc(clock(last.round.startedAt))}, ${esc(last.commits)}` : "–"}.${base && !same ? ` Baseline: ${esc(clock(base.round.startedAt))}, ${esc(base.commits)}.` : ""}</p>
  </article>`;
}

const POLES = ["first bring-up", "waiting for ready", "edit→live", "verification", "fork", "sweep", "save", "template start", "ship/apply", "panel/preview load", "local Docker", "teardown"];
function poleTable(): string {
  const head = `<tr><th>Pole</th>${rows.map(row => `<th>${row.id}</th>`).join("")}<th>All</th></tr>`;
  const body = POLES.map(pole => {
    let sum = 0;
    let floor = 0;
    const cells = rows
      .map(row => {
        const found = row.last?.poles[pole];
        if (!found || !found.ms) return `<td class="muted">·</td>`;
        sum += found.ms;
        floor += found.floorMs;
        const before = row.base && row.base.round.id !== row.last!.round.id ? row.base.poles[pole]?.ms : undefined;
        const tone = before === undefined ? "" : found.ms < before * 0.95 ? " ok" : found.ms > before * 1.05 ? " bad" : "";
        return `<td class="num${tone}" title="floor ${secs(found.floorMs)}${before !== undefined ? `; baseline ${secs(before)}` : ""}">${(found.ms / 1000).toFixed(found.ms >= 100_000 ? 0 : 1)}<small>${(found.floorMs / 1000).toFixed(0)}</small></td>`;
      })
      .join("");
    return `<tr><th>${esc(pole)}</th>${cells}<td class="num strong">${(sum / 1000).toFixed(0)}<small>${(floor / 1000).toFixed(0)}</small></td></tr>`;
  }).join("");
  return `<div class="scroll"><table class="grid">${head}${body}</table></div>`;
}

function residualTable(): string {
  const areas = Object.keys(AREAS);
  const head = `<tr><th>Job</th>${areas.map(area => `<th>${esc(AREAS[area]!.label)}${AREAS[area]!.doc ? `<small>${esc(AREAS[area]!.doc!.replace("docs/speed/", ""))}</small>` : ""}</th>`).join("")}<th>Still ours</th></tr>`;
  const totals: Record<string, number> = {};
  const body = rows
    .filter(row => row.last && row.last.runs.length)
    .map(row => {
      let sum = 0;
      const cells = areas
        .map(area => {
          const ms = row.last!.areas[area] ?? 0;
          sum += ms;
          totals[area] = (totals[area] ?? 0) + ms;
          return `<td class="num${ms ? "" : " muted"}">${ms ? (ms / 1000).toFixed(1) : "·"}</td>`;
        })
        .join("");
      return `<tr><th>${row.id} <small>${esc(row.spec.title)}</small></th>${cells}<td class="num strong">${(sum / 1000).toFixed(1)}</td></tr>`;
    })
    .join("");
  const foot = `<tr class="foot"><th>All nine</th>${areas.map(area => `<td class="num strong">${((totals[area] ?? 0) / 1000).toFixed(0)}</td>`).join("")}<td class="num strong">${(Object.values(totals).reduce((sum, ms) => sum + ms, 0) / 1000).toFixed(0)}</td></tr>`;
  return `<div class="scroll"><table class="grid wide">${head}${body}${foot}</table></div>`;
}

function openPoles(): string {
  const list: Array<{ id: string; pole: string; tool: string; area: string; now: number; before?: number; example: string }> = [];
  for (const row of rows) {
    if (!row.last) continue;
    const same = row.base?.round.id === row.last.round.id;
    for (const group of row.last.groups) {
      const before = same ? undefined : row.base?.groups.find(other => other.pole === group.pole && other.tool === group.tool && other.area === group.area)?.residualMs;
      list.push({ id: row.id, pole: group.pole, tool: group.tool, area: group.area, now: group.residualMs, before, example: group.example });
    }
  }
  const open = list.filter(entry => entry.now >= 1000 && (entry.before === undefined || entry.now > entry.before * 0.9)).sort((a, b) => b.now - a.now);
  const cut = list.filter(entry => entry.before !== undefined && entry.now <= entry.before * 0.9 && entry.before - entry.now >= 500).sort((a, b) => b.before! - b.now - (a.before! - a.now));
  const item = (entry: (typeof list)[number]) => `<li><span class="num sec">${secs(entry.now)}</span><span><b>${entry.id}</b> ${esc(entry.pole)}${entry.tool !== "–" ? ` · <code>${esc(entry.tool)}</code>` : ""} <span class="tag ${entry.area === "nobody" ? "warn" : ""}">${esc(AREAS[entry.area]!.label)}</span>${entry.before !== undefined ? ` <small>was ${secs(entry.before)}</small>` : ""}<small class="eg">${esc(entry.example.replace(/edit \d+\/10, /, "").slice(0, 110))}</small></span></li>`;
  return `<ol class="open">${open.slice(0, 60).map(item).join("") || `<li class="muted">None above one second.</li>`}</ol>
    ${cut.length ? `<h3 class="gap">Cut since the baseline</h3><ol class="open">${cut.slice(0, 30).map(item).join("")}</ol>` : `<p class="sub">Nothing has been cut since the baseline yet: every row above is as it was first measured.</p>`}`;
}

function roundsTable(): string {
  const body = history
    .map(round => {
      const boards = Object.entries(round.boards ?? {})
        .map(([id, board]: [string, any]) => `${id} ${board.runs.filter((run: any) => run.ok).length}/${board.runs.length}`)
        .join(", ");
      const first: any = Object.values(round.boards ?? {})[0];
      return `<tr><th class="mono">${esc(round.id)}</th><td>${esc(clock(round.startedAt))}</td><td>${esc(round.note ?? "")}</td><td>${esc(boards)}</td><td class="mono">${esc(commitLine(first?.runs?.[0]))}</td></tr>`;
    })
    .join("");
  return `<div class="scroll"><table class="grid wide left"><tr><th>Round</th><th>Started</th><th>Label</th><th>Boards (clean runs / runs)</th><th>Commits at its first board</th></tr>${body}</table></div>`;
}

// ---- the "before" column, assembled from reports that already exist (no old-model round was run for it) -------------
const speed = read("bench-speed.json");
const speed12 = read("bench-speed-n12.json");
const probe = read("probe-s1.json");
function beforeTable(): string {
  const scenario = (report: any, name: string) => report?.scenarios?.[name]?.median;
  const line = (jobs: string, what: string, report: any, name: string): string => {
    const found = scenario(report, name);
    if (!found) return "";
    const floor = found.platform + (found.phases ?? []).filter((phase: any) => /build of|pre-deploy command/.test(phase.phase)).reduce((sum: number, phase: any) => sum + phase.ms, 0);
    return `<tr><th>${esc(what)}<small>${esc(name)}, ${report.scenarios[name].runs.length} run(s)</small></th><td>${jobs}</td><td class="num">${secs(found.totalMs)}</td><td class="num">${secs(floor)}</td><td class="num strong">${secs(found.totalMs - floor)}</td></tr>`;
  };
  const body = [
    line("S1 S3 S5 S6 S7", "Cold start: web + api on a fork of production, to READY and answering", speed, "context-cold-start"),
    line("S1 S5", "One api source edit: save → live → verified", speed, "iterate-source"),
    line("S1 S3", "A new SQL migration: save → applied → verified", speed, "iterate-migration"),
    line("S3", "A Railway-file change: save → new deployment → verified", speed, "iterate-railway-file"),
    line("S3", "A dependency change: save → rebuilt → verified", speed, "iterate-dependency"),
    line("S2", "One fork online", speed, "forks-1-online"),
    line("S2", "Four forks online", speed, "forks-4-online"),
    line("S2", "railway_sweep over four forks", speed, "forks-4-sweep"),
    line("S9", "Twelve forks online", speed12, "forks-12-online"),
    line("S7", "railway_save", speed, "context-save-template"),
    line("S7", "Start from the template, to READY and answering", speed, "context-template-start"),
    line("all", "Destroy, until the platform lists nothing", speed, "context-teardown"),
  ].join("");
  const threadsLine = ids.map(id => model.boards?.[id]).filter(Boolean).map((entry: any) => `<tr><th>${entry.board}<small>${esc(entry.report)}</small></th><td class="num">${entry.threadWallSeconds ?? entry.mergeToLiveSeconds ?? entry.harnessWallSeconds ?? "–"} s</td><td>${esc(typeof entry.model === "string" ? entry.model : Object.values(entry.model ?? {}).join(", then "))}</td><td class="num">${esc(entry.checks)}</td><td class="num">${entry.toolCalls ? `${entry.toolCalls.railway} (${entry.toolCalls.railwayStatus} status polls)` : "–"}</td><td class="num">${entry.toolCalls ? entry.toolCalls.shell + entry.toolCalls.fileChanges : "–"}</td></tr>`).join("");
  return `<div class="scroll"><table class="grid wide"><tr><th>First model, replayed with no model in the loop (commit 1c6528d)</th><th>Jobs</th><th>Median</th><th>Floor</th><th>Ours</th></tr>${body}</table></div>
  <p class="sub">From <code>test/reports/bench-speed.json</code> and <code>bench-speed-n12.json</code>, measured on 1c6528d before the speed push. Floor here is the report's platform phases plus its build and pre-deploy command phases. A twelve-way sweep was not in that run.</p>
  <div class="scroll"><table class="grid wide"><tr><th>First model, real threads (last night's green runs)</th><th>Thread wall</th><th>Model</th><th>Checks</th><th>Railway tool calls</th><th>Local touches (shell + edits)</th></tr>${threadsLine}</table></div>
  <p class="sub">From the filmed runs' reports in <code>docs/video/runs</code>. S4 is merge → live from <code>test/reports/ship.json</code>; S6 is the review harness's own wall time. These are the one-edit stories.</p>
  ${probe ? `<h3 class="gap">Door B: the probe's S1 runs</h3><pre>${esc(JSON.stringify(probe.summary ?? probe.numbers ?? Object.keys(probe), null, 1).slice(0, 1500))}</pre><p class="sub">From <code>test/reports/probe-s1.json</code>, as that agent recorded it.</p>` : `<p class="sub"><b>Door B and door A:</b> no numbers yet. The first corrected-model numbers will be the probe's S1 runs (<code>test/reports/probe-s1.json</code>), shown here under door B when that file exists.</p>`}
  <p class="sub"><b>Floors known for the corrected model:</b> one round trip on a held stream to the VM is 316 ms on this raildev (distance, not code); a file operation inside the VM is about 1 ms.</p>`;
}

const measured = rows.filter(row => row.last && row.last.runs.length);
const stillOurs = measured.reduce((sum, row) => sum + Object.values(row.last!.areas).reduce((inner, ms) => inner + ms, 0), 0);
const unowned = measured.reduce((sum, row) => sum + (row.last!.areas.nobody ?? 0), 0);
const lastRound = history.at(-1);

const page = `<title>Speed scoreboard</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>
  :root {
    --bg: #FAFAFA; --card: #FFFFFF; --line: #DCDCE0; --hair: #ECEBEF; --text: #13111C; --text-2: #55536A; --muted: #6C6B7B;
    --accent: #6E31AA; --accent-soft: #F3EBFB; --ok: #2C6A4D; --ok-soft: #E3F3EB; --warn: #7E6113; --warn-soft: #FBF3DC; --bad: #912422; --bad-soft: #FBECEC;
    --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    color-scheme: light;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #13111C; --card: #181622; --line: #33323E; --hair: #211F2D; --text: #FFFFFF; --text-2: #C4C3CC; --muted: #A1A0AB;
      --accent: #B783EC; --accent-soft: #2A1A3E; --ok: #72C09C; --ok-soft: #1C362A; --warn: #EAC153; --warn-soft: #2A2210; --bad: #E27573; --bad-soft: #2E1414;
      color-scheme: dark;
    }
  }
  :root[data-theme="dark"] {
    --bg: #13111C; --card: #181622; --line: #33323E; --hair: #211F2D; --text: #FFFFFF; --text-2: #C4C3CC; --muted: #A1A0AB;
    --accent: #B783EC; --accent-soft: #2A1A3E; --ok: #72C09C; --ok-soft: #1C362A; --warn: #EAC153; --warn-soft: #2A2210; --bad: #E27573; --bad-soft: #2E1414;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 400 15px/1.55 var(--sans); -webkit-font-smoothing: antialiased; overflow-x: hidden; }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 40px 16px 80px; }
  h1, h2, h3 { margin: 0; font-weight: 600; letter-spacing: -0.02em; text-wrap: balance; }
  h1 { font-size: clamp(26px, 5vw, 38px); line-height: 1.15; }
  h2 { font-size: 21px; margin-top: 56px; }
  h3 { font-size: 16px; }
  h3.gap { margin-top: 28px; }
  p { margin: 0; }
  code, .mono { font-family: var(--mono); font-size: 0.87em; overflow-wrap: anywhere; }
  :not(pre) > code { background: var(--hair); border-radius: 4px; padding: 1px 4px; }
  small { color: var(--muted); font-size: 12px; font-weight: 400; }
  .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .muted { color: var(--muted); } .ok { color: var(--ok); } .bad { color: var(--bad); } .strong { font-weight: 600; }
  .lede { color: var(--text-2); font-size: 17px; max-width: 68ch; margin-top: 12px; }
  .sub { color: var(--muted); max-width: 76ch; margin-top: 6px; }
  .tally { display: flex; flex-wrap: wrap; gap: 14px 32px; margin-top: 24px; }
  .tally div { display: flex; flex-direction: column; }
  .tally b { font: 600 26px/1.1 var(--sans); font-variant-numeric: tabular-nums; }
  .tally span { color: var(--muted); font-size: 13px; }
  .tag { display: inline-block; font: 500 12px/1.5 var(--sans); padding: 0 7px; border-radius: 999px; background: var(--hair); color: var(--text-2); vertical-align: 1px; }
  .tag.warn { background: var(--warn-soft); color: var(--warn); } .tag.bad { background: var(--bad-soft); color: var(--bad); }
  .k { display: block; color: var(--muted); font-size: 12px; margin-bottom: 2px; }
  .jobs { display: grid; gap: 16px; margin-top: 20px; }
  .job { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 18px; min-width: 0; }
  .job header { display: flex; gap: 12px; align-items: baseline; margin-bottom: 6px; }
  .job .id { font: 600 13px/1 var(--mono); color: var(--accent); background: var(--accent-soft); border-radius: 6px; padding: 5px 7px; flex: none; }
  .measure { border-top: 1px solid var(--hair); padding: 12px 0 10px; }
  .measure .what { font-weight: 500; }
  .measure.head .what { font-size: 16px; }
  .measure dl { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px 12px; margin: 8px 0 0; }
  .measure dl div { min-width: 0; display: flex; flex-direction: column; }
  .measure dt { color: var(--muted); font-size: 12px; }
  .measure dd { margin: 0; font-size: 17px; }
  .measure.head dd { font-size: 21px; font-weight: 600; }
  .measure dd span { font-size: 13px; font-weight: 500; white-space: normal; }
  .floor { color: var(--muted); font-size: 12.5px; margin-top: 6px; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 20px; border-top: 1px solid var(--hair); padding-top: 12px; }
  .pair b { font-size: 16px; margin-right: 6px; }
  .poles { border-top: 1px solid var(--hair); margin-top: 12px; padding-top: 12px; }
  .poles ol { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 6px 22px; }
  .notes { margin: 12px 0 0; padding-left: 18px; color: var(--text-2); font-size: 13.5px; }
  .notes.bad { color: var(--bad); }
  .notes li { overflow-wrap: anywhere; }
  .prov { color: var(--muted); font-size: 12px; margin-top: 12px; overflow-wrap: anywhere; }
  .scroll.inner { margin: 4px 0 0; border-radius: 8px; }
  .scroll { overflow-x: auto; margin-top: 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
  table.grid { border-collapse: collapse; width: 100%; min-width: 620px; font-size: 13.5px; }
  table.grid.wide { min-width: 760px; }
  table.grid th, table.grid td { padding: 8px 10px; text-align: right; border-bottom: 1px solid var(--hair); vertical-align: top; }
  table.grid tr:last-child th, table.grid tr:last-child td { border-bottom: 0; }
  table.grid th:first-child { text-align: left; font-weight: 500; position: sticky; left: 0; background: var(--card); }
  table.grid tr:first-child th { color: var(--muted); font-weight: 500; font-size: 12.5px; }
  table.grid.left td, table.grid.left th { text-align: left; }
  table.grid small { display: block; }
  table.grid tr.foot td, table.grid tr.foot th { border-top: 1px solid var(--line); }
  ol.open { list-style: none; margin: 16px 0 0; padding: 0; background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
  ol.open li { display: grid; grid-template-columns: 72px minmax(0, 1fr); gap: 10px; padding: 9px 14px; border-bottom: 1px solid var(--hair); }
  ol.open li:last-child { border-bottom: 0; }
  ol.open .sec { font-weight: 600; text-align: right; }
  ol.open .eg { display: block; }
  pre { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px; overflow-x: auto; font: 12.5px/1.6 var(--mono); margin: 16px 0 0; }
  @media (max-width: 560px) {
    .measure dl { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .pair { grid-template-columns: 1fr; }
    .job { padding: 14px; }
    .job header { flex-direction: column; gap: 8px; }
  }
</style>
<div class="wrap">
  <h1>Speed scoreboard: nine jobs, where the seconds go</h1>
  <p class="lede">Each storyboard is a job with its own measure of speed. For each: the baseline, the latest measurement, the floor (the part that is the platform, or the real build or command itself, measured in the same run), and what is still ours. Measured on raildev, on the real app, with the code as it stands in the two repositories (commits on every row).</p>
  <p class="sub">Two instruments. The <b>scripted replay</b> calls the MCP server's tools in the order a real thread did, with no model, and tags every step: it locates the poles and re-measures quickly. The <b>real thread</b> column is a T3 Code thread doing the story: last night's green runs are its baseline (one-edit versions of the stories). All of today's numbers are taken on the <b>local-edit model</b>: the agent edits a checkout on this machine and rlocal follows it into the sandbox. That model is under redesign; these are the before.</p>
  <div class="tally">
    <div><b>${measured.length} / ${ids.length || 9}</b><span>jobs measured</span></div>
    <div><b>${(stillOurs / 1000).toFixed(0)} s</b><span>still ours across them, above the floors</span></div>
    <div><b>${(unowned / 1000).toFixed(0)} s</b><span>of that in nobody's area</span></div>
    <div><b>${history.length}</b><span>measurement round${history.length === 1 ? "" : "s"}; latest ${esc(clock(lastRound?.startedAt))}</span></div>
  </div>

  <h2>Before: the first model, from reports that already exist</h2>
  <p class="sub">No old-model round of the nine replays was run for this column: the exclusive raildev lock is the build's bottleneck and the local-edit model is being replaced. What exists is below. The replay history is empty: the runs started on 12-05 were stopped before they produced a clean board. Two smoke runs were made that day and are not in the history: S4, live plan 9.2 to 10.5 s and live verification 13.9 to 14.6 s (against a ship copy that already holds the merge; apply 39.3 s and the two deployments 109.5 s are last night's); S8, no file → running locally and checked 30.3 s, with the "then edit → live" beat not happening (fixed since in bc293a4, not re-measured).</p>
  ${beforeTable()}

  <h2>The nine jobs</h2>
  <p class="sub">The first line of each job is its whole story from the ask to the outcome; the lines under it are the loops and beats inside. "Still ours" is latest minus floor.</p>
  <div class="jobs">${rows.map(jobCard).join("\n")}</div>

  <h2>Seconds still ours, by job and by owner</h2>
  <p class="sub">Each step's time above its floor, in seconds. A step's exec sessions are counted at the cost of one empty session measured in the same run and given to Backboard; the rest goes to the area that owns the step. "Nobody's yet": the ship stand-in and <code>railway config apply</code>, the dashboard panel's own page, local Docker bring-up, and requests over the public address.</p>
  ${residualTable()}

  <h2>Poles across the jobs</h2>
  <p class="sub">Latest seconds per pole and job; the small figure under each is its floor. Green and red mark a move of more than 5% against the baseline.</p>
  ${poleTable()}

  <h2>Open poles, largest first</h2>
  <p class="sub">Every group of steps (job, pole, tool) with more than a second above its floor that has not come down by a tenth since its baseline.</p>
  ${openPoles()}

  <h2>Not replayed, and gaps</h2>
  <ul class="notes">
    <li><b>S4:</b> only the merge's plan and the verification are measured live. <code>railway config apply</code> and the platform's two deployments would change the ship copy, a fixture this benchmark may not modify; their seconds are last night's (<code>test/reports/ship.json</code>) and are marked as recorded.</li>
    <li><b>S9, and the tail of S2:</b> code alternatives are not yet possible. Candidates are commands only; the story "three implementations, each built in its own fork, compared, one kept" has no baseline until the workspace design lands.</li>
    <li><b>Real threads at realistic length</b> (ten edits, a second fix attempt, an edit after the comparison) have not been run: the storyboard harnesses ask for the one-edit stories. The replay runs the longer loops; the counts are on each job.</li>
    <li><b>Token mint</b> (<code>raildev token</code>, once per MCP server process) is in no job measure; it exists only on raildev.</li>
    <li><b>Teardown</b> is measured and shown as a pole, but is in no job measure: the stories end with the sandbox left running.</li>
  </ul>

  <h2>Rounds</h2>
  ${roundsTable()}

  <h2>Reproduce</h2>
  <pre>npm run bench:boards -- --only S1,S5 --runs 3     # appends a round to test/reports/bench-boards.json
npm run speed                                      # rebuilds this page from the history</pre>
  <p class="sub">Every step of every run, with its seconds, floor, exec sessions and the commits it ran on, is in <code>test/reports/bench-boards.json</code>. The floors come from timestamps the product writes (<code>RLOCAL_TIMING_FILE</code> marks on this machine, the events file in the sandbox) and from the commands' own reported durations.</p>
</div>
`;
mkdirSync(HERE, { recursive: true });
writeFileSync(join(HERE, "index.html"), page);
console.log(`wrote docs/speed/index.html: ${measured.length} job(s) measured, ${history.length} round(s), ${(stillOurs / 1000).toFixed(0)} s still ours`);
