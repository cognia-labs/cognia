# Evidence ledger · Multi-node sandbox refill

- Status: verifying
- Lane: deep
- Created: 2026-12-20
- Updated: 2026-12-20
- Related: [Plan](../plans/2026-12-20-sandbox-multinode-refill.md), [Pod lifecycle measurements](2026-12-20-sandbox-kubelet-runtime.md)

## Decision summary

Limit rollout to a canary. At eight concurrent starts, permit P95 improved from 532 to 325 ms while total hits fell from 119 to 116 of 528. The [wave breakdown](#where-the-extra-hits-went) explains which callers benefited. The [extra sizing experiment](#separate-sizing-experiment-and-host-stalls) reproduced 34 long requests even with both pinned images cached. The [plan](../plans/2026-12-20-sandbox-multinode-refill.md) includes rollout and rollback criteria.

## Original request

> Improve warm claims and preparation P95 during high concurrency and resource pressure. Investigate requests over seven seconds with a full Agent image on multiple nodes. Check cost, isolation and regressions.

## Knowledge

| ID  | Statement                                                                                         | State    | Basis                                                                | Depends on |
| --- | ------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------- | ---------- |
| G1  | Preserve real capacity, identity checks and the configured concurrency cap                        | Agreed   | Request and ADR-0269                                                 | -          |
| O1  | A release could leave two blanks while four fit alongside the foreground window                   | Verified | Paused clock regression in remote_prep.rs                            | G1         |
| O2  | Borrowing the last spare can block a subsequent foreground caller                                 | Verified | Three-slot timeout with a slow fake provider                         | G1         |
| O3  | A host storage stall can coincide with double-digit response times despite near-zero permit waits | Verified | Failed experiment and guest kernel diagnostics                       | G1         |
| O4  | An in-flight fill can outlive the release coalescing interval                                     | Verified | Busy interval regression with two active fills                       | O1         |
| O5  | A worker evicted both pinned images before the next burst                                         | Verified | Kubelet deletion records, registry requests and correlated Pod names | G1         |

## Problem frame

A hit has to pass a live UID and scope check. A response can wait before that check or after Pod readiness. Evaluate fast hits, all completions and stage timing together. A higher count of claims alone cannot justify a change.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                             |
| ------------ | ------ | ------------------------------------------------------- |
| scale        | medium | Two workers on one VM                                   |
| technical    | high   | Asynchronous release and handoff                        |
| coupling     | high   | Ledger, permit pool, kubelet and containerd             |
| requirement  | medium | Paired bursts and several independent resource ceilings |
| verification | high   | Repeat in reverse order and join a second data source   |
| risk         | high   | A refill can block a foreground start                   |

## Risks

| ID  | Risk (impact)               | Severity | Source | Claim                                                         | Refuted by                                                     |
| --- | --------------------------- | -------- | ------ | ------------------------------------------------------------- | -------------------------------------------------------------- |
| R1  | Permit or budget overcommit | high     | O1, O2 | No additional permits or uncharged requests                   | Excess admission or pressure bypass                            |
| R2  | Isolation                   | high     | G1     | Each claim is single-use                                      | Repeated UID, allowed egress, writable bundle or token         |
| R3  | Tail regressions            | high     | O3     | Keep the complete clock and report stalls                     | Dropped failures or hiding a worse load class                  |
| R4  | Recovery after a slow fill  | medium   | O4     | Confirmed releases can resume the batch                       | No recovery after a second release                             |
| R5  | Cache eviction              | high     | O5     | Operator can detect an unsafe image filesystem or missing pin | An above-threshold or unconfirmed worker accepted by the check |

## Verification obligations

| ID  | Risk | Method                                     | Independence | Evidence                                               | Coverage                                         | Status |
| --- | ---- | ------------------------------------------ | ------------ | ------------------------------------------------------ | ------------------------------------------------ | ------ |
| V1  | R1   | Paused-clock boundary tests                | tool         | checks/red-spare.log, checks/candidate.log             | Last spare, busy window, exact cap               | passed |
| V2  | R2   | UID and canary probes                      | real-env     | isolation/observations.jsonl and isolation/paced.jsonl | Controls, egress, read-only and cleanup          | passed |
| V3  | R3   | Forward and reversed comparisons           | real-env     | repeat/commands.csv and outliers.csv                   | Wall clock and resources                         | passed |
| V4  | R4   | Test-gap and Rust review plus reproduction | subagent     | checks/red-busy.log and checks/candidate.log           | Across 250 ms and subsequent release             | passed |
| V5  | R5   | Live guard plus CLI wiring review          | real-env     | checks/gc-proof                                        | Missing digest and 88% rejection, 79% acceptance | passed |

## Decisions

| ID  | Date       | Decision                                                                           | Action     | Based on | Reversal trigger                              |
| --- | ---------- | ---------------------------------------------------------------------------------- | ---------- | -------- | --------------------------------------------- |
| D1  | 2026-12-20 | Use elastic recovery only when foreground work is absent and the full deficit fits | implement  | O1, O4   | Confirmed foreground regression               |
| D2  | 2026-12-20 | Preserve an additional spare before lending early                                  | implement  | O2       | Lost FIFO priority                            |
| D3  | 2026-12-20 | Retain failed evidence and repeat both variants on replacement workers             | experiment | O3       | New storage errors                            |
| D4  | 2026-12-20 | Reject unconfirmed or GC-exposed caches in operator checks                         | harden     | O5       | Worker configuration or image storage changes |

## Residual risks

| ID  | Residual                               | From | Why still open                                      | Next action                                                                              | Status |
| --- | -------------------------------------- | ---- | --------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------ |
| X1  | Host pressure and storage              | R3   | Single VM and external load                         | Verify a production canary on independent failure domains, with disk and swap alerts     | open   |
| X2  | Published image and tenant environment | R2   | Local full runtime build and local network          | Repeat with the published digest and each real worker class                              | open   |
| X3  | Extreme percentiles                    | R3   | Limited independent bursts                          | Repeat with production arrival and quota distributions                                   | open   |
| X4  | Image retention                        | R5   | Node inventory may lag and a later GC can still run | Sample at rollout and continuously monitor image filesystem occupancy and registry reads | open   |

## Outcome

| ID  | Signal                              | How / when measured                                     | Result                                                                    | Status  |
| --- | ----------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------- | ------- |
| M1  | Better warm supply and queue times  | Wall clock, matched requests and verified claims        | Small increase in pooled hits and lower permit P95. Fewer hits at width 8 | not-met |
| M2  | No more requests over seven seconds | Every attempted run, including the disrupted experiment | 34 long requests in the final sizing stress run despite warm caches       | not-met |

## What changed

The Host still uses a single FIFO. After an eligible success, parked permits can return early when a speculative batch fits and one more loan remains possible. The actual admission still uses the existing atomic ledger. Active preparation keeps a ceiling of two fills. With a full foreground window already resident and insufficient headroom to replace the deficit alongside the next window, new speculative supply is limited to one until capacity returns. A confirmed release with no active foreground preparation can use elastic capacity above the four-slot base to overlap slow fills. Recovery is bounded by the original deadline, observed demand, the four-blank cap and the configured semaphore. New demand, pressure and drain still cancel the pending retry.

The initial experiment reduced the release reserve without overlapping busy fills. In four cases of eight simultaneous requests, 192 requests per arm, it raised permit P95 from 225 to 751 ms and verified P95 from 1,533 to 1,666 ms. Hits rose from 41 to 42 while fast hits fell from 40 to 35. This version was rejected.

## Environment and attribution

- The control plane was tainted NoSchedule. Two separate K3s v1.35.0+k3s1 workers used containerd 2.1.5-k3s1 in one isolated 8-vCPU, 22 GiB ARM64 VM without host workspace mounts. No production cluster or published image was configured.
- Prepared the full selection from the repository pins, including 11 runtime IDs, 10 npm dependencies, Kiro and Droid, the real static sandboxd and bootstrap binaries, Git 2.55.0 and ripgrep 15.2.0. The repository staging checks passed for 12 glibc and 10 musl commands. Both npm trees were installed from the lockfile with lifecycle scripts restricted to the reviewed rebuilds. Linux glibc Node 26.12.1 came from Node, musl Node of the same version from its unofficial-builds project. The local build used Alpine 3.24 libraries and patchelf --no-sort after the ordinary patch produced a crashing musl binary.
- Applied the actual installer by stage, checked all three manifest digests, packed identical immutable files as hard links, then served a read-only OCI image volume. The digest was `sha256:dc3d0ee0ff986ed13b29ae26e0464bd7b5b3f7e79c081988e196028994e4869c`. The compressed layer was 2,270,381,984 bytes. This is a local full bundle, with a BusyBox-based workspace image. It does not establish byte parity with the release Dockerfile, nor startup of an authenticated model session.
- Local cold pulls through CRI took 20.084 and 19.470 s on the first workers. Pre-pulled the same digest on both replacement workers. The warm tests used the same pins. A later eviction was identified from both kubelet and registry data. The immutable compressed registry object and the first worker’s content cache shared an inode to limit memory. Workers unpacked separate snapshots. These results do not model WAN registry traffic.
- The ignored live Rust harness used the real Kubernetes provisioner with synthetic admission, inline supervisor proof and a separate kubectl health command. Each matched case submits six waves as three consecutive pairs. Keep the first group alive until the second finishes, then dispose both. Every request includes waiting for the permit, ledger, ready, supervisor release and independent verification. The permit clock starts at wave submission. Medians use both middle values when needed. P95 is nearest rank over individual requests. Fast hits finish in under 1 s. No automatic retries of failed samples.
- The sandbox charge is 150m CPU, 128 MiB RAM, 128 MiB ephemeral storage and 64 MiB workspace. Slots and aggregate CPU or RAM restrictions use the Host ledger. CPU pressure is a 180% cgroup cap on two busy loops. Memory pressure uses 1,130 MiB of anonymous memory plus file reads in a separate cgroup with memory.high at 1,216 MiB, memory.max at 1,408 MiB and swap disabled. Pressure applies to the shared VM. The additional CPU-capped comparison constrains each worker's parent cgroup.
- Join each foreground Pod to a Kubernetes watch and sample cgroups every 50 ms, including unclaimed creates. CPU time is the maximum sampled cumulative charge per UID. Peak memory is the maximum concurrent sandbox total. Short-lived exits can fall between samples. Budgets, measured usage, background pressure and image footprint are separate quantities.

## Stalls and exclusions

During a preliminary four-way run, six of 24 starts exceeded seven seconds. Four took 11.29–11.41 s and two 8.57–8.89 s. Those six waited at most 16 ms for permits. Host load rose from 12.71 to 63.40 and the host filesystem ran out of space. In the next case runc reported an I/O error creating a temporary file and the guest data journal aborted. Preserve this as a failed experiment. Destroyed the failed workers and their eight remaining test Pods, rechecked the compressed digest, moved the replacement container runtime to tmpfs and reran both variants. The final comparison uses only the replacement cluster. Cold full-bundle pulls there took 33.792 and 30.212 s.

## Root causes of long waits

- The control at width 8 under combined pressure with a ceiling of 3 had two requests at 11,319 and 11,361 ms. The permit accounted for 6,229 and 6,139 ms. Provisioning took another 2,787 and 2,931 ms on different workers. Independent checks took about 1,700 ms each. Host load also increased. This ceiling does not enable elastic scheduling. Count the slow samples in the total and judge the code separately in elastic cases.
- A second prototype improved the initial 12-case comparison. When order was reversed and capped workers and additional bursts were included, elastic permit P95 rose from 266 to 566 ms across 612 requests per arm. There were 183 hits versus 158. Some requests waited 655–851 ms behind in-flight blanks before claiming them. Limit speculative inventory to one during a saturated burst when another full window and the deficit do not fit. A later confirmed release can still fill four. The prototype was superseded. Its trials remain in the raw results.
- During that reverse run two requests on the same worker clocked 27,286 and 27,289 ms. Both got permits immediately. Pod preparation took 27,070 and 27,079 ms. At 03:19:25 UTC that worker had removed both images at 87% usage against 85% high and 80% low. Registry GETs confirmed the missing layer was requested again. The kubelet recorded startup SLO durations of 0.723 and 0.607 s versus end-to-end 27.279 and 27.285 s. The other worker retained both images. Counting only the SLO metric would have hidden the incident.
- Restored the single copy of the immutable compressed layer and raised the isolated image filesystem limit from 18 to 20 GiB within the same VM, without changing GC settings. Both workers stayed below the high threshold at the next check. The next four-way repeat peaked at 1,138 ms across 48 requests. This tests image residency. It cannot attribute the cold-to-warm difference to Rust scheduling.

### Operational check

The [worker check](../../deploy/k8s/README.md#check-image-retention-before-a-burst) runs outside the workload and fails closed on unknown pins, unavailable samples and pressure. It uses [kubelet's calculation](https://github.com/kubernetes/kubernetes/blob/v1.35.0/pkg/kubelet/images/image_gc_manager.go#L394) on the whole image filesystem. On the live cluster each worker reported about 5.06 GB of image bytes on a shared 21.47 GB mount with only 4.70 GB free. Using image bytes alone would have badly understated pressure. With no test Pods active, a temporary return to the smaller limit reproduced rejection on both workers at 88%. Both passed at 79% after restoring capacity. An intentionally wrong digest also failed. There were no changes to workload permissions, kubelet settings or the scheduling API. The check is an explicit operator step. It cannot prevent a later eviction.

## Final comparison

All rows show control → final. Times are milliseconds. These are nested cohorts. The pooled distribution weights each request equally, including the slow control at ceiling 3. Compare the elastic cohort to isolate where behavior could change. Within a wave, starts share a scheduler and node pressure. These are descriptive samples and do not establish a fleet percentile.

| Cohort                                           | Requests per arm | Hits      | Hits under 1 s | Permit P95  | Verified P50    | Verified P95 | Max          | At least 7 s |
| ------------------------------------------------ | ---------------- | --------- | -------------- | ----------- | --------------- | ------------ | ------------ | ------------ |
| All matched traffic                              | 828              | 198 → 201 | 175 → 195      | 1354 → 958  | 988.0 → 999.0   | 2381 → 2054  | 11361 → 3191 | 2 → 0        |
| Ceiling 8                                        | 684              | 170 → 171 | 155 → 169      | 577 → 325   | 954.0 → 972.0   | 1890 → 1896  | 2948 → 2333  | 0 → 0        |
| Ceiling 3 or 4                                   | 144              | 28 → 30   | 20 → 26        | 2571 → 2037 | 1882.0 → 1689.0 | 4461 → 3010  | 11361 → 3191 | 2 → 0        |
| Width 8, no gap, ceiling 8                       | 528              | 119 → 116 | 106 → 115      | 532 → 325   | 971.5 → 1003.0  | 1883 → 1915  | 2091 → 2333  | 0 → 0        |
| Same without worker cap                          | 432              | 99 → 97   | 92 → 97        | 394 → 300   | 925.5 → 971.5   | 1747 → 1783  | 2091 → 2054  | 0 → 0        |
| Same with worker cap                             | 96               | 20 → 19   | 14 → 18        | 935 → 423   | 1655.5 → 1699.5 | 2003 → 2182  | 2022 → 2333  | 0 → 0        |
| Width 4, no gap                                  | 96               | 31 → 36   | 29 → 35        | 842 → 697   | 949.0 → 874.5   | 1944 → 1862  | 2948 → 1955  | 0 → 0        |
| Initial twelve cases                             | 468              | 118 → 126 | 106 → 121      | 1469 → 914  | 964.5 → 916.5   | 2948 → 2037  | 11361 → 3191 | 2 → 0        |
| Five repeated cases, adjacent control then final | 216              | 52 → 46   | 48 → 46        | 548 → 300   | 955.5 → 1037.0  | 1837 → 1903  | 1944 → 2054  | 0 → 0        |

### First comparison by workload

The names give the instance limit, permit ceiling, pressure, width and gap in ms. 17c limits total CPU to 1,350m and 17m limits total memory to 1,152 MiB, each equivalent to nine requests. The `both` label indicates simultaneous CPU and memory pressure.

| Cohort              | Requests per arm | Hits    | Hits under 1 s | Permit P95  | Verified P50    | Verified P95 | Max          | At least 7 s |
| ------------------- | ---------------- | ------- | -------------- | ----------- | --------------- | ------------ | ------------ | ------------ |
| 17-p3-both-8-0      | 48               | 6 → 9   | 3 → 8          | 4215 → 2046 | 2158.0 → 1789.5 | 6500 → 3027  | 11361 → 3191 | 2 → 0        |
| 17-p4-both-8-0      | 48               | 14 → 11 | 10 → 8         | 1454 → 1058 | 1651.5 → 1322.5 | 3146 → 2141  | 3292 → 2662  | 0 → 0        |
| 17-p8-both-8-0      | 48               | 11 → 11 | 9 → 11         | 263 → 4     | 1135.0 → 884.5  | 1968 → 1562  | 2091 → 1596  | 0 → 0        |
| 17-p8-cpu-8-0       | 48               | 10 → 10 | 9 → 10         | 189 → 432   | 908.5 → 1006.5  | 1178 → 1638  | 1726 → 1640  | 0 → 0        |
| 17-p8-mem-8-0       | 48               | 10 → 11 | 9 → 11         | 169 → 2     | 896.5 → 917.5   | 1108 → 1062  | 1112 → 1783  | 0 → 0        |
| 17-p8-normal-8-0    | 48               | 10 → 11 | 10 → 11        | 188 → 2     | 889.0 → 859.0   | 1139 → 1152  | 1742 → 1191  | 0 → 0        |
| 17-p8-normal-8-2500 | 48               | 14 → 11 | 14 → 11        | 2 → 1       | 897.5 → 938.5   | 1299 → 1736  | 1423 → 1805  | 0 → 0        |
| 17c-p8-both-4-0     | 24               | 7 → 10  | 7 → 9          | 654 → 734   | 848.0 → 857.0   | 1675 → 1048  | 1684 → 1048  | 0 → 0        |
| 17m-p8-both-4-0     | 24               | 8 → 10  | 8 → 10         | 842 → 697   | 837.5 → 867.5   | 1119 → 1060  | 1120 → 1063  | 0 → 0        |
| 25-p8-both-8-0      | 48               | 14 → 14 | 13 → 14        | 298 → 240   | 909.0 → 884.0   | 1596 → 1334  | 1713 → 1695  | 0 → 0        |
| 9-p8-both-4-0       | 24               | 8 → 10  | 8 → 10         | 627 → 660   | 1492.0 → 819.0  | 2225 → 1016  | 2948 → 1017  | 0 → 0        |
| 9-p8-normal-2-1500  | 12               | 6 → 8   | 6 → 8          | 0 → 0       | 620.0 → 202.0   | 1173 → 1017  | 1173 → 1017  | 0 → 0        |

### Repeated cases

For these five cases the sequence was control, final, control, final. For the capped width-eight workload with eight permits, we also reversed the order in a separate trial. The matched totals use each run once. Below, two control and two final runs per case are pooled. The last three rows report the worker-capped pairs separately.

| Cohort                | Requests per arm | Hits    | Hits under 1 s | Permit P95  | Verified P50    | Verified P95 | Max         | At least 7 s |
| --------------------- | ---------------- | ------- | -------------- | ----------- | --------------- | ------------ | ----------- | ------------ |
| 17-p8-both-8-0        | 96               | 25 → 20 | 21 → 20        | 640 → 398   | 1017.0 → 967.0  | 1934 → 1740  | 2091 → 2005 | 0 → 0        |
| 17-p8-cpu-8-0         | 96               | 20 → 20 | 19 → 20        | 420 → 341   | 936.5 → 1002.5  | 1650 → 1801  | 1788 → 1967 | 0 → 0        |
| 17-p8-mem-8-0         | 96               | 20 → 21 | 19 → 21        | 216 → 78    | 896.5 → 929.0   | 1200 → 1633  | 1697 → 1783 | 0 → 0        |
| 17-p8-normal-8-0      | 96               | 20 → 22 | 20 → 22        | 226 → 22    | 897.0 → 978.0   | 1742 → 1905  | 1840 → 2054 | 0 → 0        |
| 9-p8-both-4-0         | 48               | 16 → 16 | 14 → 16        | 846 → 660   | 1537.0 → 923.5  | 2220 → 1903  | 2948 → 1955 | 0 → 0        |
| cap/17-p3-both-8-0    | 48               | 8 → 10  | 7 → 10         | 2043 → 2051 | 1850.5 → 1885.0 | 3010 → 3010  | 3172 → 3013 | 0 → 0        |
| cap/17-p8-both-8-0    | 48               | 11 → 10 | 10 → 10        | 226 → 330   | 1249.0 → 1633.5 | 2003 → 1999  | 2022 → 2015 | 0 → 0        |
| caprev/17-p8-both-8-0 | 48               | 9 → 9   | 4 → 8          | 1201 → 423  | 1669.5 → 1802.0 | 1982 → 2321  | 2020 → 2333 | 0 → 0        |

### Resources and timing

| Cohort                     | Requests per arm | Pod CPU ms per request | Pod seconds per request | Peak sandbox MiB | Unclaimed Pods | VM busy %     |
| -------------------------- | ---------------- | ---------------------- | ----------------------- | ---------------- | -------------- | ------------- |
| All matched traffic        | 828              | 59.5 → 49.91           | 3.81 → 3.63             | 27.8 → 25.34     | 1 → 2          | 50.26 → 49.9  |
| Ceiling 8                  | 684              | 53.12 → 50.21          | 3.39 → 3.47             | 27.8 → 25.34     | 1 → 2          | 49.11 → 49.33 |
| Ceiling 3 or 4             | 144              | 89.85 → 48.51          | 5.79 → 4.38             | 17.71 → 18.68    | 0 → 0          | 55.71 → 52.62 |
| Width 8, no gap, ceiling 8 | 528              | 51.42 → 49.91          | 3.36 → 3.5              | 27.8 → 25.34     | 1 → 2          | 50.96 → 51.06 |
| Same without worker cap    | 432              | 50.91 → 49.11          | 3.16 → 3.3              | 27.8 → 25.34     | 1 → 2          | 49.76 → 50.05 |
| Same with worker cap       | 96               | 53.68 → 53.51          | 4.24 → 4.42             | 24.31 → 22.64    | 0 → 0          | 56.35 → 55.59 |
| Width 4, no gap            | 96               | 65.6 → 49.41           | 3.64 → 3.05             | 16.48 → 15.66    | 0 → 0          | 51.48 → 51.53 |

| Cohort                     | Requests per arm | Pod work P95 | Release through Host proof P95 | Total through Host proof P95 | External check P95 |
| -------------------------- | ---------------- | ------------ | ------------------------------ | ---------------------------- | ------------------ |
| All matched traffic        | 828              | 1526 → 1546  | 336 → 279                      | 2248 → 1961                  | 221 → 179          |
| Ceiling 8                  | 684              | 1521 → 1565  | 324 → 291                      | 1739 → 1752                  | 202 → 184          |
| Ceiling 3 or 4             | 144              | 1599 → 984   | 452 → 136                      | 4255 → 2922                  | 401 → 128          |
| Width 8, no gap, ceiling 8 | 528              | 1497 → 1593  | 336 → 303                      | 1720 → 1787                  | 202 → 185          |
| Same without worker cap    | 432              | 1439 → 1531  | 199 → 211                      | 1616 → 1666                  | 190 → 152          |
| Same with worker cap       | 96               | 1574 → 1747  | 466 → 408                      | 1832 → 1995                  | 275 → 212          |
| Width 4, no gap            | 96               | 1613 → 1517  | 303 → 245                      | 1791 → 1693                  | 230 → 205          |

Pod work excludes permit and capacity waiting. Quantiles from different requests cannot be added. VM busy includes the entire guest and pressure generator. Pod CPU and memory exclude control plane, image storage and background load. Extra Pods are included in usage. Per-request CPU is sampled, without extrapolation after the last observation.

- Control worker parents were throttled in 499 of 1486 active periods with 65,000 µs per 100,000 µs per worker. No worker cgroup OOM kills were recorded.
- Final worker parents were throttled in 527 of 1506 active periods with 65,000 µs per 100,000 µs per worker. No worker cgroup OOM kills were recorded.

## Interpretation

**Do not promote this as a general latency fix.** Across the 828 matched starts per build, 23.91% → 24.28% hit the pool. Hits verified in under a second increased from 175 to 195. Median verified latency increased by 11 ms. The lower pooled P95 partly reflects host load at the strict ceilings of 3 and 4, where the elastic code does not run.

- At a ceiling of 8, permit P95 fell 577 → 325 ms, but verified P95 moved 1,890 → 1,896 ms. Capacity waiting was zero throughout both matched arms. Subtracting the permit queue from total time would overstate the benefit. Peak sandbox memory fell but Pod seconds per request rose 3.39 → 3.47.
- For continuous eight-way bursts, hits decreased 119 → 116 of 528 per arm while fast hits rose 106 → 115. Under combined pressure at 17 slots without parent CPU limits, verified P95 improved 1,934 → 1,740 ms but hits fell 25 → 20 of 96. The memory-only repeat had a worse tail. Under parent throttling, Pod work P95 increased 1,574 → 1,747 ms and verified P95 increased 2,003 → 2,182 ms. This is a reason to keep the rollout limited. More speculative creates cannot manufacture worker CPU.
- Each worker handled exactly 414 of the final matched requests. The control split was 417 and 411. The Host proved readiness inline in 678 → 726 cases. All remaining cases used the normal fallback, and all had an independent check. The extra verification was included in the clock. Background cgroups recorded 51,220 → 51,500 memory.high events. No pressure cgroup recorded an OOM. Not every reclamation event represents a distinct allocation.
- One additional CPU-only comparison overlapped local regression checks during the control half. Keep its 48 requests per arm separate (permit P95 249 → 195 ms, verified P95 1,941 → 1,763 ms). Reran **both** arms without this overlap for the table. The raw file also retains earlier prototypes and the eviction. Outcomes refer to a particular build and cohort. The initial I/O failure was recorded separately because the affected trial never completed.
- Load and available storage changed over the course of testing. The first controls ran before the image filesystem expansion. The first round and its repeat gave different answers. In particular, a zero count above seven seconds in the final arm cannot establish a fleet-wide bound.

### Where the extra hits went

Restrict the comparison to width 8, 17 slots, eight permits and no gap, including the worker-capped trials. Each pair retains the first eight instances until the second wave completes. The first wave of the first pair has no inventory. Only the first waves of later pairs can use a confirmed release from the previous pair.

| Position                      | Starts per arm | Hits    | Hits under 1 s | Permit P95 ms | Verified P95 ms |
| ----------------------------- | -------------- | ------- | -------------- | ------------- | --------------- |
| First pair, first wave        | 80             | 0 → 0   | 0 → 0          | 27 → 22       | 1968 → 1967     |
| First pair, second wave       | 80             | 19 → 10 | 13 → 9         | 813 → 597     | 1874 → 1905     |
| Subsequent pairs, first wave  | 160            | 46 → 69 | 44 → 69        | 226 → 393     | 1840 → 1815     |
| Subsequent pairs, second wave | 160            | 40 → 23 | 36 → 23        | 1 → 1         | 1824 → 2054     |

Faster recovery helped first waves after cleanup. Pacing during saturation left fewer newly prepared Pods for the immediate second waves. Summing across these positions hides that trade-off. Favor deployments with actual release opportunities for a canary. Retain the prior build for workloads dominated by uninterrupted pairs until a representative run improves both the hit rate and full latency.

## Isolation

Executed 48 extra starts with the final code, 24 per worker, across four waves at widths 4 and 8. All 48 passed. A further 48 passed on the earlier prototype. All isolation UIDs were distinct from each other and the benchmark UIDs. The final run included warm and cold paths and both inline and fallback readiness checks. Negative controls used a reachable service on worker one and an independent client on worker two. The client reached the service before and after every blocked request from a sandbox.

The probes checked the NetworkPolicy owner UID and selector, deny-egress rules, the actual denied connection, read-only image volume and failed write, no staging init, effective CPU and memory limits, seccomp, no privilege escalation, absence of the service account token, a fresh writable workspace, all three stage digests, 22 executable paths, and actual Node, Git, bootstrap and supervisor commands. This verifies the tested policy path. It does not establish adversarial security against arbitrary workloads.

## Separate sizing experiment and Host stalls

After the matched experiment, ran the final code for ten waves of eight requests per trial, with combined CPU and memory load, no gap and the same eight permits. Compare a 17-slot budget with a 21-slot budget covering two live waves plus four blanks and one spare. This tests configuration sensitivity on one implementation. The four additional slots would require another 600m CPU, 512 MiB of memory, 512 MiB of ephemeral storage and 256 MiB of workspace allowance at this size. No default was raised.

| Order and slots | Hits / 80 | Fast hits | Permit P95 | Pod work P95 | Host proof P95 | External check P95 | Verified P50 | Verified P95 | Max   | At least 7 s |
| --------------- | --------- | --------- | ---------- | ------------ | -------------- | ------------------ | ------------ | ------------ | ----- | ------------ |
| First, 17       | 19        | 19        | 22         | 1448         | 1554           | 174                | 992.5        | 1643         | 1759  | 0            |
| Second, 21      | 25        | 25        | 220        | 1496         | 1602           | 152                | 912.5        | 1701         | 1812  | 0            |
| Third, 21       | 26        | 26        | 243        | 1458         | 1656           | 160                | 894          | 1750         | 1871  | 0            |
| Fourth, 17      | 21        | 9         | 1378       | 5544         | 8509           | 7178               | 5196.5       | 14277        | 15886 | 34           |

The additional capacity is a candidate for operators with free resources who prioritize hits. The first pair showed six more hits at a cost of 198 ms in permit P95. Three Pods went unclaimed across the two 21-slot trials. The second pair cannot isolate the marginal effect of slots.

In the last run the host one-minute load average increased from 9.61 to 58.48. Guest CPU pressure stall time was 52.84% versus 25.43% on the first 17-slot run. Both workers still reported 79% image filesystem usage and the registry recorded no additional pulls. All 34 slow requests occurred in the last five waves. **15 exceeded seven seconds by the Host proof, 19 crossed the threshold during independent verification.** The longest permit wait in that run was 1,871 ms. Pod work, release and external calls all slowed. This is consistent with shared host contention. A single VM cannot establish which physical worker, host process or virtualization layer caused the stall.

For rollout monitoring, record the user's actual supervisor-ready time separately from synthetic checks. Track CPU pressure, throttling and image retention on each worker and the Host. Repeat on independent machines before raising budgets. An admission controller alone cannot guarantee a tail bound under infrastructure stalls.

## Regression and cleanup

- Four new paused-clock regressions cover the last spare, active foreground preparation, overlap after a release and saturated bursts. The Rust and test-gap reviews found the last-spare issue and a missed release while workers were busy. The tests reproduced both. The CLI path also received an independent wiring review.
- The all-feature pool suite passed both serially and in parallel, 524 passed and 9 ignored each. The ignored live test was exercised separately. During earlier load, a process cancellation test and a build coalescing test separately timed out. The cancellation test passed three isolated repetitions. No timeout or assertion was relaxed.
- The worker profile and image suites passed 53 tests. The real CLI refused an unknown digest, rejected both workers above threshold and accepted both after restoring space. The local comparison report rendered at 390 and 1,280 pixels. All 70 filter and metric combinations returned the expected row count.
- The retained timing set contains 3,872 requests from 90 completed trials, including exploratory builds, matched data, the overlapping comparison and the extra quota trials. The Pod watch covered 3,884 unique benchmark UIDs including unclaimed creates. The 96 isolation requests and the disrupted storage trial are separate.
- Tauri passed 987 unit tests and four integration tests, with one ignored test. Both native macOS sandbox checks passed. Type checking, changed-script ESLint, i18n checks, co-located tests and the Rust architecture gate passed. The repository-wide lint rerun failed on an unused suppression and forbidden require in stores/settings/settings-store.test.ts at lines 2429 and 2431, outside this change.
- The namespace had zero Pods and zero NetworkPolicies after the runs. Namespace deletion remained in Terminating past the 60-second client deadline. The isolated VM was then stopped and its private storage and kubeconfig removed. Namespace finalization on a persistent cluster remains unverified.

## Reproduction

Use a disposable cluster and a dedicated, explicit kubeconfig pointing to its loopback API. The test uses namespace `sandbox-bench` and the `localhost:5000/sandbox` and `localhost:5000/bundle` repositories on each worker. Configure the per-node registry mapping, CNI policy enforcement and image volumes first. Keep the control plane out of scheduling. Pin a full read-only bundle with the three installed stages. Test it with the same UID, mounts and workspace ABI used at runtime. Check the cache on each worker after the pull and capture the high watermark as well as usage.

```sh
set -eu
export KUBECONFIG="${ISOLATED_KUBECONFIG:?choose the disposable cluster}"
export COGNIA_LIVE_IMAGE="${SANDBOX_DIGEST:?sha256 digest}"
export COGNIA_LIVE_BUNDLE="${BUNDLE_DIGEST:?sha256 digest}"
for worker in sbx-w1 sbx-w2; do
  node deploy/k8s/sandbox-node-profile.mjs image-cache "$worker" \
    "localhost:5000/sandbox@$COGNIA_LIVE_IMAGE" \
    "localhost:5000/bundle@$COGNIA_LIVE_BUNDLE"
done
unset COGNIA_LIVE_SINGLE_INIT COGNIA_LIVE_CPU_MILLIS COGNIA_LIVE_MEMORY_MIB
export COGNIA_LIVE_HEALTH=inline COGNIA_LIVE_IMAGE_VOLUME=1
export COGNIA_LIVE_CAP=4 COGNIA_LIVE_BACK_TO_BACK=1 COGNIA_LIVE_PAIRS=6
export COGNIA_LIVE_WIDTH=8 COGNIA_LIVE_PREPARES=8
export COGNIA_LIVE_INSTANCES=17 COGNIA_LIVE_GAP_MS=0
cargo test -p cognia-sandbox-pool --all-features --lib live_single_use_standby \
  -- --ignored --nocapture
kubectl -n sandbox-bench get pods,networkpolicy
```

Use two otherwise identical builds, compiled before timing. Change width, gap, instance limit and preparation ceiling per row. For the CPU and memory totals, export `COGNIA_LIVE_CPU_MILLIS=1350` or `COGNIA_LIVE_MEMORY_MIB=1152` separately. Capture a Pod watch, cgroup counters and node pressure in parallel. Apply background load only inside a disposable host and record the actual throttled and reclaim counts. Join each burst to the health result by Pod name and to the cgroup by UID. Check both workers separately. Keep the egress control traffic and file probes in separate isolation runs.

## Release decision

Use a canary on the deployed image digest and representative nodes. Keep the ceiling unchanged. Compare matched arrival traces at fixed resource totals, including cleanup and refill cost. Include the full elapsed interval when a pull is involved. Stop on any policy, identity, accounting or cleanup failure. Roll back the Host for sustained regressions in prompt hits, median or P95 within a traffic class. Keep the cache check independent so rollback does not hide storage pressure.
