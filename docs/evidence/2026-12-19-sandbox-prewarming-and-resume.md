# Evidence ledger · first dispatch, warm Pods and snapshot resume

- Status: verifying
- Lane: deep
- Created: 2026-12-19
- Updated: 2026-12-19
- Related: [plan](../plans/2026-12-19-sandbox-prewarming-and-resume.md), [baseline](2026-12-19-sandbox-startup-and-scheduling.md), ADR-0221, ADR-0231, ADR-0269

## Original request

> Reduce first-command startup and tail latency. Implement and validate warm pools, image preload and snapshot recovery with resource and isolation comparisons.

## Knowledge

| ID  | Statement                                                                                      | State    | Basis                                                      | Depends on |
| --- | ---------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------- | ---------- |
| G1  | Make the first verified command faster without sharing workspaces or escaping resource limits. | Agreed   | User request, 2026-12-19                                   | -          |
| O1  | A newly bound session can overlap an empty helper handshake with other work.                   | Verified | macOS release helper, short/stats.log                      | -          |
| O2  | The Pod has three init steps before the supervisor start gate.                                 | Verified | Real K3s, cluster/warm-pairs.log                           | -          |
| O3  | Image cache hits alone did not improve verified demand latency here.                           | Verified | 11 unique image pairs per arm, cluster/prefetch/results.md | -          |
| O4  | E2B can preserve memory and disk and reports paused retention through the API.                 | Observed | Provider documentation, local HTTP contract tests          | -          |
| H1  | Moving creation ahead of demand reduces wait on exact hits.                                    | Verified | 22 alternating K3s pairs                                   | O2         |

## Problem frame

G1 concerns time visible after dispatch. Count preparation, misses, idle reservation and teardown separately. Report the cost of keeping a spare even when it is never used. The Kubernetes result ends at a verified command in a real container. A model response, repository checkout, application dependencies and managed-cloud network transit are outside that interval.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                           |
| ------------ | ------ | --------------------------------------------------------------------- |
| scale        | medium | One worker and one spare per provider driver                          |
| technical    | high   | Process lifetime, cancellation, Kubernetes identity, memory retention |
| coupling     | high   | Session binding, admission, capacity and remote deployment            |
| requirement  | medium | Report visible latency and total work independently                   |
| verification | high   | K3s available, hosted E2B unavailable                                 |
| risk         | high   | Credentials, retained work and billed instances                       |

## Risks

| ID  | Risk (impact)                       | Severity | Source | Claim                                                                 | Refuted by                                                        |
| --- | ----------------------------------- | -------- | ------ | --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| R1  | Reusing shell or scope              | high     | O1     | Each command receives fresh policy and child                          | Same child PID or shared helper on changed scope                  |
| R2  | Stale or foreign workspace          | high     | O2     | Same identity, one handoff, empty workspace                           | Different owner can claim, or same Pod used twice                 |
| R3  | Resource starvation                 | high     | O2     | Atomic headroom check, charged through confirmed disposal             | Last foreground slot consumed or unconfirmed delete frees charge  |
| R4  | Untrusted image executed by preload | high     | O3     | Only the trusted helper runs                                          | Target command or privileged mount in Job                         |
| R5  | Lost or misassigned state           | high     | O4     | Bounded pause, fresh identity check and preservation on failed resume | Active snapshot, destroyed state or fallback after failed connect |

## Verification obligations

| ID  | Risk   | Method                                                    | Independence | Evidence                                                         | Coverage                                                                               | Status  |
| --- | ------ | --------------------------------------------------------- | ------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------- |
| V1  | R1     | Real sandboxed Bash and process probes                    | real-env     | short/results.md, 250 matched pairs                              | Idle retirement, generation and independent shells                                     | passed  |
| V2  | R2, R3 | K3s and driver tests                                      | real-env     | cluster/warm-pairs.log, warm-confirm.log, snapshot/all-final.log | Empty mounts, UID, no token, saturation, expiry, concurrent claims and failed disposal | passed  |
| V3  | R4     | Real registry trace, Job cancellation and manifest checks | real-env     | cluster/prefetch/results.md                                      | 22 cache hits and zero demand GETs                                                     | passed  |
| V4  | R5     | HTTP adapter and deterministic scheduler tests            | tool         | snapshot/repeat-final.log                                        | Eight cases repeated 12 times, including 503, cancellation and live streams            | passed  |
| V5  | R5     | Independent filesystem checkpoint and fork                | real-env     | snapshot/docker/results.md                                       | Guest Docker and separate mount archive, no memory                                     | passed  |
| V6  | R5     | Hosted memory restore, provider metrics and billing       | real-env     | No E2B credential configured                                     | Cloud results unavailable                                                              | blocked |

## Decisions

| ID  | Date       | Decision                                                                        | Action    | Based on | Reversal trigger                                                    |
| --- | ---------- | ------------------------------------------------------------------------------- | --------- | -------- | ------------------------------------------------------------------- |
| D1  | 2026-12-19 | Schedule one empty CLI helper after binding.                                    | implement | O1       | Idle CPU or immediate-dispatch regression                           |
| D2  | 2026-12-19 | Allow one speculative ephemeral Pod per driver after a successful admitted run. | implement | H1       | Low hit rate, excess idle cost or waits                             |
| D3  | 2026-12-19 | Run preload manually before a forecast burst.                                   | implement | O3       | Registry savings do not justify preload resources                   |
| D4  | 2026-12-19 | Opt in to pausing persistent E2B overflow only with verified finite retention.  | implement | O4       | Missing retention confirmation, unacceptable resume latency or cost |

## Residual risks

| ID  | Residual                      | From   | Why still open                                 | Next action                                                                            | Status |
| --- | ----------------------------- | ------ | ---------------------------------------------- | -------------------------------------------------------------------------------------- | ------ |
| X1  | Production and hosted E2B P95 | V6     | No managed cluster or E2B token was configured | Repeat on a disposable tenant with production-size images and separate restore billing | open   |
| X2  | Tail under contention         | R1, R3 | Short K3s sample and varying macOS host load   | Track lead, misses, hit rate and provider queue time in a longer canary                | open   |

## Outcome

| ID  | Signal                          | How / when measured                       | Result                                               | Status         |
| --- | ------------------------------- | ----------------------------------------- | ---------------------------------------------------- | -------------- |
| M1  | First CLI completion P95        | 100 pairs, 40 ms lead                     | 48.76 to 40.34 ms                                    | met            |
| M2  | First K3s verified command P95  | 22 pairs, ready hit                       | 4115 to 242 ms                                       | met            |
| M3  | Faster image-only verified exec | 11 pairs                                  | Median 1796.9 to 1847.4 ms                           | not-met        |
| M4  | Fewer hot idle runtimes         | Three eligible fixture instances, cap one | Three to one, no new provision on resume             | met            |
| M6  | Immediate first command         | 50-pair repeat and 180-triple follow-up   | An initial regression did not reproduce consistently | not-met        |
| M5  | Hosted memory restore P95       | No managed tenant                         | Unmeasured                                           | not-measurable |

## Measurements and rollout

The local evidence bundle is `phase3/` in the run artifacts for 2026-12-19. Measurements use the working tree based on `7824f28ad6` including the preceding sandbox work. Percentiles use nearest rank. Alternating AB/BA reduces order bias. Each suite has a different workload and timer.

### First dispatch

The actual Node executor used the same release helper on Apple Silicon for both arms. Each new binding ran a confined `/bin/bash -c 'printf ok'` with networking off. The delay before dispatch was simulated. No delay is inserted in the product. Validate exactly one first-output event, expected output, empty stderr, no timeout and exit zero.

| Lead                    | Pairs | Dispatch P50 before → after (ms) | Dispatch P95 (ms) | Paired bootstrap 95% interval for P95 gain (ms) |
| ----------------------- | ----: | -------------------------------: | ----------------: | ----------------------------------------------: |
| 0 ms                    |    50 |                    28.69 → 28.48 |     50.76 → 47.39 |                                  −8.40 to 13.31 |
| 40 ms                   |   100 |                    37.90 → 27.14 |     48.76 → 40.34 |                                   3.03 to 13.87 |
| 150 ms under contention |   100 |                    69.32 → 42.60 |   247.35 → 196.31 |                                −47.34 to 237.94 |

For 40 ms lead, first output P95 went from 46.13 to 37.89 ms. Dispatch wall time minus reported child duration, computed per trial, went from 7.26 to 3.01 ms median and 17.25 to 9.45 ms P95. Child duration P95 stayed near 36 ms. With high host load, first-output P95 increased from 180.80 to 188.27 ms. Both no-lead and high-load completion intervals include zero. The optimization moves handshake latency out of the dispatch path where time is available.

A second run using the freshly built release helper, after shutting down K3s, repeated the 40 ms benefit for completion P95 (61.14 to 48.50 ms, 100 pairs, 95% gain interval 5.33 to 18.45 ms). Its median change from 43.19 to 39.65 ms was inconclusive. Immediate dispatch regressed in those 50 pairs, P50 33.76 to 42.79 ms and P95 49.84 to 60.12 ms. This breached the immediate regression threshold for that run.

To separate the hook from worker retirement and run order, the follow-up used 180 triples, cycling through all six orders 30 times. Immediate P50/P95 was 36.14/58.39 ms on the baseline, 36.65/54.18 ms with the hook, and 37.53/53.75 ms on the new executor without the hint. Median and P95 gain intervals both included zero against both controls. This does not establish a consistent immediate win or rule out sporadic regressions. No runs were discarded. See `short/confirmation/stats.log` and `short/confirmation/zero-stats.log`.

A burst of 64 hints created one unused worker. It used 6,352 KiB RSS, expired by 5.4 s and did not survive host exit. Thirty isolated launches used 3.18 ms median CPU for the helper. A bound runtime, cwd or protected-root change prevents sharing. Retirement closes an idle worker or drains an active one. An unavailable worker cannot relax confinement. See `short/bench.mjs`, `short/stats.log`, `short/long-stats.log` and `short/probe.log`.

### Single-use Kubernetes standby

Changes made in the remote provider editor take effect on the next app launch. Leave `prewarmSecs` blank to disable. For a controlled canary, start at 30 seconds on an isolated provider with enough room for the live instance, a spare and a foreground start. The allowed range is 10–300. Only a successful ephemeral launch can trigger a fill. Persistent runtimes, delegated registry auth, workspace port overrides and custom environment variables are ineligible. The provider, owner, repository, ref, branch and effective request must match. A ready Pod gets a new random identity at creation, remains behind the start gate and never returns to the pool after handoff. Admission, image checks, probe, clone and supervisor release still run on demand. A busy slot or miss follows normal provisioning. Placement reports `prewarmed: true` on a hit.

Only one speculative operation can hold the provider slot. It cannot queue for capacity, use reserved headroom or take the last available preparation permit. A larger foreground request can interrupt an in-progress readiness wait after the API confirms creation. Creation and UID-checked cleanup must still finish before the lease is returned. The host checks idle expiry on its 15 s sweep. A failed removal keeps its lease until the provider confirms disposal. The Pod's original hard lifetime bounds a host crash and continues through handoff. Operators should budget a full extra Pod and watch for long readiness timeouts or misses. Clear the field to stop new fills. Drain the old driver before replacement and verify owned Pods are gone.

A private ARM64 K3s 1.35.0 node used three vCPUs and 3 GiB, containerd 2.1.5, a loopback registry and cached immutable images. The real provider created fresh Pods with all three bundle stages and the Linux musl `cognia-sandboxd` gate. A fixed shell command verified an empty workspace and absent service token, then wrote its own runtime key. The timer ended after a separate kubectl exec read the marker. The admission fixture supplies a size class. This measures the provider and gate, excluding Git, the agent and a model. The separate one-second cgroup probe on pair zero is excluded. The current reproduction also runs one pressure check outside these timers before the first pair.

| Timer                      | Fresh P50 / P95 (ms) | Ready hit P50 / P95 (ms) |
| -------------------------- | -------------------: | -----------------------: |
| Advance preparation        |                0 / 0 |            3854.5 / 3877 |
| Demand to ready            |        3852.5 / 3882 |                    5 / 7 |
| Through supervisor release |          3879 / 3925 |                  28 / 35 |
| Through verified command   |          3964 / 4115 |                106 / 242 |
| Preparation plus demand    |          3964 / 4115 |              3963 / 4093 |

All 22 pairs favored the prepared arm on demand, 10 of 22 including preparation. Paired bootstrap P95 gain including preparation ranged from −116 to 506 ms. The hit rate was forced for this comparison. No fleet-wide P95 follows from it. With 22 samples the second slowest sets P95. The 22-pair cohort preceded the interruption changes. Two extra pairs passed after tightening ledger and cleanup checks. On a fresh isolated node, two more trials interrupted the spare after Pod creation. The foreground request took all four ledger slots after 2020 and 2024 ms respectively, with zero remaining Pods before either grant was accepted. Four subsequent fresh/hit pairs also passed. See `cluster/preemption-live.log` and `cluster/preemption-repeat.log`. Each Pod reserved 150m CPU, 128 MiB memory and 128 MiB ephemeral storage with a 64 MiB workspace cap. The warm main container reported 761,856 bytes memory.current at the end of the one-second probe and a 795 µs CPU increase including measurement overhead. This single cgroup reading excludes image storage, init phases and node services. The namespace had zero Pods, Jobs and policies after teardown.

To reproduce on a disposable isolated loopback cluster, build the Linux ARM64 musl sandboxd and supply a trusted digest-pinned sandbox and bundle at localhost:5000. See `cluster/registry.py` and `cluster/refs.json`. Set KUBECONFIG, COGNIA_LIVE_IMAGE and COGNIA_LIVE_BUNDLE to the isolated config path and the two sha256 digests, and COGNIA_LIVE_PAIRS to 22. Create the dedicated sandbox-bench namespace. Run `cargo test -p cognia-sandbox-pool --features docker,kubernetes,e2b --lib live_single_use_standby -- --ignored --nocapture`. Remove the namespace when finished.

### Image preload

Follow the [operator guide](../../deploy/k8s/README.md#preload-sandbox-images-on-an-eligible-node) for the optional Job. The prefetch test used unique digest pairs with small synthetic layers and a separate workload from the full gate benchmark. All 22 image references hit the cache. On-demand manifest GETs fell from 22 to zero and median observed pull time from 106 ms to zero. Ready median rose from 1570.9 to 1647.7 ms. Verified exec P95 rose from 2072.6 to 3587.2 ms, the maximum of 11 samples with one 1978 ms exec outlier. Only one of 11 pairs improved. The Job took 5937.9 ms median, with 10m CPU and 16 MiB each of memory and ephemeral storage. Both arms transferred about 9.17 MiB per digest pair, at different times. Cached layers persist until node GC. Do not add the Job to the demand path. Stop scheduling it if misses or cache churn offset the benefit.

### Snapshot recovery

Leave `maxHotIdle` blank to disable E2B automatic pause. A value of 0 pauses all eligible idle persistent instances. The [E2B persistence API](https://docs.e2b.dev/sandbox/persistence) defines the finite paused retention field. A positive value up to maxConcurrent retains the most recently idle set. Only a successfully delivered, same-host runtime with no sessions, claims, delivery or active connection can qualify. A two-second sweep budget and single in-flight operation bound contention. The idle window must have more than 120 seconds left. Remaining hard lifetime must cover at least the larger of one hour and remaining idle time, plus 120 seconds. Verify provider retention by readback before pausing and retain the original lease, idle clock and hard deadline. An unverified runtime identity or failed memory resume refuses the attachment. Failure or cancellation preserves the original idle deadline. A non-memory warm attach retains its earlier retry behavior. Clearing the cap stops automatic pauses. Previously paused instances resume on matching demand or expire under existing limits.

The scripted three-instance test paused two and retained all three reservations totaling 4500m CPU, 12288 MiB RAM, 30720 MiB ephemeral storage and 61440 MiB volume. The provider tests include real HTTP against a local test server. This does not measure hosted resource use, cost or latency.

A separate Docker engine experiment used stopped BusyBox containers, no network, non-root UID 65534, a fresh bind mount for each restore and synthetic data. [Docker commit excludes mounted data](https://docs.docker.com/reference/cli/docker/container/commit/), so workspace archives were measured separately. Each cohort had two warmup pairs and 20 alternating pairs. The setup-heavy task generated data and computed eight hashes. P50/P95 went from 263.35/288.30 to 86.54/95.63 ms. CPU median fell from 125.17 to 25.81 ms, peak cgroup memory median from 6.10 to 3.79 MiB. Stop plus capture took 192.35 ms, producing 1,970,859 compressed layer bytes and 532,480 archive bytes. The observed cost pays back after two reuses of a prepared source. Trivial work regressed from 74.81/81.38 to 76.44/93.01 ms. Concurrent sibling mutations remained isolated, generation markers matched and tmpfs was excluded. This engine benchmark does not exercise hosted process memory. Kubernetes uses emptyDir, which lacks a CSI volume to restore. No cross-project cloning or CSI restore path was added.

## Regression checks

Run `cargo test --offline --locked -p cognia-sandbox-pool -p cognia-e2b --features docker,kubernetes,e2b --lib` for the native suites. The final combined run passed 525 tests with 9 explicitly ignored. The default sandbox-pool build passed 347 tests with 3 ignored. The Kubernetes and E2B build without Docker passed 490 with 5 ignored. These configurations overlap. The final standby and memory suite passed 21 cases in each of 12 repetitions, with the opt-in live test excluded. See `checks/combined.log`, `checks/default.log`, `checks/nodocker-green.log` and `checks/repeat.log`. The live standby case was also invoked separately. Five focused Jest suites passed 176 tests. The separate four-suite provider-editor run passed 66, overlapping those five. Seven operator tests passed. English desktop and Chinese narrow-screen Chromium checks used the real editor and save transformation in a local harness. They exercised validation, clearing, zero and reopening. They did not write a native provider configuration.

The release helpers and `pnpm cli:build --js-only` passed after retrying a disk-full build lock. The architecture audit, generated locale consistency and scoped lint passed. The root and CLI type checks reported 93 and 6 diagnostics respectively, with none in the changed paths. The global test co-location audit still flagged eight plugin files. The global localization lint flagged 34 keys outside this scope. Do not refresh the baselines to bypass these gates.
