# First dispatch and adaptive Kubernetes standby

2026-12-19 · [Evidence](../evidence/2026-12-19-sandbox-adaptive-standby.md) · [Previous measurement](../evidence/2026-12-19-sandbox-prewarming-and-resume.md)

## Acceptance plan

1. Preserve the current working tree as the control. Compare zero-delay dispatch, lead time and repeated commands using the same release helper. Count successful verified outputs, child CPU time, residency and failures. Split process startup from fresh bindings in a running host.
2. Exercise a real Kubernetes provider with one, two and four simultaneous requests. Record an empty first burst separately, classify subsequent hits and misses by acquired Pod, time from dispatch through verified output, measure the time to replenish, busy and idle reservations, and verify final cleanup. Repeat in reverse order. Include a short gap where replenishment cannot be assumed. Do not infer cloud WAN or checkout latency from the node.
3. Keep existing configurations at zero or one spare. For an explicit higher bound, learn demand from overlapping eligible starts. Limit speculative work by the preparation semaphore, foreground reserve and every capacity dimension. Stop refilling on pressure or failure. Bound memory, apply expiry and validate the full immutable request and UID for every claim.
4. Drive the actual settings conversion, admission and capacity paths. Cover scope changes, cancellation, expired slots, invalid bounds, failed deletes, concurrent claims and cleanup. Gating requires preserved isolation and no leaked leases. Use real Pod identity and workspace checks as a second oracle.
5. Report costs and regressions including cold starts. Roll back via a cap of one, or clear the TTL to disable standby. Keep opportunistic preparation off critical paths.

## Design basis

[Agent Sandbox performance assessment](https://agent-sandbox.sigs.k8s.io/docs/performance-assessment/) separates allocation and refill traffic. [Knative](https://knative.dev/docs/serving/autoscaling/kpa-specific/) uses a short burst signal and slower stabilization. [Kubernetes HPA](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/) limits scaling rates and retains recent recommendations to damp oscillation. These inform the policy. No cluster controller or CRD installation is required.

## Operating policy

### P0 · Local dispatch

Only the Node OS executor can reserve a blank helper. Start with an empty pool. A new binding with lead time can already launch a dedicated helper. A new binding that immediately runs an eligible command consumes a blank helper when available. Never hand a bound transport to another session, queue an invocation behind a busy transport or run a command to prime the pool. Recompute workspace environment and confinement for each command. The foreground command still launches a fresh shell.

Coalesce requests for blanks in an 8 ms timer after recent successful demand. Limit the callback's spawn loop to a 16 ms budget between attempts, four spares total, one second of history and one second of blank lifetime. Recheck age on acquisition, including after a stalled event loop. A slow eligible command (at least 100 ms) suspends speculation for a second. These are initial local tuning choices for short commands. A single synchronous spawn can exceed the loop budget. The existing bound helper has its own five-second retirement.

Keep the helper environment restricted to discovery paths and host root locations. An explicit upstream proxy file, including an empty variable, requires the native one-shot policy path. Empty helpers have no command, stdin, task workspace or credential payload. Close them on disposal.

### P1 · Remote provisioning

1. Preserve the opt-in Kubernetes TTL of 10–300 seconds. With no TTL there is no standby. The optional `prewarmMaxPods` sets the per-driver ceiling from one to four. Existing configurations retain the ceiling of one. A separate Host has its own budget. A cap of four across three Hosts could therefore reserve twelve Pods.
2. Use the sliding count of eligible arrivals in one second for the same owner, repository, base, branch, project, spec, pinned images, size and isolation/network shape. Hold the recent peak for half the TTL, up to 30 seconds. Bound history to 32 digests. Only a successful start can trigger replenishment. The next sweep reduces surplus and eventually removes all expired stock. Never refill solely because an idle Pod expired.
3. Check the preparation semaphore and ledger for every speculative admission. At most two fills can be active. Reserve a foreground preparation slot. Enforce CPU, memory, storage, volumes and instances where configured. Skip queued work, back off for five seconds on pressure and interrupt pending fills before creating more Pods. For a concrete foreground deficit, enumerate at most 16 subsets of ready spares and prefer a minimum-size feasible set. Already queued demand and provider-reported exhaustion take priority over preserving inventory. Keep the charge through confirmed removal.
4. Preserve the full immutable request comparison after normalizing only runtime identity and expiry. A live UID, labels and readiness must match within one two-second budget. On failure, expire that candidate and take the normal isolated provisioning path. No workspace checkout or agent command runs before handoff. Persistent runtimes, dynamic workspace ports, environment overrides and delegated image credentials stay outside this optimization.
5. Sample successful eligible placements with a boolean `prewarmed`. The numerator is the true count, the denominator is all present booleans. Keep `prewarmTarget` at request time separate from actual inventory. Exclude missing booleans and record failures, provider throttles, charge held through deletion, and time spent waiting separately. A target of zero signals cooldown. Hashes and credentials do not belong in telemetry.

### Deployment decision

Start at one. Try two only on providers with recurring matched bursts, then four only if the measured interval between bursts covers replenishment and the ledger retains headroom. Compare verified first commands including cold starts, hit and miss distributions, queue waits, failed starts, idle Pod-seconds and billed resources. Revert the cap on higher foreground wait, repeatable tail regressions or poor utilization. Disable standby on an identity mismatch or an unconfirmed leak and check remaining owned Pods. Existing running agents must finish through the normal lifecycle. The experiment used a disposable local cluster only, with no production configuration changes.
