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
