---
title: "0266 — A single-host release is one signed stack, switched with its recovery point"
description: "A Compose host's self-update stops replacing only cognia-server. The signed catalog lists a host release as a stack: the server, runner, workspace runtime, agent bundle and docker proxy images by index digest, plus the data schema move and whether it can be reversed. The deploy agent switches the stack as one unit after taking a recovery point under the write pause, records both in the update outcome, and rolls back an irreversible release by restoring that point with the old stack, never by swapping images alone."
---

# ADR 0266 — A single-host release is one signed stack, switched with its recovery point

**Status:** Proposed
**Date:** 2026-12-04

**Related:**

- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings): A10, one release unit verified on the host. This ADR widens the unit from server and brain to the whole stack the host runs.
- [ADR-0265](./0265-the-update-agent-reaches-docker-through-a-scoped-proxy-and-admits-images-by-provenance): the agent's Docker access and provenance check, which apply to every image in the stack.
- [ADR-0183](./0183-the-agent-is-brought-to-the-image): the agent bundle and its retained bundles.

**Evidence:** audit item F08 in `docs/evidence/2026-12-02-container-install-update-gap-audit.md`. Code facts checked on `dev` at `a1f6f7e679`.

## Context

A Compose host runs several Cognia images. They are configured one by one: `COGNIA_SERVER_IMAGE` and the web, signaling and share images in `deploy/compose/docker-compose.yml`, and `COGNIA_RUNNER_IMAGE`, `COGNIA_WORKSPACE_RUNTIME_IMAGE`, `COGNIA_AGENT_BUNDLE_IMAGE` and `COGNIA_DOCKER_PROXY_IMAGE` in `docker-compose.t2.yml`. `COGNIA_DEPLOY_AGENT_IMAGE` is set in `compose.host-updates.yaml`. Self-update replaces one of them:

- The signed catalog lists a Compose release as `HostArtifact::Image { repository, digest }`, the server image only (`crates/cognia-update-catalog/src/host_release.rs`).
- The agent's record, `PendingSwap` (`crates/cognia-deploy-agent/src/host_updates/state.rs`), keeps the previous server image and env line, nothing else. `UpdateOutcome` (`crates/cognia-host-service/src/install_home.rs`) has no recovery point and no data-schema fact.
- Neither updater takes a backup before switching. `crates/cognia-companion/src/backup.rs` can write an encrypted, verified archive under a write pause, but no update path calls it.
- A rollback can fail on data. The brain refuses a durability snapshot written by a newer schema (`cli/src/db/bootstrap.ts`, "written by a newer build"), and no down migration exists. So once a new version has moved the schema, putting the old image back is not a rollback. ADR-0224 A10's trial assumes it is.

The Ops Controller path already has most of this. `AgentRelease` (`crates/cognia-deployment/src/agent_protocol.rs`) names the server, runner, workspace runtime and agent bundle images with a config revision, refuses tags (`has_immutable_images`), and the controller takes a recovery point before restore (`crates/cognia-deploy-agent/src/driver.rs`). The single-host path has none of it.

## Decision

### 1. The catalog lists a host stack

For `oci-*` targets, a `host-server` entry carries a stack in place of a single image:

```json
{
  "stack": {
    "server": "ghcr.io/cognia-labs/cognia-server@sha256:…",
    "runner": "ghcr.io/cognia-labs/cognia-runner@sha256:…",
    "workspaceRuntime": "ghcr.io/cognia-labs/cognia-workspace-runtime@sha256:…",
    "agentBundle": "ghcr.io/cognia-labs/cognia-agent-bundle@sha256:…",
    "dockerProxy": "ghcr.io/cognia-labs/cognia-docker-proxy@sha256:…",
    "deployAgent": "ghcr.io/cognia-labs/cognia-deploy-agent@sha256:…"
  },
  "dataSchema": { "from": 219, "to": 221, "reversible": false }
}
```

Every image is an index digest, under ADR-0265's provenance rule. `dataSchema` records the durability schema the release reads and writes, and whether the previous release can still open data this one wrote. The release script computes it from the schema constants at the two commits and refuses to sign a release that does not say. The field names map one to one onto `AgentRelease`, so the controller and the single host read one shape. Signaling, share and web are not part of the stack: they are services with their own release line (`cognia-services`) and their own pins.

### 2. Prepare pulls the stack; activate takes the recovery point, then switches

`prepare` (protocol 2) checks and pulls every stack image. `activate` runs under the server's write pause:

1. The server writes a recovery point with the coordinated backup (`backup.rs`) to the host's backup location and reports its id and digest.
2. The agent records the stack it is leaving, the stack it is entering and the recovery point in `PendingSwap`, then saves it.
3. It pins every stack line in `.env`, recreates the docker proxy, then the server. The runner, workspace runtime and bundle are images the server launches, so pinning and pulling them is their switch.
4. The trial proves the server, as today, and also starts one sandbox probe from the new bundle and runner. A stack whose sandboxes cannot start does not commit.

The deploy agent's own image is switched last, after commit, by a one-off container of the new agent image that recreates the `host-updates` service. An agent never replaces itself mid-swap.

### 3. Rollback follows the schema

- `reversible: true`: as today, the old stack is pinned and recreated, and the data stays.
- `reversible: false`: the old stack is pinned and the recovery point is restored before the old server starts, as one rollback. A rollback that cannot restore the point is `rollback-failed` and keeps retrying, as F02's rule already requires.
- An irreversible release with no recovery point (the backup failed, or no backup location is configured) is not activated automatically. **Host updates** says why, and **Update now** asks the owner to accept a one-way update.

`UpdateOutcome` records both stacks, the recovery point id and `reversible`, so **Host updates** can say "went back to 1.4.0 and restored the data from 14:02" instead of only "rolled back".

## Consequences

- Updates take longer under the write pause by the time the backup takes. This must be measured on a realistic data dir. If it is too long, the recovery point moves to a volume snapshot where the storage supports one.
- The catalog's signing step needs every image digest of a release, which means a release is cut only when all six images built from the same commit.
- A host configured with images outside the stack (a custom runner) keeps them. The agent refuses to switch a stack line that the operator pinned by hand to something other than the previous release's value, and says which.

## Alternatives considered

- **Keep server-only updates and document the rest as manual.** That is the current state, and it is the audit's finding.
- **Down migrations for every schema change.** They would make every release reversible, but they double the migration work and are rarely exercised. A recovery point is exercised on every irreversible update.
- **A volume snapshot instead of the coordinated backup.** It is faster where available (LVM, ZFS, cloud disks), but Compose on a plain filesystem has none. It is kept as an optimisation of §2 step 1.

## Open questions

1. Where a single host keeps recovery points when no object storage is configured: the same disk (fast, but not a disaster copy) or nowhere, which refuses irreversible updates.
2. Whether the retained agent bundles (`COGNIA_AGENT_BUNDLE_RETAINED_IMAGES`) follow the stack automatically (the previous bundle becomes retained) as the controller's history does.
