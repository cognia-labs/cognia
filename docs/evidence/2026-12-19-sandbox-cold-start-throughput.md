# Evidence ledger · Remote cold starts and continuous demand

- Status: verifying
- Lane: deep
- Created: 2026-12-19
- Updated: 2026-12-19
- Related: [Plan](../plans/2026-12-19-sandbox-cold-start-throughput.md), [earlier measurements](2026-12-19-sandbox-adaptive-standby.md)

## Original request

> Optimize remote cold starts, replenishment and burst P95 under pressure. Measure real resource consumption and regress isolation.

## Knowledge

| ID  | Statement                                                                         | State       | Basis                                                       | Depends on |
| --- | --------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------- | ---------- |
| G1  | Reduce first-command latency under competing demand without relaxing confinement. | Agreed      | User request                                                | -          |
| O1  | The three install stages run as serial init containers.                           | Verified    | Pod events, manifest and legacy command tests               | -          |
| O2  | A refill competes for four preparation slots and can occupy two.                  | Verified    | prewarm.rs and paired live control                          | -          |
| O3  | A positive-grace delete is polled every second.                                   | Verified    | terminate_pod and watch-red.log                             | -          |
| H1  | One verified installer process can reduce cold and refill times.                  | Verified    | ABBA, new digests and Pod events                            | O1         |
| H2  | A deletion watch produces a repeatable material reclaim improvement.              | Invalidated | Ten alternating pairs missed the noise or effect threshold  | O3         |
| O5  | Neither cleanup nor delayed replenishment met the adoption threshold.             | Verified    | Pressure trials, disposal.log and P/Q                       | O2, O3     |
| O4  | Polling adds phase-dependent marker delay.                                        | Verified    | 60 pairs on Linux                                           | -          |
| H3  | A one-shot notification can reduce marker wait while preserving authorization.    | Verified    | Linux and K3s control, malicious and unrelated marker tests | O4         |
| H4  | Delaying all refills until after a burst pair lowers P95 in both conditions.      | Invalidated | Four-wide candidate P and Q                                 | O2         |

## Problem frame

Measure each burst from submission to checked output, including permits and control-plane calls. Account for repeated workloads independently of preheated hits. Separate isolated contention from incidental host stalls.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                           |
| ------------ | ------ | ----------------------------------------------------- |
| scale        | medium | One isolated node and the existing provider budget    |
| technical    | high   | Multiple image versions, reaping and queue deadlines  |
| coupling     | high   | Bundle CLI, manifest, settings and release artifact   |
| requirement  | medium | Cold and refill distributions have different controls |
| verification | high   | VM, live registry and kernel counters                 |
| risk         | high   | Cross-run workspace reuse or a false stop signal      |

## Risks

| ID  | Risk (impact)                             | Severity | Source | Claim                                                     | Refuted by                                             |
| --- | ----------------------------------------- | -------- | ------ | --------------------------------------------------------- | ------------------------------------------------------ |
| R1  | Wrong bundle or incomplete copy           | high     | O1     | Exact pin and all checks retained                         | Different digest optimized or missing libc accepted    |
| R2  | Isolation lost or capacity released early | high     | O2, O3 | Same locked manifest, fresh Pod and authoritative removal | Token, residual file, duplicate Pod or early admission |
| R3  | Biased percentiles or hidden resource use | high     | O2     | Separate workloads and observed CPU cost                  | Missing slow run or leaked reserves                    |
| R4  | Deployment control unavailable            | medium   | O1     | Setting validates and survives save                       | Edited pin lost on reopening                           |

## Verification obligations

| ID  | Risk | Method                                                            | Independence | Evidence                                                          | Coverage                                                                | Status |
| --- | ---- | ----------------------------------------------------------------- | ------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------- | ------ |
| V1  | R1   | Native binary, malformed link, Dockerfile, Rust Pod serialization | tool         | installer-red.log and installer-green.log, manifest-green.log     | Retry, digest mismatch and locked-down init                             | passed |
| V2  | R2   | UID, marker, stale-watch and cleanup assertions                   | real-env     | repeat/                                                           | UID, egress witness, separate workspaces, read-only volume and shutdown | passed |
| V3  | R3   | Opposite-order comparison with cgroup snapshots                   | real-env     | contract.md and repeat/                                           | Normal, CPU pressure and new layers                                     | passed |
| V4  | R4   | Form round trip and both languages                                | real-env     | editor/results.md                                                 | Chromium and in-memory storage                                          | passed |
| V5  | R2   | Linux supervisor with controlled release timings and Rust review  | real-env     | gate-pairs.log, checks/linux-install.log and checks/umask-red.log | No early release, unrelated events and strict umask                     | passed |
| V6  | R4   | Preflight localization and wiring audits                          | subagent     | English and Chinese split files plus generated catalogs           | Settings to Host and manifest                                           | passed |

## Decisions

| ID  | Date       | Decision                                                            | Action     | Based on | Reversal trigger                                     |
| --- | ---------- | ------------------------------------------------------------------- | ---------- | -------- | ---------------------------------------------------- |
| D1  | 2026-12-19 | Require explicit compatible digest independent of TTL.              | implement  | O1       | Any mismatch selects combined command                |
| D2  | 2026-12-19 | Measure queue, refill and consumption separately.                   | experiment | O2       | Higher cost or skipped cold results                  |
| D3  | 2026-12-19 | Test earlier authoritative confirmation after delete.               | experiment | O3       | No material reclaim gain or watch changes stop proof |
| D4  | 2026-12-19 | Remove deletion watch and keep the existing refill schedule.        | stop       | O5       | Repeatable benefit in both measured regimes          |
| D5  | 2026-12-19 | Wake the existing marker validator once, then fall back to polling. | implement  | O4, H3   | Early start, CPU regression or missed release        |

## Residual risks

| ID  | Residual                            | From   | Why still open                                        | Next action                                                               | Status |
| --- | ----------------------------------- | ------ | ----------------------------------------------------- | ------------------------------------------------------------------------- | ------ |
| X1  | Full release and multi-node latency | R1, R3 | Disposable single node, fixture images                | Canary on the intended cluster with the real published bundle and traffic | open   |
| X2  | Signed desktop settings integration | R4     | Browser writes in memory and Rust persists separately | Check the signed desktop build after restart                              | open   |

## Outcome

| ID  | Signal                 | How / when measured                                       | Result                                                            | Status  |
| --- | ---------------------- | --------------------------------------------------------- | ----------------------------------------------------------------- | ------- |
| M1  | Verified cold launch   | 24 commands per arm on previously unseen image pairs      | P95 6,011 → 2,868 ms, median 4,575 → 2,523 ms                     | met     |
| M2  | Standby refill         | Ten four-wide replenishments per arm                      | Median 7,845.5 → 3,841 ms, 0.51 → 1.04 Pods/s                     | met     |
| M3  | Back-to-back latency   | 24 four-wide second-wave commands per arm                 | P95 4,237 → 2,053 ms normally and 5,516 → 3,864 ms under CPU load | met     |
| M4  | Pressure stability     | Second-wave hits and dispersion at width four             | Hits 11 → 9 out of 24, MAD 190.5 → 250.5 ms                       | not-met |
| M5  | Earlier cleanup signal | Two alternating sets of ten pairs                         | No qualifying improvement, change withdrawn                       | not-met |
| M6  | Isolation              | Fresh Pod identities, active control and read-only checks | All checked outputs verified, no leftover workloads or policies   | met     |

## Scope and method

All measurements are dated 2026-12-19. The test node ran K3s v1.35.0+k3s1 in its own Colima VM with 3 vCPUs and 3 GiB on an arm64 Mac. The shared host had other activity. The Host path ran the actual Rust test-profile pool and Kubernetes provider, a fixed admission result and a test shell supervisor. The node used containerd, a loopback registry, BusyBox, a release Linux arm64 musl sandboxd and synthetic 4 MiB layers on both pinned images. The common and libc fixtures were minimal. The warm run used cached images. The fresh run changed both digests and checked actual registry GETs. The base layer was shared. No result measures a full published agent bundle, WAN registry, checkout, model, production admission or desktop UI time.

The timer starts at wave submission before acquiring a permit and ends at a successful kubectl readback of the expected per-workspace key. A **hit** is assignment of a ready standby. It can still have waited for a prepare permit. **Refill** starts at the last verified output and ends with completed replenishment concurrent with destruction. This measures residual wait. Throughput divides the number of replenished Pods by median elapsed seconds. A **pair** keeps all first-wave Pods alive, submits another wave immediately, then cleans up. Pair time adds the two measured wave maxima, excluding bookkeeping in between. CPU pressure adds two busy workers under one transient systemd quota of 180% of one CPU. It leaves the same sandbox limits in place.

The [plan](../plans/2026-12-19-sandbox-cold-start-throughput.md) records thresholds and reproduction. Values in ms use nearest-rank P95 over commands unless labeled otherwise. MAD is median absolute deviation. The waves within a pair and commands sharing a wave are correlated. With fewer than 20 observations P95 equals the maximum. These are descriptive percentiles, unsuitable for a service guarantee. Raw run identifiers below refer to the local `phase5` evidence directory.

## Diagnosis and discarded experiments

The first four passes A/B/B/A (files A, B, C, D) compared three vs one init on the same polling bundle, including the experimental deletion watch in B/C. They covered 576 verified commands. A used the prior test driver. B, C and D use the production permit handoff on ledger wait. Keep the first run, including a 23 s cold wave and a 13 s second wave during host load. The C/D comparison alone also favors one init. Four-wide second-wave P95 was 4,250 ms for D vs 2,976 ms for C. The matched final comparison below supersedes this initial test.

| Initial experiment                              |      Three init | One init and deletion watch |
| ----------------------------------------------- | --------------: | --------------------------: |
| Median refill at width 1, ten cycles per policy |           3,765 |                     1,756.5 |
| Median refill at width 2, ten cycles per policy |           3,808 |                       1,758 |
| Median refill at width 4, ten cycles per policy |         7,896.5 |                     3,789.5 |
| Fresh median and P95 at width 4                 |   4,427 / 4,822 |             2,357.5 / 2,577 |
| Second-wave P95 at width 4                      |           8,215 |                       2,976 |
| Second-wave P95 at width 4 under CPU pressure   |           7,958 |                       3,857 |
| Replenished P95 at widths 1, 2, 4               | 271 / 227 / 253 |             272 / 255 / 264 |

- **Reclaim.** Ten alternating pairs with an exhausted ledger gave 2,033.5 vs 1,644.5 ms median, 2.5 vs 359 ms MAD and 2,042 vs 2,066 ms P95. The difference was below twice the larger MAD. Ten more pairs measuring normal disposal after one result gave 4,040 vs 3,911 ms, only 3.2% better. The experiment used an extra watch to request an authoritative GET earlier. Dropped it, including its test-only changes.
- **Refill timing.** Deferring replenishment until after a pair (P/Q, 12 second-wave outputs per case) produced ordinary P95 of 3,073 ms and CPU-loaded P95 of 3,141 ms. The ordinary case missed the required gain and neither variant delivered any second-wave hits. This bounds the tested delay policy only. Keep the existing capped two concurrent fills.
- **Release delay.** Combining init alone left a warm-path regression. Randomized offsets in the 200 ms polling interval exposed it. In 60 alternating Linux pairs, marker release through command output went from 78.43 to 2.60 ms median, 36.36 to 1.44 ms MAD and 168.73 to 6.38 ms P95. Both arms stayed blocked before release. This separate microbenchmark excludes Kubernetes. It led to the Linux notification change.

## Linux wakeup under Kubernetes

Four more passes U/V/W/X (168 commands) kept the same one-init Host, experimental delete policy and cached sandbox image. Only the bundle binary changed. After one excluded prime, the first wave of each six-round pass started cold. The other five waves waited for replenishment and all hit. The subsequent strict-umask correction is included in the final comparison.

| Width | Replenished commands per policy | Poll median / P95 | Notify median / P95 | Sampled Pod CPU ms per command, full run |
| ----: | ------------------------------: | ----------------: | ------------------: | ---------------------------------------: |
|     1 |                              10 |         119 / 229 |           109 / 135 |                            48.60 → 49.20 |
|     2 |                              20 |       210.5 / 242 |           154 / 238 |                            47.50 → 52.78 |
|     4 |                              40 |         207 / 265 |         180.5 / 214 |                            46.70 → 47.62 |

The two-wide tail barely changed. The real readback includes an API round trip and up to one additional 20 ms shell check interval after command startup. The readback adds latency even for a ready Pod.

## Matched final comparison

E/F/G/H reverses order on the current test binary. E/H select the polling bundle and legacy three init containers. F/G select the final bundle and its one-init path. For fresh pulls alone all four passes used the final binary in the bundle with 12 separate digest pairs, isolating the init count. Other runs compare the complete change. Both configurations kept the same per-Pod resources, adaptive maximum of four standbys, 120 s expiry, two background fills and four prepare permits. Some of the first control ran alongside a low-priority host build. Both orders are retained.

| Workload                    | Commands per policy in row | Hits before → after | Median before → after | MAD before → after | P95 before → after | P95 change |
| --------------------------- | -------------------------: | ------------------: | --------------------: | -----------------: | -----------------: | ---------: |
| Fresh digest ×4             |                         24 |               0 → 0 |     4,575.0 → 2,523.0 |       496.5 → 93.5 |      6,011 → 2,868 |     -52.3% |
| Replenished ×4              |                         40 |             40 → 40 |         237.5 → 161.0 |         20.5 → 7.5 |          291 → 214 |     -26.5% |
| Immediate ×1                |                          6 |               2 → 2 |     3,782.5 → 1,849.0 |      317.0 → 164.5 |      4,186 → 2,014 |     -51.9% |
| Immediate ×2                |                         12 |               4 → 4 |     4,049.5 → 1,956.0 |      849.0 → 426.5 |      4,906 → 2,776 |     -43.4% |
| Immediate ×4                |                         24 |             12 → 12 |     4,124.5 → 2,040.5 |         60.5 → 7.0 |      4,237 → 2,053 |     -51.5% |
| Immediate ×4 under CPU load |                         24 |              11 → 9 |     5,042.5 → 2,167.0 |      190.5 → 250.5 |      5,516 → 3,864 |     -29.9% |

Replenishing four ready Pods took 7,845.5 → 3,841.0 ms median and 8,031 → 4,573 ms P95, across ten cycles per policy. Median throughput was 0.51 → 1.04 Pods/s. Each arm delivered 40 hits after settled replenishment. Including the two initial cold waves, all-command P95 was 4,363 → 2,307 ms.

For the immediate cases the table above counts only second-wave commands. Each pass contains three pairs per width. Initial permit wait ends at first acquisition, so it excludes any later ledger wait. The next table shows P95 values. The last two columns are pair completion in each run order.

| Width and load              |  First permit | Second-wave maximum |     Pair E → F |     Pair H → G |
| --------------------------- | ------------: | ------------------: | -------------: | -------------: |
| Immediate ×1                |         0 → 0 |       4,186 → 2,014 |  8,409 → 4,028 |  8,095 → 4,470 |
| Immediate ×2                |         0 → 0 |       4,906 → 2,776 |  8,126 → 4,206 |  8,451 → 4,195 |
| Immediate ×4                | 3,992 → 1,869 |       4,242 → 2,057 |  8,812 → 4,649 |  8,277 → 4,472 |
| Immediate ×4 under CPU load | 4,849 → 2,537 |       8,090 → 3,934 | 12,441 → 6,509 | 10,699 → 6,909 |

## Resource cost

The reservation for a settled pool of four remained 600m CPU, 512 MiB memory, 512 MiB ephemeral storage and 256 MiB volume. Cgroup v2 sampling every 150 ms covers starts, execution, cleanup and unclaimed spares. The CPU estimate adds the maximum observed cumulative CPU for each Pod UID and divides by all delivered commands, including the first waves. Memory is the highest concurrent sum of memory.current across sampled Pod cgroups. Short spikes and CPU since the final sample may be missed. Node utilization uses whole-VM /proc/stat deltas every 0.5 s, excluding idle and iowait, and includes the load generator and K3s.

| Workload                    | All commands per policy | CPU ms per command | Pod-seconds per command |      Peak MiB |   Node busy % |
| --------------------------- | ----------------------: | -----------------: | ----------------------: | ------------: | ------------: |
| Fresh digest ×4             |                      24 |      65.44 → 47.71 |             8.31 → 5.95 | 23.51 → 19.75 | 16.32 → 17.49 |
| Replenished ×4              |                      48 |      68.73 → 46.85 |             9.08 → 6.35 | 26.11 → 28.34 | 21.73 → 31.21 |
| Immediate ×1                |                      12 |      74.41 → 51.49 |            11.25 → 8.28 | 13.45 → 13.29 | 13.12 → 16.24 |
| Immediate ×2                |                      24 |      75.86 → 54.31 |             11.9 → 9.24 | 31.43 → 26.89 | 21.86 → 24.58 |
| Immediate ×4                |                      48 |       67.0 → 46.43 |             9.39 → 6.26 | 35.04 → 38.34 | 23.42 → 27.55 |
| Immediate ×4 under CPU load |                      48 |      66.95 → 47.67 |            11.58 → 7.92 | 33.48 → 37.16 | 75.73 → 80.16 |

All 408 commands in the final comparison and 792 in the earlier comparisons had distinct Pod UIDs. Each had the expected init events and one sandbox start. We matched all requests to cgroup samples and charged unclaimed Pods created inside the trial windows. The 24 fresh digest pairs produced one manifest GET per reference for a total of 48. Isolation, disposal, priming and admission-pressure probes are additional to those counts. The namespace was empty of Pods, Jobs and NetworkPolicies after testing. Namespace deletion still timed out at 45 s. A second workload check was empty. The entire isolated VM was then shut down and removed without overriding finalizers. This does not verify namespace reclamation on a long-running cluster.

The four-wide ordinary case held hit count constant at 12 of 24. Initial permit P95 fell from 3,992 to 1,869 ms. A hit after waiting still had a median of 2,040 ms, almost identical to the 2,041 ms on a miss. Faster provisioning releases permits earlier. A larger warm pool alone would not remove that queue.

Under the CPU workload, second-wave hits went from 11/24 to 9/24 and one extra unused Pod was observed on the new path. Estimated Pod CPU per delivered command fell 29%, while peak summed memory grew by 3.68 MiB and the node was busier over a shorter interval. The fraction of time with some CPU pressure in the VM increased from 26.93% to 30.91%. At least 1,928 MiB of memory remained available. This is a CPU and admission-pressure test. It does not characterize memory exhaustion, eviction, image-GC storms or multiple nodes.

The control had a single 8,090 ms outlier under load. The new path reduced the maximum to 3,934 ms, yet its MAD increased from 190.5 to 250.5 ms. Command P95 under pressure was 1.88 times the candidate's unloaded value. Until a production canary confirms reserve sizing, retain the existing cap and monitor permit wait, readiness, active fill count, spare age, denied scheduling, command duration and unused Pod-seconds separately. Use both tail latency and wasted capacity to decide whether to change the cap.

## Isolation and regression boundaries

- The Dockerfile installation step succeeded in a live Pod using the fixture image. The CLI tests covered an escaping symlink, recovery after a partial copy, idempotent reruns, all three completion markers and refusal of a conflicting libc flag before writing. The actual release Dockerfile and full runtime artifacts still need a release build.
- The provider manifest test compared every field except the init list against the legacy object, then checked the single container against the legacy security and volume settings. Runtime probes used separate ordinary and policy-restricted Pods. In all four latest-image probes, the policy was associated with the Pod UID, service-account credentials were absent, the bundle rejected writes with a read-only error and the workspace canary was absent before writing. The test sink responded to the control Pod both before and after each denied sandbox request. The original test wrapper rejected its own teardown call. Those two controls were deleted explicitly and the corrected probe cleaned up both repeat runs.
- Preflight review surfaced a difference in ledger permit handoff, a missing CLI conflict case and the effect of restrictive umask on new directories. The final comparison uses identical permit handling, both CLI and internal tests reject the conflict, and a red test reproduced the lockout. The fix applies mode 0700 only on successful creation. A separate Linux run with a four-descriptor budget verified successful polling without an active inotify watch. The first fallback probe ran as the guest account and could not create the root gate. It was repeated as the actual supervisor UID. No test grants authority based on an event.
- Chromium verified English desktop and Chinese narrow layouts, invalid data, keyboard input, accessible error text, save, reopen and clearing the field using an in-memory store. Rust separately exercised desktop settings save, reload, invalid updates and retention of the last good file. Localization and wiring reviews confirmed both catalogs and the path through Host validation.

## Checks

| Check                                                                      | Result                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cargo test -p cognia-sandbox-pool --features docker,kubernetes,e2b --lib` | 497 passed, nine ignored. Drove the ignored K3s fixture separately.                                                                                                                                                                                 |
| Pool with `kubernetes,e2b` and default feature builds                      | 498 passed, five ignored and 353 passed, three ignored. A low-priority run of the first configuration timed out once at build.rs:1586. The unchanged cancellation test passed three isolated retries and the full rerun.                            |
| `cargo test -p cognia-sandboxd`                                            | 156 passed on macOS. The 16 Linux start-gate tests also passed in the VM.                                                                                                                                                                           |
| `cargo test --manifest-path src-tauri/Cargo.toml`                          | 987 library, two binary and two macOS integration tests passed. One ignored.                                                                                                                                                                        |
| E2B client and bundle-specific checks                                      | 36 Rust tests and 38 Node tests passed. No cloud-provider deployment.                                                                                                                                                                               |
| Settings                                                                   | 101 Jest tests in eight suites, scoped lint, typecheck, catalog build, consistency, sorting and i18n lint passed.                                                                                                                                   |
| Architecture and formatting                                                | Rust layer audit passed with its app-shell size warning. The rustfmt differences in remote_prep.rs matched the baseline line for line. The other changed Rust files passed rustfmt.                                                                 |
| Broader checks                                                             | Full lint found four unused variables in account-prototype and chat-detail-prototype. The combined image suite passed 60 of 61, failing on the server Dockerfile missing lib/artifacts/runtime/storage-protocol.ts. Neither belongs to this change. |
| Colocated tests                                                            | Final check passed with zero new gaps. Two gateway panels flagged during concurrent work were resolved outside this change.                                                                                                                         |
