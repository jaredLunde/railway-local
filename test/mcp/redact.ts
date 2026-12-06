// What a live report must never carry: an absolute path under the person's home directory (a tool result may quote
// one, such as another checkout a slice was started from). Every such path is written with ~ in place of the home.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";

/** `text` with every occurrence of the home directory (as given, and as it resolves) replaced by ~. Pure given `homes`. */
export function homeAsTilde(text: string, homes: string[] = homesOf()): string {
  let out = text;
  for (const home of [...new Set(homes)].filter(home => home.length > 1).sort((a, b) => b.length - a.length)) out = out.replaceAll(home, "~");
  return out;
}

function homesOf(): string[] {
  const home = homedir();
  try {
    return [home, realpathSync(home)];
  } catch {
    return [home];
  }
}

/** Makes a run's own redaction (which every check, note and report line goes through) also write the home as ~. */
export function redactHome<T extends { redact(text: string): string }>(run: T): T {
  const before = run.redact.bind(run);
  run.redact = (text: string): string => homeAsTilde(before(text));
  return run;
}
