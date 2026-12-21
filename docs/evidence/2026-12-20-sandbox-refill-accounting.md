# Evidence ledger · Shared sandbox refill accounting

- Status: verifying
- Lane: deep
- Created: 2026-12-20
- Updated: 2026-12-20
- Related: [Multi-node observations](2026-12-20-sandbox-multinode-refill.md)

## Decision summary

Keep the shared capacity policy and owner checks. Across 528 starts per build on two Kubernetes workers, hits rose from 24.05% to 30.11% and the longest observed start fell from 5911 ms to 1952 ms. Permit P95 increased from 537 ms to 625 ms. The verified P95 target was not met.

## Original request

Repair the reviewed scheduling and operator issues. Measure multi-owner burst latency, hits and isolation on live workers.

## Knowledge

| ID  | Statement                                                                                        | State        | Basis                       | Depends on |
| --- | ------------------------------------------------------------------------------------------------ | ------------ | --------------------------- | ---------- |
| G1  | Preserve foreground priority and single-use identity                                             | Agreed       | ADR-0221 and ADR-0269       | —          |
| O1  | The previous timer ignored parked permits and the saturation count included other owners' blanks | Verified     | Prior review and prewarm.rs | G1         |
| O2  | The previous cache check had separate pin grammar and no child deadline                          | Verified     | deploy/k8s scripts          | G1         |
| H1  | Better admission improves verified latency in paired bursts                                      | Hypothesized | Previous wave split         | O1         |

## Problem frame

Verify the whole start through an independent supervisor check. Distinguish an avoidable scheduling delay from kubelet delays. A blank from another owner consumes budget but cannot satisfy the requested scope.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                      |
| ------------ | ------ | ------------------------------------------------ |
| scale        | medium | Two workers in a disposable VM                   |
| technical    | high   | Timer, pressure and semaphore races              |
| coupling     | high   | Ledger admission, permit loans and worker status |
| requirement  | medium | Hits can move between waves                      |
| verification | high   | Independent live control and reversed runs       |
| risk         | high   | Foreground progress and isolation                |

## Risks

| ID  | Risk (impact)                  | Severity | Source           | Claim                                      | Refuted by                                     |
| --- | ------------------------------ | -------- | ---------------- | ------------------------------------------ | ---------------------------------------------- |
| R1  | Overcommit or stalled recovery | high     | ADR-0269, O1     | Preserve reserve and resume eligible fills | Duplicate lease, late or stale retry           |
| R2  | Cross-owner use                | high     | ADR-0221         | Only the matching owner may claim          | Wrong identity or shared workspace             |
| R3  | False performance win          | high     | Prior wave split | Compare both waves and costs               | Long tails or reduced hit rate                 |
| R4  | Operator hangs or bad inputs   | medium   | O2               | Strict pin parsing and bounded execution   | Invalid pin reaches kubectl or unbounded child |

## Verification obligations

| ID  | Risk | Method                                     | Independence | Evidence                                                      | Coverage                              | Status |
| --- | ---- | ------------------------------------------ | ------------ | ------------------------------------------------------------- | ------------------------------------- | ------ |
| V1  | R1   | Paused-clock counterexamples and preflight | subagent     | checks/red*, checks/reconciled and independent Rust review    | Accounting, recovery and cancellation | passed |
| V2  | R2   | Owner mismatch and live probes             | real-env     | checks/uid and isolation/observations.jsonl                   | UID, egress, workspace, cleanup       | passed |
| V3  | R3   | Forward and reversed bursts                | real-env     | repeat/commands.csv, repeat/trials.csv and repeat/summary.csv | Hit split, verified P95, cost         | passed |
| V4  | R4   | Node suites and local worker read          | tool         | checks/scoped, checks/live-kubectl and checks/timeout         | Validation and subprocess limits      | passed |

## Decisions

| ID  | Date       | Decision                                         | Action     | Based on | Reversal trigger               |
| --- | ---------- | ------------------------------------------------ | ---------- | -------- | ------------------------------ |
| D1  | 2026-12-20 | Use one capacity calculation with atomic recheck | implement  | O1       | Lost reserve                   |
| D2  | 2026-12-20 | Compare interleaved owners across two orders     | experiment | H1       | Reproducible regression        |
| D3  | 2026-12-20 | Reuse the prefetch command boundary              | implement  | O2       | Sensitive configuration output |

## Residual risks

| ID  | Residual                                      | From | Why still open                     | Next action                                                        | Status |
| --- | --------------------------------------------- | ---- | ---------------------------------- | ------------------------------------------------------------------ | ------ |
| X1  | Physical cluster variability                  | R3   | Shared VM                          | Validate on target workers                                         | open   |
| X2  | Some permit queues grew and gains were uneven | R3   | More hits did not ensure lower P95 | Repeat with real per-owner arrival traces before changing defaults | open   |

## Outcome

| ID  | Signal                                        | How / when measured                                             | Result                          | Status  |
| --- | --------------------------------------------- | --------------------------------------------------------------- | ------------------------------- | ------- |
| M1  | Verified P95 improvement                      | Both orders, pooled reduction at least 5%                       | 1703 → 1697 ms                  | not-met |
| M2  | Repeatable hit gain                           | At least 3 points per order                                     | +5.68 and +6.44 points          | met     |
| M3  | No starts over seven seconds                  | All 1056 timed requests in the final experiment                 | 0 → 0                           | met     |
| M4  | No overlapping identity or capacity violation | Watch events, lease assertions and independent isolation probes | See UID checks and trial ledger | met     |

## What changed

1. Use the same spare-slot calculation for the elastic preparation window and the final ledger admission. Leave room for the larger of one incoming request and the existing reserve, including a reserved dimension that costs this blank zero. Retain the final check under the ledger lock and protect queued and granted work.
2. Compute the refill from one policy snapshot on start, release and worker completion. Include parked permits in the idle window. Foreign blanks occupy slots and consume their lease, but cannot be claimed or counted as foreground demand. Limit concurrent creates under saturation per scope within the shared worker limit. Allow idle expansion only with a full foreground reserve.
3. Cancel a satisfied retry even when a continuation completes it. Retain the original deadline for partial recovery. Preserve generation, cancellation, backoff and UID checks. Reuse the same fixtures for elastic admission and matching requests.
4. Use the real request origin to distinguish capacity for another cold start from a forced eviction. Keep a single bounded wait across matching fills and a separate absolute verification deadline. See the counterexample below.
5. Share the pinned image, DNS and kubectl boundary for node profiling and image prefetch. Reject malformed inputs before reading the cluster. Bound subprocess time and output and keep raw child errors out of node profiling output. Keep the operator requirement for two distinct pins.

## Measurement protocol

- Compare the pre-edit working files at 08e797cb with the candidate. The checkout already had local sandbox work. Both test runners interleave owners using the same trace. The candidate checks that every claimed lease belongs to the original requesting owner. Use the Cargo test profile with debug symbols disabled on macOS ARM64.
- Use an isolated 8-vCPU, 18-GiB Linux VM with a tainted K3s control plane and two schedulable workers. These are separate Kubernetes nodes sharing one VM, storage and kernel. Run the real provider and containerd with a digest-pinned local registry. Prepull on both workers. Use a read-only image volume with no init container. Check image retention on both nodes between scenario pairs. The workspace image is a minimal Debian BusyBox environment.
- Use a locally assembled full agent bundle at `sha256:12fe781227ed519d54f43a9a9470224972c08014ad3fe9665c2bfdaffb1f93d2`. It includes the release sandbox supervisor and bootstrap, Git, ripgrep and 22 glibc/musl CLI entry points. This measures cached bundle startup. It does not time downloading the bundle, signing into an agent or sending a model request.
- One fresh pool per case with eight preparation slots and up to four blanks. Six waves form three pairs. Keep the first wave alive while starting the second immediately. Start the next pair after cleanup with no added delay. The initial empty wave counts. Each direction covers 264 starts per build. Reverse scenario order and binary order for the second block. No cross-owner reuse.
- The 9 and 17 limits are provider ledger instance budgets. CPU and memory cases separately cap the ledger at 2400m or 2048 MiB, each equivalent to 16 starts at 150m and 128 MiB per Pod. These are application budgets, not namespace ResourceQuotas. CPU pressure uses two busy tasks under a 180% quota. Memory pressure touches 1130 MiB and reads 2 MiB every 23 ms, with a 1408 MiB maximum and swap disabled for that service. The combined load runs both with 17 slots. The guest itself can swap.
- Measure from each wave start through permit acquisition, Pod readiness or verified claim, supervisor release and an independent `kubectl exec` health check against the expected runtime key. Keep every command. Quantiles use nearest rank on raw milliseconds. A hit requires a verified matching single-use blank. The independent probe adds time and holds the test permit. Results apply to this provider path.
- Report a latency improvement only for a pooled P95 reduction of at least 5% in the same direction in both blocks. Require at least 3 percentage points more hits in each block for a repeatable hit gain. Flag repeated P50 or P95 increases above 10%, hit losses above 3 points and all starts over 7 seconds. Each cell has only two blocks. Do not infer statistical significance.
- Sample Pod cgroups every 50 ms, map by watched UID including unused blanks and take the maximum observed CPU counter per Pod. Report sampled peak summed memory.current and throttled periods. These are sampled costs and can miss final CPU increments. Sample guest CPU, available memory, swap and pressure every 500 ms. The VM has a memory-backed registry and worker storage. Cold compressed pages were paged out before the comparisons.

## Iterations

Initial smaller-image runs during bundle preparation were exploratory. The first global pacing variant lost hits (60 and 52 per 264 versus control runs of 70, 66 and 72). Per-scope pacing and bounded waits produced 82 and 76, with P95 of 1658 and 1819 ms. Keep these separate from the full bundle. An invalid 1350m test configuration was rejected before creating any Pod and corrected for both arms. A registry timeout led to the Debian BusyBox workspace. The local musl runtime needed a corrected loader patch before the full image passed staging.

The first full comparison (u/f) counted 129 → 146 hits out of 528 each, with permit P95 540 → 689 ms, verified P50 930 → 949 ms and P95 1657 → 1758 ms. Capacity waits dropped from five to two. One CPU run reached 6287 ms, including a 4085 ms capacity wait. Watch events show an unused blank reaching Ready about 36 ms after a cold Pod was added. The watch does not prove the unused Pod's owner. A paused-clock regression reproduced the lost match with an 800 ms old fill, 500 ms remaining and every permit occupied. The 400 ms age-based grace expired first. In the final candidate a matching fill gets the existing one-second maximum when a cold start is blocked or would take the last slot while no preparation permits remain. Roomy starts skip the wait and less busy last-slot starts keep the age-based bound.

One additional first-comparison attempt stopped after 16 starts. A LIST during refill read four Pods against a prior snapshot of three leases. The watch shows a late fourth creation and the harness exited before drain. The four named Pods were removed and deletion confirmed. Keep that interrupted trace under rejected/f2 and report the complete rerun separately. The final harness checks exact counts around LIST, retrying for up to two seconds when a create is still being reconciled. Request clocks and the final zero ledger and empty cluster assertions are unchanged.

## Final comparison

The left value is a fresh control (v), the right value the final implementation (g). All times are milliseconds. Each comparison uses the same number of requests per arm. Rows overlap.

| Case                                   | N per build | Hits      | Hit rate        | Permit P95 | P50         | P95         | Maximum     | Capacity waits | Over 7 s |
| -------------------------------------- | ----------: | --------- | --------------- | ---------- | ----------- | ----------- | ----------- | -------------- | -------- |
| All                                    |         528 | 127 → 159 | 24.05% → 30.11% | 537 → 625  | 962 → 921   | 1703 → 1697 | 5911 → 1952 | 3 → 0          | 0 → 0    |
| Control first                          |         264 | 66 → 81   | 25.0% → 30.68%  | 577 → 640  | 945 → 917   | 1694 → 1697 | 5589 → 1939 | 1 → 0          | 0 → 0    |
| Candidate first                        |         264 | 61 → 78   | 23.11% → 29.55% | 260 → 572  | 970 → 926   | 1745 → 1693 | 5911 → 1952 | 2 → 0          | 0 → 0    |
| Two scopes                             |         432 | 108 → 139 | 25.0% → 32.18%  | 557 → 655  | 965 → 914   | 1712 → 1702 | 5911 → 1952 | 3 → 0          | 0 → 0    |
| Under pressure                         |         288 | 64 → 89   | 22.22% → 30.9%  | 565 → 684  | 985 → 942   | 1745 → 1703 | 5911 → 1952 | 3 → 0          | 0 → 0    |
| Initial wave                           |          88 | 0 → 0     | 0.0% → 0.0%     | 30 → 24    | 1251 → 1282 | 1701 → 1689 | 1813 → 1827 | 0 → 0          | 0 → 0    |
| Returning first wave                   |         176 | 58 → 71   | 32.95% → 40.34% | 208 → 197  | 794 → 760   | 1697 → 1597 | 1773 → 1740 | 0 → 0          | 0 → 0    |
| Immediate second wave                  |         264 | 69 → 88   | 26.14% → 33.33% | 710 → 736  | 958 → 940   | 1713 → 1735 | 5911 → 1952 | 3 → 0          | 0 → 0    |
| 4-way, two scopes, budget 9            |          48 | 20 → 21   | 41.67% → 43.75% | 630 → 704  | 830 → 791   | 1688 → 1887 | 2146 → 1939 | 0 → 0          | 0 → 0    |
| 8-way, one scope, budget 17            |          96 | 19 → 20   | 19.79% → 20.83% | 260 → 196  | 915 → 966   | 1680 → 1678 | 1773 → 1827 | 0 → 0          | 0 → 0    |
| 8-way, two scopes, budget 17           |          96 | 24 → 29   | 25.0% → 30.21%  | 531 → 570  | 880 → 828   | 1664 → 1628 | 1770 → 1738 | 0 → 0          | 0 → 0    |
| 8-way, two scopes, CPU cap and load    |          96 | 18 → 29   | 18.75% → 30.21% | 710 → 747  | 978 → 959   | 1686 → 1740 | 5689 → 1952 | 2 → 0          | 0 → 0    |
| 8-way, two scopes, memory cap and load |          96 | 22 → 32   | 22.92% → 33.33% | 613 → 739  | 981 → 905   | 1755 → 1703 | 5911 → 1781 | 1 → 0          | 0 → 0    |
| 8-way, two scopes, combined load       |          96 | 24 → 28   | 25.0% → 29.17%  | 429 → 554  | 987 → 961   | 1756 → 1711 | 1869 → 1768 | 0 → 0          | 0 → 0    |

From admission to Pod readiness or claim the P95 was 1490 → 1401 ms (includes any capacity wait). Supervisor release P95 was 133 → 120 ms and the subsequent verification P95 was 134 → 140 ms. The Host had already checked supervisor identity at P95 1613 → 1602 ms from request start. Stage quantiles are not additive. In the two-scope cases each owner sent 216 requests. Owner zero had 51 → 50 hits and owner one had 57 → 89.

No individual case crossed the P50, P95 or hit-loss guardrail in both orders.

## Resource accounting

| Build     | Pods sampled / observed | Unused Pods | CPU ms per verified start | Peak pod memory MiB | Throttled periods | Guest busy | Min guest available MiB | Peak guest swap MiB | Guest memory PSI some ms |
| --------- | ----------------------: | ----------: | ------------------------: | ------------------: | ----------------- | ---------: | ----------------------: | ------------------: | -----------------------: |
| Control   |               534 / 534 |           6 |                     48.96 |                24.0 | 347 / 9595        |      43.0% |                     343 |                2633 |                        0 |
| Candidate |               532 / 532 |           4 |                     46.49 |                20.7 | 345 / 8569        |      43.2% |                     359 |                2633 |                        1 |

Both pressure orders ran with active stress services. The memory load peaked near 1143 MiB with no OOM kills. Guest CPU busy time averaged about 35% without stress and 56–58% under the CPU and combined loads. Low available memory and a memory cap were real. Guest memory PSI showed only about one millisecond of stalls during the final comparison. These runs do not establish performance under sustained reclaim or node eviction. Pod memory measures the sampled test cgroups and excludes shared host caches and the registry.

## Interpretation

The repeatable gain was in hits. The final comparison had 32 more hits and three fewer waits for capacity. All three control waits occurred in the immediate second wave under pressure. Neither arm exceeded seven seconds. The chance of a future outlier is unknown. The longer permit queue offsets some of the faster work after admission. The measured 6 ms P95 reduction is below the claim threshold, and the first order was 3 ms slower. Do not claim a general tail-latency improvement.

The immediate second wave improved from 26.14% to 33.33% hits while its verified P95 increased from 1713 to 1735 ms. Across all pressure cases, permit P95 increased from 565 to 684 ms. The aggregate also hides variation. Under pressure, hits changed from 31 to 31 for one owner and from 33 to 58 for the other, out of 144 attempts each. This does not demonstrate fair distribution. The four-wide case had P95 of 1557 → 993 ms in one order and 1688 → 1887 ms in the other. Its second block also had P50 of 830 → 1080 ms. Single-scope P50 rose from 915 to 966 ms. Keep these as regression risks for the next deployment comparison. No configuration limits were raised to get the measured hit rate.

## Isolation and operator checks

- Each successful live hit checks the retained lease owner in the candidate. Verify distinct Pod UIDs, watch deletion and require zero held leases and zero owned Pods on drain. Compare a mismatched scope after each pair. A paused-clock test separately proves that a charged foreign blank remains available to its own owner.
- Run 16 additional commands across four owners on the final binary, after two independent 16-command checks with two owners on earlier builds. Check Pod and NetworkPolicy identity and selectors, RuntimeDefault seccomp, no privilege escalation, no service account token, read-only bundle, a clean workspace marker, all three stage digests, the 22 executables, Git, Node and bootstrap versions. Deny egress to a live test server while a separate witness confirms cross-node reachability immediately before and after each attempt. These checks cover the tested namespace and destination.
- Real local registry bundle pulls took 20.601 s and 22.891 s on the two workers. The two operator prefetch Jobs including helper setup took 7453 and 11041 ms with images already cached. These setup costs are outside request latency. The operator cache check reported usage below the 85% collection threshold. A deliberately blocked kubectl process stopped after 15.03 s and node profiling returned a sanitized error. All 12 operator tests and scoped ESLint and Prettier passed.
- Type checking, Rust architecture, colocated tests, translation lint and translation ordering passed. One parallel run reported a two-second timeout in the unrelated process cancellation test. That test passed alone and in subsequent full runs.

## Regression checks

- `cargo test --offline -p cognia-sandbox-pool --all-features --lib -- --test-threads=4` passed 532 tests, with 9 ignored. `node --test deploy/k8s/*.test.mjs` passed 12 tests. Subagent review confirmed the capacity, retry and caller paths. Its final observation about a charge preceding Pod creation is covered by the bounded consistency check.
- The desktop suite `cargo test --offline --manifest-path src-tauri/Cargo.toml --no-fail-fast -- --test-threads=1` passed 991 tests with one schema generator ignored. Both real macOS sandbox integration checks passed, including confinement detection and command execution. The first build stopped at the local free-space threshold. The completed run followed cluster teardown.
- The 48 complete trials across both experiments contained 2112 verified starts and 2140 watched Pods including unused blanks. The final comparison sampled all 1066 Pods. The 48 separate isolation probes also passed, including four warm hits in the four-owner round. All 2219 sandbox Pod UIDs seen while the watch was running had a corresponding deletion. The test namespace had no Pods, Jobs or NetworkPolicies before shutting down the disposable VM.
- Replaying the extracted archive reproduced the three derived CSV files byte for byte. Checksums and the UID and resource assertions passed. The two orders differ materially for short samples. Keep the individual trials when diagnosing a regression.
- Two repository-wide checks failed outside these paths, including on repeat. `pnpm lint` reported errors in `cli/src/tui/components/app/use-global-keys.test.tsx:244` and `cli/src/tui/runtime/index.test.ts:216`, plus a warning in `cli/src/tui/input/use-text-input-keys.ts:113`. `pnpm i18n:build:check` reported drift in the two generated message catalogs. Leave concurrent edits in those files untouched.

## Reproduction and scope

The evidence archive contains raw events, commands, trial data, failure logs, isolation probes and the analysis scripts. Start with `repeat/summary.csv`. Regenerate the tables using `python3 aggregate.py`, then check `python3 verify.py` and `python3 check_iso.py`. The control is a snapshot of the pre-edit working tree with the same interleaved-owner workload. The control retains the old single count comparison. A mismatch fails that run. The updated test checks the retained lease owner and stable count as well.

On a disposable loopback cluster with the `sandbox-bench` namespace, the two images at `localhost:5000/sandbox` and `localhost:5000/bundle` and a dedicated kubeconfig, a representative comparison cell runs with the following environment. Use the same host and image pins for both builds.

```sh
export KUBECONFIG="$BENCH_KUBECONFIG"
export COGNIA_LIVE_IMAGE=sha256:beb4c6f48da7e24ef9e30fbe76be9571618feb411d09dbd4250be2914a13ea32
export COGNIA_LIVE_BUNDLE=sha256:12fe781227ed519d54f43a9a9470224972c08014ad3fe9665c2bfdaffb1f93d2
export COGNIA_LIVE_IMAGE_VOLUME=1 COGNIA_LIVE_HEALTH=inline
export COGNIA_LIVE_CAP=4 COGNIA_LIVE_PREPARES=8 COGNIA_LIVE_INSTANCES=17
export COGNIA_LIVE_SCOPES=2 COGNIA_LIVE_WIDTH=8 COGNIA_LIVE_PAIRS=6
export COGNIA_LIVE_BACK_TO_BACK=1 COGNIA_LIVE_GAP_MS=0
CARGO_PROFILE_TEST_DEBUG=0 cargo test -p cognia-sandbox-pool --all-features --lib live_single_use_standby -- --ignored --nocapture
```

Do not change production defaults on these measurements alone. Recheck on separate worker hosts with the deployed image, authenticated workloads and actual owner mix. If latency regresses reproducibly, revert the last-slot timing change independently of ledger accounting, ownership and UID checks.
