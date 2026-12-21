# Sandbox startup on K3s workers

2026-12-20 · [Measurements and risks](../evidence/2026-12-20-sandbox-kubelet-runtime.md) · [Worker runbook](../../deploy/k8s/README.md#compare-sandbox-worker-lifecycle-updates)

## Priorities and acceptance

1. Attribute the long waits. Join a provider request to its scheduled UID, the guest API watch, containerd CRI logs and task stream, and that UID's cgroup. Keep warmed Pods' earlier creation time separate from the foreground critical path. Measure both time to Host proof and time to independent identity verification.
2. Keep the stable path available. Pin the two images, validate one-stage installation against the exact bundle and compare with three sequential init containers. Test reduced preparation concurrency under pressure. Record hits, fast hits, additional Pods, throttling, node contention and drain. Retain the existing resource limits and policy gates.
3. Test lifecycle notification on an isolated worker. Prove a new event stream and activity, then prove rollback. The event pilot regressed readiness, so the delivered path retains polling. Instead, for a verified Kubernetes-only bundle, run the existing installer once during image assembly and mount only the resulting tree read-only. Use a separate approved digest and preserve the exact workspace, command gate and limits.
4. Check sensitivity to workload size. Vary the CPU request and limit together on separate Pods with the same larger install. Preserve Guaranteed QoS. Any production sizing change needs fresh admission sizing, node headroom and a new comparison.
5. Repeat the core cases in the reverse order. No command errors, identity or egress failures, oversubscription, pressure-worker OOM or leftovers are acceptable. Compare each order's median and P95, count individual seven-second responses and review regressions by scenario. Keep the experiment opt-in even when the averages improve.

## Rollout decision

The node operator verifies executable image volume support on every eligible runtime. The release owner publishes the installed tree and pins its digest. The Host owner owns pool limits, admission and proof. Measure both sides with the same runtime, security policy and cached digests. Verify per-worker metrics between two samples taken after priming. Reject a fallback, reconnect or worker restart. Restore the original installer pin and drain the trial on any isolation failure, unexplained long tail, worse P95, lower ready supply or unacceptable CPU cost on the target mix. Count failed starts and retries separately. Do not raise pool size, disable CFS quotas or shorten proof timeouts to meet a percentile target.
