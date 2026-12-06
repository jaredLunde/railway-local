// How many sandboxes are live in the fixture's environment right now (everyone's), for the room gate before a
// story that forks: raildev's stacker has 16 GB. Prints one number; exits 1 when the platform cannot be asked in 30 s.
import { liveSandboxes, mintToken } from "../../src/raildev.ts";
import { fixture } from "../loops/lib.ts";
setTimeout(() => process.exit(1), 30_000).unref();
try {
  process.env.RLOCAL_RAILDEV_TOKEN ??= await mintToken();
  console.log((await liveSandboxes(fixture().environmentId)).length);
  process.exit(0);
} catch {
  process.exit(1);
}
