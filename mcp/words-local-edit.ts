// The words of the first build's model: the agent edits its own checkout and each start copies it into the sandbox.
// They are spoken only while workspace mode is off (RAILWAY_MCP_WORKSPACE=0, since the flip), and this file is deleted with the
// old path (docs/design/workspace.md, build step 12). Nothing here is used in workspace mode.

/** Each pair: the text the tool definitions carry (the workspace model's), and what it was on the old path. */
const DESCRIPTIONS: Array<[string, string]> = [
  ["\"sandbox\": a Railway sandbox, a remote Linux VM with its own HTTPS preview URLs. The sandbox is the workspace: the code is put in it once, when it is created, and from then on you read and edit the code in the sandbox with the workspace tools. Leave it out", "\"sandbox\": a Railway sandbox, a remote Linux VM with its own HTTPS preview URLs; your working tree is synced into it on every railway_up, so you still edit here. Leave it out"],
  ["The code in it is the code as it was saved; you go on editing it there. Do not pass volumes", "Your working tree is then synced over it as on any start. Do not pass volumes"],
  ["Call it to start, or to change the slice; not after an edit. On this machine the workspace is the project directory. In a sandbox the workspace is the sandbox: the code is put in it once, at creation, and you then edit the code in the sandbox with the workspace tools (railway_edit); every edit is built by itself, and railway_run and railway_check wait for that build. The public services get HTTPS preview URLs, and volumes=", "Code services are built from the files in the project directory as they are right now, so the way to try a code change is: edit the files in your own working tree, call railway_up again (only what changed is rebuilt and replaced), then railway_status. In a sandbox the same holds: your working tree is synced in on each railway_up (only the files that changed), the public services get HTTPS preview URLs, and volumes="],
];

/** The tool list as the old path words it. Pure. */
export function localEditTools<T>(tools: T): T {
  let text = JSON.stringify(tools);
  for (const [now, then] of DESCRIPTIONS) text = text.replaceAll(JSON.stringify(now).slice(1, -1), JSON.stringify(then).slice(1, -1));
  return JSON.parse(text) as T;
}

export const LOCAL_EDIT_WORDS = {
  instructions:
    "Runs a Railway project (.railway/railway.ts in the working directory) beside you, on this machine or in a Railway sandbox. Edit code in your own working tree, then use these tools. " +
    // Seen in real threads: a failed server named plain `railway` in the host's list was taken for this one, and railway_plan was typed into a shell.
    "They are MCP tools of this server (mcp__<its name>__railway_plan; ToolSearch loads them), not shell commands. This server is connected: it is the one these instructions are under (railway-dev). A failed server named just `railway` is another one, not needed. " +
    "To get something running again or pick up earlier work, call railway_status before anything else: it lists what still runs and the saved templates to start from. " +
    "To try something on production's data, or find which of several fixes survives it, use these tools: they make the copies. Never ask for a connection string or credentials. " +
    "railway_plan, _up, _check, _show, _fork and _sweep each put a view in front of the user. When a result says something is on screen, the user already sees it: say what it means and what you do next; don't restate it.",
  upReused: (name: string) => `: syncing your working tree into sandbox ${name}. Builds can take minutes.`,
  upTemplate: (name: string) => `: creating a sandbox from the saved template "${name}" (its disk with the images already built, and its own fork of the data it was saved with), then syncing your working tree over it. Nothing is rebuilt unless your working tree differs from what was saved; expect READY in about a minute.`,
  upNew: ": creating a sandbox, then syncing your working tree in and building there. Builds can take minutes.",
  /** How a sandbox's first line ends, and what a template start says. */
  sandboxLine: (synced?: string) => `; your working tree is synced in on every railway_up${synced ? ` (last: ${synced})` : ""}.`,
  templateLine: "nothing rebuilt unless your working tree differs from what was saved.",
};
