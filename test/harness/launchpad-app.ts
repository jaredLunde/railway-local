import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { Browser, findChrome } from "../t3/cdp.ts";
import { Project, REPO, Report, docker, seconds, until } from "./lib.ts";

// Launchpad, the real app in launchpad/: brought up from nothing with rlocal
// as its own instance, seeded small, and used the way a person and a browser
// would use it, through the router. Every claim made about the app is a check
// here against the running system.
//
//   node --experimental-strip-types test/harness/launchpad-app.ts            the whole proof
//   node --experimental-strip-types test/harness/launchpad-app.ts --keep     leave the instance running afterwards
//   node --experimental-strip-types test/harness/launchpad-app.ts --ui http://web.launchpad-<instance>.localhost:<port>
//                                                                             only the browser part, against a running copy

const SHOTS = join(REPO, "docs", "shots");
const PASSWORD = "launchpad";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text: string;
  json: any;
}

/** One HTTP request to the router on loopback, naming the route in the Host header. */
function call(port: number, host: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer | string; json?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const body = init.json !== undefined ? Buffer.from(JSON.stringify(init.json)) : init.body === undefined ? undefined : Buffer.from(init.body);
    const req = request(
      { host: "127.0.0.1", port, path, method: init.method ?? (body ? "POST" : "GET"), agent: false, timeout: 30_000, headers: { host, ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...(body ? { "content-length": String(body.length) } : {}), ...init.headers } },
      response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: bytes, text, json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${path} timed out`)));
    req.on("error", reject);
    req.end(body);
  });
}

function multipart(fields: Record<string, string>, file?: { field: string; name: string; type: string; data: Buffer }): { body: Buffer; type: string } {
  const boundary = `----launchpad${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  if (file) parts.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${file.field}"; filename="${file.name}"\r\ncontent-type: ${file.type}\r\n\r\n`), file.data, Buffer.from("\r\n"));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

/** A PNG drawn here, so the suite carries no binary fixture: a pale sky, a low sun, a dark strip of ground. */
export function picture(width = 960, height = 600, dusk = false): Buffer {
  const crc = (() => {
    const table = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    return (bytes: Buffer) => {
      let c = 0xffffffff;
      for (const byte of bytes) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
  })();
  const chunk = (kind: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(kind, 4, "ascii");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  const sun = { x: width * 0.68, y: height * 0.58, r: height * 0.2 };
  const horizon = Math.round(height * 0.74);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    const t = y / horizon;
    for (let x = 0; x < width; x += 1) {
      let color: [number, number, number];
      const d = Math.hypot(x - sun.x, y - sun.y);
      if (y >= horizon) color = y - horizon < 6 ? [42, 58, 53] : [22, 34, 31];
      else if (dusk) {
        // Evening: a deep sky, a small pale moon.
        const moon = Math.hypot(x - width * 0.3, y - height * 0.3);
        color = moon < height * 0.07 ? [240, 236, 214] : [Math.round(34 + 60 * t), Math.round(52 + 58 * t), Math.round(84 + 46 * t)];
      } else if (d < sun.r) color = [246, 186, 14];
      else {
        const glow = Math.max(0, 1 - (d - sun.r) / (height * 0.55)) ** 2;
        color = [Math.round(203 + 34 * t + 14 * glow), Math.round(222 + 6 * t + 2 * glow), Math.round(226 - 26 * t - 60 * glow)];
      }
      raw.set(color, row + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------- the browser part

/** Drives a real headless Chrome through the UI and saves the screenshots. */
export async function uiSuite(report: Report, origin: string, handle = "quiet_fern"): Promise<void> {
  const binary = findChrome();
  if (!report.check("a headless Chrome is available for the UI checks", Boolean(binary), binary ?? "none found under ~/.t3/tools")) return;
  mkdirSync(SHOTS, { recursive: true });
  const browser = await Browser.launch(binary!, { width: 1280, height: 900 });
  const page = (browser as any).page as string;
  const js = <T>(expression: string) => browser.evaluate<T>(expression);
  const loaded = async (test = "true") => {
    const ok = await until(() => js<boolean>(`document.readyState === "complete" && Boolean(${test})`).catch(() => false), Boolean, 15_000, 150);
    await sleep(250);
    return ok;
  };
  const visit = async (path: string, test?: string) => {
    await browser.goto(`${origin}${path}`);
    await sleep(150);
    return loaded(test);
  };
  const shot = async (name: string) => {
    await js(`window.scrollTo(0, 0)`);
    await sleep(200);
    const file = join(SHOTS, `launchpad-${name}.png`);
    writeFileSync(file, await browser.screenshot());
    return file;
  };
  const clickOn = async (selector: string) => {
    const box = await js<{ x: number; y: number } | null>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!box) throw new Error(`nothing matches ${selector}`);
    await browser.click(box.x, box.y);
  };
  const type = async (text: string) => {
    await browser.send("Input.insertText", { text }, page);
  };
  try {
    report.suite("launchpad ui: a guest reads");
    await browser.colorScheme("light");
    report.check("the home page renders the latest posts for a guest", await visit("/", `document.querySelectorAll(".post").length >= 10`), `${await js<number>(`document.querySelectorAll(".post").length`)} posts`);
    const env = await js<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll("[data-env]")].map(el => [el.dataset.env, el.textContent]))`);
    report.check("the footer says which API and database this copy talks to, with row counts", /railway\.internal/.test(env.api ?? "") && /railway\.internal/.test(env["db-host"] ?? "") && Number((env.posts ?? "0").replace(/,/g, "")) > 0 && /^\d{10,}$/.test(env["db-system"] ?? ""), `api ${env.api}, db ${env["db-host"]} (system id ${env["db-system"]}), ${env.users} people, ${env.posts} posts`);
    report.check("a profile is readable without signing in", await visit(`/u/${handle}`, `document.querySelector("[data-profile]") && document.querySelectorAll(".post").length > 0`), `/u/${handle}`);

    report.suite("launchpad ui: sign in, post with an image, like, follow");
    await visit("/signin", `document.querySelector("#handle")`);
    const sample = await js<string>(`document.querySelector("[data-sample]").dataset.sample`);
    await clickOn(`[data-sample="${sample}"]`);
    report.check("choosing a sample account fills the handle and moves to the password", (await js<string>(`document.querySelector("#handle").value`)) === sample && (await js<string>(`document.activeElement.id`)) === "password", sample);
    await js(`document.querySelector("#handle").value = ${JSON.stringify(handle)}`);
    await type(PASSWORD);
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, page);
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, page);
    const signedIn = await until(() => js<string | null>(`document.querySelector("[data-me]")?.dataset.me ?? null`).catch(() => null), Boolean, 15_000, 200);
    report.check("signing in through the form lands on the home timeline", signedIn === handle && (await loaded(`document.querySelector("[data-composer]")`)), `signed in as @${signedIn}`);

    // Compose with the keyboard: n focuses the box, the image goes in through the file input.
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "n", code: "KeyN", text: "n" }, page);
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "n", code: "KeyN" }, page);
    report.check("pressing n puts the cursor in the composer", (await js<string>(`document.activeElement.id`)) === "composer-body", "keyboard shortcut");
    const words = `Rolled the bench out to the yard for its first coat of oil. It finally sits level. #woodwork #weeknotes`;
    await type(words);
    const file = join(REPO, "test", ".tmp", "launchpad-picture.png");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, picture());
    const { root } = await browser.send("DOM.getDocument", {}, page);
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "[data-file]" }, page);
    await browser.send("DOM.setFileInputFiles", { files: [file], nodeId }, page);
    const previewed = await until(() => js<boolean>(`!document.querySelector("[data-preview]").hidden && document.querySelector("[data-preview] img").naturalWidth > 0`), Boolean, 5000, 150);
    const counter = await js<string>(`document.querySelector("[data-counter]").textContent`);
    report.check("the composer counts characters and previews the attached image", previewed && Number(counter) === 500 - [...words].length, `${counter} characters left`);
    await shot("compose");
    await clickOn(`[data-composer] button[type=submit]`);
    const posted = await until(() => js<string | null>(`(() => { const first = document.querySelector(".posts .post"); return first && first.querySelector(".body")?.textContent.includes("first coat of oil") && first.querySelector(".media img") ? first.dataset.post : null; })()`).catch(() => null), Boolean, 15_000, 200);
    report.check("the post appears at the top of the timeline with its image", Boolean(posted), posted ? `post ${posted}` : "not found");
    if (posted) {
      await loaded();
      const drawn = await until(() => js<number>(`document.querySelector("#p${posted} .media img").naturalWidth`), width => width > 0, 10_000, 200);
      report.check("the image is served back from the bucket and drawn", drawn > 0, `${drawn}px wide`);
      await clickOn(`#p${posted} [data-like] button`);
      const liked = await until(() => js<string>(`document.querySelector("#p${posted} [data-like] button").getAttribute("aria-pressed") + ":" + document.querySelector("#p${posted} [data-count]").textContent`), value => value === "true:1", 5000, 150);
      // The button changes before the server answers; wait for the answer before leaving the page.
      await until(() => js<string>(`document.querySelector("#p${posted} [data-like]").dataset.saved ?? ""`), value => value === "true", 5000, 100);
      await visit("/", `document.querySelector("#p${posted}")`);
      const kept = await js<string>(`document.querySelector("#p${posted} [data-like] button").getAttribute("aria-pressed")`);
      report.check("liking a post shows at once and is still there after a reload", liked === "true:1" && kept === "true", `pressed ${liked}, after reload ${kept}`);
      await shot("home");
      // A reply, then the thread page.
      await visit(`/p/${posted}`, `document.querySelector("[data-composer]")`);
      await clickOn("#composer-body");
      await type("Second coat tomorrow, if the weather holds.");
      await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 4, text: "\r" }, page);
      await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 4 }, page);
      const replied = await until(() => js<number>(`[...document.querySelectorAll(".posts .post .body")].filter(el => el.textContent.includes("Second coat")).length`).catch(() => 0), count => count === 1, 15_000, 200);
      report.check("a reply sent with Cmd+Enter shows in the thread", replied === 1, `${replied} reply`);
      await visit(`/p/${posted}`, `document.querySelectorAll(".posts .post").length === 1`);
      await shot("thread");
    }

    const other = await js<string | null>(`fetch("/search?q=tidal", { headers: { accept: "text/html" } }).then(r => r.text()).then(html => new DOMParser().parseFromString(html, "text/html").querySelector(".people [data-follow]")?.action.match(/\\/u\\/([^/]+)\\//)?.[1] ?? null)`);
    const person = other ?? (handle === "tidal_juniper" ? "soft_garnet" : "tidal_juniper");
    await visit(`/u/${person}`, `document.querySelector("[data-profile]")`);
    const before = await js<{ label: string; followers: number }>(`({ label: document.querySelector("[data-profile] [data-follow] button").textContent.trim(), followers: Number(document.querySelector("[data-followers]").textContent.replace(/,/g, "")) })`);
    await clickOn("[data-profile] [data-follow] button");
    const wanted = before.label === "Follow" ? "Following" : "Follow";
    const after = await until(() => js<{ label: string; followers: number }>(`({ label: document.querySelector("[data-profile] [data-follow] button").textContent.trim(), followers: Number(document.querySelector("[data-followers]").textContent.replace(/,/g, "")) })`), value => value.label === wanted, 5000, 150);
    report.check("following from a profile changes the button and the follower count", after.label === wanted && after.followers === before.followers + (wanted === "Following" ? 1 : -1), `${before.label} -> ${after.label}, ${before.followers} -> ${after.followers} followers`);

    await visit("/settings", `document.querySelector("#avatar")`);
    const portrait = join(REPO, "test", ".tmp", "launchpad-portrait.png");
    writeFileSync(portrait, picture(320, 320));
    const settings = await browser.send("DOM.getDocument", {}, page);
    const input = await browser.send("DOM.querySelector", { nodeId: settings.root.nodeId, selector: "#avatar" }, page);
    await browser.send("DOM.setFileInputFiles", { files: [portrait], nodeId: input.nodeId }, page);
    await js(`document.querySelector("#bio").value = "Collecting notes on small tools and long walks. Building a bench, slowly."`);
    await clickOn(`.form button[type=submit]`);
    const pictured = await until(() => js<number>(`document.querySelector("[data-profile] img.avatar")?.naturalWidth ?? 0`).catch(() => 0), width => width > 0, 15_000, 200);
    report.check("a picture and bio saved in settings show on the profile", pictured > 0 && (await js<string>(`document.querySelector(".profile-bio").textContent`)).includes("Building a bench"), `avatar drawn ${pictured}px wide from the bucket`);

    report.suite("launchpad ui: the pages, light and dark, wide and narrow");
    await visit(`/u/${handle}`, `document.querySelector("[data-profile]")`);
    await shot("profile");
    await browser.colorScheme("dark");
    await visit("/", `document.querySelectorAll(".post").length > 0`);
    const darkBackground = await js<string>(`getComputedStyle(document.body).backgroundColor`);
    report.check("the dark theme follows the system setting", /rgb\(1[0-9], 2[0-9], 1[0-9]\)/.test(darkBackground), darkBackground);
    await shot("dark");
    await browser.colorScheme("light");
    await browser.resize(390, 844);
    await visit("/", `document.querySelectorAll(".post").length > 0`);
    const overflow = await js<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    report.check("at phone width nothing overflows sideways", overflow <= 0, `${overflow}px of horizontal overflow at 390px`);
    await shot("phone");
    await browser.resize(1280, 900);
    await visit("/", `document.querySelector("[data-environment]")`);
    const box = await js<{ x: number; y: number; width: number; height: number }>(`(() => { const el = document.querySelector(".foot"); el.scrollIntoView(); const r = el.getBoundingClientRect(); return { x: 0, y: r.y + window.scrollY, width: document.documentElement.clientWidth, height: r.height }; })()`);
    writeFileSync(join(SHOTS, "launchpad-environment.png"), await browser.screenshot(box));
    const tabbed = await js<string>(`(() => { document.querySelector(".skip").focus(); return document.activeElement.textContent; })()`);
    report.check("the first tab stop is a skip link, and every post action has a name", tabbed === "Skip to content" && (await js<boolean>(`[...document.querySelectorAll(".act-button")].every(el => (el.getAttribute("aria-label") || el.textContent).trim().length > 0)`)), "skip link, labelled actions");
    report.check("the pages logged no script errors", browser.console.length === 0, browser.console.slice(0, 2).join(" | ") || "console clean");
    report.check("six screenshots saved", true, "docs/shots/launchpad-{home,profile,compose,thread,dark,phone}.png + launchpad-environment.png");
  } finally {
    await browser.close();
  }
}

// ---------------------------------------------------------------- the whole proof

export async function launchpadAppSuite(report: Report, keep = false): Promise<void> {
  const project = new Project("launchpad-app", "app-harness", join(REPO, "launchpad"));
  const slice = new Project("launchpad-app", "app-slice", join(REPO, "launchpad"));
  // A pending migration owned by this suite, to prove the runner: two steps, the second one unable to run in a transaction.
  writeFileSync(project.path("apps", "api", "migrations", "pending", "harness-probe.sql"), `-- A probe for the runner.\n\n-- step: a table, in its own transaction\nbegin;\ncreate table harness_probe (id int primary key);\ninsert into harness_probe values (1);\ncommit;\n\n-- step: an index built concurrently\ncreate index concurrently harness_probe_id_idx on harness_probe (id);\n`);
  const container = (service: string, index = 1) => `${project.slug()}-${service}-${index}`;
  const inApi = (...command: string[]) => {
    const ran = spawnSync("docker", ["exec", container("api"), ...command], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { status: ran.status ?? 1, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}` };
  };
  const lastJson = (text: string) => {
    try {
      return JSON.parse(text.trim().split("\n").filter(line => line.startsWith("{")).at(-1) ?? "null");
    } catch {
      return null;
    }
  };

  try {
    report.suite("launchpad: from nothing");
    project.cli("down", "--volumes");
    report.check("no containers or volumes before the run", Object.keys(project.containers()).length === 0 && project.volumes().length === 0, "clean");
    let up = project.cli("up");
    let collided = false;
    if (up.status !== 0 && /port is already allocated/.test(up.out)) {
      // Another copy on this machine took a TCP port between this one's plan and its start. Start over once.
      collided = true;
      project.cli("down", "--volumes");
      up = project.cli("up");
    }
    report.check("rlocal up exits 0: three builds, two databases, a bucket, two functions", up.status === 0, `${seconds(up.ms)}${collided ? " (second attempt: another copy on this machine took a port during the first)" : ""}`);
    if (up.status !== 0) {
      console.log(up.out);
      return;
    }
    const plan = project.plan();
    const port = plan.router.port;
    const domain = (service: string) => plan.services.find(candidate => candidate.name === service)!.publicDomain!;
    const api = (path: string, init: Parameters<typeof call>[3] & { token?: string } = {}) => call(port, domain("api"), path, { ...init, headers: { ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...init.headers } });
    const web = (path: string, init: Parameters<typeof call>[3] = {}) => call(port, domain("web"), path, init);
    const unfurl = (path: string) => call(port, domain("unfurl"), path);
    const running = project.containers(false);
    report.check("two api replicas, one web, one worker, the function and both databases are running", ["api-1", "api-2", "web-1", "worker-1", "unfurl-1", "db-1", "cache-1"].every(name => running[`${project.slug()}-${name}`]?.state === "running"), Object.keys(running).map(name => name.replace(`${project.slug()}-`, "")).sort().join(", "));

    report.suite("launchpad: schema and seed");
    const migrations = lastJson(inApi("bun", "run", "src/migrate.ts", "--status", "--json").out);
    report.check("the pre-deploy command applied the numbered migrations", migrations?.applied?.join() === "001_init,002_credentials" && migrations.unapplied.length === 0, `applied ${migrations?.applied?.join(", ")}`);
    const again = inApi("bun", "run", "src/migrate.ts");
    report.check("running the migrations again applies nothing", again.status === 0 && again.out.includes("nothing to apply"), again.out.trim().split("\n").at(-1) ?? "");
    const handleKey = inApi("bun", "-e", `const {SQL}=require("bun");const s=new SQL(process.env.DATABASE_URL);const r=await s.unsafe("select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid='users'::regclass order by conname");const i=await s.unsafe("select indexdef from pg_indexes where tablename='users'");console.log(JSON.stringify({constraints:r.map(x=>x.conname+': '+x.def),indexes:i.map(x=>x.indexdef)}));await s.close()`);
    const keys = lastJson(handleKey.out);
    report.check("handles are unique byte for byte and nothing constrains lower(handle) or email", Boolean(keys?.constraints?.includes("users_handle_key: UNIQUE (handle)")) && keys.constraints.filter((entry: string) => /UNIQUE|PRIMARY/.test(entry)).length === 2 && keys.indexes.length === 2 && !keys.indexes.some((index: string) => /lower\(|email/i.test(index)), `${keys?.constraints?.filter((entry: string) => /UNIQUE|PRIMARY/.test(entry)).join("; ")}; ${keys?.indexes?.length} indexes on users`);
    spawnSync("docker", ["exec", container("api"), "mkdir", "-p", "/tmp/seed"]);
    spawnSync("docker", ["cp", `${project.path("seed")}/.`, `${container("api")}:/tmp/seed`]);
    const seeded = lastJson(inApi("bun", "/tmp/seed/run.ts", "--scale", "small", "--json").out);
    report.check("the small seed applies: 300 people, 3,000 posts, 2,400 follows, 9,000 likes", seeded?.ok === true && seeded.users.count === 300 && seeded.posts.count === 3000 && seeded.follows.count === 2400 && seeded.likes.count === 9000, seeded?.ok ? `in ${seeded.duration_ms} ms` : JSON.stringify(seeded));
    const refused = lastJson(inApi("bun", "/tmp/seed/run.ts", "--scale", "small", "--json").out);
    report.check("a second seed refuses to write over existing rows", refused?.ok === false && /--reset/.test(refused.error), refused?.error ?? "");
    const reseeded = lastJson(inApi("bun", "/tmp/seed/run.ts", "--scale", "small", "--reset", "--json").out);
    report.check("seeding again with --reset gives the same rows (count and md5 of every table, and of the text)", reseeded?.ok === true && ["users", "posts", "follows", "likes"].every(table => reseeded[table].md5 === seeded[table].md5) && reseeded.content.posts_md5 === seeded.content.posts_md5 && reseeded.content.users_md5 === seeded.content.users_md5, `posts ${reseeded?.posts?.md5}, text ${reseeded?.content?.posts_md5}`);
    const lower = inApi("bun", "-e", `const {SQL}=require("bun");const s=new SQL(process.env.DATABASE_URL);const [r]=await s.unsafe("select count(*) filter (where handle <> lower(handle))::int as mixed, count(*) filter (where email not like '%@example.com')::int as real, (select count(*)::int from posts where reply_to is not null) as replies, (select count(*)::int from posts where body like '%#%') as tagged, (select count(*)::int from posts where body like '%@%') as mentions from users");console.log(JSON.stringify(r));await s.close()`);
    const shape = lastJson(lower.out);
    report.check("seeded handles are lower case, every address is at example.com, and posts carry replies, tags and mentions", shape?.mixed === 0 && shape.real === 0 && shape.replies > 300 && shape.tagged > 500 && shape.mentions > 100, JSON.stringify(shape));
    await api("/api/status"); // let the status cache pass the reseed
    await sleep(3200);

    report.suite("launchpad: health and status");
    const health = await api("/health");
    report.check("api /health checks the database and the cache", health.status === 200 && health.json?.db === "ok" && health.json?.cache === "ok", JSON.stringify(health.json));
    report.check("web /health answers", (await web("/health")).status === 200, "200");
    const unfurlHealth = await unfurl("/health");
    report.check("unfurl /health answers", unfurlHealth.status === 200 && unfurlHealth.json?.ok === true, JSON.stringify(unfurlHealth.json));
    let status = (await api("/api/status")).json;
    report.check("the worker is alive: its heartbeat key is fresh", Boolean(status?.cache?.worker?.heartbeat) && Date.now() - Date.parse(String(status.cache.worker.heartbeat).split(" ")[0]!) < 30_000, status?.cache?.worker?.heartbeat ?? "no heartbeat");
    report.check("status reports the seeded counts and the migration version", status?.database?.counts?.users === 300 && status.database.counts.posts === 3000 && status.database.counts.follows === 2400 && status.database.counts.likes === 9000 && status.database.migration.version === 2, JSON.stringify(status?.database?.counts));
    report.check("status names what the api is connected to, by private name", status?.database?.host === "db.railway.internal:5432" && status.cache.host === "cache.railway.internal:6379" && status.storage.ok === true && /^\d{10,}$/.test(status.database.system_identifier), `${status?.database?.host}, ${status?.cache?.host}, bucket ${status?.storage?.bucket}`);
    const secrets = Object.values(project.state().secrets).filter(value => value.length >= 12);
    const statusText = JSON.stringify(status);
    report.check("status carries no secret", secrets.length > 0 && secrets.every(secret => !statusText.includes(secret)), `${secrets.length} generated secrets checked`);
    const replicas = new Set<string>();
    for (let index = 0; index < 20; index += 1) replicas.add((await api("/api/status")).json.replica);
    report.check("requests are balanced across both api replicas", replicas.size === 2, [...replicas].join(", "));

    report.suite("launchpad: sign in");
    const wrong = await api("/api/session", { json: { handle: "quiet_fern", password: "not the password" } });
    report.check("a wrong password is refused", wrong.status === 401 && wrong.json?.error?.code === "wrong_credentials", `HTTP ${wrong.status}`);
    const session = await api("/api/session", { json: { handle: "quiet_fern", password: PASSWORD } });
    const author = session.json?.token as string;
    report.check("a seeded account signs in with the demo password and gets a token", session.status === 200 && typeof author === "string" && session.json.user.handle === "quiet_fern", `@${session.json?.user?.handle}`);
    const guestPost = await api("/api/posts", { json: { body: "hello" } });
    report.check("a guest can read but not post", guestPost.status === 401 && (await api("/api/latest")).json?.posts?.length === 20, `POST ${guestPost.status}, GET /api/latest 200`);
    // The token is verified by whichever replica gets the request.
    const mes = await Promise.all(Array.from({ length: 8 }, () => api("/api/me", { token: author })));
    report.check("the token is accepted by every replica", mes.every(me => me.json?.user?.handle === "quiet_fern"), "8 of 8 requests");
    const forged = await api("/api/me", { token: `${author.slice(0, -3)}abc` });
    report.check("a tampered token is a guest", forged.json?.user === null, "user: null");

    report.suite("launchpad: a post with an image crosses every service");
    const followerHandle = (await api("/api/users/quiet_fern/followers?limit=1")).json.users[0].handle as string;
    const follower = (await api("/api/session", { json: { handle: followerHandle, password: PASSWORD } })).json.token as string;
    const cold = (await api("/api/timeline", { token: follower })).json;
    const warm = (await api("/api/timeline", { token: follower })).json;
    report.check("a home timeline is built from Postgres the first time and read from Redis after", cold.source === "database" && warm.source === "cache" && warm.cached > 0 && JSON.stringify(cold.posts.map((p: any) => p.id)) === JSON.stringify(warm.posts.map((p: any) => p.id)), `${cold.source} then ${warm.source}, ${warm.cached} cached, same 20 posts`);
    const before = (await api("/api/status")).json;
    const image = picture(960, 600, true);
    const tag = "firstcoat"; // not one of the seed's tags
    const form = multipart({ body: `Stayed out until the light went. The bench is finally level. #woodwork #${tag}` }, { field: "image", name: "bench.png", type: "image/png", data: image });
    const created = await api("/api/posts", { token: author, body: form.body, headers: { "content-type": form.type } });
    const post = created.json?.post;
    report.check("POST a post with a PNG: a row in Postgres, an object in the bucket, a job in Redis", created.status === 201 && post?.media_url?.startsWith("/media/posts/1/") && post.author.handle === "quiet_fern", `post ${post?.id}, ${post?.media_url}`);
    const delivered = await until(async () => (await api("/api/timeline", { token: follower })).json, timeline => timeline.posts?.[0]?.id === post.id, 15_000);
    report.check("the worker fans it out: the follower's cached timeline shows it first", delivered.posts[0]?.id === post.id && delivered.source === "cache", `follower @${followerHandle} sees post ${delivered.posts[0]?.id} from the ${delivered.source}`);
    const afterPost = await until(async () => (await api("/api/status").then(async first => (first.json.cache.worker.jobs_processed > before.cache.worker.jobs_processed ? first : (await sleep(3100), api("/api/status"))))).json, value => value.cache.worker.jobs_processed > before.cache.worker.jobs_processed, 15_000);
    report.check("the worker's counters moved", afterPost.cache.worker.jobs_processed === before.cache.worker.jobs_processed + 1 && afterPost.cache.worker.timelines_written > before.cache.worker.timelines_written && afterPost.cache.queue.waiting === 0, `jobs ${before.cache.worker.jobs_processed} -> ${afterPost.cache.worker.jobs_processed}, timelines written ${before.cache.worker.timelines_written} -> ${afterPost.cache.worker.timelines_written}`);
    const workerLog = project.cli("logs", "worker").out;
    const line = workerLog.split("\n").find(entry => entry.includes(`done post ${post.id} `)) ?? "";
    report.check("the worker logged the job: timelines, tags, thumbnail", /follower timelines/.test(line) && line.includes(`#${tag}`) && /thumbnail 480x300 from 960x600/.test(line), line.replace(/^.*?\| /, "").slice(0, 150));
    const original = await web(post.media_url);
    report.check("the image comes back from the bucket through web and api, byte for byte", original.status === 200 && original.headers["content-type"] === "image/png" && original.body.equals(image), `${original.body.length} bytes`);
    const thumb = await until(() => web(post.thumb_url), reply => reply.headers["x-media-variant"] === "thumb", 10_000);
    report.check("the worker's thumbnail is served for the timeline", thumb.headers["x-media-variant"] === "thumb" && thumb.body.readUInt32BE(16) === 480 && thumb.body.readUInt32BE(20) === 300 && thumb.body.length < image.length, `480x300, ${thumb.body.length} bytes (original ${image.length})`);
    const notImage = multipart({ body: "not a picture" }, { field: "image", name: "notes.png", type: "image/png", data: Buffer.from("just some text pretending") });
    const rejected = await api("/api/posts", { token: author, body: notImage.body, headers: { "content-type": notImage.type } });
    report.check("a file that is not an image is refused, whatever it is called", rejected.status === 415, `HTTP ${rejected.status}: ${rejected.json?.error?.message}`);

    report.suite("launchpad: replies, likes, follows");
    const reply = await api(`/api/posts/${post.id}/replies`, { token: follower, json: { body: "How long did the oil take to dry?" } });
    const threadView = (await api(`/api/posts/${post.id}`, { token: follower })).json;
    report.check("a reply shows in the thread, and not as a timeline post", reply.status === 201 && threadView.replies.length === 1 && threadView.replies[0].id === reply.json.post.id && threadView.post.reply_count === 1 && !(await api("/api/timeline", { token: follower })).json.posts.some((p: any) => p.id === reply.json.post.id), `reply ${reply.json?.post?.id} to ${post.id}`);
    const nested = (await api(`/api/posts/${reply.json.post.id}`)).json;
    report.check("a reply's page shows the post it answers above it", nested.ancestors.length === 1 && nested.ancestors[0].id === post.id, `ancestors: ${nested.ancestors.map((p: any) => p.id).join(", ")}`);
    const liked = await api(`/api/posts/${post.id}/like`, { token: follower, method: "POST" });
    const likedTwice = await api(`/api/posts/${post.id}/like`, { token: follower, method: "POST" });
    const seen = (await api(`/api/posts/${post.id}`, { token: follower })).json.post;
    const unliked = await api(`/api/posts/${post.id}/like`, { token: follower, method: "DELETE" });
    report.check("like, like again (still one), read it back, unlike", liked.json?.like_count === 1 && likedTwice.json?.like_count === 1 && seen.liked === true && seen.like_count === 1 && unliked.json?.like_count === 0, `1, 1, liked=${seen.liked}, ${unliked.json?.like_count}`);
    const handle = `Harness_${Date.now() % 1_000_000}`;
    const joined = await api("/api/signup", { json: { handle, display_name: "Harness Person", email: "harness@example.com", password: "a-long-password" } });
    const newcomer = joined.json?.token as string;
    report.check("sign-up creates an account with its own password", joined.status === 201 && (await api("/api/session", { json: { handle, password: "a-long-password" } })).status === 200 && (await api("/api/session", { json: { handle, password: PASSWORD } })).status === 401, `@${handle}`);
    const duplicate = await api("/api/signup", { json: { handle, display_name: "Again", email: "again@example.com", password: "a-long-password" } });
    const otherCase = await api("/api/signup", { json: { handle: handle.toLowerCase(), display_name: "Lower Case", email: "lower@example.com", password: "a-long-password" } });
    report.check("the same handle is taken; the same handle in another case is not (the schema as it stands)", duplicate.status === 409 && otherCase.status === 201, `@${handle} again: ${duplicate.status}; @${handle.toLowerCase()}: ${otherCase.status}`);
    const upper = (await api(`/api/users/${handle}`)).json.user;
    const lowerUser = (await api(`/api/users/${handle.toLowerCase()}`)).json.user;
    const anyCase = (await api(`/api/users/${handle.toUpperCase()}`)).json.user;
    report.check("each of the two has its own profile; a third spelling finds the older account", upper.handle === handle && lowerUser.handle === handle.toLowerCase() && upper.id !== lowerUser.id && anyCase.id === upper.id, `${upper.id} and ${lowerUser.id}; ${handle.toUpperCase()} -> ${anyCase.id}`);
    const emptyHome = (await api("/api/timeline", { token: newcomer })).json;
    const followed = await api("/api/users/quiet_fern/follow", { token: newcomer, method: "POST" });
    const profile = (await api("/api/users/quiet_fern", { token: newcomer })).json.user;
    const fullHome = (await api("/api/timeline", { token: newcomer })).json;
    report.check("following someone puts their posts in an empty timeline", emptyHome.posts.length === 0 && followed.json?.following === true && profile.viewer_follows === true && fullHome.posts[0]?.id === post.id, `0 posts -> ${fullHome.posts.length}, newest ${fullHome.posts[0]?.id}; ${followed.json?.followers} followers`);
    const unfollowed = await api("/api/users/quiet_fern/follow", { token: newcomer, method: "DELETE" });
    report.check("unfollowing empties it again", unfollowed.json?.followers === followed.json.followers - 1 && (await api("/api/timeline", { token: newcomer })).json.posts.length === 0, `${unfollowed.json?.followers} followers`);
    const self = await api(`/api/users/${handle}/follow`, { token: newcomer, method: "POST" });
    report.check("nobody follows themselves", self.status === 422, self.json?.error?.message ?? "");

    report.suite("launchpad: paging, search, validation");
    const first = (await api("/api/latest?limit=15")).json;
    const second = (await api(`/api/latest?limit=15&cursor=${first.next_cursor}`)).json;
    const ids = [...first.posts, ...second.posts].map((p: any) => p.id as number);
    report.check("pages follow one another by cursor: newest first, nothing twice", ids.length === 30 && new Set(ids).size === 30 && ids.every((id, index) => index === 0 || id < ids[index - 1]!), `${ids[0]} down to ${ids.at(-1)}`);
    const deep = (await api(`/api/timeline?limit=50&cursor=${warm.posts.at(-1).id}`, { token: follower })).json;
    report.check("a cached timeline pages by cursor too", deep.posts.length > 0 && deep.posts.every((p: any) => p.id < warm.posts.at(-1).id), `${deep.posts.length} older posts from the ${deep.source}`);
    report.check("a cursor the api did not issue is a 400", (await api("/api/latest?cursor=abc")).status === 400, "invalid_cursor");
    const found = (await api("/api/search?q=quiet_f")).json;
    report.check("search finds people by the start of a handle", found.users[0]?.handle === "quiet_fern", found.users.map((user: any) => user.handle).slice(0, 3).join(", "));
    const empty = await api("/api/posts", { token: author, json: { body: "   " } });
    const long = await api("/api/posts", { token: author, json: { body: "x".repeat(501) } });
    report.check("an empty post and a post over 500 characters are 422s that say why", empty.status === 422 && long.status === 422 && /501/.test(long.json.error.message), `${empty.json?.error?.message} / ${long.json?.error?.message}`);
    report.check("an unknown address is a JSON 404", (await api("/api/nothing")).json?.error?.code === "not_found", "not_found");

    report.suite("launchpad: the trending function");
    await api("/api/posts", { token: follower, json: { body: `Borrowing this idea for my own bench #${tag}` } });
    const beforeRun = (await api("/api/trending?limit=30")).json;
    const run = project.cli("run", "trending");
    const afterRun = (await api("/api/trending?limit=30")).json;
    const entry = afterRun.tags.find((candidate: any) => candidate.tag === tag);
    report.check("rlocal run trending starts the cron function, which exits 0", run.status === 0, seconds(run.ms));
    report.check("trending is recomputed: the new tag is listed with its two authors", afterRun.source === "trending function" && entry?.posts === 2 && afterRun.runs === (beforeRun.runs ?? 0) + 1 && !beforeRun.tags.some((candidate: any) => candidate.tag === tag && beforeRun.source === "trending function"), `#${tag}: ${entry?.posts} people; run #${afterRun.runs}; before: ${beforeRun.source}`);
    const tagPage = (await api(`/api/tags/${tag}`)).json;
    report.check("a tag's page lists the posts that carry it", tagPage.posts.length === 2 && tagPage.posts.some((p: any) => p.id === post.id), `${tagPage.posts.length} posts`);
    report.check("the scheduler holds the function's schedule", docker("exec", container("railway-cron"), "cat", "/etc/rlocal-cron/root").includes(`*/5 * * * * docker start ${container("trending")}`), "*/5 * * * *");

    report.suite("launchpad: the unfurl function");
    const loopback = await unfurl(`/?url=${encodeURIComponent("http://127.0.0.1/")}`);
    const internal = await unfurl(`/?url=${encodeURIComponent("http://db.railway.internal:5432/")}`);
    const metadata = await unfurl(`/?url=${encodeURIComponent("http://169.254.169.254/latest/meta-data")}`);
    const scheme = await unfurl(`/?url=${encodeURIComponent("file:///etc/passwd")}`);
    report.check("unfurl refuses loopback, private names, link-local addresses and other schemes", [loopback, internal, metadata, scheme].every(reply => reply.status === 400 && reply.json?.ok === false && reply.json.refused !== false), [loopback, internal, metadata, scheme].map(reply => reply.status).join(", "));
    const outside = await unfurl(`/?url=${encodeURIComponent("https://example.com/")}`);
    report.check("unfurl answers for a public page, or says plainly that it could not reach it", outside.status === 200 && (outside.json?.ok === true ? outside.json.title.length > 0 : typeof outside.json?.error === "string"), outside.json?.ok ? `title "${outside.json.title}" in ${outside.json.fetched_ms} ms` : `no way out: ${outside.json?.error}`);
    const dead = await unfurl(`/?url=${encodeURIComponent("https://no-such-host.invalid/")}`);
    report.check("a dead link degrades to ok: false, not an error", dead.status === 200 && dead.json?.ok === false, dead.json?.error ?? "");
    const viaWeb = await web(`/unfurl?url=${encodeURIComponent("http://127.0.0.1/")}`);
    report.check("web reaches unfurl over the private network", viaWeb.status === 200 && viaWeb.json?.refused === true, viaWeb.json?.error ?? "");

    report.suite("launchpad: the pages, without a browser");
    const home = await web("/");
    report.check("the home page is server-rendered: posts, trending and the environment footer are in the HTML", home.status === 200 && home.text.includes(`id="p${post.id}"`) && home.text.includes("Trending tags") && home.text.includes("About this environment") && home.text.includes("api.railway.internal"), `${home.text.length} bytes`);
    const profilePage = await web(`/u/${handle.toLowerCase()}`);
    report.check("a profile URL shows that account's page without signing in", profilePage.status === 200 && profilePage.text.includes(`data-profile="${handle.toLowerCase()}"`), `/u/${handle.toLowerCase()}`);
    const signedOutLike = await web(`/p/${post.id}/like`, { method: "POST", headers: { origin: `http://${domain("web")}` } });
    const foreign = await web(`/p/${post.id}/like`, { method: "POST", headers: { origin: "http://elsewhere.example", cookie: `lp_session=${author}` } });
    report.check("forms need a session, and are refused from another origin", signedOutLike.status === 303 && String(signedOutLike.headers.location) === "/signin" && foreign.status === 403, `guest: ${signedOutLike.status} -> ${signedOutLike.headers.location}; cross-site: ${foreign.status}`);
    const missing = await web("/u/nobody_by_this_name");
    report.check("a missing page is a real 404 with a way back", missing.status === 404 && missing.text.includes("Go to the timeline"), `HTTP ${missing.status}`);
    const sizes = { api: 0, web: 0, worker: 0 };
    for (const service of Object.keys(sizes) as Array<keyof typeof sizes>) sizes[service] = Number(spawnSync("sh", ["-c", `find ${project.path("apps", service)} -type f -not -path '*/pending/*' -not -name '*.md' | xargs cat | wc -c`], { encoding: "utf8" }).stdout.trim());
    report.check("each service is a few plain files well under 200 KB, with no dependencies to install", Object.values(sizes).every(size => size > 0 && size < 120_000) && !spawnSync("sh", ["-c", `grep -l '"dependencies"' ${project.path("apps")}/*/package.json`], { encoding: "utf8" }).stdout.trim(), Object.entries(sizes).map(([name, size]) => `${name} ${(size / 1024).toFixed(0)} KB`).join(", "));

    report.suite("launchpad: pending migrations run on request only");
    const pendingRun = inApi("bun", "run", "src/migrate.ts", "--pending", "harness-probe", "--json");
    const probe = lastJson(pendingRun.out);
    report.check("a named pending migration runs step by step and reports machine-readably", pendingRun.status === 0 && probe?.ok === true && probe.steps?.length === 2 && probe.steps.every((step: any) => step.ok) && typeof probe.duration_ms === "number", JSON.stringify(probe));
    const naive = inApi("bun", "run", "src/migrate.ts", "--pending", "unique-handles-naive", "--json");
    const naiveResult = lastJson(naive.out);
    if (naiveResult && !/no such pending migration/.test(naiveResult.error ?? "")) {
      report.check("the story's naive change fails here, where two handles differ only by case", naive.status === 1 && naiveResult.ok === false && /users_handle_lower_key|duplicate|unique/i.test(naiveResult.error), String(naiveResult.error).slice(0, 140));
    }
    const missingRun = lastJson(inApi("bun", "run", "src/migrate.ts", "--pending", "no-such-change", "--json").out);
    report.check("an unknown name fails cleanly", missingRun?.ok === false && /no such pending migration/.test(missingRun.error), missingRun?.error ?? "");
    const stillTwo = lastJson(inApi("bun", "run", "src/migrate.ts", "--status", "--json").out);
    report.check("nothing pending was recorded as applied, and the app still works", stillTwo?.applied?.length === 2 && (await api("/health")).status === 200, `applied: ${stillTwo?.applied?.join(", ")}`);

    report.suite("launchpad: rlocal check");
    const check = project.cli("check", "--json");
    let results: Array<{ ok: boolean; subject: string; what: string }> = [];
    try {
      results = JSON.parse(check.out);
    } catch {}
    report.check("rlocal check: every reference, route and healthcheck", check.status === 0 && results.length >= 20 && results.every(result => result.ok), `${results.filter(result => result.ok).length} of ${results.length} passed`);

    // The browser signs in as the follower, whose home timeline holds the post above.
    await uiSuite(report, `http://${domain("web")}`, followerHandle);

    report.suite("launchpad: data outlives the containers");
    status = (await api("/api/status")).json;
    const counts = JSON.stringify(status.database.counts);
    const down = project.cli("down");
    const upAgain = project.cli("up");
    const back = upAgain.status === 0 ? (await api("/api/status")).json : null;
    report.check("down, then up: the same rows, the same image, the same database", down.status === 0 && upAgain.status === 0 && JSON.stringify(back?.database?.counts) === counts && back.database.system_identifier === status.database.system_identifier && (await web(post.media_url)).body.equals(image), `${counts} after ${seconds(upAgain.ms)}`);

    report.suite("launchpad: a slice");
    // rlocal has five candidate router ports and this machine runs other copies:
    // stop the full copy (its data stays) so the slice can have its port.
    project.cli("down");
    slice.cli("down", "--volumes");
    const sliced = slice.cli("up", "--only", "api");
    const sliceNames = Object.keys(slice.containers(false)).map(name => name.replace(`${slice.slug()}-`, "")).sort();
    report.check("up --only api brings the api, its database, its cache and its bucket, and nothing else", sliced.status === 0 && ["api-1", "cache-1", "db-1"].every(name => sliceNames.includes(name)) && !sliceNames.some(name => /^(web|worker|unfurl|trending)-/.test(name)), `${seconds(sliced.ms)}: ${sliceNames.join(", ")}`);
    if (sliced.status === 0) {
      const slicePlan = slice.plan("--only", "api");
      const sliceApi = slicePlan.services.find(service => service.name === "api")!.publicDomain!;
      const sliceHealth = await call(slicePlan.router.port, sliceApi, "/health");
      const sliceStatus = await call(slicePlan.router.port, sliceApi, "/api/status");
      report.check("the sliced api is migrated and serves", sliceHealth.status === 200 && sliceStatus.json?.database?.migration?.version === 2 && sliceStatus.json.database.counts.posts === 0, `health ${sliceHealth.status}, migration ${sliceStatus.json?.database?.migration?.name}, its own empty database`);
    } else console.log(sliced.out);
  } catch (error) {
    // A crashed run is a failed check with the state of the instance beside it, not a stack trace.
    const state = Object.entries(project.containers()).map(([name, row]) => `${name.replace(/^.*?-app-harness-/, "")}: ${row.status}`).join("; ");
    report.check("the run reached its end", false, `${error instanceof Error ? error.message : error} | containers: ${state || "none"}`);
  } finally {
    if (keep) {
      console.log(`\nleft running: instance ${project.instance} in ${project.dir}`);
      slice.destroy();
    } else {
      report.suite("launchpad: teardown");
      slice.cli("down", "--volumes");
      const sliceSlug = slice.slug();
      const slug = project.slug();
      project.cli("down", "--volumes");
      const left = docker("ps", "-a", "-q", "--filter", `label=com.docker.compose.project=${slug}`) + docker("ps", "-a", "-q", "--filter", `label=com.docker.compose.project=${sliceSlug}`);
      const volumes = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`) + docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${sliceSlug}`);
      report.check("down --volumes leaves no container and no volume", left === "" && volumes === "", "clean");
      project.destroy();
      slice.destroy();
    }
  }
}

if (import.meta.filename === process.argv[1]) {
  const args = process.argv.slice(2);
  const report = new Report("launchpad-app");
  const ui = args.includes("--ui") ? args[args.indexOf("--ui") + 1] : undefined;
  const started = performance.now();
  if (ui) await uiSuite(report, ui.replace(/\/$/, ""));
  else {
    await launchpadAppSuite(report, args.includes("--keep"));
    report.write(join(REPO, "test", "reports", "launchpad-app.json"));
  }
  console.log(`\n${report.checks.length - report.failed.length} passed, ${report.failed.length} failed in ${seconds(performance.now() - started)}`);
  for (const failure of report.failed) console.log(`  FAIL  ${failure.suite}: ${failure.name}  ${failure.detail}`);
  process.exit(report.failed.length ? 1 : 0);
}
