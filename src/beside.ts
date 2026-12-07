// Verification runs beside the dev servers (decision checks-run-beside-the-dev-servers). The dev servers are what an
// edit reaches and are never taken down for a check; what a check, and through it a ship, judges is the PRODUCTION
// image of the same generation, started as production starts it in a second Compose project `<slug>-v` on a network
// of its own, with the dev project's stores joined to that network under their private names. The pure rendering
// is src/compose.ts `renderBeside`; this file starts, stops and describes the set; the daemon (src/cli.ts,
// src/workspace-server.ts) decides when.
import { appliedModes } from "./compose.ts";

/**
 * What an apply runs each service as. Said (`RLOCAL_MODE=dev|production`) it is that. The start after a seal comes
 * back as it was last applied. Anything else on the workspace path is dev mode: an edit, a first up, and a copy of
 * another machine (a fork starts on its dev servers, so its first edit is an edit and not a switch of modes; what
 * is verified runs beside them). Off the workspace path there is no daemon to reach a dev server with, and every
 * service runs its image. Pure.
 */
export function applyMode(env: { RLOCAL_MODE?: string; RLOCAL_SAME_DATA?: string }, workspacePath: boolean, applied: Record<string, unknown> | undefined): "dev" | "production" {
  const asked = env.RLOCAL_MODE;
  if (asked === "dev" || asked === "production") return asked;
  if (!workspacePath) return "production";
  if (env.RLOCAL_SAME_DATA) {
    const modes = Object.values(appliedModes(applied));
    return modes.length && !modes.includes("dev") ? "production" : "dev";
  }
  return "dev";
}
