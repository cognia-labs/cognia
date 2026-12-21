# Evidence ledger · Preparation permits and standby fairness

- Status: verifying
- Lane: deep
- Created: 2026-12-20
- Updated: 2026-12-20
- Related: [Shared refill accounting](2026-12-20-sandbox-refill-accounting.md)

## Decision summary

The scheduling change met the permit and fairness goals on this cluster. Under pressure, permit P95 fell 60.8%, the two-owner hit-rate gap narrowed from 21.53 to 2.78 points and the worst owner went from 20.14% to 32.64% hits. Under light load, verified median absolute deviation fell from 693.5 to 123 ms. The combined-pressure verification and memory guards remain open. Keep the configured limits and require an independent-node comparison before expanding deployment.

## Original request

Reduce preparation queue tails under resource pressure, unequal standby hit rates across scopes and jitter at low concurrency. Check paired bursts, quotas, resource consumption and isolation on real workers.

## Knowledge

| ID  | Statement                                                                          | State     | Basis                                                     | Depends on |
| --- | ---------------------------------------------------------------------------------- | --------- | --------------------------------------------------------- | ---------- |
| G1  | Preserve person and derived capacity ordering and one-use identity                 | Agreed    | ADR-0221 and ADR-0269                                     | —          |
| O1  | The claimant held a second permit while waiting for work that was already charged  | Verified  | Saturation regression test against the pre-edit build     | G1         |
| O2  | Only the most recent scope could retry after a release                             | Verified  | Reversed completion test against the pre-edit build       | G1         |
| O3  | A cold first start longer than the burst window hid demand during refill           | Verified  | 1200 ms paused-clock reproduction                         | O2         |
| H1  | Returning redundant permits can lower queue tails without increasing total latency | Contested | Lower queue P95 and slower combined-pressure verification | O1         |

## Problem frame

A foreground request enters through `docker.rs`, takes the existing preparation semaphore in `docker/leases.rs` and runs the remote branch in `docker/remote_prep.rs`. Scope classification occurs after admission. A matching in-flight blank already owns both a permit and a lease. A claimant waiting on it could occupy a second permit and delay unrelated work. The independent capacity queue protects person, derived and granted requests. Its ordering and final atomic checks remain unchanged.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                      |
| ------------ | ------ | ---------------------------------------------------------------- |
| scale        | medium | Two co-resident workers and overlapping waves                    |
| technical    | high   | Cancellation, lock handoff, release signals and deadlines        |
| coupling     | high   | Ledger, elastic permits, worker publication and owner identity   |
| requirement  | medium | Throughput, tails and the least served owner can diverge         |
| verification | high   | Matched workloads, reverse order, UID watch and resource samples |
| risk         | high   | Lost foreground progress or cross-owner access                   |

## Risks

| ID  | Risk (impact)                                        | Severity | Source | Claim                                                                   | Refuted by                                                    |
| --- | ---------------------------------------------------- | -------- | ------ | ----------------------------------------------------------------------- | ------------------------------------------------------------- |
| R1  | Deadlock, orphaned lease or lost reserve             | high     | G1, O1 | Yield only the matching waiter's permit and reacquire before proceeding | Missing permit, overcommit or late work after drain           |
| R2  | Starvation or cross-scope use                        | high     | O2     | Bound recovery per scope and keep immutable identities                  | A monopolized residual slot or wrong lease owner              |
| R3  | Shift wait to a later stage or cause low-load jitter | high     | H1, O3 | Count requeue time and check verified latency                           | Reversed order or resource cost contradicts the apparent gain |
| R4  | Pod isolation regression                             | high     | G1     | Preserve workspace, egress, mount, token and cleanup boundaries         | Negative control succeeds or witness fails                    |

## Verification obligations

| ID  | Risk | Method                                        | Independence | Evidence                                        | Coverage                                              | Status |
| --- | ---- | --------------------------------------------- | ------------ | ----------------------------------------------- | ----------------------------------------------------- | ------ |
| V1  | R1   | Paused-clock counterexamples and review       | subagent     | Rust preflight and pool suite                   | Queues, FIFO return, cancellation, timeout and expiry | passed |
| V2  | R2   | Demand and integration tests                  | tool         | Two completion orders and five continuous peers | Partial rounds, skew, pressure and lease owner        | passed |
| V3  | R3   | AB and BA on K3s                              | real-env     | See the paired results                          | Phase timings and resource cost                       | passed |
| V4  | R4   | Watch, positive controls and isolation probes | real-env     | See the isolation results                       | Health, scope, workspace, egress and deletion         | passed |

## Decisions

| ID  | Date       | Decision                                                                   | Action     | Based on | Reversal trigger                               |
| --- | ---------- | -------------------------------------------------------------------------- | ---------- | -------- | ---------------------------------------------- |
| D1  | 2026-12-20 | Keep the existing FIFO and release duplicate occupancy only under pressure | implement  | O1       | Delayed roomy request or ownership mismatch    |
| D2  | 2026-12-20 | Allocate bounded standby shares independently from foreground admission    | implement  | O2       | Persistent starvation or overcommit            |
| D3  | 2026-12-20 | Count an arrival overtaking a matching refill as overlapping demand        | implement  | O3       | Persistent increase in cost or low-load jitter |
| D4  | 2026-12-20 | Compare fresh pools in reversed orders                                     | experiment | H1       | Incomplete controls, missing UID or cache loss |

## Residual risks

| ID  | Residual                                              | From | Why still open                                                          | Next action                                                                          | Status |
| --- | ----------------------------------------------------- | ---- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------ |
| X1  | Physical cluster variability and production owner mix | R3   | Workers share one VM and a loopback registry                            | Replay production arrival traces on independent nodes                                | open   |
| X2  | Combined-pressure latency and memory exceeded guards  | R3   | Pod readiness and independent verification dominated the measured tails | Gate wider deployment on an independent-node trial separating first starts and pairs | open   |

## Outcome

| ID  | Signal                                        | How / when measured                                               | Result                                             | Status  |
| --- | --------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------- | ------- |
| M1  | Pressure permit P95                           | At least 10% improvement and same direction in both orders        | 756 → 296 ms. AB 756 → 188, BA 722 → 363           | met     |
| M2  | Two-scope fairness under pressure             | Raise worst hit rate and narrow gap                               | Worst 20.14% → 32.64%, gap 21.53 → 2.78 points     | met     |
| M3  | Low-load jitter                               | Widths 1 and 2, verified median absolute deviation in both orders | 693.5 → 123 ms pooled                              | met     |
| M4  | Combined-load verified latency guard          | No repeated increase above 10%                                    | P95 2307 → 2737 ms, follow-up 2269 → 2597 ms       | not-met |
| M5  | No starts over seven seconds                  | Main and supplementary trials                                     | 0 of 1896, maximum 5753 ms                         | met     |
| M6  | Resource guard                                | Sampled CPU per command and peak Pod memory within 15%            | All CPU +6.0% and peak +2.5%, pressure peak +23.9% | not-met |
| M7  | No overlapping identity or capacity violation | Watch order, lease assertions and isolation                       | 1912 unique command UIDs including isolation       | met     |

## Design and sources

1. [Tokio semaphore fairness](https://docs.rs/tokio/latest/tokio/sync/struct.Semaphore.html) documents FIFO ordering. The foreground uses one permit per request. There is no multi-permit head request in this path. Keep one FIFO and leave the key and capacity waits in their existing owners. Return at most one foreground permit per matching active fill. Race the candidates under a single bounded grace period. Drop all pending entry locks before reacquisition, then recheck published entries once. A late return cannot expire a healthy Pod. The worker retains its own permit, including when the caller is cancelled.
2. [Kubernetes API Priority and Fairness](https://kubernetes.io/docs/concepts/cluster-administration/flow-control/) describes classification, bounded concurrency and lending. Apply those ideas only to the provider's speculative inventory. Count actual charged blanks and in-flight workers. Divide four slots in successive rounds up to each overlapping scope's peak. Use earlier allocation counts for a partial round and rotate the snapshot each second even without a quiet gap. The comparison key includes owner, source, spec, runtime and network dimensions. No running Pod changes owner.
3. [AWS queue backlog guidance](https://aws.amazon.com/builders-library/avoiding-insurmountable-queue-backlogs/) discusses isolating competing sources. Replace the provider's single deferred retry with one uncharged intent per eligible scope bounded by the inventory cap. A new arrival invalidates old recovery work. Backoff, drain and generation changes stop outstanding work. Recovery still needs a confirmed release and a valid ledger admission. There is no unbounded per-owner work queue.
4. A burst can cross the one-second observation window while Kubernetes is starting the first Pod. When another request overtakes a matching fill, recognize a peak of at least two. This signal changes future sizing only. A roomy start in the base window proceeds immediately.

## Counterexamples and discarded builds

- The original snapshot failed the simultaneous-retry and duplicate-permit cases. The first implementation of equal shares produced 2/2/2 targets at cap four. It also spent one second waiting at low load when elastic loans were parked. Both failures were reproduced before correction.
- Independent review found that pinning a single slow worker discarded faster peers and that reporting only the initial acquisition hid possible FIFO wait. The revised wait races siblings, releases locks and records requeue milliseconds separately.
- An exploratory CPU-bound candidate recorded 687 ms permit P95 against 229 ms for the control, despite splitting hits 8/7. Discard that policy. Account for the charged window and use a returned permit before parking elastic loans, respecting existing FIFO waiters.
- A second review identified permanent loss of a residual slot with five continuous scopes and an expired verification deadline after a long FIFO resume. Both tests failed on the intermediate build. They now cover ten consecutive 500 ms intervals and a queued return beyond the verification budget. The earlier low-width comparison was stopped between cases and restarted with a single fixed binary for all measured cells.

## Measurement contract

- Control is the pre-edit working snapshot at `6548df4602` plus prior local sandbox work. Both binaries use the same Cargo all-feature library test profile, with debug symbols and incremental compilation disabled. The benchmark exercises the provider and production scheduling code via the ignored `live_single_use_standby` harness. It supplies test admission and omits checkout, model calls and the desktop UI.
- Local ARM64 K3s v1.35.0+k3s1 with a dedicated control plane and two containerd workers sharing an 8-vCPU, 18-GiB Colima VM. The full locally assembled Agent bundle is a read-only image volume pinned to `sha256:e3df864cbc9db7335f15124bf79355386364d5250360feec58a5fbc47b98212b`. The local worker pulls took 30.376 and 25.013 seconds. Both prefetch Jobs then completed from cached layers in 7395 and 7364 ms. Image pulls and Job time are separate from the command timings.
- Each case uses eight preparation permits and four standby slots. Each fresh pool executes three pairs of zero-gap waves. The first wave stays alive during the second. Cleanup separates pairs. Interleave owners by request index. Run control then candidate, reverse both case and binary order, and pool raw samples by nearest rank. Widths 1, 2, 4 and 8 have different sample counts. The smallest cell has only 12 observations per arm, so its P95 equals the maximum.
- Provider ledger budgets of 9 or 17 instances. CPU and memory cases add a 2400m or 2048 MiB limit respectively, each equivalent to 16 starts at 150m and 128 MiB per Pod. An independent stress group runs two CPU loops capped at 180%, touches 1130 MiB plus repeated reads under a 1408 MiB limit, or combines both. These are real guest loads and provider quotas. They do not simulate a Kubernetes ResourceQuota controller.
- Time from wave start to the initial permit and add the matching wait's measured FIFO reacquisition. Millisecond counters truncate each interval. A wait for publication appears under readiness. Separately check ledger waits, actual release, host verification and an independent in-Pod supervisor health command with the expected runtime key. Verified latency includes the external check. A hit requires a single-use claim including a completed in-flight fill.
- Predeclared pressure success requires at least 10% lower pooled permit P95 in the same direction in both orders. Check the worst owner and absolute hit-rate gap, guard against losing over three points of hits, flag repeated verified median or P95 regression above 10%, CPU or memory growth above 15%, starts over seven seconds and every isolation or quota failure.

## Paired results

Values show control → candidate in milliseconds, except for counts and percentages. Each order includes every workload once. The CPU, memory and combined rows form the pressure subset. A pair such as 2 × 8 means two interleaved scopes and eight total starts per wave.

| Scopes, width, budget and load  | n per arm | Hit %         | Permit P95 | Verified P50 | Verified P95 | Host P95    | Max verified |
| ------------------------------- | --------- | ------------- | ---------- | ------------ | ------------ | ----------- | ------------ |
| 1 × 1, Q9                       | 12        | 50.0 → 66.67  | 0 → 21     | 167 → 244    | 1569 → 1746  | 1468 → 1520 | 1569 → 1746  |
| 2 × 2, Q9                       | 24        | 41.67 → 66.67 | 32 → 29    | 942 → 346    | 1885 → 2045  | 1766 → 1728 | 2051 → 2376  |
| 2 × 4, Q9                       | 48        | 47.92 → 50.0  | 698 → 176  | 953 → 761    | 1980 → 1629  | 1801 → 1538 | 3013 → 1951  |
| 1 × 8, Q17                      | 96        | 25.0 → 23.96  | 213 → 203  | 944 → 1160   | 1625 → 1941  | 1533 → 1692 | 1736 → 2013  |
| 2 × 8, Q17                      | 96        | 32.29 → 33.33 | 508 → 2    | 899 → 948    | 1714 → 1624  | 1583 → 1515 | 1934 → 2188  |
| 4 × 8, Q17                      | 96        | 23.96 → 32.29 | 667 → 192  | 969 → 837    | 1831 → 1635  | 1730 → 1534 | 1952 → 2190  |
| 2 × 8, Q17 + CPU cap, CPU       | 96        | 34.38 → 37.5  | 748 → 184  | 958 → 930    | 1792 → 1875  | 1686 → 1784 | 1940 → 2273  |
| 2 × 8, Q17 + memory cap, memory | 96        | 31.25 → 34.38 | 761 → 371  | 1052 → 1312  | 2039 → 2004  | 1867 → 1895 | 2650 → 2481  |
| 2 × 8, Q17, combined            | 96        | 27.08 → 30.21 | 831 → 356  | 1348 → 1690  | 2307 → 2737  | 1957 → 2273 | 2465 → 3230  |
| Widths 1 and 2                  | 36        | 44.44 → 66.67 | 32 → 29    | 830 → 301    | 1885 → 2045  | 1766 → 1728 | 2051 → 2376  |
| Pressure AB                     | 144       | 32.64 → 34.72 | 756 → 188  | 948 → 1045   | 1751 → 1970  | 1642 → 1754 | 1800 → 2737  |
| Pressure BA                     | 144       | 29.17 → 33.33 | 722 → 363  | 1501 → 1502  | 2290 → 2413  | 1934 → 2069 | 2650 → 3230  |
| Pressure pooled                 | 288       | 30.9 → 34.03  | 756 → 296  | 1019 → 1163  | 2063 → 2354  | 1867 → 1904 | 2650 → 3230  |
| All AB                          | 330       | 32.42 → 35.45 | 664 → 174  | 934 → 948    | 1736 → 1902  | 1623 → 1710 | 1982 → 2737  |
| All BA                          | 330       | 30.0 → 34.85  | 632 → 231  | 1079 → 1108  | 2051 → 2234  | 1863 → 1904 | 3013 → 3230  |
| All pooled                      | 660       | 31.21 → 35.15 | 647 → 203  | 981 → 995    | 1934 → 2040  | 1765 → 1792 | 3013 → 3230  |

## Scope balance

Separate equal-size cohorts. A pooled owner split can conceal a different losing owner in each order. Gaps are absolute percentage points. The return subset counts the first wave of pairs two and three.

| Cohort                             | Requests per owner | Hits by owner     | Gap          | Worst hit %   |
| ---------------------------------- | ------------------ | ----------------- | ------------ | ------------- |
| Two owners, width 2                | 12                 | 5/5 → 8/8         | 0.0 → 0.0    | 41.67 → 66.67 |
| Two owners, width 4                | 24                 | 12/11 → 12/12     | 4.17 → 0.0   | 45.83 → 50.0  |
| Two owners, width 8, ordinary load | 48                 | 15/16 → 15/17     | 2.08 → 4.17  | 31.25 → 31.25 |
| Four owners, width 8               | 24                 | 5/3/9/6 → 7/7/9/8 | 25.0 → 8.33  | 12.5 → 29.17  |
| CPU                                | 48                 | 11/22 → 19/17     | 22.92 → 4.17 | 22.92 → 35.42 |
| Memory                             | 48                 | 7/23 → 17/16      | 33.33 → 2.08 | 14.58 → 33.33 |
| Combined                           | 48                 | 11/15 → 15/14     | 8.33 → 2.08  | 22.92 → 29.17 |
| Pressure AB                        | 72                 | 12/35 → 26/24     | 31.94 → 2.78 | 16.67 → 33.33 |
| Pressure BA                        | 72                 | 17/25 → 25/23     | 11.11 → 2.78 | 23.61 → 31.94 |
| Pressure pooled                    | 144                | 29/60 → 51/47     | 21.53 → 2.78 | 20.14 → 32.64 |
| Pressure return                    | 48                 | 8/31 → 23/22      | 47.92 → 2.08 | 16.67 → 45.83 |
| Pressure immediate second wave     | 72                 | 21/29 → 28/25     | 11.11 → 4.17 | 29.17 → 34.72 |
| All two-owner cases                | 228                | 61/92 → 86/84     | 13.6 → 0.88  | 26.75 → 36.84 |

## Resource use

Sample every 50 ms per Pod cgroup. Sum the maximum observed CPU counter for each UID, including unused blanks, and divide by verified starts. Memory is the highest sampled sum of memory.current. Short intervals at teardown can be missed. Guest counters are sampled every 500 ms. Guest load includes control plane, containerd, stress workers and the registry. A portion of the compressed layer was paged out before the experiment.

| Cohort   | Arm       | Sampled / watched Pods | CPU ms/start | Peak Pod MiB | Throttled periods % | Guest busy % | Min available MiB | Peak swap MiB | Memory PSI some ms |
| -------- | --------- | ---------------------- | ------------ | ------------ | ------------------- | ------------ | ----------------- | ------------- | ------------------ |
| All      | Control   | 669 / 669              | 62.18        | 27.53        | 5.99                | 40.05        | 226               | 2481          | 21                 |
| All      | Candidate | 666 / 666              | 65.93        | 28.23        | 6.53                | 42.51        | 226               | 2481          | 18                 |
| Pressure | Control   | 288 / 288              | 66.46        | 22.78        | 6.37                | 55.45        | 226               | 2481          | 19                 |
| Pressure | Candidate | 288 / 288              | 75.40        | 28.23        | 7.30                | 57.36        | 226               | 2481          | 15                 |
| Low      | Control   | 42 / 42                | 75.50        | 10.76        | 12.16               | 23.50        | 1329              | 2481          | 0                  |
| Low      | Candidate | 42 / 42                | 76.02        | 12.33        | 12.06               | 24.18        | 1315              | 2481          | 1                  |

## Interpreting latency and fairness

- In the primary pressure subset, including FIFO reacquisition, permit P95 fell by 60.8% (756 → 296 ms). Both orders improved. The 40 returned permits under pressure included a maximum 535 ms requeue. The least served of the two equal owners rose from 20.14% to 32.64%. Splitting the return waves was particularly useful. The prior 8/31 hits became 23/22. With two owners and no stress at width eight, one additional hit went to the stronger owner and the gap grew by 2.09 points.
- Across widths one and two, the median absolute deviation about the verified median fell from 693.5 to 123 ms. It fell in both orders (300 → 56.5 and 474 → 122.5). The median moved from 830 to 301 ms, heavily influenced by the fraction of warm starts. Verified P95 still rose 8.5% and the median rose 13 ms in the first pass. A cold first command can still take much longer than a verified standby.
- Primary pressure P50 rose 14.1% and P95 rose 14.1%. Under combined pressure both orders showed more than 10% regression in both verified metrics. Independent verification itself is sensitive to host load. The measured host-side P95 under pressure rose 37 ms. The command wrapper holds the permit through its extra check, so live test queueing can also reflect the check on earlier requests.
- The slowest 5% under pressure spent an average 248 → 26 ms acquiring permits, 1465 → 1675 ms on publication or Pod readiness, 171 → 253 ms on release, 64 → 82 ms on host verification and 325 → 601 ms in the independent probe. These are means within each arm's slow tail. Separate stage percentiles are not additive. This comparison cannot establish a causal explanation for the remaining tail. A faster queue can expose more concurrent work to the same workers.
- The shared host also ran unrelated builds during part of the combined-load window. Its one-minute load average ranged from about 23 to 42 over the four combined trials. Keep the original data. Use the separate repeat below to assess sensitivity. This is a local VM test, with neither independent physical nodes nor production traffic.

## Separate checks after the main comparison

Each extension uses 96 verified starts per build with two orders and Q17. These follow-ups were selected after inspecting the primary data. They are excluded from the primary comparison.

| Scopes and load                   | Hit count | Permit P95 | Verified P50 | Verified P95 | Max verified |
| --------------------------------- | --------- | ---------- | ------------ | ------------ | ------------ |
| 8 scopes, width 8                 | 11 → 24   | 646 → 393  | 1316 → 1016  | 1966 → 1652  | 5753 → 1985  |
| 2 scopes, combined stress, repeat | 28 → 30   | 637 → 328  | 1714 → 1755  | 2269 → 2597  | 2682 → 2956  |
| 1 scope, width 8, repeat          | 23 → 24   | 540 → 197  | 1103 → 1081  | 2132 → 1861  | 2897 → 2075  |

- With twice as many scopes as blanks, counts were 0/1/2/1/1/2/2/2 and 2/2/3/4/4/3/2/4. All eight scopes obtained hits across the two runs. The least served rate rose from zero to 16.67%. The gap remained 16.67 points. The longest reported capacity wait went from 4049 ms to zero. This does not guarantee a hit for each scope in each wave.
- The combined-stress repeat confirmed that verified P95 can regress even when queueing improves. Its initial cold wave (16 samples per arm) had verified P95 2350 → 2956 ms. The immediate second waves (48) measured 2262 → 2166 ms and return waves (32) 2348 → 2140 ms. The original combined trial also regressed on the immediate second waves (2039 → 2413 ms). Both sets of observations matter for deployment.
- The single-scope width-eight repeat reversed the direction of the primary median and P95 regression. Treat the absolute latency of that case as variable. These tests do not establish an across-the-board speedup.

## Isolation and verification

- The main set had 1320 distinct verified starts and 1335 watched sandbox Pods including unused blanks. Both builds reached both workers. All 1335 had cgroup samples. The provider ledger stayed within the 9, 16 or 17 effective slot budgets. The primary capacity wait counters recorded zero queued milliseconds. Guest and stress group OOM kill counters were zero. The memory stressor peaked at 1143.4 MiB. The very low guest memory PSI totals show mostly occupancy pressure after warmup. This run does not characterize severe reclaim or eviction.
- Peak Pod memory for pressure trials increased by 5.45 MiB or 23.9%, above the 15% guard. CPU per start increased 13.5% for those trials. Across the entire matrix, peak Pod memory grew by 0.70 MiB and CPU per start grew 6.0%. The peak is for sampled sandbox cgroups only and excludes the shared image cache and guest services.
- The watch recorded a deletion 1746 ms after process exit in one width-two trial. Attribute creation and deletion to the same UID in stream order and require all previous trial UIDs deleted before any new trial UID appears. The independent empty-namespace check also ran between trials. The verifier retains the late notification.
- Additional runs added 576 verified commands. A separate four-scope probe verified 16 single-use Pods (9 on sbx-w1, 7 on sbx-w2) including six hits. The witness reached the sink before and after every denied sandbox attempt. The probe checked the owning NetworkPolicy UID and selector, an absent service-account token, seccomp, no privilege escalation, a fresh workspace marker, a failed write to the bundle, three stage markers, the manifest and 22 CLI paths. The live harness checked lease ownership on claimed Pods and matched the expected runtime key on independent health checks.
- All 1912 command UIDs across those sets were distinct and deleted. The full watch including unmeasured runs saw 2080 sandbox UIDs and no remaining Pods. No Jobs or NetworkPolicies remained in the namespace. Both workers still reported the pinned images below the kubelet GC threshold. The disposable VM and SSH forward were stopped and removed. No production settings changed.

## Regression checks

The archive includes failed counterexamples and final test summaries. The real standby test was selected explicitly after the scoped suite.

- `cargo test --offline -p cognia-sandbox-pool --all-features --lib -- --test-threads=4` passed 540 tests with 9 ignored. `node --test deploy/k8s/*.test.mjs` passed 12 of 12. All 22 glibc and musl CLI smoke checks passed before the image was sealed.
- `pnpm audit:rust-architecture` passed with an existing advisory on app-shell size. `pnpm lint:i18n`, `pnpm i18n:sort:check` and `pnpm i18n:build:check` passed. `pnpm audit:colocated-tests` initially flagged two workflow UI files and passed on rerun. No baseline changed here.
- `pnpm typecheck` failed twice outside this scope, with 688 TypeScript diagnostics on rerun including `cli/src/agent/rpc/runtime-service.ts:1499` and `types/pet/events.ts:5`. `pnpm lint` failed twice with four errors, in `AgentRunPage.tsx`, `PermissionOverlay.tsx` and `entity-merge-agent.ts`, plus six warnings on rerun. This shared checkout changed during the experiment. No TypeScript source is part of the scoped patch.
- `cargo test --offline --manifest-path src-tauri/Cargo.toml --no-fail-fast -- --test-threads=1` passed 991 tests including two sandbox integration cases. One schema generator was ignored. `cargo clippy --offline -p cognia-sandbox-pool --all-features --lib --tests --no-deps` exited successfully with warnings outside the changed lines. The touched Rust lines matched rustfmt. The scoped reverse patch check and `git diff --check` passed.
- Replaying the extracted archive regenerated four byte-identical CSVs, six identical analysis outputs and valid SHA-256 checksums. The archive contains trial-specific logs and no user kubeconfig.

## Reproduction and rollout

Use the same isolated loopback namespace and images for both binaries. The archive contains the scoped patch relative to the dirty control, the immutable pins, raw command traces, watch data, cgroup samples, pressure checks, test summaries and the analysis scripts. It excludes credentials, VM disks and binaries. Run `python3 aggregate.py`, `python3 distribution.py`, `python3 verify.py`, `python3 check_iso.py`, `python3 extra.py` and `python3 demoanalysis.py` in that order. Run `python3 tables.py` to print the paired tables. Compare with the archived summaries and run `shasum -a 256 -c SHA256SUMS` to check all derived CSVs.

Example of one measured cell with a preconfigured disposable cluster and cached images. See `full.zsh`, `series.zsh` and `trial.zsh` for the AB and BA runs, pressure controls and quotas.

```sh
export KUBECONFIG="$BENCH_KUBECONFIG"
export COGNIA_LIVE_IMAGE=sha256:beb4c6f48da7e24ef9e30fbe76be9571618feb411d09dbd4250be2914a13ea32
export COGNIA_LIVE_BUNDLE=sha256:e3df864cbc9db7335f15124bf79355386364d5250360feec58a5fbc47b98212b
export COGNIA_LIVE_IMAGE_VOLUME=1 COGNIA_LIVE_HEALTH=inline
export COGNIA_LIVE_CAP=4 COGNIA_LIVE_PREPARES=8 COGNIA_LIVE_INSTANCES=17
export COGNIA_LIVE_SCOPES=2 COGNIA_LIVE_WIDTH=8 COGNIA_LIVE_PAIRS=6
export COGNIA_LIVE_BACK_TO_BACK=1 COGNIA_LIVE_GAP_MS=0
CARGO_INCREMENTAL=0 CARGO_PROFILE_TEST_DEBUG=0 cargo test --offline -p cognia-sandbox-pool --all-features --lib live_single_use_standby -- --ignored --nocapture
```

This change does not raise the configured ceiling or the standby cap. Claims still require the original identity, runtime and immutable request match. Test on independent nodes with production owner skew before widening the rollout. Compare host and verified latency, permit wait including requeue, and worst-owner hit rates. A repeatable regression above the declared guard warrants withdrawing the saturated wait change independently of the scope accounting. Do not tune away the foreground reserve or the readiness check.
