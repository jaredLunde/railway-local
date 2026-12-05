// Everything the probe says to the model: tool descriptions, the first line of results, the
// local-change note, the server's instructions and the skill. Kept in one file, by round, so the
// effect of a change of wording can be measured and shown (docs/design/workspace.md 7.3 item 5:
// "the response is a change to tool design or wording").
//
// Round 1 is the design's own wording (rule 9; 7.2; 7.3).
// Round 2 changes no wording here: it is a change of tool design in the helper and server (a
// refused replacement shows the file's nearest text, so the next attempt can be exact), made after
// the first Haiku thread turned to patch scripts through railway_run when its replacements were
// refused. Round 3 (stronger words about local files) was written in case local touches appeared;
// they did not, and it was never run. docs/speed/probe.md gives each round's counts.

export const ROUNDS = [1, 2, 3] as const;

const SIX = "railway_read, railway_search, railway_list, railway_edit, railway_write, railway_run";

// ---- results ---------------------------------------------------------------------------------------

export interface Where {
  sandbox: string;
  branch: string;
  generation: number;
  applied: number;
  building: number | null;
  failed: { generation: number; tail: string } | null;
  lastApplied?: { generation: number; ms: number; summary: string } | undefined;
}

/** The first line of every result that acted in the sandbox: where, and which generation of the code. */
export function whereLine(where: Where): string {
  const state =
    where.applied >= where.generation
      ? "built and running"
      : where.failed && where.failed.generation >= where.generation
        ? `its build FAILED; generation ${where.applied} is what runs`
        : `building; generation ${where.applied} is what runs until it lands`;
  return `[sandbox ${where.sandbox} · branch ${where.branch} · generation ${where.generation}: ${state}]`;
}

/** Rule 9: the one instruction about the agent's home, at the head of every railway_status result. */
export function homeLine(where: Where, round: number): string {
  const base = `Your workspace is sandbox ${where.sandbox}: the project's git repository is there, on branch ${where.branch}. Edit it with the workspace tools (${SIX}).`;
  return round >= 3 ? `${base} Files on this machine are not the workspace: a change made to them is not built, not run and not checked.` : base;
}

/** 7.3 item 3: information only. Nothing is refused. */
export function localNote(files: string[], round: number): string {
  const shown = files.slice(0, 8).join(", ") + (files.length > 8 ? `, and ${files.length - 8} more` : "");
  const base = `Note: ${files.length === 1 ? "a project file" : `${files.length} project files`} changed on this machine during this session: ${shown}. This change is not in the workspace: the sandbox does not have it, so this result did not see it.`;
  return round >= 3 ? `${base} To make the change real, make it in the workspace with railway_edit or railway_write.` : `${base} It can be made in the workspace with railway_edit or railway_write.`;
}

// ---- instructions and skill ---------------------------------------------------------------------------

/** The server's instructions: the real server's pointer to the skill is kept; what follows it is the probe's. */
export function instructions(real: string, round: number): string {
  const pointer = real.split("\n")[0] ?? "";
  const own =
    "Runs a Railway project in a Railway sandbox and lets you work in it. The sandbox is your workspace: the project's code is a git repository there, built and run there, on a fork of the real data when asked. " +
    `You read, search, edit and run that code with this server's workspace tools (${SIX}); every edit is rebuilt and applied there by itself, and railway_status, railway_check and railway_run wait for it. ` +
    (round >= 3 ? "Your own file tools reach only this machine's files, which are not the workspace: nothing edited here is built or run. " : "") +
    "These are MCP tools of this server (mcp__<its name>__railway_plan; ToolSearch loads them), not shell commands. This server is connected: it is the one these instructions are under (railway-dev). A failed server named just `railway` is another one, not needed. " +
    "To try something on production's data, use these tools: they make the copy. Never ask for a connection string or credentials. " +
    "railway_plan, _up, _check and _show each put a view in front of the user. When a result says something is on screen, the user already sees it: say what it means and what you do next; don't restate it.";
  const skill = "- railway (skill://railway/SKILL.md): Develop against a Railway project in a Railway sandbox that holds the code and a fork of the real data: get it running, change it there with the workspace tools, prove each change on the real data.";
  return [pointer, skill, "", own].join("\n");
}

export function skillText(round: number): string {
  return `---
name: railway
description: Develop against a Railway project in a Railway sandbox that holds the code and a fork of the real data. Get it running, change it there with the workspace tools, prove each change on the real data. Needs .railway/railway.ts. Not for deploying.
---

# Working in a Railway sandbox

**The sandbox is your workspace.** The project's code is a git repository inside a Railway
sandbox (a remote Linux VM). It is built there, run there, wired the way Railway wires it, and
its databases can be forks of the environment's real data. You work in it through this server's
tools:

| To | Use |
|---|---|
| read code (several files, line ranges) | \`railway_read\` |
| find code | \`railway_search\` (matches come with context), \`railway_list\` |
| change code | \`railway_edit\` (exact replacements across files, all or none), \`railway_write\` (new or whole files) |
| run something | \`railway_run\`: in the workspace directory (git, a script), or in a service's container (a query, a migration, a request) |
| see state, wait | \`railway_status\` |
| prove the wiring | \`railway_check\` |

Every result's first line says where it acted: the sandbox, the branch, and the **generation**
of the code. Each change you make is a new generation; it is rebuilt and applied in the sandbox
by itself. \`railway_run\`, \`railway_check\` and \`railway_status\` wait for the latest generation
before they answer and say which one they saw, so an answer from them is never the old code's.
${
  round >= 3
    ? `
**Files on this machine are not the workspace.** There may be a copy of the project in your
working directory. Your own Read, Edit, Write and shell work on that copy, and nothing in it is
built, run or checked: an edit there changes nothing the user will see. Read and change the code
with the workspace tools. A request sent from your own shell to the preview address does not wait
for a build either; ask from inside with \`railway_run\`.
`
    : `
There may also be a copy of the project on this machine. It is not the workspace: an edit there
is not built or run. A request from your own shell to the preview address does not wait for a
build; \`railway_run\` does.
`
}
## Done means

Before your final reply, each line is true, or the reply says which is not and why:

- The sandbox reported READY, on the data the job needs.
- Every change was made in the workspace, and you exercised it yourself after it was applied
  (requested the route, read the row), at the generation your last edit produced.
- You left the sandbox running and the reply gives its address. Stop or delete it only when asked.
- The reply says what was verified and how, and what was not.

## 1. Get it running

1. \`railway_plan\` shows the services and what depends on what, without starting anything.
2. Choose the slice: only the services the job runs through (a feature seen in the browser is the
   site and the api behind it; databases follow by themselves). Leave out workers and scheduled
   jobs unless the change runs through them: on forked data a worker works through the real queue.
3. Choose the data when the sandbox is created: \`volumes: {"db": "fork"}\` starts the database on a
   copy-on-write fork of the environment's real volume (real rows, the credentials that data was
   created with; writes never reach the environment). Use it whenever the job is about real or
   production data. **Never answer a question about real data from empty data.**
4. \`railway_up target="sandbox"\` once. It returns at once; \`railway_status\` then returns when the
   start ends, READY or FAILED. When READY, the workspace is there: status names it.

## 2. The loop: change, let it land, prove it

1. Find and read what you need with \`railway_search\` and \`railway_read\` (ask for several files in
   one call).
2. Change it with \`railway_edit\` (put every replacement of one change, across files, in one
   call) or \`railway_write\`. The result names the generation the change produced.
3. Prove it with \`railway_run\` (it waits for that generation): request the route from inside a
   service (\`service="web"\`, a command such as \`curl -s localhost:$PORT/...\` or the runtime's own
   fetch), run the migration, read the row with the database's own client (\`service="db"\`).
   **Ask the data about the data**: the most, how many, does any row break this, are answered by a
   query over every row, not by the first page of a list.
4. \`railway_check\` proves the wiring again after changes to how services reach each other.
5. Do not call \`railway_up\` after an edit; edits are applied by themselves.

## 3. When something fails

A failed build is reported against its generation, with its last lines, and the previous
generation keeps running: read the lines, fix the code in the workspace, and the next generation
is built. \`railway_logs\` gives a service's recent output; \`railway_env\` what it was given.
`;
}

// ---- tool definitions -----------------------------------------------------------------------------------

const editItem = {
  type: "object",
  properties: {
    path: { type: "string", description: "Path in the workspace, relative to the repository root, e.g. apps/web/server.js." },
    old: { type: "string", description: "The exact text to replace, with its whitespace. It must occur exactly once in the file (give more surrounding lines if it does not), unless all is true." },
    new: { type: "string", description: "What replaces it." },
    all: { type: "boolean", description: "Replace every occurrence of old." },
    op: { type: "string", enum: ["replace", "write", "delete", "rename"], description: 'Leave it out for a replacement. "write": create or overwrite the file with content. "delete": remove the file. "rename": move it to `to`.' },
    content: { type: "string", description: 'For op="write": the whole new content of the file.' },
    to: { type: "string", description: 'For op="rename": the new path.' },
    hash: { type: "string", description: "Optional: the file's hash from your last railway_read. With it the operation is refused if the file changed since." },
  },
  required: ["path"],
  additionalProperties: false,
};

export function WORKSPACE_TOOLS(round: number): any[] {
  const there = round >= 3 ? " This is the project's code: the copy of the files on this machine, if there is one, is not what is built or run." : "";
  return [
    {
      name: "railway_read",
      title: "Read files in the workspace",
      description: `Reads files from the workspace: the project's git repository in the sandbox, which is the code that is built and run.${there} Several files, each whole or by line range, in ONE call (one round trip to the sandbox whatever the number): ask for everything you need at once. Returns each file's lines, numbered, with the file's hash and length; a missing or binary file is said so. The first line names the sandbox, the branch and the generation of the code.`,
      inputSchema: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description: 'The files to read, e.g. [{"path": "apps/api/src/index.ts", "start": 500, "end": 590}, {"path": "apps/web/views.js"}].',
            items: { type: "object", properties: { path: { type: "string", description: "Path relative to the repository root." }, start: { type: "number", description: "First line, from 1. Default: the first." }, end: { type: "number", description: "Last line. Default: the last." } }, required: ["path"], additionalProperties: false },
          },
        },
        required: ["files"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "railway_search",
      title: "Search the workspace",
      description: `Searches the code in the workspace (the repository in the sandbox) for a regular expression and returns every matching line with the lines around it, so a read is usually not needed afterwards.${there} One round trip. Ignored and dependency directories are skipped.`,
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "A regular expression (ripgrep syntax), e.g. \"profilePage|pinned\"." },
          globs: { type: "array", items: { type: "string" }, description: 'Only files matching these globs, e.g. ["apps/web/**", "*.sql"].' },
          context: { type: "number", description: "Lines shown before and after each match, 0 to 10. Default 2." },
          fixed: { type: "boolean", description: "Treat pattern as plain text, not a regular expression." },
          ignore_case: { type: "boolean" },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "railway_list",
      title: "List files in the workspace",
      description: `Lists a directory of the workspace (the repository in the sandbox), or the files matching a glob, with sizes. One round trip.${there}`,
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: 'A directory relative to the repository root (default: the root), or a glob such as "apps/api/migrations/*.sql".' }, depth: { type: "number", description: "How many levels of a directory to list, 1 to 6. Default 1." } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "railway_edit",
      title: "Edit files in the workspace",
      description:
        `Changes code in the workspace (the repository in the sandbox): exact-text replacements, and deletes or renames, across any number of files in ONE call. All or none: if any operation cannot be applied (the text is not there exactly once, the file changed since the hash you gave), nothing is changed and the result says which operation and why. ` +
        `The change is a new generation of the code; the sandbox rebuilds what it touches and applies it by itself, and the result names the generation. Do not call railway_up afterwards: railway_run, railway_check and railway_status wait for that generation.${there} Put all the replacements of one change in one call; one round trip.`,
      inputSchema: { type: "object", properties: { edits: { type: "array", items: editItem, description: 'The operations, in order, e.g. [{"path": "apps/web/views.js", "old": "<h1>Old</h1>", "new": "<h1>New</h1>"}].' } }, required: ["edits"], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: "railway_write",
      title: "Write files in the workspace",
      description: `Creates or overwrites whole files in the workspace (the repository in the sandbox): a new migration, a new module. Several files in one call, all or none. Like railway_edit it produces a new generation that the sandbox rebuilds and applies by itself, and names it.${there} For a change inside an existing file use railway_edit.`,
      inputSchema: {
        type: "object",
        properties: {
          files: { type: "array", items: { type: "object", properties: { path: { type: "string", description: "Path relative to the repository root." }, content: { type: "string", description: "The whole content of the file." }, hash: { type: "string", description: "Optional: the hash from your last read of this file; the write is refused if the file changed since." } }, required: ["path", "content"], additionalProperties: false }, description: "The files to write." },
        },
        required: ["files"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: "railway_run",
      title: "Run a command in the sandbox",
      description:
        "Runs one shell command in the sandbox and returns its output and exit code. With service=<name> it runs inside that running service's own container (its files, its variables, its network): a request to the service itself, a pending migration (service=api), a SQL statement through the database's own client (service=db, command=\"psql -U postgres -d railway -c 'select count(*) from users'\"). Without service it runs in the workspace directory, the repository's root (git status, git diff, a script). " +
        "It first waits until the latest generation of the code is built and applied, and its result says which generation it ran on: this is how to verify a change, because the answer is never the previous build's. edits=[…] makes a change (as railway_edit) and runs the command on the result, in the same round trip. " +
        "It changes whatever the command changes, in the sandbox's copy of the data only; nothing reaches the Railway environment the data was forked from. Output is the last 200 lines. Do not print secrets (no printenv, no cat of env files).",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command (sh -c in a service's container; bash in the workspace directory)." },
          service: { type: "string", description: "A service name as railway_status shows it, e.g. api, web or db, to run inside its container. Leave it out to run in the workspace directory." },
          edits: { type: "array", items: editItem, description: "Optional: operations as for railway_edit, applied (all or none) before the command; the command then runs on the generation they produce." },
          timeout_seconds: { type: "number", description: "How long the command may run, 1 to 900. Default 120." },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
  ];
}

const TARGET = 'Where it runs. "sandbox": a Railway sandbox, a remote Linux VM that holds the project\'s code as a git repository (your workspace), builds and runs it there, and gives the public services HTTPS preview URLs. "local": containers on this machine, built from the files here (needs Docker here). Leave it out to stay where the last railway_up put this project.';

/** A lifecycle tool of the real server, as the probe presents it: no cwd (the workspace is not a directory here), and no word that says the code is edited on this machine. */
export function describeLifecycle(tool: any, _round: number): any {
  const copy = JSON.parse(JSON.stringify(tool));
  const properties = copy.inputSchema?.properties ?? {};
  for (const name of ["cwd", "instance", "fork", "template", "forks"]) delete properties[name];
  if (properties.target) properties.target.description = TARGET;
  if (properties.wait_seconds) properties.wait_seconds.description = "Leave it out: the call returns the moment what is in flight (a start, or the build of your latest edit) ends, and at once when nothing is. Set it only to cap the wait, in seconds.";
  const described: Record<string, string> = {
    railway_plan: "Shows what would run for this Railway project, without starting anything: the project is described by .railway/railway.ts (services, databases, buckets, functions and the references between them). Use it first to learn the project's services and how they depend on each other, or to preview a slice before railway_up. A slice is the part of the project you choose to run: which services, which prebuilt images. The user is shown the plan as a picture; you do not need to repeat it.",
    railway_up:
      'Builds and starts the project (or a slice of it), wired the way Railway wires it: same variable names, private network names, healthchecks, pre-deploy commands, a public route per service. With target="sandbox" it creates a Railway sandbox, puts the project\'s repository in it (your workspace) and builds and starts the slice there; the public services get HTTPS preview URLs, and volumes={"db": "fork"} starts a database on a fork of the environment\'s real data. ' +
      `Call it once. After that the code is read and changed in the sandbox with the workspace tools (${SIX}); every edit there is rebuilt and applied by itself, with no railway_up. ` +
      "Returns immediately with a job id while the build and start continue: a first build can take minutes. After calling it, call railway_status once: it returns when the start ends, READY or FAILED. The user is shown one live view of the bring-up; there is nothing to narrate.",
    railway_status:
      "Reports the state of the slice in text. In a sandbox the first lines say where your workspace is (the sandbox, the branch) and which generation of the code is built and running; then READY, STARTING, FAILED or STOPPED, and per service its state and URL, what data each volume holds, and the progress or failure of the last start. This is how you wait: while a start is in flight, or the build of your latest edit, this call returns the moment it ends; one call is enough. It draws nothing for the user.",
    railway_check: `${String(copy.description).replace("Use it after railway_status reports READY, and again after a change, to verify rather than assume.", "Use it after railway_status reports READY, and again after a change, to verify rather than assume. It waits for your latest edit to be built and applied first, and its result says which generation of the code it checked.")}`,
    railway_logs: `${copy.description} Waits for your latest edit to be applied first.`,
    railway_down:
      "Stops and removes the containers of the slice, and cancels a start still in flight. In a sandbox it stops the containers inside and keeps the sandbox, its workspace and its preview URLs. volumes=true also DELETES this copy's data volumes (irreversible). destroy=true deletes the sandbox itself, with the workspace in it and the volume forks it holds (the environment's real volumes are never touched): its preview URLs stop working, so only when the user asks; a sandbox left running is what the user looks at and continues in, and it removes itself when idle.",
  };
  if (described[copy.name]) copy.description = described[copy.name];
  if (copy.name === "railway_down") for (const name of ["keep"]) delete properties[name];
  return copy;
}
