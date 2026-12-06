// A stand-in for the workspace daemon (docs/design/workspace.md, sections 4 and 7): the contract mcp/workspace.ts
// speaks, kept in memory. For unit tests only: files, hashes, a generation that only rises, `applied` that follows
// a build, an edit that is all or none and refuses a stale hash, a run behind the flush barrier.
import { hashOf } from "../../mcp/workspace.ts";
import { refusalMessage } from "../../src/workspace.ts";
import type { Channel, EditReply, Entry, FileRead, Match, Operation, RunReply, Where } from "../../mcp/workspace.ts";

export class StandInDaemon implements Channel {
  files = new Map<string, string>();
  generation = 1;
  applied = 1;
  /** Requests received, in order: a test counts round trips with it. */
  requests: Array<{ route: string; body: any }> = [];
  /** Which service a path belongs to. */
  serviceOf: (path: string) => string | undefined = path => /^apps\/([^/]+)\//.exec(path)?.[1];
  /** `/state.services`: the generation each routed service's replicas run, when a test says. */
  services?: (where: Where) => Record<string, number>;
  /** How long a build takes, and whether the build of a generation fails. */
  buildMs = 20;
  failBuild: (generation: number) => string[] | undefined = () => undefined;
  failed = new Map<number, { service: string; lines: string[] }>();
  once = new Map<string, { command: string; exitCode?: number; at: string; session: boolean }>();
  /** What a command prints: by default the generation it sees, so a stale answer is visible. */
  exec: (command: string, place: string) => { exitCode: number; output: string; writes?: Record<string, string> } = command => ({ exitCode: 0, output: `ran ${command} on generation ${this.applied}` });
  private building: Promise<void> = Promise.resolve();
  where: Omit<Where, "generation" | "applied"> = { sandbox: { id: "4aa004c5-b4df-44a2-8b7a-9afeac89ec7d", name: "pinned-posts" }, branch: "rlocal/pinned-posts" };

  constructor(files: Record<string, string> = {}) {
    for (const [path, content] of Object.entries(files)) this.files.set(path, content);
  }

  private at(): Where {
    return { ...this.where, generation: this.generation, applied: this.applied };
  }

  /** A change made by anything else: a native write through the other door, a terminal. */
  nativeWrite(path: string, content: string): void {
    this.files.set(path, content);
    this.bump([path]);
  }

  private bump(paths: string[]): string[] {
    this.generation += 1;
    const generation = this.generation;
    const services = [...new Set(paths.map(path => this.serviceOf(path)).filter((name): name is string => Boolean(name)))];
    this.building = this.building.then(async () => {
      await new Promise(resolve => setTimeout(resolve, services.length ? this.buildMs : 0));
      const lines = this.failBuild(generation);
      if (lines) this.failed.set(generation, { service: services[0] ?? "api", lines });
      else if (generation > this.applied) this.applied = generation;
    });
    return services;
  }

  /** The flush barrier: nothing that reads running code starts until the current generation is applied, or its build failed. */
  private async barrier(): Promise<{ service: string; lines: string[]; generation: number } | undefined> {
    for (;;) {
      const wanted = this.generation;
      await this.building;
      if (wanted !== this.generation) continue;
      const failure = this.failed.get(wanted);
      return failure ? { ...failure, generation: wanted } : undefined;
    }
  }

  /** False: reply as a daemon from before `message` did (the tools then use their own words). */
  words = true;

  private edit(operations: Operation[]): EditReply {
    const next = new Map(this.files);
    const touched: string[] = [];
    // The sentence is the real daemon's own (src/workspace.ts `refusalMessage`), so the stand-in and the daemon cannot drift apart.
    const refuse = (index: number, path: string, reason: NonNullable<EditReply["refused"]>["reason"], more: Partial<NonNullable<EditReply["refused"]>> & { hashRequired?: boolean } = {}): EditReply => ({ where: this.at(), ok: false, refused: { index, path, reason, ...(this.words ? { message: refusalMessage({ index, path, reason, ...(more.hashRequired ? { hashRequired: true } : {}), ...(more.matches ? { matches: more.matches } : {}) }, operations.length) } : {}), ...more } });
    for (const [index, operation] of operations.entries()) {
      if (operation.path.startsWith("/") || operation.path.split("/").includes("..")) return refuse(index, operation.path, "outside");
      const current = next.get(operation.path);
      // The hash the caller last saw must be the hash now: a change by anyone since is refused, never merged. As the real
      // daemon: no hash on a file that exists is refused the same way; a file changed earlier in this request is not checked again.
      if (!touched.includes(operation.path)) {
        if (operation.hash !== undefined && (current === undefined || hashOf(current) !== operation.hash)) return refuse(index, operation.path, "stale", current === undefined ? {} : { currentHash: hashOf(current) });
        if (operation.hash === undefined && current !== undefined) return refuse(index, operation.path, "stale", { currentHash: hashOf(current), hashRequired: true });
      }
      if (operation.op === "write") {
        next.set(operation.path, operation.content);
      } else if (operation.op === "replace") {
        if (current === undefined) return refuse(index, operation.path, "missing");
        const count = current.split(operation.old).length - 1;
        if (count === 0) return refuse(index, operation.path, "no-match");
        if (count > 1 && !operation.all) return refuse(index, operation.path, "many-matches", { matches: count });
        next.set(operation.path, operation.all ? current.split(operation.old).join(operation.new) : current.replace(operation.old, () => operation.new));
      } else if (operation.op === "delete") {
        if (current === undefined) return refuse(index, operation.path, "missing");
        next.delete(operation.path);
      } else {
        if (current === undefined) return refuse(index, operation.path, "missing");
        if (next.has(operation.to)) return refuse(index, operation.to, "exists");
        next.delete(operation.path);
        next.set(operation.to, current);
        touched.push(operation.to);
      }
      touched.push(operation.path);
    }
    this.files = next;
    const rebuilds = this.bump(touched);
    return { where: this.at(), ok: true, generation: this.generation, hashes: Object.fromEntries([...new Set(touched)].map(path => [path, next.has(path) ? hashOf(next.get(path)!) : null])), rebuilds };
  }

  async request(route: string, body: any): Promise<unknown> {
    this.requests.push({ route, body });
    if (route === "/read") {
      const files: FileRead[] = body.files.map((asked: { path: string; from?: number; to?: number }): FileRead => {
        if (asked.path.startsWith("/") || asked.path.includes("..")) return { path: asked.path, error: "outside" };
        const content = this.files.get(asked.path);
        if (content === undefined) return { path: asked.path, error: [...this.files.keys()].some(path => path.startsWith(`${asked.path}/`)) ? "directory" : "missing" };
        if (content.includes("\0")) return { path: asked.path, error: "binary" };
        if (content.length > 256 * 1024) return { path: asked.path, error: "too-large", size: content.length };
        const lines = content.split("\n");
        const from = Math.max(1, asked.from ?? 1);
        const to = Math.min(lines.length, asked.to ?? lines.length);
        return { path: asked.path, content: lines.slice(from - 1, to).join("\n"), hash: hashOf(content), lines: { from, to, total: lines.length } };
      });
      return { where: this.at(), files };
    }
    if (route === "/edit") return this.edit(body.operations);
    if (route === "/search") {
      const pattern = new RegExp(body.pattern);
      const matches: Match[] = [];
      for (const [path, content] of [...this.files].sort()) {
        const lines = content.split("\n");
        lines.forEach((text, index) => {
          if (pattern.test(text)) matches.push({ path, line: index + 1, text, before: lines.slice(Math.max(0, index - body.context), index), after: lines.slice(index + 1, index + 1 + body.context) });
        });
      }
      return { where: this.at(), matches: matches.slice(0, body.max), ...(matches.length > body.max ? { truncated: true } : {}) };
    }
    if (route === "/list") {
      const prefix = body.path && body.path !== "." ? `${body.path.replace(/\/$/, "")}/` : "";
      const entries = new Map<string, Entry>();
      for (const [path, content] of this.files) {
        if (!path.startsWith(prefix)) continue;
        const [head, ...rest] = path.slice(prefix.length).split("/");
        entries.set(head!, rest.length ? { path: `${prefix}${head}`, type: "directory" } : { path, type: "file", size: content.length });
      }
      return { where: this.at(), entries: [...entries.values()].sort((a, b) => a.path.localeCompare(b.path)) };
    }
    if (route === "/state") return { where: this.at(), ...(this.services ? { services: this.services(this.at()) } : {}) };
    if (route === "/wait") {
      const failure = await this.barrier();
      return { where: this.at(), ...(failure ? { buildFailed: { generation: failure.generation, service: failure.service, lines: failure.lines } } : {}) };
    }
    if (route === "/run") {
      const reply: RunReply = { where: this.at(), output: "" };
      if (body.edit) {
        reply.edit = this.edit(body.edit.operations);
        if (!reply.edit.ok) return { ...reply, where: this.at() };
      }
      if (body.once || body.rerun) {
        const name = body.rerun ?? body.once;
        const claim = this.once.get(name);
        if (claim && !body.rerun) {
          if (claim.command !== body.command) throw new Error(`"${name}" was claimed by another command`);
          if (claim.exitCode !== undefined) return { ...reply, where: this.at(), exitCode: claim.exitCode, output: "recorded", recorded: { name, at: claim.at }, ranOn: this.applied };
          if (!claim.session) return { ...reply, where: this.at(), unknown: { name, startedAt: claim.at } };
        }
      }
      const failure = await this.barrier();
      if (failure) return { ...reply, where: this.at(), buildFailed: { generation: failure.generation, service: failure.service, lines: failure.lines } };
      const ranOn = this.applied;
      const place = body.in.workspace ? "workspace" : body.in.service;
      const ran = this.exec(body.command, place);
      if (body.once || body.rerun) this.once.set(body.rerun ?? body.once, { command: body.command, exitCode: ran.exitCode, at: "2026-12-05T12:00:00.000Z", session: false });
      let changedTo: number | undefined;
      if (ran.writes) {
        for (const [path, content] of Object.entries(ran.writes)) this.files.set(path, content);
        this.bump(Object.keys(ran.writes));
        changedTo = this.generation;
      }
      return { ...reply, where: this.at(), exitCode: ran.exitCode, output: ran.output, ranOn, ...(changedTo ? { changedTo } : {}), ...(body.check ? { check: { passed: 17, failed: 0 } } : {}) };
    }
    throw new Error(`the stand-in daemon has no route ${route}`);
  }
}
