---
title: "0272 — Multi-user organization hosts isolate every member's work, quotas, and cloud desktops"
description: "Members of the same organization may share a fleet of always-on Hosts for scheduling and policy, yet every member's private tasks, files, brain process, credentials, and dedicated cloud desktop stay private by default. Organization administrators manage quotas, pauses, and compute reclamation without implicit content access. Every sensitive action is checked against fresh versioned standing, bounded by a 30-second run authorization lease, enforced at real OS/cgroup/filesystem/provider boundaries, and released only on confirmed destruction."
---

# ADR 0272 — Multi-user organization hosts isolate every member's work, quotas, and cloud desktops

**Status:** Accepted, implementing (W0–W8)
**Date:** 2026-12-18

**Related:**
- [ADR-0149](./0149-a-person-is-not-a-device): member identity vs paired devices.
- [ADR-0198](./0198-a-runs-capabilities-are-granted-not-patched): per-run capability grants and narrowing ceilings.
- [ADR-0224](./0224-a-personal-host-follows-its-owner): personal single-user Host preserved without online conversion to multi-tenant.
- [ADR-0233](./0233-a-managed-desktop-accepts-a-delivered-commit) and [ADR-0234](./0234-a-remote-desktop-is-a-provider-binding-brokered-by-the-host): managed desktop delivery and remote desktop host brokering.
- [ADR-0241](./0241-a-shared-run-streams-to-its-members): safe event projection for shared runs.
- [ADR-0243](./0243-a-run-acts-for-someone-and-says-who): run attribution and requester/actor separation.
- [ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so): worker-confirmed stop receipts.
- [ADR-0253](./0253-a-members-standing-reaches-the-host-and-every-partition-effect-answers-to-it): real-time standing stream.
- [ADR-0269](./0269-a-sandbox-start-holds-a-capacity-lease-before-anything-is-prepared): capacity leases and interactive protection.

**Plan & Evidence:** `docs/plans/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md`, `docs/evidence/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md`.

## Context

Baseline security and multi-user reviews (`F01–F14`, `S01–S02`, `T01`) identified gaps across deployment manifests, Docker proxy exposure, Kubernetes RBAC/NetworkPolicy, person brain inheritance, physical volume separation, coarse-grained org admin permissions, stale standing caches, cross-Host quota accounting, non-root sandbox enforcement, per-member `workspace-runtime` isolation, local Docker CUA defaults, and member-scoped cloud desktop lifecycle/assistance controls.

## Decision

1. **Private by default, explicit sharing on demand.** Every organization member owns private partitions, private runs, and dedicated cloud desktop guests. Sharing requires explicit pinned publication or short-lived, revocable, recipient-confirmed grants bound to resource generation.
2. **Governance separated from content access.** Organization `owner`/`admin` roles receive typed governance actions (`quota.read`, `quota.write`, `compute.pause`, `compute.reclaim`) over minimal random-ref projections only. Viewing a member's private content requires explicit owner authorization; admin break-glass private reads are removed.
3. **Verifiable deployment and execution boundaries.** Organization deployments explicitly declare `COGNIA_DEPLOYMENT_MODE=multi-tenant` with `COGNIA_EXECUTION=disabled` until live 5-path F14 capability proofs (`processReady`, `personalExecution`, `workspaceExecution`, `memberDesktop`, `assistance`) pass. Docker proxy moves to a control-plane Unix socket; Kubernetes splits control and execution namespaces; `host-updates` is disabled by default in multi-tenant mode and enforces a minimum isolation version floor. Amended 2026-12-30 ([ADR-0284](./0284-a-version-check-names-the-failure-it-prevents)): the floor is the first stable release with tenant isolation, `0.1.0` until that release has a number, in place of a `v0.20.0` that no release had reached. Only the deploy agent defines it. `COGNIA_HOST_UPDATES_MIN_ISOLATION_VERSION` can raise it and not lower it. Versions are ordered by SemVer, so `0.1.0-beta.1` is below `0.1.0`, and a version that cannot be read is refused.
4. **Approved operational defaults (Q1–Q3):**
   - **Q1 (Revocation & offline horizon):** `30s` run authorization lease, `10s` renewal cadence, `15m` maximum assistance session (bounded by remaining parent lease). Fresh standing checks with versioned one-use permits serialize with revocation in `collab`.
   - **Q2 (Offboarding retention):** Immediate `quarantined` partition freeze on member removal, `30 days` retention window before irreversible purge (no automatic permanent deletion prior to confirmation), new `membershipEpoch + dataGeneration` on re-entry.
   - **Q3 (Launch capacity & interactive protection):** `1` dedicated cloud desktop and `2` concurrent background tasks per member by default; interactive lane protected (`used + reserved + r <= limit - protected`) with p95 queueing target `<= max(2 * baseline, 2s)`.
5. **Four desktop command groups frozen by policy gate.** All 90 commands across `managed_desktop_*` (56), `remote_desktop_*` (11), `cua_sandbox_*` (20), and `environment_task_shell_*` (3) carry explicit multi-tenant dispositions checked in CI (`protocol/multi-user-desktop-command-policy.json`).
6. **Staged rollout (`P0 -> P4`) across `W0–W8`.** Dangerous combinations are closed immediately (`P0`), followed by org data (`P1`), private execution (`P2`), dedicated member desktops (`P3`), and scoped assistance/sharing (`P4`).

> Amended 2026-12-23 by [ADR-0276](./0276-a-member-desktop-runs-on-the-organizations-own-host-first): the first member desktop provider is the organization Host itself, and it settles with a usage receipt.

> Amended 2026-12-30: a proof for `personalExecution` or `workspaceExecution` covers one image with one agent bundle, and a Host may hold several for a path, one file each. The Host reads them again for every answer, and its catalog lists the combinations a project run can use.

## Consequences

- Single-user personal Hosts (`ADR-0224`) keep their existing local-only experience intact.
- Multi-tenant Hosts refuse startup or fail closed on missing variables, volume ownership conflicts, runtime drift, or missing provider freeze/receipt proofs rather than silently falling back to unsandboxed or local-process execution.
