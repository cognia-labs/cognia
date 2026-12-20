# Evidence ledger · sandbox startup and scheduling

- Status: verifying
- Lane: standard
- Created: 2026-12-19
- Updated: 2026-12-19
- Related: [Plan](../plans/2026-12-19-sandbox-startup-and-scheduling.md), [first pass](2026-12-19-sandbox-performance.md)

## Original request

> Optimize short commands, remote cold start and resource scheduling with real comparisons and regression tests.

## Knowledge

| ID  | Statement                                                                     | State       | Basis                                                                 | Depends on     |
| --- | ----------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------- | -------------- |
| O1  | A granted capacity lease can be stranded by four followers of its own key.    | Verified    | 30 timeouts, admission/before.log                                     | -              |
| O2  | Remote startup repeatedly resolves an identical ready template.               | Verified    | 16 template reads during eight loopback provisions                    | -              |
| O3  | Readiness polling can lag a Pod lifecycle transition.                         | Verified    | Paired observations on a real K3s API server                          | -              |
| O4  | Each CLI shell invocation starts a new supervisor and a new confined child.   | Verified    | Phase-one release helper and process traces                           | -              |
| H1  | A watch can be discarded after a short quiet interval without adding latency. | Invalidated | Three of 18 starts lost as much as 900 ms in cluster/final-live.jsonl | O3             |
| G1  | Reduce startup work while retaining policy checks and bounded admission.      | Agreed      | User request                                                          | O1, O2, O3, O4 |

## Problem frame

Waiting for capacity, observing readiness and spawning a host helper are distinct costs. Measure each separately. Workloads are synthetic and repeatable. No production traffic or paid cloud deployment was used.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                             |
| ------------ | ------ | ------------------------------------------------------- |
| scale        | medium | Same-key cohorts and small interactive bursts           |
| technical    | high   | Process and async cancellation across two runtimes      |
| coupling     | high   | Host, Rust helper, provider and scheduler contracts     |
| requirement  | medium | Production command and network distribution unknown     |
| verification | high   | Real host, cluster, loopback and deterministic clocks   |
| risk         | high   | Confinement, credential boundaries, destructive cleanup |

## Risks

| ID  | Risk (impact)                | Severity | Source | Claim                                                            | Refuted by                                                 |
| --- | ---------------------------- | -------- | ------ | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| R1  | Lost permits or starvation   | high     | O1     | Waiting releases preparation capacity                            | A granted leader cannot resume                             |
| R2  | Cross-tenant reuse           | high     | O2     | Only identical in-flight resolutions share work                  | Shared credentials or cached subsequent lookup             |
| R3  | Stale or lost readiness      | high     | O3     | A bound Pod can progress through a quiet period or watch failure | Missed event, wrong UID or removal of a successor's policy |
| R4  | Shared shell state or replay | high     | O4     | Each request starts fresh and is sent at most once               | Leaked environment, stale progress or duplicate work       |

## Verification obligations

| ID  | Risk | Method                          | Independence | Evidence                                                                     | Coverage                                                                                               | Status |
| --- | ---- | ------------------------------- | ------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------ |
| V1  | R1   | Tokio and real admission ledger | tool         | admission/after.log, 30 grants resumed within 100 ms                         | Remote throttling fixture, cancellation and slot recovery                                              | passed |
| V2  | R2   | Local E2B HTTP adapter          | tool         | remote/e2b-ab.json, 30 pairs, 16 to 2 template reads                         | Credential mismatch, failure, cancellation and fresh independent calls                                 | passed |
| V3  | R3   | K3s and API regressions         | real-env     | cluster/accepted-live.jsonl, 18 successful execs and earlier detection in 18 | Named watch from last read, denied, expired, stalled, rejoined and replacement paths                   | passed |
| V4  | R4   | CLI release binary on macOS     | real-env     | checks/unit.log, 136 tests passed                                            | Legacy, silent output, changed host roots, malformed replies, timeout, policy denial, progress, expiry | passed |

## Decisions

| ID  | Date       | Decision                                                                      | Action    | Based on | Reversal trigger                                        |
| --- | ---------- | ----------------------------------------------------------------------------- | --------- | -------- | ------------------------------------------------------- |
| D1  | 2026-12-19 | Acquire a contended runtime key without holding preparation capacity.         | implement | O1       | A holder can start work without regaining its slot      |
| D2  | 2026-12-19 | Share template resolution only during a matching operation.                   | implement | O2       | Cross-identity results or repeated creates              |
| D3  | 2026-12-19 | Check a quiet stream and resume from a newer version if needed.               | harden    | O3       | Missed Pod transitions or excess API traffic            |
| D4  | 2026-12-19 | Reuse one CLI supervisor within a trusted runtime, offline and without input. | implement | O4       | Any replay, child state leak or lost policy enforcement |

## Residual risks

| ID  | Residual                                  | From   | Why still open                                            | Next action                                                                                    | Status |
| --- | ----------------------------------------- | ------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------ |
| X1  | Managed E2B and remote production latency | R2, R3 | No E2B credential or managed Kubernetes context available | Repeat with a disposable tenant, instrument registry pull, workspace staging and network delay | open   |
| X2  | Linux and Windows helper parity           | R4     | Native host is macOS                                      | Run real helper suite on both operating systems before claiming parity                         | open   |

## Outcome

| ID  | Signal                       | How / when measured                                        | Result                                                             | Status  |
| --- | ---------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------ | ------- |
| M1  | Forward progress             | 30 grants per arm                                          | 0 to 30 resumed under 100 ms                                       | met     |
| M2  | Ready Pod detection          | Simultaneous observation of 18 fresh Pods                  | 496.5 ms median paired reduction                                   | met     |
| M3  | Shared lookups               | 30 alternating pairs of 8 concurrent local HTTP provisions | Median 34.47 to 23.15 ms                                           | met     |
| M4  | Admission under CPU pressure | Eight blocked Pods on three allocatable CPUs               | All eight ran after CPU release, median 123.5 ms earlier detection | met     |
| M5  | Repeated short commands      | 50 matched batches of eight                                | Median wall time fell 22.7%, CPU time fell 16.6%                   | met     |
| M6  | Faster first command         | Two 40-pair host runs                                      | Inconsistent direction and within noise                            | not-met |

## Benchmark protocol and limits

Collected on 2026-12-19. All relative artifacts refer to the phase2 evidence bundle. Durations are milliseconds unless specified. MAD is the unscaled median absolute deviation. Nearest-rank p95 is descriptive, especially in small cohorts. The comparison baseline includes the prior optimization pass. A plain comparison to Git HEAD also includes that earlier work.

### Capacity and remote adapters

- The capacity fixture runs the real Tokio semaphore, runtime key and capacity ledger with four preparation slots. Returning a reservation while four same-key followers wait used to leave no slot for the leader. Releasing preparation capacity while queued exposes all four slots to independent work. Of 30 attempts per arm, 0 then 30 completed within 100 ms. The new median grant-to-resume interval was 4.52 µs and p95 was 10.29 µs. Baseline observations were censored, so there is no valid speedup ratio. In a separate fake-provider run, five same-workspace starts survived one capacity rejection and attached to one creation. See admission/results.md.
- Eight concurrent requests to a loopback HTTP fixture still issued eight independent create calls and eight verification execs per iteration. Two warmup pairs preceded 30 AB/BA pairs. Template reads fell from 16 to 2. Median, MAD and p95 were 34.47 / 1.925 / 42.46 before and 23.15 / 1.34 / 28.89 after. Only matching, overlapping lookups within a provider can share a ready result. Image identities, registry credentials and the total template budget are checked. Baseline samples recorded time before the new two-read assertion failed.
- Supervisor polling now checks after 100 ms and again after another 400 ms before returning to the 500 ms interval. A virtual 40 ms readiness event was detected at 100 ms instead of 500 ms. Slow calls count toward the existing lifecycle deadline. This result excludes provider round trips.

### Kubernetes

A private three-CPU Linux VM ran a single K3s v1.35.0+k3s1 node with verified ARM64 air-gap artifacts. The host Rust provider connected via an isolated kubeconfig. The fixture used a preloaded BusyBox image, no service account token and a controlled 1.1–2.75 s init container. Each new Pod was observed concurrently by the original one-second polling algorithm and the production readiness method. Both had to see the same UID. Timing starts at observation after creation. A separate kubectl exec had to return ok after both observers completed. The test deletes every Pod. It excludes registry pulls, production WAN latency, the Cognia image and workspace hydration.

The first bounded fallback discarded the watch after two quiet seconds. It lost up to 900 ms on a real Pod. Keeping a stream across unchanged safety reads helped, but traces showed an API read overtaking an event. The final observer reopens from the newer resource version in that case, checks identity and deletion on each transition, and falls back to bounded polling if the stream is denied, expired or broken. A one-second handshake cap and two-second quiet interval protect against buffered proxies. A replacement policy is protected by UID and resource-version preconditions.

| Workload        | Pairs | Poll median / MAD / p95 | Watch median / MAD / p95 | Paired gain median / MAD | Earlier | Exec median |
| --------------- | ----: | ----------------------: | -----------------------: | -----------------------: | ------: | ----------: |
| Fresh Pod       |    18 |   4054.5 / 993.5 / 5060 |        3722 / 538 / 4801 |              496.5 / 248 |      18 |        88.4 |
| CPU-constrained |     8 |      5046 / 1002 / 7047 |      4925 / 986.5 / 6878 |             123.5 / 12.5 |       8 |        74.2 |

For each constrained pair, a running holder and a new Pod both requested two CPUs on a three-CPU node. The test required an actual Unschedulable condition with Insufficient CPU before releasing the holder. No scheduling limit was lifted. The gains compare the two readiness timestamps within each pair. The time waiting for CPU is part of both measurements. Empty namespace confirmed before stopping the VM. The files cluster/accepted-{live,capacity}.jsonl are the reported samples. Earlier iterations, including regressions, remain in the same directory.

### Short commands

Mac16,7, macOS 26.5.2, 14 logical CPUs, 48 GiB RAM, Node 26.15.0, Rust 1.99.1. Baseline source snapshots are short/before.ts and short/before.rs. Both binaries used the locked release profile on this host. Hashes are in short/burst.log. The VM was stopped before both reported CLI runs. The host was shared. No outliers were discarded. The CLI comparison uses the same host and fixture directory per arm, and alternates arm order between pairs.

The CLI negotiates a worker before sending command bytes. An older helper rejecting the mode can use the original one-shot protocol. A failed write, broken stream, malformed response or wrong sequence number cannot trigger replay. Workers are serialized and scoped to a session, workspace and host path environment. They expire after five idle seconds. Networked, input-bearing, oversized, unbounded, unbound and concurrent calls use separate processes. No shell state, policy approval or workspace lease is cached. The desktop transport is unchanged. A live PID check in short/idle.log confirmed that two sequential commands had the same helper and different shells. A new session changed helpers, five seconds of idle time retired the helper, and host exit closed the remaining worker.

The direct Rust benchmark used three warmup pairs followed by 50 alternating pairs. Every group included startup, eight real sandboxed Bash printf invocations and shutdown. Each output, exit and timeout result was checked. Child CPU includes children reaped via the helper.

| Direct release helper | Before median / MAD / p95 | After median / MAD / p95 |
| --------------------- | ------------------------: | -----------------------: |
| Eight commands        |   266.89 / 10.93 / 312.14 |   206.35 / 9.49 / 234.50 |
| Child CPU per group   |    172.97 / 3.93 / 182.08 |   144.21 / 3.49 / 152.24 |
| First command         |      32.14 / 1.56 / 40.02 |     31.91 / 2.00 / 39.97 |
| Commands 2–8          |      32.22 / 1.65 / 45.54 |     23.95 / 1.33 / 31.07 |

The production Node executor ran two independent alternating comparisons. Each used three warmup pairs and 40 measured pairs of new runtime scopes. Each scope ran a marker, three repeats, pwd, a silent executable and a nonzero exit. All 1,120 measured results and first-output counts were checked. The seven-call row sums the observed call durations within a scope.

| CLI measurement    | Before median / MAD / p95 | After median / MAD / p95 |
| ------------------ | ------------------------: | -----------------------: |
| First, run 1       |      36.95 / 6.12 / 56.84 |     38.55 / 9.27 / 50.81 |
| First, run 2       |      37.44 / 4.68 / 56.69 |     36.58 / 6.76 / 56.82 |
| Repeat, run 1      |      37.79 / 6.93 / 56.46 |     24.10 / 1.68 / 44.44 |
| Repeat, run 2      |      38.18 / 3.81 / 51.17 |     24.00 / 2.41 / 50.24 |
| Seven calls, run 1 |   260.77 / 20.02 / 348.54 |  189.20 / 15.87 / 256.27 |
| Seven calls, run 2 |   256.84 / 15.14 / 305.06 |  183.78 / 11.11 / 324.02 |

All 50 direct batches improved. The direct repeated median and both seven-call medians exceeded the 5% and twice-MAD criteria. The first CLI repeat comparison narrowly missed twice the larger MAD (13.70 vs 13.86 ms). The confirmation passed. The first command remained within noise. The second seven-call p95 increased 6.2%, and run 1 retained a 449.6 ms repeat outlier. No consistent tail improvement is established. An earlier heavily loaded trial with the VM active is retained as short/trial.json and failed the noise criterion.

### Reproduction

- Build the binary with the locked release profile of cognia-exec-sandbox. For the captured A/B, decompress the two short/*.gz files as executable files named before and after under a disposable R/bin, verify their hashes and export R and P (the phase2 bundle root). From the repository root run `node --import tsx "$P/short/bench.mjs" replay` and `python3 "$P/short/burst.py"` in a copy of the bundle.
- Run `cargo test --locked -p cognia-sandbox-pool --features docker,kubernetes,e2b --lib`. For admission, select measure_capacity_resume_under_key_contention with --ignored --nocapture. For HTTP discovery select remote_start_concurrent_ready_templates_share_only_inflight_reads with --nocapture. Run the whole crate without the filters to cover cancellation and API faults.
- The ignored live_compare_pod_readiness case reads an existing Pending Pod identified by KUBECONFIG and COGNIA_BENCH_NAMESPACE, COGNIA_BENCH_POD and COGNIA_BENCH_UID. For a full replay use a private disposable three-CPU cluster with an empty bench-startup namespace and the preloaded image specified in cluster/start.py. Run `python3 start.py <test-binary> 18 new.jsonl` and `python3 pressure.py <test-binary> 8 pressure-new.jsonl` from the bundle's cluster directory. These drivers create and delete workloads. Never run against an existing user namespace.

### Regression and release checks

- Final run of the feature-enabled sandbox pool library passed 468 tests with 8 opt-in cases ignored. The admission benchmark and live Pod comparison ran independently. Other ignored cases cover Dev Containers, Docker integration and a controlled orchestration benchmark. The native execution package passed 267 tests across library and binaries. A clean repeat of the native suite also passed. Under concurrent load one earlier macOS background-writer timing assertion and one pool build fixture's five-second deadline failed once. Isolated retries and the final complete suites passed with unchanged assertions. See checks/{pool-repeat,exec-repeat}.log.
- With COGNIA_SANDBOX_EXEC pointing to the release helper, all 136 tests across cli/src/runtime/sandbox/os-sandbox-exec.test.ts, lib/sandbox/session-runtime.test.ts and lib/sandbox/os-exec-bridge.test.ts passed. This includes a bound session through the actual CLI executor, real confined children, a denial and a timeout followed by a successful command. Tests emit existing server-side database warnings. The CLI JS build staged 60 plugins using the pinned release. Targeted ESLint, Prettier, git diff --check and the Rust architecture gate passed.
- Open repository gates at measurement time include 95 root compiler errors, 6 CLI compiler errors and 8 plugin UI files missing co-located tests. None of those diagnostics name a changed path. Full-file rustfmt reports existing differences in docker/{leases,persistent,remote_prep}.rs and remote/e2b/template.rs. No rustfmt edit intersects a changed line. See checks/{root-types,cli-types-final,test-gate,rustfmt,format-diff}.log. No production deployment or native app packaging was attempted.
