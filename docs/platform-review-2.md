# Platform review 2: sandbox volume forks on factory VMs

Independent, read-only review of the uncommitted working tree of `~/Code/monorepo` (branch `jared/road-to-glory`), read 2026-12-05. `packages/frontend` was out of scope. Paths are relative to `/Users/jaredlunde/Code/monorepo`. Line numbers are from the tree as read; another agent was editing `packages/backboard/src/temporal/workflows/sandbox-lifecycle/` during the review.

How each finding was established is stated per finding: "read" means traced in code, "inference" means the code path was not traced to the end. Nothing was reproduced live. Orchestrator unit tests were run and pass (`controller/scheduler`, `handlers/grpc`, `machines/factoryvm/...`). The stacker does not build on macOS, so its tests were not run.

## Verdict

No path was found where a sandbox writes to a source volume, where one tenant reaches another tenant's volume, or where Backboard hands one volume to two VMs. The stacker's attach guard and Backboard's scoping both hold on reading.

Not ready to merge as is. Four things would hurt in production:

1. The podman create-retry fix removes a running container before it knows the new create can succeed (F1).
2. A fork can still end up on a stacker with its row closed, through the orchestrator's remove being a no-op when its index lacks the fork (F2).
3. The reaper examines only the 500 oldest open forks, live ones included, so it stops working once there are more than 500 live forks (F3).
4. Every sandbox and checkpoint fork freezes the production volume's filesystem on the host, with no deadman outside stackerd and no measurement on a large, busy volume (F4).

| Severity | Count |
|---|---|
| Blocker | 1 (F1) |
| Major | 6 (F2–F7) |
| Minor | 13 |

---

## Findings

### F1. BLOCKER. A repeated podman create removes a healthy, serving container, before admission is checked

- Where: `packages/stacker/controller/create_retry.go:48-69`, called at `packages/stacker/controller/container.go:43`, ahead of `checkContainerAdmission` (`:48`) and `guardVolumeAttach` (`:56`). Orchestrator side: `packages/orchestrator/controller/scheduler/assignment_claims.go:93-107`.
- What the code does: any podman `CreateContainer` whose `deploymentInstanceID` matches an existing container name removes that container through the full `RemoveContainer` (IPAM, labels, egress, rootfs, bind mounts) and then proceeds. There is no check that the existing container is unrecorded, young, stopped or unhealthy. The orchestrator takes over a podman assignment row whenever one exists (`OwnerMachineKind == nil`), placed or not, so it will send that second create for an instance that is already running.
- Scenario 1 (read): a service with a volume is deployed and serving. Backboard retries `CreateDeployment` for the same instance (activity retry after a lost answer; this is the 22:54 incident, where the first create had already logged "Created deployment instance successfully"). Before this change the stacker answered "name already in use" and the running container was untouched. Now the running container (a production Postgres, say) is removed and a new one is created.
- Scenario 2 (read): same, but the host is now full, cordoned for containers, or the volume attach guard refuses. The old container is already gone when admission or the guard fails, so the instance is down with nothing replacing it.
- Scenario 3 (read, narrower): creates of one instance queue on `instanceCreateLocks`, which is not context-aware and not FIFO. A request whose caller has gone can run after a newer one succeeded. `ContainerIDByName` merges the request context, so a cancelled request usually fails at the inspect and falls through to "creating anyway"; whether every step of `RemoveContainer` honours a cancelled context was not traced.
- Not affected: microVM creates (skipped by runtime).
- Fix: do not remove on name alone. Either adopt (answer the existing container), or remove only when the orchestrator states it is taking over an unplaced assignment (a request field carrying the previous claim), and in any case move the removal after admission and the volume guard. At minimum refuse to remove a container that is running and older than the create timeout.

### F2. MAJOR. A fork can exist on the stacker with its Backboard row closed (M2 through another door)

- Where: `packages/backboard/src/controllers/sandboxes/volumes.ts:443-473` (`removeFork`), `:509-524`; `packages/orchestrator/controller/instances/volume_instance.go:42-90` (fork) and `:146-161` (remove).
- What the code does: the orchestrator's `ForkVolumeInstance` writes an assignment without the stacker name, calls the stacker, then writes the name (`ZfsID`) in a second write. `RemoveVolumeInstance` finds the stacker by `ByZfsID`; when that lookup finds nothing the remove is treated as done (the hardening validator relies on this: "a row written ahead of a fork that was never made"). Backboard then sets `deletedAt` on the row.
- Scenario (read): the stacker makes the fork, then the second assignment write fails (a Scylla timeout was seen that night) or the orchestrator restarts between the two (also seen that night), or Backboard's call fails while the stacker is still forking. Backboard's rollback calls remove with `rbsv_<hex>`; the orchestrator has no row by that name; the remove "succeeds"; the row is closed. The fork is attached on the stacker, pins its parent's data, and nothing will ever look for it: the reaper reads only open rows.
- The write-ahead row is sound; the premise "removing an unknown fork is a no-op, so closing the row is safe" is not, because "unknown to the orchestrator's index" is not "absent from the stacker".
- Fix (any one): have the orchestrator write the deterministic `rbsv_` name in the first assignment write for RBS forks; or make remove fall back to `ByVolumeInstanceID` (the row id is that id, and the first write carries the stacker); or have Backboard pass the source's stacker (`RemoveVolumeInstanceRequest.stackerIP` exists) for rows with `readyAt` null. The stacker's remove and fork share `rbsVolumeLocks` on the fork name, so a routed remove waits for a fork in flight.

### F3. MAJOR. The reaper stops reaching unowned forks once enough live forks exist

- Where: `packages/backboard/src/controllers/sandboxes/volumes.ts:668-677`, `:751-778`; `src/temporal/workflows/sandbox-volume-reaper/index.ts`.
- What the code does: it reads the 500 oldest open rows older than 15 minutes, whoever owns them, and then filters to the unowned ones in memory. Rows are never deleted and live forks stay open for as long as their sandbox or checkpoint exists (checkpoints: indefinitely; never-idle sandboxes: up to 90 days).
- Scenario 1 (read): 63 checkpoints or long-lived sandboxes with 8 volumes each make 504 live rows that are older than anything leaked later. Every run examines those 500, finds nothing unowned, and returns. The gauge `railway.sandbox.volume_fork.unowned` reads 0, which looks healthy.
- Scenario 2 (read): owners are processed oldest first, one after another, each waiting up to 2 minutes for a machine and up to 60 s per remove, inside one 25-minute activity with `maximumAttempts: 1`. A dozen permanently stuck owners (forks on a decommissioned stacker, a machine in `CLEANUP_FAILED`) at the head use the whole run, every run.
- Also: the query has no index for it (`deletedAt IS NULL AND createdAt < $1 ORDER BY createdAt`) on a table that only grows; a remove through the Volume machine can wait 2 minutes per fork with no heartbeat against a 5-minute heartbeat timeout.
- Fix: select unowned rows in SQL (anti-join to `Sandbox` and `SandboxCheckpoint`, or page by cursor through all open rows), add a partial index `WHERE "deletedAt" IS NULL`, bound the time spent per owner, and move failed owners to the back (for example order by `updatedAt` and touch the row on failure). Alert on reaper `failed > 0` across runs, not only on the gauge.

### F4. MAJOR. Every sandbox and checkpoint fork freezes the production volume on the host; the thaw depends on stackerd staying alive

- Where: `packages/stacker/controller/volume_rbs_quiesce.go:196-278`, `packages/stacker/gateways/blockdevice/freeze.go`, `packages/stacker/controller/controller.go:561-570`; Backboard sends `freezeFilesystem: true` unconditionally at `packages/backboard/src/controllers/sandboxes/volumes.ts:340`.
- What the code does: a source that a podman service has mounted (the normal production case) is frozen with `FIFREEZE` on the host bind mount. The thaw is a deferred call and a timer inside stackerd. A kernel freeze is not tied to the descriptor, so it outlives the process.
- Scenario 1 (read): stackerd is killed, OOM-killed, panics outside the deferred path, or is stopped for a deploy while a fork is inside the window. The production database's filesystem stays frozen (all writes block) until a new stackerd starts and its start-up goroutine runs `thawStaleHostFreezes`. If stackerd does not come back (a bad deploy, a crash loop before `New` gets that far, a host under pressure), it stays frozen. The guest path has an independent deadline in the guest; the host path has none outside the process.
- Scenario 2 (read, impact unmeasured): `FIFREEZE` blocks new writes first and then syncs; it cannot be interrupted. The 5 s `forkFreezeTimeout` only stops waiting: the freeze still lands and is thawed when it does. On a large, write-heavy volume the stall is the sync time, not the measured 26–33 ms (measured on idle or lightly loaded 1 GB volumes; the scope doc says larger volumes were not covered). Any MEMBER, and the MCP `create-sandbox` tool at `access: "edit"`, can trigger it per volume per create, and a checkpoint with n volumes does it n times.
- Postgres and most databases are designed to recover from a crash-consistent image; the freeze buys little for them and costs a write stall on production.
- Fix: put the thaw outside stackerd (a small helper process or transient unit that holds the freeze and thaws on its own timer, or a systemd `ExecStopPost`/watchdog sweep); gate `freezeFilesystem` behind a flag that is off for host-mounted sources until it is measured on a large busy volume; rate-limit freezes per source volume.

### F5. MAJOR. Sandbox forks and checkpoint forks have no story for stacker drain, failover or volume migration

- Where: `packages/orchestrator/controller/scheduler/assignment.go:545-563` (`volumeHostFitsVM`, `BypassCordoning`), `packages/backboard/src/controllers/sandboxes/volumes.ts:443-473`, `packages/backboard/src/controllers/volumeInstance/backend.ts:45-61` (`DRAIN: false`, `REGION_MOVE: false` for RBS).
- Read: a volume-mounting VM is placed on its volumes' stacker with cordoning ignored. So a cordoned stacker being drained keeps accepting new sandbox VMs, and a sandbox VM that is evicted, restarted or woken is placed back on it.
- Read: forks are not `VolumeInstance` rows, so no Backboard flow that moves an environment's volumes sees them.
- Inference (drain and failover flows not traced): when a stacker is drained or lost, running sandboxes lose their data volumes (acceptable for ephemeral sandboxes if stated), and checkpoint-owned forks, which are the durable "save this sandbox, data included" promise, are gone or stranded while the `SandboxCheckpoint` row still says bootable; every create from that checkpoint then fails. `removeFork` treats only NotFound as gone, so forks on a decommissioned stacker fail every reaper run and feed F3.
- After a source volume moves to another stacker, new forks land there while existing sandboxes' forks stay behind; a sandbox fork (`sourceSandboxId`) still works because it forks the sandbox's own forks, but this was not exercised.
- Fix: decide and document the contract (forks are lost on drain; checkpoints with volumes are not durable across host loss) or build the move. At least: do not bypass cordoning for new sandbox VMs (only for restart and wake of an existing one), list `SandboxVolume` rows per stacker for the drain runbook, and make remove treat "stacker does not exist" as gone.

### F6. MAJOR. Deleting a checkpoint can leave a registry row that boots with some or none of its volumes

- Where: `packages/backboard/src/controllers/sandboxes/checkpoint.ts:535-542` (delete), `packages/backboard/src/controllers/sandboxes/volumes.ts:266-278` and `:572-582`.
- What the code does: `deleteCheckpoint` removes the checkpoint's forks one by one (closing each row), then the artifact, then the row. `resolveCheckpointVolumeSources` returns whatever live rows remain.
- Scenario (read): the third of eight removes fails (stacker busy), or all removes succeed and the artifact delete fails. The row survives "for a retry", and it is still bootable. `sandboxCreate(template: {name})` now boots a sandbox with five volumes, or none, at RUNNING, with empty directories where data was captured. Nothing reports it; the invariant in `sandboxes/CLAUDE.md` ("a row still means bootable, volumes included") is false in that state.
- Fix: delete (or tombstone) the registry row first and leave the forks to the reaper, which already handles "no row names this snapshot"; or record the expected volume count on the checkpoint row and refuse to boot when the live forks do not match.

### F7. MAJOR (decision). `FORK: true` for RBS and unmetered sandbox forks ship capacity and billing exposure product-wide

- Where: `packages/backboard/src/controllers/volumeInstance/backend.ts:52-55`; `packages/backboard/src/controllers/sandboxes/volumes.ts:290-376`.
- Read: the capability is a constant, not a flag. Environment fork and PR environments with `forkVolumesInPrEnvironments` now fork RBS volumes for every project on RBS. The validator covered one environment fork on raildev; fork-add-services, PR environments, the cap of 3 and a Volume-machine-owned source (`forkOnMachine` with an RBS backend) were not exercised by anyone, by the scope doc's own account.
- Read: sandbox forks are not counted, not capped per source, and not metered. One environment can hold (sandbox limit + `maxCheckpointsPerEnvironment`) × 8 forks, each writable up to the source's size, each an attached ublk device on the source's stacker. This is free storage on the host that runs the customer's production database, with no per-host device or space check in Backboard or in the placement check (`volumeHostFitsVM` checks the VM, not the forks' disk).
- Read: each fork is labelled with the source's `volumeID` (`volumes.ts:335`). Whether any usage or alerting pipeline groups by that label and so charges or alerts the source volume for its forks was not traced (the earlier review's m10 stands).
- Fix: put `FORK` for RBS behind a project flag until the untested flows are run; cap open sandbox forks per source volume and per environment; decide metering before general availability.

---

### Minor

- **m1. Remove and attach use different locks.** `packages/stacker/controller/volume_rbs.go:629-633` takes `rbsVolumeLocks`; `packages/stacker/controller/volume_attach_guard.go:118` takes `volumeAttachLocks`. A remove can pass `refuseVMAttached` while a create passes the guard, and the RBS daemon then detaches the device under a booting VM. Backboard's protocol (wait for DELETED, then remove) avoids it and only the sandbox's own fork is at risk. Fix: remove takes the attach lock too.
- **m2. An ambiguous `createFactoryVm` still has a window (M5 residue).** `packages/backboard/src/controllers/sandboxes/volumes.ts:475-486`: `factoryVmIsGone` treats NotFound as gone. If the create is still in flight at the orchestrator when rollback looks, the forks are removed and the machine then commits and boots into missing or half-removed volumes. The result is a FAILED machine that the tombstoned row names; the source is untouched. No deadline is set on `createFactoryVm` or `forkVolumeInstance` (`gateways/orchestrator/factoryVms.ts:46`, `router_legacy.ts:245`), which also means the reaper's "15 minutes is longer than any create" is an assumption, not a bound.
- **m3. `sameCreate` answers a deleted machine as a successful create.** `packages/orchestrator/handlers/grpc/factory_vm.go:317-344`. A repeated identical Create after the row was deleted (Backboard's rollback, then a transport-level retry of the original call) returns the DELETED record with OK. Fix: only answer rows that are not removed; otherwise `ALREADY_EXISTS`.
- **m4. The machine fence is lost on stackerd restart.** `packages/stacker/controller/machine_retire.go:43-63`. "A restart ends every create running in it" does not cover a create still in transit or retried by the client after the restart. A late create for a deleted machine then boots, holds forks that Backboard is about to remove (refused by the stacker, retried), until Balise's reclaim. Bounded and self-healing; state it, or persist the fence beside the VM state directory.
- **m5. `machineHosts` covers only the row's current boot and needs an incarnation.** `packages/orchestrator/machines/factoryvm/backends/vm.go:430-457`, `:465-468`. An abandoned attempt of an earlier boot on another host, or a machine deleted before any incarnation was recorded on the work, is not retired and falls back to the 2-minute reclaim. Not traced in the machine whether the second case can occur.
- **m6. Rolling orchestrator deploys can still boot a sandbox without its volumes (M4 residue).** `volume_mount_count` is computed from the stored spec by the replica that answers (`packages/orchestrator/machines/factoryvm/view.go:105-117`), not by the replica that boots. A new replica accepts the create and an old one runs `EnsureVM` with no mounts. The scope doc states this and relies on deploy order. Fix: a Backboard flag turned on after the fleet is current, or a `mountpoint -q` check at RUNNING.
- **m7. Backboard's mount path rules are looser than the orchestrator's.** `packages/backboard/src/controllers/sandboxes/volumes.ts:140-149` accepts `/dev/x`, `/run/x`, `/opt/railway/x`, long paths and control characters; the orchestrator refuses them (`packages/orchestrator/handlers/grpc/factory_vm.go:52`, `:226-236`) after Backboard has already made every fork and frozen every source. Fix: the same list in Backboard, before forking.
- **m8. Stopped older incarnations defeat the freeze.** `packages/stacker/controller/volume_rbs_quiesce.go:105-108`: two VM configs naming the device (a stopped older incarnation plus the running one) give "not frozen" for every fork until the old config is removed. Result is CRASH, reported honestly.
- **m9. No constraint that a `SandboxVolume` has exactly one owner.** `packages/backboard/prisma/migrations/20261204150000_sandbox_volume_ownership/migration.sql`. A row with neither `sandboxId` nor `checkpointSnapshotId` is never reaped and never torn down. Fix: a CHECK constraint.
- **m10. Fork assignment rows in the orchestrator are never cleaned on a failed fork.** `packages/orchestrator/controller/instances/volume_instance.go:42-57` writes the assignment before the stacker call and leaves it on failure.
- **m11. A lifecycle teardown that fails before the tombstone leaves a live sandbox with no workflow.** `packages/backboard/src/controllers/sandboxes/destroy.ts:66-73` with the workflow's 20-minute `scheduleToCloseTimeout`. The reaper skips it (live row with a machine). Pre-existing for the VM; the forks now share its fate. A user destroy restarts it.
- **m12. The MCP tool question is still open.** `packages/backboard/src/handlers/http/routes/mcp/tools/createSandbox.ts:205-207` (`access: "edit"`, `requiresMember: false`): an agent can copy an environment's volumes into a machine it controls. The scoping is correct; who may do this is a product decision that the code currently answers by default.
- **m13. Host-side filesystem tools now run on images a tenant can write raw.** `packages/stacker/controller/volume_rbs.go:263-279` (`RegenerateExt4UUID` on every new fork). A sandbox has root on a VM with the raw block device, so a fork of a sandbox's fork is an ext4 image the tenant fully controls, processed by e2fsprogs as root on the host. Not assessed further; worth a look by whoever owns host hardening.

---

## Checked and found sound

- **Source volumes are never written or removed through a fork path.** The only names that reach `volumeMounts[].volumeID` and `removeVolumeInstance` come from `SandboxVolume` rows that Backboard minted; the stacker refuses a fork onto its own source (`volume_rbs.go:173`). Backboard does not assert `externalId !== source.externalId` (the earlier review's nit still stands).
- **One volume, one VM.** `guardVolumeAttach` runs before labels are touched, under a per-volume lock held to the end of the create, and judges holders from VM runner configs and the host mount table, so it survives a stackerd restart. Retiring a replaced attempt requires the same machine id, the same boot prefix and a lower attempt number.
- **Tenancy.** `resolveSandboxVolumeSources` filters by id, environment, not-deleted and the environment's project in one query, with one NotFound for every miss. Fork and checkpoint sources are read with both the owner id and the environment id. `sandboxCreate`, the checkpoint mutations and the MCP tool all require MEMBER on the environment. GraphQL exposes row ids and mount paths, never stacker names. The stacker's environment-label check is a backstop only (unlabelled volumes pass).
- **Retirement is sent only on delete.** `DiscardRootfs` is set only in `removeVMForDelete` (`machines/factoryvm/machine/actions.go:211-214`), so the 30-minute fence cannot block a restart or wake.
- **Guest freeze.** The guest arms its own deadline before reporting the freeze, caps it at 10 s, and only freezes mounts listed in its config (never the rootfs). The stacker's thaw runs on a context the request cannot cancel. FILESYSTEM is reported only with a clean journal read from the fork itself.
- **Environment and project deletion.** Sandboxes and forks are torn down before the environment's volumes; failure does not block deletion and leaves rows for the reaper; rows outlive the cascaded `Sandbox` row and carry the machine id.
- **Protos.** All additions use new field numbers (`FactoryVMSpec` 27, `FactoryVM` 19, `RemoveContainerRequest` 2, `ForkVolumeInstanceRequest` 3, response 2–5); none collides with a reserved number in those messages. Old stacker with new orchestrator: more than one mount is refused loudly, `retireMachine` and `freezeFilesystem` are ignored and the callers treat the absence correctly.
- **Migrations.** One new table, additive columns, the backfill runs on a table that is empty in production, the later index is concurrent in its own file. Safe to run. There is no down migration, and dropping the table would lose the only registry of live forks. The four files could be squashed into one before merge.

---

## M1–M6 from the first review

| Item | Verdict | Evidence |
|---|---|---|
| M1 forks leak when teardown fails | Partly | Reaper, re-signal on destroy of a DESTROYED sandbox with open forks, and rollback hand-off all exist (`volumes.ts:654-780`, `destroy.ts:230-246`, `create.ts:663-701`). The reaper does not scale past 500 live forks and is starved by stuck owners (F3). |
| M2 fork made before its row | Partly | Row is written first with the expected name (`volumes.ts:311-326`). A fork the orchestrator's index does not know by name is "removed" as a no-op and its row closed (F2). |
| M3 placement skipped capacity and capability | Fixed in code, unit-tested only | `volumeHostFitsVM` (`assignment.go:545-563`) applies roles, constraints and the VM capacity model; `TestVolumeHostFitsVM` passes. Not provoked live. It bypasses cordoning (F5) and does not account for the forks' disk (F7). |
| M4 orchestrator without field 27 | Partly | `assertVolumeMountsAccepted` (`create.ts:345-364`) fails the create unless `volumeMountCount` matches. The count comes from the answering replica, so a rolling orchestrator deploy still boots without mounts (m6). |
| M5 ambiguous `createFactoryVm` | Mostly | The id is minted before the forks, written on every fork row, and rollback deletes and checks that machine first (`create.ts:466`, `:624-650`). A create still in flight when rollback looks reads as "gone" (m2). The source is not at risk in either case. |
| M6 `?fixture=1` | Fixed as far as checked | No non-test file under `packages/frontend/src/routes` or `components/sandbox-panel` references a fixture; `feedFixture.ts` remains and is imported by tests only. Whether the panel route is behind a flag was not checked (frontend was out of scope). |

---

## Not assessed

- Stacker unit tests: the package does not build on macOS (cgo sqlite, netlink, overlayfs constants), so nothing under `packages/stacker` was compiled or run. Rust (`vm-init-rs`) tests were not run. Backboard tests need raildev and were not run.
- The guest freeze state machine in `vm-init-rs/core/src/freeze.rs` was read to the hold/deadline design only (first third of the file); the Go `vm-init/controller/volume_freeze.go` was not read. The scope doc says the Go one was never exercised live.
- Whether production stackers that hold podman services' RBS volumes can run KVM at all. If they cannot, `volumeHostFitsVM` refuses every volume-mounting sandbox in production and the feature does nothing there.
- Stacker drain, failover and volume migration flows (F5 is partly inference).
- RBS usage metering and what groups by the `volumeID` label (F7).
- How a missing assignment surfaces from the orchestrator's `RemoveVolumeInstance` at the wire (the controller compares `status.Code` on a wrapped `gocql.ErrNotFound`); F2 rests on the validator's own check that removing a never-made fork is accepted as done.
- The Volume-machine path (`forkOnMachine`, `removeFork`'s machine branch), including a sandbox fork whose source id is a `SandboxVolume` id rather than a volume instance id.
- Sleep, wake and evict of a factory VM with mounts inside the Balise machine; ublk device limits per host; G13 (RBS write EIO with `sync` returning 0), which is an open data-integrity defect under this feature and is not addressed by this change.
- `packages/frontend`, the live validators and the e2e harness.
