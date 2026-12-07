import assert from "node:assert/strict";
import { test } from "node:test";
import { preDeployRan } from "./pre-deploy.ts";

// The records below are the daemon's own, as the S1 board's replies carried them on 8419664 (round r2612071537).
const migration = { generation: 4, kind: "sync", ms: 1599, synced: { api: { how: "pre-deploy run", confirmed: true, said: "pre-deploy run: migrations/901_bench.sql", ms: 1581, preDeploy: "run: migrations/901_bench.sql changed" } } };
const apiSource = { generation: 5, kind: "sync", ms: 428, synced: { api: { how: "reload seen", confirmed: true, said: "the dev server's own reload was seen", ms: 415, printedAfterMs: 374, preDeploy: "skipped: no migration path and not the command's own file changed (src/index.ts)" } } };
const webSource = { generation: 3, kind: "sync", ms: 768, synced: { web: { how: "reload seen", confirmed: true, said: "the dev server's own reload was seen", ms: 713, printedAfterMs: 273 } } };

test("a write that ran a migration says a pre-deploy ran", () => {
  assert.equal(preDeployRan(migration, 4), true);
});

test("a source write whose service has a pre-deploy that was not due says none ran", () => {
  assert.equal(preDeployRan(apiSource, 5), false);
});

test("a write to a service with no pre-deploy command says none ran", () => {
  assert.equal(preDeployRan(webSource, 3), false);
});

test("a source file and a migration in one generation: it ran", () => {
  assert.equal(preDeployRan({ generation: 7, kind: "sync", synced: { web: webSource.synced.web, api: { how: "reload seen", confirmed: true, said: "", ms: 2000, preDeploy: "run: migrations/903.sql changed" } } }, 7), true);
});

test("another generation's record is not this write's: not said", () => {
  assert.equal(preDeployRan(apiSource, 6), undefined);
  assert.equal(preDeployRan(migration, 3), undefined);
  assert.equal(preDeployRan(apiSource, undefined), undefined);
});

test("no record, a build's record, a change that reached no service, or unknown words: not said", () => {
  assert.equal(preDeployRan(undefined, 2), undefined);
  assert.equal(preDeployRan({ generation: 2, kind: "build", ms: 30_000 }, 2), undefined);
  assert.equal(preDeployRan({ generation: 2, kind: "sync", synced: {} }, 2), undefined);
  assert.equal(preDeployRan({ generation: 2, kind: "sync", synced: { api: { how: "reload seen", preDeploy: "held: the same command from the same image last ran on this data" } } }, 2), undefined);
  assert.equal(preDeployRan({ generation: 2, kind: "sync", synced: { api: { preDeploy: "skipped: x" } } }, 2), undefined);
});

test("the step's name is never read: a record called a migration that skipped says none ran", () => {
  assert.equal(preDeployRan({ generation: 9, kind: "sync", synced: { api: { how: "reload seen", confirmed: true, said: "new SQL migration", ms: 5, preDeploy: "skipped: no migration path" } } }, 9), false);
});
