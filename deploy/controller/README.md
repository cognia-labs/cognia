# Cognia Ops Controller production deployment

This Compose stack runs PostgreSQL, the controller, and a Caddy TLS boundary on any Linux host.
Caddy requests and validates the enrolled client certificate, removes all inbound trust headers, and
injects the certificate SHA-256 fingerprint plus a controller-only proxy token. The Axum service
rejects agent WebSockets that bypass this boundary.

Create `COGNIA_OPS_SECRET_ROOT` with mode `0700` and these files before starting:

- `database-url`: PostgreSQL URL matching the configured database password.
- `agent-ca.crt.pem` and `agent-ca.key.pem`: the enrollment CA certificate and private key.
- `operation-signing-key`: base64-encoded 32-byte Ed25519 seed.
- `agent-proxy-token`: at least 32 random bytes, without a trailing newline.

Set digest-pinned `POSTGRES_IMAGE`, `COGNIA_OPS_CONTROLLER_IMAGE`, and `CADDY_IMAGE`, configure the
OIDC issuer/audience and public domain, then run:

```sh
docker compose -f deploy/controller/compose.yaml up -d --wait
```

Only Caddy publishes ports. Never publish port 8080 or place another proxy between Caddy and the
controller unless it preserves the same header-stripping and private proxy-token contract.

## What a target may use

The deploy agent carries out a fixed set of providers per topology, listed in
`DeploymentTopology::supported_providers` (`crates/cognia-deployment/src/lib.rs`) and served by
`GET /v1/providers/capabilities`:

| Topology     | Snapshots                  | Secrets      | TLS                                  |
| ------------ | -------------------------- | ------------ | ------------------------------------ |
| `compose`    | `external-command`, `none` | `file`       | `existing`, `acme-http01`, `ingress` |
| `kubernetes` | `kubernetes-csi`           | `kubernetes` | `ingress`, `existing`                |

A target that names another provider is not production certified, and the agent refuses its preflight
and deploys.

## Restoring from a recovery point

A restore reads the server's local copy of the recovery point, and the object store's when there is no
local copy. A damaged local copy is refused and never replaced. To restore the object store's copy
instead, choose it in the app's confirmation, or send `"source": "object-store"` with the
`recoveryPointId` to `POST /v1/servers/{id}/restore`. The controller refuses that choice with
`object_store_copy_unavailable` for a volume snapshot, which has no such copy.

A restore on Kubernetes always reads the object store: the container that does it does not mount the
live data volume, which holds the local copy. The app therefore does not ask there.

## Collected server logs

The controller deletes the server log lines it collected 30 days after it stored them. Set
`COGNIA_OPS_LOG_RETENTION_DAYS` to keep them for another number of days, up to 36500, or to `0` to keep
them forever. The controller does not start with any other value. It cleans up when it starts and then
once a day. A cleanup that fails is logged and tried again the next day.

The age counts from when the controller stored the line, not from the time the server wrote in it. Lines
stored by a version without this setting count from the upgrade. A deleted line is not collected again.

## Operations with an unknown result

An agent names the operation it runs in every heartbeat, and only that renews the operation's lease.
The operation becomes `reconciling` ("Result unknown" in the app) when:

- the agent disconnects, or is silent for 90 seconds, before its result is recorded;
- the agent still reports it after 30 minutes for a check, a collection or a key rotation, 2 hours for
  a release operation, or 6 hours for a backup or restore.

It may have changed the target. So it is not queued again, it cannot be cancelled, and no other
operation runs on that target. It ends in one of two ways:

- The same agent reconnects and gets the operation again under its original ID. It answers with the
  result it saved, or, if it was stopped halfway, finishes the work.
- The agent is gone for good. Check the target, then close the operation in the app or with
  `POST /v1/operations/{id}/close` (scope `servers:operate`). It is recorded as failed with
  `operation_result_unknown`, and the next operation may run.

After a release operation without a verified release, the server keeps showing the last verified one
and says that the running version is unknown. A rollback returns to that verified release.

Operations that were running while the controller was upgraded from a version without this state keep
no copy of what was sent, so an operator has to close them.

## Updating

Update the controller and its agents together; see
[the agent's README](../agent/linux/README.md).
