# Platform review: sandbox volume forks + sandbox panel

Independent, read-only review of the uncommitted working tree of `~/Code/monorepo` (branch `jared/road-to-glory`).
Read between 14:37 and 14:44 PST on 2026-12-04. Other agents were editing the tree during the review; every finding below was read from the files as they stood at 14:43. Files that appeared mid-review are listed under "Not reviewed".

Paths are relative to `/Users/jaredlunde/Code/monorepo`.

## Verdict

No BLOCKER found: I could not construct a path where a sandbox writes to a source volume, where one tenant reaches another tenant's volume, or where two VMs are handed one volume by Backboard. The data-safety and tenant-isolation core is sound.

What is not solid is everything around failure: forks leak permanently on several plausible paths and nothing ever reaps them, a volume-mounting sandbox is placed on the production volume's host with no capacity or capability check, and a Backboard that ships before the orchestrator boots sandboxes that silently have no data.

| Severity | Count |
|---|---|
| BLOCKER | 0 |
| MAJOR | 6 |
| MINOR | 11 |
| NIT | 5 |

## Top five things that must change before this merges

1. Add a reaper for `SandboxVolume` rows whose sandbox is tombstoned or gone, and make every teardown path end in something that retries (M1, M2).
2. Record the fork before making it (write-ahead row), so a crash between the stacker call and the insert cannot leave an unowned fork (M2).
3. Put capacity and KVM/blockstore capability checks on the `volume_colocation` placement of a factory VM, or cap volume-mounting sandboxes per source stacker (M3).
4. Gate the feature so a new Backboard never talks to an orchestrator that drops `volume_mounts`: a flag, or verify the created machine's spec carries the mounts (M4).
5. Remove the `?fixture=1` dev aid (it fires a mutation from a GET link) and put the panel route behind a flag (M6); mint the factory VM id before the create call so rollback always knows whether a machine exists (M5).

---

## MAJOR

### M1. Forks leak permanently when teardown fails; nothing retries it

- Where: `packages/backboard/src/controllers/sandboxes/destroy.ts:23-64`, `src/controllers/sandboxes/volumes.ts:337-372`, `src/temporal/workflows/sandbox-lifecycle/workflows.ts` (activity options: `startToCloseTimeout: "10m"`, `scheduleToCloseTimeout: "20m"`, `maximumAttempts: 5`), `src/controllers/sandboxes/destroy.ts:104` (early return on `DESTROYED`), `src/controllers/sandboxes/create.ts:539-562`.
- Scenarios, each traced:
  1. The source stacker is unreachable for more than 20 minutes (a reboot or drain; the repo has runbooks for both). `deleteSandboxIfExists` deletes the VM, tombstones the `Sandbox` row, then `deleteSandboxVolumes` throws. The activity exhausts its five attempts and the workflow fails. The `SandboxVolume` rows stay live. A later `sandboxDestroy` returns at `destroy.ts:104` because the row reads `DESTROYED`, so no second workflow is ever started.
  2. The machine parks in a state that never becomes `DELETED` (the factory VM machine has `CLEANUP_FAILED`). `factoryVmIsGone` never returns true; each attempt throws at the 4-minute deadline; same end state.
  3. Create fails before a machine is minted and the direct `deleteSandboxVolumes` in `rollbackSandboxVolumes` throws (`create.ts:545-546`). The error is logged, the row is already tombstoned, nothing retries.
  4. Create fails after a machine is minted and `signalDestroySandboxLifecycle` throws (Temporal blip). Logged only.
  5. Backboard dies after k forks are recorded and before the machine is created: the `Sandbox` row is live with no `factoryVmId` and no lifecycle workflow (it starts only after the machine, `create.ts` stage `lifecycle`). The forks sit there until a person destroys that sandbox by hand.
- Effect: live RBS forks, each an attached ublk device on a production stacker, pinning the parent's files, unmetered, with no owner that will ever act. The scope doc lists the environment-delete leak; these five are additional and worse because they need no unusual user action.
- Confidence: high. Read end to end. Not reproduced live.
- Smallest fix: a periodic sweep (cron or Temporal schedule) over `SandboxVolume where deletedAt is null` whose sandbox row is missing or tombstoned, or live with `factoryVmId null` and older than a few minutes; it calls `deleteSandboxVolumes`. Also: in `rollbackSandboxVolumes` always signal the lifecycle workflow rather than deleting inline, and let `destroySandbox` re-signal when a `DESTROYED` sandbox still has live `SandboxVolume` rows. Add a metric for live forks of dead sandboxes.

### M2. A fork made on the stacker before its row exists is unowned if Backboard dies or the insert fails twice

- Where: `packages/backboard/src/controllers/sandboxes/volumes.ts:224-250`.
- Scenario: `forkVolumeOnSourceStacker` returns (the fork exists and is attached on the stacker), then the process is killed before `ctx.db.sandboxVolume.create` commits. Backboard deploys on every master commit, and the fork path can sit in this function for seconds per volume. No row, no log, no way to find the fork. The in-process catch handles an insert error but not a crash, and if `removeFork` then fails it only logs "leaked an unrecorded fork".
- Confidence: high (read). Not reproduced.
- Smallest fix: insert the row first. The fork id is already minted (`id = uuid()`); for RBS the stacker name is a pure function of it (`rbsv_` + hex), and the Volume-machine path keys on the same id. Insert with the expected `externalId` (or a nullable `externalId` plus a `state` column), then fork, then confirm. `removeFork` on a fork that was never made must then be a no-op, which the RBS remove already is for an unknown or tombstoned volume only if `removableVolume` tolerates not-found: check that.

### M3. A volume-mounting sandbox is placed on the source volume's stacker with no capacity or capability check

- Where: `packages/orchestrator/controller/scheduler/assignment.go:127-190`.
- What the code does: any request with `VolumeMounts` takes the `volume_colocation` branch. `constraints` (which by then hold the KVM and BLOCKSTORE capability requirements for a packstore-rootfs microVM, lines 87-93) are never applied in that branch. `colocationExclusion` (line 165, defined at 528) evaluates the host for `DeploymentTargetContainer`, not a VM. No capacity is consulted: the comment says so ("capacity checks there would only deadlock the deploy").
- Why it matters now: for a deployment that is one instance per volume. For sandboxes it is every sandbox in the environment (plan concurrency: up to 10) at up to the plan's maximum size, each with up to 8 attached forks, all pinned to the host that runs the customer's production database, overriding the scheduler. A fork lands on its source's stacker, so the caller chooses the host by choosing the volume.
- Scenario: a MEMBER creates the plan's limit of maximum-size sandboxes, each mounting the production Postgres volume. All land on that stacker regardless of its load. On a host without KVM/blockstore the VM is placed and then fails at the stacker.
- The scope doc says "placed on that stacker regardless of other affinities"; it does not say capacity and capability are skipped, which is the worse half.
- Confidence: high for the code path (read). The production impact is inference: I did not measure a stacker.
- Smallest fix: in the colocation branch, when the target is a VM, run the host through the capability constraints and a capacity check and fail the placement with a clear error; or have Backboard cap volume-mounting sandboxes per source stacker until fork co-placement exists.

### M4. A new Backboard against an orchestrator without field 27 boots a sandbox that silently has no volumes

- Where: `proto/orchestrator/factory_vm.proto:187`, `packages/backboard/src/controllers/sandboxes/create.ts:399-449`.
- Scenario: Backboard deploys itself on every master commit; the orchestrator deploys by play, per host. An orchestrator host that predates this change ignores the unknown `volume_mounts` field. Create succeeds, the VM reaches RUNNING, `Sandbox.volumes` lists the forks, and nothing is mounted. Whatever the agent runs writes into empty directories on the rootfs and reads no production rows. The forks exist and leak until destroy.
- An older stacker is fine: it rejects more than one mount loudly, and one mount was already supported.
- Confidence: high for the proto behaviour; that the two deploy independently is from `packages/orchestrator/CLAUDE.md` and the deploy-backboard skill description.
- Smallest fix: gate `volumes` behind a flag that is turned on after the orchestrator fleet is current; or compare the created machine's echoed spec mounts to what was sent and fail the create if they differ.

### M5. An ambiguous `createFactoryVm` failure removes forks from under a machine that may exist

- Where: `packages/backboard/src/controllers/sandboxes/create.ts:399` and `:545`, `src/gateways/orchestrator/factoryVms.ts:38-47`.
- Scenario: `createFactoryVm` mints the machine id inside the gateway (`req.id ?? randomUUID()`), and `createFactorySandbox` passes none. If the RPC times out after the orchestrator committed the row, `mintedFactoryVmId` is undefined, so rollback takes the "no machine" branch and calls `deleteSandboxVolumes` with no `factoryVmId`: no wait for the machine. The RBS remove detaches an attached device and deletes it (`packages/stacker/gateways/rbs/rbs.go:194-224`), under a VM that is booting with it. The orphan machine is not new; pulling its disks is.
- The source volume is not at risk: only the sandbox's own forks are removed.
- Confidence: medium-high. Code read end to end; the timeout case is not reproduced.
- Smallest fix: mint the id in `createFactorySandbox`, write it to the row before the call, pass it as `id`. Rollback then always deletes that machine and always waits for it.

### M6. `?fixture=1` ships a dev aid that fires a mutation from a link

- Where: `packages/frontend/src/routes/_authenticated/project/$projectId/sandboxes.$sandboxId.panel.tsx:13-28`, `src/components/sandbox-panel/SandboxPanelFixture.tsx`, `src/components/sandbox-panel/fixtures/launchpadChangeSet.fixture.json`, `src/components/sandbox-panel/feedFixture.ts`, `src/graphql/v2/enviromentPatch/index.graphql:155-165`.
- Scenario: any signed-in user who opens `/project/<p>/sandboxes/<id>/panel?environmentId=<e>&fixture=1` sends `environmentPreviewChangeSet` with a checked-in "launchpad" change set against environment `<e>`. A GET navigation should not issue a mutation with fixed content against a caller-chosen environment, whatever the server says about side effects, and the page then draws another project's architecture labelled as a fixture. The route has no feature flag and no admin gate.
- Confidence: high (read). I did not verify the resolver's claim that the mutation stages nothing.
- Smallest fix: delete the fixture path, the fixture JSON and `feedFixture.ts` from the shipped bundle (keep them under tests or the design playground), and put the route behind the flag the agent dashboard uses.

---

## MINOR

### m1. No orchestrator-side ownership or in-use check on `volume_mounts`
`packages/orchestrator/handlers/grpc/factory_vm.go:187-227`, `packages/stacker/controller/container.go:35-65`. The orchestrator validates shape only: it does not check that a named volume's assignment metadata matches the request's environment, nor that no other VM holds it. The stacker attaches any volume by name and rewrites its deployment labels. Backboard is the only gate, and it is correct today (it passes only forks it just minted; `SandboxVolume.externalId` is unique). A second internal caller or a Backboard bug has nothing behind it. G6 covers the in-use half. Fix: at Create, look up each volume's assignment and refuse on environment mismatch or an existing holder.

### m2. Environment-deleted teardown removes forks without confirming the machine is gone
`packages/backboard/src/controllers/sandboxes/destroy.ts:33-38`. With the row gone the `factoryVmId` is lost, so `deleteSandboxVolumes` runs with no wait. If the machine is still up, its disks are detached under it. Own forks only. Fix: keep `factoryVmId` on `SandboxVolume` so teardown never depends on the `Sandbox` row.

### m3. Mount path rules are thin for a sandbox guest
`packages/backboard/src/controllers/sandboxes/volumes.ts:81-90`, `common/javascript/validation/src/index.ts:246-267`. Rejected: relative, non-normalized (so `..` and `//`), trailing slash, `/`, `/etc` exactly, prefixes `/proc /bin /sbin /sys`. Accepted: `/usr`, `/lib`, `/dev`, `/run`, `/tmp`, `/root`, `/var/lib/docker` (the docker extension's disk), `/etc/ssl`, any length, control characters and newlines. The mount happens inside the tenant's own guest, so this is self-inflicted breakage, not an escape: the host only maps a validated block device (`packages/stacker/gateways/microvm/volume_mounts.go:84-113`). Symlinks in a forked rootfs resolve inside the guest. Also `startsWith("/proc")` refuses `/processing`. Fix: a sandbox-specific deny list (`/dev`, `/run`, `/usr`, `/lib*`, `/boot`, `/etc` prefix, the extension mount points), a length cap, and a printable-ASCII rule.

### m4. `Sandbox.volumes` is one query per sandbox
`packages/backboard/src/graphql/v2/schema/sandbox.ts:123-128`, `volumes.ts:268-281`. `sandboxes(environmentId)` with the field selected issues N queries through the global `prisma`, not a dataloader (`packages/backboard/CLAUDE.md`, "Dataloaders"). Fix: a `sandboxVolumesBySandboxId` loader.

### m5. Teardown of forks is invisible
`destroy.ts:59-62` discards the count `deleteSandboxVolumes` returns; neither the `destroy` nor the `idle_timeout` wide event carries fork counts, durations or failures, and the create event has `sandbox.volume_count` but no per-fork timing. `sandboxes/CLAUDE.md` asks for the lifecycle to be one query. Fix: `sandbox.volume_forks_deleted`, `sandbox.volume_fork_ms`, and a counter for failed removes.

### m6. The feed is trusted for size and for what the header says
`packages/frontend/src/components/sandbox-panel/useRlocalFeed.ts:33-48`, `rlocalFeed.ts`. `response.json()` has no size bound and the parser has no cap on string length or on the number of services, checks or volumes; it is polled every 3 s. Anyone who can serve HTTP on any public domain of the sandbox (every domain is probed, not only `canvas`) controls the header ("Ready", "12 checks passed"), the card grid and `document.title`. A hostile or broken feed can hang the tab of every project member who has the panel open. Redirects are followed. Fix: `redirect: "error"`, refuse a body over a few hundred KB (read as text, check length, then parse), cap arrays and truncate strings in `parseRlocalFeed`, and only read the feed from the `canvas` prefix.

### m7. The MCP tool lets an agent copy production volumes into a machine it controls, at `access: "edit"`
`packages/backboard/src/handlers/http/routes/mcp/tools/createSandbox.ts:178-312`. Role checks are correct (MEMBER on the environment on every branch; volume ids are scoped by the controller). The scope doc lists "who may put production data in a sandbox" as an open question; the tool answers it by default, including for a cloud agent (`requiresMember: false`). Decide before shipping; `volumes` could require `destructive`-level approval or a member.

### m8. Tests do not cover the paths that leak
`packages/backboard/tests/controllers/sandboxes/volumes.test.ts`. Asserted well: scoping (fake, other project, other environment give one NotFound), ZFS refusal, region, k-of-N rollback, destroy ordering. Missing: insert fails after the fork; inline rollback delete throws; the lifecycle signal throws; activity exhausts retries; `createFactoryVm` throws after the machine exists; destroy racing a fork of the same sandbox. `authz/CLAUDE.md` asks for three calls per new GraphQL field or MCP tool (lowest role passes, role below refused, foreign id refused): the MCP test mocks the controller, so the foreign-id case there asserts only that an error is forwarded, and there is no GraphQL-level test for `volumes`.

### m9. `volumes.ts` polls by hand
`volumes.ts:351-362` uses `Date.now()` and `setTimeout` inside an activity with no heartbeat; the repo has `lib/waitFor`. With 8 machine-owned forks the removes alone can pass the 10-minute start-to-close. It resumes (rows are closed one at a time), but burns attempts toward M1. Fix: `waitFor`, heartbeat, and let the workflow loop rather than the activity retry.

### m10. Possible mis-attribution of fork usage to the source volume (unverified)
`volumes.ts:226-233` stamps each fork with the source's `volumeID`, project and environment. The scope doc says fork bytes are unmetered. If any usage or alert pipeline groups by volume id rather than volume instance id, the source volume is charged or alerted for its forks. I did not find the RBS metering path. Check before production.

### m11. Sandbox forks are invisible to volume migration and stacker drain (inference)
Forks are not `VolumeInstance` rows by design. Any Backboard-driven flow that moves an environment's volumes off a stacker will not move them, and the sandbox VM is pinned to that stacker. Not traced; raise with whoever owns drain.

---

## NIT

- `packages/backboard/prisma/schema.prisma:1168-1174`: `SandboxVolume` was inserted between `SandboxCheckpoint`'s comment and its model, so that comment now sits above the wrong model.
- `volumes.ts:253`: assert `externalId !== source.externalId` and that it is non-empty before recording. It is the one invariant that keeps a sandbox off the source; cheap to state in code.
- `SandboxPanel.tsx:232-234` sets `document.title` from the feed and never restores it.
- `overlaps` is written three times (Backboard, orchestrator handler, stacker); the orchestrator and stacker copies could share one helper.
- `useSandboxPanelData.ts`: an open panel heartbeats the sandbox, so a forgotten tab keeps a sandbox and its forks alive without limit. Intended, but worth a line in the UI.

---

## Checked and found sound

- **A sandbox cannot be handed the source volume.** The only value that reaches `volumeMounts[].volumeID` is the return of the fork call (`volumes.ts:224-262`). An RBS fork is a fork of a snapshot (`rbs.go:297-345`), so writes cannot reach the parent, and a fork survives its source's deletion (`packages/rbs/docs/DECISIONS.md`, 2026-09-18 entries).
- **Fork idempotency on the stacker.** The snapshot id is derived from the fork id and `ensureFork` resumes a half-made fork.
- **Volume id scoping.** One query filtered by id, `environmentId`, not-deleted and `volume.projectId`; a missing row throws the same `NotFoundError` before any backend or state check, so fake, deleted, foreign-environment and foreign-project ids are indistinguishable in message and in number of queries (`volumes.ts:121-165`).
- **`sourceSandboxId`** is resolved with the caller's `environmentId`, and the fork's sources are read with both `sandboxId` and `environmentId`.
- **GraphQL.** `sandboxCreate` keeps `hasEnvironmentAccess` MEMBER; `Sandbox.volumes` is reachable only through an already-authorized `Sandbox`.
- **Errors.** Stacker and orchestrator errors from forking are replaced with "Failed to create sandbox. Please try again."; the placement error that names stackers is not surfaced by `read.ts`.
- **Repeat delete.** `ApiDelete` on a deleting or deleted machine is ignored by the machine (`machines/factoryvm/machine/states.go:930-1001`), so the destroy activity's retry and the rollback's second delete are safe.
- **Destroy ordering.** VM delete, tombstone, wait for `DELETED` or NotFound, then remove forks one at a time, closing each row after its remove.
- **`IS_DEV` gating.** `IS_DEV` is `RAILWAY_ENV === "development"` exactly; production and staging get the plan's policy object unchanged, and the dev ceiling never lowers a larger plan maximum. Only `createSandbox` uses it.
- **Fork cap.** Sandbox forks are not `VolumeInstance` rows; the cap of 3 and the product `FORK` capability for RBS are untouched. Fork count is bounded by the environment's sandbox limit times 8.
- **Stacker validation.** Device path must equal the path derived from the volume name; duplicates, nested paths, overlap with data disks, and `attachLater` with several mounts are refused, each with a test that checks the message.
- **Orchestrator Create validation.** Max 8, clean absolute paths, no caller-set `hostDevicePath` or `attachLater`, overlap with data disks and the local volume.
- **Proto.** Field 27 is new and unused before; the generated TS makes it required and both literal call sites were updated.
- **Frontend XSS.** Every feed value is rendered as a React text node. `publicUrl` is only reduced to a host and matched against the domains the API returned; no feed value reaches an `href`, `src`, style or `dangerouslySetInnerHTML`. The preview iframe's domain comes from the API, through the existing `AgentPreviewFrame`. The parser copies named fields only, so no prototype pollution. The fetch sends no credentials.
- **No admin-playground imports** in `sandbox-panel/**`; the changes to `Outputs.tsx` and `canvas/index.tsx` are optional props.
- **Migration.** Additive, one table, three indexes; no backfill needed. Dropping it on rollback would lose the registry of live forks: do not roll back by dropping.

## Not reviewed, and why

- `proto/runtime/vm-init/guest.proto`, `proto/runtime/vm-runner/runner.proto`, `proto/stacker/volume.proto` and `packages/backboard/.proto/backboard.bin`: appeared as modified during the review (guest filesystem freeze, G7). In flight, not read beyond the diff header.
- No test was run. The unit tests looked cheap, but other agents were hot-reloading raildev from this tree and I kept to reading.
- The live validators (`scripts/sandbox/live-validate-sandbox-volumes.ts`, `setup-rbs-fixture.ts`, `run-live.ts`) and `tests/factoryvm-volumes-e2e/main.go`: skimmed headers only; dev scripts.
- `feedToCanvas.ts`, `SandboxReferenceEdge.tsx`, `SandboxCanvasNodes.tsx` layout logic and their tests: scanned for sinks and imports only.
- The Volume-machine clone path (`forkOnMachine`, `removeFork`'s machine branch): read, never run by anyone (the scope doc says so).
- Sleep, wake, evict and re-incarnation with mounts: taken from the scope doc's claim that every boot re-sends the spec; not traced in the machine.
- RBS metering and stacker drain (m10, m11): not found in the time available.
- The rlocal side of the feed (CORS `*`, masking) lives in `~/Code/railway-local`, outside this change set.
