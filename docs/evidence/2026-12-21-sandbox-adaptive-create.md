# Evidence ledger · Kubernetes sandbox creation under resource pressure

- Status: verifying
- Lane: deep
- Created: 2026-12-21
- Updated: 2026-12-21
- Related: [Permit fairness and the remaining pressure regressions](2026-12-20-sandbox-permit-fairness.md)

## Original request

Use Pod startup time, CPU quota throttling and memory pressure to control creation concurrency. Improve empty-pool bursts, end-to-end P95 and peak memory. Test multiple nodes, quota boundaries, burst load, resource consumption, tenant isolation and regressions.

## Deployment decision

Keep the external pressure feed opt-in. The Host uses readiness and in-flight age automatically in elastic pools. Setting `COGNIA_SANDBOX_PRESSURE_FILE` adds CPU and memory feedback. The experiment compares the previous scheduler with the complete candidate. It cannot isolate the effect of a single input.

The verified P95 under combined pressure fell 5.1% overall, but the reverse order got slower and peak Pod memory rose 11.2%. The four-owner, 2048 MiB case improved by 506 ms. The two-owner, 17-instance case regressed by 17 ms and its permit P95 rose by 265 ms. The Host's own verified P95 was nearly flat at 2,154 → 2,161 ms. Changes in independent verification timing, relative worker load and the mix of requests can shift the observed tail. The results do not establish a repeatable latency win.

Do not widen deployment on this evidence. The next comparison should separate the file input from the scheduling changes on identical physical workers, retain per-owner hit counts and verify the complete tool image. Lowering the global worker limit again risks the cold-start and starvation regressions observed in the first pilot.

## Knowledge

| ID  | Statement                                                                                                      | State        | Basis                                                                                            | Depends on |
| --- | -------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------ | ---------- |
| G1  | Preserve single-use identities, capacity, isolation and cancellation                                           | Agreed       | ADR-0221 and ADR-0269                                                                            | —          |
| O1  | Released capacity could double the fill window even with two unfinished 2.6 s starts                           | Verified     | Paused-clock test observed four workers instead of two                                           | G1         |
| O2  | A reduced window stranded two other scopes after the last capacity release                                     | Verified     | Four scopes and both completion orders, two of four filled before the fix                        | G1         |
| O3  | The initial 31 ms stagger had no latency measurement behind it                                                 | Verified     | Empty-pool test and first pilot                                                                  | O1         |
| O4  | Waiting for deletion after giving up on a matching Pod can add five seconds                                    | Verified     | Second trial, four owners, round 3, 2048 MiB. Watch and capacity receipt agree                   | G1         |
| O5  | A Kubernetes exec returned no usable exit code in one interrupted trial                                        | Verified     | The release error and independent health probe were recorded, underlying transport cause unknown | G1         |
| H1  | Staging starts only with corroborating feedback can improve total latency without moving cost to another stage | Hypothesized | O1 and O3                                                                                        | O1         |

## Problem frame

The existing foreground semaphore limits preparations. Capacity leases account for each instance and its resource vector. A matching fill can already have both. A slower recovery can protect scarce CPU and memory, but missing the next burst can force a second create, or even a synchronous deletion before admission. Separate the time spent in admission, creation, supervisor release and external verification. Measure both pools from the same empty state.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                                              |
| ------------ | ------ | ---------------------------------------------------------------------------------------- |
| scale        | medium | Two worker kernels, four owners and up to sixteen overlapping commands                   |
| technical    | high   | CPU periods, memory reclaim, readiness latency, release events and cancellation interact |
| coupling     | high   | Foreground permits, quota, matching fills and identity checks                            |
| requirement  | high   | Lower tails, stable cold starts and bounded memory may conflict                          |
| verification | high   | Matched workloads, both orders, worker traces and real negative controls                 |
| risk         | high   | Starvation, duplicate release, stale measurements and scope leakage                      |

## Risks

| ID  | Risk (impact)                                                | Severity | Source | Claim                                                                    | Refuted by                                                                 |
| --- | ------------------------------------------------------------ | -------- | ------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| R1  | Recovery monopolizes permits or starves peers                | high     | O1, O2 | Charge each worker and wake only peers with a confirmed release          | A missing owner, quota overshoot or post-drain fill                        |
| R2  | Stale or unrelated pressure delays foreground work           | high     | O3     | Validate scope, age and deltas and require measured latency for the ramp | Misapplied file, blind first-wave delay or blocked reader                  |
| R3  | A lower admission P95 hides longer total time or more memory | high     | H1, O4 | Compare through verified supervisor health and simultaneous Pod charges  | Worse cold P95, aggregate latency or resource guard                        |
| R4  | Unconfirmed release or cross-scope execution                 | high     | G1, O5 | Keep the original timeout and require runtime identity after release     | An explicit error treated as success, credential, workspace or egress leak |

## Verification obligations

| ID  | Risk | Method                                       | Independence | Evidence                              | Coverage                                                               | Status |
| --- | ---- | -------------------------------------------- | ------------ | ------------------------------------- | ---------------------------------------------------------------------- | ------ |
| V1  | R1   | Paused-clock counterexamples and code review | subagent     | Rust tests and read-only review       | Overdue workers, release order, quota, progress and cancellation       | passed |
| V2  | R2   | File, counter, cold-wave and freshness tests | tool         | Node tests, CLI replay and Rust suite | Wrong provider, timestamp, reset, worker change, file bounds, recovery | passed |
| V3  | R3   | Paired control and candidate tests           | real-env     | Results below                         | Seven workloads and per-UID cgroups                                    | passed |
| V4  | R4   | Live witness and negative controls           | real-env     | Isolation results below               | Workspace, network, release identity, stage seals and cleanup          | passed |

## Decisions

| ID  | Date       | Decision                                                              | Action     | Based on | Reversal trigger                                            |
| --- | ---------- | --------------------------------------------------------------------- | ---------- | -------- | ----------------------------------------------------------- |
| D1  | 2026-12-21 | Keep the same FIFO, capacity ledger and foreground reserve            | implement  | G1, O1   | Overcommit or starvation                                    |
| D2  | 2026-12-21 | Gate recovery by elapsed and observed readiness, retain peer progress | implement  | O1, O2   | A stranded owner or unnecessary serialization               |
| D3  | 2026-12-21 | Withdraw the blind cold-start delay                                   | implement  | O3       | First wave delayed despite no timing history                |
| D4  | 2026-12-21 | Extend only a yielded match under pressure and bound the marker retry | implement  | O4, O5   | Duplicate execution, lost verification or exceeded deadline |
| D5  | 2026-12-21 | Compare both orders on pinned images before wider use                 | experiment | H1       | A missed latency, cost or isolation guard                   |

## Residual risks

| ID  | Residual                          | From | Why still open                                                                                                              | Next action                                                                          | Status |
| --- | --------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------ |
| X1  | External validity                 | R3   | Three VMs share one Apple host and I/O subsystem. The full image comparison was interrupted                                 | Replay on independent physical machines with production traffic and the full image   | open   |
| X2  | Signal attribution                | R2   | The load generator cgroups are observable competing tenants. A production worker needs equivalent monitored workload groups | Validate signal coverage with the worker operator before enabling the file           | open   |
| X3  | Rare failure probability          | R4   | The missing exit code was observed but its transport cause is unknown                                                       | Track ambiguous exits separately from explicit release failures                      | open   |
| X4  | Cold-start and memory regressions | R3   | The cold supplement and simultaneous peak missed their guards                                                               | Keep the external feed disabled by default and capture API timing during repeat runs | open   |

## Outcome

| ID  | Signal                                          | How / when measured                                     | Result                                                                 | Status  |
| --- | ----------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------- | ------- |
| M1  | Combined-pressure verified P95                  | Reduce by 5% or more with both orders favorable         | 2646 → 2511 ms, AB 2642 → 2345, BA 2649 → 2666                         | not-met |
| M2  | Combined-pressure first wave in the main matrix | Lower verified P95                                      | 2672 → 2648 ms                                                         | met     |
| M3  | Peak memory                                     | Reduce the largest simultaneous combined Pod charge     | 22.75 → 25.3 MiB                                                       | not-met |
| M4  | Median and hits                                 | Within 5% of the baseline median and retain hits        | 1723 → 1618 ms and 53 → 59 hits                                        | met     |
| M5  | Over seven seconds                              | No combined-pressure requests over 7 s                  | 0 → 0                                                                  | met     |
| M6  | Identity and deletion                           | Live command UIDs, owner, network and filesystem probes | 16 distinct sandbox UIDs passed negative probes with positive controls | met     |
| M7  | Empty-pool supplement                           | Lower verified P95 across 24 fresh processes            | 3257 → 5739 ms                                                         | not-met |

## Implementation and operational boundaries

1. Start with the existing provider-scoped pool. Successful foreground and standby provisioning update a moving average with weight 1/4 on the latest observation. Discard observations older than 30 seconds. The timer excludes permit wait, release and subsequent supervisor checks. Failed attempts use existing cleanup and backoff. The age of active fills captures work that has not returned a sample yet.
2. The [worker profile command](../../deploy/k8s/sandbox-node-profile.mjs) compares synchronized cgroup v2 samples. CPU pressure needs at least five periods and at least one quarter throttled. Memory pressure requires a high event or at least 1% time stalled on the busiest worker. Inputs are cumulative on the monitor and deltas on the Host. The [operator procedure](../../deploy/k8s/README.md#feed-worker-pressure-to-the-sandbox-host) describes publication, privileges and rollback. This is an optional operator feed. The Host does not scrape Nodes.
3. In an elastic pool, cap release recovery at two workers for outstanding work at least 2.5 s old, an average of at least 2.5 s, or an absent or at least 2 s average under pressure. Preserve the normal foreground reserve. Under memory pressure or CPU pressure with poor readiness, limit outstanding work per scope during foreground preparation. Allow already-released peers to use workers that finish later.
4. With both signals present and a recent average over one second, group surplus starts beyond the first four over a short interval of 1/64 of observed time, bounded to 15–50 ms. A fresh pool incurs no timer. This limits the launch rate inside a burst. It does not guarantee a new cap on all in-flight Pods. No second queue is introduced.
5. When saturated, a claimant that returns its permit while waiting for a matching worker can spend up to 1.75 s under pressure within the original two-second claim budget. Ownership, FIFO reacquisition, UID-guarded removal and runtime identity checks still apply. For an unknown Kubernetes exit code, repeat only the [idempotent start marker](../../crates/cognia-sandboxd/src/start_gate.rs) once under the same deadline. Known failures remain terminal.

## Sources and design choices

- [Envoy adaptive concurrency](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter.html) motivates using measured latency and retaining spare capacity. These thresholds are local engineering choices. A sandbox creation is too expensive to use disposable probe requests for estimating idle RTT.
- [Linux cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) distinguishes CPU bandwidth enforcement and memory high events. A high event alone does not prove a node-wide shortage. [Linux PSI](https://docs.kernel.org/accounting/psi.html) describes stalled time, including the cumulative microsecond counters used here.
- [Kubernetes node-pressure eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/) remains a separate kubelet responsibility. No scheduler feedback grants extra quota or replaces eviction policy.

## Experiment history

These results are from distinct runs. No sample from a discarded build is used in the final paired estimates.

- The initial large-VM attempt assembled an ARM64 bundle with 22 CLI smoke checks and three verified stage markers. Its only complete combined-pressure arm was the 48-command control. Median and P95 were 1,352 and 1,889 ms. The host restarted before the candidate completed. No comparison or full-bundle improvement claim is possible.
- The first reduced-image pilot tested two pressure scenarios with 192 commands per build. Blind initial pacing and a universal two-fill ceiling reduced sampled peak from 23.36 to 20.72 MiB, but cold P95 rose from 1,847 to 2,767 ms. Four-scope P95 rose from 1,963 to 2,742 ms. This variant was rejected.
- The next build reopened recovery on fast readiness. Combined P95 fell from 2,501 to 2,166 ms, cold P95 from 2,696 to 2,219 ms and permit P95 from 301 to 172 ms, with 57 hits on either side. Peak memory still rose from 22.49 to 25.02 MiB. One completed candidate request took 7,602 ms. A matching blank was scheduled at 9.436 s, reached Running at 10.903 s and was deleted at 15.857 s. The replacement started at 15.857 s. The receipt recorded a 5,070 ms capacity wait. A separate aborted run lost the exit code for release-start. Ten test Pods needed explicit disposal. Both issues have targeted regression tests.
- The first run of the final binaries completed 12 trials before disk pressure disrupted both workers. The two combined conditions had 192 commands per arm. Permit P95 improved from 568 to 294 ms, hits rose from 46 to 57 and counts above 7 s fell from two to zero. However, verified P95 rose from 2,689 to 2,965 ms and cold P95 from 2,323 to 3,331 ms. The four-scope cold maximum reached 3,384 ms. The worker cgroups were lost when the two workers failed during the next memory trial. Both workers were stopped before clearing the four outstanding test Pods. This data is separate in the interrupted run folder. It demonstrates sensitivity to host load.
- After both workers rebooted and rejoined, the entire matrix restarted. Raw cgroups were streamed to the Host, the 256 MiB read target used sparse allocation on both workers and the binaries stayed unchanged. The control plane remained on its own VM. The later clock and file-injection edits affect tests only. The operational guidance and a comment were also clarified after the run.

- A second disk exhaustion interrupted the reverse four-scope control after telemetry streaming started. The trace of the completed two-scope block was preserved. It covered 192/192 commands and matching Pod samples. The other three completed arms and partial control of the broken block remain separate in the disk folder. One discarded candidate arm had a 7,717 ms request including 5,067 ms of capacity wait. The matching spare took 1,655 ms from first event to Running. The earlier failure underlines the sensitivity of a fixed waiting budget.
- The remaining blocks ran on new sparse copies of the same ARM64 system image after the worker disks were replaced. Both workers were rejoined and preloaded again. No worker replacement occurred within a retained four-run block. The control plane remained available. It recorded a disk I/O warning during the preceding failure and its K3s database was on tmpfs. Compare each pair within its own block. Do not treat the two-scope and four-scope difference as a clean causal estimate of changing quota alone.

## Measurement contract

Three separate ARM64 Linux VMs with distinct boot IDs share one physical Apple host. The tainted control plane has three vCPUs and 3 GiB, each worker four vCPUs and 4 GiB. Ubuntu 24.04.4, Linux 6.8.0-117-generic, K3s v1.35.0+k3s1, containerd 2.1.5-k3s1. The local namespace is sandbox-bench. Neither kubeconfig nor node credentials are in the evidence bundle.

Both binaries run the live single-use standby path. Their SHA-256 prefixes are `f291536f30f320a0` for the prior scheduler and `1a360bafab042f55` for the final build. The workload uses real sandboxd, the pinned ARM64 Codex CLI 0.178.0, a BusyBox sandbox and a read-only image volume with the three installed stage seals. The volume digest is `sha256:3828eae9c3ff0e9004609689b20e0c4d804bbe51c577c1bb849a22c52dc7526f`. Each worker pulled the same pinned images. Cold means a fresh process and empty standby pool with cached layers. No external model requests, cold registry pulls or paid inference are measured.

Each condition runs in control, candidate, candidate, control order. Each process drives six waves in three pairs, zero intentional gap, retaining the first wave while issuing the second. Eight preparation permits, four single-use standby slots, 120 s pool TTL, 150 mCPU and 128 MiB per Pod. Quotas are applied by the production sandbox ledger. They are not Kubernetes namespace ResourceQuota objects. The CPU and memory variants each reduce effective capacity to 16 Pods. The pressure service on each worker is separately bounded to 260% CPU, memory.high 1,200 MiB, memory.max 1,408 MiB and zero swap. CPU pressure uses four runnable processes. Memory pressure touches 1,130 MiB of anonymous memory plus repeated reads across 256 MiB. The feed uses actual pressure service counter deltas. These counters describe the interfering workload. Pod counters and worker availability are measured independently.

Primary outcome was predeclared as nearest-rank pooled end-to-end P95 across both combined-pressure conditions at width eight. Require at least 5% reduction with both orders favorable. Flag increases above 5% in median or peak memory, and flag hit loss. These are regression checks on this sample. There are two independent processes per build per condition, with correlated commands within waves. A pooled P95 is not a confidence interval. The two schedules differ in which requests can hit a warm Pod.

- Permit time includes the first FIFO wait and any reacquisition. Host time ends at supervisor health validated against the expected runtime key. Verified time includes the additional independent `kubectl exec` health check. Neither includes cleanup after the wave. The feedback timer uses provider provisioning time. Observed Pod startup measures watch arrival from the first event to Running and is subject to watch delivery jitter.
- Each UID has a 50 ms cgroup sampling target. Peak memory sums the latest simultaneous `memory.current` charges on the two workers, only pairing samples at most 150 ms apart. It includes speculative Pods. Shorter spikes can be missed. CPU per verified command sums each Pod’s last observed cumulative usage, including speculative work. It excludes kubelet, containerd, pressure generators and client probes outside the Pod. Node busy time includes other processes. Worker availability is the lowest sampled MemAvailable on any worker at 0.5 s cadence. Worker PSI is the mean of the two worker stall rates. Generator CPU throttling and sandbox Pod CPU throttling are separate quantities.

## Paired results

Cells show control → candidate. Latencies are milliseconds. Rows marked pooled include the same requests as their constituent conditions. Cold P95 uses round zero of each fresh process. The later P95 covers rounds one through five.

### Latency and single-use hits

| Workload, width × owners, quota | n per build | Hits      | Permit P95 | Verified P50 | Verified P95 | Cold P95    | Later P95   | Maximum     | Over 7 s |
| ------------------------------- | ----------- | --------- | ---------- | ------------ | ------------ | ----------- | ----------- | ----------- | -------- |
| Both, 8 × 2, 17 Pods            | 96          | 27 → 31   | 183 → 448  | 1708 → 1724  | 2649 → 2666  | 2672 → 2693 | 2520 → 2627 | 2901 → 2932 | 0 → 0    |
| Both, 8 × 4, 2048 MiB           | 96          | 26 → 28   | 758 → 302  | 1745 → 1607  | 2642 → 2136  | 2251 → 2136 | 2642 → 2135 | 3191 → 2645 | 0 → 0    |
| CPU, 8 × 2, 2400 mCPU           | 96          | 24 → 25   | 489 → 319  | 1839 → 1820  | 2452 → 2433  | 2288 → 2403 | 2452 → 2433 | 6607 → 6438 | 0 → 0    |
| Memory, 4 × 2, 9 Pods           | 48          | 24 → 24   | 596 → 26   | 858 → 1419   | 1850 → 2122  | 1831 → 2124 | 1850 → 1978 | 2050 → 2128 | 0 → 0    |
| Normal, 1 × 1, 9 Pods           | 12          | 8 → 8     | 2 → 22     | 409 → 255    | 1654 → 1609  | 1654 → 1609 | 977 → 1022  | 1654 → 1609 | 0 → 0    |
| Normal, 2 × 2, 9 Pods           | 24          | 14 → 12   | 2 → 2      | 367 → 450    | 1822 → 1555  | 1869 → 1644 | 1428 → 1542 | 1869 → 1644 | 0 → 0    |
| Normal, 8 × 4, 17 Pods          | 96          | 28 → 30   | 372 → 422  | 1795 → 1451  | 2894 → 2582  | 2148 → 2755 | 2894 → 2339 | 7961 → 2755 | 1 → 0    |
| Both, pooled                    | 192         | 53 → 59   | 624 → 302  | 1723 → 1618  | 2646 → 2511  | 2672 → 2648 | 2642 → 2474 | 3191 → 2932 | 0 → 0    |
| All pressure                    | 336         | 101 → 108 | 613 → 238  | 1710 → 1618  | 2520 → 2433  | 2288 → 2511 | 2520 → 2407 | 6607 → 6438 | 0 → 0    |
| All conditions                  | 468         | 151 → 158 | 495 → 218  | 1707 → 1555  | 2520 → 2414  | 2288 → 2693 | 2601 → 2365 | 7961 → 6438 | 1 → 0    |

### Stage and order checks

| Workload, width × owners, quota | n per build | First order P95 | Reverse order P95 | Host P95    | Cold Host P95 | Cold Pod P95 | Capacity waits | External health fallbacks |
| ------------------------------- | ----------- | --------------- | ----------------- | ----------- | ------------- | ------------ | -------------- | ------------------------- |
| Both, 8 × 2, 17 Pods            | 96          | 2123 → 2372     | 2672 → 2716       | 2129 → 2336 | 2286 → 2336   | 1909 → 1783  | 0 → 0          | 15 → 24                   |
| Both, 8 × 4, 2048 MiB           | 96          | 2836 → 2207     | 2275 → 2122       | 2237 → 1854 | 2000 → 1854   | 1693 → 1586  | 0 → 0          | 17 → 7                    |
| CPU, 8 × 2, 2400 mCPU           | 96          | 2196 → 2446     | 2622 → 2312       | 2070 → 2110 | 2070 → 2004   | 1720 → 1765  | 1 → 1          | 21 → 17                   |
| Memory, 4 × 2, 9 Pods           | 48          | 1796 → 2124     | 1850 → 1943       | 1687 → 1906 | 1678 → 1911   | 1402 → 1595  | 0 → 0          | 8 → 16                    |
| Normal, 1 × 1, 9 Pods           | 12          | 1075 → 1609     | 1654 → 1022       | 1512 → 1485 | 1512 → 1485   | 1369 → 1083  | 0 → 0          | 4 → 3                     |
| Normal, 2 × 2, 9 Pods           | 24          | 1869 → 1644     | 1567 → 1454       | 1689 → 1422 | 1707 → 1504   | 1562 → 1267  | 0 → 0          | 4 → 7                     |
| Normal, 8 × 4, 17 Pods          | 96          | 2333 → 2729     | 3110 → 2222       | 2575 → 1841 | 1685 → 1934   | 1455 → 1683  | 1 → 0          | 23 → 21                   |
| Both, pooled                    | 192         | 2642 → 2345     | 2649 → 2666       | 2154 → 2161 | 2252 → 2268   | 1874 → 1752  | 0 → 0          | 32 → 31                   |
| All pressure                    | 336         | 2483 → 2372     | 2622 → 2512       | 2121 → 2079 | 2070 → 2151   | 1720 → 1752  | 1 → 1          | 61 → 64                   |
| All conditions                  | 468         | 2411 → 2433     | 2667 → 2407       | 2121 → 2010 | 2000 → 2079   | 1693 → 1742  | 2 → 1          | 92 → 95                   |

An inline response without a valid health record triggers a second Host check. The independent external probe always runs. The interval from Pod creation to Running is measured on the Pod watch. It can begin before the request in the case of a hit.

### What changed after admission

P95 per segment in milliseconds. Durations are measured on each request before computing percentiles. They cannot be added to obtain a total percentile. The preparation interval after first admission includes any requeue, quota wait and claim, including time waiting for a matching Pod. The release call can carry an inline health check.

| Workload | First admission to prepared | Prepared to release response | Response to Host verification | Host to independent verification | Commands on worker 1 / 2 |
| -------- | --------------------------- | ---------------------------- | ----------------------------- | -------------------------------- | ------------------------ |
| Combined | 1829 → 1809                 | 331 → 330                    | 218 → 165                     | 546 → 554                        | 95/97 → 96/96            |
| CPU      | 1815 → 1838                 | 291 → 281                    | 134 → 189                     | 849 → 468                        | 48/48 → 48/48            |
| Memory   | 1463 → 1628                 | 173 → 166                    | 86 → 108                      | 255 → 302                        | 22/26 → 22/26            |
| Normal   | 2040 → 1686                 | 286 → 233                    | 104 → 91                      | 775 → 861                        | 65/67 → 66/66            |
| All      | 1803 → 1754                 | 302 → 305                    | 138 → 118                     | 684 → 612                        | 230/238 → 232/236        |

### Observed resource use

| Workload, width × owners, quota | n per build | Pod CPU ms/request | Peak MiB      | Mean trial peak MiB | Minimum worker available MiB | Worker busy % | Pod throttled periods % | Memory PSI ms/s per worker |
| ------------------------------- | ----------- | ------------------ | ------------- | ------------------- | ---------------------------- | ------------- | ----------------------- | -------------------------- |
| Both, 8 × 2, 17 Pods            | 96          | 81.94 → 97.32      | 22.75 → 25.3  | 22.05 → 22.39       | 889 → 991                    | 97.11 → 96.81 | 4.5 → 6.4               | 7.93 → 8.42                |
| Both, 8 × 4, 2048 MiB           | 96          | 84.38 → 68.14      | 21.62 → 21.64 | 20.11 → 18.79       | 678 → 772                    | 96.57 → 97.22 | 5.1 → 4.0               | 7.49 → 7.19                |
| CPU, 8 × 2, 2400 mCPU           | 96          | 76.71 → 77.07      | 19.7 → 23.7   | 19.04 → 22.28       | 1932 → 1915                  | 95.06 → 95.41 | 2.7 → 3.8               | 0.0 → 0.0                  |
| Memory, 4 × 2, 9 Pods           | 48          | 72.47 → 77.21      | 13.84 → 15.14 | 13.72 → 13.05       | 803 → 800                    | 35.5 → 32.06  | 6.2 → 6.7               | 2.07 → 2.25                |
| Normal, 1 × 1, 9 Pods           | 12          | 63.94 → 66.18      | 5.53 → 5.78   | 5.48 → 5.43         | 1963 → 1973                  | 14.08 → 16.3  | 7.4 → 8.5               | 0.0 → 0.0                  |
| Normal, 2 × 2, 9 Pods           | 24          | 75.55 → 73.31      | 11.55 → 10.49 | 11.27 → 10.0        | 1971 → 1962                  | 23.04 → 24.01 | 6.8 → 6.5               | 0.0 → 0.0                  |
| Normal, 8 × 4, 17 Pods          | 96          | 84.71 → 74.77      | 20.46 → 23.35 | 19.72 → 22.3        | 1917 → 1923                  | 38.81 → 40.73 | 4.1 → 4.1               | 0.0 → 0.0                  |
| Both, pooled                    | 192         | 83.16 → 82.73      | 22.75 → 25.3  | 21.08 → 20.59       | 678 → 772                    | 96.84 → 97.01 | 4.8 → 5.3               | 7.7 → 7.87                 |
| All pressure                    | 336         | 79.79 → 80.32      | 22.75 → 25.3  | 18.73 → 19.13       | 678 → 772                    | 81.06 → 80.38 | 4.3 → 5.0               | 4.41 → 4.48                |
| All conditions                  | 468         | 80.17 → 78.46      | 22.75 → 25.3  | 15.91 → 16.32       | 678 → 772                    | 57.17 → 57.5  | 4.4 → 4.9               | 2.78 → 2.83                |

**Both, pooled**. Verified P95 -5.1%, cold P95 -0.9%, later P95 -6.4%, median -6.1%. Hits 27.6% → 30.73%.

**All conditions**. Verified P95 -4.2%, cold P95 +17.7%, later P95 -9.1%, median -8.9%. Hits 32.26% → 33.76%.

### Per-owner hit counts and controller decisions

| Workload               | Hits by owner, control → candidate | Delayed launch decisions | Recovery decisions kept at two workers |
| ---------------------- | ---------------------------------- | ------------------------ | -------------------------------------- |
| Both, 8 × 2, 17 Pods   | 14/13 → 16/15                      | 3                        | 0                                      |
| Both, 8 × 4, 2048 MiB  | 6/8/5/7 → 6/9/7/6                  | 4                        | 0                                      |
| CPU, 8 × 2, 2400 mCPU  | 12/12 → 11/14                      | 0                        | 0                                      |
| Memory, 4 × 2, 9 Pods  | 12/12 → 14/10                      | 0                        | 0                                      |
| Normal, 1 × 1, 9 Pods  | 8 → 8                              | 0                        | 0                                      |
| Normal, 2 × 2, 9 Pods  | 7/7 → 6/6                          | 0                        | 0                                      |
| Normal, 8 × 4, 17 Pods | 5/6/10/7 → 5/8/8/9                 | 0                        | 0                                      |

Decisions count calls to the policy. They are not a count of avoided Pods. The counters cover the foreground ramp and the release expansion cap, excluding per-owner suppression or the duration of an individual claim. Owners receive equal request counts within each row.

### Supplemental cold waves

Three blocks per quota, each containing four separate one-wave processes in alternating ABBA and BAAB order, on the same sustained pressure service. Each process starts eight Pods and performs independent runtime verification. No refill follows the only wave. These results are separate from the primary endpoint.

| Owners | n per build | P50         | P95         | Host P95    | Peak MiB      | CPU ms/request | Over 7 s |
| ------ | ----------- | ----------- | ----------- | ----------- | ------------- | -------------- | -------- |
| 2      | 48          | 2293 → 2362 | 3243 → 3442 | 2633 → 2435 | 19.87 → 20.52 | 79.66 → 80.77  | 0 → 0    |
| 4      | 48          | 2217 → 2279 | 3257 → 5805 | 2024 → 4957 | 23.34 → 18.91 | 64.74 → 68.06  | 0 → 0    |
| pooled | 96          | 2277 → 2343 | 3257 → 5739 | 2580 → 4916 | 23.34 → 20.52 | 72.2 → 74.41   | 0 → 0    |

### Cold-start diagnosis

The 24-process supplement failed the latency guard. Across 96 verified commands per build, empty-pool P95 rose by 76.2% even though the largest sampled peak fell 12.1%. This materially changes the interpretation of the main matrix's 24 ms first-wave improvement under combined load. Across all seven conditions the main first-wave P95 also rose, from 2,288 to 2,693 ms.

- The three combined quota blocks in the supplement produced control → candidate P95 values of 3,272 → 2,888, 3,318 → 2,672 and 2,891 → 5,949 ms. Dropping any single process in turn gives a range of 3,179–3,257 for control and 3,420–5,739 ms for candidate. All 24 processes remain in the estimate. Both workers served 96 commands each. At the pre-launch snapshot all 24 pressure records crossed both counter thresholds. One saved snapshot was 4.066 s old at binary invocation. The Host checks freshness on read. Exact per-command signal consumption cannot be inferred from that copy.
- In the last candidate process all eight requests took 5,211–5,994 ms. They all had permits by 110 ms and none waited for capacity. The first Pod watch event preceded the next seven by at least 2,633 ms. That Pod waited 2,676 ms until node assignment was observed. For the other seven, only 0–48 ms elapsed from the first event to observed assignment. The initial admission-to-ready interval outside their watch intervals was 2,718–2,763 ms. The two guest cgroup sampling streams show no gap above 94 ms across that interval. The host one-minute load average was 40.49 at process launch.
- The watch measures receipt times. A common pause in API processing, client execution or event delivery could explain the shared gap. It cannot be assigned to the scheduler, kubelet or disk from this trace. No cold candidate process recorded a delayed launch or a capped release expansion, and the release call occurred after the gap. Record client send, API admission, Pod binding and provider watch timestamps separately before attempting a change to the ramp. The workload uses the sealed image-volume path without init containers.

## What the traces support

- The main comparison covered 936 verified requests in 28 processes, including 953 distinct sandbox Pods when unused fills are counted. All 953 had cgroup samples and deletion events. For both pressure inputs together, 97 of 170 one-second samples met the CPU threshold and 170 met the memory threshold. Of these, 76 crossed the memory stall threshold. The service being stressed and the sandbox Pods have separate CPU bandwidth limits.
- Seven foreground starts were delayed under combined pressure. No measured release expansion hit the two-worker cap. Its counterexamples and recovery behavior were exercised with controlled timing. The live run cannot establish that this cap caused the P95 change. None of the cold processes had a prior readiness average at startup.
- The combined-pressure peak occurred with 16 charged Pods in each build, all associated with requests. The candidate peak occurred 12.185 s into rounds 2 and 3 of the reverse two-owner trial. Direct creates accounted for 21.172 MiB and hits for 4.133 MiB. All were Running by watch time. Idle spares contributed zero. The control peak came 3.767 s into rounds 0 and 1 with 13.133 MiB still awaiting a Running event. These observations do not identify a leak. Lowering only the idle pool target would not remove this overlap. The average trial peak fell 21.08 → 20.59 MiB, despite the higher maximum.
- Under memory pressure alone, the P95 interval after first admission through preparation rose 1,463 → 1,628 ms. Inline health fell back to a second Host check 8 → 16 times. Independent probe P95 rose 255 → 302 ms. Fewer milliseconds waiting for permits did not translate into faster verified responses. Owner hits moved from 12/12 to 14/10 despite unchanged total hits. With two normal concurrent requests the hit count fell from 14 to 12 and median latency increased.
- The retained matrix had a 7,961 ms control request under normal concurrent load and no candidate requests above seven seconds. The candidate still reached 6,438 ms under CPU pressure. Earlier interrupted runs include a candidate above seven seconds. Do not infer a worst-case bound.

## Isolation and cleanup

A separate candidate run used four owners and 16 distinct sandbox UIDs, eight on each worker. Each sandbox required a matching runtime key, its own UID-owned egress policy and a fresh writable workspace. An independent client had to reach the controlled endpoint both before and after each denied attempt. All 16 denied egress attempts passed with live positive controls. The probes checked disabled token automount, absence of the service-account token, RuntimeDefault seccomp, disabled privilege escalation, Pod limits, read-only bundle writes, manifest and three stage hashes, and the real Codex executable version. The test covered these boundaries and targets only. It does not prove all possible network paths are isolated.

After the last run the namespace contained zero Pods and zero network policies. Both workers showed no kernel OOM or I/O errors in the final boot. The control plane retained the earlier I/O warning. The temporary test VMs were shut down and their disks and credentials removed.

## Regression and reproduction

- The targeted all-features pool test binary passed 551 tests, with 9 ignored, both when built for the replay and in the final isolated test build. The live driver explicitly selected the ignored `live_single_use_standby` Kubernetes test. Supervisor library tests passed 132/132. The Node runner passed 13/13 Kubernetes tooling tests.
- Clippy completed with existing warnings, including two unchanged locations in `remote_prep.rs`. Rust formatting was checked on the changed sections. Focused ESLint and Prettier checks passed for the operator tool, tests and docs. The Rust architecture, co-located test and translation checks passed.
- The root type check stopped with 11 errors outside these changes. Four are connection state or transport tier literal mismatches, six concern IndexedDB test types in logging and one is a notification state mismatch.
- The full offline Tauri test build was interrupted by the local free-space guard below 1.75 GiB. No Tauri integration result is available. Retrying it needs a build volume with space for the full workspace dependency graph. The temporary Rust target and benchmark executables were removed after the focused checks.
- The local evidence archive contains the contract, per-process receipts, watch and cgroup traces, quota checks, isolation results, controller patch against the pre-experiment checkout and a SHA-256 inventory. The two sides use `u` for control and `f` for candidate in the main CSVs, and `control` and `release` respectively for the cold supplement. Scratch VM scripts describe the disposable lab and are not deployment scripts.

To reproduce the tables offline, extract a copy of the archive and run the following from its root. The analysis regenerates CSVs in the extracted copy. No cluster credentials or network access are required.

```sh
set -eu
export P="$PWD"
shasum -a 256 -c SHA256SUMS
python3 restart/merge.py
python3 results.py
python3 coverage.py
python3 checkcold.py
python3 peak.py
python3 coldtrace.py
python3 detail.py
python3 tables.py
```
