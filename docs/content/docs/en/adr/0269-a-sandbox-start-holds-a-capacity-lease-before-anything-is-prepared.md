---
title: "0269 — A sandbox start holds a capacity lease before anything is prepared"
description: "Today a sandbox start is admitted by counters that know nothing about CPU, memory or disk. It learns that a provider is full only when it tries to provision, as a fault that may fall back to the unsandboxed path. Every provider member gets a capacity ledger. A start takes a lease for its admitted size class before any image, bundle or instance is prepared. When the ledger is full, the start waits in a visible, cancellable queue. The lease is released only when the runtime is confirmed gone. A person's start keeps a reserved share and goes first (ADR-0248); derived starts share the rest fairly across owners. Capacity is never a reason to fall back. One receipt per run states the effective limits, the wait, peak usage, the exit reason and what survives."
---

# ADR 0269 — A sandbox start holds a capacity lease before anything is prepared

**Status:** Accepted, implemented (2026-12-13): plan slices C1–C8 and the fake-provider part of C9; real-environment acceptance (C9) is pending.
**Date:** 2026-12-12

**Related:**
- [ADR-0182](./0182-a-project-names-the-image-it-runs-in) and [ADR-0183](./0183-the-agent-is-brought-to-the-image): size classes, admission and the agent bundle. The admitted size class becomes the lease's request.
- [ADR-0221](./0221-a-remote-sandbox-is-a-provider-behind-the-same-seam): provider members, `auto` placement and the fault rule. This ADR changes what a full provider means for both.
- [ADR-0248](./0248-a-person-is-never-queued-behind-automated-work): the person/derived origin, the reserved permit and the two-band queue. A ledger is one more limiter under that ADR.
- [ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so): stop proof. A lease is released on the same proof, never on a delete request.
- [ADR-0253](./0253-a-members-standing-reaches-the-host-and-every-partition-effect-answers-to-it): the partition that owns a run, which is the unit of fair sharing.
- [ADR-0259](./0259-a-journey-is-judged-by-its-field-slo-and-capacity-by-an-open-arrival-rate): capacity is sized from measured arrival rates. The receipts here are its input.

**Evidence:** `docs/evidence/2026-12-11-container-scheduling-resource-agent-gap-audit.md`, items F2 and F7, and the order its adversarial review set. That order asked for three steps. First the lifecycle fixes (F3, F8–F14: commits `9a0298e178`, `d2ef7af72c`). Then effective resources (F4, F6: `fd73310a86`, `05ae75593d`, `88232cd8d0`). Then capacity. The first two have landed, so this ADR is the third step. Code facts below were read on `dev` at `9ffad9506b`.

## Context

### Three admission layers, none of them about resources

A sandbox start passes three gates, and each counts something different:

- **Task level.** The execution broker (`lib/execution/broker.ts`) is a weighted semaphore over AI turns. The scheduler (`lib/scheduler/concurrency-limit.ts`) caps concurrent executions. The durable team scheduler (`packages/agent-orchestration/src/fair-scheduler.ts`) caps dispatches with priority and aging. None of them knows what image, CPU, memory or disk a start needs.
- **Provider choice.** `chooseSandboxTarget` (`lib/sandbox/sandbox-target.ts`) picks the local driver when it attests the spec's minimum tier. Otherwise it picks the default remote provider when that one does. It reads reachability and tiers. It does not read `ProviderView.usage`, which the Host already serves.
- **The driver.** A remote member checks `instances.len() >= max_concurrent`. It then waits up to `CAPACITY_WAIT` for a semaphore permit (`remote_slot` in `crates/cognia-sandbox-pool/src/docker/remote_prep.rs`). The local Docker driver allows four concurrent preparations and applies the size class to each container. It keeps no budget across containers against what the Host actually has.

### What goes wrong

- **Late failure.** Every task-level gate can admit a start. The start then waits for an image pull and a bundle, and only afterwards learns that the provider is full. `sandbox_provider_capacity` is a fault. Under ADR-0221's fault rule, a single-tenant Host whose isolation is not mandatory then runs the agent on the existing, unsandboxed path. A busy provider silently changes where code runs.
- **Counts, not resources.** `maxConcurrent` counts the instances this Host process tracks. A persistent runtime serves several sessions, so one instance can carry any number of agents. Two Hosts configured against the same provider each believe they own all of it.
- **No room for a person.** Automation can fill every instance. ADR-0248 reserved a permit per task-level limiter. The driver's own limit has no origin, so a person's interactive start can still be the one that fails.
- **Nothing to size from.** Placement receipts name the size class. Since F4 they also say whether the root disk cap is enforced. No receipt states how long a start waited or how much memory or CPU it actually used. None says why the run exited (OOM, eviction, deadline, idle reclaim, stop) or what survived it.
- **Each backend keeps a different subset.** Remote Kubernetes keeps the workspace in an `emptyDir`. E2B pauses. Docker keeps a stopped container. Agent protocols resume sessions. Each of these keeps different state, and no receipt says which.

### What mature schedulers do

- **Kubernetes** places on *requests* and enforces *limits*, with a `ResourceQuota` per namespace ([resource management](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/), [quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)).
- **Kueue** reserves quota before a workload starts and keeps unadmitted workloads queued with a reason. It orders queues by fair sharing of usage ([admission](https://kueue.sigs.k8s.io/docs/concepts/admission/), [admission fair sharing](https://kueue.sigs.k8s.io/docs/concepts/admission_fair_sharing/)). Plain Pods can be held with `schedulingGates` until they are admitted ([plain pods](https://kueue.sigs.k8s.io/docs/tasks/run/plain_pods/)).
- **Modal** reports a sandbox's requested and limit CPU and memory, the measured usage and the exit reason. It keeps idle and maximum lifetimes separate ([resources](https://modal.com/docs/guide/sandbox-resources), [lifecycle](https://modal.com/docs/guide/sandboxes)).

## Decision

### 1. Every provider member has a capacity ledger

Each member of the Host's provider set (`ProviderSet`, including the local driver) owns one ledger. The ledger holds a **budget** per dimension and the **leases** charged against it.

- **Dimensions:** CPU millicores, memory MiB, ephemeral storage MiB, workspace volume MiB, instances, and sessions per persistent runtime. The first four are fields a size class already carries (`cpu_millis`, `memory_mib`, `ephemeral_storage_mib`, `volume_mib`). The last two are counts.
- **Local driver budget:** read from the daemon (`NCPU` and `MemTotal` from `/info`), minus a Host reserve. The deployment config can override it. Disk counts only when the driver enforces it (`StorageQuota::Enforced`, F4). Otherwise the dimension is reported as unbudgeted, not as free.
- **Remote budget:** the member's configured limits. These gain optional CPU, memory and storage totals next to `maxConcurrent`. A provider's own quota refusal (a Kubernetes `exceeded quota` 403, an E2B concurrency limit) marks that dimension as full. It is not a fault.
- **Sessions:** a persistent runtime gets a `maxSessions` limit. Joining the runtime takes a session lease against it, not a new instance lease.

The ledger replaces the count check and the semaphore in `remote_slot`. It also gives the local driver the cross-container budget it lacks. The preparation throttle (four concurrent preparations) stays as a separate, short-lived limit.

### 2. A start takes its lease before anything is prepared

The lease is taken when the pool accepts a placed spawn. That is **before** the image is resolved, the bundle staged or an instance provisioned. The lease's request is the admitted size class. Its id is the placement's operation id, so a retry of the same start finds the same lease instead of charging twice. A start that ends before it runs (refusal, cancel, preparation failure) releases its lease at once.

A lease is released only when the runtime is **confirmed gone**, on the same proof ADR-0244 and F12 require. Examples:

- a deleted Kubernetes Pod whose termination was observed;
- a Docker container whose removal returned;
- an E2B sandbox the API reports as killed.

A delete that was only requested keeps its lease. An instance adopted after a Host restart takes its lease before anything restarts it, as `remote_slot` already does for tracked instances.

### 3. A full ledger is a visible, cancellable wait, never a fallback

When the request does not fit, the start **waits** in the member's queue. It reports `waiting_for_capacity` with the member, the dimension that does not fit and its position. The wait can be cancelled through the normal stop path, which never takes a permit (ADR-0248 rule 1). After the queue deadline, the start is refused with `sandbox_capacity_timeout`. That is a refusal, not a fault.

Capacity is removed from the fault rule. `sandbox_provider_capacity` no longer exists as a fault, so a full provider can never send an agent to the unsandboxed path. Only infrastructure faults keep ADR-0221's fallback behaviour: an unreachable daemon, or a provider API error that is not about quota.

### 4. A person keeps a reserved share and goes first

The placement carries the start's ADR-0248 origin (`person` or `derived`). The door that admitted the work sets it, and the Host stamps it with the admission decision, so a client cannot claim it. A placement without one is `derived`. ADR-0248 is still Proposed, so the origin does not reach the task-level limiters yet; the sandbox doors set it first, using the same two values as the steer queue (`types/execution/origin.ts`).

- **Who may declare it (decided 2026-12-12).** The doors run in clients: the desktop's renderer, a person's brain on a multi-user Host, a Host's own brain. Admission knows only the caller, and one person's brain runs that person's chat and their automations alike, so the origin travels with the start request (`origin` beside `config`) and the Host takes it only from code it ships itself. That is a person's brain on a multi-user Host, and any caller on a single-user Host, whose one person can only reorder their own work. A device on a multi-user Host that declares one is refused with `placement_origin_client_supplied`, as is anyone who writes an origin or an owner on the placement. The Host stamps the origin, and with an admission the admitted person as the owner.

- **Turns and team runs carry it too.** A turn on a Host's run plane (`external_agent_run_turn`: a paired device's composer, an IM answer, a teammate) states its origin beside the prompt, and the run service holds the agent as the person's until the run settles, so whatever start the mount or a respawn makes is theirs. Only a single-user Host serves that plane, so the rule above takes the caller's word. A Squad run takes `person` from the surface a person named it on (a console Start, a person's chat send, an issue run from the tracker) and each teammate start inherits it. The origin rides the launch, not the run's frozen authority, so a retry or a recovery is derived.

- **Reserved share.** Each ledger keeps enough capacity for one person start of the largest size class the member admits. This is configurable per member. Derived starts cannot take it. A member too small to keep the share reserves nothing, and only the ordering rule applies. ADR-0248 rule 3 does the same for a limit of one.
- **Order.** A queued person start is admitted before any queued derived start.
- **Fairness among derived work.** Derived starts are ordered by their owner's current share of the ledger, lowest first, with arrival order breaking ties. The owner is the ADR-0253 partition: a member on a multi-user Host, the person on a personal one. With a single owner this is FIFO.

Admission never preempts a running lease. A person's start waits at most until one lease of the right size is released.

### 5. `auto` may choose another authorized member; a named member never changes

`chooseSandboxTarget` reads each member's ledger view. Under `auto`, the candidates stay the two ADR-0221 already allows: the local driver and the default remote provider, each only if it attests the spec's minimum tier. When both qualify, it prefers the one whose ledger fits the request now. When neither fits, it queues on the one ADR-0221 would have picked. A project that names a member (`local` or `provider`) always queues on that member. No start moves to a member of a lower tier, or to a member `auto` was never allowed to use, to avoid a wait.

"Fits now" is the ledger's own admission rule, read from the member's `capacity` view (`startFitsNow` in `lib/sandbox/sandbox-target.ts`). The request is one instance of the spec's size class, priced from the catalog, in the band the start's person hold puts it in. The check is conservative: any start already waiting that it could queue behind counts as no room. A member that reports no ledger (its budget could not be read, or an older Host) is not known to fit, so it is never preferred for room.

### 6. Several Hosts sharing one provider: explicit shares first

A ledger is local to the Host that owns it. When several Hosts use one provider, each Host's configured limits are **its share**. The operator sizes the shares so they sum to no more than the provider holds. If the sum is wrong, the provider's quota refusal (decision 1) turns it into a wait, not a late fault.

A shared lease store across Hosts is deferred. The candidates are Kueue in front of Plain Pods with scheduling gates, or a lease table on the collaboration server. It waits until the receipts of decision 7 show sustained skew between Hosts. Adopting Kueue first needs the Kubernetes driver to keep separate deadlines for "queued (gated)", "scheduled" and "running". Today `wait_ready` counts a pending Pod against the start deadline and deletes it on timeout.

### 7. One receipt per run states what it got and what happened

Every sandboxed run ends with one receipt on its lease. The receipt is reported through the event sink. A sandbox outlives the turn that started it, so the receipt is stored in its own table, by the agent and the run whose turn started the sandbox, not as one of the run's events:

- **Effective limits** per dimension: what was requested, what was applied, and whether the driver enforces it. This extends the F4 disk shape to every dimension.
- **Wait:** the queue time, the dimension it waited on, and the origin band.
- **Start:** cold or warm (new instance, a persistent runtime that was running, one restarted after it stopped, a resumed snapshot), and the preparation time.
- **Usage:** peak memory and cumulative CPU time, where the driver can read them. Docker's stats API gives cumulative CPU (`cpu_usage.total_usage`). On cgroup v1 it gives the cgroup's own peak (`max_usage`), an exact reading. On cgroup v2 it gives no peak, so peak memory is the highest sampled usage less reclaimable page cache, labelled as sampled. The container cgroup's `memory.peak` is not read: the cgroup is gone once the container stops, and a Host that runs in a container or behind a VM cannot reach it at all. A session on a persistent runtime shares its container with other sessions, so its usage is marked unavailable. Kubernetes (metrics API, when installed) and E2B (its sandbox metrics) give samples only, labelled the same way. Elsewhere the value is marked unavailable.
- **Exit reason:** one of `completed`, `stopped`, `oom_killed`, `evicted`, `deadline`, `idle_reclaimed` or `provider_lost`, with the driver's raw detail. An end the provider names (a Kubernetes eviction or `activeDeadlineSeconds`, an E2B `kill_reason`) comes before the process's own exit. A sandbox the provider says no longer exists is `provider_lost`. A driver that keeps no record of how a run ended names no cause.
- **What survives:** whether files, the agent session and running processes can be recovered, as the driver can really do it. The sources are a stopped Docker container, an E2B pause, a Kubernetes `emptyDir` (lost with the Pod) and protocol resume.

## Consequences

- A busy provider makes a start wait with a reason. It no longer fails after preparation or moves the agent to an unsandboxed path. Single-tenant Hosts that relied on the capacity fallback now wait, and the deadline keeps that wait finite.
- Derived throughput drops by the reserved share on each member.
- Every driver must report confirmed removal. A driver that cannot (an unreachable Kubernetes node) holds the lease until it can. That is the safe direction: capacity looks smaller than it is, never larger.
- The receipts give ADR-0259 the queue times, peak usage and OOM and eviction rates it needs to size budgets and to decide on a cluster-level queue.

## Verification

- **Ledger property tests:**
  - No admitted set ever exceeds the budget in any dimension.
  - A cancelled or failed start always releases its lease.
  - A retried operation id is charged once.
  - Derived work never takes the reserved share.
  - A person start is admitted before every queued derived start.
- **Two owners and two Hosts against one fake provider:** derived starts are ordered fairly by share, provider quota refusals become waits, and the explicit shares hold.
- **Fault-rule tests:** a full member never produces a fallback placement. An unreachable member still follows ADR-0221.
- **Release only on confirmed removal:** a Kubernetes delete whose Pod is still terminating keeps its lease (the F12 fake).
- **Real environments:**
  - A Docker Host filled by derived starts still admits a person's start within one lease release.
  - OOM and eviction exit reasons appear on receipts on Docker, Kubernetes and E2B.

## Implementation

Plan: `docs/plans/2026-12-12-sandbox-capacity-leases.md`.
