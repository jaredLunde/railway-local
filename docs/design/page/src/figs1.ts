// Figures for sections 1 to 3: the whole system, what may change, the agent's home, the nine stories.
import { A, F, N, Q, T, TL, X, box, cyl, esc, line, rect, repo, wrap, zone } from "./draw.ts";

export const figs: Record<string, string> = {};

// ---- The whole system on one map --------------------------------------------------------------
figs.system = F("f-system", 960, 480, "The whole system: on the user's machine the agent host, the MCP server with the rlocal client, and the user's repository; in Railway the gateway, Backboard and the platform; in the sandbox VM the workspace core (daemon), the workspace git repository, the app's services, forked volumes and the guard; production's volumes are forked copy-on-write and never written. Two ways in reach the same core: home inside over SSH, home outside over one held exec stream. Work leaves as git bundles into the user's repository.", 860, () => [
  zone(20, 20, 220, 440, "user", "User's machine"),
  zone(330, 20, 180, 316, "rail", "Railway"),
  zone(330, 356, 180, 104, "prod", "Production environment"),
  zone(620, 20, 320, 440, "vm", "Sandbox VM"),
  // user's machine
  box(40, 56, 180, 46, ["Agent host", "T3 Code, Claude Code"]),
  box(40, 128, 180, 54, ["MCP server + rlocal client", "workspace tools,", "attached client: export"]),
  repo(40, 372, 180, 58, ["User's repository", "the work, as git refs"]),
  // railway
  box(350, 56, 140, 126, ["Gateway", "(tcp-proxy)", "SSH, exec stream,", "Files API"]),
  box(350, 208, 140, 46, ["Backboard", "API, idle timer"]),
  box(350, 276, 140, 44, ["Platform", "VMs, volumes"]),
  cyl(350, 384, 62, 62, ["Volumes"]),
  box(424, 392, 68, 46, ["Services"]),
  // sandbox
  box(640, 56, 280, 46, ["Agent at home inside", "host's server, agent session, its tools"], "new"),
  box(640, 128, 200, 54, ["Workspace core (daemon)", "numbers changes, rebuilds,", "seals, snapshots, exports"], "acc new"),
  box(640, 212, 132, 56, ["Services", "the app's containers"]),
  repo(788, 212, 132, 56, ["Workspace", "git repository"], "new"),
  cyl(640, 300, 132, 72, ["Forked volumes", "copy of production's"]),
  box(640, 396, 132, 44, ["Guard", "private network refused"]),
  // ways in
  A([[220, 79], [350, 79]], "SSH", { c: "acc" }),
  A([[490, 79], [640, 79]], "home inside (door A)", { c: "acc" }),
  A([[220, 148], [350, 148]], "one held stream", { c: "acc" }),
  A([[490, 148], [640, 148]], "home outside (door B)", { c: "acc" }),
  A([[640, 170], [490, 170]], "git bundles", { ly: 185 }),
  A([[350, 170], [220, 170]], "git bundles", { ly: 185 }),
  A([[130, 102], [130, 128]], "MCP"),
  A([[70, 182], [70, 372]], "git fetch", {}),
  A([[170, 182], [170, 231], [350, 231]], "GraphQL: create, fork,", { ly: 224, lx: 262 }),
  T(262, 246, "checkpoint, heartbeat, destroy", "lb", "middle"),
  A([[420, 254], [420, 276]], "gRPC"),
  A([[490, 298], [620, 298]], "boots, mounts forks", { ly: 291 }),
  A([[381, 320], [381, 384]], "copy-on-write fork", { lx: 389, ly: 349 }),
  // inside the VM
  A([[885, 102], [885, 212]], "writes files", { lx: 879, la: "end", ly: 201 }),
  A([[810, 182], [810, 212]], "watches", { lx: 804, la: "end", ly: 201 }),
  A([[700, 182], [700, 212]], "builds", { lx: 694, la: "end", ly: 201 }),
  A([[706, 268], [706, 300]], "read, write", { ly: 288 }),
  A([[640, 418], [528, 418]], "", { c: "stop", dash: true, none: true }),
  X(528, 418), T(578, 410, "refused", "lb stop", "middle"),
]);

// ---- What may be changed ---------------------------------------------------------------------
figs.scope = F("f-scope", 960, 150, "Seven layers in a row from the agent host to the VM image. Three may be changed: the MCP server, rlocal (client and in-sandbox core) and Backboard. Four are fixed: the agent host, tcp-proxy, the orchestrator with stacker and runtime, and the VM image.", 820, () => {
  const items: [string, string, boolean][] = [
    ["Agent host", "T3 Code, Claude Code", false], ["MCP server", "tools, wording, views", true], ["rlocal", "client and in-sandbox core", true],
    ["Backboard", "API, lifecycle, capture", true], ["tcp-proxy", "gateway", false], ["Orchestrator, stacker,", "runtime", false], ["VM image", "and VM boot", false],
  ];
  const w = 124, gap = 8, x0 = 20;
  return [
    items.map(([a, b, ours], i) => box(x0 + i * (w + gap), 44, w, 56, [a, b], ours ? "acc" : "fixed")),
    T(x0, 28, "MAY BE CHANGED", "zt tx-acc"), rect(x0 + 110, 20, 22, 10, "bx acc", 2),
    T(x0 + 160, 28, "FIXED FOR THIS WORK", "zt"), rect(x0 + 304, 20, 22, 10, "bx fixed", 2),
    T(x0, 126, "raildev only. Never staging or production. No warm pool of VMs. VM boot is not optimised around.", "s"),
  ];
});

// ---- The agent's home, and how forks are reached ---------------------------------------------
function home(inside: boolean): string {
  const id = inside ? "f-home-in" : "f-home-out";
  const aria = inside
    ? "Home inside: the agent runs in the base sandbox and edits its own workspace with its own file tools. It is outside every fork and reaches each of the three forks through the same six workspace tools, relayed through the attached client on the user's machine, about two round trips per call."
    : "Home outside: the agent runs on the user's machine and reaches the base sandbox and each of the three forks through the six workspace tools.";
  return F(id, 470, 350, aria, 0, () => {
    const out: unknown[] = [zone(10, 34, 140, 306, "user", "User's machine"), zone(170, 34, 290, 122, "vm", "Base sandbox")];
    const forkY = [176, 232, 288];
    forkY.forEach((y, i) => out.push(zone(250, y, 210, 46, "vm", ""), T(262, y + 27, `fork ${i + 1}`, "s"), repo(304, y + 8, 72, 30, ["code"], "new"), cyl(386, y + 6, 64, 34, ["data"])));
    out.push(repo(300, 66, 72, 56, ["code"], "new"), cyl(384, 62, 66, 64, ["data"]));
    if (inside) {
      out.push(box(22, 62, 116, 64, ["Host window", "+ attached client", "holds the door"]));
      out.push(box(184, 62, 96, 64, ["Agent", "at home here"], "acc new"));
      out.push(A([[138, 76], [184, 76]], "", {}), T(161, 71, "SSH", "lb", "middle"));
      out.push(A([[184, 110], [138, 110]], "", { c: "acc" }));
      out.push(A([[280, 94], [300, 94]], "", { c: "acc" }), T(290, 146, "its own file tools", "lb acc", "middle"));
      forkY.forEach(y => out.push(A([[80, 126], [80, y + 23], [250, y + 23]], "", { c: "acc" })));
      out.push(TL(86, 150, ["the six tools, relayed", "by the attached client:", "about 2R (unmeasured)"], "lb acc", "start", 13));
    } else {
      out.push(box(22, 62, 116, 64, ["Agent", "at home here"], "acc"));
      out.push(A([[138, 94], [300, 94]], "the six tools", { c: "acc", ly: 86, lx: 219 }));
      forkY.forEach(y => out.push(A([[80, 126], [80, y + 23], [250, y + 23]], "", { c: "acc" })));
      out.push(TL(86, 152, ["the six tools:", "R per call"], "lb acc", "start", 13));
    }
    out.push(T(12, 20, inside ? "HOME INSIDE (DOOR A): AT HOME IN THE BASE, OUTSIDE EVERY FORK" : "HOME OUTSIDE (DOOR B): OUTSIDE THE BASE AND EVERY FORK", "zt tx-acc"));
    return out;
  });
}
figs.homeOut = home(false);
figs.homeIn = home(true);

// ---- Nine stories as small multiples ----------------------------------------------------------
interface Mini { id: string; name: string; ask: string; kind: "one" | "forks" | "local" | "ship" | "review" | "resume"; n?: string; data: string; end: string[]; aOpen?: boolean }
const minis: Mini[] = [
  { id: "S1", name: "Iterate", ask: "Change this, show me.", kind: "one", data: "fork", end: ["commits and the", "WIP commit, in the", "user's repository"] },
  { id: "S2", name: "Verify a migration", ask: "Which of these is safe on real data?", kind: "forks", n: "3", data: "fork", end: ["a verdict per fork;", "the kept fork", "becomes home"] },
  { id: "S3", name: "Build", ask: "Build this feature.", kind: "one", data: "fork", end: ["as S1, after", "failures are read", "and fixed"] },
  { id: "S4", name: "Ship", ask: "Ship it.", kind: "ship", data: "", end: ["one tool from", "either home;", "nothing merges", "unverified"] },
  { id: "S5", name: "Debug", ask: "Why is this broken?", kind: "one", data: "fork", end: ["a fix on an", "exported branch"] },
  { id: "S6", name: "Review", ask: "Let me look.", kind: "review", data: "fork", end: ["a review of a", "commit id; approval", "is the person's merge"] },
  { id: "S7", name: "Resume", ask: "Carry on from yesterday.", kind: "resume", data: "fork", end: ["the same", "workspace; then", "as S1 or S3"] },
  { id: "S8", name: "Local, no Railway file", ask: "Run this here.", kind: "local", data: "", end: ["the files are", "already the user's;", "no export"] },
  { id: "S9", name: "Try it n ways", ask: "Try these approaches.", kind: "forks", n: "12", data: "fork", end: ["compare; keep one;", "each approach's", "branch exported"] },
];
function mini(m: Mini): string {
  return F(`f-mini-${m.id.toLowerCase()}`, 340, 190, `${m.id} ${m.name}. Ask: ${m.ask} Ends: ${m.end.join(" ")}`, 0, () => {
    const out: unknown[] = [T(12, 22, m.id, "mono tx-acc"), T(38, 22, m.name, "t"), T(12, 40, `“${m.ask}”`, "s")];
    const A1 = (y: number) => [rect(12, y - 10, 22, 20, "bx acc", 10), T(23, y + 4, y < 100 ? "A" : "B", "mono", "middle")];
    if (m.kind === "local") {
      out.push(zone(12, 56, 190, 92, "user", "User's machine"), box(20, 84, 58, 50, ["Agent"], "acc"), repo(98, 84, 96, 50, ["directory"]), A([[78, 109], [98, 109]], "", { c: "acc" }));
    } else if (m.kind === "review") {
      out.push(box(12, 78, 60, 50, ["Person"], "acc"), zone(98, 56, 106, 92, "vm", "Sandbox"), box(106, 82, 90, 26, ["preview"]), repo(106, 114, 90, 26, ["commit"], "new"), A([[72, 95], [106, 95]], "", { c: "acc" }), A([[72, 120], [106, 127]], "", { c: "acc" }), T(12, 164, "through the panel", "s"));
    } else if (m.kind === "ship") {
      out.push(zone(12, 56, 112, 92, "user", "User's machine"), repo(20, 88, 94, 44, ["branch"]), zone(134, 56, 88, 92, "prod", "Production"), box(144, 88, 68, 44, ["deploy"]), A([[114, 110], [144, 110]], "", { c: "acc" }), T(118, 164, "railway_ship: push, merge", "lb acc", "middle"));
    } else {
      out.push(A1(80), A1(124));
      const sx = 60;
      if (m.kind === "forks") out.push(rect(sx + 12, 50, 130, 92, "zone z-vm", 8), rect(sx + 6, 56, 130, 92, "zone z-vm", 8));
      out.push(zone(sx, 62, 130, 92, "vm", m.kind === "forks" ? `${m.n} forks` : "Sandbox"), repo(sx + 6, 90, 66, 50, ["code"], "new"), cyl(sx + 78, 88, 46, 54, ["data"]));
      out.push(A([[34, 80], [sx, 96]], "", { c: "acc" }), A([[34, 124], [sx, 116]], "", { c: "acc" }));
      if (m.kind === "resume") out.push(T(sx, 170, "from: running · capture · exported refs", "s"));
    }
    if (m.kind === "ship") out.push(TL(232, 90, m.end, "s")); else out.push(A([[206, 104], [222, 104]], "", {}), TL(228, 94, m.end, "s"));
    return out;
  });
}
figs.multiples = `<div class="multiples">${minis.map(mini).join("")}</div>`;

// ---- Storyboard strips: one per story, both homes on the same beats ----------------------------
// w: what the user waits for. 0 nothing; 1 a round trip; 2 the real build or command; 3 the platform (boot, fork).
// at: where the beat happens. u user's machine; s sandbox; f forks; p platform or production.
interface Beat { t: string; see: string; wait: string; w: 0 | 1 | 2 | 3; at: string; b: string; a: string }
interface Story { id: string; ask: string; beats: Beat[] }
const SAME = "The same.";
const BRING = "VM boot (34 s measured on raildev with no volumes), the seed bundle, the real builds.";
const OPEN_A = "Then open it in the host: 43 s the first time on a disk, 9 to 14 s after (measured).";
export const stories: Story[] = [
  { id: "S1", ask: "Change this, show me.", beats: [
    { t: "Bring-up", see: "The plan, then “creating”, “seeding n commits”, services building, then “ready: sandbox, branch, generation 1” and a preview address.", wait: BRING, w: 3, at: "s", b: "One request.", a: OPEN_A },
    { t: "Read and edit", see: "The edit in the thread. The reply says “generation n”.", wait: "Outside: R per search, read or edit. Inside: milliseconds.", w: 1, at: "s", b: "search, read, edit: one round trip each.", a: "Its own file tools. The watcher makes the write generation n." },
    { t: "Build", see: "Nothing to ask for: the build follows the generation.", wait: "The real build of the touched service.", w: 2, at: "s", b: SAME, a: SAME },
    { t: "Verify", see: "The result says “generation n, applied”.", wait: "The build's remaining time, plus R from outside.", w: 2, at: "s", b: "railway_run or railway_check.", a: "The same tools locally, or its own curl or test: the router holds it until the build is applied." },
    { t: "It ends", see: "The preview updates. “Your work is on rlocal-<id8>/<branch> in your repository.”", wait: "Nothing: export is off the reply path.", w: 0, at: "u", b: "Per turn, on top of the model and the build: about 2R to 4R.", a: "Per turn, on top of the model and the build: about nothing." },
  ] },
  { id: "S2", ask: "Which of these three migrations is safe on real data?", beats: [
    { t: "Bring-up on forked data", see: "DATA line: what is mounted and its consistency. PRODUCTION line: unreachable.", wait: "As S1, plus the volume fork.", w: 3, at: "s", b: "volumes = db: fork.", a: "The same, then open it." },
    { t: "Fork it three ways", see: "The fork tree filling in. The preview says “sealed for a fork” for one fork's time.", wait: "One clean stop of the services, one fork, two more from that fork, three ready procedures side by side.", w: 3, at: "f", b: "railway_fork.", a: SAME },
    { t: "Prepare each candidate", see: "An edit in each fork, naming the fork.", wait: "R per edit from outside, pipelined across forks.", w: 1, at: "f", b: "edit, naming the fork.", a: "The same tool, relayed: about 2R (unmeasured)." },
    { t: "Sweep", see: "A table: one row per fork with command, exit, verdict and the generation it ran on.", wait: "Each migration's real time, side by side. Each runs once.", w: 2, at: "f", b: "railway_sweep.", a: SAME },
    { t: "Keep the second, carry on", see: "“Kept <name>; home is now <name>; its preview is <new address>; branches of all three are in your repository. Its data lasts as long as it runs.”", wait: "A verification that each loser's export is complete.", w: 1, at: "u", b: "The next tool call acts in the kept fork.", a: "Until run end to end: carries on in the kept fork through the tools, and is told so." },
  ] },
  { id: "S3", ask: "Build this feature.", beats: [
    { t: "Bring-up", see: "As S1.", wait: BRING, w: 3, at: "s", b: "As S1.", a: "As S1." },
    { t: "Edits across services", see: "Several files changed in one step.", wait: "Outside: R for all the files. Inside: local writes.", w: 1, at: "s", b: "One edit request carries all the files, all or none.", a: "Native writes." },
    { t: "A build fails", see: "The failing stage and its log lines for generation n, never an older result.", wait: "The real build, up to the failure.", w: 2, at: "s", b: "railway_check.", a: SAME },
    { t: "A long install", see: "“Still running as <name>”, read later by that name.", wait: "The install itself. The thread is not held.", w: 2, at: "s", b: "run.", a: "Its own shell, or the same tool." },
    { t: "Green", see: "The check passes. The work is in the user's repository, as S1.", wait: "Per round: the real build, plus R or 2R from outside.", w: 2, at: "u", b: "As S1.", a: "As S1." },
  ] },
  { id: "S4", ask: "Ship it.", beats: [
    { t: "Ship it", see: "The agent calls railway_ship. The host asks approval, as for any tool.", wait: "The approval.", w: 0, at: "u", b: "Called directly.", a: "Relayed to the client on the user's machine: R more." },
    { t: "Verification", see: "“Verified: commit X on base Y, tree Z.”", wait: "The check, if the code moved since the last green one.", w: 2, at: "s", b: SAME, a: SAME },
    { t: "Push", see: "“Pushed X to <branch> on <remote>: this is the verified commit.”", wait: "An export if one is owed, then the user's own git push.", w: 1, at: "u", b: SAME, a: SAME },
    { t: "Pull request, merge", see: "If asked: “the merge would produce the verified tree”, a confirmation, then the merge. Or “refused: the base moved”, with the paths that differ.", wait: "A fetch of the target branch, and the user's confirmation.", w: 1, at: "u", b: "The host's approval of the call is the confirmation.", a: "The door's process on the user's machine asks." },
    { t: "Production", see: "Changed by the platform's own deploy. Status says when the copy is behind.", wait: "The platform.", w: 3, at: "p", b: SAME, a: SAME },
  ] },
  { id: "S5", ask: "Production does X. Why?", beats: [
    { t: "Bring-up on forked data", see: "As S2's first beat.", wait: "As S1, plus the volume fork.", w: 3, at: "s", b: "As S2.", a: "The same, then open it." },
    { t: "Reproduce", see: "The fault, on the forked rows: logs, command output, the preview.", wait: "R each from outside, behind the barrier.", w: 1, at: "s", b: "railway_logs, railway_run.", a: "The same tools locally, and its own shell on the data." },
    { t: "Attempts", see: "Edit, run, read logs. Several rounds.", wait: "Outside: about 3R per attempt plus builds. Inside: builds only.", w: 2, at: "s", b: "edit, run, logs.", a: "Native tools." },
    { t: "The fix is proven", see: "The check passes on the forked rows at generation n.", wait: "The real build and the check.", w: 2, at: "s", b: "railway_check.", a: SAME },
    { t: "It ends", see: "A fix on an exported branch.", wait: "Nothing more.", w: 0, at: "u", b: SAME, a: SAME },
  ] },
  { id: "S6", ask: "Let me look.", beats: [
    { t: "The preview", see: "The app, live, at the sandbox's public address.", wait: "A page load.", w: 1, at: "s", b: SAME, a: SAME },
    { t: "What changed", see: "Branch, commit, base and diff, read from the sandbox's own git.", wait: "The panel's read, with the stack's token.", w: 1, at: "s", b: "The dashboard panel.", a: "The panel, and the host's own diff view on the same repository." },
    { t: "A comment", see: "Said to the agent, in whichever thread the person is in.", wait: "The agent's next turn.", w: 0, at: "u", b: SAME, a: SAME },
    { t: "Approval", see: "The person's own merge (S4). The panel has no approve control.", wait: "The person.", w: 0, at: "u", b: SAME, a: SAME },
    { t: "Afterwards", see: "The panel shows the sandbox destroyed. The exported commit, and a pull request if pushed, remain.", wait: "Nothing.", w: 0, at: "u", b: SAME, a: SAME },
  ] },
  { id: "S7", ask: "Carry on from yesterday.", beats: [
    { t: "Still running", see: "The same workspace, data and services.", wait: "Outside: R. Inside: a reconnect, 9 to 14 s (measured).", w: 1, at: "s", b: "The thread continues.", a: "The environment reconnects; its threads are there." },
    { t: "Idled out overnight", see: "“Sandbox <name> idled out at <time>. Its disk was captured; your repository has its work up to generation n. Its data is gone.”", wait: "The first call.", w: 1, at: "u", b: "Any tool call returns the message.", a: "The host shows it disconnected; railway_status says the same." },
    { t: "Resume from the capture", see: "“Resuming from the capture of <time>: code, uncommitted changes, build cache. Data is a fresh fork.”", wait: "VM boot from the disk, fresh volume forks, the ready procedure. No build.", w: 3, at: "s", b: "railway_up resume = <name>.", a: "The same, then a warm open. Threads on the disk are back." },
    { t: "Only exported refs", see: "A new sandbox seeded from the refs, rebuilt, uncommitted changes restored.", wait: "VM boot, seed, full build.", w: 3, at: "s", b: SAME, a: "The same. Earlier threads are not restored." },
    { t: "Carry on", see: "The result says which case applied. Then the next edit, as S1.", wait: "As S1.", w: 0, at: "s", b: "As S1.", a: "As S1." },
  ] },
  { id: "S8", ask: "Run this here. (No Railway file.)", beats: [
    { t: "Link", see: "Which environment this directory means.", wait: "A read of the link.", w: 0, at: "u", b: "", a: "" },
    { t: "Plan", see: "The plan from the live environment.", wait: "A read of the environment.", w: 1, at: "u", b: "", a: "" },
    { t: "Up", see: "Services pulling, building, up, on local Docker.", wait: "Pulls and local builds: real.", w: 2, at: "u", b: "", a: "" },
    { t: "Edit, verify", see: "Either tool set. railway_check waits behind the same barrier.", wait: "Under 20 ms (budget), plus the build.", w: 2, at: "u", b: "", a: "" },
    { t: "It ends", see: "The files are already the user's. Nothing to export.", wait: "Nothing.", w: 0, at: "u", b: "", a: "" },
  ] },
  { id: "S9", ask: "Try these twelve approaches. Keep the best.", beats: [
    { t: "Bring-up", see: "A sandbox on forked data, as S2.", wait: "As S1, plus the volume fork.", w: 3, at: "s", b: "As S2.", a: "The same, then open it." },
    { t: "Fork it twelve ways", see: "The fork tree: one fork under the seal, then eleven from it, each preparing, then ready.", wait: "Twelve platform forks one at a time; the base is down for one. Ready procedures side by side.", w: 3, at: "f", b: "railway_fork.", a: SAME },
    { t: "Write each approach", see: "A different edit in each fork. Calls to different forks run in parallel.", wait: "About R for all twelve from outside, about 2R from inside (unmeasured).", w: 1, at: "f", b: "edit in fork k, naming it; pipelined.", a: "The same tool, relayed." },
    { t: "Verify and compare", see: "Twelve rows, each with its generation. Diffs between the forks' branches, already in the user's repository.", wait: "Builds and checks, side by side.", w: 2, at: "f", b: "railway_sweep.", a: SAME },
    { t: "Keep the fourth, carry on", see: "“Kept <name>; home is now <name>.” Eleven destroyed after their export is verified. No captures are taken.", wait: "Eleven verifications.", w: 1, at: "u", b: "As S2's last beat.", a: "As S2's last beat." },
  ] },
];
const waitName = ["no wait", "a round trip", "the real build or command", "the platform"];
function strip(s: Story): string {
  const gx = 116, fw = 172, gap = 6, W = gx + 5 * (fw + gap) + 8;
  const rows = { head: 18, see: 92, wait: 196, b: 290, a: 348 };
  const H = s.id === "S8" ? 340 : 426;
  const aria = `${s.id}. The user asks: ${s.ask} Beats: ` + s.beats.map((b, i) => `${i + 1} ${b.t}: sees ${b.see} Waits for ${b.wait}`).join(" ");
  return F(`f-strip-${s.id.toLowerCase()}`, W, H, aria, 900, () => {
    const out: unknown[] = [];
    out.push(T(12, rows.see + 4, "USER SEES", "zt"), T(12, rows.wait + 4, "WAITS FOR", "zt"));
    if (s.id !== "S8") out.push(T(12, rows.b + 4, "HOME OUTSIDE", "zt"), T(12, rows.b + 17, "(DOOR B)", "zt"), T(12, rows.a + 4, "HOME INSIDE", "zt"), T(12, rows.a + 17, "(DOOR A)", "zt"));
    else out.push(T(12, rows.b + 4, "BOTH HOMES", "zt"));
    s.beats.forEach((b, i) => {
      const x = gx + i * (fw + gap);
      out.push(rect(x, 44, fw, H - 54, "bx", 4));
      out.push(N(x + 16, 62, i + 1, "acc"), TL(x + 32, 66, wrap(b.t, 22), "t", "start", 14));
      // where the beat happens: user's machine, sandbox (or forks), platform or production
      const where: [string, string][] = [["u", "user"], ["s", "vm"], ["p", "prod"]];
      where.forEach(([k, z], j) => { const on = k === b.at || (k === "s" && b.at === "f"); out.push(rect(x + fw - 66 + j * 19, H - 30, 14, 14, on ? "bx acc" : `zone z-${z}`, 3)); if (on && b.at === "f") out.push(rect(x + fw - 66 + j * 19 + 3, H - 33, 14, 14, "bx acc", 3)); });
      out.push(TL(x + 10, rows.see + 4, wrap(b.see, 28), "s", "start", 14));
      out.push(line(x + 10, rows.wait - 14, x + fw - 10, rows.wait - 14));
      const bw = [0, 30, 86, fw - 20][b.w];
      if (bw) out.push(rect(x + 10, rows.wait - 6, bw, 8, b.w === 3 ? "bar" : "bar acc", 2));
      else out.push(rect(x + 10, rows.wait - 6, 8, 8, "bar soft", 2));
      out.push(TL(x + 10, rows.wait + 18, wrap(b.wait, 28), "s", "start", 14));
      if (s.id !== "S8") {
        out.push(line(x + 10, rows.b - 12, x + fw - 10, rows.b - 12), TL(x + 10, rows.b + 4, wrap(b.b, 28), "s", "start", 14));
        out.push(line(x + 10, rows.a - 12, x + fw - 10, rows.a - 12), TL(x + 10, rows.a + 4, wrap(b.a, 28), "s", "start", 14));
      } else if (i === 0) out.push(line(x + 10, rows.b - 12, W - 18, rows.b - 12), T(x + 10, rows.b + 4, "One machine, so no second door. The agent is told to edit with its own file tools. The six tools work here too, and the second film uses them because the user asks.", "s"));
      if (i < 4) out.push(A([[x + fw - 2, 62], [x + fw + gap + 2, 62]], "", { c: "mute", none: true }));
    });
    out.push(T(12, 28, s.id, "mono tx-acc"), T(40, 28, `“${s.ask}”`, "t"));
    return out;
  });
}
for (const s of stories) figs[`strip${s.id}`] = strip(s);
export const waitKey = `<div class="key" aria-label="Key to the storyboard strips">
<span><svg class="dg" width="34" height="10" viewBox="0 0 34 10"><rect x="0" y="1" width="30" height="8" rx="2" class="bar acc"/></svg>${esc(waitName[1])}</span>
<span><svg class="dg" width="90" height="10" viewBox="0 0 90 10"><rect x="0" y="1" width="86" height="8" rx="2" class="bar acc"/></svg>${esc(waitName[2])}</span>
<span><svg class="dg" width="156" height="10" viewBox="0 0 156 10"><rect x="0" y="1" width="152" height="8" rx="2" class="bar"/></svg>${esc(waitName[3])}: boot, fork, deploy</span>
<span><svg class="dg" width="58" height="18" viewBox="0 0 58 18"><rect x="1" y="2" width="15" height="15" rx="3" class="zone z-user"/><rect x="20" y="2" width="15" height="15" rx="3" class="bx acc"/><rect x="39" y="2" width="15" height="15" rx="3" class="zone z-prod"/></svg>where the beat happens: user's machine, sandbox, platform or production</span>
</div>`;

// ---- A change's life ------------------------------------------------------------------------
figs.change = F("f-change", 960, 360, "A change's life on a timeline with four lanes. The agent writes a file; the daemon's watcher sees it and raises the generation from 41 to 42; the daemon snapshots work in progress, which is exported to the user's repository off the reply path; the builder builds generation 42 and replaces the containers, after which applied is 42; a run sent after the write waits at the barrier until applied is at least 42 and replies naming generation 42.", 860, () => {
  const lanes: [string, number][] = [["User's repository", 60], ["Agent", 140], ["Daemon", 230], ["Builder, services", 310]];
  const out: unknown[] = lanes.map(([n, y]) => [line(150, y, 940, y), T(12, y + 4, n, "t")]);
  const dot = (x: number, y: number, cls = "") => `<circle cx="${x}" cy="${y}" r="5" class="num ${cls}"/>`;
  out.push(T(880, 28, "time →", "s"));
  out.push(dot(190, 140), TL(190, 110, ["writes a file", "(edit tool, or natively)"], "lb", "middle", 13));
  out.push(A([[193, 146], [237, 224]], "", { c: "acc" }), dot(240, 230, "acc"), TL(230, 250, ["watcher sees it:", "generation 41 → 42"], "lb acc", "end", 13));
  out.push(A([[246, 230], [344, 230]], "", { c: "acc", none: true }), dot(350, 230), T(350, 252, "snapshot: WIP commit", "lb", "middle"));
  out.push(A([[352, 224], [397, 67]], "bundle", { lx: 384, ly: 100, la: "start" }), dot(400, 60), T(412, 50, "exported, off the reply path (budget: within 5 s)", "lb"));
  out.push(A([[244, 236], [298, 302]], "", { c: "acc" }), rect(300, 302, 330, 16, "bar acc", 3), T(465, 338, "builds generation 42, replaces the containers", "lb acc", "middle"));
  out.push(A([[632, 302], [677, 236]], "", { c: "acc" }), dot(680, 230, "acc"), T(690, 252, "applied = 42", "lb acc"));
  out.push(dot(430, 140), T(430, 123, "sends run", "lb", "middle"));
  out.push(rect(430, 152, 300, 12, "fillwarn", 3), `<rect x="430" y="152" width="300" height="12" rx="3" class="pill" style="fill:none"/>`, T(580, 182, "the caller waits here, at the barrier: the real build", "lb warn", "middle"));
  out.push(A([[683, 224], [727, 147]], "", {}), dot(730, 140), TL(730, 110, ["reply names", "generation 42"], "lb", "middle", 13));
  out.push(dot(830, 140, "acc"), T(830, 123, "verified", "lb acc", "middle"));
  return out;
});

// ---- Moving between the doors on one sandbox -------------------------------------------------
figs.handover = F("f-handover", 960, 300, "One sandbox over time. A session at home outside makes edits as generations 12 and 13. The user then opens the sandbox from the host as a remote environment; the agent at home inside writes files natively as generations 14 and 15. An edit from outside that carries a hash from before generation 14 is refused as stale; the caller reads again and its next edit is generation 16. The daemon, the repository, the build and the export run unchanged throughout.", 860, () => {
  const out: unknown[] = [];
  const yB = 70, yCore = 150, yA = 230;
  out.push(T(12, yB + 4, "Home outside", "t"), T(12, yB + 18, "(door B)", "s"), T(12, yCore + 4, "Workspace core", "t"), T(12, yCore + 18, "one daemon, one repository", "s"), T(12, yA + 4, "Home inside", "t"), T(12, yA + 18, "(door A)", "s"));
  out.push(rect(170, yCore - 18, 770, 36, "bx acc", 4));
  const gens: [number, number, "b" | "a"][] = [[230, 12, "b"], [330, 13, "b"], [470, 14, "a"], [570, 15, "a"], [820, 16, "b"]];
  for (const [x, g, d] of gens) {
    const y = d === "b" ? yB : yA;
    out.push(`<circle cx="${x}" cy="${y}" r="5" class="num"/>`, A([[x, d === "b" ? y + 6 : y - 6], [x, d === "b" ? yCore - 18 : yCore + 18]], "", { c: "acc" }), T(x, yCore + 4, `gen ${g}`, "mono", "middle"));
    out.push(T(x, d === "b" ? y - 12 : y + 22, d === "b" ? "edit" : "native write", "lb", "middle"));
  }
  out.push(`<circle cx="690" cy="${yB}" r="5" class="num stop"/>`, A([[690, yB + 6], [690, yCore - 22]], "", { c: "stop", dash: true, none: true }), X(690, yCore - 28), TL(690, yB - 25, ["edit with a hash from", "before gen 14: refused"], "lb stop", "middle", 13));
  out.push(A([[700, yB], [808, yB]], "reads again", { c: "mute", ly: yB + 16 }));
  out.push(line(400, 16, 400, 270, "ln dash mute"), T(408, 26, "here the user opens the same sandbox from the host as a remote environment", "lb mute"));
  out.push(T(170, 284, "Watcher, generation, build, snapshot and export do not know which door a change came through.", "s"));
  return out;
});
