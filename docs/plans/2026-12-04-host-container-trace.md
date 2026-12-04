# From a failed run to its container: one trace on the Host

**Status:** proposal, awaiting review
**Date:** 2026-12-04
**Audit item:** F11 in `docs/evidence/2026-12-02-container-install-update-gap-audit.md`
**Owners touched:** sandbox pool (`crates/cognia-sandbox-pool`), environment RPC (`crates/cognia-companion-rpc/src/rpc/environment.rs`), Devices UI (`components/devices/`), run placement (`lib/sandbox/`).

## Problem

When a dispatched run fails on a Host, nobody can follow it to the container that ran it. The facts are spread out or never kept:

- **The run is not linked to its container.** The device keys placements by agent: `SandboxPlacementReport` (`lib/sandbox/placement-report.ts`) carries the spec digest, image, image digest, tier and bundle, but no container id or lease id. The placement JSON the pool emits (`crates/cognia-sandbox-pool/src/docker.rs`, `sandbox_placement`) has no container id either. The only task-to-container index is `RetainedTasks` (`docker/retained_tasks.rs`), which covers retained runtimes only.
- **Pull errors are reported once and then lost.** `RunFailure::Pull` (`docker.rs`) becomes the run's error text, and no record keeps the image, digest and registry answer.
- **No command lists the Host's containers, returns their logs, or measures their disk.** The environment RPCs (`environment_driver_status`, `environment_delivery_list`, `environment_task_shell_*`, `sandbox_snapshot_*`) cover the driver, deliveries, shells and snapshots. `logs_query` covers app logs. Disk is measured only for snapshots and workspace environments.
- **Cleanup runs only internally.** `reap_orphans`, `sweep_bundle_volumes`, `sweep_egress_runtimes` and `sweep_remote_instances` run on the Host's own schedule, and none of them shows its candidates or lets the owner act.
- **The UI has pieces in several places.** The Devices runtime section lists sandbox connections and opens a shell. Settings show the bundle pin, the catalog and a resolver trace that, by its own note, describes the next run rather than what a past run got. Nothing joins them.

## Proposal

### 1. The Host keeps a placement record per run

The pool writes a `PlacementRecord` when it places a run and updates it as the run proceeds:

| Field                                                | Source                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| `runId`, `taskId`, `agentId`, `sessionId`            | the dispatch request                                            |
| `provider`, `driver`, `tier`                         | the placement                                                   |
| `containerId`, `leaseId`                             | the backend, once created                                       |
| `image`, `imageDigest`, `bundleDigest`, `specDigest` | the resolved spec                                               |
| `pull`                                               | `{ image, registry, error, at }` when a pull failed             |
| `state`                                              | `placing`, `running`, `exited`, `retained`, `removed`, `failed` |
| `exitCode`, `startedAt`, `endedAt`                   | the backend                                                     |

Records live in the Host's environment store beside the delivery records, are kept for a bounded window (default 14 days or 2,000 records), and never hold command output or environment values. `SandboxPlacementReport` on the device gains `runId`, `containerId` and `leaseId`, so the chat run that failed knows what to ask for.

### 2. Four owner-gated host-admin commands

- `environment_placement_list` and `environment_placement_get`: the records, filtered by run, agent, state or time.
- `environment_container_logs`: a bounded tail (default 500 lines, at most 1 MiB) of one recorded container, live or retained. The Host refuses containers it did not create (the `cognia.owner` and `cognia.deployment` labels, as `cognia-docker-proxy` checks them). Logs are streamed to the requesting device and not stored there.
- `environment_container_usage`: per recorded container and per pool volume, writable layer size and volume size, plus the Host's free disk. This comes from the Docker system disk-usage endpoint, through the proxy role ADR-0265 adds for the update agent, or a read-only variant of it.
- `environment_cleanup_candidates` and `environment_cleanup_run`: the candidates the internal sweeps would remove (orphans, unused bundle volumes, stopped egress runtimes, retained runtimes past their window), each with its reason and size. The owner can remove them now. The sweeps keep running on their own schedule.

Each command declares its response shape in `protocol/companion-response-schemas.json`, is classified in the host route table, and is answered off-desktop by the paired-client schema check.

### 3. One Devices section, reached from the failed run

Devices → the Host → **Containers** shows the placement records, newest first, with state, image digest, bundle and pull error. Selecting one shows its logs (on demand), its disk, and its cleanup state. A failed run in chat links to it through **Where did this run?**, which opens the section on that record. A pull error leads straight to the image and registry that refused. The existing runtime-section connection list stays the place to open a shell.

## Phases

1. Placement records and the two read commands, with the run link on the device. This alone answers "which container, which digest, why did it fail".
2. Logs and disk usage.
3. Cleanup candidates and owner-run cleanup.

## Verification

- Pool unit tests: a record is written at placement, updated on pull failure, exit and removal, and pruned past the window.
- RPC contract tests for each command, and a check that logs of an unlabelled container are refused.
- A Devices section component test, plus a chat link test from a failed run.
- One real Docker run on a Linux Host: a run whose image cannot be pulled, then a run that exits non-zero, both traced from chat to logs.

## Open questions

1. Whether E2B and other remote providers (`crates/cognia-sandbox-pool/src/providers/`) fill the same record. They have instances, not containers, and their logs come from the provider's API.
2. Whether the record window should follow the Host's retention settings rather than having its own.
