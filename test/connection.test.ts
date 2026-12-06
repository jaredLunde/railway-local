import assert from "node:assert/strict";
import { test } from "node:test";
import { Connection, disconnect, relayCommand, sessionCommand, sessionEnded, startSession } from "../src/connection.ts";
import type { Stream } from "../src/connection.ts";

// Offline. The held connection against a stand-in for the daemon's relay: lines in, replies out, and streams that end.

/** A relay that keeps every reply under its request id, as the daemon does, and counts how often each request really ran. */
function daemon() {
  const kept = new Map<string, string>();
  const ran = new Map<string, number>();
  const streams: Array<{ lines: string[]; end: () => void; deliver: (text: string) => void }> = [];
  let answer = true;
  let refuse = 0;
  const open = async (onText: (text: string) => void): Promise<Stream> => {
    if (refuse > 0) {
      refuse -= 1;
      throw new Error("no route to the sandbox");
    }
    let end!: () => void;
    const ended = new Promise<void>(resolve => (end = resolve));
    const stream = { lines: [] as string[], end, deliver: onText };
    streams.push(stream);
    return {
      write: line => {
        stream.lines.push(line);
        const request = JSON.parse(line) as { id: string; route: string; body: { text?: string } };
        if (!kept.has(request.id)) {
          ran.set(request.id, (ran.get(request.id) ?? 0) + 1);
          kept.set(request.id, `${JSON.stringify({ id: request.id, status: 200, reply: { route: request.route, echo: request.body.text ?? null } })}\n`);
        }
        if (answer) setImmediate(() => onText(kept.get(request.id)!));
      },
      ended,
      close: end,
    };
  };
  return { open, streams, ran, kept, mute: () => (answer = false), unmute: () => (answer = true), refuseNext: (times: number) => (refuse = times) };
}

test("W: one stream carries every request; replies are matched by id, whatever order and however chunked they arrive", async () => {
  const relay = daemon();
  relay.mute();
  const connection = new Connection(relay.open);
  const first = connection.request<{ echo: string }>("/read", { text: "one" }, { id: "a" });
  const second = connection.request<{ echo: string }>("/edit", { text: "two" }, { id: "b" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(relay.streams.length, 1, "a second stream was opened for a second request");
  assert.equal(relay.streams[0]!.lines.length, 2, "the second request waited for the first reply instead of being pipelined");
  // The second reply first, in two pieces, with noise between; then the first.
  const b = relay.kept.get("b")!;
  relay.streams[0]!.deliver(`not json\n${b.slice(0, 9)}`);
  relay.streams[0]!.deliver(b.slice(9));
  relay.streams[0]!.deliver(relay.kept.get("a")!);
  assert.equal((await second).reply.echo, "two");
  assert.equal((await first).reply.echo, "one");
  assert.equal((await first).status, 200);
  assert.equal(connection.streams, 1);
  connection.close();
});

test("W: when the stream drops, a new relay is opened and unanswered requests are sent again under the same ids; nothing runs twice", async () => {
  const relay = daemon();
  relay.mute();
  const connection = new Connection(relay.open);
  const edit = connection.request<{ echo: string }>("/edit", { text: "the edit" }, { id: "edit-1" });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(relay.ran.get("edit-1"), 1, "the request reached the daemon before the drop");
  // The client's socket drops before the reply comes back.
  relay.unmute();
  relay.streams[0]!.end();
  const reply = await edit;
  assert.equal(reply.reply.echo, "the edit");
  assert.equal(relay.streams.length, 2);
  assert.equal(JSON.parse(relay.streams[1]!.lines[0]!).id, "edit-1", "the request was resent under a new id");
  assert.equal(relay.ran.get("edit-1"), 1, "the edit ran twice");
  // The connection is as good as new: the next request rides the second stream.
  assert.equal((await connection.request<{ echo: string }>("/read", { text: "after" })).reply.echo, "after");
  assert.equal(connection.streams, 2);
  connection.close();
});

test("W: an idle connection whose stream ended opens a new one only when there is something to send", async () => {
  const relay = daemon();
  const connection = new Connection(relay.open);
  await connection.request("/read", {});
  relay.streams[0]!.end();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(relay.streams.length, 1);
  await connection.request("/read", {});
  assert.equal(relay.streams.length, 2);
  connection.close();
});

test("W: a sandbox that cannot be reached fails the requests in flight with what happened, and a later request tries again", async () => {
  const relay = daemon();
  relay.refuseNext(3);
  const connection = new Connection(relay.open, { maxReconnects: 2 });
  await assert.rejects(() => connection.request("/read", {}, { id: "r1" }), /no route to the sandbox \(\/read, r1\)/);
  assert.equal((await connection.request("/read", {}, { id: "r2" })).status, 200);
  // Two requests under one id at once are refused; a timed-out request says so; a closed connection refuses.
  relay.mute();
  const waiting = connection.request("/wait", {}, { id: "same", timeoutMs: 30 });
  await assert.rejects(() => connection.request("/wait", {}, { id: "same" }), /already in flight/);
  await assert.rejects(() => waiting, /No reply to \/wait \(same\) in 0 s/);
  const open = connection.request("/read", {}, { id: "r3" });
  connection.close();
  await assert.rejects(() => open, /closed before \/read \(r3\) was answered/);
  await assert.rejects(() => connection.request("/read", {}), /is closed/);
});

test("the stream's command is the relay, never the daemon: it starts from the project's directory and replaces its shell", () => {
  assert.equal(relayCommand("/work/launchpad"), "cd /work/launchpad && NODE_COMPILE_CACHE=/tmp/rlocal-relay-compile-cache exec node --experimental-strip-types --disable-warning=ExperimentalWarning /opt/rlocal/src/apply-client.ts --relay");
});

test("W: a request the daemon sends up the stream is answered on the same stream; asked again under its id after a drop, it gets the kept reply and the handler does not run twice", async () => {
  const relay = daemon();
  const connection = new Connection(relay.open);
  await connection.request("/read", { text: "open the stream" });
  const down = (): string[] => relay.streams.at(-1)!.lines.filter(line => line.includes('"up"'));
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));

  // Nobody serving: answered at once with 501, and that answer is not kept.
  relay.streams[0]!.deliver(`${JSON.stringify({ up: "u0", route: "/tool", body: {} })}\n`);
  await settle();
  assert.equal(JSON.parse(down()[0]!).status, 501);

  let ran = 0;
  connection.serve(async (route, body) => {
    ran += 1;
    if (route === "/boom") throw new Error("the fork is gone");
    return { route, got: body, n: ran };
  });
  relay.streams[0]!.deliver(`${JSON.stringify({ up: "u0", route: "/tool", body: { tool: "railway_read" } })}\n${JSON.stringify({ up: "u1", route: "/boom", body: {} })}\n`);
  await settle();
  const answers = down().map(line => JSON.parse(line) as { up: string; status: number; reply: { n?: number; error?: string; got?: unknown } });
  assert.deepEqual(answers.find(answer => answer.up === "u0" && answer.status === 200)?.reply, { route: "/tool", got: { tool: "railway_read" }, n: 1 }, "served now that a handler is set");
  assert.deepEqual([answers.find(answer => answer.up === "u1")?.status, answers.find(answer => answer.up === "u1")?.reply.error], [500, "the fork is gone"]);

  // The stream drops; on the next one the daemon asks again under the same id.
  relay.streams[0]!.end();
  await connection.request("/read", { text: "a new stream" });
  relay.streams[1]!.deliver(`${JSON.stringify({ up: "u0", route: "/tool", body: { tool: "railway_read" } })}\n`);
  await settle();
  assert.deepEqual(JSON.parse(down()[0]!).reply, { route: "/tool", got: { tool: "railway_read" }, n: 1 }, "the kept reply, on the new stream");
  assert.equal(ran, 2, "the handler ran once for u0 and once for u1");
  // Requests going down still work beside them.
  assert.equal((await connection.request<{ echo: string }>("/read", { text: "beside" })).reply.echo, "beside");
  connection.close();
});

test("W: a connection that serves keeps its stream open: opened when the handler is set and reopened after a drop with nothing to send, until the handler is removed", async () => {
  const relay = daemon();
  const connection = new Connection(relay.open, { serveRetryMs: 20, maxReconnects: 3 });
  const until = async (done: () => boolean, what: string) => {
    for (let waited = 0; !done() && waited < 3000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(done(), what);
  };
  assert.equal(relay.streams.length, 0, "no stream before there is anything to send or serve");
  connection.serve(async () => ({ ok: true }));
  await until(() => relay.streams.length === 1, "opened as soon as it serves");
  // The stream drops with nothing in flight: reopened by itself, and the daemon can ask on the new one.
  relay.streams[0]!.end();
  await until(() => relay.streams.length === 2, "reopened without a send");
  relay.streams[1]!.deliver(`${JSON.stringify({ up: "after-drop", route: "/tool", body: {} })}\n`);
  await until(() => relay.streams[1]!.lines.some(line => line.includes('"after-drop"')), "served on the reopened stream");
  // The sandbox cannot be reached for a while (more failed opens than the reconnect limit): it keeps trying, unhurried.
  relay.refuseNext(6);
  relay.streams[1]!.end();
  await until(() => relay.streams.length === 3, "reachable again once the sandbox is");
  // No handler any more: a drop is left alone until there is something to send.
  connection.serve(undefined);
  relay.streams[2]!.end();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(relay.streams.length, 3);
  connection.close();
});

test("W17 (h): a call that finds the counted session ended starts it again, on the answer to that call: no round trip of its own, one start however many replies say so", async () => {
  // A daemon whose replies say whether `rlocal alive` runs: on the line (`session: false`) or in the state a reply carries.
  let running = false;
  let how: "line" | "state" = "line";
  const open = async (onText: (text: string) => void): Promise<Stream> => {
    let end!: () => void;
    const ended = new Promise<void>(resolve => (end = resolve));
    return {
      write: line => {
        const request = JSON.parse(line) as { id: string; route: string };
        const reply = how === "state" ? { lock: "open", alive: { session: { running }, work: [] } } : { route: request.route };
        setImmediate(() => onText(`${JSON.stringify({ id: request.id, status: 200, reply, ...(how === "line" && !running ? { session: false } : {}) })}\n`));
      },
      ended,
      close: end,
    };
  };
  const starts: number[] = [];
  let finish!: () => void;
  const connection = new Connection(open, {
    startSession: () => new Promise<void>(resolve => (starts.push(Date.now()), (finish = () => (running = true, resolve())))),
    sessionRestartMs: 40,
  });
  // The user's request is answered at once, by one round trip; the start is asked for beside it and not waited for.
  const first = await connection.request<{ route: string }>("/read", {});
  assert.equal(first.reply.route, "/read");
  assert.equal(connection.streams, 1);
  assert.equal(starts.length, 1, "the session was not started on the reply that said it had ended");
  // More replies say "ended" while that start is in flight: still one start.
  await Promise.all([connection.request("/read", {}), connection.request("/edit", {}), connection.request("/run", {})]);
  assert.equal(starts.length, 1);
  finish();
  await new Promise(resolve => setTimeout(resolve, 5));
  // Running again: replies carry nothing, nothing is started.
  await connection.request("/read", {});
  await new Promise(resolve => setTimeout(resolve, 60));
  await connection.request("/read", {});
  assert.equal(starts.length, 1);
  // It ends again later (a linger with no work); this time the reply that says so is one that carries the state.
  running = false;
  how = "state";
  await connection.request("/state", {});
  assert.equal(starts.length, 2);
  assert.equal(connection.sessionStarts, 2);
  finish();
  connection.close();
  // The two places a reply can say it, and what does not count.
  assert.equal(sessionEnded({ session: false }), true);
  assert.equal(sessionEnded({ reply: { alive: { session: { running: false, ended: { at: "x", why: "y" } } } } }), true);
  assert.equal(sessionEnded({ reply: { alive: { session: { running: true } } } }), false);
  assert.equal(sessionEnded({ reply: { files: [] } }), false);
  assert.equal(sessionEnded({ reply: null }), false);
  // Outside a sandbox the daemon has no session to speak of (`alive` is absent): nothing is started.
  assert.equal(sessionEnded({ reply: { lock: "open" } }), false);
  // The command it runs is the one create runs.
  assert.match(sessionCommand("/work/app"), /^cd \/work\/app && RLOCAL_WORKSPACE=1 NO_COLOR=1 exec \/opt\/rlocal\/bin\/rlocal up --serve --durable$/);
});

test("a session start that fails is tried again by a later reply, and never fails the user's request", async () => {
  const open = async (onText: (text: string) => void): Promise<Stream> => {
    let end!: () => void;
    const ended = new Promise<void>(resolve => (end = resolve));
    return { write: line => void setImmediate(() => onText(`${JSON.stringify({ id: (JSON.parse(line) as { id: string }).id, status: 200, reply: {}, session: false })}\n`)), ended, close: end };
  };
  let asked = 0;
  const connection = new Connection(open, { startSession: async () => ((asked += 1), Promise.reject(new Error("no route to the sandbox"))), sessionRestartMs: 20 });
  assert.equal((await connection.request("/read", {})).status, 200);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal((await connection.request("/read", {})).status, 200);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(asked, 2);
  connection.close();
});

test("one start of a sandbox's session at a time in a process: a bring-up's start and the connection's 'start it on the reply' do not make two daemons", async () => {
  const target = { sandboxId: "gate-1", environmentId: "e", projectDir: "/work/app" };
  const commands: string[] = [];
  let finish!: () => void;
  const start = (_: unknown, command: string) => new Promise<{ session: string; ms: number }>(resolve => (commands.push(command), (finish = () => resolve({ session: `sdk-${commands.length}`, ms: 1 }))));
  // The bring-up starts the session; while that is in flight, replies that say "no session" ask for another: none is started.
  const bringUp = startSession(target, { force: true, start });
  const fromReplies = [startSession(target, { start }), startSession(target, { start })];
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(commands.length, 1);
  assert.equal(commands[0], sessionCommand("/work/app"));
  finish();
  assert.deepEqual(await bringUp, { session: "sdk-1", ms: 1 });
  assert.deepEqual(await Promise.all(fromReplies), [undefined, undefined]);
  // Just after it: the daemon is still coming up and replies still say so. Nothing is started within the quiet time.
  assert.equal(await startSession(target, { start }), undefined);
  assert.equal(commands.length, 1);
  // After the quiet time a reply that says "ended" starts one (the returning user).
  const later = startSession(target, { start, quietMs: 0 });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(commands.length, 2);
  // A caller that has seen the daemon unreachable for itself (force) joins a start in flight instead of adding one,
  finish();
  await later;
  // and starts one even within the quiet time when none is in flight.
  const forced = startSession(target, { force: true, start });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(commands.length, 3);
  finish();
  await forced;
  // Another sandbox is not held back by this one's.
  const other = startSession({ ...target, sandboxId: "gate-2" }, { start });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(commands.length, 4);
  finish();
  await other;
  disconnect(target);
  disconnect({ ...target, sandboxId: "gate-2" });
});

test("long-think-2: the daemon says, up a held connection, that it has work and no counted session; an attached client that makes no call starts the session, once", async () => {
  const relay = daemon();
  const starts: number[] = [];
  let finish!: () => void;
  const connection = new Connection(relay.open, { startSession: () => new Promise<void>(resolve => (starts.push(Date.now()), (finish = resolve))), sessionRestartMs: 50 });
  // Attached and silent: it serves (a door holding a forward), so its stream is open, and it sends nothing.
  connection.serve(async () => ({}));
  const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
  await settle();
  const up = (): Array<{ up: string; status: number; reply: { starting?: boolean } }> => relay.streams.at(-1)!.lines.filter(line => line.includes('"up"')).map(line => JSON.parse(line));
  relay.streams[0]!.deliver(`${JSON.stringify({ up: "s1", route: "/session", body: { work: "a turn" } })}\n`);
  await settle();
  assert.equal(starts.length, 1, "started with no call of this side's");
  assert.deepEqual(up().find(line => line.up === "s1"), { up: "s1", status: 200, reply: { starting: true } });
  // Asked again while that start is in flight, and just after it: no second start.
  relay.streams[0]!.deliver(`${JSON.stringify({ up: "s2", route: "/session", body: {} })}\n`);
  await settle();
  finish();
  await settle(5);
  relay.streams[0]!.deliver(`${JSON.stringify({ up: "s3", route: "/session", body: {} })}\n`);
  await settle(5);
  assert.equal(starts.length, 1);
  assert.equal(up().filter(line => line.status === 200).length, 3, "each ask is answered");
  // The session ended again later (the quiet time over): the next ask starts it again.
  await settle(80);
  relay.streams[0]!.deliver(`${JSON.stringify({ up: "s4", route: "/session", body: {} })}\n`);
  await settle();
  assert.equal(starts.length, 2);
  finish();
  // The same said as a bare line with no id (`session: false`) is taken the same way.
  await settle(80);
  relay.streams[0]!.deliver(`${JSON.stringify({ session: false })}\n`);
  await settle();
  assert.equal(starts.length, 3);
  finish();
  connection.close();
  // A client that cannot start one says so, and the daemon does not wait on it.
  const other = daemon();
  const plain = new Connection(other.open);
  plain.serve(async () => ({}));
  await settle();
  other.streams[0]!.deliver(`${JSON.stringify({ up: "s1", route: "/session", body: {} })}\n`);
  await settle();
  assert.equal(JSON.parse(other.streams[0]!.lines.find(line => line.includes('"up"'))!).status, 501);
  plain.close();
});

test("a platform that refuses connections for ten seconds is ridden out: the person is told after two, and an edit sent meanwhile is carried out once, under its one id", async () => {
  const relay = daemon();
  // Six refusals with the connection's own backoff (0.2, 0.4, 0.8, 1.6, 3.2, 4 s) are about ten seconds.
  relay.refuseNext(6);
  const told: string[] = [];
  const connection = new Connection(relay.open, { tell: words => told.push(words) });
  const began = Date.now();
  const edited = await connection.request<{ echo: string }>("/edit", { text: "one edit" }, { id: "edit-1", timeoutMs: 60_000 });
  const took = Date.now() - began;
  assert.equal(edited.status, 200);
  assert.equal(edited.reply.echo, "one edit");
  assert.ok(took >= 9000 && took < 20_000, `rode out ${took} ms`);
  assert.equal(relay.ran.get("edit-1"), 1, "carried out once");
  assert.equal(told.length, 1, "told once");
  assert.match(told[0]!, /cannot be reached \(no route to the sandbox\); trying again for about 15 s/);
  // Refused for longer than the window (here a short one): the request fails with what happened.
  const gone = daemon();
  gone.refuseNext(20);
  const other = new Connection(gone.open, { maxReconnects: 2 });
  await assert.rejects(() => other.request("/edit", { text: "x" }, { id: "edit-2", timeoutMs: 60_000 }), /no route to the sandbox \(\/edit, edit-2\)/);
  other.close();
  connection.close();
});

test("a file put in place through the Files API is what the exec's `cat > f.tmp && mv f.tmp f` put there: the same path, the same bytes, nothing left beside it; its mode is the SDK's 0644, which is the shell's under umask 022", async () => {
  const { writeWhole } = await import("../src/connection.ts");
  const { mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, rmSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "rlocal-record-"));
  try {
    const bytes = Buffer.from(JSON.stringify({ name: "mine", savedAt: "2026-12-06T17:00:00.000Z", from: "sbx", note: "caf\u00e9 \n \u0000 end" }));
    // The Files API as the SDK documents it (node_modules/railway: "Files are created `0644`"; rename moves within the sandbox), on a local directory.
    const calls: string[] = [];
    const files = {
      write: async (path: string, data: Uint8Array) => (calls.push(`write ${path}`), writeFileSync(path, data, { mode: 0o644 })),
      rename: async (from: string, to: string) => (calls.push(`rename ${from} ${to}`), renameSync(from, to)),
    };
    const [byFiles, byExec] = [join(root, "files", ".rlocal-template.json"), join(root, "exec", ".rlocal-template.json")];
    for (const dir of ["files", "exec"]) spawnSync("mkdir", ["-p", join(root, dir)]);
    // An older record is there already in both: it is replaced whole, not appended to.
    for (const path of [byFiles, byExec]) writeFileSync(path, "an older record, longer than nothing ".repeat(40));
    await writeWhole(files, byFiles, bytes);
    assert.deepEqual(calls, [`write ${byFiles}.part`, `rename ${byFiles}.part ${byFiles}`], "written beside its name, then renamed onto it: never a part of it under its name");
    // The exec's own shell, as the save runs it (src/sandbox.ts `recordByExec`), with the bytes on its stdin.
    const ran = spawnSync("sh", ["-c", `umask 022; cat > ${byExec}.tmp && mv ${byExec}.tmp ${byExec} || exit 1`], { input: bytes });
    assert.equal(ran.status, 0);
    assert.ok(readFileSync(byFiles).equals(bytes) && readFileSync(byExec).equals(readFileSync(byFiles)), "the same bytes, to the last one");
    assert.deepEqual([readdirSync(join(root, "files")), readdirSync(join(root, "exec"))], [[".rlocal-template.json"], [".rlocal-template.json"]], "the same name, and nothing left beside it by either way");
    assert.deepEqual([statSync(byFiles).mode & 0o777, statSync(byExec).mode & 0o777], [0o644, 0o644]);
    // A write that fails leaves the old record as it was, and the save then runs the exec.
    await assert.rejects(writeWhole({ write: async () => Promise.reject(new Error("the session dropped")), rename: files.rename }, byFiles, Buffer.from("x")), /the session dropped/);
    assert.ok(readFileSync(byFiles).equals(bytes));
    // What this rests on that is the SDK's: files are created 0644 when no mode is passed, and uploadFile passes none.
    const sdk = readFileSync(new URL("../node_modules/railway/dist/index.js", import.meta.url), "utf8");
    assert.match(sdk, /Files are created `0644`; pass `mode` to set permissions/);
    assert.match(sdk, /const start = \{ path: target, mode: mode \?\? 0, size: source\.size \};/);
    const source = readFileSync(new URL("../src/connection.ts", import.meta.url), "utf8");
    assert.ok(source.includes("await files.write(`${path}.part`, data);\n  await files.rename(`${path}.part`, path);"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stream is opened ahead of its first request (warm): the relay starts while the caller does something else, the request that follows uses that stream, and a stream that cannot be opened then is opened by the request as before", async () => {
  const far = daemon();
  const connection = new Connection(far.open);
  connection.warm();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(far.streams.length, 1, "opened with nothing to send");
  assert.equal(far.streams[0]!.lines.length, 0);
  connection.warm();
  assert.equal(far.streams.length, 1, "warm again: the stream is there");
  const reply = await connection.request<{ echo: string }>("/state", { text: "first" });
  assert.equal(reply.reply.echo, "first");
  assert.equal(far.streams.length, 1, "the request went down the stream that was warmed");
  connection.close();
  // The sandbox cannot be reached when warmed: nothing thrown, nothing failed; the first request opens it.
  const late = daemon();
  late.refuseNext(1);
  const second = new Connection(late.open);
  second.warm();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await second.request<{ echo: string }>("/state", { text: "after" })).reply.echo, "after");
  second.close();
  // Closed: warm opens nothing.
  second.warm();
  assert.equal(late.streams.length, 1);
});

test("the relay's marks beside a reply are read as numbers, with how long its code took to load and how long it then waited for the request's line; a line without them gives none", async () => {
  const { relayMarksOf } = await import("../src/connection.ts");
  assert.deepEqual(relayMarksOf({ startedAt: 1000, relayAt: 4200, lineAt: 4210, askedMs: 5200, wroteAt: 9412, n: 1 }), { startedAt: 1000, relayAt: 4200, lineAt: 4210, askedMs: 5200, wroteAt: 9412, n: 1, loadMs: 3200, lineWaitMs: 10 });
  // Warmed: the line arrives long after the code was loaded, and none of that is the request's wait.
  assert.equal(relayMarksOf({ startedAt: 1000, relayAt: 4200, lineAt: 16000, askedMs: 300, wroteAt: 16300, n: 1 })!.lineWaitMs, 11800);
  assert.equal(relayMarksOf(undefined), undefined);
  assert.equal(relayMarksOf({ startedAt: "x" }), undefined);
  const source = (await import("node:fs")).readFileSync(new URL("../src/connection.ts", import.meta.url), "utf8");
  assert.ok(source.includes('if (relayed) mark("stream:relay", { route: entry.route, ...relayed });'));
  // A copy's relay is started when its first exec has reached it, beside the wait for Docker.
  const sandbox = (await import("node:fs")).readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.ok(sandbox.includes("if (options.ready && workspacePath()) connectionTo(targetOf(box, slug)).warm();"));
});

// ---- a stream lent by a process that already holds one (decision borrowed-stream) ----

const lentTarget = { sandboxId: "base-1", environmentId: "env-1", projectDir: "/work/app" };
const lentPath = async () => (await import("node:path")).join((await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "rlocal-lent-")), "s");
const never = async (): Promise<Stream> => {
  throw new Error("the command opened a stream of its own");
};

test("lent stream: a command's requests ride the stream another process holds, under their own ids; it opens none of its own", async () => {
  const { lendConnection, streamTo, viaOf } = await import("../src/connection.ts");
  const relay = daemon();
  const holder = new Connection(relay.open);
  await holder.request("/state", {}, { id: "held" });
  const path = await lentPath();
  const lending = await lendConnection(holder, path);
  const via = viaOf({ RLOCAL_VIA: path, RLOCAL_VIA_SANDBOX: "base-1" });
  assert.deepEqual(via, { path, sandboxId: "base-1" });
  const command = new Connection(streamTo(lentTarget, never, via));
  const [seal, state] = await Promise.all([command.request<{ echo: string }>("/seal", { text: "the seal" }, { id: "seal-1" }), command.request<{ route: string }>("/state", {}, { id: "state-1" })]);
  assert.equal(seal.status, 200);
  assert.equal(seal.reply.echo, "the seal");
  assert.equal(state.reply.route, "/state");
  assert.equal(relay.streams.length, 1, "a second stream to the sandbox was opened");
  assert.deepEqual(relay.streams[0]!.lines.map(line => JSON.parse(line).id), ["held", "seal-1", "state-1"]);
  assert.equal(lending.carried(), 2);
  // A command that is done closes its stream: that is not a lender going away, and is not marked as one (run 33-B2).
  const timing = `${path}.marks`;
  process.env.RLOCAL_TIMING_FILE = timing;
  command.close();
  await new Promise(resolve => setTimeout(resolve, 30));
  delete process.env.RLOCAL_TIMING_FILE;
  assert.equal((await import("node:fs")).existsSync(timing) ? (await import("node:fs")).readFileSync(timing, "utf8").includes("stream:not-lent") : false, false);
  lending.close();
  holder.close();
  assert.equal((await import("node:fs")).existsSync(path), false, "the socket was left behind");
});

test("lent stream: named for another sandbox, or not named, the command's stream is its own", async () => {
  const { streamTo, viaOf } = await import("../src/connection.ts");
  const own = daemon();
  assert.equal(viaOf({}), undefined);
  assert.equal(viaOf({ RLOCAL_VIA: "/tmp/x" }), undefined);
  assert.equal(streamTo(lentTarget, own.open, undefined), own.open);
  assert.equal(streamTo(lentTarget, own.open, { path: "/nowhere/s", sandboxId: "fork-9" }), own.open);
});

test("lent stream: no lender at the socket is not a failure: the command opens its own stream and stays on it", async () => {
  const { streamTo } = await import("../src/connection.ts");
  const own = daemon();
  const open = streamTo(lentTarget, own.open, { path: await lentPath(), sandboxId: "base-1" });
  const command = new Connection(open);
  assert.equal((await command.request<{ echo: string }>("/seal", { text: "alone" }, { id: "s" })).reply.echo, "alone");
  assert.equal(own.streams.length, 1);
  own.streams[0]!.end();
  assert.equal((await command.request<{ echo: string }>("/state", { text: "again" }, { id: "t" })).reply.echo, "again");
  assert.equal(own.streams.length, 2);
  command.close();
});

test("lent stream: the lender goes away with a request unanswered: the command sends it again on its own stream under the same id, and it runs once", async () => {
  const { lendConnection, streamTo } = await import("../src/connection.ts");
  // One daemon behind both streams: it keeps each reply under its id.
  const relay = daemon();
  relay.mute();
  const holder = new Connection(relay.open);
  const path = await lentPath();
  const lending = await lendConnection(holder, path);
  const command = new Connection(streamTo(lentTarget, relay.open, { path, sandboxId: "base-1" }));
  const seal = command.request<{ echo: string }>("/seal", { text: "held" }, { id: "seal-9" });
  for (let waited = 0; waited < 200 && !relay.ran.get("seal-9"); waited += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(relay.ran.get("seal-9"), 1, "the request did not reach the daemon over the lent stream");
  // The lender stops (or dies): the borrower's socket ends with it, and the held stream too.
  lending.close();
  holder.close();
  relay.unmute();
  const reply = await seal;
  assert.equal(reply.reply.echo, "held");
  assert.equal(relay.ran.get("seal-9"), 1, "the seal was asked of the daemon twice");
  assert.equal(JSON.parse(relay.streams.at(-1)!.lines[0]!).id, "seal-9");
  command.close();
});

test("lent stream: a borrower that reconnects and asks again under the same id gets the one answer; one that dies leaves its request carried out", async () => {
  const { lendConnection, borrowedStream } = await import("../src/connection.ts");
  const relay = daemon();
  relay.mute();
  const holder = new Connection(relay.open);
  const path = await lentPath();
  const lending = await lendConnection(holder, path);
  const said: string[] = [];
  const first = await borrowedStream(path)(text => said.push(text));
  await first.write(`${JSON.stringify({ id: "seal-2", route: "/seal", body: { text: "once" } })}\n`);
  for (let waited = 0; waited < 200 && !relay.ran.get("seal-2"); waited += 1) await new Promise(resolve => setTimeout(resolve, 5));
  // The borrower dies before the answer.
  first.close();
  await first.ended;
  assert.equal(relay.ran.get("seal-2"), 1, "the request was not carried out");
  // Another comes and asks under the same id.
  const second = await borrowedStream(path)(text => said.push(text));
  await second.write(`${JSON.stringify({ id: "seal-2", route: "/seal", body: { text: "once" } })}\n`);
  relay.streams[0]!.deliver(relay.kept.get("seal-2")!);
  for (let waited = 0; waited < 200 && !said.length; waited += 1) await new Promise(resolve => setTimeout(resolve, 5));
  const answer = JSON.parse(said.join("")) as { id: string; status: number; reply: { echo: string }; lent: boolean };
  assert.deepEqual([answer.id, answer.status, answer.reply.echo, answer.lent], ["seal-2", 200, "once", true]);
  assert.equal(relay.streams[0]!.lines.length, 1, "the lender sent the request up twice");
  assert.equal(lending.carried(), 1);
  second.close();
  lending.close();
  holder.close();
});

test("lent stream: a request the lender's connection cannot get answered is not the command's failure: its socket is ended and it asks over its own stream", async () => {
  const { lendConnection, streamTo } = await import("../src/connection.ts");
  const path = await lentPath();
  let asked = 0;
  const lending = await lendConnection({ request: async () => ((asked += 1), Promise.reject(new Error("The connection is closed."))) } as never, path);
  const own = daemon();
  const command = new Connection(streamTo(lentTarget, own.open, { path, sandboxId: "base-1" }));
  const reply = await command.request<{ echo: string }>("/seal", { text: "mine" }, { id: "x" });
  assert.equal(reply.status, 200);
  assert.equal(reply.reply.echo, "mine");
  assert.equal(asked, 1);
  assert.equal(own.ran.get("x"), 1);
  // Once its own, always its own: the lender is not asked again.
  own.streams[0]!.end();
  await command.request("/state", {}, { id: "y" });
  assert.equal(asked, 1);
  assert.equal(own.streams.length, 2);
  command.close();
  lending.close();
});
