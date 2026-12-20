# Recover Kubernetes standby capacity after bursts

2026-12-19 to 2026-12-20 · [Measurements and risk ledger](../evidence/2026-12-19-sandbox-burst-pressure.md) · [Earlier work](2026-12-19-sandbox-cold-start-throughput.md)

## Scope

The previous experiment reduced the time to initialize a Pod. Four concurrent starts could still queue behind two active fills. When a second wave reached eight running Pods in a nine-instance budget, the foreground reserve correctly prevented another fill. Two five-second gaps after confirmed teardown had zero inventory. The old path retried only on a later successful start. Demand history alone cannot recover those empty gaps.

## Priorities and checks

1. **P0, measure from submission.** Extend the ignored live provider test for eight concurrent requests and controlled recurring gaps. Retain permit acquisition, readiness, supervisor release, verified output, held inventory and destruction timing separately. Measure each command and both waves together. Compare immediate and recurring arrivals.
2. **P0, recover a missed opportunity.** A successful eligible start with a recent same-scope peak of at least two may leave one short-lived retry when the spare ledger admission fails. The retry holds no lease, prepare permit or strong backend reference. Wake on a tracked instance leaving the ledger after confirmed removal and durable cleanup. Coalesce releases over 250 ms, then check the original demand window and every admission gate again. No periodic wakeup. The quiet interval is a local tuning choice, tested against zero-gap arrivals.
3. **P0, preserve priority.** New eligible demand, replacement, shutdown, draining, provider pressure or expiration cancels the signal. Check the signal again under the policy lock. A resumed batch or its continuation cannot recursively queue another retry. Saturation, occupied slots or queued demand skip work. In the first study the two-fill ceiling, four preparation permits, one free foreground permit, configured foreground capacity reserve, namespace, TTL and lease ownership rules remain unchanged.
4. **P1, verify pressure and isolation.** Use the same binaries, images, resource limits and fixtures for control and candidate. Exercise CPU contention, memory residency plus enforced reclaim and both combined. Check exact request and UID validation, cross-scope rejection, no duplicate Pod or release, read-only bundle, no service account token, blocked egress with positive control, expiry, cancellation and confirmed cleanup.
5. **P1, evaluate cost.** Report hit count, queue and command tails, wave completion, active and unused Pod time, CPU cost, peak working memory, node pressure and OOM events. A scheduling change that moves work into an idle period can improve latency and increase Pod-seconds. Preserve both outcomes.

## Practice and rollout

[Agent Sandbox performance guidance](https://agent-sandbox.sigs.k8s.io/docs/performance-assessment/) exposes separate controls for refill rate and replenishment delay. This Host already caps parallel fills and validates foreground headroom atomically. Add a capacity signal where the successful start previously lost the opportunity. The [Tokio watch receiver](https://docs.rs/tokio/latest/tokio/sync/watch/struct.Receiver.html) coalesces events and stops on sender closure. [Linux cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) distinguishes a high threshold from a hard limit. [PSI](https://docs.kernel.org/accounting/psi.html) measures stalled time. Neither is equivalent to a [Kubernetes node eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/).

Keep existing opt-in controls. Start with a single upgraded Host, compare by provider and demand shape, and watch for a higher queue tail, idle Pod cost or pressure signals. Roll back adaptive refills by setting prewarmMaxPods to one, or clear prewarmSecs to turn off standby and restart. No new permission, image, credentials, or cluster-wide setting is needed for this change.

## P2 · Make preparation concurrency explicit

The first experiment missed its primary P95 goal. In the default four-permit path a hit sometimes spent more than three seconds waiting to be admitted. Set a separate evaluation criterion before testing eight permits. Compare identical recovery binaries with the override absent and set to 8. Require a 15% or larger P95 improvement in either verified completion or permit wait for recurring eight-wide traffic, combining normal and mixed pressure within each order. Keep the per-result Pod CPU increase below 20% for this target. Verify every UID, stop and isolation probe. Also inspect continuous arrivals and a tighter nine-instance budget.

The per-provider Kubernetes setting `maxConcurrentPrepares` is an optional integer from **3 to 8**. A finishing foreground preparation can still own a permit when it asks for a refill. The first proposed lower bound of two left no room to fill while preserving a free permit. The failing foreground test reproduced zero prepared Pods. Three supports all three roles. The settings editor rejects smaller values, round-trips an override independently of standby, and removes the override when cleared. No change to Docker or E2B settings.

```mermaid
flowchart LR
  UI[Kubernetes provider settings] --> V[Validate optional limit]
  V --> S[Driver semaphore, default 4]
  S --> F[Foreground prepare]
  F --> H{Verified eligible standby}
  H -->|yes| C[Claim once]
  H -->|no| L[Ledger admission and provision]
  C --> G[Supervisor gate]
  L --> G
  G -->|eligible success| B[Try spare admission]
  B -->|headroom| P[At most two concurrent fills]
  B -->|burst lacks capacity| T[One release signal]
  T -->|quiet, current, unblocked| B
```

The release path cannot re-arm itself. Scope and identity checks apply on every claim. A signal is local to one driver, so a newer eligible burst from a different scope can supersede it. A provider-specific stop cancels the signal before waiting for runner shutdown. The router visits backends sequentially, so other backends can still be active until their own stop begins.

The preparation setting applies to all preparations on this provider in a Host process. It changes neither the resource ledger nor the number of permitted running sandboxes. Multiple Hosts have independent semaphores. API-server queuing and rejection may still occur under [Kubernetes API Priority and Fairness](https://kubernetes.io/docs/concepts/cluster-administration/flow-control/). This experiment changes no cluster configuration.

For providers with sustained eight-wide queues and demonstrated resource headroom, test the higher value on a single Host first. Use **Settings → Compute sandboxes → Kubernetes → Concurrent preparations** or the corresponding provider settings field. Reload the driver by restarting the Host. Keep four where tight capacity, checkout traffic or other tenants dominate. In the tight nine-instance test, raising the limit to eight reduced the initial queue but displaced ready inventory and increased verified P95. Check for this in the live canary before expanding. Compare tail latency, P99/max, time to first verified output, rejected starts, admission wait, unclaimed Pods, control-plane errors and CPU/memory per command. Evaluate normal and pressure windows separately. Stop on isolation failures, capacity leaks, repeated latency regressions, OOM or materially higher resource use. Clear the field and restart to restore the default. No automatic enlargement of a user's limits.

The test-only switch `COGNIA_LIVE_PREPARES=8` sets the same provider field through the live test. Unset it to return to four. Keep it separate from `COGNIA_LIVE_WIDTH`, the number of concurrent callers.
