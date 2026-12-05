import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { HttpError, cleanHandle, cleanText, extractMentions, extractTags, hostOf, isMediaKey, pageCursor, pageLimit, signToken, sniffImage, splitSteps, verifyToken } from "../launchpad/apps/api/src/lib.ts";
// @ts-ignore plain JavaScript module
import { ago, esc, firstLink, richText } from "../launchpad/apps/web/views.js";
import { picture } from "./harness/launchpad-app.ts";

// The pure parts of Launchpad (the real app in launchpad/): no containers.

test("session tokens verify only with the same secret, unmodified and unexpired", () => {
  const now = Date.UTC(2026, 0, 1);
  const token = signToken("secret-a", 42, 60, now);
  assert.equal(verifyToken("secret-a", token, now), 42);
  assert.equal(verifyToken("secret-a", token, now + 59_000), 42);
  assert.equal(verifyToken("secret-a", token, now + 61_000), null, "expired");
  assert.equal(verifyToken("secret-b", token, now), null, "another secret");
  assert.equal(verifyToken("secret-a", token.replace(/^42/, "43"), now), null, "another user id");
  const [id, expiry, mac] = token.split(".");
  assert.equal(verifyToken("secret-a", `${id}.${Number(expiry) + 1000}.${mac}`, now), null, "a later expiry");
  for (const junk of [undefined, null, "", "a.b.c", "42", `${id}.${expiry}`, `${id}.${expiry}.`]) assert.equal(verifyToken("secret-a", junk, now), null);
});

test("tags are found once each, lower-cased, and not inside words or URLs' entities", () => {
  assert.deepEqual(extractTags("Planted #Tomatoes and more #tomatoes #bread_2!"), ["tomatoes", "bread_2"]);
  assert.deepEqual(extractTags("#first word, (#second) not#third nor &#39; nor ##fourth"), ["first", "second"]);
  assert.deepEqual(extractTags("issue #42 is not a tag, #café is"), ["café"]);
  assert.deepEqual(extractTags("no tags here"), []);
});

test("mentions are handles, not email addresses", () => {
  assert.deepEqual(extractMentions("thanks @quiet_fern and @Sam, cc @quiet_fern"), ["quiet_fern", "Sam"]);
  assert.deepEqual(extractMentions("write to someone@example.com or .@x"), []);
  assert.deepEqual(extractMentions("@a is too short, @this_handle_is_far_too_long_to_be_one is too long"), []);
});

test("text is trimmed, counted in characters, and refused with a reason", () => {
  assert.equal(cleanText("  hi\r\nthere\n\n\n\nyou  ", 500, "post"), "hi\nthere\n\nyou");
  assert.equal(cleanText("é".repeat(500), 500, "post").length, 500);
  assert.equal([...cleanText("🚲".repeat(500), 500, "post")].length, 500, "an emoji is one character");
  assert.throws(() => cleanText("x".repeat(501), 500, "post"), (error: HttpError) => error.status === 422 && error.code === "post_too_long" && error.message.includes("501"));
  assert.throws(() => cleanText(" \n ", 500, "post"), (error: HttpError) => error.status === 422 && error.code === "empty_post");
  assert.equal(cleanText("", 160, "bio", false), "");
});

test("handles: letters, digits, underscores; case is kept", () => {
  assert.equal(cleanHandle("@Sam_2"), "Sam_2");
  for (const bad of ["", "a", "has space", "dash-ed", "x".repeat(21), "émile"]) assert.throws(() => cleanHandle(bad), (error: HttpError) => error.status === 422);
});

test("paging input: a sane limit, a numeric cursor or a 400", () => {
  assert.equal(pageLimit(null), 20);
  assert.equal(pageLimit("5"), 5);
  assert.equal(pageLimit("5000"), 50);
  assert.equal(pageLimit("-1"), 20);
  assert.equal(pageLimit("abc"), 20);
  assert.equal(pageCursor(null), null);
  assert.equal(pageCursor("123"), 123);
  assert.throws(() => pageCursor("12; drop table"), (error: HttpError) => error.status === 400);
});

test("images are recognised by their bytes", () => {
  const png = sniffImage(picture(64, 40));
  assert.deepEqual(png, { type: "image/png", ext: "png", width: 64, height: 40 });
  const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([0x20, 0x00, 0x10, 0x00, 0, 0, 0])]);
  assert.deepEqual(sniffImage(gif), { type: "image/gif", ext: "gif", width: 32, height: 16 });
  // A minimal JPEG: SOI, an APP0 segment, then a baseline frame header 300 wide and 200 high.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0xc8, 0x01, 0x2c, 0x01, 0x01, 0x11, 0x00]);
  assert.deepEqual(sniffImage(jpeg), { type: "image/jpeg", ext: "jpg", width: 300, height: 200 });
  assert.equal(sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
  assert.equal(sniffImage(deflateSync(Buffer.from("not an image"))), null);
  assert.equal(sniffImage(new Uint8Array(0)), null);
});

test("media keys are only the shapes the api writes", () => {
  assert.ok(isMediaKey("posts/12/0123456789abcdef0123.png"));
  assert.ok(isMediaKey("avatars/1/0123456789abcdef0123.jpg"));
  for (const bad of ["../etc/passwd", "posts/12/../../x.png", "thumbs/posts/1/a.png", "posts/x/0123456789abcdef0123.png", "posts/1/0123456789abcdef0123.svg", "posts/1/short.png"]) assert.equal(isMediaKey(bad), false, bad);
});

test("connection URLs are reported as a host, never with credentials", () => {
  assert.equal(hostOf("postgresql://postgres:hunter2@db.railway.internal:5432/railway"), "db.railway.internal:5432");
  assert.equal(hostOf("redis://default:hunter2@cache.railway.internal:6379"), "cache.railway.internal:6379");
  assert.equal(hostOf(undefined), "not set");
  assert.equal(hostOf("not a url"), "unparseable");
});

test("a pending migration splits into steps at `-- step:` lines", () => {
  const steps = splitSteps(`-- Why this change exists.\n\n-- step: rename\nbegin;\nupdate users set handle = 'x';\ncommit;\n\n-- step: index, built concurrently\ncreate unique index concurrently i on users (lower(handle));\n`);
  assert.deepEqual(steps.map(step => step.name), ["rename", "index, built concurrently"]);
  assert.ok(steps[0]!.sql.startsWith("begin;") && steps[0]!.sql.endsWith("commit;"));
  assert.equal(steps[1]!.sql, "create unique index concurrently i on users (lower(handle));");
  assert.deepEqual(splitSteps("create table t (id int);\n"), [{ name: "all", sql: "create table t (id int);" }], "no step lines: one step");
  assert.deepEqual(splitSteps("-- only a comment\n-- step: empty\n-- nothing\n"), [], "comment-only steps are dropped");
  assert.deepEqual(splitSteps("select 1;\n-- step: second\nselect 2;").map(step => step.name), ["all", "second"], "statements before the first marker are a step");
});

test("post text is escaped before links, tags and mentions are added", () => {
  const html = richText(`<script>alert("x")</script> & #bread by @quiet_fern https://example.com/a?b=1&c=2.`);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; "));
  assert.ok(html.includes(`<a class="tag" href="/tag/bread">#bread</a>`));
  assert.ok(html.includes(`<a class="mention" href="/u/quiet_fern">@quiet_fern</a>`));
  assert.ok(html.includes(`<a class="link" href="https://example.com/a?b=1&amp;c=2" rel="noopener nofollow ugc">example.com/a?b=1&amp;c=2</a>.`), html);
  assert.equal(richText("line one\nline two"), "line one<br>line two");
  assert.ok(!richText("javascript:alert(1) and mail@example.com").includes("<a"));
  assert.equal(esc(`"'<>&`), "&quot;&#39;&lt;&gt;&amp;");
  assert.equal(firstLink("see https://example.com/page, then reply"), "https://example.com/page");
  assert.equal(firstLink("no link"), null);
});

test("times read as a log would: now, minutes, hours, days, then a date", () => {
  const now = Date.UTC(2026, 11, 4, 12, 0, 0);
  const before = (seconds: number) => new Date(now - seconds * 1000).toISOString();
  assert.equal(ago(before(10), now), "now");
  assert.equal(ago(before(90), now), "2m");
  assert.equal(ago(before(3 * 3600), now), "3h");
  assert.equal(ago(before(2 * 86400), now), "2d");
  assert.equal(ago(before(20 * 86400), now), "14 Nov");
  assert.equal(ago(before(400 * 86400), now), "30 Oct 2025");
});
