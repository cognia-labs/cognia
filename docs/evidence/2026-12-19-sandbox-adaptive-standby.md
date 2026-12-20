# Evidence ledger · Adaptive standby under concurrent demand

- Status: verifying
- Lane: deep
- Created: 2026-12-19
- Updated: 2026-12-19
- Related: [Plan](../plans/2026-12-19-sandbox-adaptive-standby.md), [previous experiments](2026-12-19-sandbox-prewarming-and-resume.md), ADR-0221, ADR-0269

## Original request

> Investigate first-command P95 without lead time, remote pool hits, cold starts and utilization. Implement adaptive prewarming and resource scheduling, then compare concurrent real workloads and check isolation.

## Knowledge

| ID  | Statement                                                                          | State     | Basis                                                                                         | Depends on |
| --- | ---------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------- | ---------- |
| G1  | Reduce tail latency without sharing a used runtime or exceeding budgets.           | Agreed    | User request                                                                                  | -          |
| O1  | The first call in a binding may have no time to overlap the helper handshake.      | Verified  | macOS release helper, short/stage.log                                                         | -          |
| O2  | The single-slot control served 6 of 24 requests after replenishment at width four. | Verified  | Original control, cluster/control-a-4.log                                                     | -          |
| O3  | A two-slot target could accidentally fill a third during readiness checks.         | Verified  | Interrupted pre-fix cluster/adaptive-a-2.log, round 0                                         | -          |
| H1  | Empty transports improve fresh-session median on a running Host.                   | Verified  | Two runs of 7,000 checked results, short/fixed500-stats.log and short/production500-stats.log | O1         |
| H2  | P95 improves consistently for a cold process.                                      | Contested | repeat/process-ci.log and repeat/process-production-ci.log                                    | O1         |

## Problem frame

Separate zero lead on an existing executor, starting an executor, starting a new process, creating an empty pool and hitting a fully replenished pool. The optimized paths may spend more CPU and retain more idle capacity. Sample counts and costs below are per arm unless stated otherwise.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                       |
| ------------ | ------ | ----------------------------------------------------------------- |
| scale        | medium | A maximum of four spare transports or Pods per owner of a pool    |
| technical    | high   | Asynchronous creation, contention and cancellation                |
| coupling     | high   | CLI discovery, desktop settings, admission and provider lifecycle |
| requirement  | medium | Isolate process startup from dispatch and provider wait           |
| verification | high   | Real local node, no cloud WAN                                     |
| risk         | high   | Cost, credentials, task boundaries and abandoned leases           |

## Risks

| ID  | Risk (impact)                 | Severity | Source | Claim                                                                | Refuted by                                               |
| --- | ----------------------------- | -------- | ------ | -------------------------------------------------------------------- | -------------------------------------------------------- |
| R1  | State crosses bindings        | high     | O1     | Each invocation starts a fresh confined child                        | Reused PID, token inheritance or a cross-workspace write |
| R2  | Duplicate or foreign handoff  | high     | O2     | Each blank Pod is used once on exact scope and request match         | Reused Pod, wrong UID or unexpected marker               |
| R3  | Speculation delays foreground | high     | O3     | Bounded reservations yield and stay charged until confirmed deletion | Overfill, early release or repeated verification timeout |
| R4  | Tail gains overestimated      | high     | H2     | Separate distributions and host pressure                             | A cold or back-to-back control contradicts the claim     |

## Verification obligations

| ID  | Risk   | Method                                          | Independence | Evidence                                                                                            | Coverage                                                                                                | Status |
| --- | ------ | ----------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------ |
| V1  | R1     | Kernel isolation, process and policy probes     | real-env     | short/probe-stability.log, repeat/jest-native.log                                                   | Separate PIDs, scratch, network denial, deadlines, parent exit, stalled timers                          | passed |
| V2  | R2     | Real K3s and independent API reads              | real-env     | repeat/control-_.log, repeat/adaptive-_.log                                                         | Empty mounts, no service account token, key readback, other-scope rejection and final listing           | passed |
| V3  | R3     | Failing reproducers followed by scheduler tests | tool         | checks/review-red.log, repeat/last-red.log, repeat/pool.log                                         | Mixed scopes, cancellation before create, TTL, resource shape, pressure, cooldown, unconfirmed disposal | passed |
| V4  | R4     | Alternating fresh and warmed real executions    | real-env     | short/fixed500.json, short/production500.json, repeat/process-production.json, repeat/cgroups.jsonl | Bootstrap by paired blocks, process launch, sampled Pod consumption                                     | passed |
| V5  | R2, R3 | Editor and wiring checks                        | real-env     | editor/results.md, repeat/jest-native.log                                                           | Chromium desktop English, narrow Chinese, validation, save, reload and clear. No native settings write  | passed |

## Decisions

| ID  | Date       | Decision                                                              | Action    | Based on | Reversal trigger                           |
| --- | ---------- | --------------------------------------------------------------------- | --------- | -------- | ------------------------------------------ |
| D1  | 2026-12-19 | Delay and budget speculative local spawning only after recent demand. | implement | H1       | Increased CPU or new slow-start regression |
| D2  | 2026-12-19 | Keep one as the compatible opt-in ceiling and allow up to four.       | implement | O2       | Low hit rate or increased queue time       |
| D3  | 2026-12-19 | Count locked slots conservatively and verify exact settled inventory. | harden    | O3       | More idle Pods than demand or cap          |

## Residual risks

| ID  | Residual                     | From   | Why still open                                                                                                                      | Next action                                                                                             | Status |
| --- | ---------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------ |
| X1  | Production hit rate and cost | R2, R3 | One disposable node, tiny fixture, identical scope                                                                                  | Sample per scope on a managed test tenant with representative traffic and billing                       | open   |
| X2  | Tail under extreme pressure  | R4     | Pre-fix runs encountered swap exhaustion. The two long runs differed in tail confidence and the cold-process interval includes zero | Collect a longer canary with host load and queue metrics. Avoid forced exhaustion on the shared machine | open   |

## Outcome

| ID  | Signal                                | How / when measured                        | Result                                                                                                    | Status         |
| --- | ------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------- | -------------- |
| M1  | Zero-lead median                      | Two windows of 500 paired bursts per width | 13.2–16.3% and 18.3–19.4% lower                                                                           | met            |
| M2  | Reliable zero-lead P95 improvement    | Paired block resampling                    | Inconclusive earlier run. Only width one cleared the 10% threshold and positive interval in the final run | not-met        |
| M3  | Hit rate on matching returning bursts | Real K3s after replenishment               | Increased at widths two and four                                                                          | met            |
| M4  | Managed provider first-command P95    | No production workload                     | Unmeasured                                                                                                | not-measurable |

## CLI measurements before the environment type fix

On an Apple Silicon Mac, Node ran the production executor against the same native release helper in both arms. An offline Bash command printed a checked marker in a private writable workspace. Timings start at dispatch, after the binding hint with zero delay. Each paired block contains ten bursts on a new executor in alternating arm order. The 95% intervals use 5,000 paired block resamples of baseline minus candidate, in milliseconds. Nearest rank is used for P95.

| Simultaneous fresh bindings | Commands per arm | P50 before → after (ms) | P95 before → after (ms) | P95 saving interval (ms) | Over 100 ms |
| --------------------------- | ---------------: | ----------------------: | ----------------------: | -----------------------: | ----------: |
| 1                           |              500 |           30.02 → 25.12 |           36.05 → 33.71 |            −0.13 to 7.50 |       1 → 0 |
| 2                           |            1,000 |           32.74 → 28.41 |           43.54 → 41.08 |          −11.36 to 12.38 |      11 → 6 |
| 4                           |            2,000 |           37.43 → 31.66 |           54.84 → 50.91 |            −1.48 to 8.85 |      16 → 2 |

The median savings intervals were 4.21–5.40, 3.43–5.24 and 4.44–7.23 ms. The tail remains uncertain. The first two bursts of a new four-way executor had P95 **55.73 → 63.88 ms**. Subsequent bursts had **54.12 → 48.47 ms**. That split uses position, without assuming an actual hit. The initial stage probe found 4.09/16.21 ms median/P95 handshake transit and 24.95/58.38 ms child capture. Percentiles do not add. In an earlier candidate under severe memory pressure, two-way P95 regressed from 469 to 784 ms. This motivated delayed refill, monotonic expiry and cooldown. The extreme condition was not deliberately recreated.

A separate 160-pair run gave P95 32.27 → 31.56 ms with 40 ms lead and 27.64 → 29.61 ms for repeated calls. Launching a fresh Node process with the bundled executor for each command, 100 AB/BA pairs, produced total P50 62.57 → 63.12 ms and P95 86.95 → 80.68 ms including exit. The P95 saving interval was −5.00 to 18.42 ms. This last control excludes full app startup and does not establish a cold-process gain.

Four alternating resource trials per arm included Node startup and cleanup. CPU per command rose from 23.78 to 25.24 ms at one and 24.01 to 25.28 ms at four. Up to four **unused** helpers held up to 6.33 MiB RSS each. Summing RSS can count shared pages more than once. A deliberate 221 ms start suppressed standby until recovery. Disposal, expiry and parent exit left zero helpers in the probes.

## Final CLI confirmation

After adding the constant `NODE_ENV` to the restricted helper environment and stopping the test VM, another 50 alternating paired blocks per width produced 7,000 verified zero-delay dispatches with no command over 100 ms. The release helper checksum matched the control. The shared Mac reported load averages between 9.3 and 11.7. Changes in host load confound any comparison between windows. Compare arms within each window.

| Simultaneous fresh bindings | Commands per arm | P50 before → after (ms) | P95 before → after (ms) | P95 reduction | 95% interval on P95 saving (ms) |
| --------------------------- | ---------------: | ----------------------: | ----------------------: | ------------: | ------------------------------: |
| 1                           |              500 |           30.46 → 24.90 |           43.97 → 39.26 |         10.7% |                    0.75 to 7.08 |
| 2                           |            1,000 |           31.50 → 25.39 |           41.39 → 37.35 |          9.8% |                    3.02 to 5.12 |
| 4                           |            2,000 |           37.04 → 30.10 |           47.81 → 44.04 |          7.9% |                    2.84 to 4.71 |

The medians fell 18.3%, 19.4% and 18.7%. The 95% intervals on median savings were 4.47–6.65, 5.20–6.97 and 6.43–7.53 ms. Only width one cleared both preregistered tail criteria in this window, at least 10% and an interval above zero. The earlier run did not establish a reliable gain. At width one the median time outside the child dropped from 6.31 to 3.03 ms while median child time changed from 21.08 to 20.80 ms.

The very first burst of each new executor had P95 40.37 → 42.03, 41.91 → 40.04 and 48.19 → 47.34 ms for widths one, two and four. The first two bursts together gave 44.84 → 45.24, 41.91 → 39.94 and 49.03 → 47.34 ms. Bursts three to ten gave 43.23 → 35.25, 41.04 → 35.89 and 47.33 → 42.66 ms. Position indicates eligibility, not confirmed consumption. For 100 alternating pairs launching a fresh Node process with the bundled executor, P50 including exit was 56.97 → 59.23 ms and P95 was 74.81 → 74.86 ms. The P95 saving interval of −9.77 to 6.55 ms gives no evidence of faster process startup. This test excludes full CLI initialization.

Four paired resource trials of 53 bursts each gave median CPU per command of 20.88 → 21.60 ms (+3.4%) at width one and 21.21 → 21.84 ms (+3.0%) at width four. Peak sampled RSS per spare was 6.33 MiB. The median peak RSS reported by wait4 was 78.4 → 78.9 MiB and 81.9 → 82.1 MiB respectively. This last metric does not sum simultaneous helpers. The configured upper bound is four spares per executor.

See `short/production500.json`, `short/production500-stats.log`, `short/production-groups.log`, `short/resources-production.log`, `short/probe-production.log`, `short/production.sha` and `repeat/process-production*.log` in the local evidence directory.

## Kubernetes measurements

The local evidence directory `phase4/repeat` contains the post-restart cluster measurements. The test used real K3s v1.35.0+k3s1 on one dedicated arm64 VM with three CPUs and 3 GiB RAM, a loopback registry, digest-pinned BusyBox and a cross-compiled musl sandboxd bundle. Checksums matched the saved release checksums. No user cluster or managed tenant was modified.

The ignored `live_single_use_standby` harness uses the production provider, ledger, preparation semaphore, supervisor gate and cleanup. It checks one unique Pod per dispatch, a blank workspace, no service account token, a matching marker after release and no handoff to a different scope. The timer runs from burst submission through verified marker readback via kubectl. It includes preparation waits and the client process. It excludes repository checkout, a live model, WAN latency and desktop RPC. The supervisor fixture invokes a short shell script. The separate production-path driver tests exercise full admission and placement.

Each policy runs two passes of six bursts at each width, in A/B/B/A order. Each pass starts empty. After each of the first five bursts the harness waits for concurrent cleanup and replenishment. The control is the compatible one-spare configuration. The first control pass preceded the last cooldown and overfill hardening, the second used the final binary. The adaptive cap was four. Both use a 120 s TTL, provider limit nine, and one repeated eligible scope. Earlier single-slot results are retained separately in `cluster/`. The interrupted overfill run is excluded. The live test now asserts exact settled inventory.

| Concurrency | Returning hits after replenishment | Returning verified P50 / P95 (ms) | All hits including initial cold burst | All verified P95 (ms) |
| ----------: | ---------------------------------- | --------------------------------- | ------------------------------------- | --------------------- |
|           1 | 10/10 → 10/10                      | 112.5 / 144 → 117.5 / 215         | 10/12 → 10/12                         | 5,957 → 4,392         |
|           2 | 10/20 → 20/20                      | 1,992 / 4,094 → 158 / 221         | 10/24 → 20/24                         | 4,094 → 3,731         |
|           4 | 10/40 → 40/40                      | 3,976.5 / 4,079 → 233 / 258       | 10/48 → 40/48                         | 4,706 → 4,622         |

These are descriptive percentiles. At one, P95 is the maximum of ten returning samples and went up. The first control also paid for a registry pull. At four, actual **hit-only** P95 went from 225 to 258 ms. The large reduction across returning bursts comes from avoiding three misses. A cold fraction exceeding 5% can still dominate the overall P95.

| Concurrency | Settled standby count | Peak sampled Pod memory (MiB) | CPU per verified command (ms) | Median full burst cycle (ms) |
| ----------: | --------------------- | ----------------------------- | ----------------------------- | ---------------------------- |
|           1 | 1 → 1                 | 8.92 → 7.64                   | 67.4 → 68.3                   | 4,171.5 → 4,173              |
|           2 | 1 → 2                 | 15.74 → 19.54                 | 68.0 → 69.7                   | 7,977 → 4,265                |
|           4 | 1 → 4                 | 21.16 → 24.43                 | 66.8 → 68.7                   | 8,099.5 → 8,101              |

A quarter-second cgroup v2 sampler was joined to Kubernetes event UIDs for every one of the 168 Pods. Memory is the sum of sampled memory.current across matching Pods, including active and terminating Pods. CPU uses the last observed cumulative usage per UID. Short peaks and final CPU increments can be missed. These measurements exclude the control plane, host client and VM overhead. The fixture is deliberately small. Real reservations at width four grow from 150 to 600 millicores, 128 to 512 MiB memory and 128 to 512 MiB ephemeral storage. Actual usage cannot replace the reservation when calculating admission.

After the final foreground result, filling two blanks took another 3.82 s median, four took 7.85 s. With two simultaneous fillers, four-way cycle time was essentially unchanged. In a separate pair of immediate four-way bursts, the second burst scored 1/4 versus 2/4 hits but P95 was **4,096 versus 4,163 ms**. Those requests still waited for preparation permits. With four additional unseen digest pairs, A/B/B/A, all 16 starts missed. P50 was 4,453.5 versus 4,330 ms and P95 was 4,653 versus 4,963 ms (only eight per arm). The registry log confirms both manifests for every fresh pair. This does not demonstrate a faster uncached launch.

The live pressure check reclaimed a Pod already being created and verified no remaining instance before granting the larger foreground lease in 2,027 ms. Its separate cold and ready commands completed in 4,638 and 163 ms. The final namespace listing contained no Pods, Jobs or network policies. The temporary cluster was stopped.

## Regression checks

- Rust sandbox pool with Docker, Kubernetes and E2B enabled, 495 passed and nine ignored. E2B client, 36 passed. Separate Kubernetes and E2B build without Docker, 496 passed and five ignored. Default build, 353 passed and three ignored. The live fixture above ran explicitly.
- Jest with the real release helper, 184 passed across five suites. Scoped ESLint, catalog generation and parity, Rust architecture and CLI JavaScript build with native prebuild passed. Chromium verified the actual editor in English at 1280 px and Chinese at 390 px with keyboard validation, save, reload and clear.
- The shared checkout still reported 95 root and eight CLI TypeScript diagnostics outside the affected files, including the MCP and plugin TUI controllers. Global translation lint reported 34 unrelated missing keys and the co-location gate flagged eight plugin files. The root check initially caught a missing required NODE_ENV on the new restricted environment. It now uses a constant production value consistent with the other native bridges. The follow-up check had no diagnostics on changed paths.
- The desktop setting needs a pinned agent bundle and takes effect on next launch. Servers use the provider file at startup. The raw placement stream includes the target and actual hit for eligible successful requests. No new dashboard or deployment was made.

## Reproduction notes

Run `cargo test -p cognia-sandbox-pool --features docker,kubernetes,e2b --lib live_single_use_standby -- --ignored --nocapture` only with a disposable loopback K3s kubeconfig, namespace `sandbox-bench` and the fixture registry at `localhost:5000`. Use the digests from `refs.json` for `COGNIA_LIVE_IMAGE` and `COGNIA_LIVE_BUNDLE`. Set `COGNIA_LIVE_PAIRS=6`, `COGNIA_LIVE_WIDTH` to 1, 2 or 4 and `COGNIA_LIVE_CAP` to 1 or 4. For the immediate pair use two rounds and `COGNIA_LIVE_BACK_TO_BACK=1`. Unset width and the back-to-back flag for the pressure check. The local evidence files include the registry script, measured samples, UID join, comparison scripts and resource traces.
