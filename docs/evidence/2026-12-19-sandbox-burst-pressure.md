# Evidence ledger · Burst pressure and standby recovery

- Status: verifying
- Lane: deep
- Created: 2026-12-19
- Updated: 2026-12-20
- Related: [Plan](../plans/2026-12-19-sandbox-burst-pressure.md), [previous measurements](2026-12-19-sandbox-cold-start-throughput.md)

## Original request

> Improve standby hits, permit queueing and tail latency under concurrent CPU and memory pressure. Verify real utilization, isolation and regressions.

## Knowledge

| ID  | Statement                                                                                       | State    | Basis                              | Depends on |
| --- | ----------------------------------------------------------------------------------------------- | -------- | ---------------------------------- | ---------- |
| G1  | Improve recurring and continuous burst behavior within existing isolation and resource budgets. | Agreed   | User request                       | -          |
| O1  | At eight of nine slots, spare admission reserves the last slot for foreground work.             | Verified | capacity.rs try_spare and A trace  | -          |
| O2  | An eligible post-burst gap can remain empty after every Pod is gone.                            | Verified | A normal 4 and red.log             | O1         |
| O3  | Background fills share prepare permits with admitted starts.                                    | Verified | prewarm.rs and remote_prep.rs      | -          |
| H1  | Coalescing confirmed releases can recover inventory within existing caps.                       | Verified | 80 of 96 returning first-wave hits | O2         |
| O4  | Large queues persist after recovering inventory.                                                | Verified | Primary P95 and delayed hits       | O3         |
| H2  | Opt-in eight permits can improve tail latency for eight concurrent callers.                     | Verified | Second study in both orders        | O4         |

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
| R1  | Early release or runaway retry               | high     | O1     | One bounded retry and fresh admission        | New work before confirmation or after shutdown    |
| R2  | Cross-owner claim or leaked resources        | high     | O2     | Unchanged one-shot validation and stop proof | Wrong identity, visible data or retained workload |
| R3  | Timing gain hides pressure or a skipped wave | high     | O3     | Matched schedules, charged idle resources    | Missing results, OOM or queue regression          |

## Verification obligations

| ID  | Risk | Method                           | Independence | Evidence                                          | Coverage                                           | Status |
| --- | ---- | -------------------------------- | ------------ | ------------------------------------------------- | -------------------------------------------------- | ------ |
| V1  | R1   | Deterministic state tests        | tool         | checks/red.log and checks/final-pool.log          | Retry, coalescing, cancellation and failed removal | passed |
| V2  | R2   | UID and canary assertions        | real-env     | repeat and isolation                              | Live provider, workspaces, egress, teardown        | passed |
| V3  | R3   | Forward and reverse comparisons  | real-env     | contract.md and repeat                            | CPU, reclaim and mixed pressure                    | passed |
| V4  | R1   | Read-only Rust and wiring review | subagent     | Scoped phase6 diff                                | Locks, stale work and runtime linkage              | passed |
| V5  | R3   | Per-provider permit comparison   | real-env     | tuning/contract.md and tuning/commands.csv        | Normal, combined and continuous bursts             | passed |
| V6  | R1   | Configuration boundaries         | tool         | editor, checks/min-red.log, checks/final-pool.log | Save, clear, reject two, successful minimum refill | passed |

## Decisions

| ID  | Date       | Decision                                                                    | Action     | Based on | Reversal trigger                                                   |
| --- | ---------- | --------------------------------------------------------------------------- | ---------- | -------- | ------------------------------------------------------------------ |
| D1  | 2026-12-19 | Exercise a one-shot retry on confirmed release.                             | experiment | O1, O2   | Tail or utilization guardrail fails                                |
| D2  | 2026-12-19 | Keep preparation concurrency at four by default and preserve ledger limits. | implement  | O3       | New evidence supports changing the limit                           |
| D3  | 2026-12-19 | Expose a bounded per-provider override after a second measurement.          | implement  | O4, H2   | Per-host cost, timeouts or hit losses exceed the operator's budget |

## Residual risks

| ID  | Residual                                          | From | Why still open                                        | Next action                                                               | Status |
| --- | ------------------------------------------------- | ---- | ----------------------------------------------------- | ------------------------------------------------------------------------- | ------ |
| X1  | Managed multi-node behavior                       | R3   | Local single-node VM and fixture layers               | Canary the actual published bundle with representative traffic            | open   |
| X2  | Slower ordinary four-way tail in one run          | R3   | A single four-command wave dominated the distribution | Check P95 and P99 by arrival shape during canary                          | open   |
| X3  | More idle time or lost hits at higher concurrency | R3   | Spare admission uses finite capacity                  | Keep the default where queueing is infrequent and measure unused Pod time | open   |
| X4  | Full desktop and remote checkout path             | R2   | Provider harness and offline editor fixture           | Run an authorized desktop session against the target cluster              | open   |

## Outcome

| ID  | Signal                                | How / when measured                       | Result                                                     | Status  |
| --- | ------------------------------------- | ----------------------------------------- | ---------------------------------------------------------- | ------- |
| M1  | Recovery after a gap                  | 96 returning commands per arm             | Hits 5 → 80, P95 4,363 → 2,161 ms                          | met     |
| M2  | Primary P95 reduction of at least 15% | 288 commands per arm                      | Verified 4,170 → 4,091 ms, permits 2,434 → 2,656 ms        | not-met |
| M3  | Explicit eight-permit test            | 192 recurring eight-way commands per arm  | Verified P95 5,133 → 3,480 ms, permit P95 2,929 → 1,877 ms | met     |
| M4  | CPU within 20%                        | Same 192 commands per arm                 | 46.31 → 47.11 CPU ms per command                           | met     |
| M5  | Isolation and cleanup                 | Canary plus control, final API inspection | 48 checks, zero residual workloads                         | met     |

## Reproduction and timing

Compare snapshots of the active checkout at `a26cec5d8129` including the earlier uncommitted single-init optimization. The historical Git revision alone lacks parts of the baseline. The local evidence directory `phase6` contains the source snapshots, run contracts, binary hashes, pressure scripts, events, raw per-command and window CSV files, resource counters and the analysis scripts. No provider credentials are needed in those files.

- Use a disposable single-node Linux arm64 K3s v1.35.0+k3s1 VM on a shared Apple Silicon host. Assign 3 vCPUs and 3 GiB of RAM. The source harness uses a real Kubernetes provider, loopback registry, pinned BusyBox and release musl sandboxd with synthetic 4 MiB fixture layers. Prime the images once outside the measured trials. Cold means a freshly created Pod with already cached images.
- Build the Rust test driver with `CARGO_INCREMENTAL=0`, `CARGO_PROFILE_TEST_DEBUG=0` and `cargo test -p cognia-sandbox-pool --features docker,kubernetes,e2b --lib --no-run`. Start from the [previous live fixture](../plans/2026-12-19-sandbox-cold-start-throughput.md#reproduce-the-provider-measurements) with an isolated kubeconfig, namespace and digest pair. Set `COGNIA_LIVE_SINGLE_INIT=1 COGNIA_LIVE_BACK_TO_BACK=1 COGNIA_LIVE_CAP=4 COGNIA_LIVE_PAIRS=6`, set `COGNIA_LIVE_WIDTH` to 2, 4 or 8 and `COGNIA_LIVE_GAP_MS` to 5000 or 0. Run the test executable with `live_single_use_standby --ignored --nocapture`. This is destructive to **its own Pods**. Use a fresh empty test namespace. No settings or workloads on a user cluster were changed.
- Six waves per trial form three pairs. Start the second wave immediately while the first is alive. Destroy both concurrently, settle existing fills, then wait the indicated gap. The final wave omits further replenishment. Zero gap still includes confirmed teardown. The instance ceiling is 9 at widths 2 and 4, 17 at width 8. Width comparisons describe different budgets. Each arm within a row has the same budget, 120 s TTL, at most four blank Pods, two outstanding fills and a foreground reserve. Pod requests in the fixture include 150 millicores and 128 MiB.
- The clock starts before the shared preparation semaphore. Each row records permit acquisition, ready Pod, supervisor release, then verified output of the expected workspace marker via kubectl. All times in latency tables are ms. The worst pair is the largest sum of the two wave maxima, excluding cleanup. Inventory between waves includes in-flight reservations. The fixture's earlier `refill` timer may finish before a deferred recovery, so it cannot measure recovery throughput. Markers and unique Pod UIDs are the proof of actual claims. A hit can have queued for seconds.
- Workload timing excludes desktop IPC, real user admission, secrets, source checkout, model execution, external WAN and registry misses. The live harness supplies an admitted fixture. Host load varied, including lower-priority compiler and verification work. Samples within a wave are dependent. Percentiles are nearest-rank over individual commands, including the first cold pair. No per-run percentile averaging or outlier removal. A one-wave delay can dominate a 48-command P95.
- Use two CPU loops together limited to 180% of one core. For memory pressure touch 1,130 MiB of anonymous memory and repeatedly read a separate 256 MiB test file after dropping its cached pages. Apply `memory.high=1216 MiB`, `memory.max=1408 MiB`, no swap to the load generator. Every measured memory trial must have positive high events. Every load must still be active with zero OOM and OOM kills at completion. The resident-only pilot did not force reclaim and is kept separately. This exercises cgroup reclaim and file I/O. The experiment does not simulate node eviction.
- Sample Pod cgroups every 150 ms and node counters every 500 ms. Sum the last observed cumulative CPU of every scheduled UID and integrate their observed lifetime, including unused Pods. Short-lived work between samples can be missed. Peak is the largest sampled sum of Pod `memory.current`. RSS and reserved capacity are separate metrics. VM utilization includes the control plane and pressure generator. PSI reports the fraction of wall time with some work stalled. Zero can denote rounding.

## Study 1 · Confirmed-release recovery

A and D run the pre-change policy. B and C run the recovery change. Repeat the workload matrix in reverse for C and D, with an additional eight-way combined-pressure ABBA block. The first study has 36 trials, 1,104 verified markers, 1,118 distinct scheduled Pod UIDs and 14 unclaimed Pods. Each marker corresponded to one combined init start and one sandbox container start event per Pod. All UIDs had resource samples. No trials were dropped from either comparison. Preliminary runs used to settle the pressure generator and fix the cancellation race are outside the matched measurement.

| Load         | N per arm | Hits    | >1s in queue | Permit P95  | Verified P50    | Verified P95 | Worst pair    |
| ------------ | --------- | ------- | ------------ | ----------- | --------------- | ------------ | ------------- |
| 2 normal     | 24        | 12 → 12 | 0 → 0        | 0 → 0       | 991.0 → 920.5   | 2274 → 2073  | 4313 → 3979   |
| 4 normal     | 48        | 12 → 28 | 12 → 12      | 1838 → 1875 | 2033.5 → 1916.0 | 2388 → 3900  | 5182 → 4591   |
| 4 CPU        | 48        | 11 → 27 | 12 → 12      | 2730 → 2699 | 3018.0 → 2104.0 | 4175 → 4182  | 10131 → 6180  |
| 4 memory     | 48        | 12 → 28 | 12 → 12      | 2210 → 2538 | 2404.5 → 1923.0 | 3732 → 2812  | 6161 → 4821   |
| 4 combined   | 48        | 12 → 28 | 12 → 12      | 3381 → 2656 | 3134.5 → 2193.0 | 4348 → 3180  | 9868 → 5148   |
| 8 normal     | 96        | 12 → 28 | 60 → 44      | 2304 → 2466 | 3191.0 → 2119.0 | 4177 → 4476  | 9171 → 8808   |
| 8 combined   | 96        | 12 → 28 | 60 → 43      | 3257 → 3101 | 3887.5 → 3065.0 | 6126 → 6143  | 12443 → 11175 |
| 4 continuous | 48        | 11 → 20 | 12 → 12      | 1915 → 1895 | 2031.5 → 2032.5 | 3337 → 2553  | 7062 → 4601   |
| 8 continuous | 96        | 12 → 20 | 60 → 58      | 2255 → 2085 | 3142.5 → 2570.0 | 4291 → 4122  | 8383 → 8184   |

The preselected primary population comprises recurring width four under all four loads and width eight without added pressure, 288 commands per arm. Both orders show more hits (29 → 70 and 30 → 69). Verified P95 changed from 4,170 to 4,091 ms (−1.9%) and permit P95 from 2,434 to 2,656 ms (+9.1%). Neither reaches the 15% reduction target. Median verified time was 2,409 → 2,046.5 ms, with MAD 453.5 → 872.5 ms. This fails the two-MAD noise test. Extending the population to all 552 commands per arm gives 5,258 → 4,265 ms P95, which is a different workload mix.

- **The recurring first wave benefits most.** Over 20 primary gaps the charged inventory reached four in every candidate gap. Across the 96 commands arriving first after those gaps, hits went from 5 to 80 and verified results under 500 ms from 3 to 76. Median fell from 2,301.5 to 185.5 ms, MAD from 314.5 to 28.5 ms, P95 from 4,363 to 2,161 ms and permit P95 from 2,304 to 158 ms. The entire following wave still competes with fills. Its P95 was 4,114 → 4,094 ms.
- **The tail is uneven.** Normal four-way P95 rose 63% while the maximum combined pair fell. In C's last second wave one permit took 3,777 ms. By contrast both returning first waves finished within 158 ms. Eight-way combined P95 remained around 6.1 s. At default limits 59 of 139 primary hits still queued for over one second. The number of commands with a queue over one second dropped from 108 to 92.
- **Continuous guardrail.** Raw P95 across both continuous widths was 4,282 → 4,107 ms. One forward four-wide pass was worse (2,067 → 2,554 ms), so the reverse run and the regression are reported together. There was no repeated 15% continuous regression. Keep the warm recovery for its hit rate and fast returns, with no blanket tail claim.

| Load         | CPU ms/command | Pod s/command | Peak Pod MiB  | VM busy %     | CPU PSI %       | Memory PSI %  | Min available MiB | Unclaimed |
| ------------ | -------------- | ------------- | ------------- | ------------- | --------------- | ------------- | ----------------- | --------- |
| 2 normal     | 52.74 → 54.98  | 11.79 → 11.27 | 25.78 → 29.17 | 16.81 → 18.16 | 8.494 → 9.456   | 0.0 → 0.002   | 1973 → 1993       | 6 → 6     |
| 4 normal     | 51.46 → 46.58  | 6.37 → 7.63   | 32.56 → 38.73 | 21.49 → 21.63 | 12.813 → 11.822 | 0.0 → 0.001   | 1988 → 1958       | 0 → 0     |
| 4 CPU        | 64.71 → 46.83  | 9.43 → 8.67   | 38.04 → 31.95 | 77.25 → 77.34 | 29.93 → 26.589  | 0.003 → 0.001 | 1977 → 1971       | 1 → 0     |
| 4 memory     | 64.05 → 48.52  | 6.96 → 7.65   | 34.32 → 31.11 | 29.25 → 25.41 | 18.522 → 14.427 | 0.284 → 0.207 | 839 → 844         | 0 → 0     |
| 4 combined   | 67.72 → 46.34  | 9.17 → 8.17   | 34.02 → 33.19 | 79.99 → 77.73 | 36.26 → 27.899  | 0.51 → 0.414  | 838 → 840         | 0 → 0     |
| 8 normal     | 48.65 → 48.16  | 8.18 → 8.68   | 63.07 → 60.04 | 29.35 → 30.98 | 18.321 → 18.996 | 0.001 → 0.001 | 1885 → 1886       | 0 → 0     |
| 8 combined   | 52.35 → 48.71  | 10.31 → 10.46 | 57.2 → 55.81  | 81.14 → 82.85 | 38.349 → 38.162 | 0.494 → 0.493 | 782 → 788         | 0 → 0     |
| 4 continuous | 46.29 → 46.68  | 7.06 → 6.43   | 36.42 → 37.07 | 26.34 → 30.04 | 15.174 → 17.617 | 0.001 → 0.001 | 1945 → 1982       | 1 → 0     |
| 8 continuous | 47.03 → 47.09  | 8.14 → 8.28   | 56.43 → 58.77 | 36.37 → 38.2  | 22.954 → 23.963 | 0.002 → 0.002 | 1893 → 1922       | 0 → 0     |

Primary CPU per verified command was approximately 57.54 → 47.43 ms and Pod-seconds were 8.05 → 8.25. Absolute CPU drift between control passes (47.83 and 67.25 ms) limits attribution. At normal width four the occupied Pod time rose from 6.37 to 7.63 s/command. Replenishing during gaps has an idle cost. The mixed width-eight minimum available memory stayed above 780 MiB. Memory pressure came from bounded reclaim, with 19,376 and 17,079 high events in the two mixed width-eight arms respectively.

## Study 2 · Four versus eight preparation permits

A second contract followed the first queue measurements. All 12 trials used the same final driver build with recovery enabled. The 528 verified commands used 542 scheduled UIDs including 14 unclaimed Pods. A and D omit the new field. B and C pass `COGNIA_LIVE_PREPARES=8` through the same settings parser used by the driver. No adjustment of Pod limits, images, admission or prewarm cap. The eight-wide recurring rows are ABBA. The tighter four-wide mixed row and continuous eight-wide row each have one AB comparison. Avoid inferring repeatability from those rows.

| Load              | N per arm | Hits    | >1s in queue | Permit P95  | Verified P50    | Verified P95 | Worst pair    |
| ----------------- | --------- | ------- | ------------ | ----------- | --------------- | ------------ | ------------- |
| 4 combined (AB)   | 24        | 13 → 0  | 6 → 0        | 2752 → 1    | 2455.0 → 2975.0 | 3141 → 3842  | 7055 → 9052   |
| 8 normal          | 96        | 28 → 24 | 44 → 6       | 2122 → 1835 | 2040.5 → 2107.5 | 4124 → 3032  | 8766 → 6129   |
| 8 combined        | 96        | 28 → 20 | 44 → 9       | 3089 → 2693 | 2413.0 → 3174.0 | 5429 → 3571  | 10530 → 10156 |
| 8 continuous (AB) | 48        | 10 → 10 | 34 → 7       | 2549 → 1831 | 3255.5 → 2141.0 | 4579 → 3076  | 8666 → 5373   |

Combining recurring eight-wide normal and mixed pressure gives 192 commands per arm. Verified P95 fell 32.2% from 5,133 to 3,480 ms. Permit P95 fell 35.9% from 2,929 to 1,877 ms. The forward verified P95 was 5,429 → 3,480 ms and reverse 5,123 → 3,541 ms. More than one second in the queue affected 88 → 15 commands. The primary tail target for this **separate opt-in experiment** was met in both orders.

A higher limit also shifts the cost into provisioning. Median verified time rose from 2,292.5 to 2,937.5 ms (MAD 994 to 530.5 ms), hits fell from 56 to 44 and under-500 ms completions from 32 to 25. Verified P99 fell from 6,112 to 5,028 ms, but the maximum rose from 6,125 to 7,052 ms. That maximum in C's mixed fourth wave was a miss. Its 1,003 ms initial queue was followed by 5,891 ms from admission through ready and 158 ms from ready through verification. The middle stage includes any subsequent capacity wait and Pod startup. These data do not isolate an API server, scheduler or runtime as the cause.

| Load              | CPU ms/command | Pod s/command | Peak Pod MiB  | VM busy %     | CPU PSI %       | Memory PSI %  | Min available MiB | Unclaimed |
| ----------------- | -------------- | ------------- | ------------- | ------------- | --------------- | ------------- | ----------------- | --------- |
| 4 combined (AB)   | 45.8 → 49.15   | 8.98 → 9.29   | 30.46 → 35.71 | 79.75 → 76.74 | 31.248 → 28.039 | 0.392 → 0.364 | 770 → 780         | 0 → 6     |
| 8 normal          | 48.51 → 48.26  | 8.61 → 8.26   | 55.44 → 62.89 | 34.11 → 37.28 | 20.939 → 23.045 | 0.011 → 0.0   | 1853 → 1861       | 0 → 4     |
| 8 combined        | 44.12 → 45.97  | 10.0 → 9.76   | 57.32 → 58.01 | 82.68 → 82.28 | 36.727 → 40.213 | 0.444 → 0.479 | 748 → 747         | 0 → 4     |
| 8 continuous (AB) | 45.83 → 47.11  | 8.23 → 7.3    | 55.8 → 56.11  | 39.48 → 47.62 | 24.886 → 30.296 | 0.0 → 0.0     | 1867 → 1862       | 0 → 0     |

For the 192-command target, CPU was 46.31 → 47.11 ms per result (+1.7%), Pod-seconds 9.30 → 9.01, sampled peak 57.32 → 62.89 MiB. Eight extra unclaimed Pods were included. Under mixed pressure the node was around 82% busy, with CPU PSI increasing from 36.73% to 40.21%. This supports an explicit per-provider option, with four as the default. Increasing the limit automatically based on a falling hit rate could increase immediate resource pressure.

The smaller-budget diagnostic is a counterexample to tuning by queue time alone. At four concurrent callers, nine instance slots and combined pressure, eight permits left zero charged spares in both gaps. Six additional Pods went unclaimed. Hits went from 13/24 to 0/24 and verified P95 from 3,141 to 3,842 ms (+22.3%) even as initial permit P95 fell to 1 ms. The eight-wide continuous test improved from 4,579 to 3,076 ms. These two AB diagnostics have no reverse-order replication. Leave the override blank on tight budgets and report both initial queue and verified completion.

## Safety and regression evidence

- A deterministic test failed before release recovery. A second red test showed that the initially proposed two permits could not launch a single spare on a successful start. Three is the minimum accepted. Additional tests exercise deadline coalescing, a release racing the lock, later demand, cancellation, drain, stale identities, failed removal, serialization, validation, exhaustion and permit return. The existing four-permit behavior remains the default when unset.
- Independent review found the release race, a delayed shutdown cancellation and the too-low minimum. All three resulted in code and test changes. The opt-in field reaches the provider validator and real driver, and the reaper still charges uncertain removals. The Host checks the current demand window under the same lock and does not wait in the capacity queue for a speculative fill.
- Rust pool with `docker,kubernetes,e2b` passed 505 tests with nine ignored. The live test is invoked separately. An initial parallel Tauri run saw an unrelated Python cleanup failure with `Operation not permitted (os error 1)`. An isolated retry passed. The final serialized full Tauri run passed 987 library tests, two binary tests and two sandbox integration tests, with one ignored. No product workaround or retry in the test.
- Six related Jest suites passed 69 tests. Chromium rendered the real editor, draft conversion and both locales in a local fixture with offline transport. A value of two was rejected, eight persisted on reopen and clearing the override removed the property. This does not exercise a desktop settings write. Typecheck initially hit unrelated Lark and router-fusion test changes. The focused check and subsequent full `pnpm typecheck` including sidecar passed. Full lint, focused ESLint and Prettier, i18n build, parity, ordering, i18n lint, Rust architecture and co-located test audits passed. Rust formatting was checked on the changed lines. Older formatting debt remains in the shared tree.
- In the real-node isolation pass, **48 distinct Pods** served 16 requests at four permits and 32 requests at eight permits. Both tests recorded 0, 2, 4 and 2 hits across four waves. All 48 checks confirmed the expected UID-bound policy, correct marker, clean workspace sentinel, three bundle markers, failed writes to the read-only mount and absence of a service account token. The test attempted an HTTP request from each sandbox to the same live local sink that a control Pod reached immediately before and after the probe. All 48 sandbox requests were blocked. The fixture checked the non-privileged combined init security settings. No test reused a workspace. These checks cover a controlled workload. Full VM and arbitrary tenant isolation remain outside the test.
- At the three-permit minimum a foreground request for the entire four-instance test ledger arrived while a spare Pod was being prepared. It was admitted after 2,056 ms with the provider list empty. Across both performance studies 1,632 command UIDs were distinct and disjoint from the isolation set. A final Kubernetes API query returned zero Pods, Jobs or NetworkPolicies in the test namespace before node shutdown.
- Local `phase6/report.html` is a standalone interactive comparison. The raw `repeat/commands.csv` and `tuning/commands.csv` contain per-command offsets. Pair windows, per-trial summaries, usage traces, the snapshot diff, isolation logs and test results are kept alongside them. The chart shows the slowest command in each wave. The tables use every command.
