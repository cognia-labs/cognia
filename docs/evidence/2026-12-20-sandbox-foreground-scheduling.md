# Evidence ledger · Foreground scheduling and supervisor readiness

- Status: verifying
- Lane: deep
- Created: 2026-12-20
- Updated: 2026-12-20
- Related: [Plan](../plans/2026-12-20-sandbox-foreground-scheduling.md), [previous measurements](2026-12-20-sandbox-adaptive-preparation.md)

## Original request

> Coordinate Pod fills and foreground requests, reduce readiness, release and verification latency and protect medians and tails under contention. Verify real utilization, isolation and regressions.

## Knowledge

| ID  | Statement                                                                                | State        | Basis                             | Depends on |
| --- | ---------------------------------------------------------------------------------------- | ------------ | --------------------------------- | ---------- |
| G1  | Improve recurring and continuous burst behavior within existing isolation and budgets.   | Agreed       | User request                      | -          |
| O1  | At eight of nine slots, spare admission reserves the last slot for foreground work.      | Verified     | capacity.rs try_spare and A trace | -          |
| O2  | The first marker pilot at nine slots had delayed hits despite no recorded capacity wait. | Verified     | repeat/a9-both-4-5000.log         | O1         |
| O3  | Background fills share prepare permits with admitted starts.                             | Verified     | prewarm.rs and remote_prep.rs     | -          |
| H1  | Early recovery, pending handoff and inline proof can improve verified response.          | Hypothesized | Compare matched live runs         | O2         |

## Problem frame

The primary timer starts before the first permit and ends at verified output. A hit after queueing does not imply a fast response. Include idle preparation costs.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                    |
| ------------ | ------ | -------------------------------------------------------------- |
| scale        | medium | A single isolated K3s node                                     |
| technical    | high   | Asynchronous teardown, release timing and conflicting arrivals |
| coupling     | medium | Rust pool, provider and ledger                                 |
| requirement  | medium | Different pressure and arrival profiles                        |
| verification | high   | API events and per-Pod counters                                |
| risk         | high   | Duplicated reservation or unauthorized workspace               |

## Risks

| ID  | Risk (impact)                                | Severity | Source | Claim                                         | Refuted by                                        |
| --- | -------------------------------------------- | -------- | ------ | --------------------------------------------- | ------------------------------------------------- |
| R1  | Starvation or overshoot                      | high     | O1     | No new permits or extra leases during handoff | A stalled waiter or active limit violation        |
| R2  | Cross-owner claim or leaked resources        | high     | O2     | Unchanged one-shot validation and stop proof  | Wrong identity, visible data or retained workload |
| R3  | Timing gain hides pressure or a skipped wave | high     | O3     | Matched schedules, charged idle resources     | Missing results, OOM or queue regression          |

## Verification obligations

| ID  | Risk | Method                           | Independence | Evidence                                                                                  | Coverage                                                    | Status |
| --- | ---- | -------------------------------- | ------------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------ |
| V1  | R1   | Deterministic state tests        | tool         | checks/review-red2.log, early-red.log, probe-red.log, mature-red.log and rustfmt-pool.log | Handoff, deadlines, cancellation, stale status and pressure | passed |
| V2  | R2   | UID and canary assertions        | real-env     | delivery/repeat and both live isolation fixtures                                          | Live provider, workspaces, egress, teardown                 | passed |
| V3  | R3   | Forward and reverse comparisons  | real-env     | delivery/contract.md and delivery/repeat                                                  | CPU, reclaim and mixed pressure                             | passed |
| V4  | R1   | Read-only Rust and wiring review | subagent     | Scoped phase8 diff                                                                        | Locks, stale work and runtime linkage                       | passed |

## Decisions

| ID  | Date       | Decision                                                                  | Action     | Based on   | Reversal trigger                                               |
| --- | ---------- | ------------------------------------------------------------------------- | ---------- | ---------- | -------------------------------------------------------------- |
| D1  | 2026-12-20 | Separate pilot and real supervisor measurements.                          | experiment | O1, O2     | Tail or utilization guardrail fails                            |
| D2  | 2026-12-20 | Guard handoff, watch freshness and proof deadlines.                       | implement  | O3         | New evidence supports changing the limit                       |
| D3  | 2026-12-20 | Extend only the existing tight-capacity handoff budget based on fill age. | implement  | O1, O2, O3 | Late misses or occupancy worsen without a compensating benefit |

## Residual risks

| ID  | Residual                    | From | Why still open                                                                           | Next action                                                                                | Status |
| --- | --------------------------- | ---- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------ |
| X1  | Managed multi-node behavior | R3   | Local single-node VM and fixture layers                                                  | Canary the actual published bundle with representative traffic                             | open   |
| X2  | Pressure-sensitive P95      | R1   | Slower cold preparations offset faster proofs                                            | Keep deployment opt-in, correlate kubelet and runtime events on a multi-node canary        | open   |
| X3  | Low-frequency stalls        | R3   | The two historical events were correlated and no such event occurred in the final sample | Retain end-to-end identifiers and monitor maxima and counters over a longer service window | open   |

## Outcome

| ID  | Signal                                         | How / when measured                         | Result                                                                    | Status         |
| --- | ---------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------- | -------------- |
| M1  | More subsecond completions                     | Primary AB and DC                           | +2 and +5 subsecond. Hits unchanged in both orders. No quota violations.  | met            |
| M2  | Repeatable 10% lower median in the primary set | Pooled per order                            | 3.1% and 11.6% lower.                                                     | not-met        |
| M3  | Consistently lower primary P95                 | Matched orders                              | Down 2.2% forward and up 1.5% in reverse.                                 | not-met        |
| M4  | Less release-to-verified-Host time             | Independent identity check after each reply | Primary P50/P95 197.5/362 → 118/234 ms                                    | met            |
| M5  | Eliminate seven-second events                  | Primary and controls                        | None in either arm. The old rare tail did not reproduce.                  | not-measurable |
| M6  | Protect resource and isolation limits          | Actual API events and sampled cgroups       | 12.3% lower primary CPU per request. Independent network controls passed. | met            |
| M7  | More warm claims at high concurrency           | 8/17 mixed and no gap                       | Mixed unchanged at 28/96, no-gap down from 20 to 19 of 96                 | not-met        |

## Why the previous tail mattered

The [previous evidence](2026-12-20-sandbox-adaptive-preparation.md) identified two slow starts in the **fixed-eight** control. Re-reading those command records gives the following durations in milliseconds. Both were misses from wave four of the same 8/25 trial. Capacity wait was zero. These observations are separate from the present comparison with the adaptive baseline.

| Total | First permit | Remaining Pod preparation | Release | Independent readback |
| ----- | ------------ | ------------------------- | ------- | -------------------- |
| 7,238 | 2            | 4,662                     | 1,000   | 1,574                |
| 7,330 | 1            | 4,803                     | 801     | 1,725                |

Trial-wide CPU pressure stall time was 44.45% versus 24.77% in the reverse fixed control. The extra time spanned all three stages. A shared-node disturbance is plausible, but the observations cannot identify its cause.

## Experiment design

- **Host and worker.** Shared macOS workstation. Disposable arm64 Colima VM with three vCPUs, 3 GiB, Ubuntu 24.04.4 LTS, K3s v1.35.0+k3s1, containerd 2.1.5. Loopback API and registry, cached layers, digest-pinned BusyBox-based sandbox and real cross-compiled musl sandboxd. A 4 MiB fixture layer per image, single init for a verified bundle and the same per-container requests and limits of 150m CPU, 128 MiB RAM and 128 MiB ephemeral storage. Real Kubernetes NetworkPolicy writes are required in this matrix so the policy-free watch shortcut is covered separately by tests.
- **Control.** Snapshot immediately before this change, including the existing adaptive permits and release recovery. Only the ignored test harness was backported for measurement. The same sandboxd bundle runs in both arms, so the old Host uses its ordinary separate probe and the new Host requests an inline reply. The real supervisor runs without a clone or long lifecycle hook. The driver checks the exact runtime key, then an independent kubectl exec must also obtain the expected ready response. No remote production access, full repository checkout, assistant turn, cross-region network or production image pull is included.
- **Order.** A then B for all eleven configurations, C then D for the three primary configurations in reverse case order. A and D use the baseline. B and C use the revised Host. The final experiment reuses the exact 396 original A receipts and reruns B, C and D. The time between A and B and overlapping low-priority local builds are potential confounders. C and D are adjacent matched runs. Do not sum this sample with the earlier reference. One driver per trial, no initial standby, preparation ceiling eight, standby TTL 120 s, four blanks maximum, at most two fills. Each trial runs three pairs of immediate bursts. The first set stays charged when the second arrives. Wait for teardown and any overlapping settle work, then five seconds before the next pair. Zero gap removes that extra five seconds. This is a closed-loop burst test. A separate four-command prime and a four-command older bundle check are excluded.
- **Budgets and load.** 9, 17 or 25 Host ledger slots. With 17 slots the separate 1,350m CPU or 1,152 MiB memory budget also limits concurrency to nine. These are driver budgets, distinct from Kubernetes requests and limits. Two CPU workers share a 180% CPU quota. Memory load touches 1,130 MiB plus a cycling 256 MiB file with cgroup high 1,216 MiB, max 1,408 MiB, swap disabled. Require pressure processes alive, positive high events in memory runs and no stressor OOM.
- **Time.** All times are milliseconds. P50 uses the median, P95 and P99 use nearest ranks on pooled raw observations. Every request starts at the wave barrier before its first permit. Pod work is time to readiness minus first permit and separately recorded capacity queueing. It includes claim or admission and API activity. Host verification ends after readiness and exact identity validation. End-to-end additionally includes the same independent command in each arm. This last verification is a benchmark control. A hit can arrive after a long queue. Subsecond means the entire verified request finished in less than one second. Pair-level correlation and shared host activity limit statistical inference.
- **Usage.** Every 150 ms read Pod cgroups, including unclaimed Pods. Sum the final observed CPU counters per UID and integrate resident Pod counts over the complete timed trial, including idle gaps and cleanup. The sampled peak is the maximum sum of Pod memory.current. Costs are per confirmed command. Guest busy fraction, available memory and PSI come from half-second samples. Short peaks or final CPU between samples may be missed. Unused counts include unclaimed speculative starts. The trial analyzer requires Scheduled UIDs, one successful start of each stage for every claimed Pod, complete UID-to-cgroup coverage, unique command identities, valid monotonic times and charge checks at the wave boundaries.

## Rejected pilot and corrections

The marker-only pilot used real Pods and a shell startup marker. Its 1,032 commands are excluded from the supervisor results. Over the 240 primary requests per arm, hits stayed at 73, P50 moved from 2,217.5 to 2,253 ms and P95 from 3,179 to 3,702 ms. This did not meet the adoption criterion. Review reproduced three additional flaws in that intermediate version. The corrected implementation drops losing lock futures before verification, re-reads the Pod after policy writes and bounds the complete optional socket probe. A new capacity check lets a full refill batch overlap cleanup once the normal foreground window fits. The supervisor comparison reruns the whole matrix.

The first compatibility fixture failed because BusyBox lacked the parent directory /var/lib. The failed Pods were removed. Both final arms use the same sandbox layer with that directory present. The old bundle completed four starts with independent fallback. The new bundle returned four inline proofs during priming.

## Follow-up on late misses

The first real-supervisor candidate used a shared 300 ms handoff window. Its 1,032-command comparison achieved 47 → 55 subsecond completions in the repeated subset, but verified P95 rose from 3,244 to 3,376 ms. At four callers under the CPU cap a request waited 2,063 ms for a permit, then spent 2,729 ms preparing a Pod, 76 ms on release and Host proof, and 82 ms on independent verification. This was a 4,950 ms late miss.

A separate exploratory comparison ran six more mixed-pressure trials, 72 requests per arm. Both arms used the new release protocol. Interleave CPU cap, memory cap and nine slots with treatment order reversed in the middle pair. Compare the fixed handoff to waiting for half the oldest matching fill's age, clamped to 300–1,000 ms. The original two-second verification deadline remains fixed. Require at least two extra hits and one fewer miss after a permit wait over one second, with at most 5% higher pooled maximum, P95 and Pod CPU.

Hits rose from 39 to 42. Cold misses after one second of permit waiting fell from three to zero. Maximum fell from 4,944 to 3,157 ms. P50 rose from 2,627.5 to 2,660 ms, P95 from 3,028 to 3,122 ms and CPU from 49.10 to 49.30 ms/request. Pod-seconds fell from 6.94 to 6.18. The extended grace path was observed under the memory cap and at nine slots. Do not attribute every extra hit to that path. This small experiment qualified the age rule for the following full rerun.

## Reading the final comparison

The primary adoption rule in the [plan](../plans/2026-12-20-sandbox-foreground-scheduling.md) is met via subsecond completions in both orders. There were 75 warm claims in each arm of 240 commands. Subsecond completions rose from 44 to 51, and the median of hits fell from 767 to 405 ms. End-to-end P50 fell 5.6%, P95 fell 1.8%, and P99 increased from 3,627 to 4,007 ms. P95 improved in one order and regressed in the other. The results support a limited canary. Keep the default limits unchanged.

- **Continuous arrivals.** At 8/17 with no extra idle time, permit P95 fell from 1,740 to 1,002 ms and verified P50 fell 25.6%. The hit count fell by one. At four callers with a nine-slot budget and mixed load the slowest start fell from 3,948 to 3,049 ms. Across the three forward tight-budget cases the maximum fell from 3,984 to 3,046 ms. The extra hits did not increase subsecond completions in those three cases.
- **Remaining tail.** Under 8/17 mixed pressure, permit P95 fell from 837 to 379 ms, and release through Host proof P95 fell from 409 to 262 ms. Pod work P95 increased from 3,032 to 3,447 ms. End-to-end P95 rose **8.6%**. Under CPU-only pressure it increased **9.2%**. The longest candidate start overall was a no-gap miss with 1,002 ms waiting for a permit, 2,887 ms of Pod work, 65 ms of release including proof and 87 ms of independent readback. The two slowest mixed starts spent over 3.5 s in Pod work, with at most one millisecond of permit wait. The next investigation should correlate kubelet, init and container-runtime time on a representative worker before further permit changes.
- **Release and verification.** All 516 candidate starts returned a valid inline reply. The fixed-grace experiment separately recorded a memory-pressure fallback, and the original bundle smoke test exercised the same compatibility path. The standalone release includes the optional probe. Compare the time from Pod readiness to Host confirmation. Across all trials that combined P50/P95 fell from 182/355 to 114.5/225 ms. The independent validation command remained mandatory in the benchmark. Its P50 went from 125 to 127 ms.
- **Cost.** Across 516 requests per arm, CPU fell from 60.23 to 52.92 ms/request and sampled peak Pod memory from 64.12 to 63.96 MiB. Pod-seconds rose from 6.46 to 6.62. Primary Pod-seconds increased from 6.31 to 6.61, including a change from 6.95 to 7.60 at 8/17 mixed. Five candidate and four baseline Pods were never claimed.
- **Interpretation.** Forward runs overlap the primary sample and cannot be added to it. A median can move sharply as the mix of warm, queued and cold commands changes. Neither arm reproduced the historical seven-second wave. Zero observations in this sample cannot establish a production tail bound. No live provider configuration or published bundle pin was changed.

## Outcomes by order

Primary includes 4/9 mixed, 8/17 mixed and 8/17 no gap. Tight uses the forward 4/9 mixed and both budget caps. Matrix uses the forward eleven cases. Fast hits finished in under one second. All trials includes the reverse repeats.

| Sample    | Arm | N   | Hits | Under 1s | Fast hits | Inline | Waits | ≥7s | Host P50 | Host P95 | End P50 | End P95 | Max  | CPU   | Pod-s |
| --------- | --- | --- | ---- | -------- | --------- | ------ | ----- | --- | -------- | -------- | ------- | ------- | ---- | ----- | ----- |
| primary   | A   | 120 | 37   | 24       | 24        | 0      | 0     | 0   | 2729.5   | 3132     | 2862.5  | 3268    | 3948 | 59.92 | 6.36  |
| primary   | B   | 120 | 37   | 26       | 26        | 120    | 0     | 0   | 2582.0   | 3022     | 2775.0  | 3196    | 4041 | 52.76 | 6.51  |
| primary   | C   | 120 | 38   | 25       | 25        | 120    | 0     | 0   | 2405.5   | 3282     | 2544.0  | 3545    | 4022 | 52.86 | 6.71  |
| primary   | D   | 120 | 38   | 20       | 20        | 0      | 0     | 0   | 2735.0   | 3246     | 2877.0  | 3491    | 3651 | 60.52 | 6.26  |
| primary   | AD  | 240 | 75   | 44       | 44        | 0      | 0     | 0   | 2731.0   | 3149     | 2867.0  | 3398    | 3948 | 60.22 | 6.31  |
| primary   | BC  | 240 | 75   | 51       | 51        | 240    | 0     | 0   | 2536.0   | 3123     | 2707.5  | 3336    | 4041 | 52.81 | 6.61  |
| tight     | A   | 72  | 40   | 24       | 24        | 0      | 0     | 0   | 2565.5   | 3020     | 2712.0  | 3138    | 3984 | 55.79 | 6.5   |
| tight     | B   | 72  | 42   | 24       | 24        | 72     | 0     | 0   | 2506.5   | 2904     | 2650.0  | 3020    | 3046 | 50.93 | 6.28  |
| matrix    | A   | 396 | 133  | 94       | 94        | 0      | 0     | 0   | 2509.5   | 3074     | 2630.0  | 3230    | 3984 | 60.14 | 6.52  |
| matrix    | B   | 396 | 135  | 98       | 98        | 396    | 0     | 0   | 2204.0   | 3022     | 2290.0  | 3149    | 4041 | 52.94 | 6.59  |
| allTrials | AD  | 516 | 171  | 114      | 114       | 0      | 0     | 0   | 2565.5   | 3084     | 2700.0  | 3259    | 3984 | 60.23 | 6.46  |
| allTrials | BC  | 516 | 173  | 123      | 123       | 516    | 0     | 0   | 2364.0   | 3048     | 2529.5  | 3221    | 4041 | 52.92 | 6.62  |

## Timing and claims by concurrency, slots and pressure

Arrows show baseline to candidate. The three primary rows use both orders. Other rows use forward comparisons only. Waits are positive ledger waits, separate from the initial permit.

| Wave / slots             | N each | Hits    | Waits | Permit P95  | P50             | P95         | Max         | ≥7s   |
| ------------------------ | ------ | ------- | ----- | ----------- | --------------- | ----------- | ----------- | ----- |
| 2 / 9 normal             | 12     | 6 → 6   | 0 → 0 | 0 → 0       | 1131.5 → 921    | 2688 → 2782 | 2688 → 2782 | 0 → 0 |
| 4 / 9 mixed              | 48     | 27 → 28 | 0 → 0 | 2550 → 2433 | 2665 → 2559     | 3019 → 3019 | 3948 → 3049 | 0 → 0 |
| 4 / 17 mixed, CPU cap    | 24     | 13 → 14 | 0 → 0 | 2578 → 2678 | 2739 → 2660     | 3142 → 3034 | 3984 → 3046 | 0 → 0 |
| 4 / 17 mixed, memory cap | 24     | 14 → 14 | 0 → 0 | 2691 → 2517 | 2679 → 2411.5   | 3053 → 3020 | 3053 → 3044 | 0 → 0 |
| 4 / 17 mixed             | 24     | 8 → 8   | 0 → 0 | 0 → 1       | 2703 → 2730     | 3028 → 3049 | 3032 → 3089 | 0 → 0 |
| 8 / 17 normal            | 48     | 14 → 14 | 0 → 0 | 839 → 899   | 2158.5 → 2025   | 3087 → 3063 | 3143 → 3127 | 0 → 0 |
| 8 / 17 CPU               | 48     | 13 → 14 | 0 → 0 | 306 → 2     | 3061.5 → 2915   | 3270 → 3572 | 3341 → 3638 | 0 → 0 |
| 8 / 17 memory            | 48     | 14 → 14 | 0 → 0 | 882 → 871   | 2069.5 → 2073   | 3037 → 3088 | 3103 → 3120 | 0 → 0 |
| 8 / 17 mixed             | 96     | 28 → 28 | 0 → 0 | 837 → 379   | 3077.5 → 2899.5 | 3587 → 3894 | 3651 → 4022 | 0 → 0 |
| 8 / 17 no gap            | 96     | 20 → 19 | 0 → 0 | 1740 → 1002 | 2909 → 2165.5   | 3185 → 3111 | 3229 → 4041 | 0 → 0 |
| 8 / 25 normal            | 48     | 14 → 14 | 0 → 0 | 941 → 315   | 2153 → 2245.5   | 3205 → 3110 | 3216 → 3116 | 0 → 0 |

## Resource cost including unclaimed Pods

| Wave / slots             | Unused | CPU ms/cmd    | Pod-s/cmd   | Peak MiB      | Busy %        | Free MiB          | CPU PSI %       | Memory PSI %  |
| ------------------------ | ------ | ------------- | ----------- | ------------- | ------------- | ----------------- | --------------- | ------------- |
| 2 / 9 normal             | 0 → 0  | 62.48 → 51.72 | 7.32 → 7.22 | 26.83 → 19.99 | 22.15 → 19.95 | 1949.36 → 1929.93 | 11.864 → 10.599 | 0 → 0.001     |
| 4 / 9 mixed              | 0 → 0  | 55.87 → 50.58 | 6.29 → 6.17 | 34.05 → 32.82 | 81.62 → 82.39 | 758.35 → 771.12   | 32.635 → 35.261 | 0.36 → 0.448  |
| 4 / 17 mixed, CPU cap    | 0 → 0  | 56.16 → 50.67 | 6.74 → 6.16 | 34.95 → 33.21 | 82.98 → 82.52 | 794.78 → 774.95   | 34.383 → 34.737 | 0.435 → 0.445 |
| 4 / 17 mixed, memory cap | 0 → 0  | 55.17 → 52.08 | 6.16 → 6.48 | 31.29 → 34.85 | 81.35 → 82.32 | 799.04 → 746.25   | 32.415 → 34.108 | 0.382 → 0.466 |
| 4 / 17 mixed             | 2 → 2  | 56.73 → 51.63 | 7.62 → 7.77 | 39.06 → 43.2  | 80.42 → 80.9  | 777.62 → 749.68   | 33.065 → 34.455 | 0.413 → 0.367 |
| 8 / 17 normal            | 0 → 0  | 63.42 → 52.65 | 6.11 → 5.36 | 59.27 → 59.89 | 44.76 → 48.7  | 1888.12 → 1857.2  | 29.1 → 29.92    | 0.001 → 0     |
| 8 / 17 CPU               | 0 → 0  | 60.65 → 53.75 | 7.21 → 7.17 | 60.04 → 56.95 | 89.08 → 89.67 | 1875.14 → 1847.47 | 47.752 → 50.252 | 0 → 0.003     |
| 8 / 17 memory            | 0 → 0  | 60.16 → 53.3  | 5.55 → 5.98 | 62.52 → 57.78 | 46.04 → 45.53 | 737.68 → 727.77   | 29.492 → 28.835 | 0.273 → 0.298 |
| 8 / 17 mixed             | 0 → 0  | 60.79 → 52.3  | 6.95 → 7.6  | 60.28 → 59.9  | 89.95 → 87.44 | 700.89 → 725.02   | 52.261 → 47.693 | 0.689 → 0.64  |
| 8 / 17 no gap            | 0 → 1  | 61.82 → 54.42 | 5.68 → 5.85 | 64.12 → 57.46 | 55.87 → 53.8  | 1834.21 → 1824.96 | 37.608 → 33.543 | 0 → 0         |
| 8 / 25 normal            | 2 → 2  | 62.52 → 55.06 | 6.95 → 7.55 | 62.01 → 63.96 | 37.03 → 38.08 | 1819.97 → 1826.72 | 24.316 → 24.227 | 0.006 → 0.002 |

## Stage medians and P95 in milliseconds

Values are P50 / P95 for each arm. Quantiles are calculated independently and cannot be summed.

| Sample                | N         | permit                | capacity      | podwork                     | release_work           | verification       | release_to_health         | independent               | checked                       | verified                      |
| --------------------- | --------- | --------------------- | ------------- | --------------------------- | ---------------------- | ------------------ | ------------------------- | ------------------------- | ----------------------------- | ----------------------------- |
| All                   | 516 → 516 | 0 / 2162 → 0 / 2048   | 0 / 0 → 0 / 0 | 2149 / 2863 → 1939 / 2925   | 90 / 178 → 114.5 / 225 | 87 / 191 → 0 / 0   | 182 / 355 → 114.5 / 225   | 125 / 247 → 127 / 235     | 2565.5 / 3084 → 2364 / 3048   | 2700 / 3259 → 2529.5 / 3221   |
| Primary               | 240 → 240 | 0 / 2185 → 0 / 2120   | 0 / 0 → 0 / 0 | 2515.5 / 2872 → 2277 / 2941 | 98 / 201 → 118 / 234   | 93 / 185 → 0 / 0   | 197.5 / 362 → 118 / 234   | 133.5 / 266 → 136.5 / 253 | 2731 / 3149 → 2536 / 3123     | 2867 / 3398 → 2707.5 / 3336   |
| Primary hits          | 75 → 75   | 0 / 2527 → 0 / 2510   | 0 / 0 → 0 / 0 | 14 / 37 → 16 / 66           | 109 / 225 → 130 / 268  | 84 / 162 → 0 / 0   | 206 / 388 → 130 / 268     | 126 / 266 → 135 / 189     | 421 / 2697 → 262 / 2768       | 767 / 2814 → 405 / 2890       |
| Primary cold          | 165 → 165 | 0 / 3 → 0 / 2         | 0 / 0 → 0 / 0 | 2640 / 2908 → 2604 / 3032   | 94 / 167 → 116 / 202   | 99 / 187 → 0 / 0   | 192 / 348 → 116 / 202     | 136 / 268 → 137 / 257     | 2858 / 3246 → 2770 / 3279     | 3015 / 3491 → 2940 / 3536     |
| Primary follow-up     | 120 → 120 | 1 / 2396 → 0.5 / 2398 | 0 / 0 → 0 / 0 | 2557.5 / 2925 → 2152 / 3099 | 97.5 / 178 → 124 / 234 | 98.5 / 179 → 0 / 0 | 207 / 342 → 124 / 234     | 128.5 / 234 → 135 / 236   | 2803.5 / 3277 → 2613 / 3629   | 2943.5 / 3491 → 2803.5 / 3894 |
| Primary after cleanup | 80 → 80   | 0 / 591 → 0 / 279     | 0 / 0 → 0 / 0 | 882 / 2763 → 873.5 / 2765   | 91 / 218 → 113.5 / 225 | 80.5 / 159 → 0 / 0 | 172 / 362 → 113.5 / 225   | 136.5 / 253 → 132 / 208   | 1437.5 / 2976 → 1342.5 / 2908 | 1535 / 3111 → 1429.5 / 3033   |
| Tight                 | 72 → 72   | 0 / 2578 → 0 / 2517   | 0 / 0 → 0 / 0 | 14 / 2755 → 21.5 / 2785     | 75 / 120 → 111.5 / 166 | 79 / 139 → 0 / 0   | 155.5 / 243 → 111.5 / 166 | 122.5 / 181 → 130.5 / 170 | 2565.5 / 3020 → 2506.5 / 2904 | 2712 / 3138 → 2650 / 3020     |

## Three longest requests per arm in milliseconds, waves indexed from zero

| Run              | Wave | Hit   | permit | capacity | podwork | release_work | verification | release_to_health | independent | checked | verified |
| ---------------- | ---- | ----- | ------ | -------- | ------- | ------------ | ------------ | ----------------- | ----------- | ------- | -------- |
| a17c-both-4-5000 | 1    | False | 2110   | 0        | 1681    | 38           | 71           | 109               | 84          | 3900    | 3984     |
| a9-both-4-5000   | 1    | False | 2028   | 0        | 1730    | 44           | 66           | 110               | 80          | 3868    | 3948     |
| d17-both-8-5000  | 1    | False | 1      | 0        | 3268    | 124          | 165          | 289               | 93          | 3558    | 3651     |
| b17z-normal-8-0  | 5    | False | 1002   | 0        | 2887    | 65           | 0            | 65                | 87          | 3954    | 4041     |
| c17-both-8-5000  | 1    | False | 1      | 0        | 3649    | 182          | 0            | 182               | 190         | 3832    | 4022     |
| c17-both-8-5000  | 1    | False | 0      | 0        | 3583    | 171          | 0            | 171               | 253         | 3754    | 4007     |

## Verification

- Confirmed the original busy-fill miss and redundant GET, then separately reproduced the mutex handoff, post-policy read, fragmented response and late release failures. Read-only Rust, wiring and test reviewers revisited the fixes. Denied and expired creation watches now have a direct virtual-time fallback test.
- Pool tests with docker, kubernetes and e2b features passed 518 with nine ignored. Docker-only passed 368 with seven ignored. The sandboxd suite passed 159. The Tauri manifest ran 987 unit and four integration tests successfully, one ignored. Both native macOS sandbox checks passed. Clippy completed with existing warnings outside the changed spans.
- Separate 4- and 8-wide isolation runs used 48 marker requests, 48 fixed-grace supervisor requests and 48 final supervisor requests. Each checked single-use Pod identity, no automatic service account token, no earlier workspace canary, all three staged markers, read-only bundle storage, a matching UID-owned deny-egress policy and a failed connection between two successful witness controls. The supervisor runs independently checked the ready key as well. These checks do not certify hostile multi-tenancy or VM isolation.
- The report was exercised at 390 and 1280 px across eleven case selectors and seventeen combinations of case and order. Both raw orders and the combined controls are available.
- Across the pilot, supervisor comparisons, six extra age trials and three isolation suites, the verifier matched 2,988 unique request Pod UIDs, counting the reused A baseline once. The final matrix contains 1,032 verified requests plus nine unclaimed Pods. All 18 pressure runs recorded no stressor OOM. A final API check showed no Pod, Job or NetworkPolicy left in the namespace. The temporary namespace was deleted and the dedicated VM was stopped.
- The final repository run passed lint, i18n sorting and the Rust architecture and co-located test audits. Two initially green gates failed during concurrent work outside this change. The typecheck reported TS2559 at `lib/ai/agent/execution/sidecar-client.ts:698` and TS2345 at `lib/mcp/transport.test.ts:526–527`. The localization audit reported `mcp.clone.displayName` at `components/settings/mcp/mcp-my-servers-tab.tsx:360`. Those files were left unchanged by this task.

### Reproduction notes

Run the ignored `docker::remote_prep::tests::live_single_use_standby` test only against a dedicated loopback K3s node, using the `docker,kubernetes,e2b` features of `cognia-sandbox-pool`. Supply a disposable kubeconfig, the sandbox-bench namespace and digests for localhost:5000/sandbox and localhost:5000/bundle through `COGNIA_LIVE_IMAGE` and `COGNIA_LIVE_BUNDLE`. The test requires kubectl on PATH. The sandbox needs /var/lib, sh and the workspace mount. The bundle needs a static sandboxd for the guest architecture. Only enable `COGNIA_LIVE_SINGLE_INIT` for the verified bundle digest.

Use the `COGNIA_LIVE_` prefix for the following variables. Set `PREPARES=8`, `CAP=4`, `PAIRS=6`, `BACK_TO_BACK=1`, the indicated `WIDTH` and `INSTANCES`, and `GAP_MS=5000` or zero. Choose `HEALTH=separate` for the baseline harness or `HEALTH=inline` for the candidate. This switch alone does not revert scheduler changes. For the two budget cases set only `CPU_MILLIS=1350` or `MEMORY_MIB=1152`. Join health and burst receipts by Pod name and join API events to cgroups by UID. Keep errors and incomplete receipts separate from latency quantiles.
