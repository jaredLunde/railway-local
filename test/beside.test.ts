import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMode } from "../src/beside.ts";

// Offline: no Docker, no network. Verification beside the dev servers (decision checks-run-beside-the-dev-servers):
// what a fork starts as, what the production set is rendered as, and how it is started, stopped and described.

test("beside: a fork starts on its dev servers; only a said mode, no workspace path, or a start after a seal that was all production is production", () => {
  const dev = { api: { labels: { "dev.railway.local.service": "api", "dev.railway.local.mode": "dev" } } };
  const production = { api: { labels: { "dev.railway.local.service": "api" } } };
  // A copy of another machine (RLOCAL_COPY_OF is not read at all): dev, whatever its source's file ran.
  assert.equal(applyMode({}, true, production), "dev");
  assert.equal(applyMode({}, true, dev), "dev");
  assert.equal(applyMode({}, true, undefined), "dev");
  assert.equal(applyMode({ RLOCAL_MODE: "production" }, true, dev), "production");
  assert.equal(applyMode({ RLOCAL_MODE: "dev" }, false, production), "dev");
  assert.equal(applyMode({}, false, dev), "production");
  assert.equal(applyMode({ RLOCAL_SAME_DATA: "sealed and unsealed" }, true, production), "production");
  assert.equal(applyMode({ RLOCAL_SAME_DATA: "sealed and unsealed" }, true, dev), "dev");
  assert.equal(applyMode({ RLOCAL_SAME_DATA: "sealed and unsealed" }, true, undefined), "dev");
});
