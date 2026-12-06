// A temporary directory a test file makes is removed when that file's process ends, whether its tests passed or not.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];
process.on("exit", () => {
  for (const directory of made) {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
    } catch {}
  }
});

/** `mkdtempSync(join(tmpdir(), prefix))`, removed at exit. */
export function scratchDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  made.push(directory);
  return directory;
}
