# Cognia k8s deployment (ADR-0059 D9 — T3 topology)

Kustomize tree for running the self-host suite on Kubernetes. One tenant =
one namespace stamped from `tenant-template/`; the shared services
(signaling, share) live once in the base.

```
cluster/          # cluster-scoped prerequisites (RuntimeClasses)
base/             # cognia-server StatefulSet + signaling + share + guardrails
tenant-template/  # per-tenant overlay — copy, set NAMESPACE + secrets, apply
overlays/kind/    # local kind smoke (no sandboxed runtime, 1 replica)
```

cognia-server serves HTTPS on **27890** (tracks the companion
`DEFAULT_PORT`; 7890 is the Clash proxy default).

## Quick start (kind)

```bash
kind create cluster --name cognia
kustomize build deploy/k8s/overlays/kind | kubectl apply -f -
kubectl -n cognia-kind wait --for=condition=ready pod -l app=cognia-server --timeout=300s
kubectl -n cognia-kind port-forward svc/cognia-server 27890:27890 &
kubectl -n cognia-kind port-forward svc/signaling 7892:7892 &
kubectl -n cognia-kind port-forward svc/share 8787:8787 &

# Tier-2 smoke: COGNIA_SMOKE_EXEC reroutes the loopback-only steps
# (pair, service token) from `docker compose exec` to `kubectl exec`.
SHARE_UPLOAD_SECRET=kind-smoke-secret \
COGNIA_SERVER_URL=https://localhost:27890 \
COGNIA_SMOKE_EXEC="kubectl -n cognia-kind exec -i cognia-server-0 --" \
  node scripts/smoke/compose-smoke.mjs --tier server
```

## Production notes (docs-only in D9)

- **Public URL is mandatory**: the base wires `COGNIA_PUBLIC_URL` from the
  `cognia-config` ConfigMap key `publicUrl` (kustomize `configMapGenerator`
  in every overlay). `cognia-server pair` embeds it in the `cgnp3` payload;
  leaving it unset used to advertise an unreachable loopback default.
- **Signaling has internal and public URLs**: set `signalingUrl` to the
  cluster-internal `ws://signaling:7892/signaling`, and derive
  `publicSignalingUrl` from `publicUrl` as
  `wss://<public-host>/signaling`. The base Ingress sends that path to the
  `signaling:7892` Service before the `/` fallback to `cognia-server`.
- **Sandboxed runtime**: apply `cluster/runtimeclass-gvisor.yaml` (or kata)
  and set `runtimeClassName: gvisor` on the cognia-server pod spec via the
  tenant overlay. Runner pods inherit it. Requires containerd + runsc on the
  nodes — see the gVisor install docs; NOT provisioned by these manifests.
- **TLS/ACME**: terminate at your ingress controller (cert-manager +
  ingress-nginx or Caddy ingress), re-proxying to the cognia-server Service
  over its self-signed HTTPS exactly like `deploy/compose/Caddyfile` does.
- **Multi-user auth (Logto)**: the T3 topology is the multi-tenant rung —
  wire OIDC per tenant via the `cognia-config` keys `logtoIssuer` +
  `logtoAudience` (+ optional `logtoRequiredScopes`, `logtoJwksTtlSecs`).
  Both issuer AND audience must be set to turn OIDC on. Seed flow and the
  issuer-consistency footgun: `deploy/compose/LOGTO.md`.
- **One live server per tenant, never two replicas**: the StatefulSet is
  pinned to `replicas: 1` and must stay there. `cognia-server serve` takes an
  exclusive advisory lock on `<data>/.cognia/headless-active.lock`, so a
  second pod against the same PVC refuses to start (and an RWO PVC would
  not attach to it anyway). The brain owns the data (ADR-0059 D3); scale by
  stamping more tenants (one namespace + one PVC each), not by raising
  `replicas`. The rolling update terminates the old pod before the new one
  starts, which is the only order the lock permits.
- **Runner pods and shared namespaces**: every runner pod carries
  `cognia.deployment=<id>` and the boot-time orphan sweep only deletes pods
  with the same value. The id defaults to one persisted under the tenant's
  data PVC; set `COGNIA_DEPLOYMENT_ID` (label-safe, ≤63 chars) when you want
  a readable one. One tenant per namespace already isolates the sweep; the
  label is what keeps it correct if two servers ever share a namespace.
- **Master key**: each tenant needs a `cognia-secrets` Secret with
  `COGNIA_MASTER_KEY` (64 hex). Rotation: `kubectl exec ... -- cognia-server
rotate-master-key --new-key ...`, then update the Secret.
- **Runners (T2-in-T3)**: external agents run as **runner Pods** via the k8s
  exec backend (`COGNIA_EXEC_BACKEND=kubernetes`, `k8s-exec` build feature —
  in the published `cognia-server` images). Enable per tenant: uncomment the
  `runners/` resource + patch + the `execBackend`/`runnerImage`/
  `workspacesPvc` literals in `tenant-template/kustomization.yaml`. Each
  agent gets one pod (agent as the container's only process, stdio over pod
  attach), mounting ONLY its workspace as a `subPath` of the shared
  `cognia-workspaces` PVC. Runner pods are pinned to the server's node
  (downward API) so an RWO PVC works; with RWX storage the pinning is
  unnecessary. Runner pods meet the `restricted` Pod Security level: uid/gid
  10001 with `runAsNonRoot`, the `RuntimeDefault` seccomp profile, no
  privilege escalation and every capability dropped. A runner pod takes the
  server pod's `runtimeClassName` (so the gvisor patch covers runners too)
  unless `COGNIA_RUNNER_RUNTIME_CLASS` names another, and always the server
  pod's image pull secrets (`COGNIA_SERVER_POD_NAME`, downward API). Each
  runner pod is limited to 10 GiB of ephemeral storage
  (`COGNIA_RUNNER_EPHEMERAL_STORAGE_MB`). A pod that does not start is
  reported with its scheduling or container reason and deleted. Not mapped
  from the Docker flavor by design: a custom seccomp profile (use the gvisor
  RuntimeClass), pids limit (kubelet config), network mode (NetworkPolicy in
  `guardrails.yaml`). The pods-create/attach Role in
  `base/cognia-server-rbac.yaml` is attached via the `cognia-server`
  ServiceAccount and is inert while the backend is off.
- **Restricting outbound traffic**: NetworkPolicies only add up, so a stricter
  policy beside `default-egress` restricts nothing. Replace or delete
  `default-egress` in the tenant overlay instead. The opt-in
  `components/egress-deny-metadata` component does this to keep pods away
  from cloud instance metadata (169.254.0.0/16, `fd00:ec2::254`,
  `fd20:ce::254`), while still allowing DNS and every in-cluster pod by
  selector. Before enabling it on a self-hosted Cilium cluster, set
  `policyCIDRMatchMode: nodes` or allow the `kube-apiserver` entity: an
  ipBlock does not match the apiserver's host-network nodes there, and
  cognia-server could not create runner pods. Workloads that use EKS Pod
  Identity or GKE Workload Identity lose that link-local agent.
- **Persistent shared-browser runtimes (experimental)**: create the aggregate
  per-tenant secret first (`kubectl -n <tenant> create secret generic
workspace-runtime-secrets --from-literal=<workspace-id>=<32+ char secret>`),
  then render `workspace-runtime-template.yaml` with `WORKSPACE_ID=<id>
envsubst` and apply it in the same namespace. Each rendered runtime receives
  dedicated workspace/profile PVCs, has no service-account token, and exposes
  only an internal ClusterIP. Add `remoteBrowserEnabled=true` and
  `remoteBrowserWorkspaces=<comma-separated ids>` to `cognia-config`; the base
  server mounts the same Secret read-only and resolves runtimes through
  `workspace-runtime-{workspace}:27910`. Keep the feature flag false until the
  image, Secret, PVC, and health probe exist. Never mount another workspace,
  the host filesystem, or a container-runtime socket into these pods.
  The runtime image carries no agent CLI: a workspace in
  `remoteBrowserWorkspaces` runs its agents there only after
  `workspace-runtime-agent-bundle.patch.yaml` (rendered with the same
  `WORKSPACE_ID` and a digest-pinned `AGENT_BUNDLE_IMAGE`) is applied with
  `kubectl patch statefulset workspace-runtime-<id> --type strategic
--patch-file`. Its init containers stage the bundle into an `emptyDir` at
  `/cognia` with the bundle's own `cognia-sandboxd install`; the runtime
  mounts it read-only and reports it on `/v1/health` (`agentBundle`).
  Without it cognia-server refuses each routed agent before it starts
  (`workspace_runtime_command_missing`).

## Preload sandbox images on an eligible node

Run [prefetch-sandbox-images.mjs](./prefetch-sandbox-images.mjs) from the
repository root before a planned burst on the Kubernetes sandbox provider
(ADR-0221). Leave it out of interactive startup. The Job costs time, registry
bandwidth and node disk space even when no one subsequently uses the images.

Use an operator kubeconfig for a dedicated tenant namespace. The caller needs
only create, get and delete on namespaced batch Jobs. No change to the server's
Role is required. Use a node and RuntimeClass supporting
[Kubernetes image volumes](https://kubernetes.io/docs/reference/storage/volume-types/#image).
The feature is [enabled by default in Kubernetes 1.35](https://v1-35.docs.kubernetes.io/blog/2025/12/17/kubernetes-v1-35-release/).
Confirm support on the actual worker runtime before relying on a cache hit.

Set `SANDBOX_IMAGE` and `AGENT_BUNDLE_IMAGE` to the exact approved provider
references. Set `BUSYBOX_IMAGE` to a separately trusted helper containing
`/bin/busybox`. All three must be registry-qualified and pinned by SHA-256
digest. The example renders JSON locally. Append `--execute` to launch it.

```sh
node deploy/k8s/prefetch-sandbox-images.mjs \
  --namespace "$TENANT_NAMESPACE" --node "$WORKER_NODE" \
  --image "$SANDBOX_IMAGE" --bundle "$AGENT_BUNDLE_IMAGE" \
  --helper "$BUSYBOX_IMAGE" --deadline 180
```

- Match the provider's optional `--runtime-class`, `--service-account`,
  repeated `--selector key=value` and repeated `--pull-secret name`. Use
  names of existing pull Secrets. Never pass registry passwords on the CLI.
- Each invocation targets one node through scheduler affinity. Normal taints,
  resource checks and the provider's selectors still apply. Run serially on
  selected nodes within the operator's quota. No background refill runs.
- Only the helper executes, as UID 65532 with all capabilities dropped,
  a read-only root and no service account token. Both target images are
  read-only volumes. No user code, source checkout, host path, container
  socket or privileged agent is needed. Use a namespace with default-deny
  egress and no automatic sidecar injection.
- Requests and limits are 10m CPU, 16 MiB RAM and 16 MiB ephemeral storage.
  Budget the image layers separately on the node. The deadline is 1–3600
  seconds. The Job has zero retry budget, with
  [automatic cleanup](https://kubernetes.io/docs/concepts/workloads/controllers/job/#ttl-mechanism-for-finished-jobs)
  60 seconds after termination as a backstop. Completion, failure and
  interruption request foreground deletion using the original Job UID.
- Success prints the Job identity, node, image digests and elapsed time.
  Verify the next sandbox's `Pulled` events on the same node. Cache entries
  may be evicted and credentials may need revalidation.
  [Image pull policy](https://kubernetes.io/docs/concepts/containers/images/#image-pull-policy)
  and provider admission remain unchanged. If the Job fails, inspect namespace
  events. Do not relax isolation or run the tenant image's entrypoint to warm it.

## Compare sandbox worker lifecycle updates

Use the [comparison plan](../../docs/plans/2026-12-20-sandbox-kubelet-runtime.md)
for cold starts with cached images. Keep the same RuntimeClass, admission
limits, deny policy and supervisor proof on both arms. Report permit waits,
actual warm claims and resource use including unclaimed Pods.

### Optional preinstalled bundle

Use this only for Kubernetes-only deployments whose eligible nodes support
[image volumes](https://kubernetes.io/docs/tasks/configure-pod-container/image-volumes/)
and execution from a **read-only** mount. Test each runtime, node pool,
architecture and registry. Fail closed on an unsupported runtime or mount.
The measured pair was K3s v1.35.0+k3s1 with containerd v2.1.5-k3s1 on arm64.
A subdirectory mount on that pair exposed the entire image root. The dedicated
build target puts just the validated installation at the root.

1. Build [the bundle](../bundle/Dockerfile) with your standard reviewed pins
   and release tag. Select `--target image-volume` for a separate artifact.
   For example, run this from the repository root with the target architecture
   and tag set for the deployment.

   ```sh
   docker buildx build --platform "${PLATFORM:?}" --target image-volume \
     --build-arg BUNDLE_RELEASE_TAG="${RELEASE_TAG:?}" \
     -f deploy/bundle/Dockerfile -t "${VOLUME_IMAGE:?}" --load .
   ```

   This target runs the regular installer during assembly and copies its
   output including the three stage markers. Publish through the normal
   trusted release process. Verify the release, signatures and digest, then
   pin that artifact as the admitted bundle for this deployment. The
   [desktop Host](../../crates/cognia-sandbox-pool/src/desktop.rs) reads
   `COGNIA_AGENT_BUNDLE_IMAGE` as one process-wide release reference, such
   as `registry.example/team/volume:release@sha256:…`. Align all eligible
   Kubernetes providers before restarting the Host with the new pin. Keep
   local Docker, E2B and workspace runtime installations on a separate Host
   with the original installer. Retain the installer pin for rollback.

2. In the Kubernetes provider settings set `imageVolumeBundleDigest` to the
   same lowercase `sha256:…` digest. This field only selects the layout for
   the already admitted image. It cannot redirect a pull. Leave it empty to
   disable. Never enter a regular installer digest here. An unmatched bundle
   still uses three init containers, or one with a matching, separately
   verified `singleInitBundleDigest`. The same digest cannot select both.
3. Check the admitted Pod has the exact pinned image volume mounted read-only
   at `/cognia`, no staging init containers, a fresh writable workspace,
   the original policy and no service account token. Verify the gate, all
   three stage markers, supervisor identity and denial of egress before
   scaling traffic. Standby Pods still consume the full admission budget.
4. Drain pending work before changing pins. On pull, execution, identity,
   latency or isolation failures, restore the installer artifact and clear
   the image-volume pin together. Restart the Host, prime and verify on the
   same worker.
   There is no automatic retry with a different image or writable mount.

### Check image retention before a burst

Use an existing operator context with read access to Nodes and the kubelet
proxy. Do not grant these permissions to the Host or sandbox. With kubectl
on PATH, run this after the pull on **each** eligible worker and again
after worker replacement, storage pressure or a rollout.

```sh
set -eu
node deploy/k8s/sandbox-node-profile.mjs image-cache \
  "${NODE:?set an eligible worker name}" \
  "${SANDBOX_IMAGE:?set the full sandbox reference with digest}" \
  "${BUNDLE_IMAGE:?set the full bundle reference with digest}"
```

Use two distinct, fully qualified digest references with the same registry
and repository syntax as the prefetch command. Each kubectl call has a
10-second API timeout and a 15-second process deadline, including credential
lookup. Failures omit raw responses and node configuration.

The command reads Node status, the [kubelet summary](https://kubernetes.io/docs/reference/instrumentation/node-metrics/)
and configz in the current kubectl context. It exits nonzero if either exact
reference is unconfirmed, the samples are unavailable, or image filesystem
usage reaches the worker's configured [GC threshold](https://kubernetes.io/docs/concepts/architecture/garbage-collection/#container-image-lifecycle).
Check available space on the entire mount, including other workloads and
logs. Restore headroom for unpacking and concurrent writes, re-prime both
pins and repeat the check before sending traffic. Leave GC enabled.

Node status can lag or truncate its image inventory. Investigate an
unconfirmed pin with the operator's local CRI inventory. A successful
sample does not lock an image in place. Continue checking actual Pod startup
including pulls, the read-only mount and isolation as described above.

### Feed worker pressure to the sandbox Host

With `prewarmSecs` enabled, `prewarmMaxPods` from 2 to 4 and
`maxConcurrentPrepares` from 5 to 8, the Host tracks successful creation
times and the age of unfinished fills. It can also read a local file set by
`COGNIA_SANDBOX_PRESSURE_FILE` at Host startup. This input is optional.
Keep the file in a trusted directory outside sandbox mounts. The sandbox
service account needs no additional permissions.

Leave the pressure file unset until you have compared empty-pool starts,
bursts and peak Pod memory with your own workload. The
[multi-node replay](../../docs/evidence/2026-12-21-sandbox-adaptive-create.md)
found faster admission alongside slower cold starts and a higher burst
memory peak. A shorter permit wait alone is insufficient for rollout.

Use an operator monitor to sample the same eligible workers every second.
On each worker, read the relevant **quota-bearing** cgroup v2 counters.
Record `nr_periods` and `nr_throttled` from `cpu.stat`, `high` from
`memory.events`, and the `some` total in microseconds from
`memory.pressure`. A root cgroup without a quota may have no useful CPU
periods. Do not sum overlapping parent and child counters. Use a stable
identity that changes on reboot or cgroup replacement. Example snapshot
with Unix time in milliseconds and cumulative counters follows.

```json
{
  "atMs": 1797822600000,
  "workers": {
    "worker-a": { "id": "boot-a/42", "periods": 100, "throttled": 30, "high": 4, "stallUs": 55000 }
  }
}
```

Supply two complete snapshots 0.5 to 4 seconds apart. On the Host, run
this after each sample with the configured provider ID. The temporary file
must be on the same filesystem as the destination.

```sh
set -eu
umask 077
file=${COGNIA_SANDBOX_PRESSURE_FILE:?}
tmp=$(mktemp "$file.XXXXXX")
trap 'rm -f "$tmp"' EXIT
node deploy/k8s/sandbox-node-profile.mjs pressure "${PROVIDER_ID:?}" before.json after.json >"$tmp"
mv "$tmp" "$file"
```

The tool rejects a changing worker set, changed identities or counter resets.
It sums CPU periods and high events and uses the largest worker stall
percentage. Publish one provider per file. Keep monitor and Host clocks
synchronized. Missing, malformed, future, mismatched and expired samples
leave only local timing feedback. Stop publication for four seconds to
withdraw the signal. For static preparation concurrency, restore the default
four permits. Keep existing provider quotas, eviction and isolation policies.

### Read-only worker diagnosis

Measure the wait between init exit and sandbox creation, and between
sandbox start and API readiness. Compare the Pod cgroup's `cpu.stat` with
CRI operation times. [EventedPLEG](https://kubernetes.io/docs/tasks/administer-cluster/switch-to-evented-pleg/)
is alpha on the tested release. It regressed readiness on this worker
despite active event delivery. The image-volume path uses normal polling.

Use an existing operator metrics feed or a pre-authorized admin context.
Never grant node proxy rights to sandbox workloads. Prime one real sandbox
first so the operation counters exist. Select `generic` for polling or
`evented` to diagnose an existing event stream. Choose a unique run name
each time. The verifier reads local Prometheus text files.

```sh
set -eu
mode=generic
run="${RUN_ID:?set a unique capture name}"
metrics="/api/v1/nodes/${NODE:?set a dedicated worker name}/proxy/metrics"
kubectl get --raw "$metrics" > "$run.before"
# Run a sandbox burst on this worker, confirm identity and await cleanup.
kubectl get --raw "$metrics" > "$run.after"
node deploy/k8s/sandbox-node-profile.mjs "$mode" "$run.before" "$run.after"
```

Collect both samples on the same kubelet process. The strict check requires
an error-free connection since process start and new event latency samples
in event mode, or relists with the gate disabled in polling mode. If the
process start timestamp changes, take a fresh pair of samples even when the
supervisor PID appears unchanged. Counts cover node-wide CRI attempts.
Correlate Pod UIDs with task events and measure end-to-end latency separately.
