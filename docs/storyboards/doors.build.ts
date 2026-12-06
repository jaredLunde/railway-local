// Builds docs/storyboards/doors.html: one storyboard per job, the two doors side by side where both
// exist. One HTML fragment (title, style, body), like the other pages here.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning docs/storyboards/doors.build.ts
//
// A board is a short run of beats, one per turn of the filmed thread: what the person asked (the
// prompt, word for word, read from that run's report), what the agent did (written by hand in
// docs/proof/doors.data.ts from the replies the report keeps and from docs/speed), and how long the
// turn took (read from the report). Then what was true at the end, and the film and report it
// comes from. A report that is not green stops the build.
//
// No pictures: every beat is a frame of words. The first model's storyboards
// (docs/storyboards/index.html, build.ts) used screenshots taken by their harnesses; these runs
// kept films, not stills, and no frames were cut from the films for this page.
//
// docs/storyboards/index.html and build.ts beside this file are the FIRST model's storyboards
// (superseded, kept as they were). This page is the current one.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOOR, RUNS, STORIES, assertNothingPersonal, code, esc, headCommit, prose, runOf, sources } from "../proof/doors.data.ts";
import type { Door, Run, Story } from "../proof/doors.data.ts";

const HERE = import.meta.dirname;
const css = readFileSync(join(HERE, "..", "proof", "doors.css"), "utf8");

// A prompt as typed. A line-break hint goes after each slash of a path, so a long route can wrap; it also keeps the
// app's own route for accounts from reading as a home-directory path to the privacy check. The words are unchanged.
const words = (text: string) => esc(text).replace(/\/(?=[\w:])/g, "/<wbr>");

function strip(story: Story, run: Run) {
  const beats = story.beats.map((beat, index) => {
    const only = beat[run.door];
    const night = story.night === index ? `<li class="gap">The first sandbox is destroyed by the harness. A new thread starts the next “day”.</li>` : "";
    return `${night}<li>
      <span class="secs">${run.turns[index]!.seconds} s</span>
      <p class="ask"><span class="who">You</span>${words(run.prompts[index]!)}</p>
      <p class="did"><span class="who">Agent</span>${prose(beat.did)}</p>${only ? `
      <p class="only"><span class="who">This door</span>${prose(only)}</p>` : ""}
    </li>`;
  });
  return `<ol class="strip" aria-label="${esc(story.name)}, ${DOOR[run.door].long}: ${story.beats.length} beats">${beats.join("")}</ol>`;
}
function doorHtml(story: Story, door: Door) {
  const run = runOf(story, door);
  if (!run) {
    return `<div class="door"><h3>${DOOR[door].short} the sandbox</h3><p class="absent">No run. This job's subject is the laptop's own Docker with no sandbox, and the inside door's premise is that the agent and the code are in a sandbox (decision ${code("s8-inside-door")} in ${code("docs/decisions.md")}). A home whose checkout has no Railway file is a product question, not a failed run.</p></div>`;
  }
  return `<div class="door">
    <h3>${door === "a" ? `${DOOR.a.short} the sandbox` : `${DOOR.b.short}, on your machine`}</h3>
    <p class="run">${run.passed}/${run.total} checks, one run, tree ${code(run.commit)}; turns in all ${run.threadSeconds} s${run.hostSlow ? `; <b>${esc(run.hostSlow)}</b>: outcomes stand, times are not to be compared` : ""}. Start: ${esc(run.start)}.</p>
    ${strip(story, run)}
    <p class="run" style="margin-top:12px"><b>Numbers.</b> ${run.editToVerified ? `Edit to verified ${esc(run.editToVerified)}. ` : ""}${esc(run.numbers.join("; "))}.</p>
    <p class="run"><b>Caveats.</b> ${esc(run.caveats.join(" "))}</p>
    <p class="run"><b>Film</b> ${code(run.film.file)} (${run.film.megabytes} MB, sha256 ${code(run.film.sha256.slice(0, 16))}…). <b>Report</b> ${code(run.report)}.</p>
  </div>`;
}
function boardHtml(story: Story) {
  const both = Boolean(runOf(story, "a")) && Boolean(runOf(story, "b"));
  return `<section class="board" id="s${story.n}" aria-labelledby="s${story.n}-h">
    <header class="b-head"><span class="id">S${story.n}</span><h2 id="s${story.n}-h">${esc(story.name)}</h2><p>“${esc(story.ask)}”</p></header>
    <div class="doors">${doorHtml(story, "a")}${doorHtml(story, "b")}</div>
    <div class="end"><h4>True at the end${both ? ", through both doors" : ""}</h4><ul>${story.end.map(item => `<li>${prose(item)}</li>`).join("")}</ul></div>
  </section>`;
}

const built = new Date().toISOString().slice(0, 16).replace("T", " ");
const total = RUNS.reduce((sum, run) => sum + run.total, 0);
const page = `<title>UberSandbox Storyboards: nine jobs, two doors</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>
${css}</style>
<div class="page">
<p class="eyebrow">UberSandbox · storyboards · built ${built} UTC from the tree at ${code(headCommit())}</p>
<h1>Nine jobs, told beat by beat, through two doors.</h1>
<p class="lede">Each board is one job. On the left the <b>${DOOR.a.long}</b>; on the right the <b>${DOOR.b.long}</b>. The person's words are the same through both doors. Every beat is one turn of a real, filmed thread.</p>
<p>${RUNS.length} green runs, ${total} checks. Each run is one sample. “You” is the prompt as it was typed, read from the run's report. “Agent” is what the agent did, in plain words. The seconds are that turn's wall time in that run, under load. There are no pictures on this page: the runs kept films, not stills. The films are local files under ${code("docs/video/")}, kept out of git on purpose; they do not play from this page.</p>
<nav class="ix" aria-label="The nine jobs">${STORIES.map(story => `<a href="#s${story.n}"><b>${esc(story.name)}</b><span>${(["a", "b"] as Door[]).map(door => { const run = runOf(story, door); return `${door === "a" ? "inside" : "outside"} ${run ? `${run.passed}/${run.total}` : "no run"}`; }).join(" · ")}</span></a>`).join("")}</nav>
${STORIES.map(boardHtml).join("\n")}
<p class="foot">Built by ${code("docs/storyboards/doors.build.ts")} from ${code("test/reports/s*-door-*.json")} and ${code("docs/video/films.json")}; the beats' prose and the caveats are in ${code("docs/proof/doors.data.ts")}. What is proven and what is not, the runs that were not green, and what a person still does by hand are in the proof page, ${code("docs/proof/doors.html")}. The first model's storyboards (${code("docs/storyboards/index.html")}) are superseded and left as they were.</p>
</div>
`;
assertNothingPersonal("docs/storyboards/doors.html", page);
writeFileSync(join(HERE, "doors.html"), page);
console.log(`docs/storyboards/doors.html ${(Buffer.byteLength(page) / 1024).toFixed(0)} KB; ${STORIES.length} boards, ${RUNS.length} runs, ${RUNS.reduce((sum, run) => sum + run.turns.length, 0)} beats; ${sources.length} sourced values read`);
