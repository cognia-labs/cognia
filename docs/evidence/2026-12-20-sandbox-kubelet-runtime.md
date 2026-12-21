# Evidence ledger · Sandbox Pod lifecycle and CPU limits

- Status: verifying
- Lane: deep
- Created: 2026-12-20
- Updated: 2026-12-20
- Related: [Plan](../plans/2026-12-20-sandbox-kubelet-runtime.md), [previous provider measurements](2026-12-20-sandbox-foreground-scheduling.md)

## Original request

> Determine how kubelet, containerd, init containers and CPU throttling affect Pod startup and readiness. Improve pressured P95, warm supply and rare tails under concurrency. Validate resource use, isolation and regression behavior.

## Knowledge

| ID  | Statement                                                                                    | State        | Basis                                  | Depends on |
| --- | -------------------------------------------------------------------------------------------- | ------------ | -------------------------------------- | ---------- |
| G1  | Improve response within existing limits and policy.                                          | Agreed       | User request                           | -          |
| O1  | Generic PLEG polls every second on this release.                                             | Verified     | Kubernetes v1.35.0 kubelet.go          | -          |
| O2  | The initial 79 cold requests showed roughly 747 ms median between init exit and main create. | Verified     | Guest CRI logs, task events, Pod watch | O1         |
| O3  | Only two of these Pods showed nonzero throttled periods over their sampled lifetimes.        | Verified     | cgroup v2 cpu.stat                     | -          |
| H1  | Earlier readiness can improve claim latency and the supply of blanks between waves.          | Hypothesized | Matched worker switch                  | O2         |

## Problem frame

Separate provider queuing, worker lifecycle, Host proof and independent identity readback. Count fast hits and late hits separately. The prewarmed Pod's startup happened in the background and must not be added to its claimant's wall time.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                        |
| ------------ | ------ | -------------------------------------------------- |
| scale        | medium | One disposable worker                              |
| technical    | high   | Asynchronous task events and a fallback path       |
| coupling     | high   | Kubelet, CRI, pool, guest kernel and control plane |
| requirement  | medium | Separate limits and load shapes                    |
| verification | high   | Need per-Pod data and a counterfactual             |
| risk         | high   | A feature gate affects an entire worker            |

## Risks

| ID  | Risk (impact)        | Severity | Source | Claim                                                       | Refuted by                                                          |
| --- | -------------------- | -------- | ------ | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| R1  | Silent fallback      | high     | O1     | A strict read-only checker can reject inconclusive profiles | Successful check despite no events or restart                       |
| R2  | Isolation regression | high     | G1     | Admission and proof stay intact                             | Wrong UID, data carryover, writable bundle, allowed traffic or leak |
| R3  | Tail under pressure  | high     | O2     | Compare all completed requests with the same caps           | Missing waves, failed proof, OOM or higher P95                      |

## Verification obligations

| ID  | Risk | Method                            | Independence | Evidence                                         | Coverage                                                      | Status |
| --- | ---- | --------------------------------- | ------------ | ------------------------------------------------ | ------------------------------------------------------------- | ------ |
| V1  | R1   | Deterministic profile tests       | tool         | checks/node.log                                  | Counter and process guards                                    | passed |
| V2  | R2   | UID, policy and canary assertions | real-env     | isolation/observations.jsonl                     | Workspaces, egress, cleanup                                   | passed |
| V3  | R3   | Forward and reverse comparisons   | real-env     | repeat/commands.csv and stages.csv               | Load, quota and reclaim                                       | passed |
| V4  | R1   | Read-only wiring review           | subagent     | Provider, installed mount, runbook, draft and UI | Admission, masking, test and locale coverage, runtime linkage | passed |

## Decisions

| ID  | Date       | Decision                                                                               | Action     | Based on | Reversal trigger                                  |
| --- | ---------- | -------------------------------------------------------------------------------------- | ---------- | -------- | ------------------------------------------------- |
| D1  | 2026-12-20 | Reject the evented pilot. Compare one-init and preinstalled layouts with generic PLEG. | experiment | O1, O2   | Fallback or P95 regression                        |
| D2  | 2026-12-20 | Leave CPU limits untouched and probe heavier installs separately.                      | implement  | O3       | Sustained pre-ready throttling on a real workload |

## Residual risks

| ID  | Residual                    | From | Why still open                                      | Next action                                                        | Status |
| --- | --------------------------- | ---- | --------------------------------------------------- | ------------------------------------------------------------------ | ------ |
| X1  | Managed multi-node behavior | R3   | Single VM and fixture layers                        | Canary the actual published bundle and runtime on isolated workers | open   |
| X2  | Worker compatibility        | R1   | Image volumes and mount flags depend on each worker | Keep image volumes opt-in and verify each RuntimeClass             | open   |

## Outcome

| ID  | Signal                                             | How / when measured                                                    | Result                                                           | Status         |
| --- | -------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------- |
| M1  | Lower primary verified latency                     | Forward and reverse, 240 per arm pooled                                | P50 2375 → 1443.5 ms, P95 3493 → 2123 ms                         | met            |
| M2  | Improve immediate reuse                            | Zero additional rest, 96 per arm                                       | 20 → 26 warm claims                                              | met            |
| M3  | Lower foreground and standby costs                 | Main matrix with repeats, 516 per arm                                  | Pod CPU 56.70 → 40.44 ms per request, Pod-seconds 6.44 → 4.75    | met            |
| M4  | Eliminate sporadic seven-second single-init stalls | Main matrix and three-permit stress                                    | None in either main arm. The historical stall did not reproduce. | not-measurable |
| M5  | Preserve identity and isolation                    | Per-request proof, independent identity readback and network witnesses | 48/48 isolated, no cross-trial UID reuse                         | met            |

## What shipped

[Build target](../../deploy/bundle/Dockerfile) → [provider editor](../../components/settings/remote-sandboxes/remote-sandbox-provider-editor.tsx) → [draft codec](../../lib/sandbox/remote-sandbox-draft.ts) → [Kubernetes provider](../../crates/cognia-sandbox-pool/src/remote/kubernetes.rs). The operator pins both the admitted release and its exact layout selector. The [runbook](../../deploy/k8s/README.md#optional-preinstalled-bundle) covers process-wide scope and rollback. The default artifact and the one- and three-stage installer paths remain available. Runtime code never enables a kubelet gate.

An image-volume match removes the staging container and its scratch volume. The installer and manifest checks move into image assembly. Only the installed root is eligible. The provider checks the server-admitted source and mount before release, including subpaths and nested mounts. A changed or missing source triggers UID-scoped cleanup. RuntimeClass, secret references, resources, workspace, service token policy, deny rules, marker gate and proof are unchanged. A higher hit rate must not come from reusing a previously claimed Pod.

## Why this path

- [Init containers](https://kubernetes.io/docs/concepts/workloads/pods/init-containers/) run serially. A cached 16-request, four-wide comparison under normal load had 4/16 hits in each case. Three stages produced verified P50/P95 of 4080.5/4678 ms. One produced 1973.5/2009 ms.
- [Kubelet v1.35.0](https://github.com/kubernetes/kubernetes/blob/v1.35.0/pkg/kubelet/kubelet.go) configures generic PLEG to relist at one second. The init task itself was short. A much larger delay came between task exit and the subsequent create, followed by a second wait for observed readiness.
- A pilot enabled [EventedPLEG](https://kubernetes.io/docs/tasks/administer-cluster/switch-to-evented-pleg/) on the disposable worker. [containerd](https://github.com/containerd/containerd/blob/v2.1.5/internal/cri/server/container_events.go) delivered events. A dedicated interval saw 16 sandboxes, 32 starts, 213 latency samples, one connected stream, zero errors and zero relists. Yet 16 mixed-pressure requests had P50/P95 of 5051/5916 ms, with only two hits. Main start to API readiness alone had a median of 3298 ms. The [evented source](https://github.com/kubernetes/kubernetes/blob/v1.35.0/pkg/kubelet/pleg/evented.go) updates the global cache timestamp every five seconds. This is consistent with the spacing. There is no pod-worker stack trace establishing exact causality. The drop-in was removed, the worker restarted and fresh generic relists verified. The [diagnostic CLI](../../deploy/k8s/sandbox-node-profile.mjs) rejects missing activity, reconnections and incomparable samples. Long samples sometimes reported different process start timestamps as the VM clock moved. Those pairs failed closed. Short fresh intervals confirmed polling, including 48 sandboxes and 48 starts on the four-permit volume run.
- [Image volumes](https://kubernetes.io/docs/tasks/configure-pod-container/image-volumes/) depend on the runtime. On this K3s pair an attempted subPath mount exposed the original image root, verified by directory listing and a missing supervisor at the expected path. The accepted artifact has no subPath dependency. The release remains specific to Kubernetes workers that can execute from the read-only mount.
- [Kubernetes CPU limits](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/) and [cgroup v2 counters](https://docs.kernel.org/admin-guide/cgroup-v2.html) motivated separate per-Pod measurements. A busy node alone does not establish Pod throttling. The operator should tune a measured install workload and retain CPU enforcement.

## Measurement contract

A fresh disposable ARM64 K3s v1.35.0+k3s1 VM with 3 vCPUs, 3 GiB, containerd 2.1.5-k3s1 and cgroup v2 ran both sides. No external cluster, tenant data, model, Git checkout or cloud credentials. A real musl sandboxd built from this workspace ran against a minimal BusyBox fixture with a real installer and manifest. A local registry served the ordinary installer and its preinstalled tree under separate pinned digests. Cached pulls, matching executable and manifest, different layer layouts and sizes. This measures the whole layout change. It does not estimate first registry pull costs of the full Agent distribution.

- A and D use one init container. B and C use the image volume. A/B cover all eleven cells. C/D repeat the three primary cells in reverse scenario and implementation order. The optional event trial, startup primes, quota sensitivity, final guard confirmation and isolation probes are separate. Same hardware and warm image cache after restart, no randomization. Some supplementary runs overlapped low-priority builds on the host.
- Three pairs of waves per cell. Fire wave two while wave one still holds its instances. Wait for confirmed cleanup after each pair. Normally wait another five seconds, or zero in continuous mode. The first wave starts without a populated pool. Four-blank cap including in-flight work, 120-second standby lifetime, adaptive preparation ceiling eight unless specified. Per-Pod requests equal limits at 150m CPU, 128 MiB memory and 128 MiB ephemeral storage, with 64 MiB workspace. The Host limits 1350m or 1152 MiB independently reduce 17 instance slots to nine. These are provider budgets, separate from kernel enforcement.
- Pressure used two CPU workers in a separate service capped at 180%, or 1130 MiB of anonymous memory and repeated reads through 256 MiB of cache with MemoryHigh 1216 MiB, MemoryMax 1408 MiB and no swap. Mixed combines both. Require active pressure at completion, memory.high events in reclaim cells and no pressure OOM. CPU and memory PSI are guest-wide `some` stall fractions. Busy includes stress and control-plane work.
- Start the timer before permit acquisition. Include Pod work, command release, Host identity check and an independent readback. Percentiles use nearest rank over commands, median averages the middle pair. Requests in a wave are correlated. Small cells and repeated primary cells cannot establish fleet probabilities. Fast hits complete under one second. The verified counts include slower fallback proofs.
- Join each command by name and UID to scheduling events, guest API watches, containerd operation logs and task notifications. API times are observer arrivals. Task deltas include delivery overhead. Cgroup snapshots every 50 ms and node samples every 500 ms estimate costs. Report maximum observed CPU per UID, integrated Pod-seconds and peak summed memory.current, including unused starts. Very short peaks or final increments may be missed. Per-stage percentiles do not add.

## Cold Pod lifecycle

Only foreground misses, 343 before and 338 after. Values are median / P95 milliseconds. The application-level comparisons below include hits as well.

| Interval                       | One init        | Image volume    |
| ------------------------------ | --------------- | --------------- |
| API add to scheduled watch     | 25.3 / 64.7     | 28.6 / 63.0     |
| Scheduled to RunPodSandbox     | 336.5 / 382.9   | 337.2 / 382.5   |
| RunPodSandbox                  | 206.2 / 404.4   | 186.9 / 380.1   |
| Sandbox return to first create | 13.8 / 45.0     | 12.7 / 46.2     |
| Init create to task start      | 109.0 / 204.1   | absent          |
| Init task start to exit event  | 2.8 / 15.7      | absent          |
| Exit event to main create      | 623.0 / 1092.2  | absent          |
| Main create to task start      | 117.2 / 192.5   | 102.5 / 189.6   |
| Main start to observed Ready   | 962.4 / 1113.6  | 540.1 / 1024.2  |
| Add to Ready                   | 2525.3 / 3026.8 | 1316.7 / 1803.8 |

## CPU sensitivity

In the regular cold-request sample, 17/343 and 14/338 Pods showed throttling over sampled lifetimes. The combined observed count was 31 throttled periods. A separate test added 768 small 4 KiB files to the installed common tree, launched eight real Pods per batch, and ran 50/150/300/300/150/50m with matching request and limit. The timer stops at API readiness. These Pods waited at the command gate. They do not count toward verified commands.

| CPU  | Pods throttled before Ready | Throttled / elapsed periods | Init median / P95 ms | Add to Ready median / P95 ms |
| ---- | --------------------------- | --------------------------- | -------------------- | ---------------------------- |
| 50m  | 16/16                       | 122/240                     | 293.4 / 304.1        | 2861.7 / 2915                |
| 150m | 10/16                       | 10/146                      | 70.5 / 124.6         | 2873.3 / 3007.2              |
| 300m | 0/16                        | 0/134                       | 26.9 / 56.9          | 2855 / 2901.4                |

Extra CPU accelerated installation, with little movement in the observed readiness median. No quota increase was deployed.

## Response by order

| Arm | N   | Hits | Fast | Q > 1s | Waits | P50    | MAD   | P95  | P99  | Max  | CPU ms/cmd | Pod-s/cmd | Unused |
| --- | --- | ---- | ---- | ------ | ----- | ------ | ----- | ---- | ---- | ---- | ---------- | --------- | ------ |
| A   | 120 | 37   | 24   | 11     | 0     | 2186.5 | 842.5 | 3449 | 3577 | 4256 | 56.19      | 6.47      | 0      |
| B   | 120 | 39   | 33   | 4      | 0     | 1368.5 | 459.5 | 2009 | 2192 | 2645 | 39.82      | 4.48      | 0      |
| C   | 120 | 42   | 33   | 8      | 0     | 1592.5 | 511   | 2195 | 2308 | 2392 | 40.16      | 4.72      | 0      |
| D   | 120 | 38   | 25   | 10     | 0     | 2687   | 395.5 | 3657 | 3898 | 3910 | 54.66      | 6.07      | 0      |
| AD  | 240 | 75   | 49   | 21     | 0     | 2375   | 633.5 | 3493 | 3898 | 4256 | 55.42      | 6.27      | 0      |
| BC  | 240 | 81   | 66   | 12     | 0     | 1443.5 | 472.5 | 2123 | 2308 | 2645 | 39.99      | 4.6       | 0      |

## Response by scenario

| Wave / slots             | N each | Hits    | Waits | Permit P95  | P50             | P95         | Max         | ≥7s   |
| ------------------------ | ------ | ------- | ----- | ----------- | --------------- | ----------- | ----------- | ----- |
| 2 / 9 normal             | 12     | 6 → 6   | 0 → 0 | 0 → 0       | 1007 → 471      | 2721 → 1274 | 2721 → 1274 | 0 → 0 |
| 4 / 9 mixed              | 48     | 28 → 28 | 0 → 0 | 2660 → 1470 | 2505 → 1484     | 2924 → 2054 | 2959 → 2084 | 0 → 0 |
| 4 / 17 mixed, CPU cap    | 24     | 14 → 14 | 0 → 0 | 2730 → 1742 | 2759 → 1502     | 2992 → 2025 | 3002 → 2081 | 0 → 0 |
| 4 / 17 mixed, memory cap | 24     | 14 → 13 | 0 → 0 | 2516 → 1482 | 2631.5 → 1682   | 3101 → 2000 | 3134 → 2894 | 0 → 0 |
| 4 / 17 mixed             | 24     | 8 → 8   | 0 → 0 | 1 → 0       | 2710.5 → 1584   | 3059 → 2086 | 3141 → 2127 | 0 → 0 |
| 8 / 17 normal            | 48     | 14 → 14 | 0 → 0 | 2 → 794     | 2125 → 1015     | 2880 → 1981 | 2971 → 1982 | 0 → 0 |
| 8 / 17 CPU               | 48     | 14 → 14 | 0 → 0 | 2 → 1       | 3127 → 1823     | 3438 → 2084 | 3530 → 2113 | 0 → 0 |
| 8 / 17 memory            | 48     | 14 → 14 | 0 → 0 | 886 → 1     | 2089.5 → 1013   | 3036 → 1151 | 3074 → 1860 | 0 → 0 |
| 8 / 17 mixed             | 96     | 27 → 27 | 0 → 0 | 316 → 2     | 3008.5 → 1836.5 | 3748 → 2244 | 4256 → 2645 | 0 → 0 |
| 8 / 17 no gap            | 96     | 20 → 26 | 0 → 0 | 1719 → 686  | 2133 → 1023     | 3045 → 1862 | 3132 → 1879 | 0 → 0 |
| 8 / 25 normal            | 48     | 14 → 14 | 0 → 0 | 866 → 433   | 2151 → 1018.5   | 3097 → 2087 | 3098 → 2123 | 0 → 0 |

## Utilization including unclaimed Pods

| Wave / slots             | Unused | CPU ms/cmd    | Pod-s/cmd   | Peak MiB      | Busy %        | Free MiB          | CPU PSI %       | Memory PSI %  |
| ------------------------ | ------ | ------------- | ----------- | ------------- | ------------- | ----------------- | --------------- | ------------- |
| 2 / 9 normal             | 0 → 0  | 55.74 → 39.62 | 7.21 → 5.3  | 26.2 → 9.32   | 23.12 → 23.02 | 1965.04 → 1943.39 | 12.036 → 12.47  | 0 → 0         |
| 4 / 9 mixed              | 0 → 0  | 53.1 → 38.01  | 6.22 → 4.85 | 35.03 → 18.46 | 81.33 → 80.78 | 738.2 → 755.68    | 32.297 → 32.468 | 0.459 → 0.447 |
| 4 / 17 mixed, CPU cap    | 0 → 0  | 56.77 → 39.49 | 6.27 → 4.82 | 33.72 → 13.84 | 81.99 → 82.27 | 805.34 → 771.49   | 32.854 → 33.976 | 0.484 → 0.374 |
| 4 / 17 mixed, memory cap | 0 → 0  | 55.67 → 37.42 | 6.34 → 5.65 | 37.04 → 14.75 | 82.82 → 81.16 | 785.01 → 762.16   | 34.932 → 31.273 | 0.487 → 0.368 |
| 4 / 17 mixed             | 2 → 2  | 59.08 → 39.69 | 7.75 → 6.5  | 44.15 → 16.95 | 81.29 → 78.03 | 764.52 → 753.99   | 34.543 → 29.882 | 0.432 → 0.377 |
| 8 / 17 normal            | 0 → 0  | 57.7 → 41.16  | 5.82 → 4.07 | 63.77 → 21.46 | 40.7 → 42.27  | 1907.75 → 1877.43 | 26.94 → 27.632  | 0.001 → 0.006 |
| 8 / 17 CPU               | 0 → 0  | 57.41 → 39.44 | 7.18 → 5.42 | 60.93 → 16.93 | 86.78 → 86.37 | 1838.61 → 1858.22 | 45.268 → 46.368 | 0.013 → 0.001 |
| 8 / 17 memory            | 0 → 0  | 56.61 → 40.88 | 5.87 → 3.94 | 60.51 → 21.66 | 42.74 → 46.51 | 722.05 → 725.09   | 28.725 → 31.106 | 0.309 → 0.263 |
| 8 / 17 mixed             | 0 → 0  | 56.71 → 42.11 | 7.32 → 5.55 | 61.71 → 20.9  | 87.59 → 86.58 | 660.33 → 708.47   | 47.751 → 47.032 | 0.69 → 0.595  |
| 8 / 17 no gap            | 0 → 0  | 55.3 → 38.85  | 5.25 → 3.51 | 64.45 → 19.63 | 57.38 → 66.01 | 1780.77 → 1812.04 | 38.446 → 44.114 | 0 → 0         |
| 8 / 25 normal            | 0 → 0  | 61 → 45.14    | 6.96 → 4.86 | 67.06 → 19.27 | 40.19 → 45.48 | 1835.35 → 1844.75 | 26.636 → 31.048 | 0.001 → 0     |

## Reading the results

The three primary comparisons improved P50 and P95 in both orders. All eleven cells improved verified P95. Across all 516 responses per arm, P50/P95 fell from 2229/3301 to 1099.5/2084 ms. Host proof P95 fell from 3166 to 1947 ms. Under one second completions grew from 123 to 200, including 123 to 145 warm hits. Two unused Pods were measured per arm.

Limits remain visible. At 8/17 under combined pressure claims remained 27/96. At 4/17 with a memory cap they dropped 14 → 13. At 8/17 under normal load permit P95 went from 2 to 794 ms while verified P95 fell from 2880 to 1981 ms. Continuous bursts raised guest busy from 57.38% to 66.01% as more work finished per second. Do not infer a universal hit-rate or node CPU win.

## Additional checks

With 17 slots and eight requests per wave, both pressures and no added rest, three preparation permits produced P50/P95 4045.5/6748 → 2094/4008 ms, maximum 6871 → 4067 ms and 5 → 9 hits out of 48. Four permits produced 2451/5409 → 1836/3341 ms and 12 → 15 hits. At three permits queue P95 reached 4845 ms in the single-init control. These are sensitivity probes. Keep the existing adaptive ceiling and remeasure on target hardware.

The final post-admission guard was added after the main B/C series. The identical Pod layout was rechecked with the final binary on another 120 commands. Verified P95 was 1818 ms on continuous bursts, 2568 ms at 8/17 mixed and 1968 ms at 4/9 mixed. Hits were 11, 14 and 14 respectively. The final sample is separate.

The live isolation suite used the final binary, two widths, four waves each. Every sandbox had its own UID, a private empty workspace, all three install markers, a read-only pinned root, no service account token and a matching UID-owned deny policy. An unrestricted witness reached the same sink before and after the denied connection attempt. The initial eight-wide check inherited a nine-instance budget from the previous run and was rejected before creating any workload. The rerun used its intended seventeen slots.

The editor was checked in English and Chinese using the real component, draft codec and a local browser harness with in-memory persistence. It rejected collisions and preserved and cleared the selector across reopening. The dashboard exercises eleven scenarios, seventeen scenario/order combinations at desktop and mobile widths. The distribution test ran the exact final assembly and both targets with a minimal fixture as input on the disposable Docker engine. It verified executable and manifest equality, the three marker hashes and the installer entrypoint. The full release build and registry delivery are outside these results.

### Where seven seconds returned

On the legacy three-init path, the same 8-wide mixed-pressure run with the minimum three permits, 17 slots and no rest between cleaned-up pairs produced 30/48 responses ≥7 s. Twelve of those exceeded seven seconds in permit wait alone. Among these 30, median permit wait was 5128.5 ms, subsequent Pod work was 3805 ms and the remaining release and proof took 238 ms. The per-request breakdown shows sequential starts tying up the front of the queue. It does not prove that a historical single-init outlier had the same cause.

| Layout at three permits    | N   | Claims | Permit P95 | Verified P50 | P95   | Max   | ≥7s |
| -------------------------- | --- | ------ | ---------- | ------------ | ----- | ----- | --- |
| Three stages               | 48  | 6      | 8714       | 8209         | 12729 | 14036 | 30  |
| One stage                  | 48  | 5      | 4845       | 4045.5       | 6748  | 6871  | 0   |
| Preinstalled, first run    | 48  | 9      | 2211       | 2094         | 4008  | 4067  | 0   |
| Preinstalled, after legacy | 48  | 7      | 2099       | 1939.5       | 3037  | 3682  | 0   |

These single-worker sensitivity runs used the same arrival schedule. The workers had cached images and no artificial sleep in the foreground path. Supplemental results overlap neither the eleven-cell matrix nor the primary repetitions. A zero count is a sample observation, not a claim about the next burst.

### Verification and boundaries

- The provider ignored-test switch exercises the real provisioner. The mounted fixture was prepared by running the compiled installer and packaging the installed tree as a scratch layer. A separate offline Docker build used the exact production assembly tail with fixture upstream stages. It tested both targets, including the original entrypoint and three marker digests. These tests exclude full CLI payloads and release distribution.
- The final editor, codec, release, operator and provider checks passed. The sandbox-pool suite passed 520, ignored nine. A parallel run once hit the existing cancellation test's timeout during load. Both an immediate standalone retry and a complete two-thread run passed without assertion changes. The editor and draft passed 41 tests. Node deployment and bundle suites passed 49. The offline Tauri suite passed 987 library and four integration tests, with one ignored. Typecheck, lint, translation build and sort checks, colocated tests and Rust architecture checks passed. The architecture tool reports a pre-existing shell size advisory.
- Review caught a nested mount that could cover the pinned executable. A failing test reproduced it before the fix. Provider tests reject a stripped image source and a masked executable directory and check cleanup. The complete 48-request isolation pass used this final binary. No resources remained in the namespace before deletion and worker teardown.

### Reproduction

Use the [worker runbook](../../deploy/k8s/README.md#compare-sandbox-worker-lifecycle-updates). Run the ignored test `live_single_use_standby` with the Kubernetes, Docker and E2B features on a dedicated loopback K3s worker, namespace `sandbox-bench` and disposable localhost registry. Set `COGNIA_LIVE_IMAGE` and `COGNIA_LIVE_BUNDLE` to the respective digests from the sandbox and bundle repositories. Set exactly one of `COGNIA_LIVE_SINGLE_INIT=1` or `COGNIA_LIVE_IMAGE_VOLUME=1` with its matching artifact. Unset both for three stages. Use the `COGNIA_LIVE_` prefix for `HEALTH=inline`, `PAIRS=6`, `CAP=4`, `PREPARES=8`, `BACK_TO_BACK=1`, `WIDTH`, `INSTANCES`, `GAP_MS` and optional `CPU_MILLIS` or `MEMORY_MIB`. Require every Pod to terminate before moving to the next case. The local evidence directory includes request rows, UID joins, per-stage tables, monitor scripts and trial logs without a kubeconfig.
