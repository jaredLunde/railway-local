// The skill as it is served INSIDE a sandbox (docs/design/workspace.md 6.2): the same skill, with the two passages
// that say where the code is and where a slice runs replaced by what is true for an agent whose home is the sandbox.
// One skill file is the source (mcp/skill/railway/SKILL.md); this is a rewrite of it, not a second copy, so the
// method cannot drift between the two doors. A passage that is no longer found throws: the rewrite fails loudly, in a
// test, when the skill is edited under it. Pure.

/** The passage that says where the code is, from its heading to the sentence about generations (kept). */
const WHERE_FROM = "**Where the code is.**";
const WHERE_TO = "Every save in the workspace is a numbered generation";

export const INSIDE_WHERE = `**Where the code is.** You are running inside the sandbox. This directory
is the workspace: the project's repository, and what builds and runs.

- **Home: your own tools.** Read, search and edit the code here with your
  own file tools and shell, as on any machine. A save is picked up by
  itself. Status, the check, logs and commands on this sandbox are answered
  here by these tools.
- **Everything else: the same tools, naming where.** A fork, or any other
  sandbox, is a workspace you are outside of: read, edit and run in it with
  the workspace tools, naming it. Forking, sweeping, saving, stopping and
  shipping are carried out by the client attached on the person's machine;
  with none attached those calls say so, and your work here stays safe on
  this sandbox's disk.
- **This repository has no remote.** Do not push from here: when the person
  says to ship, there is one tool for it.

`;

/** The table that offers "this machine" as a place to run: inside a sandbox there is one place. */
const RUNS_FROM = "| Where | Use it when | What is different |";
const RUNS_TO = "Say once which one you chose and why.";

export const INSIDE_RUNS = `You are already in a sandbox and the slice runs here: there is no "this
machine" to choose, and status says what data each database is on. What
follows applies to a new sandbox, started by the client on the person's
machine.

`;

function replaceBetween(text: string, from: string, to: string, put: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start + 1);
  if (start === -1 || end === -1) throw new Error(`the skill no longer has the passage from "${from}" to "${to}": mcp/skill-inside.ts rewrites it for a server inside a sandbox, and must be updated with it`);
  return `${text.slice(0, start)}${put}${text.slice(end)}`;
}

/** SKILL.md as an agent inside a sandbox is given it. */
export function insideSkill(text: string): string {
  const where = replaceBetween(text, WHERE_FROM, WHERE_TO, INSIDE_WHERE);
  const runs = replaceBetween(where, RUNS_FROM, RUNS_TO, INSIDE_RUNS);
  return runs
    .replace("| Find code | `railway_search` |", "| Find code in a fork or another sandbox | `railway_search` |")
    .replace("| Read code | `railway_read` |", "| Read code there | `railway_read` |")
    .replace("| List files | `railway_list` |", "| List files there | `railway_list` |")
    .replace("| Edit code | `railway_edit` |", "| Edit code there (home: your own editor) | `railway_edit` |")
    .replace("| Write whole files | `railway_write` |", "| Write whole files there | `railway_write` |");
}

/** The rewrite `registerSkills` applies inside a sandbox: SKILL.md only; the references are the same from either door. */
export const insideRewrite = (path: string, bytes: Uint8Array): Uint8Array => (path === "SKILL.md" ? new TextEncoder().encode(insideSkill(new TextDecoder().decode(bytes))) : bytes);
