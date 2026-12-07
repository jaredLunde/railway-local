import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Container } from "../src/docker.ts";
import { evaluate } from "../src/evaluate.ts";
import { planLocal } from "../src/plan.ts";
import { FULL_FEED_FILE, publish } from "../src/state-feed.ts";
import type { FeedDocument } from "../src/state-feed.ts";
import { scratchDir } from "./temp.ts";

// The state feed's contract with the dashboard panel (docs/ARCHITECTURE.md section 10, F3).
//
// The panel's types for the feed are written by hand in another repository, and the panel's own tests run on a
// fixture it keeps there: "a state document as rlocal writes it for the demo project with only `api` chosen". This
// test builds that document with rlocal's own writer (src/state-feed.ts), for the same project and slice, and holds
// the fixture to it: every field the fixture has, at every depth, rlocal writes, with a value of the same kind; and
// both name the same version, kind, services, buckets and slice. A field renamed, removed or changed in kind on this
// side fails here, before the panel shows a blank.
//
// It reads the monorepo only when that is beside this repository (the same place test/architecture.test.ts looks),
// and is skipped, saying so, when it is not.

const MONOREPO = process.env.LADDER_MONOREPO ?? process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo");
const PANEL = join(MONOREPO, "packages", "frontend", "src", "components", "sandbox-panel");

/** The panel's fixture, wherever under the panel's directory it is kept: among the components as it was, or beside the tests. */
const FIXTURE_NAMES = ["feedFixture.ts", "feedDocument.ts"];
function findFixture(directory: string, depth = 0): string | undefined {
  if (!existsSync(directory) || depth > 3) return undefined;
  const entries = readdirSync(directory, { withFileTypes: true });
  const here = entries.find(entry => entry.isFile() && FIXTURE_NAMES.includes(entry.name));
  if (here) return join(directory, here.name);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "node_modules") continue;
    const below = findFixture(join(directory, entry.name), depth + 1);
    if (below) return below;
  }
  return undefined;
}

const kindOf = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

/**
 * Where the fixture has something rlocal's document does not: a field that is absent, or a value of another kind.
 * Lists whose members have a `name` are matched by it; other lists member by member, as far as both go.
 */
export function departures(fixture: unknown, written: unknown, at = "$"): string[] {
  if (kindOf(fixture) !== kindOf(written)) return [`${at}: the fixture has ${kindOf(fixture)}, rlocal writes ${kindOf(written)}`];
  if (Array.isArray(fixture)) {
    const ours = written as unknown[];
    const byName = fixture.every(item => kindOf(item) === "object" && typeof (item as { name?: unknown }).name === "string");
    return fixture.flatMap((item, index) => {
      if (!byName) return index < ours.length ? departures(item, ours[index], `${at}[${index}]`) : [];
      const name = (item as { name: string }).name;
      const match = ours.find(other => kindOf(other) === "object" && (other as { name?: unknown }).name === name);
      return match === undefined ? [`${at}[${name}]: rlocal writes no member of that name`] : departures(item, match, `${at}[${name}]`);
    });
  }
  if (kindOf(fixture) === "object") {
    const ours = written as Record<string, unknown>;
    return Object.entries(fixture as Record<string, unknown>).flatMap(([key, value]) => (key in ours ? departures(value, ours[key], `${at}.${key}`) : [`${at}.${key}: rlocal writes no such field`]));
  }
  return [];
}

test("departures: an absent field, a value of another kind and a missing named member are each found; a document held to itself has none", () => {
  const doc = { version: 1, services: [{ name: "api", replicas: { wanted: 2 }, refs: [{ variable: "A" }] }], warnings: [] };
  assert.deepEqual(departures(doc, doc), []);
  assert.deepEqual(departures({ a: 1 }, {}), ["$.a: rlocal writes no such field"]);
  assert.deepEqual(departures({ a: "1" }, { a: 1 }), ["$.a: the fixture has string, rlocal writes number"]);
  assert.deepEqual(departures({ services: [{ name: "web" }] }, doc), ["$.services[web]: rlocal writes no member of that name"]);
  assert.deepEqual(departures({ services: [{ name: "api", replicas: { healthy: 1 } }] }, doc), ["$.services[api].replicas.healthy: rlocal writes no such field"]);
});

const fixtureFile = findFixture(PANEL);

// Skipped only when the panel is not there at all. A panel with no fixture this test can find is a failure: the
// contract would otherwise stop being held the day the file is renamed.
test("the panel's feed fixture is a document rlocal writes: every field it has, rlocal writes, with a value of the same kind (the demo project, only api chosen)", { skip: existsSync(PANEL) ? false : `the monorepo's panel is not at ${PANEL}: nothing to hold the feed to` }, async () => {
  assert.ok(fixtureFile, `the panel is at ${PANEL} and no fixture named ${FIXTURE_NAMES.join(" or ")} is under it: name the file here`);
  const { demoFeedDocument } = (await import(fixtureFile!)) as { demoFeedDocument: () => Record<string, unknown> };
  const fixture = demoFeedDocument();

  const evaluated = evaluate(join(import.meta.dirname, "..", "demo", ".railway", "railway.ts"), { environment: "local" });
  const plan = planLocal(evaluated.project, {
    root: evaluated.root,
    environment: "local",
    routerPort: 80,
    hostPort: (_key, internal) => internal,
    secret: key => `secret-for-${key}`,
    overrides: { PAYMENTS_API_KEY: "sk_test_payments_123456" },
    resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }),
    maxReplicas: 2,
    slice: { only: ["api"], mounts: { db: "/data/postgres" } },
    instance: "sidecar",
    publicDomains: { api: "api-abc.up.railway-develop.app", canvas: "canvas-abc.up.railway-develop.app" },
  });
  const container = (service: string, overrides: Partial<Container> = {}): Container => ({ id: `${service}-id`, service, name: `launchpad-${service}-1`, state: "running", health: "", exitCode: 0, root: evaluated.root, ...overrides });
  const containers = [
    ...plan.services.filter(service => !service.cron).flatMap(service => Array.from({ length: service.replicas }, (_unused, index) => container(service.key, { id: `${service.key}-${index}`, health: service.healthcheck ? "healthy" : "" }))),
    container("railway-storage", { health: "healthy" }),
    container("railway-router"),
  ];
  // Written as `rlocal up` writes it: through `publish`, to the file the router serves to a member.
  const dir = scratchDir("rlocal-feed-contract-");
  publish({ plan, evaluated, state: { dir, state: { secrets: {}, slice: { only: ["api"] } } }, compose: { ps: () => containers } } as unknown as Parameters<typeof publish>[0], { phase: "up" });
  const written = JSON.parse(readFileSync(join(dir, FULL_FEED_FILE), "utf8")) as FeedDocument;

  assert.deepEqual([fixture.version, fixture.kind], [written.version, written.kind], "the version and kind are the contract's name");
  assert.deepEqual(departures(fixture, written), [], "the fixture has what rlocal does not write");
  // The same stack, not only the same shape.
  const names = (list: unknown): string[] => (list as Array<{ name: string }>).map(item => item.name).sort();
  assert.deepEqual(names(fixture.services), names(written.services));
  assert.deepEqual(names(fixture.buckets), names(written.buckets));
  assert.deepEqual(fixture.slice, written.slice);
  assert.deepEqual([fixture.project, fixture.instance, fixture.slug, fixture.phase, fixture.overall], [written.project, written.instance, written.slug, written.phase, written.overall]);
});
