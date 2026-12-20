# Evidence ledger · Adaptive preparation permits

- Status: verifying
- Lane: deep
- Created: 2026-12-20
- Updated: 2026-12-20
- Related: [Plan](../plans/2026-12-20-sandbox-adaptive-preparation.md), [previous measurements](2026-12-19-sandbox-burst-pressure.md)

## Original request

> Protect the standby pool, recover the median and reduce long tails under varied concurrency, resource budgets and load. Verify real utilization, isolation and regressions.

## Knowledge

| ID  | Statement                                                                              | State    | Basis                                     | Depends on |
| --- | -------------------------------------------------------------------------------------- | -------- | ----------------------------------------- | ---------- |
| G1  | Improve recurring and continuous burst behavior within existing isolation and budgets. | Agreed   | User request                              | -          |
| O1  | At eight of nine slots, spare admission reserves the last slot for foreground work.    | Verified | capacity.rs try_spare and A trace         | -          |
| O2  | Three capacity waits above two seconds contributed to extended starts at nine slots.   | Verified | A9 mixed raw receipts                     | O1         |
| O3  | Background fills share prepare permits with admitted starts.                           | Verified | prewarm.rs and remote_prep.rs             | -          |
| H1  | Feedback protected useful inventory in the tight mixed-pressure tests.                 | Verified | A and B with effective nine-slot ceilings | O2         |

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

| ID  | Risk (impact)                                | Severity | Source | Claim                                        | Refuted by                                        |
| --- | -------------------------------------------- | -------- | ------ | -------------------------------------------- | ------------------------------------------------- |
| R1  | Starvation or overshoot                      | high     | O1     | Fixed ceiling, nonblocking permit changes    | A stalled waiter or active limit violation        |
| R2  | Cross-owner claim or leaked resources        | high     | O2     | Unchanged one-shot validation and stop proof | Wrong identity, visible data or retained workload |
| R3  | Timing gain hides pressure or a skipped wave | high     | O3     | Matched schedules, charged idle resources    | Missing results, OOM or queue regression          |

## Verification obligations

| ID  | Risk | Method                           | Independence | Evidence                                                        | Coverage                                    | Status |
| --- | ---- | -------------------------------- | ------------ | --------------------------------------------------------------- | ------------------------------------------- | ------ |
| V1  | R1   | Deterministic state tests        | tool         | checks/red*.log, repeated.log and final.log                     | Reclaim, lending, cancellation and pressure | passed |
| V2  | R2   | UID and canary assertions        | real-env     | repeat and isolation                                            | Live provider, workspaces, egress, teardown | passed |
| V3  | R3   | Forward and reverse comparisons  | real-env     | contract.md and repeat                                          | CPU, reclaim and mixed pressure             | passed |
| V4  | R1   | Read-only Rust and wiring review | subagent     | Review followed by staggered, delayed and partial release tests | Locks, stale work and runtime linkage       | passed |

## Decisions

| ID  | Date       | Decision                                                             | Action     | Based on | Reversal trigger                         |
| --- | ---------- | -------------------------------------------------------------------- | ---------- | -------- | ---------------------------------------- |
| D1  | 2026-12-20 | Use available capacity and foreground contention as control signals. | experiment | O1, O2   | Tail or utilization guardrail fails      |
| D2  | 2026-12-20 | Keep the hard limit and capacity queue.                              | implement  | O3       | New evidence supports changing the limit |

## Residual risks

| ID  | Residual                    | From | Why still open                          | Next action                                                    | Status |
| --- | --------------------------- | ---- | --------------------------------------- | -------------------------------------------------------------- | ------ |
| X1  | Managed multi-node behavior | R3   | Local single-node VM and fixture layers | Canary the actual published bundle with representative traffic | open   |

## Outcome

| ID  | Signal                                | How / when measured                     | Result                                                                             | Status  |
| --- | ------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------- | ------- |
| M1  | Primary inventory and capacity waits  | Two orders, 144 commands per arm        | Hits 23 → 53, up 20.8 points. Positive capacity waits 8 → 0. Both orders improved. | met     |
| M2  | Repeatable primary median improvement | Both orders and median dispersion       | P50 2,923.5 → 2,887 ms pooled, opposite directions by order. P95 3,851 → 4,055 ms. | not-met |
| M3  | Pod CPU budget                        | Both primary shapes                     | 46.37 → 48.73 CPU ms per command, up 5.1%                                          | met     |
| M4  | Tail                                  | Primary raw commands                    | P99 5,842 → 4,236 ms. Maximum 6,811 → 4,928 ms.                                    | met     |
| M5  | Eliminate 7 s events                  | Entire matched matrix                   | Two in fixed and none with feedback. No repeat on the adjacent fixed control.      | not-met |
| M6  | Isolation and cleanup                 | Separate probes and final API inventory | 48 unique Pod checks, zero leftover workloads                                      | met     |

## Experiment and controls

The baseline is the active pre-change pool, including the prior release-recovery work, with identical live test receipts and test-only quota options. The fixed and adaptive binaries share pinned images, 120 s TTL, four standby slots, two fill workers, one driver per trial, the same K3s node and the same marker script. An initial prime, development pilots and isolation probes are excluded from the timing matrix. No selected wave or slow request is removed.

- **A and D** use the fixed eight-permit provider. **B and C** use the same ceiling with feedback. **F** is a separate fixed-four reference with one run per primary shape and normal eight-wide. Compare A → B first, then C → D for the reversed order. The primary set is four callers with nine slots and eight with seventeen under simultaneous CPU and memory load. Also repeat normal eight-way and report other shapes separately. After observing the seven-second events and a zero-gap regression, add adjacent reversed controls for those two shapes. Keep them outside the primary set.
- **Environment.** Shared macOS host with an isolated Colima arm64 guest, three vCPUs and 3 GiB, K3s v1.35.0+k3s1. One disposable namespace, cached local image and bundle pins, real Pod creations, init, release, exec, deletion and network policy. The fixture stages a release sandboxd and test payload. No live model, WAN, git checkout, private image pull, interactive desktop, production tenancy or managed-cluster latency is measured.
- **Load.** A two-loop CPU load with a 180% cgroup quota, memory load touching 1,130 MiB plus repeated reads of a 256 MiB test file, or both. The load cgroup has a 1,216 MiB high threshold, 1,408 MiB hard limit and no swap. CPU and memory quota rows separately cap the _Host admission ledger_ at 1,350 mCPU or 1,152 MiB with 17 instance slots. A request costs 150 mCPU and 128 MiB, so either cap binds at nine. This is distinct from a namespace ResourceQuota or node eviction.
- **Schedule.** Three pairs per trial. Launch the second wave immediately with the first still live. Confirm removal of both waves, wait five seconds and repeat. Zero gap removes only that pause. Each trial begins with empty standby. The timer starts before the initial permit and stops after reading and matching the unique command marker. The live harness drives the production queue, standby and Kubernetes provisioning helpers. The fixture skips the application login and approval flow. Each request has its own wait receipt.
- **Decision rule.** Seek at least ten percentage points more hits over the two primary shapes, improvement in both orders and fewer ledger waits, or at least 15% lower P50 in both orders beyond twice the larger median absolute deviation. Reject a consistent primary median or P95 loss over 15%, CPU per request over 20% higher, isolation failures, leaks or a missing command. Use raw pooled medians and nearest-rank percentiles. The waves share resources, so per-command sample counts are not independent repetitions. A low-frequency event absent in a short run has no elimination guarantee.

## Matched trials

Values go from fixed eight to adaptive. N is per policy. Waits counts commands with positive capacity wait in milliseconds. Permit P95 covers the initial preparation queue only. End-to-end times include both queues, Pod readiness, supervisor release and marker verification. A hit may wait behind an in-flight fill.

| Wave / slots             | N each | Hits    | Waits | Permit P95  | P50             | P95         | Max         | ≥7s   |
| ------------------------ | ------ | ------- | ----- | ----------- | --------------- | ----------- | ----------- | ----- |
| 2 / 9 normal             | 12     | 6 → 6   | 0 → 0 | 0 → 0       | 1341.5 → 1014   | 3277 → 2256 | 3277 → 2256 | 0 → 0 |
| 4 / 9 mixed              | 48     | 0 → 27  | 6 → 0 | 1 → 2648    | 2227.5 → 2711.5 | 3889 → 2959 | 5842 → 3895 | 0 → 0 |
| 4 / 17 mixed, CPU cap    | 24     | 0 → 14  | 3 → 0 | 0 → 2846    | 2046 → 2384.5   | 3906 → 3172 | 3920 → 3203 | 0 → 0 |
| 4 / 17 mixed, memory cap | 24     | 0 → 13  | 3 → 0 | 0 → 2705    | 2128.5 → 2555.5 | 3987 → 3539 | 6166 → 5569 | 0 → 0 |
| 4 / 17 mixed             | 24     | 8 → 8   | 0 → 0 | 2 → 1       | 2771.5 → 2648   | 3570 → 3211 | 3570 → 3250 | 0 → 0 |
| 8 / 17 normal            | 96     | 24 → 28 | 2 → 0 | 969 → 326   | 2208 → 2105     | 3025 → 3105 | 4072 → 3214 | 0 → 0 |
| 8 / 17 CPU               | 48     | 10 → 14 | 1 → 0 | 2667 → 2    | 2891 → 3074.5   | 3284 → 3796 | 4754 → 3837 | 0 → 0 |
| 8 / 17 memory            | 48     | 10 → 13 | 1 → 0 | 2754 → 960  | 2764.5 → 2133.5 | 3310 → 3439 | 3954 → 3519 | 0 → 0 |
| 8 / 17 mixed             | 96     | 23 → 26 | 2 → 0 | 2715 → 40   | 2991 → 3182     | 3399 → 4138 | 6811 → 4928 | 0 → 0 |
| 8 / 17 no gap            | 96     | 20 → 17 | 1 → 0 | 1870 → 1891 | 2211.5 → 2813.5 | 3316 → 3326 | 4046 → 4169 | 0 → 0 |
| 8 / 25 normal            | 96     | 28 → 28 | 0 → 0 | 1875 → 787  | 2972 → 2109     | 6225 → 3202 | 7330 → 3310 | 2 → 0 |

### Primary comparison by order

Fast counts hits verified in under one second. Q counts initial waits longer than one second. AD and BC pool the underlying commands, including both fresh and returning waves. F has half as many observations.

| Arm | N   | Hits | Fast | Q > 1s | Waits | P50    | MAD   | P95  | P99  | Max  | CPU ms/cmd | Pod-s/cmd | Unused |
| --- | --- | ---- | ---- | ------ | ----- | ------ | ----- | ---- | ---- | ---- | ---------- | --------- | ------ |
| A   | 72  | 14   | 10   | 2      | 4     | 2375.5 | 495.5 | 3851 | 4235 | 4235 | 45.43      | 8.72      | 8      |
| B   | 72  | 27   | 20   | 8      | 0     | 2887   | 397   | 3464 | 3889 | 3889 | 45.94      | 9.28      | 0      |
| C   | 72  | 26   | 20   | 8      | 0     | 2889   | 589   | 4181 | 4928 | 4928 | 51.51      | 9.74      | 0      |
| D   | 72  | 9    | 6    | 4      | 4     | 3025.5 | 144   | 3868 | 6811 | 6811 | 47.31      | 10.03     | 9      |
| AD  | 144 | 23   | 16   | 6      | 8     | 2923.5 | 429.5 | 3851 | 5842 | 6811 | 46.37      | 9.38      | 17     |
| BC  | 144 | 53   | 40   | 16     | 0     | 2887   | 520   | 4055 | 4236 | 4928 | 48.73      | 9.51      | 0      |
| F   | 72  | 27   | 16   | 28     | 0     | 2915   | 905.5 | 5767 | 6389 | 6389 | 48.09      | 10.25     | 0      |

### Resource use and pressure

Unused counts scheduled but unclaimed Pod UIDs. Sample Pod cgroups every 150 ms and the guest every 500 ms. Use the largest observed cumulative CPU counter per Pod, integrate active cgroups for Pod-seconds, and report the maximum simultaneous Pod memory charge. Sampling can miss short-lived peaks and the last CPU increment. Include unused blanks and cleanup time. Guest busy and PSI include pressure generators and the control plane. Free is minimum MemAvailable. PSI measures elapsed time with some tasks stalled. Confirmed active pressure units, positive memory.high events for memory trials and zero OOM kills are checked by the analyzer.

| Wave / slots             | Unused | CPU ms/cmd    | Pod-s/cmd     | Peak MiB      | Busy %        | Free MiB          | CPU PSI %       | Memory PSI %  |
| ------------------------ | ------ | ------------- | ------------- | ------------- | ------------- | ----------------- | --------------- | ------------- |
| 2 / 9 normal             | 3 → 0  | 98.6 → 48.44  | 12.9 → 9.24   | 25.54 → 26.42 | 29.69 → 16.57 | 2033.95 → 1960.65 | 19.287 → 8.519  | 0 → 0         |
| 4 / 9 mixed              | 12 → 0 | 46.6 → 47.16  | 8.54 → 8.66   | 32.57 → 33.95 | 75.89 → 78.1  | 794.94 → 786.42   | 26.761 → 29.29  | 0.335 → 0.398 |
| 4 / 17 mixed, CPU cap    | 6 → 0  | 43.57 → 51.81 | 7.92 → 8.22   | 29.54 → 32.02 | 76.31 → 80    | 842.52 → 803.44   | 26.634 → 33.121 | 0.313 → 0.508 |
| 4 / 17 mixed, memory cap | 6 → 1  | 47.94 → 53.44 | 9.22 → 9.36   | 36.15 → 32.76 | 75.74 → 78.98 | 850.6 → 793.52    | 26.126 → 30.748 | 0.31 → 0.428  |
| 4 / 17 mixed             | 4 → 2  | 60.91 → 49.5  | 11.75 → 10.83 | 42.5 → 41.31  | 78.57 → 76.9  | 836.56 → 795.65   | 34.185 → 29.384 | 0.415 → 0.392 |
| 8 / 17 normal            | 4 → 0  | 49.06 → 51.53 | 8.28 → 7.66   | 55.87 → 59.04 | 35.75 → 38.97 | 1851.25 → 1869.38 | 23.159 → 25.961 | 0.001 → 0     |
| 8 / 17 CPU               | 2 → 0  | 48.31 → 49.27 | 8.98 → 9.17   | 58.96 → 62.97 | 80.4 → 83.95  | 1924.99 → 1854.81 | 37.235 → 41.574 | 0.006 → 0.003 |
| 8 / 17 memory            | 2 → 1  | 50.55 → 48.35 | 8.46 → 8.1    | 40.9 → 55.46  | 33.4 → 36.68  | 781.12 → 726.39   | 21.557 → 23.964 | 0.266 → 0.264 |
| 8 / 17 mixed             | 5 → 0  | 46.26 → 49.51 | 9.79 → 9.93   | 60.37 → 57.8  | 81.51 → 83.8  | 712.95 → 732.22   | 38.851 → 42.948 | 0.521 → 0.632 |
| 8 / 17 no gap            | 2 → 1  | 50.73 → 53.54 | 7.89 → 8.09   | 62.02 → 61.43 | 46.73 → 46.99 | 1871.29 → 1828.23 | 31.047 → 31.102 | 0 → 0         |
| 8 / 25 normal            | 2 → 4  | 84.58 → 52.46 | 11.02 → 9.23  | 66.7 → 66.88  | 50.56 → 36.02 | 1825.96 → 1842.27 | 36.439 → 23.279 | 0.013 → 0     |

## Diagnostics and verification

- The forward control had two commands at 7,238 and 7,330 ms in the same follow-up wave at eight callers and 25 slots. Initial permits cost 2 and 1 ms, with zero recorded capacity wait. Readiness reached 4,664 and 4,804 ms and release reached 5,664 and 5,605 ms. Guest CPU PSI was 44.45%, compared with 22.64–24.77% in the other three trials. The reversed comparison peaked at 3,191 ms fixed and 3,310 ms adaptive. The outliers were downstream of admission. Different host pressure prevents assigning the gain to the controller.
- On the zero-gap workload the first order lost three hits and P50 rose from 2,201 to 2,813.5 ms. The reverse matched ten hits with 2,574.5 ms fixed and 2,570 ms adaptive. Keep this workload in the rollout checks.
- The initial controller admitted multiple loans against one free unit. A conservative correction charged every loan twice after the actual lease became visible. A red test reproduced that stall. Another pair of red tests reproduced broken recovery on staggered removal and slow Pod creation. A final red test covered partial progress from one to two blanks while later releases were still pending. Independent Rust, wiring and test review led to these changes.
- The pool suite with docker, kubernetes and e2b passed 510 tests, with nine ignored. The live trial is an explicit invocation of one of those ignored tests. Seven focused tests passed 20 consecutive runs. The single-threaded Tauri run passed 987 library tests and four integration tests, with one ignored. Rust architecture, colocated tests, root typecheck, lint, i18n lint and sort checks passed. The Rust gate retained an existing advisory for app-shell size. Build retries and pilot traces are separate from final checks.
- On a separate live pass, four and eight concurrent callers served 16 and 32 distinct Pod UIDs. The four-wave hit counts were 0, 2, 4 and 2 for each width. Each probe checked the unique runtime marker, empty workspace and an independent file, no mounted service account token, read-only bundle write rejection, all three staging markers, init status and restrictions, policy ownership by Pod UID, egress denial and a witness that could reach the same private HTTP sink before and after. This covers 16 warm claims and 32 fresh starts. With the three-permit minimum, a foreground request requiring the entire ledger interrupted standby and completed admission after confirmed cleanup in 2,039 ms.
- The interactive report was exercised in Chromium at 390 and 1,280 CSS pixels. All 24 case and order combinations rendered both policy rows and the expected wave count. The report, raw command and window CSVs, per-UID samples, event summaries, test logs, pilot traces and pre-change source snapshot are local under the session's phase7 evidence folder. The build and guest are disposable. No credentials or provider settings are needed to view the report.

## Interpretation

The full comparison contains 612 requests per policy, plus 120 fixed-four reference requests. Of 1,401 scheduled UIDs across 35 trials, 1,344 served verified commands. Hits rose from 129 to 194 and hits verified within one second rose from 79 to 140. Capacity waits fell from 19 to zero. P50 went from 2,525 to 2,310 ms, P95 from 3,954 to 3,464 ms and P99 from 6,166 to 4,138 ms. The mix deliberately weights repeated shapes. The noisy 25-slot control affects the overall tail and cost. Results do not estimate an arbitrary production workload.

The primary comparison protects inventory and reduces the worst delays, but some waiting moves earlier. Initial permit P95 rose from 892 to 2,588 ms and the number waiting over one second rose from 6 to 16. Median warm verification improved from 438 to 353 ms, while median cold verification went from 2,989 to 3,223 ms. The eight-wide mixed case cut permit P95 from 2,715 to 40 ms, yet verified P95 worsened from 3,399 to 4,138 ms. In the reverse fixed run one start took 6,811 ms, including 923 ms before admission and 4,088 ms in capacity. In contrast, both 7 s observations in the larger budget had no capacity wait. The controller addresses the former mechanism. Downstream Pod creation, release and verification still need independent investigation.

In the four-wide nine-slot case, 27 out of 48 starts used a blank instead of zero, but median time increased by 21.7%. The CPU and memory caps showed the same trade-off. There was no consistent primary regression above the predeclared thresholds across orders. Keep four as the default. Avoid broad rollout to sites prioritizing tight-budget medians or mixed-load P95 without a local canary. An explicit high ceiling already in use with multi-Pod standby will activate the new behavior on upgrade.

## Rejected alternative

After observing the tight-budget median loss, a separate test binary withheld the first refill when the next burst could consume all remaining headroom. In 72 additional four-wide mixed commands across the nine-slot, CPU-cap and memory-cap cases, this reduced initial permit P95 to 1 ms. Compared with the corresponding forward runs of the selected controller, hits fell from 41 to 24, the number of sub-second hits stayed at 24, P50 increased from 2,633.5 to 2,641.5 ms and P95 increased from 3,172 to 3,235 ms. P50 remained above the predeclared 10% tolerance over the fixed control of 2,085.5 ms. It also left zero instead of one blank in the partial-release regression. The experiment is excluded from the product and the main comparison. The selected source passed the pool suite again.

After the trials the namespace had no Pods, Jobs or NetworkPolicies. The dedicated namespace, VM and temporary builds were removed. No shared user configuration or cluster was changed.
