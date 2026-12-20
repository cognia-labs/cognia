# Reduce Kubernetes cold starts and refill interference

2026-12-19 · Implemented with opt-in rollout · [Comparison and residual risks](../evidence/2026-12-19-sandbox-cold-start-throughput.md) · [Previous design](2026-12-19-sandbox-adaptive-standby.md)

## Priorities and acceptance criteria

The previous four-way pool took 7.85 seconds to replenish. An immediate burst still took over four seconds at P95. Measure request submission through verified output on the same provider, separate cold, returning and immediate bursts, and retain failures. Keep the current four-prepare budget, two simultaneous background fills and four-spare cap until data justifies a change. Scope is the Kubernetes path under ADR-0221 and the lease contract under ADR-0269.

1. **P0, runtime and bundle.** Collapse the three [sequential Kubernetes init containers](https://kubernetes.io/docs/concepts/workloads/pods/init-containers/) into one for a proven installer. Exercise the unchanged core, glibc and musl copies and markers, reject broken trees, compare event timing and cold digests. A scratch image has no shell. No tag or current pin proves the installer version.
2. **P0, provider and editor.** Only enable the combined command on exact match of the configured optional `singleInitBundleDigest` with the requested pinned bundle. Test absence, validation, older bundles, language parity, settings round trips and the unchanged Pod security contract. Misconfiguration must fail closed.
3. **P1, preparation.** Measure the contention between successful starts triggering refill and new arrivals. Evaluate a bounded foreground-first policy using [Agent Sandbox refill pacing](https://agent-sandbox.sigs.k8s.io/docs/performance-assessment/). Compare paired bursts on the same image. Reject an optimization that trades away isolation, starves a waiter or inflates CPU.
4. **P1, capacity.** Measure deletion-to-admission time under an exhausted ledger. Keep a positive grace and UID confirmation. Evaluate earlier observation of confirmed deletion under pressure. No force removal. Verify fallback on restricted watches and stale identities.
5. **P2, verification.** Run isolated K3s with ordinary and CPU-constrained service, record cgroup usage and capacity, inspect cleanup. Run Rust suites, settings and release checks and review each retained change.

## Contract and rollout

```mermaid
flowchart LR
  S[Desktop or provider file] --> K[Host validates digest]
  K --> M{Exact pinned match}
  M -->|yes| A[One init runs all stages]
  M -->|no| L[Three legacy init containers]
  A --> G[Read-only bundle and start gate]
  L --> G
  G --> U[UID check and single-use assignment]
```

Build and test the new bundle before publishing. Verify every supported architecture behind an index digest. Pin that bundle and set its lowercase sha256 digest on one upgraded Host, then restart. Clearing the optional key returns to three containers for future creates. Remove it before downgrading a strict settings reader. Keep prewarming separately optional. Canary operators should segment image pulls, readiness, first commands, pending requests, idle reservation and cleanup lag. Revert on failed staging, increased admission wait or unexplained CPU growth. No production deployment is part of the test.

## Experimental gates

The run contract saved as `phase5/contract.md` freezes alternating orders, samples and noise rules. Require at least 15% median improvement exceeding twice the larger median absolute deviation for refill or cold starts. For multimodal pairs require at least 10% faster P95 in both orders. Treat small-sample percentiles as exploratory. Preserve commands, marker readback, shutdown proof and resource limits. An increase in consumed CPU over 20% per verified command is a guardrail. [Kubernetes image pull behavior](https://kubernetes.io/docs/concepts/containers/images/) makes registry locality and fresh layers separate controls. No change to the node image policy, scheduler, workload privileges or credentials is required.

## Implementation and operator checks

The Host validates `singleInitBundleDigest` on the provider settings path. The optional field is available in the desktop Kubernetes editor. Enter just the digest, e.g. the `sha256` value after the pinned image's `@`. A match changes only the init container list. The setting records an operator compatibility decision. It does not verify signatures or discover capabilities. An old installer incorrectly marked compatible fails the Pod at startup. No automatic second attempt is made with weaker checks. The bundle build now executes the same command and checks for three nonempty completion markers.

Linux `await-start` uses a one-shot [inotify](https://man7.org/linux/man-pages/man7/inotify.7.html) watch before its first check. The descriptor is close-on-exec. A bounded [poll](https://man7.org/linux/man-pages/man2/poll.2.html) wakes on directory activity. The existing file type, owner, mode and parent checks must still succeed before exec. A spurious event, unsupported kernel or unavailable watch falls back to the 200 ms polling path. This improvement follows the sandboxd binary even if the three separate init containers remain selected. To roll back both changes, clear the optional field, restore the previous compatible image pin and restart the Host.

The two scheduling experiments did not meet the thresholds below. Background filling still uses at most two of the four prepare permits. A positive-grace delete still requires an authoritative observation of removal or UID change. No additional [watch](https://kubernetes.io/docs/reference/using-api/api-concepts/#efficient-detection-of-changes) is retained on the deletion path. Avoid increasing reserved capacity or disabling cleanup on a miss.

### Reproduce the provider measurements

Use a dedicated local K3s node with a loopback kubeconfig, a registry at `localhost:5000` on that node, the namespace `sandbox-bench`, network policy enforcement and kubectl on PATH. Never point this fixture at a user cluster. Supply the digests for repositories `sandbox` and `bundle`. The sandbox image needs a shell, cat, sleep and seq. Put a Linux sandboxd and the three staged trees in the bundle. The live fixture uses a stub admission decision and a real Kubernetes provider, Pod, release command, shell output and destructor. The in-process driver timer excludes compilation and test-runner setup.

```sh
export COGNIA_LIVE_CAP=4 COGNIA_LIVE_WIDTH=4 COGNIA_LIVE_PAIRS=6
export COGNIA_LIVE_IMAGE="$SANDBOX_DIGEST" COGNIA_LIVE_BUNDLE="$BUNDLE_DIGEST"
unset COGNIA_LIVE_SINGLE_INIT COGNIA_LIVE_BACK_TO_BACK
rtk proxy cargo test -p cognia-sandbox-pool --features docker,kubernetes,e2b --lib live_single_use_standby -- --ignored --nocapture
export COGNIA_LIVE_SINGLE_INIT=1
rtk proxy cargo test -p cognia-sandbox-pool --features docker,kubernetes,e2b --lib live_single_use_standby -- --ignored --nocapture
```

Repeat with widths 1 and 2. For immediate pairs set `COGNIA_LIVE_BACK_TO_BACK=1` and an even number of rounds. Both switches use presence, so unset them to turn them off. Six rounds produce three pairs. For fresh pulls choose a new digest pair per trial, one round at width four. Keep registry logs and check for manifest requests. Use identical limits and a bounded CPU workload inside the VM for both arms. Save stderr separately from test output. Each `burst` row times one command since submission of its wave. Each `window` row records the observed reservation and concurrent cleanup. In paired mode a window covers the second wave and teardown. Use the last output of each wave for burst completion and measure settled refill after the last verified output. Do not add percentiles of individual stages.
