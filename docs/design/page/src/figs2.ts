// Figures for sections 4 to 16.
import { A, F, N, Q, T, TL, X, box, cyl, line, rect, repo, zone } from "./draw.ts";

export const figs: Record<string, string> = {};

// ---- The two patterns ------------------------------------------------------------------------
function pattern(inside: boolean): string {
  return F(inside ? "f-pat-in" : "f-pat-out", 470, 220, inside
    ? "Agent in the sandbox: the agent's loop runs in the sandbox beside the code and uses its own tools; the user's machine shows the interface."
    : "Sandbox as a tool: the agent's loop runs on the user's machine and reads, edits and runs the code in the sandbox through tool calls, one round trip each.", 0, () => [
    T(12, 20, inside ? "AGENT IN THE SANDBOX" : "SANDBOX AS A TOOL", "zt tx-acc"),
    zone(10, 34, 200, 176, "user", "User's machine"), zone(240, 34, 220, 176, "vm", "Sandbox"),
    repo(260, 138, 180, 52, ["Code", "read, edited, run here"]),
    inside
      ? [box(30, 74, 160, 48, ["Host window", "the interface"]), box(260, 66, 180, 48, ["Agent loop", "runs here"], "acc"), A([[190, 98], [260, 98]], "UI", { ly: 90 }), A([[350, 114], [350, 138]], "its own tools", { c: "acc" })]
      : [box(30, 74, 160, 48, ["Agent loop", "runs here"], "acc"), A([[190, 98], [225, 98], [225, 164], [260, 164]], "", { c: "acc" }), TL(120, 150, ["tool calls:", "one round trip each"], "lb acc", "middle", 13)],
  ]);
}
figs.patIn = pattern(true);
figs.patOut = pattern(false);

// ---- The architecture map --------------------------------------------------------------------
figs.arch = F("f-arch", 1140, 700, "Architecture map. User's machine: agent host, MCP server, rlocal client acting as the attached client, the export target repository, and the dashboard panel in a browser. Railway: tcp-proxy gateway, Backboard, platform. Production environment: volumes and services. Sandbox VM: the host's server with the agent for door A, an MCP server in the VM, the connector, the daemon, the workspace git repository, services, router and feed, forked volumes, the guard, the pre-teardown file and the rlocal alive session. Arrows are labelled with what crosses them.", 900, () => [
  zone(20, 20, 250, 660, "user", "User's machine"), zone(340, 20, 230, 430, "rail", "Railway"), zone(340, 474, 230, 206, "prod", "Production environment"), zone(660, 20, 460, 660, "vm", "Sandbox VM"),
  box(40, 56, 210, 46, ["Agent host", "thread, approvals, inline views"]),
  box(40, 126, 210, 40, ["MCP server", "railway_* and workspace tools"]),
  box(40, 190, 210, 58, ["rlocal client", "the attached client: stream, export,", "relay, ship, door A's forward"], "new"),
  repo(40, 360, 210, 56, ["Export target", "user's repository: refs, no remote"], "new"),
  box(40, 566, 210, 46, ["Dashboard panel (browser)", "read-only"]),
  box(360, 56, 190, 196, ["tcp-proxy (gateway)", "SSH, exec streams,", "Files API"]),
  box(360, 282, 190, 66, ["Backboard", "GraphQL; Sandbox rows, name;", "idle timer; capture on teardown"]),
  box(360, 384, 190, 46, ["Platform", "orchestrator, stacker"]),
  cyl(360, 505, 190, 58, ["Volumes"]), box(360, 596, 190, 46, ["Services, variables", "read with queries"]),
  box(680, 56, 190, 48, ["Host's server + agent", "home inside (door A)"], "new"),
  box(840, 160, 150, 48, ["MCP server (in the VM)", "the same tools"], "new"),
  box(680, 174, 120, 44, ["Connector", "rlocal connect"], "new"),
  box(680, 270, 200, 90, ["Daemon", "today: the apply server.", "Adds watcher, generation,", "barrier, lock, edit, snapshot,", "bundle, seal, ready"], "acc new"),
  repo(960, 286, 140, 56, ["Workspace", "git repository"], "new"),
  box(680, 410, 200, 56, ["Services (containers)", "built from the workspace"]),
  box(940, 410, 160, 56, ["Router + feed", "public: status only;", "non-browser requests wait"]),
  cyl(680, 500, 200, 66, ["Forked volumes"]),
  box(680, 600, 200, 44, ["Guard (nftables)", "private ranges refused"]),
  box(940, 504, 160, 56, ["/etc/sandbox/", "pre-teardown", "run before a capture"], "new"),
  box(940, 580, 160, 56, ["rlocal alive", "durable session: runs", "while work is in hand"], "new"),
  // user's machine
  A([[145, 102], [145, 126]], "MCP (stdio)"), A([[145, 166], [145, 190]], "in process"),
  A([[70, 248], [70, 360]], "git fetch --atomic", { ly: 308 }),
  A([[180, 248], [180, 315], [360, 315]], "GraphQL: create, fork,", { ly: 308, lx: 268 }), T(268, 331, "checkpoint, destroy (discard)", "lb", "middle"),
  A([[250, 580], [300, 580], [300, 338], [360, 338]], "", {}), T(294, 470, "GraphQL (read), shell token", "lb", "end"),
  A([[145, 612], [145, 668], [1110, 668], [1110, 438], [1100, 438]], "HTTPS through the edge: public status feed, preview; full documents with the stack's token", { ly: 661, lx: 620 }),
  // doors
  A([[250, 79], [360, 79]], "SSH: port forward", { c: "acc" }), A([[550, 79], [680, 79]], "UI stream", { c: "acc" }),
  A([[250, 208], [360, 208]], "held exec stream", { c: "acc", both: true }), A([[550, 196], [680, 196]], "JSON lines", { c: "acc", both: true }),
  A([[360, 236], [250, 236]], "bundles", { ly: 251, both: true }),
  A([[550, 236], [645, 236], [645, 300], [680, 300]], "", { both: true }), TL(556, 254, ["Files API:", "bundles, LFS"], "lb", "start", 13),
  // inside the VM
  A([[740, 218], [740, 270]], "HTTP, Unix socket"), A([[855, 104], [855, 160]], "MCP"), A([[862, 208], [862, 270]], "local socket"),
  A([[870, 80], [1030, 80], [1030, 286]], "its own file tools write", { c: "acc", seg: 0 }),
  A([[880, 314], [960, 314]], "watch, edit,", { ly: 306 }), T(920, 330, "snapshot", "lb", "middle"),
  A([[760, 360], [760, 410]], "build, start, stop"), A([[940, 438], [880, 438]], "HTTPS", { ly: 430 }), A([[780, 466], [780, 500]], "read, write"),
  A([[680, 622], [588, 622]], "", { c: "stop", dash: true, none: true }), X(588, 622), T(634, 614, "refused", "lb stop", "middle"),
  // Railway
  A([[455, 348], [455, 384]], "gRPC"), A([[550, 407], [660, 407]], ["boots VM,", "mounts forks"], { lx: 606 }), A([[455, 430], [455, 505]], "copy-on-write fork", { ly: 463 }),
]);

// ---- Who owns which fact ---------------------------------------------------------------------
figs.owners = F("f-owners", 960, 350, "A map of who owns which fact. Railway: the platform owns that a sandbox exists, its state and domains; Backboard's Sandbox row owns id, environment, lineage and name, and its checkpoint rows own saves and teardown captures. The sandbox's disk: the workspace's git owns branch, commit and uncommitted changes; the manifest, written by the daemon only, owns project, slice, export-target kind, seeded-from commit and HEAD at last seal; the daemon's state files own generation, applied, lock state and once-claims. The user's machine: the export target's refs own what has been exported; link.json owns which environment a directory means; the attached client holds the connection and last-seen values in memory only.", 860, () => {
  const card = (x: number, y: number, w: number, owner: string, facts: string[], cls = "") => [rect(x, y, w, 30 + facts.length * 14, `bx ${cls}`, 4), T(x + 10, y + 18, owner, "t"), TL(x + 10, y + 34, facts, "s")];
  return [
    zone(20, 20, 290, 310, "rail", "Railway"), zone(330, 20, 300, 310, "vm", "The sandbox's disk"), zone(650, 20, 290, 310, "user", "User's machine"),
    card(34, 44, 262, "Platform", ["a sandbox exists; its state, domains"]),
    card(34, 104, 262, "Backboard: Sandbox row", ["id, environment, lineage", "(sourceSandboxId), name"]),
    card(34, 178, 262, "Backboard: checkpoint rows", ["saves; teardown captures and", "their expiry"]),
    card(34, 252, 262, "Backboard: lifecycle workflow", ["the idle timer"]),
    card(344, 44, 272, "The workspace's git", ["branch, commit, uncommitted changes"], "acc"),
    card(344, 104, 272, "manifest.json (daemon only)", ["project, slice, export-target kind,", "seeded-from commit, HEAD at last seal"], "new"),
    card(344, 178, 272, "state.json, once/ (daemon)", ["generation, applied, lock state,", "once-claims"], "new"),
    T(344, 268, "Everything the daemon must keep is on disk:", "s"), T(344, 282, "the process is replaced when rlocal changes.", "s"),
    card(664, 44, 262, "The export target's refs", ["what has been exported"], "new"),
    card(664, 104, 262, ".railway/local/link.json", ["which environment this directory", "means"]),
    card(664, 178, 262, "Attached client, memory only", ["connection, last generation and", "hashes seen, local-change baseline"], "new"),
    T(664, 268, "Deleted: the checkout's sandbox, sync and", "s"), T(664, 282, "template records. No sandbox fact is owned", "s"), T(664, 296, "by a checkout.", "s"),
  ];
});

// ---- Code in, work out -----------------------------------------------------------------------
figs.codeflow = F("f-codeflow", 960, 320, "Code enters the sandbox once as a seed: a git bundle with its SHA-256, made on the user's machine. Later commits enter as imports into refs/remotes/host and never touch the working tree. Work leaves continuously as thin bundles that the attached client fetches into the user's repository as rlocal-id8 branches, with the work in progress in a separate refs/rlocal namespace. Shipping to a hosting remote is one operation on the user's machine.", 860, () => [
  zone(20, 20, 290, 280, "user", "User's machine"), zone(650, 20, 290, 280, "vm", "Sandbox"),
  repo(34, 70, 262, 130, ["User's repository", "refs/remotes/rlocal-<id8>/<branch>", "refs/rlocal/<id8>/wip/<branch>"]),
  repo(664, 70, 262, 130, ["Workspace", "refs/remotes/host/*", "refs/rlocal/wip/<branch>"], "acc new"),
  A([[296, 96], [664, 96]], ["seed, once at create: a git bundle and its SHA-256;", "uncommitted changes as one labelled commit"], { lx: 480 }),
  A([[296, 140], [664, 140]], ["import, any time: a thin bundle into refs/remotes/host/*;", "never touches the working tree"], { lx: 480, dash: true }),
  A([[664, 184], [296, 184]], ["export, on every snapshot or commit: a thin bundle,", "checked, then an atomic fetch"], { c: "acc", lx: 480 }),
  T(480, 222, "all three travel through the Files API", "lb mute", "middle"),
  box(34, 244, 262, 40, ["Hosting remote", "(not on this machine)"], "ghost"), A([[165, 200], [165, 244]], "railway_ship: push the verified commit"),
  T(664, 232, "No remote is configured in the user's", "s"), T(664, 246, "repository; .git/config is not touched.", "s"),
]);

// ---- Two doors, one core ---------------------------------------------------------------------
figs.doors = F("f-doors", 960, 330, "Both doors drawn onto the same core. Door A: the host window and the door process on the user's machine reach the host's server, agent and MCP server in the sandbox over an SSH forward at 315 milliseconds per interface message; the agent writes the workspace with its own tools in 0.004 to 2 milliseconds and reaches the daemon on a local socket. Door B: the host, agent and MCP server on the user's machine reach the connector over one held exec stream at 316 milliseconds per tool call. The daemon, the workspace and the services are the same shapes for both.", 860, () => [
  zone(20, 20, 220, 290, "user", "User's machine"), zone(500, 20, 440, 290, "vm", "Sandbox VM"),
  T(40, 54, "HOME INSIDE (DOOR A)", "zt tx-acc"), box(40, 62, 180, 58, ["Host window", "door process:", "the attached client"]),
  T(40, 214, "HOME OUTSIDE (DOOR B)", "zt tx-acc"), box(40, 222, 180, 58, ["Host, agent, MCP server", "rlocal client:", "the attached client"]),
  box(520, 62, 170, 58, ["Host's server", "agent, MCP server"], "new"), box(520, 222, 170, 58, ["Connector", "rlocal connect"], "new"),
  repo(770, 40, 150, 56, ["Workspace"], "new"), box(770, 136, 150, 58, ["Daemon", "one per workspace"], "acc new"), box(770, 234, 150, 56, ["Services, data"]),
  A([[220, 91], [520, 91]], "SSH forward: 315 ms per UI message", { c: "acc" }),
  A([[690, 76], [770, 68]], "", { c: "acc" }), T(730, 56, "0.004–2 ms", "lb acc", "middle"),
  A([[690, 106], [770, 150]], "", {}), T(702, 140, "local socket", "lb", "start"),
  A([[220, 251], [520, 251]], "one held exec stream: 316 ms per tool call", { c: "acc", both: true }),
  A([[690, 240], [770, 180]], "", {}), T(702, 204, "Unix socket", "lb", "start"),
  A([[845, 136], [845, 96]], "watches"), A([[845, 194], [845, 234]], "builds"),
  T(370, 166, "both through the gateway;", "lb mute", "middle"), T(370, 180, "times measured on raildev", "lb mute", "middle"),
]);

// ---- Requests and replies on the held stream --------------------------------------------------
figs.frames = F("f-frames", 960, 300, "Requests and replies on one held stream. Three requests with ids 7, 8 and 9 are in flight at once: a read, an edit, and a run that needs generation 42. Replies come back by id; each carries generation and applied. The run's reply arrives last, after applied reached 42. The daemon can also send a request up the stream, which is how tools are relayed from inside a sandbox.", 860, () => {
  const frame = (x: number, y: number, slots: [string, number][], cls = "") => { let cx = x; return slots.map(([s, w]) => { const r = rect(cx, y, w, 28, `bx ${cls}`, 0) + T(cx + w / 2, y + 18, s, "mono", "middle"); cx += w; return r; }); };
  return [
    box(20, 96, 110, 108, ["Client", "one per sandbox"]), box(830, 96, 110, 108, ["Connector", "→ daemon"], "new"),
    T(150, 40, "REQUESTS: ONE JSON OBJECT PER LINE, EACH WITH AN ID", "zt"),
    frame(150, 52, [["id 7", 44], ["read", 50], ["paths, ranges", 110]]), frame(374, 52, [["id 8", 44], ["edit", 50], ["operations, hashes", 126]]), frame(614, 52, [["id 9", 44], ["run", 44], ["command, needs 42", 122]]),
    A([[130, 116], [830, 116]], "several in flight at once, multiplexed by id", { c: "acc", ly: 108 }),
    A([[830, 184], [130, 184]], "replies return by id; every reply carries generation and applied", { c: "acc", ly: 176 }),
    T(150, 222, "REPLIES", "zt"),
    frame(150, 232, [["id 7", 40], ["gen 41", 52], ["applied 41", 76], ["content, hashes", 104]]),
    frame(430, 232, [["id 8", 40], ["gen 42", 52], ["applied 41", 76], ["new hashes", 78]]),
    frame(684, 232, [["id 9", 40], ["gen 42", 52], ["applied 42", 76], ["exit, output", 88]], "acc"),
    T(150, 284, "A resent id returns the stored reply (the daemon keeps the last 1,024 per client). The daemon can also send a request up the stream: the relay.", "s"),
  ];
});

// ---- Fork: code and data together -------------------------------------------------------------
figs.forktree = F("f-forktree", 960, 390, "A fork tree. Production's volumes are forked copy-on-write into the base sandbox, which holds code on its branch and data. The base is sealed once, and forks 1, 2 and 3 are each a copy of the sealed base, handed over only after the base's disk is checked. Each fork has its own branch and its own fork of the data. Fork 2 is kept and becomes home. Forks 1 and 3 are destroyed after their export is verified. All three branches remain in the user's repository.", 860, () => {
  const out: unknown[] = [zone(20, 120, 130, 140, "prod", "Production"), cyl(36, 160, 98, 76, ["Volumes"])];
  out.push(zone(220, 110, 180, 160, "vm", "Base sandbox"), repo(234, 140, 152, 46, ["code", "branch: base"], "new"), cyl(234, 196, 152, 60, ["data", "fork of production's"]));
  out.push(A([[134, 198], [234, 222]], "copy-on-write", { ly: 190, lx: 185 }));
  const ys = [20, 140, 260];
  ys.forEach((y, i) => {
    const kept = i === 1;
    out.push(zone(480, y, 200, 100, "vm", `Fork ${i + 1}${kept ? ": kept, now home" : ""}`), repo(492, y + 32, 96, 52, ["code", "own branch"], kept ? "acc new" : "new"), cyl(598, y + 28, 72, 60, ["data", "own fork"], kept ? "acc" : ""));
    if (!kept) out.push(X(690, y + 14), T(700, y + 18, "destroyed after export is verified", "lb stop"));
    out.push(A([[680, y + 58], [750, y + 58], [750, 190], [770, 190]], "", { c: kept ? "acc" : "mute", none: i !== 1 }));
  });
  out.push(A([[400, 190], [440, 190], [440, 70], [480, 70]], "", {}), T(434, 60, "under one seal", "lb", "end"));
  out.push(A([[400, 190], [480, 190]], "", {}), A([[400, 190], [440, 190], [440, 310], [480, 310]], "", {}));
  out.push(T(220, 300, "The base is sealed once. Every fork is a", "lb"), T(220, 314, "copy of the sealed base, handed over only", "lb"), T(220, 328, "after the base's disk is checked.", "lb"), T(220, 348, "The base is sealed for all n copies.", "lb warn"));
  out.push(repo(770, 140, 170, 100, ["User's repository", "rlocal-<id8>/<branch>", "one per fork: all", "three branches stay"]), T(760, 128, "export", "lb", "end"));
  return out;
});

// ---- What is always true ---------------------------------------------------------------------
figs.always = F("f-always", 960, 170, "Three things that are always true. Production's volumes are forked copy-on-write and never written. The guard refuses connections from the sandbox to the environment's private network and is verified before any workload container starts. The public feed serves status only; source and logs need the stack's token.", 820, () => [
  T(20, 24, "PRODUCTION IS NEVER WRITTEN", "zt"), cyl(20, 50, 100, 70, ["Production", "volume"]), cyl(200, 50, 100, 70, ["Sandbox's", "fork"]),
  A([[120, 76], [200, 76]], "fork", { ly: 68 }), A([[200, 100], [128, 100]], "", { c: "stop", dash: true, none: true }), X(128, 100), T(164, 118, "no write", "lb stop", "middle"),
  T(350, 24, "DATA IS A FORK, BEHIND THE GUARD", "zt"), box(350, 56, 100, 58, ["Sandbox", "containers"]), box(530, 56, 110, 58, ["Private", "network"], "ghost"),
  A([[450, 85], [516, 85]], "", { c: "stop", dash: true, none: true }), X(516, 85), T(484, 132, "refused; verified before", "lb stop", "middle"), T(484, 146, "any container starts", "lb stop", "middle"),
  T(690, 24, "THE PUBLIC FEED: STATUS ONLY", "zt"), box(690, 56, 110, 58, ["Public address", "status only"]), box(830, 56, 110, 58, ["Diffs, logs", "stack's token"], "new"),
]);

// ---- Where things go wrong ------------------------------------------------------------------
figs.failures = F("f-failures", 960, 330, "The path of the work with eight numbered points where it can fail: 1 the client crashes during an export; 2 the connection or the gateway drops; 3 the daemon crashes or is replaced; 4 the door-A process on the user's machine exits; 5 the host sits open and idle and the sandbox idles out; 6 two writers touch one file; 7 the connection drops during a migration; 8 a fork's ready step cannot be completed. Each number is a row of the table below.", 860, () => [
  zone(20, 30, 210, 280, "user", "User's machine"), zone(290, 30, 150, 280, "rail", "Railway"), zone(500, 30, 440, 280, "vm", "Sandbox VM"),
  box(40, 70, 170, 56, ["Attached client", "export, relay, ship"]), repo(40, 220, 170, 56, ["User's repository"]),
  box(305, 70, 120, 56, ["Gateway"]), box(305, 220, 120, 56, ["Backboard", "idle timer, capture"]),
  box(520, 70, 110, 56, ["Connector"], "new"), box(690, 70, 110, 56, ["Daemon"], "acc new"), box(840, 70, 84, 56, ["Services"]),
  repo(690, 170, 110, 46, ["Workspace"], "new"), box(520, 236, 180, 50, ["A fork", "preparing → open, or failed"], "new"),
  A([[210, 98], [305, 98]], "", { both: true }), A([[425, 98], [520, 98]], "", { both: true }), A([[630, 98], [690, 98]], ""), A([[800, 98], [840, 98]], ""), A([[745, 126], [745, 170]], ""),
  A([[125, 126], [125, 220]], ""), A([[425, 248], [520, 258]], "", {}),
  N(160, 172, 1, "warn"), N(258, 84, 2, "warn"), N(472, 84, 2, "warn"), N(745, 56, 3, "warn"), N(196, 58, 4, "warn"), N(365, 206, 5, "warn"), N(820, 186, 6, "warn"), N(882, 56, 7, "warn"), N(610, 222, 8, "warn"),
]);

// ---- The geography of one round trip ----------------------------------------------------------
figs.geo = F("f-geo", 960, 320, "The geography of one round trip. On this raildev, measured: the user's machine to the gateway is 159 milliseconds and the gateway to the sandbox VM accounts for the other 157, for 316 milliseconds per round trip; the gateway VM is in Amsterdam behind a relay. In production, reasoned and not measured: the gateway to VM leg is in-region, 1 to 2 milliseconds, so a round trip costs about the user's ping to the gateway.", 860, () => {
  const node = (x: number, y: number, a: string, b: string, cls = "") => box(x, y, 150, 50, [a, b], cls);
  return [
    T(20, 30, "THIS RAILDEV: MEASURED, N = 200", "zt tx-acc"),
    node(20, 46, "User's machine", "client"), node(405, 46, "Gateway", "Amsterdam, behind a relay"), node(790, 46, "Sandbox VM", "connector, daemon"),
    A([[170, 71], [405, 71]], "159 ms: WebSocket ping, client ↔ gateway", { c: "acc", both: true }), A([[555, 71], [790, 71]], "157 ms: the remainder", { c: "acc", both: true }),
    rect(170, 112, 235, 14, "bar acc", 2), rect(555, 112, 235, 14, "bar acc", 2), T(480, 124, "+", "t", "middle"),
    T(480, 150, "one message round trip on the held exec stream: 316 ms median, 320 ms p90", "lb acc", "middle"),
    line(20, 176, 940, 176),
    T(20, 204, "PRODUCTION: REASONED, NOT MEASURED", "zt tx-warn"),
    node(20, 220, "User's machine", "client", "ghost"), node(405, 220, "Gateway", "in the sandbox's region", "ghost"), node(790, 220, "Sandbox VM", "connector, daemon", "ghost"),
    A([[170, 245], [405, 245]], "the user's ping to the gateway", { c: "warn", dash: true, both: true }), A([[555, 245], [790, 245]], "in-region: 1 to 2 ms", { c: "warn", dash: true, both: true }),
    rect(170, 286, 235, 14, "bar warn", 2), rect(555, 286, 4, 14, "bar warn", 1), Q(480, 293, "?"),
    T(580, 297, "so a round trip costs about the user's ping to the gateway", "lb warn"),
  ];
});

// ---- Measured times, on one scale -------------------------------------------------------------
type Row = [string, number, number, string, string?];
const rows: Row[] = [
  ["A file operation at home inside the VM", 0.004, 2, "S"],
  ["One of 200 pipelined requests on the held stream", 21.7, 21.7, "H"],
  ["WebSocket ping, client ↔ gateway", 159, 159, "H"],
  ["R: one round trip on the held exec stream", 316, 316, "H", "acc"],
  ["One message on a held forwarded SSH connection", 315, 315, "S"],
  ["Files API, one small operation", 314, 946, "V"],
  ["A new /ws/exec socket per command", 1076, 1076, "V"],
  ["Held stream: open to first reply", 1282, 1282, "H"],
  ["railway sandbox exec, per call (today's path)", 2299, 2299, "B"],
  ["T3 server, warm relaunch", 8800, 13900, "S"],
  ["Today's loop: one-line edit to live and verified", 16501, 16501, "B"],
  ["Sandbox RUNNING after create, no volumes", 34100, 34100, "S"],
  ["T3 server, cold launch", 43300, 43300, "S"],
  ["Today's cold bring-up to READY (one run)", 181776, 181776, "B"],
];
figs.bars = F("f-bars", 960, 60 + rows.length * 26 + 40, "Measured times on one logarithmic scale from one microsecond to one thousand seconds. A file operation inside the VM takes 0.004 to 2 milliseconds. A pipelined request on the held stream costs 21.7 milliseconds. One round trip on the held exec stream is 316 milliseconds. A new socket per command is 1,076 milliseconds and the CLI exec used today is 2,299 milliseconds per call. Today's edit loop takes 16.5 seconds; a cold bring-up 182 seconds.", 880, () => {
  const x0 = 370, x1 = 860, lo = -3, hi = 6;
  const X_ = (v: number) => x0 + ((Math.log10(v) - lo) / (hi - lo)) * (x1 - x0);
  const ticks: [number, string][] = [[0.001, "1 µs"], [0.01, ""], [0.1, ""], [1, "1 ms"], [10, ""], [100, "100 ms"], [1000, "1 s"], [10000, "10 s"], [100000, "100 s"], [1000000, ""]];
  const top = 44, out: unknown[] = [];
  for (const [v, l] of ticks) out.push(line(X_(v), top - 6, X_(v), top + rows.length * 26), l ? T(X_(v), top - 12, l, "s", "middle") : "");
  const fmt = (v: number) => (v < 1 ? `${v} ms` : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(v < 10000 ? 2 : 1)} s`);
  rows.forEach(([label, a, b, src, cls], i) => {
    const y = top + i * 26 + 14;
    out.push(T(x0 - 14, y + 4, label, cls ? "t tx-acc" : "", "end"));
    out.push(line(x0, y, X_(a), y, "grid"));
    out.push(a === b ? `<circle cx="${X_(a)}" cy="${y}" r="5" class="bar ${cls ?? ""}"/>` : rect(X_(a), y - 5, X_(b) - X_(a), 10, `bar ${cls ?? ""}`, 5));
    out.push(T(X_(b) + 10, y + 4, a === b ? fmt(a) : `${fmt(a).replace(/ m?s$/, "")}–${fmt(b)}`, cls ? "lb acc" : "lb"), T(940, y + 4, src, "mono", "end"));
  });
  out.push(T(940, top - 12, "source", "s", "end"));
  out.push(T(20, top + rows.length * 26 + 28, "Logarithmic scale: each gridline is ten times the one before. All on raildev. Sources are keyed in the table below.", "s"));
  return out;
});

// ---- The first build and the corrected model, the same picture twice -------------------------
function model(after: boolean): string {
  return F(after ? "f-model-after" : "f-model-before", 470, 310, after
    ? "Corrected model: the workspace in the sandbox is a git repository and is the truth. The agent reaches it through the six tools, or runs beside it. Work returns to the user's repository as git bundles. A fork has its own branch and its own data."
    : "First build: the checkout on the user's machine is the truth. A follower sends changed files one way into a mirror in the sandbox that has no git. Nothing flows back. A fork holds the same code as the base.", 0, () => [
    T(12, 20, after ? "CORRECTED: THE SANDBOX IS THE WORKSPACE" : "FIRST BUILD: LOCAL CHECKOUT, SYNCED IN", after ? "zt tx-acc" : "zt tx-stop"),
    zone(10, 34, 190, 266, "user", "User's machine"), zone(220, 34, 240, 176, "vm", "Sandbox"), zone(220, 222, 240, 78, "vm", "A fork"),
    box(24, 62, 162, 44, ["Agent", after ? "works in the sandbox" : "edits here"]),
    after
      ? [repo(24, 226, 162, 54, ["User's repository", "a copy: exported refs"]), repo(234, 62, 212, 54, ["Workspace", "the truth: a git repository"], "acc"), box(234, 140, 100, 50, ["Daemon"]), box(346, 140, 100, 50, ["Services"]),
        A([[186, 84], [234, 84]], "", { c: "acc" }), T(105, 128, "the six tools, or at home inside", "lb acc", "middle"), A([[234, 104], [205, 104], [205, 252], [186, 252]], "", { c: "acc" }), T(118, 206, "git bundles back", "lb acc", "middle"),
        repo(234, 244, 212, 44, ["own branch, own data"])]
      : [repo(24, 132, 162, 54, ["Checkout", "the truth; has git"], "warn"), box(24, 226, 162, 54, ["Follower", "watches, sends files"]), box(234, 62, 212, 54, ["Mirror of the tree", "no git; replaced by a sync"], "warn"), box(234, 140, 212, 50, ["Services"]),
        A([[105, 106], [105, 132]], ""), A([[105, 186], [105, 226]], ""), A([[186, 252], [205, 252], [205, 96], [234, 96]], "", {}), T(196, 216, "changed files, one way", "lb", "end"),
        T(234, 204, "Nothing flows back.", "lb stop"),
        box(234, 244, 212, 44, ["the base's code; a command differs"], "warn")],
  ]);
}
figs.modelBefore = model(false);
figs.modelAfter = model(true);

// ---- Decision rules ---------------------------------------------------------------------------
figs.decide = F("f-decide", 960, 308, "Three decision rules drawn as trees. One: who keeps a working sandbox alive. A detached durable session holds the idle reaper off, measured once. Whether a process can outlive its exec without being counted by the reaper was run once on raildev and the answer is yes: rlocal alive is the one counted session beside an uncounted daemon. The other branch, the daemon as the session, was considered and is not needed. Two: forking n ways. Decided: n copies of the one sealed base, so the base is sealed for all n. The chain, one copy and the rest from it, is kept behind a switch for measuring; which is faster is not measured. Three: adding the sandbox to the host. If the pairing link completes, at most one click; if not, railway_open prints the values for one dialog.", 880, () => {
  const tree = (x: number, title: string, root: string[], branches: [string, string[], string][]) => {
    const out: unknown[] = [T(x, 28, title, "zt"), box(x, 40, 290, 50, root)];
    const n = branches.length, w = (290 - (n - 1) * 8) / n;
    branches.forEach(([edge, leaf, cls], i) => {
      const bx = x + i * (w + 8);
      out.push(A([[x + 145, 90], [x + 145, 112], [bx + w / 2, 112], [bx + w / 2, 168]], "", { c: cls === "acc" ? "acc" : "" }), TL(bx + w / 2, 132, edge.split("|"), "lb" + (cls === "acc" ? " acc" : ""), "middle", 13));
      out.push(rect(bx, 168, w, 24 + leaf.length * 14, `bx ${cls}`, 4), TL(bx + w / 2, 188, leaf, "s", "middle"));
    });
    return out;
  };
  return [
    tree(20, "1. WHO KEEPS A WORKING SANDBOX ALIVE", ["A process outlives its exec, uncounted?", "(run once on raildev: yes)"], [["yes", ["rlocal alive is the", "one counted session.", "The daemon runs", "beside it, uncounted."], "acc"], ["no", ["The daemon as the", "session: considered,", "not needed."], "new"]]),
    tree(335, "2. FORKING N WAYS", ["One source, one check, or a chain?", "(decided; which is faster: not measured)"], [["default", ["n copies of the one", "sealed base. It is", "sealed for all n."], "acc"], ["switch", ["The chain: one copy,", "the rest from it.", "Kept to measure."], "new"]]),
    tree(650, "3. ADDING THE SANDBOX TO THE HOST", ["The pairing link completes?", "the t3code://pair link (not run)"], [["yes", ["At most one click."], "new"], ["no", ["railway_open prints", "host, port and user", "for one dialog."], "new"]]),
    T(20, 292, "No branch carries a second transport, a shallow seed, or a blocked host tool.", "s"),
  ];
});

// ---- Review state ----------------------------------------------------------------------------
figs.tally = F("f-tally", 960, 330, "Review state over four rounds. Round one, on version 1: 23 objections. Round two, on version 2: 12 named items left open. Round three, on version 3: six majors P1 to P6 and eight minors m1 to m8. All of those are resolved. Round four, on version 4: two majors and seven minors, all resolved by version 5. Round five, on version 5: the design passes review with one minor objection, r1, open.", 860, () => {
  const sq = (x: number, y: number, id: string, cls: string) => rect(x, y, 36, 30, `bx ${cls}`, 3) + T(x + 18, y + 19, id, "mono", "middle");
  const v1 = ["B1", "B2", "B3", "B4", "B5", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11", "M12", "M13", "m1", "m2", "m3", "m4", "m5", "m6"];
  const v2 = ["B1", "B2", "M8", "N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9"];
  const v3 = ["P1", "P2", "P3", "P4", "P5", "P6", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];
  const v4: [string, boolean][] = [["Q1", true], ["Q2", true], ["n1", false], ["n2", false], ["n3", false], ["n4", false], ["n5", false], ["n6", false], ["n7", false]];
  return [
    T(20, 28, "ROUND 1, ON V1: 23 OBJECTIONS. ALL RESOLVED.", "zt"), v1.map((id, i) => sq(20 + i * 40, 40, id, "fixed")),
    T(20, 106, "ROUND 2, ON V2: 12 ITEMS LEFT OPEN. ALL RESOLVED.", "zt"), v2.map((id, i) => sq(20 + i * 40, 118, id, "fixed")),
    T(20, 184, "ROUND 3, ON V3: 6 MAJOR, 8 MINOR. ALL RESOLVED.", "zt"), v3.map((id, i) => sq(20 + i * 40, 196, id, "fixed")),
    T(20, 262, "ROUND 4, ON V4: 2 MAJOR, 7 MINOR. ALL RESOLVED BY V5.", "zt"), v4.map(([id], i) => sq(20 + i * 40, 274, id, "fixed")),
    T(480, 262, "ROUND 5, ON V5: PASSES. 1 MINOR OPEN.", "zt tx-acc"), sq(480, 274, "r1", ""),
    T(526, 293, "the one open objection", "s"),
  ];
});

// ---- Build plan ------------------------------------------------------------------------------
figs.roadmap = F("f-roadmap", 960, 520, "The build plan as thirteen steps in order. 1 Measure, in progress. 2 The probe, in progress. 3 The connection, gated on the stream's remaining legs. 4 Backboard. 5 The daemon on the local target and sealed captures. 6 Lifetime from inside. 7 The workspace path for sandboxes, built beside the old one. 8 Submodules and LFS. 9 The remaining jobs. 10 Door A. 11 Both doors, every story. 12 The deletion of the old path, only after step 11 is green. 13 Films and proof.", 880, () => {
  const steps: [string, string[], string][] = [
    ["Measure", ["No product code. Stream legs,", "a durable session against the", "reaper, fork timings, door A's", "unrun items."], ""],
    ["The probe", ["Six tools and the router's wait", "in test/. Real threads. Local-", "touch and stale-read counts."], ""],
    ["The connection", ["SDK client, connector. Today's", "execs move onto the held", "stream."], ""],
    ["Backboard", ["Disk-only checkpoint, name,", "capture on teardown, discard.", "W4"], ""],
    ["Daemon, local", ["Watcher, generation, barrier,", "lock, edit; seal, ready. S8", "passes. W2 W6 W7 W8 W12"], ""],
    ["Lifetime from inside", ["rlocal alive, work in hand,", "hold, the idled-out message.", "W17"], ""],
    ["Workspace path", ["Beside the old one: bundles,", "export, six tools. S1 S3 S5 S6", "through door B.", "W1 W3 W5 W13 W15 W16"], ""],
    ["Submodules, LFS", ["In the seed.", "W18"], ""],
    ["Remaining jobs", ["once, fork, sweep, keep-one,", "save data, resume, ship.", "S2 S4 S7 S9 through door B.", "W9 W23"], ""],
    ["Door A", ["railway_open, MCP server in", "the sandbox, relay, router's", "wait, hand-over, kept fork as", "home. W20 W21 W22 W24"], ""],
    ["Both doors, every story", ["Nine stories through A and B", "on the same fixtures,", "compared. W19"], ""],
    ["The deletion", ["After step 11 is green: the old", "path is deleted in one series.", "Every harness runs again."], "acc"],
    ["Films and proof", ["Each story filmed twice.", "Numbers three times per door.", "Ledger rows opened."], ""],
  ];
  const out: unknown[] = [];
  const w = 178, h = 108, gx = 8;
  steps.forEach(([name, lines, cls], i) => {
    const r = Math.floor(i / 5), c = i % 5, x = 20 + c * (w + gx), y = 50 + r * 150;
    out.push(rect(x, y, w, h, `bx new ${cls}`, 4), N(x + 16, y + 18, i + 1, cls), T(x + 32, y + 22, name, "t"), TL(x + 10, y + 46, lines, "s"));
    if (i < 2) out.push(rect(x + w - 82, y + 8, 74, 18, "bx acc", 9), T(x + w - 45, y + 21, "in progress", "mono tx-acc", "middle"));
    if (c < 4 && i < 12) out.push(A([[x + w, y + 54], [x + w + gx, y + 54]], "", { none: true }));
  });
  const gate = (x: number, y: number, s: string) => [Q(x, y, "gate"), T(x + 24, y + 4, s, "lb warn")];
  out.push(gate(408, 30, "each later step starts when the runs that gate it are recorded"));
  out.push(gate(408, 176, "step 3 starts only when the stream's remaining legs pass"));
  out.push(gate(222, 326, "nothing is deleted until every story passes on the new path through both doors"));
  out.push(gate(408, 476, "a story is done only when both films exist and both runs are green"));
  out.push(T(20, 506, "Every step leaves the system working, has its own tests, and updates docs/ARCHITECTURE.md in the same commit. Dashed: nothing here is built.", "s"));
  return out;
});

// ---- What keeps a sandbox alive ---------------------------------------------------------------
figs.life = F("f-life", 960, 320, "What keeps a sandbox alive, on a timeline. While there is work in hand, the rlocal alive session runs inside the VM and the platform's reaper defers. The user's laptop sleeps in the middle and the sandbox stays, because nothing that keeps it alive is on the laptop. One linger after the last work (the smaller of ten minutes and half the idle timeout), rlocal alive exits; about two idle timeouts later Backboard prepares, captures the disk and destroys the sandbox.", 860, () => {
  const lanes: [string, number][] = [["User's laptop", 64], ["Work in hand", 124], ["rlocal alive, in the VM", 184], ["Platform", 244]];
  const out: unknown[] = lanes.map(([n, y]) => [line(190, y, 940, y), T(12, y + 4, n, "t")]);
  out.push(rect(190, 56, 190, 16, "bar soft", 3), T(285, 50, "awake", "lb", "middle"), rect(380, 56, 180, 16, "fillwarn", 3), T(470, 50, "asleep: the interface disconnects", "lb warn", "middle"), rect(560, 56, 380, 16, "bar soft", 3), T(750, 50, "awake: the door reconnects to the same thread", "lb", "middle"));
  out.push(rect(190, 116, 330, 16, "bar acc", 3), T(355, 110, "an agent turn, builds, runs, file changes", "lb acc", "middle"), rect(520, 116, 110, 16, "fillacc", 3), T(575, 150, "the linger", "lb acc", "middle"));
  out.push(rect(190, 176, 440, 16, "bar acc", 3), T(410, 170, "running: the reaper defers", "lb acc", "middle"), `<circle cx="630" cy="184" r="5" class="num"/>`, T(640, 170, "exits: no work in hand", "lb"), Q(276, 210, "read in the code, not run"));
  out.push(rect(630, 236, 150, 16, "bar", 3), T(705, 230, "about two idle timeouts", "lb", "middle"), `<circle cx="780" cy="244" r="5" class="num stop"/>`, T(790, 230, "prepare, capture, destroy", "lb stop"));
  out.push(line(380, 40, 380, 262, "ln dash mute"), line(560, 40, 560, 262, "ln dash mute"));
  out.push(T(190, 290, "Home inside: the turn, the host's server and rlocal alive are all in the VM, so the turn carries on while the laptop sleeps.", "s"), T(190, 304, "Home outside: the thread is on the laptop and pauses with it. The linger is the smaller of 10 minutes and half the idle timeout.", "s"));
  return out;
});

// ---- Prototype and production home, for both doors ---------------------------------------------
// Four cells: rows are the doors, columns are what runs on raildev and where each piece would live in production.
// Accent = the stand-in, and what replaces it. Dashed = does not exist today. Ghost = only when it is needed.
figs.homes = F("f-homes", 980, 712, "Where each piece lives, in the prototype and in production, for both doors. Home outside, prototype: on the user's machine the host and agent, a local MCP server with the rlocal client (a stand-in), and the user's local repository; one held stream through the gateway to the daemon in the sandbox; git bundles between the workspace and the local repository. Home outside, production, the hosted candidate, which is not decided: on the user's machine only the host and agent, with the Railway CLI needed only for uncommitted work and local Docker; the agent reaches Railway's hosted MCP server over HTTPS with OAuth; how the hosted server reaches the daemon is open, an exec per call or a held stream; the workspace clones from the user's remote and, as a proposal, pushes snapshots to a ref that is not a branch; only the verified commit reaches a branch, at ship; the local clone gets the work by git fetch. Home inside, prototype: a door process on the user's machine (a stand-in) holds the forward, answers the relay from the sandbox's MCP server and exports. Home inside, production: the Railway CLI holds the port forward to the host's server; the sandbox's MCP server dials the hosted MCP server itself, which cannot be run on raildev; export is as for home outside.", 880, () => {
  type Cell = { x: number; y: number; production: boolean; inside: boolean };
  const cell = ({ x, y, production, inside }: Cell) => {
    const ux = x + 10, rx = x + 172, vx = x + 314, mid = y + 120, low = y + 215;
    const out: unknown[] = [
      zone(x, y, 150, 250, "user", "User's machine"),
      zone(x + 162, y, 130, production ? 150 : 250, "rail", "Railway"),
      zone(x + 304, y, 160, 250, "vm", "Sandbox VM"),
      box(ux, y + 30, 130, 40, inside ? ["Host window"] : ["Host, agent"]),
      repo(ux, y + 190, 130, 50, ["Local clone", "the user's"]),
      box(vx, y + 100, 140, 40, ["Daemon", "the core"], "new"),
      repo(vx, y + 190, 140, 50, ["Workspace"], "new"),
    ];
    if (inside) out.push(box(vx, y + 30, 140, 40, ["Host's server", "agent, MCP server"], "new"), A([[x + 404, y + 70], [x + 404, y + 100]], "home tools", { lx: x + 410 }));
    if (!production) {
      out.push(
        box(ux, y + 92, 130, 56, inside ? ["Door process", "relay, export,", "forward: a stand-in"] : ["Local MCP server", "+ rlocal client:", "a stand-in"], "acc"),
        box(rx, y + 100, 110, 40, ["Gateway,", "Backboard"]),
        A([[x + 140, mid], [x + 172, mid]], "", { c: "acc", both: true }), A([[x + 282, mid], [x + 314, mid]], "", { c: "acc", both: true }), N(x + 298, mid - 16, 2, "acc"),
        A([[x + 314, low], [x + 140, low]], "git bundles", { c: "acc", both: true }), N(x + 227, low + 16, 3, "acc"),
      );
      if (inside) out.push(A([[x + 140, y + 50], [x + 314, y + 50]], "port forward", { dash: true }), N(x + 227, y + 66, 1));
      else out.push(A([[x + 75, y + 70], [x + 75, y + 92]], "stdio", { lx: x + 96 }), N(x + 60, y + 81, 1));
    } else {
      out.push(
        box(ux, y + 92, 130, 56, inside ? ["Railway CLI", "holds the forward", "(sandbox forward)"] : ["Railway CLI", "only for uncommitted", "work, local Docker"], "ghost"),
        box(rx, y + 100, 110, 40, ["Hosted MCP", "server (Backboard)"], "acc"),
        zone(x + 162, y + 162, 130, 88, "none", "Git host"), repo(rx, y + 190, 110, 50, ["Remote", "the user's"]),
        A([[x + 314, low], [x + 282, low]], "", { c: "acc", both: true, dash: true }), N(x + 298, low - 16, 3, "acc"),
        A([[x + 172, low], [x + 140, low]], ""), N(x + 156, low - 16, 4),
      );
      if (inside) out.push(
        A([[x + 140, y + 50], [x + 314, y + 50]], "port forward, held by the CLI"), N(x + 227, y + 66, 1),
        A([[x + 344, y + 70], [x + 344, y + 84], [x + 227, y + 84], [x + 227, y + 100]], "", { c: "acc", dash: true }), N(x + 300, y + 84, 2, "acc"),
      );
      else out.push(
        A([[x + 140, y + 50], [x + 227, y + 50], [x + 227, y + 100]], "", { c: "acc" }), N(x + 186, y + 50, 1, "acc"),
        A([[x + 282, mid], [x + 314, mid]], "", { c: "acc", dash: true }), N(x + 298, mid - 16, 2, "acc"), Q(x + 298, mid + 16),
      );
    }
    return out;
  };
  const notes = (x: number, y: number, lines: string[]) => TL(x, y + 268, lines, "s", "start", 14);
  return [
    T(20, 18, "PROTOTYPE: WHAT RUNS ON RAILDEV", "zt"), T(496, 18, "PRODUCTION: THE HOSTED HOME", "zt"),
    T(20, 40, "HOME OUTSIDE (DOOR B)", "zt tx-acc"),
    cell({ x: 20, y: 48, production: false, inside: false }),
    notes(20, 48, ["1  MCP over stdio, to a server started from a checkout of this repository.", "2  One held exec stream. Create, fork and destroy by GraphQL, raildev token.", "3  Seed in and export out as git bundles, made and fetched by the client."]),
    cell({ x: 496, y: 48, production: true, inside: false }),
    notes(496, 48, ["1  MCP over HTTPS, signed in with OAuth. Exists today.", "2  A stream held by a Backboard process, as a cache. A prototype, behind a flag.", "3  Clone at create. Snapshots to a ref that is no branch: proposed, not run.", "4  The user's own git fetch. A branch gets only the verified commit, at ship."]),
    T(20, 378, "HOME INSIDE (DOOR A)", "zt tx-acc"),
    cell({ x: 20, y: 386, production: false, inside: true }),
    notes(20, 386, ["1  The port forward. Held by hand in the spike. Not built.", "2  The relay: a tool call goes up the held stream and runs on the user's machine.", "3  Export, as through door B."]),
    cell({ x: 496, y: 386, production: true, inside: true }),
    notes(496, 386, ["1  railway sandbox forward: exists in the CLI. Not run for this.", "2  The sandbox's MCP server dials the hosted server. Cannot be run on raildev.", "3, 4  As through door B. No question shown to a person: no merge."]),
  ];
});
