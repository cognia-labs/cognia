# Sandbox performance investigation

2026-12-19 · Working tree based on `6c132b60c4` with concurrent edits · macOS 26.5.2, M4 Pro, 48 GiB, AC power

**Fix cancellation first.** A real sandboxed Python program continued after Stop in every measured run. A separate desktop fixture lost queued input on an unchanged screen. Short shell commands also pay a repeatable setup cost. None of these observations identifies the cause of an unspecified production slowdown. There was no trace from an affected user session.

## Scope and measurement

The [chat binding](../../lib/sandbox/binding.ts#L57) resolves the shell tier separately from whether sandboxing is enabled. The fallback tier is OS. [Host placement](../../lib/claude/build-options.ts#L4606) can force the container tier. [Canvas Python](../../hooks/canvas/use-code-execution.ts#L75) has its own default-on setting. The [E2B tool adapter](../../plugins/e2b-sandbox/src/microvm-exec.ts#L24) reuses an existing workspace. The [remote Agent driver](../../crates/cognia-sandbox-pool/src/docker/remote_prep.rs#L825) may provision an instance. A latency number for one of these paths cannot stand in for the others.

All times below are milliseconds, expressed as median with median absolute deviation (MAD). The benchmarks cover local fixtures, no model or approval latency. The machine was shared and had little free disk space. No cache was cleared. Use these as diagnostic comparisons, with no production tail or cross-platform claims.

## 1. Canvas Stop leaves the interpreter running

[The panel](../../components/canvas/canvas-side-panels.tsx#L737) calls [the hook](../../hooks/canvas/use-code-execution.ts#L99), which generates a run ID. [The renderer](../../lib/native/code-execution-strategy.ts#L207) invokes cancellation but ignores a false response. In [the Rust handler](../../src-tauri/src/canvas/python_exec.rs#L182), the confined branch returns before the run can enter the cancellation registry at line 231. The existing [cancellation test](../../src-tauri/src/canvas/python_exec.rs#L361) passes no sandbox flag.

The isolated harness compiled the current Rust command bodies without Tauri registration attributes, linked the release sandbox crate, and invoked system Python. The program wrote a start marker, slept 350 ms and wrote a completion marker. Cancellation waited until the first marker existed. The test alternated modes, with one warmup and ten measured runs per mode. Both used a five-second safety timeout.

| Mode               | Stop acknowledged | Wrote after Stop | Exit | Stop to return, median (MAD) |
| ------------------ | ----------------: | ---------------: | ---: | ---------------------------: |
| Confined           |              0/10 |            10/10 |    0 |                  357.5 (3.5) |
| Unconfined control |             10/10 |             0/10 |  130 |                        1 (0) |

The 350 ms delay belongs to the fixture. It demonstrates continued work. [The default execution budget](../../types/canvas/settings.ts#L222) is 30 seconds. No 30-second benchmark was run. The warmup emitted a macOS developer-tool cache warning, and all measured runs had clean stderr. A full WebView click was not tested.

**Next test.** Register cancellation before dispatch, propagate it through the confined backend, terminate and reap the process tree, and settle the UI after acknowledgment. Test Stop both before and after process creation, cancellation during a write, retry, deadline, double cancellation and a background child. Require no late file, no surviving process and no weakening of confinement.

## 2. A static desktop can starve keyboard input

For the local viewer using the native frame stream and RPC input, [four duplicate captures](../../crates/cognia-remote-desktop/src/frames.rs#L52) switch the interval from 143 ms under human control to 2,000 ms. [The frame loop](../../crates/cognia-remote-desktop/src/frames.rs#L837) keys duplicates on pixels and dimensions. An unchanged frame can still deliver a new proof. [One mutation consumes the valid proof](../../crates/cognia-remote-desktop/src/control.rs#L223). [The keyboard queue](../../hooks/automation/use-sandbox-desktop.ts#L541) waits for a fresh proof with a five-second deadline per input. Its [refresh](../../hooks/automation/use-sandbox-desktop.ts#L404) does not request a capture when the stream is active. [Bridge input](../../crates/cognia-remote-desktop/src/bridge.rs#L466) wakes the frame loop. [The local RPC](../../crates/cognia-automation/src/cua_sandbox/mod.rs#L490) has no equivalent wake.

The real hook ran with synthetic pixels, a stubbed Host and a renewing lease. With real timers, four keys 100 ms apart all arrived at 143 ms cadence. At 2,000 ms cadence the first three arrived around 0, 2 and 4 seconds. The fourth was rejected after 5,001 ms of waiting. A virtual clock reproduced the same rejection. This is a conditional failure on a static surface. A cursor blink can change the result. It does not establish latency for Selkies, Chromium, or a real Docker desktop.

**Next test.** Wake on successful control acquisition and input, then briefly favor active capture while input is queued. Preserve lease, fence, proof, dimension and expiry checks. Measure the [extra capture for input validation](../../crates/cognia-automation/src/cua_sandbox/desktop_session.rs#L500), input to displayed response, dropped keys and idle CPU. Chromium Remote Desktop exposes a [temporary capture rate boost](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/remoting/protocol/webrtc_frame_scheduler.h), a useful design precedent.

## 3. Shell setup repeats and output arrives at completion

The [macOS backend](../../crates/cognia-exec-sandbox/src/macos.rs#L92) creates per-call scratch space, renders the policy, spawns sandbox-exec and reaps the process group. The CLI adds [one helper invocation](../../cli/src/runtime/sandbox/os-sandbox-exec.ts#L283). A persistent test host called the same release `policy_for` and `run_confined` as the [desktop command](../../crates/cognia-automation/src/sandbox.rs#L227). It excludes Tauri dispatch, workspace resolution, permission lookup and audit. The CLI experiment starts at the native helper boundary.

Two warmups and 30 randomized rounds with network off, PATH limited to system bins and a dedicated workspace. Each run checked exact output, exit, timeout and truncation. A separate denied sibling write left no file.

| Workload                           | Persistent test host, median (MAD) | CLI helper, median (MAD) |
| ---------------------------------- | ---------------------------------: | -----------------------: |
| One Bash built-in `printf ok`      |                       21.29 (1.29) |             28.34 (0.77) |
| Eight separate calls in sequence   |                      173.73 (4.11) |            236.84 (7.74) |
| Eight prints in one confined shell |                       21.15 (1.04) |             28.94 (1.36) |
| 4 KiB file read and rewrite        |                       56.17 (1.88) |             72.25 (3.89) |

Direct Bash took 4.65 (0.34). The inner interval from spawn through cleanup was 18.72 (0.82) for the persistent host. This includes the command itself. Eight prints in one shell model repeated setup. Combining arbitrary tools can change approvals, state, errors and cancellation. [File edits](../../plugins/cognia-sandboxed-tools/src/index.ts#L651) can perform two dispatches when no typed file operation is available. The fixture allowed reads of the working directory. A file-only read scope caused a Bash working-directory warning and was excluded.

Additional 20-round checks found 1, 4, 8 and 16 simultaneous helpers completed their batches in 30.93, 37.47, 58.11 and 107.37 ms respectively. Per-call medians rose from 30.79 to 77.27 ms. A 1 MiB ASCII write generated 4,194,983 request bytes via the [byte-array conversion](../../lib/sandbox/session-runtime.ts#L1473) and compact JSON. Median helper time was 71.16 ms versus 37.04 ms for 4 KiB, excluding client encoding. This varies with the data and does not isolate serialization cost.

**Perceived latency.** A command printed a marker, waited 300 ms, then printed another. Across 12 rounds after warmup, direct Bash produced its first byte at 4.46 (0.18) and finished at 311.53 (0.39). The helper delivered its first envelope byte at 336.13 (2.02) and finished at 336.87 (2.02). [The CLI parses on close](../../cli/src/runtime/sandbox/os-sandbox-exec.ts#L198). The [container shell](../../crates/cognia-sandbox-pool/src/docker/task_shell.rs#L447) also collects outputs until exit. Consider bounded, cancellable progress events with a final authoritative result. [E2B streams stdout and stderr](https://docs.e2b.dev/commands/streaming). [Anthropic separates initialization and command wrapping](https://github.com/anthropics/sandbox-runtime/blob/main/README.md). Retain per-call checks and separate mutable state.

## 4. Container costs to verify on a live engine

Docker was unreachable on the configured socket. The [existing fake-daemon benchmark](../../crates/cognia-sandbox-pool/src/docker.rs#L3304) ran eight cold Agent starts with a 2 ms synthetic create gate, one warmup and ten samples. The batch median was 40.30 (0.62) with four helpers every time. It verifies reuse of staging and the probe. It excludes real image pulls, filesystem performance and container startup.

- A warm local task shell can still perform **at least nine Docker API operations through completion**. These are [runtime info](../../crates/cognia-sandbox-pool/src/docker.rs#L348), [owner-filtered listing and inspection](../../crates/cognia-sandbox-pool/src/docker/persistent.rs#L553), one [health exec](../../crates/cognia-sandbox-pool/src/docker/persistent.rs#L699) and one [task exec](../../crates/cognia-sandbox-pool/src/docker/task_shell.rs#L397). Each [exec creates, starts and inspects](../../crates/cognia-external-agent/src/container_backend.rs#L2460). This is a code count for a successful retained runtime with the first health check passing. Count calls on a live socket before estimating elapsed cost. The runtime-key lock covers discovery through session creation. [Read-only mounts skip the probe cache](../../crates/cognia-sandbox-pool/src/docker.rs#L559).
- The [four preparation permits](../../crates/cognia-sandbox-pool/src/docker.rs#L142) and [capacity queue](../../crates/cognia-sandbox-pool/src/docker/leases.rs#L353) are different. The latter gives back a permit while waiting. [Agent request timing](../../crates/cognia-sandbox-pool/src/docker.rs#L2217) starts before taking a permit. [Receipt prepareMs](../../crates/cognia-sandbox-pool/src/docker/receipts.rs#L435) already includes capacity waits. Do not add queuedMs again. Conversely [task-shell duration](../../crates/cognia-sandbox-pool/src/docker/task_shell.rs#L419) starts after acquisition and exec startup. [The renderer audit](../../lib/sandbox/session-runtime.ts#L847) can include the longer wall time. [OS wire duration](../../crates/cognia-exec-sandbox/src/types.rs#L293) truncates to integer seconds, so all 30 short-command samples serialized as zero. The audits have separate millisecond measurements.
- For remote starts separate [provision or reuse, probe, clone and supervisor readiness](../../crates/cognia-sandbox-pool/src/docker/remote_prep.rs#L825). The [clone span](../../crates/cognia-sandbox-pool/src/docker/remote_prep.rs#L1742) ends before checkout and HEAD verification. [Kubernetes](../../crates/cognia-sandbox-pool/src/remote/kubernetes.rs#L2084) polls Pod readiness every second by default. [Supervisor retries](../../crates/cognia-sandbox-pool/src/docker/remote_prep.rs#L1861) wait 500 ms. Both are conditional intervals.

## 5. Browser and plugin checks

In Headless Chrome 151, the [actual JSX loader](../../lib/artifacts/react-runtime-loader.ts#L248) and the local Babel Worker received eight requests for identical new 5.4 KB JSX. Two warmups and 20 alternating rounds yielded one post and 3.35 (0.40) ms sequentially, eight posts and 26.60 (0.90) ms concurrently. Results matched. Cache in-flight work by source and compiler identity, evict on failure and preserve cancellation per subscriber. The isolated bundle imported the original LRU and performance marker directly to avoid unrelated server imports. Full React paint and real request frequency remain unmeasured.

The [Canvas iframe](../../lib/native/code-execution-strategy.ts#L122) sent 2,000 messages versus one for identical 66,000-byte stdout. Across 20 rounds the medians were 38.5 (9.0) and 28.2 (3.75) ms. The difference falls within twice the larger MAD. The message count is established, the speedup is inconclusive. [Window messages use structured cloning and queued delivery](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage).

An in-memory [Node plugin pump](../../lib/plugin/launcher/launchPluginJs.ts#L827) fixture measured 55.78 ms median callback delay with fallback polling and 0.07 ms with push enabled. None of the 85 mirrored manifests selected [the Node launch branch](../../lib/plugin/core/loader.ts#L84). Defer this until an affected installation uses that branch.

## Verification plan and industry references

1. Record request, admission, queue, image, workspace, probe, health, attach, first output, first verified result, completion and confirmed cleanup. Use local monotonic timings and correlate by request. Keep user data, paths and command text out of labels. [Kubernetes Agent Sandbox](https://agent-sandbox.sigs.k8s.io/docs/metrics/) distinguishes client, controller, readiness, resume and warm versus cold. [Its tuning study](https://github.com/kubernetes-sigs/agent-sandbox/blob/main/docs/performance-tuning.md) separates burst capacity from sustained refill.
2. Compare an awake engine with a sleeping VM, image miss with hit, running with stopped and restored, and same-workspace with independent-workspace traffic at 1, 4, 8 and 16 clients. Time a marker, a representative repository operation and a small write with readback. Record failures, CPU, memory peak, I/O and queue ages. On Linux [per-cgroup PSI](https://docs.kernel.org/accounting/psi.html) helps identify resource stalls. Compare guest volumes for caches with host mounts for editable sources following [Docker Desktop guidance](https://docs.docker.com/desktop/settings-and-maintenance/settings/).
3. Choose between reducing warm discovery, preparing dependencies, and provisioning compatible spares only after measuring misses and idle cost. [Firecracker](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md) loads memory pages on demand. [E2B](https://docs.e2b.dev/sandbox/filesystem-only-snapshots) distinguishes disk-only from full resume and requires external reconnection. Validate a useful command after restore. Keep mutable state scoped to its authorized owner, workspace, policy and runtime purpose.

Focused native checks passed on the default features. There were 51 pool, 22 macOS sandbox and 34 remote desktop tests, plus the synthetic benchmark. These checks do not cover live Docker, Kubernetes, E2B, Tauri UI, Selkies, other operating systems or end-user telemetry.
