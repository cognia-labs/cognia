# Cognia self-host compose suite

Docker Compose deployment of the Cognia cloud services (ADR-0059). One
`docker-compose.yml` with profiles for the phase ladder.

> **Port migration note**: cognia-server moved from 7890 to **27890**
> (7890/7891 are the Clash proxy defaults and fail to bind on most dev
> hosts). Pre-migration installs must update `.env`
> (`COGNIA_PUBLIC_URL`), firewall rules, and **re-pair devices** — the old
> pair payloads advertise the dead port.

## Quick start

```bash
cd deploy/compose
cp .env.example .env
# edit .env: set SHARE_UPLOAD_SECRET (openssl rand -hex 32)

docker compose up -d --wait            # signaling + share
SHARE_UPLOAD_SECRET=... node ../../scripts/smoke/compose-smoke.mjs   # tier-1 smoke
```

## Profiles

| Command                                                                                                      | Brings up                            | Smoke tier       |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------ | ---------------- |
| `docker compose up`                                                                                          | signaling (7892), share (8787)       | `services`       |
| `docker compose --profile server up`                                                                         | + cognia-server (27890)              | `server`         |
| `docker compose --profile server --profile tls up`                                                           | + Caddy (80/443)                     | `tls`            |
| `docker compose --profile observability up`                                                                  | + Prometheus (9090)                  | —                |
| `docker compose --profile logto up`                                                                          | + Logto IdP (3001/3002, pg, redis)   | — (see LOGTO.md) |
| `docker compose -f docker-compose.yml -f docker-compose.t2.yml --profile server --profile remote-browser up` | + isolated default workspace runtime | `remote-browser` |

`pnpm audit:deploy-suite` (part of `check:all`) keeps this suite coherent:
Dockerfile bases against the Rust/Node/pnpm pins, every default image against
what `images.yml` publishes, and the multi-instance invariants below.

The `server` profile needs a master key. There is no OS keyring inside a
container, so the headless secret store (ADR-0059 W5) takes it from
`COGNIA_MASTER_KEY` in `.env` (`openssl rand -hex 32`), or, when that is empty,
from `/data/master.key` in the data volume. Create that file once with
`docker compose --profile server run --rm cognia-server init` (ADR-0224 A1); it
is never replaced. Losing the key makes the store (Host signaling identities,
provider credentials, and other encrypted secrets) unreadable, so back it up.
Paired device private keys remain on the client and five-minute access tokens
are process-memory only.

The server runs `serve --no-mdns`: multicast has no meaning on a container
network. Phones and desktops pair over the relay with
`docker compose exec cognia-server cognia-server pair`, which prints a
`cgnp4|…` invitation that works without a public domain.

### Scraping Host metrics (`observability` profile)

Prometheus scrapes cognia-server's operator-gated `/metrics` with a bearer
token. Create it once before the first `--profile server --profile observability
up`:

```bash
./metrics-operator-token.sh
```

It writes `secrets/metrics-operator-token` (git-ignored; set
`COGNIA_OPERATOR_SECRETS_DIR` to keep it elsewhere). cognia-server reads it
from a read-only mount and Prometheus receives it as the
`metrics_operator_token` secret, so both always hold the same value. Without
the file only loopback can read `/metrics`, and the profiles that do not run
Prometheus never need it. `./metrics-operator-token.sh --rotate` replaces the
token; recreate Prometheus afterwards, since its secret stays bound to the old
file.

The RPC series count each request once by how it ended:
`cognia_rpc_duration_seconds{plane,outcome}` keeps completed work, the 202 that
acknowledges a request already running and errors in separate distributions,
and `cognia_rpc_rejections_total{plane,reason}` separates `capacity` (the brain
bridge's in-flight or queue limit, the saturation signal) from `rate_limited`
(a device over its quota) and `unavailable` (a dependency down or a command not
served here).

Renamed or removed on 2026-11-23; update dashboards and alerts that read them:

| Before                                              | After                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `cognia_rpc_saturated_total{plane}`                 | `cognia_rpc_rejections_total{plane,reason="capacity"}`                               |
| `cognia_rpc_duration_seconds{plane}`                | `cognia_rpc_duration_seconds{plane,outcome}` (sum over `outcome` for the old series) |
| `cognia_rpc_calls_total`, `cognia_rpc_errors_total` | removed; use `cognia_rpc_requests_total{plane,outcome}`                              |

### Production overlay

`compose.production.yaml` hardens the `server` profile for an operator-run
deployment (read-only root, dropped capabilities, resource limits) and
**requires** digest-pinned images, `COGNIA_PUBLIC_URL`, `COGNIA_CONFIG_REVISION`
and S3-compatible object backup. Each production overlay names the images it
runs to `cognia-server` (`COGNIA_DEPLOYMENT_IMAGE_<NAME>`) and sets
`COGNIA_REQUIRE_PINNED_IMAGES=true`; the server refuses to start while any of
them, or the runner, workspace runtime or agent bundle image it launches, is a
tag such as `:latest` instead of `@sha256:<digest>`, and names each one. With
the sandbox pool on (`COGNIA_SANDBOX_POOL_ENABLED`), it also refuses to start
without `COGNIA_AGENT_BUNDLE_IMAGE`, since no task container could start and
dispatched runs would lose their built-in tools; set
`COGNIA_SANDBOX_POOL_ENABLED=false` for a production stack without sandboxes.
Secrets come from files, never from `.env`:
`COGNIA_SECRET_ROOT` is a host directory mounted read-only at
`/run/cognia-secrets`, holding

| File                             | Read as                                          |
| -------------------------------- | ------------------------------------------------ |
| `master-key`                     | `COGNIA_MASTER_KEY_FILE` (64 hex)                |
| `master-keys/<v>.key`            | versioned keys (`COGNIA_MASTER_KEY_DIR`)         |
| `backup-keys/`                   | backup encryption keys (`COGNIA_BACKUP_KEY_DIR`) |
| `s3-access-key`, `s3-secret-key` | object-store credentials                         |
| `metrics-operator-token`         | the `/metrics` operator bearer                   |

Set `SHARE_UPLOAD_SECRET_FILE` for personal uploads and
`SHARE_TICKET_KEY_FILE` for the separate 64-hex-digit ticket signing key.
Both files are required by the production overlay. Back them up and keep
the ticket key stable when restarting or replacing the container.

A backup the controller starts on a running server refuses writes only while it
fixes the moment to copy. The server logs how long that took
(`backup: writes were paused for …`).

`cognia-server backup --id <id>` keeps each recovery point in the data volume
(`backups/<id>.cgbk`) and in the object store. `cognia-server restore
--recovery-point <id> --destination-volume <empty directory>` uses the local
copy when there is one. If that copy is damaged, the restore stops and its error
says whether the object store also holds the recovery point. Add
`--from-object-store` to restore that copy. It is downloaded into the
destination first, which needs room for the archive and the restored data
together. The Servers page offers the same choice when it asks to confirm a
restore.

An archive over 1 GiB is uploaded in parts of 256 MiB, and a part that fails is
sent again on its own. That needs the same bucket permission as a single upload
(`s3:PutObject`), plus `s3:AbortMultipartUpload` to take back the parts of an
upload that failed. A server that is stopped in the middle cannot take them back,
so give the bucket a lifecycle rule that removes unfinished uploads
(`AbortIncompleteMultipartUpload`) after a few days.

A personal always-on host at home does not need this overlay: the base `server`
profile with `init` is the BYO path (ADR-0224).

#### Rotate the master key

The server starts with `master-key`. When that key does not open the secret
store, it uses the file in `master-keys/` that does, so a rotation survives a
restart before `master-key` is changed.

1. Before the first rotation, copy the current key to
   `master-keys/<current version>.key`.
2. Write the new key (`openssl rand -hex 32`) to `master-keys/<new version>.key`.
   A version uses letters, digits, `-`, `_` and `.`.
3. Rotate to that version with **Rotate key** on the app's Servers page. For a
   server without an Ops Controller:

   ```bash
   docker compose … exec cognia-server curl --fail-with-body --insecure \
     --header 'content-type: application/json' \
     --data '{"keyVersion":"<new version>"}' \
     https://127.0.0.1:27890/operator/maintenance/rotate-key
   ```

   The running server writes its store under the new key and checks that its
   next start can read it. If it cannot, the rotation is undone and reported as
   failed.

4. Write the new key to `master-key` too. Do it before you go back to an older
   server release, which does not look into `master-keys/`.

Keep an old version's file while you keep recovery points from its time. They
can only be read with that key.

`cognia-server rotate-key` and `rotate-master-key` are for a stopped server and
refuse to run beside a live one. Without `master-keys/`, they end with
`NOT COMPLETE` until you put the new key where the server reads it.

The server-side WebRTC rendezvous uses `COGNIA_SIGNALING_URL`, which defaults
to the Compose-internal `ws://signaling:7892/signaling`. Browsers and mobile
clients must never receive that Docker DNS name: set
`COGNIA_PUBLIC_SIGNALING_URL` to the public `wss://<domain>/signaling` URL,
or leave it empty for `/api/auth/config` to derive the same-origin URL from the
Caddy forwarded host and scheme. Caddy routes `/signaling` to the signaling
service while keeping the remaining API and WebSocket paths on
`cognia-server`.

Signaling publishes port 7892 on loopback only. Expose `/signaling` and
`/signaling/healthz` through Caddy. The root `/healthz` belongs to Companion.
The `compose.tls-existing.yaml` override supplies a certificate to the same
routing configuration. Caddy overwrites the forwarded client address.
For an external proxy, overwrite X-Forwarded-For, X-Forwarded-Host and
X-Forwarded-Proto and keep the upstream private. Tune
`SIGNALING_MAX_CONN_PER_IP` (default 50) for expected NAT sharing.
Run one signaling instance per endpoint. Updating the process reconnects
both peers and starts a fresh in-memory quota.

## Public share links

Use matching Web and share images that implement drafts, claims, capabilities
and `/readyz`. Upgrade the API and the reader before enabling new senders. The
`tls` profile serves the reader at `/share/view` and forwards
`/v1/share-capabilities`, `/v1/share`, its children and the organization
share routes to `share:8787`. Port 8787 alone serves only the API.

For an existing certificate, set `COGNIA_TLS_CERT_FILE` and
`COGNIA_TLS_KEY_FILE` to the host paths and add `-f compose.tls-existing.yaml`
after the base Compose file. This keeps the same Caddy routes and reader.

Build the Web image for the public origin. Compose defaults
`NEXT_PUBLIC_SHARE_URL` to `https://${COGNIA_DOMAIN}`. Set it explicitly for a
different public scheme, name or port. Changing it requires rebuilding the
Web image. A prebuilt image must already contain the intended origin.

```bash
docker compose --profile server --profile tls build caddy
docker compose --profile server --profile tls up -d --wait
curl -fsS "https://${COGNIA_DOMAIN}/v1/share-capabilities"
curl -fsS "https://${COGNIA_DOMAIN}/share/view" | grep -o 'name="cognia-share-api" content="[^"]*"'
```

Check that the marker and the URL in **Settings → Data → Public share links**
match. Use a persistent `SHARE_TICKET_KEY` for the base profile too. With
no ticket key a restart invalidates outstanding attachment tickets. To enable
organization sharing, use the `collab` profile on this origin and set
`SHARE_GRANT_KEY` to the signing key used by `COLLAB_GRANT_KEY`. Keep these
values server-side.

Allow at least 4 GiB for the example `share_data` volume. The logical budget
is 3 GiB and the free-space reserve is 256 MiB. Tune `SHARE_MAX_STORAGE_BYTES`,
`SHARE_STORAGE_RESERVE_BYTES` and optionally `SHARE_MAX_ORG_STORAGE_BYTES`.
Leave the last variable unset to omit the organization cap. Before upgrading
stop the writer and back up the database, its WAL state and the entire blob
tree including the hidden volume marker. The native schema migration is
one-way. Restore the matching set together for rollback. See the
[native store guide](https://github.com/cognia-labs/cognia-services/blob/main/services/share-server/README.md#upgrade-the-native-store).

## Collaboration storage

collab-server keeps object bytes outside PostgreSQL: shared-chat attachments
and Host file-request results today, and team files next
([ADR-0262](../../docs/content/docs/en/adr/0262-team-files-are-a-files-location-the-collaboration-server-stores.md)).
Desktop and cloud Hosts upload and download through collab-server's HTTPS
address. Only collab-server talks to the database and the bucket, so a file
stays readable after the Host that uploaded it goes offline.

### Choosing a tier

| Use                      | Where to run it                                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Personal use or a pilot  | One always-on machine (a VPS, a home server or a NAS) with the `collab` profile. PostgreSQL and objects each live on a volume (`collab_pg`, `collab_objects`). Back both up to another place.   |
| A small team, production | collab-server on an always-on cloud host, with a managed PostgreSQL and a private S3-compatible bucket in the same region. This is the recommended starting point.                              |
| On-premises              | An existing internal server or private cloud that reuses the organization's PostgreSQL and S3-compatible storage. First check that desktop Hosts and cloud Runners can all reach collab-server. |

Several collab-servers may share one database, behind a load balancer without
sticky sessions
([ADR-0291](../../docs/content/docs/en/adr/0291-collaboration-servers-tell-each-other-what-they-announced.md)).
They find each other through PostgreSQL. Each of them needs:

- the same `COLLAB_GRANT_KEY` and the same settings;
- a `COLLAB_DATABASE_URL` that reaches PostgreSQL itself or a pooler in session
  mode, because `LISTEN` does not work through a pooler in transaction mode;
- object storage they all reach: a bucket, or one directory mounted on each.

Give the service a database of its own. PostgreSQL delivers notifications to
every role that listens in a database, whatever its row policies say.

Put collab-server, PostgreSQL and the bucket in the region where the main
Runners and people are. When collab-server runs in the bucket's region, use the
provider's internal endpoint: the bucket never needs a public endpoint.

### Settings

| Variable                                       | Meaning                                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `COLLAB_OBJECT_STORE`                          | `local` or `s3`. Blank infers it: S3 when any `COLLAB_S3_*` value is set, otherwise local.                                                       |
| `COLLAB_OBJECT_STORE_LOCAL_DIR`                | Directory for the local backend. Blank uses `data/collab-attachments` under the image's working directory, which is the `collab_objects` volume. |
| `COLLAB_S3_ENDPOINT`                           | The service endpoint **without** the bucket. Blank with `COLLAB_OBJECT_STORE=s3` means AWS.                                                      |
| `COLLAB_S3_BUCKET`, `COLLAB_S3_REGION`         | Bucket (default `cognia-collab`) and signing region (default `us-east-1`).                                                                       |
| `COLLAB_S3_ACCESS_KEY`, `COLLAB_S3_SECRET_KEY` | Both or neither. Neither reads the environment's credentials (instance role, web identity, `AWS_*` variables).                                   |
| `COLLAB_S3_SESSION_TOKEN`                      | Session token for temporary credentials; needs both keys.                                                                                        |
| `COLLAB_S3_ADDRESSING`                         | `path` (default) or `virtual`. With `virtual` the server puts the bucket in front of the endpoint's host name.                                   |
| `COLLAB_S3_PREFIX`                             | Key prefix inside the bucket, for a bucket that also holds other data.                                                                           |
| `COLLAB_OBJECT_MAX_BYTES`                      | Largest single object in bytes. Default 2 GiB.                                                                                                   |
| `COLLAB_ATTACHMENT_MAX_BYTES`                  | Largest shared-chat attachment in bytes. Default 50 MiB; it cannot exceed `COLLAB_OBJECT_MAX_BYTES`.                                             |
| `COLLAB_TEAM_FILES_ENABLED`                    | Serve team files (ADR-0262). Default `false`; `/health` lists `team-files` when on.                                                              |
| `COLLAB_TEAM_FILE_MAX_BYTES`                   | Largest team file in bytes. Default 2 GiB; it cannot exceed `COLLAB_OBJECT_MAX_BYTES`. An org's file-sharing policy may set a lower cap.         |
| `COLLAB_TEAM_FILES_DEFAULT_QUOTA_BYTES`        | Each workspace's quota until a Maintainer sets one. Default 50 GiB. Unfinished uploads count until they finish or expire.                        |
| `COLLAB_TEAM_FILES_MAX_QUOTA_BYTES`            | The highest quota a Maintainer may set. Default 1 TiB.                                                                                           |

Contradictory or half-given settings stop the server at startup with a message
that names the variables. Examples: a local directory together with an
endpoint, an access key without its secret key, or a bucket name with a dot
under virtual-hosted addressing over HTTPS. The startup log names the store it
chose, without credentials:
`object store store=S3 bucket team-files at https://… (virtual addressing, static keys)`.

### Addressing by provider

Each row quotes the provider's public documentation. Before relying on a
provider, run the acceptance check below against it.

| Store                | Endpoint (no bucket)                                                    | `COLLAB_S3_ADDRESSING`                                | Source                                                                                                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Amazon S3            | blank; set `COLLAB_S3_REGION`                                           | `virtual`                                             | [Virtual hosting of buckets](https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html)                                                                                                                                        |
| Cloudflare R2        | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, region `auto`          | `virtual`                                             | [R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/), [SFTPGo on R2](https://docs.sftpgo.com/enterprise/s3-compatible-services/)                                                                                                      |
| Alibaba Cloud OSS    | `https://s3.oss-<region>.aliyuncs.com` (internal: `-internal`)          | `virtual` (only)                                      | [OSS and S3 differences](https://help.aliyun.com/zh/oss/developer-reference/compatibility-with-amazon-s3), [AWS SDKs on OSS](https://help.aliyun.com/zh/oss/developer-reference/use-aws-sdks-to-access-oss)                                    |
| Tencent Cloud COS    | `https://cos.<region>.myqcloud.com`; buckets are named `<name>-<APPID>` | `virtual` (only for buckets created since 2024-01-01) | [COS with S3 tools](https://cloud.tencent.com/document/product/436/41284)                                                                                                                                                                      |
| Volcengine TOS       | `https://tos-s3-<region>.volces.com` (internal: `.ivolces.com`)         | `virtual` (only; SigV4 only)                          | [TOS S3 compatibility](https://docs.volcengine.com/docs/torch-object-storage/compatibility-with-the-amazon-s-3-protocol?lang=zh), [regions and endpoints](https://docs.volcengine.com/docs/torch-object-storage/regions-and-endpoints?lang=zh) |
| RustFS (self-hosted) | `http://<host>:9000`                                                    | `path` (virtual needs `RUSTFS_SERVER_DOMAINS`)        | [RustFS S3 protocol](https://github.com/rustfs/docs.rustfs.com/blob/main/content/en/administration/protocols/s3.md)                                                                                                                            |

### Local volume (the default)

Nothing to set. The image runs from `/var/lib/cognia-collab` as uid 65532, and
objects go to `data/collab-attachments` on the `collab_objects` volume.

### A private bucket on the same host (RustFS)

`compose.collab-rustfs.yaml` adds RustFS (Apache-2.0) next to collab-server and
points `COLLAB_S3_*` at it. Use it for a single-host pilot, or to exercise the
S3 path before switching to a managed bucket. Set `COLLAB_S3_ACCESS_KEY` and
`COLLAB_S3_SECRET_KEY` in `.env` first (`openssl rand -hex 20` each). They are
also RustFS's root credentials, and Compose refuses to start without them.

```bash
docker compose -f docker-compose.yml -f compose.collab-rustfs.yaml --profile collab up -d --wait
```

The S3 port is not published. A one-shot job creates the bucket, and
collab-server starts only after it succeeds. The suite no longer ships MinIO:
its community edition is archived, its images were withdrawn, and its last
release has unfixed security advisories.

### Cleanup

collab-server never overwrites an object: every upload gets a new key, and
deleted bytes go through a queue in PostgreSQL. A collection job inside the
server drains that queue every minute. It also expires uploads abandoned for
24 hours, deletes uploaded objects that nothing claimed within 24 hours, and
deletes Host file-request bytes once their request expires. When the bucket
refuses a deletion, the job retries with backoff.

Also give an S3 bucket a lifecycle rule that aborts incomplete multipart
uploads after a few days. The job aborts the uploads it knows about, and the
rule catches any the server lost track of, for example after a database
restore.

### Backups

Back up PostgreSQL first, then the objects, so that every row in the dump has
its object. Use `pg_dump` (or the managed database's snapshots) for the
database. For the objects, copy the `collab_objects` volume, or sync the bucket
with the provider's tools or rclone. Restore both. An object without a row is
an orphan: the collection job only knows objects through their rows, so it
never removes one, and it only costs storage. A row whose object is missing
shows as an unavailable attachment.

### Acceptance check

From each side's real network, for example a desktop Host and a cloud Runner,
upload one 50 MiB file through collab-server and download it on the other side.
Compare the SHA-256 on both ends. Then stop the uploading Host and read the
file again from the other side. Until team files ship, a shared-chat attachment
is the path that exercises this; attachments are capped by
`COLLAB_ATTACHMENT_MAX_BYTES` (50 MiB by default). To check only the bucket
settings, run the ignored storage test with the same values. It streams an
object, uploads one in parts out of order, aborts an upload and reads byte
ranges:

```bash
COLLAB_TEST_S3_ENDPOINT=https://… COLLAB_TEST_S3_BUCKET=… COLLAB_TEST_S3_REGION=… \
COLLAB_TEST_S3_ACCESS_KEY=… COLLAB_TEST_S3_SECRET_KEY=… COLLAB_TEST_S3_ADDRESSING=virtual \
  cargo test -p cognia-collab-server --lib s3_parts_and_streams -- --ignored
```

## Upgrading an existing collaboration database

Set `COLLAB_APP_DB_PASSWORD` to a dedicated password in the operator environment
and restart/recreate the collaboration service with the updated image and Compose
file: `docker compose --profile collab up -d --wait collab-server`. Keep the
existing `COLLAB_DB_PASSWORD` and database volume. On the next boot, the migrator
uses the admin `COLLAB_MIGRATION_DATABASE_URL` to run migrations, create
`cognia_collab_app` if absent, and grant its query privileges under the migration
lock. The query pool uses this ordinary `NOSUPERUSER NOBYPASSRLS` login. This also
works for existing volumes that contain only the Postgres admin role. Passwords
are set only when creating the role; rotating an existing role's password requires
an operator `ALTER ROLE` and updating `COLLAB_APP_DB_PASSWORD` together. The
Compose password defaults are for local use only; URL-encode reserved characters
in connection URLs (a long hexadecimal password avoids this issue).

`GET /health` includes `"rls": "enforced"` when the app connection is neither
SUPERUSER nor BYPASSRLS. A privileged app role refuses to start unless
`COLLAB_ALLOW_PRIVILEGED_DB_ROLE=true`; that override logs a warning on every
boot and health reports `"rls": "bypassed"`. Use the split migration/query URLs
to fix a refusal. This field reports database-role enforcement, not a full
authorization audit. The standalone bootstrap keeps using its admin
`COLLAB_BOOTSTRAP_DATABASE_URL` because it must bypass RLS.

For cross-tenant standing audits, run `cognia-collab-server audit-standing`
with `COLLAB_OPERATOR_DATABASE_URL` set to a role with BYPASSRLS (a superuser also
works) and the required table privileges. It falls back to `--database-url`
(or `COLLAB_DATABASE_URL`) when the operator URL is unset. Audits do not run DDL;
use `--apply` only to repair the reported standing in batches.

## Multiple instances on one host

Keep a separate `.env` per instance. `COGNIA_INSTANCE` sets the default
Compose project. The **effective project name**, including a `-p` override,
scopes volumes, networks, container names, the Docker proxy and the runner
ownership label (`COGNIA_DEPLOYMENT_ID`). Remap published ports per instance.

```bash
# second instance, published beside the first
mkdir -p ~/cognia-beta && cp deploy/compose/.env.example ~/cognia-beta/.env
# edit ~/cognia-beta/.env:
#   COGNIA_INSTANCE=beta
#   COGNIA_SERVER_PORT=27891  SIGNALING_PORT=7893  SHARE_PORT=8788
#   COGNIA_HTTP_PORT=8080     COGNIA_HTTPS_PORT=8443
#   COGNIA_PUBLIC_URL=https://beta.example        # what paired devices follow
#   COGNIA_DOMAIN=beta.example                    # tls profile
cd deploy/compose
docker compose --env-file ~/cognia-beta/.env --profile server up -d --wait
```

Rules that follow from how the pieces are scoped:

- The organization overlay requires `COGNIA_INSTANCE` to match the effective
  project. Use `--env-file` for a separate instance and a unique project on
  each daemon. Never reuse one project for a second Host.
- **`COGNIA_BIND_ADDRESS=127.0.0.1`** keeps a secondary instance off the
  public interface when your own proxy fronts it.
- **`COGNIA_TRUSTED_PROXIES`** (default `caddy`) names the reverse proxies
  whose `X-Forwarded-For` the server believes: comma-separated addresses,
  CIDRs or hostnames (re-resolved every 30 s). From those peers only, the
  right-most entry is the client, so each browser gets its own pre-auth
  rate-limit bucket instead of all sharing Caddy's. Behind your own proxy,
  set it to that proxy's address. Name the proxy itself, never the whole
  Docker network: direct clients of the published port reach the server from
  that network too.
- **Shared Docker daemon (T2).** Every runner container carries
  `cognia.deployment=<effective-project>`. The boot-time orphan sweep removes
  only containers with the same value, so instance A restarting never
  touches instance B's live agents. Containers created by a build that
  predates the label are left alone and logged at debug level; remove them by
  hand once (`docker ps -a --filter label=cognia.owner=cognia-external-agent`).
- **One live server per data volume.** `cognia-server serve` takes an
  exclusive advisory lock on `<data>/.cognia/headless-active.lock` and refuses
  to start while another process holds it. `docker compose up --scale
cognia-server=2` therefore fails the second replica on purpose: the brain
  owns the data (ADR-0059 D3), and two brains on one volume would diverge.
  Scale by adding instances (each with its own volume and `COGNIA_INSTANCE`),
  not replicas. The same rule holds on Kubernetes, see `deploy/k8s/README.md`.
- **Signaling and share are per instance** in this suite. To share one
  signaling service between instances, point the secondary instance's
  `COGNIA_SIGNALING_URL` / `COGNIA_PUBLIC_SIGNALING_URL` at the primary's and
  leave its own `signaling` service unpublished (`SIGNALING_PORT` on a
  loopback bind address).

## Smoke test

`scripts/smoke/compose-smoke.mjs` drives the running stack (Node 22, no extra
deps). `--tier services` (default) covers signaling + share; `--tier server`
and `--tier tls` cover the later profiles. The compose file path is resolved
against the repo root, so the script runs from any cwd.

```bash
SHARE_UPLOAD_SECRET=... node scripts/smoke/compose-smoke.mjs --tier services
```

Tiers `server`/`tls` shell into the container for the loopback-only steps
(pair, service token). The default transport is `docker compose exec`; set
`COGNIA_SMOKE_EXEC` to swap it (e.g. `kubectl exec` — see
`deploy/k8s/README.md`).

`--tier persons` pairs two people of one org into the multi-tenant
`cognia-server-cloud` (web-headless-e2e overlay). It checks the following:

- each person gets their own person-brain partition;
- HostState sessions are accepted without a Host admin lease;
- neither person sees the other's rows;
- runtime intents and model calls keep their dormancy codes, except tool-less member chat on a Host that advertises it (`claude.tool-less-chat`), where the pet answers `headless-host`;
- an org owner writes model keys, the agent allowlist and usage caps directly, sees metadata only, and a member is refused;
- member chat: without an org key a turn fails `model_access_unavailable`; with one, the member gets the fixture's reply through the org key and their usage grows; capped at 1 token, the turn ends `fatal-error` and spends nothing;
- `cognia-server persons list` shows both partitions, and `persons purge` empties one.

It needs the org and both people seeded first with `collab-bootstrap`, and the fixture provider profile (`tests/real-e2e/persons-provider-profiles.json`, mounted at `/fixture/`) imported with `cognia-server profiles import`. A running Host projects it within a few seconds. The Logto organization id must be included, because device registration matches the token's `organization_id` against it. The seed values the tier assumes are `COGNIA_SMOKE_PERSONS_ORG_ID`, `COGNIA_SMOKE_PERSONS_LOGTO_ORG` and `COGNIA_SMOKE_PERSONS`; `Compose E2E` tier 2 runs the seed step. Set `COGNIA_PERSONS_SERVER_URL` and `COGNIA_SMOKE_PERSONS_EXEC` to run the tier against a Host outside compose.

The nightly `Compose E2E` workflow also builds the Web image with its dedicated
test bridge and runs `pnpm test:e2e:web-headless`. That lane creates a real
Browser Vault, consumes a fresh cgnp3 Owner invitation through the `/pair` UI,
checks the SecurityStore grant snapshot, proves single-use-ticket WS delivery
and reconnect, observes a real WebRTC upgrade, forces HTTPS/WS fallback, reloads
and unlocks the Vault, completes a streamed chat turn through the real Headless
sidecar and a network-private deterministic Anthropic fixture, grants and
revokes a second real browser device, switches between two independent Headless
hosts and their isolated target databases, and exercises the exact-origin
CORS/PNA matrix. It also runs the actual popup PKCE callback against a local
OIDC discovery/JWKS/token fixture and verifies both the default multi-tenant
member grants and a `brain:admin` Owner registration. The fixtures and extra
hosts are defined only in `docker-compose.web-headless-e2e.yml`; the provider
fixture has no host port, while the OIDC fixture's loopback port exists only for
the browser test. None are part of the production topology. The test
configuration is isolated in `playwright.web-headless.config.ts`; it is not
part of the mock-backed default Playwright suite.

## Load runs (`compose.load.yaml`)

The `load` profile is the local rig of the Host capacity runner
(`scripts/load/host-capacity/run.ts`, ADR-0259 §11). Its services are not part
of the production topology and publish only on loopback:

| Service              | Host port                 | What it is                                                                                      |
| -------------------- | ------------------------- | ----------------------------------------------------------------------------------------------- |
| `toxiproxy`          | 8474 (API), 27990 (proxy) | the weak network between the runner's devices and the Host                                      |
| `cadvisor`           | 8088                      | each container's CPU and memory, scraped by Prometheus                                          |
| `load-provider-stub` | none                      | the Host's model provider: the fixture model at the scenario's latency profile, faults and seed |

The stub runs `scripts/load/provider-stub.ts` in the cognia-server image, which
already carries Node, with this checkout mounted read-only at `/repo`; it has no
image of its own. `LOAD_SCENARIO` names the scenario it serves and must be the
runner's `--scenario`: restart `load-provider-stub` after changing it. The
owner Host's built-in chat reaches the stub through `ANTHROPIC_BASE_URL`, and
the overlay replaces any `ANTHROPIC_API_KEY` from `.env` with a dummy, so a load
run never spends a real key.

Prometheus loads every `prometheus/scrape.d/*.yml`. The overlay mounts
`load.yml` there, which adds the `toxiproxy` and `cadvisor` jobs; without the
overlay the glob matches nothing and Prometheus scrapes only the Host.

An owner run (a single-user Host):

```bash
./metrics-operator-token.sh
LOAD_SCENARIO=host-weak-network docker compose -f docker-compose.yml -f compose.load.yaml \
  --profile server --profile observability --profile load up -d --wait
cd ../..
node scripts/load/host-capacity/run.ts --scenario host-weak-network --build-profile release \
  --insecure --provider-stub scenario \
  --exec "docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/compose.load.yaml --profile server exec -T cognia-server" \
  --metrics-token-file deploy/compose/secrets/metrics-operator-token \
  --toxiproxy http://127.0.0.1:8474 \
  --prometheus-url http://127.0.0.1:9090 --container '.*cognia-server-1'
```

A scenario with a `network` block, such as `host-weak-network`, needs
`--toxiproxy`. The runner creates the proxy (`--proxy-name`, `--proxy-listen`,
`--proxy-upstream`) and sends pairing, device RPC and event streams through
`--proxy-url`, while it reads `/healthz` and `/metrics` directly. Each stage's
toxics go on when the stage starts (the first stage's before the baseline
reading). They all come off when the stages end, so the drain measures
recovery, and again when the run stops early. Toxiproxy refusing a toxic makes
the run invalid and is recorded under `host.network.problems`. A toxic acting on
a share of connections picks them from `LOAD_TOXIPROXY_SEED`. Only the HTTPS RPC
and WebSocket paths are shaped; the WebRTC path is the residual risk ADR-0259
§11 records.

A persons run (the multi-tenant Host of the web-headless e2e overlay) layers
`compose.load.persons.yaml` last. It mounts the stub's provider profile at
`/fixture/load-provider-profiles.json`. Import it with
`cognia-server profiles import`; the running Host projects it within a few
seconds. The import replaces the Host's provider profiles, so import
`/fixture/persons-provider-profiles.json` again before the compose smoke's
persons tier. Seed the org and its people as for that tier, then run with
`--persons`, `--org-owner` and any `$COGNIA_LOAD_ORG_KEY` (the stub takes every
key), and with `--proxy-upstream cognia-server-cloud:27890`.

`TOXIPROXY_API_PORT`, `LOAD_PROXY_PORT` and `CADVISOR_PORT` move the host
ports. `TOXIPROXY_IMAGE` and `CADVISOR_IMAGE` are pinned by digest, because a
load run is compared with earlier runs and what proxies and measures it must
not move under it. cAdvisor runs privileged and reads the Docker daemon's
state, so keep it on a load rig. `pnpm scripts:test:load` checks what
`docker compose config` resolves the overlays to, when the Docker CLI is
installed.

## T2 — split execution plane (`docker-compose.t2.yml`)

The T2 override moves external agents out of the main container into
per-agent `cognia-runner` containers (ADR-0059 D5, `ExecBackend::Container`):

```bash
docker compose -f docker-compose.yml -f docker-compose.t2.yml \
  --profile server up -d --wait
```

What it adds:

- **`docker-proxy`** (`cognia-docker-proxy`, ADR-0224 A8). Compose pulls its
  image and builds it from this checkout when the registry has none. The
  server never
  touches the raw Docker socket. Unlike a URL-prefix filter, the proxy reads
  request bodies: a container is created only with this deployment's labels
  (`cognia.owner`, `cognia.deployment=${COGNIA_INSTANCE}`), mounts only the
  workspaces volume and this deployment's agent bundle volumes, and never
  asks for privileged mode, host network / PID / IPC / UTS / user / cgroup
  namespaces, devices, extra capabilities beyond the five the agent
  supervisor adds back, or an unconfined security profile. Start, stop,
  exec and remove reach only containers carrying those labels; lists only
  show them. Exec is allowed into those containers (the sandbox pool's
  workspace runtime, port relay and service bridge need it). Image builds,
  networks, swarm, secrets and archive uploads are refused, so devcontainer
  builds (ADR-0186) do not run through it. Rootless Docker is recommended.
- **Sandbox pool on by default** — `COGNIA_SANDBOX_POOL_ENABLED` defaults to
  `true` here: dispatched work (Bots, scheduled tasks, phone turns, agent
  teams, plugin agents) runs in a container per task. Containers start only
  once `COGNIA_AGENT_BUNDLE_IMAGE` names a digest-pinned bundle (see
  [Runtime environments](#runtime-environments-docker-compose-runtime-environmentyml)).
  Until then, and with the variable set to `false`, an external agent whose
  project does not require isolation runs in a `cognia-runner` container
  (`COGNIA_EXEC_BACKEND=container`, see **Runner image** below), never in the
  server process, while a built-in turn's Bash, Edit and Write are refused (a
  headless host never runs them in its own process unless the project opts
  out with **Run as host processes on an always-on host**). The server's
  `/readyz` reports the control plane only: it does not prove the runner
  image can be pulled or started, so the first spawn is where a missing image
  or registry credential shows up.
- **Task workspace root** — `COGNIA_TASK_WORKSPACE_EXECUTION_ROOT` moves task
  working copies (`executions/`, `scratch/`) to
  `/workspaces/.cognia-task-workspaces`, inside the workspaces volume, so a
  scheduled task's lease can be mounted into its container. The agent
  launcher follows the same variable.
- **`cognia_workspaces` volume** — shared between cognia-server (mounted at
  `/workspaces`) and the runners (each gets a volume-subpath mount of ONLY
  its own workspace). `COGNIA_WORKSPACES_VOLUME` must name the volume
  (fixed via `name:` in the override); without it the backend falls back to
  host-path binds, which cannot work from inside a container.
- **Runner image** — `COGNIA_RUNNER_IMAGE` (default
  `ghcr.io/cognia-labs/cognia-runner:latest`). Pulled on the first spawn that
  finds it missing, with credentials from `COGNIA_REGISTRY_AUTH_FILE` when it
  is set (a Docker `config.json`, the same file the sandbox pool reads);
  pre-pull to avoid first-spawn latency. A tag is never pulled again while the
  daemon has an image for it, so a host keeps whatever `latest` it first saw:
  pin `cognia-runner:vX.Y.Z@sha256:<digest>` to choose the build, or
  `docker pull` the tag to move on. The runner runs as uid 10001, the uid the
  server writes workspaces as.
- **Ownership label** — every runner carries
  `cognia.deployment=${COGNIA_INSTANCE}` (`COGNIA_DEPLOYMENT_ID` on the
  server). The orphan sweep at boot only removes runners with the same
  value, which is what lets two instances share one daemon.

Optional per-runner knobs (read by `container_backend.rs`, all env on the
`cognia-server` service): `COGNIA_RUNNER_SECCOMP` (profile JSON path),
`COGNIA_RUNNER_MEMORY_MB` (default 2048), `COGNIA_RUNNER_CPUS` (default 2),
`COGNIA_RUNNER_PIDS` (default 512), `COGNIA_RUNNER_NETWORK` (default
`bridge`; `host` and `container:<id>` are refused).

Known limit: the fleet agent-monitor hook ingress is loopback-gated, so T2
runner agents (separate containers, separate loopback) are not visible to
fleet monitoring.

### Runtime environments (`docker-compose.runtime-environment.yml`)

Projects can run their agents in an approved, digest-pinned image of their own
(ADR-0182), with the agent CLIs injected from the release's agent bundle
(ADR-0183). It is off unless the operator turns it on; with it off, T2 runs
exactly as described above.

Two ways to turn it on:

- **Baseline file (recommended).** The overlay mounts
  `COGNIA_ENVIRONMENT_BASELINE_HOST_FILE` read-only and points
  `COGNIA_ENVIRONMENT_BASELINE_FILE` at it. The file is the whole deployment
  policy: the switch, the registry allowlist, the isolation floor, the size
  classes, the catalog entries and the agent bundle. A file that does not
  validate stops the server at boot rather than running without the isolation
  it asks for.
- **Legacy mapping.** Without a file, `COGNIA_SANDBOX_POOL_ENABLED=true`
  derives a single `legacy-env` entry from `COGNIA_RUNNER_IMAGE`, with the
  bundle from `COGNIA_AGENT_BUNDLE_IMAGE`. Only a digest-pinned bundle admits
  sandboxes, and a tag-only runner image (the default `:latest`) is refused
  with `image_digest_not_pinned` until it is pinned.

```bash
node scripts/smoke/compose-runtime-environment.mjs baseline \
  --bundle-image ghcr.io/<owner>/cognia-agent-bundle@sha256:<digest> \
  --out /tmp/environment-baseline.json
COGNIA_ENVIRONMENT_BASELINE_HOST_FILE=/tmp/environment-baseline.json \
  docker compose -f docker-compose.yml -f docker-compose.t2.yml \
  -f docker-compose.runtime-environment.yml --profile server up -d --wait
SHARE_UPLOAD_SECRET=... pnpm compose:smoke:runtime-environment --expect pool-on
```

The smoke pairs a device, checks the catalog and driver status, approves or
catalogs a musl image (`node:22-alpine`) and a glibc image without git
(`python:3.12-slim`), spawns `codex-acp` in each with a mandatory placement,
and checks the ACP round trip, the probe cache and the user the sandbox
actually ran as. `--expect pool-off` against a stack without the overlay
checks the off path: the environment commands answer `sandbox_pool_disabled`,
a spawn that requires isolation is refused, and one that does not runs on the
runner path with a `sandbox_fallback_pool_disabled` placement (that last check
needs `COGNIA_SMOKE_AGENT=1` on the server).

The plain-container tier is single-tenant: a baseline that declares
`multiTenant` needs the gVisor tier, which the server offers only when the
daemon has `runsc` registered (read from `/info`). Desktop local containers
stay dormant in this release.

Capacity (ADR-0269): every sandbox start takes a lease for its size class
before anything is staged or created, and waits in a visible queue when the
daemon's machine is full instead of overcommitting it. The budget is the
machine's `NCPU` and `MemTotal` from `/info`, less what the server keeps for
itself: one core or a tenth of the CPUs, and 2 GiB or a tenth of the memory,
whichever is more (never more than half). Set these on the `cognia-server`
service to state it instead, each a positive integer:
`COGNIA_SANDBOX_CPU_MILLIS` and `COGNIA_SANDBOX_MEMORY_MIB` (the budget
itself), `COGNIA_SANDBOX_RESERVE_CPU_MILLIS` and
`COGNIA_SANDBOX_RESERVE_MEMORY_MIB` (the server's share, when the budget is
derived), `COGNIA_SANDBOX_STORAGE_MIB` (root disk, charged only where the
storage driver enforces a cap) and `COGNIA_SANDBOX_MAX_SESSIONS` (sessions one
persistent runtime serves, default 4). A start still waiting after 60 minutes
is refused with `sandbox_capacity_timeout`; it never falls back to the runner
path.

A person's own start (a chat send, a member's message on a multi-user server)
goes ahead of automated work and may use a share the server keeps for it:
enough for one start of the largest size class it admits. Name a smaller class
with `COGNIA_SANDBOX_RESERVED_SIZE_CLASS`, or `none` to keep no share; a
remote provider takes the same setting as `limits.reservedSizeClass` in the
providers file. A person's start waits at most 10 minutes.

### Experimental shared browser

For single-user T2, the `remote-browser` profile adds a persistent `workspace-runtime-default`
container for the `default` workspace. It runs both external-agent children
and Playwright Chromium behind a private, secret-authenticated protocol; no
runtime, Playwright, or CDP port is published to the host. The runtime mounts
only the `default` subdirectory of `cognia_workspaces` (a volume `subpath`),
never the whole volume, the host filesystem or the Docker socket, so it,
cognia-server's `/workspaces/default` and any runner given that workspace see
the same files.

Set `COGNIA_WORKSPACE_RUNTIME_SECRET` to at least 32 random characters, set
`COGNIA_REMOTE_BROWSER_ENABLED=true` and `COGNIA_WORKSPACE_RUNTIME_WORKSPACES=default`,
then start both `server` and `remote-browser` profiles. Without that last
variable the `default` workspace stays on the runner path; with it but without
the profile, every run in `default` fails, which is why it is empty by default.

The runtime image carries no agent CLI. A workspace routed to it also needs
`docker-compose.workspace-runtime-agents.yml`, which stages the deployment's
agent bundle (`COGNIA_AGENT_BUNDLE_IMAGE`, digest-pinned) into `/cognia` with
the bundle's own `cognia-sandboxd install`, as a sandbox driver does, and
mounts it read-only in the runtime; its commands then come first on the
agents' PATH:

```bash
docker compose -f docker-compose.yml -f docker-compose.t2.yml \
  -f docker-compose.workspace-runtime-agents.yml \
  --profile server --profile remote-browser up -d --wait
```

The runtime's `/v1/health` names the bundle it found (`agentBundle`: release,
libc tree, commands), `null` without one. cognia-server asks the runtime to
resolve each agent's command before starting it and refuses one it cannot
find (`workspace_runtime_command_missing`) instead of failing on `ENOENT`.
The runtime writes its per-workspace secret into a private named volume
mounted read-only by `cognia-server`. Users must still enable the experiment
in Cognia settings. Add one identically isolated service/secret per additional
workspace, each mounting its own `subpath`; never mount the whole
`cognia_workspaces` volume into a runtime.

The runtime runs as uid 10001, like cognia-server and the runners, and at
start hands only the workspace directory itself to that uid, never the files
in it.

A deployment that ran the profile before this layout kept the `default`
workspace in its own `<project>_cognia_workspace_default` volume, written by
the runtime's former `pwuser`. Copy it into the shared volume once, with the
stack stopped, and hand the copy to uid 10001:

```bash
docker run --rm -v <project>_cognia_workspace_default:/from \
  -v ${COGNIA_INSTANCE:-cognia}_workspaces:/to alpine \
  sh -c 'cp -a /from/. /to/default/ && chown -R 10001:10001 /to/default'
```

### Network drives through SFTPGo (`compose.sftpgo.yaml`)

A live file share (ADR-0222) gives a person a WebDAV/SFTP sign-in for some
folders of one conversation. cognia-server can serve those itself (Settings →
Connectivity → Network drive), or hand them to a separately deployed
[SFTPGo](https://github.com/drakkan/sftpgo), which is the better fit on a
server that already fronts file transfer. The overlay adds SFTPGo next to the
T2 stack, with the shared `cognia_workspaces` volume mounted at
`/srv/sftpgo/workspaces`:

```bash
# .env: SFTPGO_ADMIN_PASSWORD=$(openssl rand -hex 16)
docker compose -f docker-compose.yml -f docker-compose.t2.yml \
  -f compose.sftpgo.yaml --profile server --profile sftpgo up -d --wait
```

Then, once:

1. Open the admin UI on `127.0.0.1:${SFTPGO_ADMIN_PORT:-8090}` (an SSH
   tunnel from elsewhere; it is never published wide), sign in as
   `SFTPGO_ADMIN_USERNAME`, turn on **Allow API key authentication** in your
   profile, and create an admin-scope API key.
2. In Cognia, Settings → Connectivity → Network drive → SFTPGo: admin API URL
   `http://sftpgo:8080`, the key, home directory base `/srv/sftpgo/homes`,
   path mapping `/workspaces` → `/srv/sftpgo/workspaces`, and the public SFTP
   host / WebDAV URL people should dial.

Cognia then creates one SFTPGo user per share credential, with a virtual
folder for each granted path only, the sensitive-file floor as denied
patterns, and the grant's expiry; revoking deletes it. A folder with no
mapping refuses the grant (`sftpgo_path_unmapped`) rather than exposing a
wider tree. SFTPGo runs as cognia-server's uid (10001) so a write grant can
change what agents created; `sftpgo-init` hands the state volumes over once.
Put the WebDAV port behind TLS (Caddy or your own proxy) before publishing
it: Windows will not send a password to a plain-HTTP WebDAV address.

SFTPGo is AGPL-3.0. It runs here as the unmodified upstream image, as its own
service, and is never bundled into the desktop app.

## Self-updates (`compose.host-updates.yaml`)

An always-on host updates itself (ADR-0224 A10), but a container cannot
replace its own image. This overlay runs `cognia-deploy-agent host-updates`
beside the server. It is the deploy agent's standalone host mode: no Ops
Controller and no enrollment, just this one stack.

```bash
# .env: COGNIA_COMPOSE_DIR=/absolute/path/to/deploy/compose
docker compose -f docker-compose.yml -f docker-compose.t2.yml \
  -f compose.host-updates.yaml --profile server up -d --wait
docker compose -f docker-compose.yml -f docker-compose.t2.yml \
  -f compose.host-updates.yaml --profile server run --rm host-updates host-updates adopt
```

`adopt` pins the image the server runs now, by its registry digest, as
`COGNIA_SERVER_IMAGE` in `.env`. Keep the overlay in every later command (set
`COMPOSE_FILE` in `.env`), or a plain `up` recreates the server without its
socket.

How an update runs:

1. The server finds a release for its channel and platform
   (`COGNIA_HOST_TARGET`, set by the image), waits until nothing is running,
   and asks the agent over `/run/cognia-host-updates/agent.sock` (protocol 2)
   to **prepare** it. It sends its channel, rollout bucket and the version it
   expects, never an image, and keeps taking writes meanwhile.
2. The agent checks the signed catalog and the update Worker's rollout gate
   itself, refuses if it finds another version, and confirms that the Compose
   files take the server image from `COGNIA_SERVER_IMAGE`. It renders the
   service as it would recreate it and refuses if its ports, mounts or
   environment keys differ from the running container's (values are never
   shown), so a recreate cannot quietly move the listener. Before it pulls
   anything it reads the build provenance attached to the image index the
   catalog pins (ADR-0265 §2) and refuses an image that release workflow did
   not build from the release's commit. It records the old version's failed
   required runtimes and pulls `repository@digest`, then answers with an
   attempt id.
3. The server stops taking writes, checks it is still idle and still wants the
   update, and asks the agent to **activate** that attempt. The agent switches
   only after its answer reached the server; a server that lost the answer
   reads the attempt back from `status`, and one that cancels releases it.
4. The agent records the swap as started before touching anything, pins the
   digest in `.env`, and runs `docker compose up -d --no-deps cognia-server`.
   It uses the files, working directory and env files Compose recorded on the
   server container, with a cleared environment, so nothing but your own files
   decides the result. An agent restarted mid-swap finishes it.
5. It probes `/readyz` from inside the new container, counting only a
   container that runs the new digest. Bootstrap completion, a healthy bridge,
   and no new required-runtime failures for 30 seconds commit the update.
   Required failures already present in the old version still make public
   readiness return 503, but do not block this trial. A refused brain (a server
   and brain from different builds), or a trial not settled by its ten-minute
   deadline, rolls back: the old digest is pinned again and the server
   recreated. A rollback counts only once the old digest runs ready again;
   until then the agent keeps the swap, retries every five minutes and on
   restart, and **Host updates** on the owner's device shows it as not rolled
   back.

Compose healthchecks use `/readyz` to gate `docker compose up --wait`. A failed
healthcheck does not restart the container: `restart: unless-stopped` reacts to
process exits, and no autoheal watcher is configured. The update agent deliberately
omits `--wait` so its trial can account for the pre-update failure baseline.
Use `/livez` for any external probe that restarts containers; a required-runtime
restart temporarily makes readiness fail without making the process dead.

What the agent may touch, and why it is safe to leave running:

- **Docker, through its own proxy only.** The agent never mounts the Docker
  socket. `host-updates-docker` runs `cognia-docker-proxy` in the
  `compose-service` role (ADR-0265) for project `COGNIA_INSTANCE` and service
  `cognia-server`, on a socket only the agent mounts. It lets through:
  - lists of containers, networks and volumes, always filtered to the project;
  - reads of networks, volumes and images;
  - inspect, start, stop, wait, rename, remove and exec on the server's own
    containers (not one-off `run` containers, not other services);
  - `POST /images/create` by digest only, never a tag or an import;
  - a new server container whose image is `repository@sha256:…` and which has
    nothing the container it replaces did not: privilege, capabilities,
    namespaces, runtime, devices, security options, mounts (and whether they
    are writable), published ports, sysctls and memory, CPU and PID limits are
    compared field by field;
  - connecting the server's containers to the project's own networks.
    Everything else (builds, archives, other services, volume and network
    creation, swarm) is refused with a 403. The agent itself runs as root, with
    every capability dropped except `CHOWN` and `DAC_OVERRIDE`, which rewrite
    the `.env` line and hand the file back to its owner.
- **One line of `.env`**: `COGNIA_SERVER_IMAGE`. Every other byte is kept, as
  are the file's owner and mode. The env file must live in this directory.
- **Its socket** is on a volume only it and the server mount. The agent checks
  each caller's uid (`COGNIA_HOST_UPDATES_ALLOWED_UIDS`, default the server
  image's 10001). A caller can at most ask for a release the catalog signs and
  the Worker is rolling for this host.
- **Its state** (`host_updates_state`): the swap in progress, so an agent
  restarted mid-update finishes or rolls back, and the catalog's trust state.
- **Only images the release workflow built.** The catalog pins the digest of
  the multi-platform image index, and BuildKit keeps each platform's SLSA
  provenance inside that index, so the signed digest covers it. The agent
  fetches the index, the host platform's manifest and its provenance by
  digest and admits the image only when the builder is a GitHub Actions run
  of `.github/workflows/images.yml` in `COGNIA_HOST_UPDATES_RELEASE_REPOSITORY`
  (default `cognia-labs/cognia-next`), the build was not for a pull request,
  and it was built from the commit the catalog entry names (`sourceRevision`).
  Otherwise the update is refused as `provenance_missing` or
  `provenance_mismatch`, and **Host updates** shows why. A registry mirror must
  keep the index and its attestation manifests; one that flattens them to a
  single image is refused as `provenance_missing`. A private registry reads the
  credentials `docker login` leaves in the agent's state volume.
- **What the release's vulnerability scan found.** The host never scans. The
  release signer scanned the image's SBOM, refused it above a severity
  threshold unless each finding was waived, and signed the counts, the
  threshold and the waivers into the entry. **Host updates** shows them with
  the offered release.

It trusts the root compiled into its build (`COGNIA_UPDATE_TRUST_ROOT` pins
another) and asks `COGNIA_UPDATE_URL` (default `https://update.cognia.cn`).
The overlay passes both to the server as well, which finds updates with them,
so a self-hosted update source in `.env` reaches both sides.
Watch it with `docker compose logs -f host-updates`. A Compose file that
hard-codes the server image cannot be updated this way, and the agent says so
instead of swapping anything.

Signing a release for these hosts (offline, with the catalog keys):

```bash
pnpm update:catalog host-entries --version 1.4.0 --channel stable \
  --target oci-full-amd64 --image ghcr.io/cognia-labs/cognia-server \
  --tag 1.4.0-full --source-revision <commit> --out entries.json
```

`--tag` (or `--digest`) must reach the multi-platform index, never a platform
manifest. The script reads the platform's provenance with the same rule the
agent applies, scans every SBOM attestation in the index with
[grype](https://github.com/anchore/grype) (on `PATH`, or `--grype <path>`), and
refuses to write the entry when a finding at or above `--fail-on` (default
`high`) is not waived in `--waivers <file.json>`
(`[{ "id": "CVE-…", "reason": "…", "expires": "2027-01-31" }]`, unexpired).
A private registry takes `REGISTRY_USERNAME` and `REGISTRY_PASSWORD`. The
images workflow adds the three `cognia.build.*` labels the provenance check
reads, so only images it pushed from a branch or tag can pass.

## Seccomp profile (`seccomp/cognia-userns.json`)

The `cognia-server` service runs under a tuned seccomp profile so the ADR-0028
sandbox (bubblewrap) can create user namespaces inside a **non-privileged**
container. It is `moby/moby` `v27.4.0`'s stock `default.json` with one scalpel
change: the namespace-creating syscalls (`clone`/`clone3`/`unshare`/`setns`/
`mount`/`umount2`/`pivot_root`/`sethostname`) are allowed unconditionally
instead of only under `CAP_SYS_ADMIN`. Everything else is stock. **Never**
combine with `--privileged`.

- **AppArmor hosts (Ubuntu):** also add `apparmor=unconfined` to the service's
  `security_opt` — bwrap's mount operations trip the default docker AppArmor
  profile. Docker Desktop / WSL2 has no AppArmor, so the dev machine needs
  nothing extra.
- **Omitting the profile:** the sandbox degrades honestly — tool execution
  routes through `UninstalledSandboxBackend` (a hard deny with a "setup
  required" surface), never a silent bypass.

Verify bwrap works under the profile:

```bash
docker run --rm --security-opt seccomp=deploy/compose/seccomp/cognia-userns.json \
  debian:bookworm-slim sh -c "apt-get update >/dev/null 2>&1 && apt-get install -y bubblewrap >/dev/null 2>&1 && bwrap --unshare-all --ro-bind / / true && echo bwrap-ok"
```

**Regenerating** the profile after a moby release: re-download
`profiles/seccomp/default.json` at the target tag, drop the standalone
`clone3` ERRNO entry, and append the unconditional namespace-syscall allow
block (see the `_comment` field and the git history of this file).

## Connector webhooks (server profile)

Cloud installs receive platform webhooks (Telegram / Slack / Discord / Lark /
WeChat OA) **directly on the front door** at
`/connectors/webhook/<adapter_type>/<adapter_id>` (ADR-0059 F4) — no
cloudflared tunnel required, unlike desktop installs. The routes sit outside
JWT auth (each platform's HMAC/signature + replay guard is the auth), inside
the per-source-IP rate limit and body cap. The brain registers adapters via
the service-scope `connectors_register` RPC; unregistered adapter ids answer
a deterministic `404 {"error":"adapter not registered"}` (what the tier-2
smoke asserts). Point the platform's webhook URL at your public
`https://<domain>/connectors/webhook/...` (through Caddy when the `tls`
profile is up).

## Lark / Feishu entry surfaces (server profile)

Web SSO, entry-link resolve, message-shortcut import and JSSDK signing live at
`/integrations/lark/*` on `cognia-server` (ADR-0091). Caddy already proxies
that prefix, but the server needs to know its own public origin to build the
OAuth `redirect_uri` — it cannot infer it, because the value has to match what
is registered in the Feishu console byte for byte.

| Variable                           | When                          | Value                            |
| ---------------------------------- | ----------------------------- | -------------------------------- |
| `COGNIA_LARK_PUBLIC_BASE`          | any Lark deployment           | `https://${COGNIA_DOMAIN}`       |
| `COGNIA_LARK_WEB_BASE`             | web app on a different origin | `https://app.example`            |
| `NEXT_PUBLIC_COGNIA_LARK_API_BASE` | web app on a different origin | the companion origin, build-time |

The first two are runtime env on `cognia-server` and are validated at startup:
a value that cannot work (no scheme, plaintext `http://` on a public host, a
query string or fragment, embedded credentials) **aborts the boot** with the
variable named, instead of 503-ing later inside a Feishu client. Warnings —
loopback origins, a `WEB_BASE` with no `PUBLIC_BASE` behind it — print and
start anyway.

The third is baked into the static export at image-build time, so a
split-origin deployment must rebuild the `caddy` image (add it as a build
`ARG`/`ENV` in `Dockerfile.web`) rather than setting it in `.env`.
Same-origin installs — the reference stack, where Caddy serves both — need
none of that: leave `COGNIA_LARK_WEB_BASE` empty and the browser uses relative
URLs.

Console configuration, verification matrix and rollback:
[`docs/runbooks/lark-entry-surfaces.md`](../../docs/runbooks/lark-entry-surfaces.md).

## Caddy (tls profile)

Terminates public ACME TLS and reverse-proxies to `cognia-server`'s
self-signed HTTPS on the internal network (browsers can't pin the self-signed
fingerprint; Capacitor still connects directly to `:27890`). We deliberately do
**not** add a plaintext mode to `cognia-server` — re-encrypting on the compose
network costs nothing and keeps the front door's TLS surface unchanged. Set
`COGNIA_DOMAIN` to a real hostname for Let's Encrypt, or leave it `localhost`
to use Caddy's internal CA for local testing.

### Feature rollout policy

Run the server once to migrate before using the operator CLI. Set
`COLLAB_OPERATOR_DATABASE_URL` to the operator role's URL (or pass
`--database-url`). Rollout commands never run migrations and do not require
SUPERUSER or BYPASSRLS:

```sh
cognia-collab-server rollout show
cognia-collab-server rollout show --feature shared-chat
cognia-collab-server rollout apply --file policy.json --base-revision 0 \
  --operation-id rollout-2026-10-20-01 --reason 'Start the canary'
```

The JSON file uses the snake_case fields in the policy model, including
`feature_key`, `schema_version: 1`, `revision`, `phase`, `kill`,
`allow_org_ids`, `deny_org_ids`, `deny_workspace_ids`,
`percentage_basis_points`, optional `cohort_key`, `cohort_salt`,
`hash_version: 1`, `minimum_contract_version` and `requires`. Canary policies
require a non-empty salt. The apply uses compare-and-swap on `--base-revision`
and assigns the next revision. Repeating the same operation id and request
returns the original result; changed content conflicts. The authenticated
PostgreSQL `current_user` is recorded as principal.

Minimal operator grants (replace `collab_rollout_operator` with your role):

```sql
GRANT USAGE ON SCHEMA public TO collab_rollout_operator;
GRANT SELECT, INSERT, UPDATE ON deployment_feature_policies TO collab_rollout_operator;
GRANT SELECT, INSERT ON deployment_feature_policy_audit TO collab_rollout_operator;
```

Both tables are deployment-level and have no RLS. The application's role is
SELECT-only; the migrator revokes its write privileges after blanket grants
on every boot. Audit rows are append-only, with bounded change summaries.

### Organization suspension

Only the deployment operator suspends or resumes an organization (ADR-0253 §4).
While suspended, every member request to the collaboration plane and to every
Host answers `403 org_suspended`; membership, partition data, credentials and
usage are kept. Use the same operator connection as rollout:

```sh
cognia-collab-server org status org_acme
cognia-collab-server org suspend org_acme --reason 'Unpaid invoice' \
  --operation-id suspend-2026-11-05-01
cognia-collab-server org resume org_acme --reason 'Invoice paid' \
  --operation-id resume-2026-11-06-01
```

A repeated operation id returns the original result and writes nothing; reusing
it for another change is refused. Resuming restarts nothing by itself.

Minimal operator grants:

```sql
GRANT SELECT, INSERT, DELETE ON org_suspensions TO collab_rollout_operator;
GRANT SELECT, INSERT ON org_suspension_audit TO collab_rollout_operator;
GRANT SELECT ON orgs TO collab_rollout_operator;
GRANT SELECT, INSERT ON standing_changes TO collab_rollout_operator;
```

The application's role can read `org_suspensions` but never write it, so an
organization owner cannot lift their own suspension.

### Standing changes for Hosts

Every change that reduces or changes a person's standing (offboarding, a role
change, a workspace removal or demotion, suspension, resumption) is written to
`standing_changes` in the same transaction. Hosts follow them on
`GET /internal/v1/standing-changes?after=<seq>` with their service credential,
which sees only the organizations its `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES`
entry names. That entry is mandatory: once
`COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256` lists a credential, collab-server
refuses to start unless `COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES` gives that
hash a non-empty list of org ids, or `["*"]` for deployment-wide authority. The
startup error names the first eight characters of the hash that lacks one. A
deployment that used to leave the scopes blank (every credential deployment-wide)
must now write `{"<hash>":["*"]}` for each such credential, or better, its
organizations. Rows are kept for seven days; a Host offline for longer receives a
`resync` and re-checks every person it serves.

A multi-tenant Host with `COGNIA_COLLAB_URL` and
`COGNIA_COLLAB_SERVICE_CREDENTIAL` set follows the stream from boot and keeps
its cursor in `<data>/companion/standing-cursor.json`. When a member leaves or
their organization is suspended, the Host revokes their model tickets, stops
their turns and sandboxed runs (each ends as `revoked_during_run` and is
audited), stops their brain and closes their devices' sockets; their partition
data is kept. Whether or not the stream is up, the Host re-checks everyone it
is running something for every 30 seconds.

### Shared-chat metrics

`GET /internal/shared-chat-metrics` is an operator endpoint. It returns six
counters, counted by this collaboration server process since it started:

| Field                 | Counts                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `authorizationDenied` | shared-chat requests the feature policy refused                                                         |
| `eventAppendFailed`   | transcript events that failed to append                                                                 |
| `streamConnections`   | event streams opened                                                                                    |
| `leaseConflicts`      | run lease claims that lost to another claimant                                                          |
| `approvalExpired`     | approval answers that arrived after the approval expired                                                |
| `attachmentFailed`    | uploads not matching their declared size or hash, and attachment bytes that could not be stored or read |

The counters name no organization, workspace, person or session. They reset
when the process restarts, and each replica counts only its own traffic.

The endpoint takes the internal service credential, the same bearer the Hosts
use:

```sh
curl -H "Authorization: Bearer $COLLAB_SERVICE_CREDENTIAL" \
  https://cognia.example/collab/internal/shared-chat-metrics
```

Caddy strips `/collab`, so inside the Compose network the path is
`http://collab-server:8080/internal/shared-chat-metrics`. A request without a
credential, or with one whose SHA-256 is not in
`COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256`, gets `401`. The counters cover the
whole deployment, so only a credential scoped to `["*"]` in
`COLLAB_INTERNAL_SERVICE_CREDENTIAL_SCOPES` may read them; a credential scoped
to named organizations gets `403 credential_scope`. Give a Host an organization-scoped
credential and keep a separate `"*"` credential for monitoring.

## Multi-tenant Host

Set `COGNIA_DEPLOYMENT_MODE=multi-tenant`. Before serving, the Host requires a
`COGNIA_ENVIRONMENT_BASELINE_FILE` visible inside the container with
`multiTenant: true`, `sandboxPool.enabled: true`, and `isolationFloor` of
`gvisor` or `vm`. The existing catalog validator checks the baseline. The
reachable providers' placement tiers must attest that floor (Docker checks
registered OCI runtimes, including `runsc`; remote drivers use their tier probe).
With a provider set, preflight probes the default remote provider used by auto
placement and the other explicitly selectable members. It unions only healthy
answers; a weak local primary cannot hide a healthy remote VM, and a failed VM
provider cannot borrow a VM tier from configuration.
Mount the baseline file and configure the sandbox runtime/provider separately.
Configure `COGNIA_COLLAB_URL` and `COGNIA_COLLAB_SERVICE_CREDENTIAL` for standing
lookups; no standing or an unreachable collaboration plane grants no Host access.

`COGNIA_EXECUTION=disabled` boots a control-plane-only Host without a sandbox
runtime. Execution surfaces return `503 execution_isolation_unavailable` and
`/api/auth/config` reports `execution: "unavailable"`. Only `enabled` and
`disabled` are accepted; the default is `enabled`. Missing or empty Compose mode
uses `single-user`, preserving existing behavior. A stricter `multiTenant`
baseline remains allowed in single-user mode.

The disabled backend owns no process manager: even callers outside RPC cannot
spawn or send work. Boot-time orphan reaping and empty status/list reads need
no runtime. Disabled execution is independent of standing and applies to both
deployment modes and to device, owner and service scopes.

The policy uses resolved descriptor **arms**, after command alias resolution:

- `executionCapabilities` contains only `agent.worker`, the worker-only stream
  capability. The five manifest candidates are mixed: `agent.run` has
  `claude_sidecar_status`, `workflow.run` has `workflow_run_list`,
  `terminal.open` has `terminal_host_status`, `process.spawn` has `plugin_list`,
  and `host.execute` has deletion preparation/abort and approval bookkeeping.
  None can safely disable its whole capability. The other capabilities are
  also mixed; `client.read` and `client.write` separately use the dormant
  `host-data` class described below.
- `executionCommands` names the specific arms that launch/drive work or
  install/activate executable content. This includes internal `client.local`
  calls, plugin activation through `client.write`, Git subprocesses/hooks,
  and lazy process creation hidden behind some read-looking adapters. For
  example, Git status uses libgit2 and remains available; Git blame and stack
  capability probing invoke system Git and are disabled. GitHub runner status
  probes invoke `gh`; SFTP goes through `connect_or_spawn_terminal_host`.
- `nonExecutionCommands` contains explicit `{arm, reason}` exceptions to the
  suspicious-name guard. A name alone is not classification: `subscription`
  and `truncate` match the regex, but do not execute scripts or runs. Likewise,
  recording/listener tasks and stored metadata are distinct from workloads.

The co-located policy tests require every manifest arm matching
`spawn|exec|run|terminal|pty|shell|process|install|activate|launch|start|hook|python|script`
to be execution-gated or explicitly explained. Both lists must be unique,
disjoint and reference real arms; no regex default grants authority.

`/api/whoami`, `/api/catalog`, device/invitation/policy management, `/metrics`,
`/internal/catalog`, `/internal/events`, and `/ws/events` are not execution
routes. Their existing authentication/standing still applies. RPC routes
check each command, so reads in a mixed capability retain their standing checks
and the `host-data` refusal below. The main DataChannel and relay likewise admit
`host.observe` and gate RPCs individually.
Descriptor-less PTY, browser/ACP, worker and interactive remote-desktop streams
carry an explicit execution flag before attachment/ticket minting. This avoids
turning their shared observation capability into a blanket execution ban.

### Host-global overrides within mixed client capabilities

`commandOverrides` applies only in multi-tenant mode, before capability standing:
all eight arms below require `org-action` / `host.global-surfaces`. Single-user
standing remains unchanged, and the independent execution switch still applies.

| Arms                                           | Host-global effect / implementation evidence                                                                                                                     |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin_set_enabled`, `plugin_cogset_activate` | Reconcile the Host plugin manager/cogset; `lib/companion/desktop-write-source.ts:1840`, `:1882`, `lib/plugin/core/manager.ts:1622`. Both are execution commands. |
| `plugin_install_origin_record`                 | Writes Host installation provenance, without installing code; `desktop-write-source.ts:1856`. It is an explicit non-execution exception.                         |
| `mcp_set_enabled`, `mcp_set_tool_rules`        | Host MCP definitions, governance and config-sync jobs; `desktop-write-source.ts:1914`, `lib/db/mcp-servers.ts:154`.                                              |
| `skill_set_enabled`                            | Host skill status; `desktop-write-source.ts:1819`.                                                                                                               |
| `adapter_update_policy`                        | Host adapter configuration; `desktop-write-source.ts:1987`.                                                                                                      |
| `app_settings_update`                          | Host settings patch; `desktop-write-source.ts:2082`.                                                                                                             |

The override regression tests pin these eight real manifest arms as exceptions
to `host-data`, retaining their org standing requirement. `plugin_set_enabled`
without the org action returns `403 host_surface_forbidden`; unavailable
standing fails closed.
The `client` class remains for `client.local` bridge plumbing; Host-stored data
has its own class and must not be treated as client-local.

### Host data admission and routing (P5)

On a multi-tenant `cognia-server` with the person fleet installed, `host-data`
commands resolve only the authenticated device's OIDC-verified person binding
and require current non-guest organization standing. They execute in that
person's brain/account; request arguments cannot select another partition.
Desktop Hosts and servers without a fleet retain `403 host_data_unpartitioned`.
The eight Host-global overrides above still require `host.global-surfaces` and
use the operator brain. Single-user admission and routing are unchanged.

The operator brain retains its existing `service` token. Person children use
`person-brain`, which cannot pass service-trust checks or call service RPCs.
See [person lifecycle, sizing and purge](#multi-tenant-person-data-p5) below.

| Family                                                 | Multi-tenant Rust admission and route                                                                                                                                                        |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Messages, sessions, transcripts and history references | Person-specific messages/writes bridge. Storage/history only; agent-run replies remain refused. No degraded `SqliteAppStore`, operator or WebView fallback.                                  |
| `sync_list_tables` / `sync_pull`                       | Static registry for discovery; the person's bridge and account id for pulls. Operator/plugin-added table descriptors cannot widen a person partition's registry.                             |
| `files_library_*`                                      | The person's writes bridge and data root; upload handle rules remain in the TS data adapter.                                                                                                 |
| `pet_*`                                                | Pet storage uses the person's writes bridge. `pet_chat_send` and `pet_soul_generate` remain intentionally dormant with `503 model_access_unavailable` until P6.                              |
| Push registration/revocation                           | Registry namespace is `(person account, authenticated device id)` under the person's data root. Person event delivery selects only that registry. Legacy single-user JSON remains unchanged. |
| Issues and characters                                  | The person's writes bridge; the brain's process-local database supplies the partition boundary.                                                                                              |
| Glance / `glance_quota_enable`                         | The person's writes bridge; provider access is not granted by partition admission.                                                                                                           |
| `twin_profile_get`                                     | The person's writes bridge and account-local profile store.                                                                                                                                  |

The Rust boundary and Node `person` data profile must be deployed together.
Two-person real-server acceptance is a separate P5c check; account-keyed fake
bridge tests establish Rust routing and response ownership only.

### Exact execution and exception inventories

The protocol JSON is the authority. The following review snapshot lists every
arm, grouped by the dispatch target used to classify it; the test checks the
protocol inventory against the manifest rather than inferring behavior from names.

<details>
<summary>Agent/workflow dispatch (rpc/chat.rs, rpc/data_sync.rs, desktop-write-source.ts)</summary>

```text
agent_compact, agent_resolve_permission, agent_send, agent_session_api, agent_task_resume,
agent_task_start, bot_delivery_replay, bot_run_manual, browser_act, browser_back, browser_drag,
browser_evaluate, browser_forward, browser_handle_dialog, browser_navigate, browser_new_page,
browser_press_key, browser_reload, browser_scroll, browser_session_ensure, browser_set_files,
browser_set_zoom, browser_switch_page, claude_approve, claude_call_reserve_respond, claude_compact,
claude_plugin_tool_response, claude_protocol_adapter_message, claude_restart_sidecar,
claude_restore, claude_send, claude_session_control, claude_set_mode, claude_tool_result_decision,
codex_app_task_create, codex_app_task_send, execution_run_approval_respond, execution_run_control,
execution_run_create, execution_run_resume, goal_accept, goal_continue, goal_resume,
goal_subgoals_generate, goal_verify_retry, radar_suggestion_decide, room_send, team_run_resume,
team_run_start,
team_task_create, workflow_approval_respond, workflow_create, workflow_handoff_create,
workflow_human_input_submit, workflow_schedule_resume, workflow_step_result,
workflow_trigger_manual, workflow_update
```

</details>

<details>
<summary>External agents and background/MCP process drivers (rpc/native_tools.rs, rpc/data_sync.rs, exec_backend.rs)</summary>

```text
agent_gateway_lease_prepare, agent_start, agent_tool_host_control, background_job_spawn_bridge,
background_job_spawn_scheduled, background_job_spawn_session, background_monitor_register_scheduled,
external_agent_admit_run, external_agent_detect_runtimes, external_agent_probe_runtime_version,
external_agent_resolve_decision, external_agent_run_turn, external_agent_session_mutate,
external_agent_update, external_bridge_restart, external_bridge_start, mcp_server_restart,
mcp_server_start, plugin_api_batch_invoke, plugin_api_invoke, send_to_external_agent,
siwc_responses_open, siwc_send_app_server, siwc_spawn_app_server, spawn_external_agent
```

</details>

<details>
<summary>Terminal/shell/SSH and sandbox dispatch (rpc/terminal.rs, terminal/headless.rs, commands.rs, host_bridge.rs)</summary>

```text
acp_terminal_create, acp_terminal_write, cua_sandbox_exec, cua_sandbox_start,
environment_task_shell_exec, project_environment_execute, run_agent_hook, sandbox_exec, shell_exec,
ssh_terminal_set_forward_enabled, ssh_terminal_spawn, ssh_terminal_write, terminal_exec,
terminal_headless_exec, terminal_headless_run, terminal_headless_spawn, terminal_host_service,
terminal_kill_port, terminal_list_tmux_sessions, terminal_list_tmux_windows, terminal_open_serial,
terminal_reattach, terminal_serial_attach, terminal_serial_write, terminal_spawn,
terminal_take_control, terminal_write
```

</details>

<details>
<summary>Plugin executable lifecycle (rpc/plugins.rs, plugin-runtime/lifecycle.rs and python/commands.rs)</summary>

```text
plugin_activate_vscode, plugin_backup_restore, plugin_bundle_install_from_file,
plugin_bundle_install_from_url, plugin_cli_exec, plugin_cogpack_install_staged,
plugin_cogpack_transfer_install, plugin_cogset_activate, plugin_commit_staged_update,
plugin_computer_use_bash, plugin_computer_use_execute, plugin_deactivate_js,
plugin_deactivate_vscode, plugin_download_version, plugin_finalize_staged_update, plugin_install,
plugin_install_from_directory, plugin_install_from_files, plugin_install_from_github,
plugin_invoke_js_callback, plugin_invoke_vscode_rpc, plugin_launch_js, plugin_load_vscode,
plugin_python_call, plugin_python_call_hook, plugin_python_call_tool, plugin_python_eval,
plugin_python_get_tools, plugin_python_host_response, plugin_python_import,
plugin_python_initialize, plugin_python_install_deps, plugin_python_install_uv, plugin_python_load,
plugin_python_module_call, plugin_python_module_getattr, plugin_python_push_config,
plugin_python_unload, plugin_set_enabled, plugin_stage_from_directory, plugin_stage_version,
plugin_unload_vscode, plugin_vscode_download_vsix, plugin_vscode_install_vsix,
plugin_vscode_install_vsix_from_path, plugin_vscode_send_response, plugin_wasm_activate,
plugin_wasm_call, plugin_wasm_deactivate, plugin_wasm_install_from_file,
plugin_wasm_install_from_git, plugin_wasm_install_from_url, plugin_wasm_load,
plugin_wasm_renderer_response, plugin_wasm_unload
```

</details>

<details>
<summary>Host provisioning/session launch (rpc/host_admin.rs, remote-desktop/session.rs, siwc/app_server.rs)</summary>

```text
browser_cdp_execute, browser_credential_fill, browser_embed_act,
browser_embed_back, browser_embed_create, browser_embed_evaluate, browser_embed_forward,
browser_embed_navigate, browser_embed_reload, browser_extension_install_confirm,
browser_extension_install_crx, browser_extension_install_unpacked,
browser_extension_install_webstore, browser_extension_remove, browser_extension_set_enabled,
browser_extension_update, browser_extensions_check_updates, browser_local_frames_subscribe,
browser_local_install, browser_local_rpc, browser_local_start, canvas_run_python,
environment_local_call, file_share_activate, file_share_sftpgo_set,
host_runtime_restart, host_update_install, managed_desktop_connect, managed_desktop_control_input,
managed_desktop_create, managed_desktop_local_call, managed_desktop_prepare_template,
remote_desktop_binding_launch, remote_desktop_local_call, remote_desktop_session_open
```

</details>

<details>
<summary>Executable installation and scheduler dispatch (scheduling/scheduler, plugin-runtime, sidecar)</summary>

```text
browser_context_submit, codeserver_activate_proxy, codeserver_activate_proxy_temporary,
codeserver_agent_run_in_terminal, codeserver_build_proxy, codeserver_ensure, download_cognia_cli,
dsh_runtime_finalize, dsh_runtime_install, ensure_system_lsp_host, fleet_codex_hooks_install,
fleet_codex_install, fleet_opencode_install, fleet_scripts_install, lsp_host_ensure,
lsp_host_request, scheduled_task_backfill, scheduled_task_create, scheduled_task_emit_event,
scheduled_task_import, scheduled_task_resume, scheduled_task_run_now, scheduled_task_update,
scheduler_arm_task, scheduler_confirm_task, scheduler_create_task, scheduler_enable_task,
scheduler_request_elevation, scheduler_run_task_now, scheduler_update_task,
skills_bundle_upload_commit, skills_install_atomic, skills_install_mirrored, skills_install_native
```

</details>

<details>
<summary>Workspace/environment/media execution (rpc/environment.rs, task-workspace, plugin media)</summary>

```text
bot_installation_mutate, bot_trigger_set_armed, code_checkout_export, code_result_apply, code_snapshot_apply, code_snapshot_checkout_get,
code_snapshot_create, environment_build_start, environment_ports_list, github_workspace_clone,
github_workspace_commit_and_push, github_workspace_remove, managed_desktop_handoff_revoke_source,
managed_desktop_results_capture, managed_desktop_results_complete, plugin_media_add_transition,
plugin_media_apply_video_effect, plugin_media_concatenate_videos, plugin_media_export_video,
plugin_media_get_video_frame, plugin_media_read_analysis_frame, project_mutate,
provider_diagnostics_run_balance_script, provider_diagnostics_start, sandbox_snapshot_create,
sandbox_snapshot_fork, sandbox_snapshot_restore, task_workspace_apply, task_workspace_begin,
task_workspace_bundle_acquire, task_workspace_bundle_apply, task_workspace_bundle_begin,
task_workspace_bundle_handoff_retry, task_workspace_bundle_handoff_undo,
task_workspace_bundle_turn_begin, task_workspace_bundle_turn_settle,
task_workspace_changeset_capture, task_workspace_environment_adopt,
task_workspace_environment_create_branch, task_workspace_environment_delete_branch,
task_workspace_integration_prepare, task_workspace_integration_publish,
task_workspace_integration_rebuild, task_workspace_integration_rollback,
task_workspace_maintenance_run, task_workspace_managed_adopt, task_workspace_managed_archive,
task_workspace_managed_delete, task_workspace_managed_restore, task_workspace_project_source_ensure,
task_workspace_prune, task_workspace_reconcile, task_workspace_remote_source_ensure,
task_workspace_resolve_conflict, task_workspace_restore_snapshot, task_workspace_revision_apply,
task_workspace_session_scratch_ensure, task_workspace_settle, task_workspace_undo,
thread_handoff_accept, thread_handoff_commit, thread_handoff_offer, twin_ingest_source,
twin_job_resume, twin_job_retry, video_analyze, video_get_info, video_trim
```

</details>

<details>
<summary>Git subprocesses/hooks (cognia-git commands.rs and exec-backed mutations)</summary>

```text
git_blame, git_checkout_branch, git_cherry_pick, git_clone, git_clone_guarded, git_commit,
git_create_branch, git_create_tag, git_delete_branch, git_delete_tag, git_diff_staged_all,
git_discard, git_discard_all, git_discard_preview, git_fetch, git_init, git_interactive_rebase,
git_merge, git_merge_abort, git_pull, git_push, git_push_tag, git_push_target, git_rebase,
git_recovery_drop, git_recovery_restore, git_reflog, git_remote_add, git_remote_remove,
git_rename_branch, git_reset, git_resolve_conflict, git_restore, git_revert, git_sequencer_abort,
git_sequencer_continue, git_stack_cancel, git_stack_capabilities, git_stack_history,
git_stack_pending, git_stack_push, git_stack_restack, git_stack_revert, git_stack_set_parent,
git_stack_validate, git_stage, git_stash_apply, git_stash_drop, git_stash_pop, git_stash_push,
git_sync, git_unstage, git_worktree_add, git_worktree_commit, git_worktree_list, git_worktree_prune,
git_worktree_remove
```

</details>

<details>
<summary>SFTP reaches/starts terminal-host (rpc/sftp.rs -> terminal/sftp_service.rs -> host_client.rs)</summary>

```text
sftp_create_dir, sftp_delete_entry, sftp_download_close, sftp_download_open,
sftp_download_read_chunk, sftp_list_dir, sftp_realpath, sftp_rename_entry, sftp_session_close,
sftp_stat, sftp_upload_abort, sftp_upload_commit, sftp_upload_open, sftp_upload_write_chunk
```

</details>

<details>
<summary>Native control/openers can restart processes, launch applications or provision executable runners (process_registry, github/runner, selection_toolbar, tray).</summary>

```text
companion_tunnel_start, control_managed_process, github_runner_create, selection_toolbar_execute,
tray_run_native_action
```

</details>

<details>
<summary>Terminal host adapter uses connect_or_spawn_terminal_host even for these requests (terminal/host_client.rs:308).</summary>

```text
terminal_list_all, terminal_list_for_project, terminal_reattach, terminal_serial_attach,
terminal_take_control
```

</details>

<details>
<summary>Registers executable-content reload or workflow triggers (plugin watcher and workflow/commands.rs).</summary>

```text
plugin_watch_start, workflow_register_trigger
```

</details>

<details>
<summary>GitHub runner commands spawn gh even for network status/preflight/cancel (cognia-github-runner/src/lib.rs:300).</summary>

```text
github_runner_cancel, github_runner_pairing, github_runner_preflight, github_runner_refresh
```

</details>

<details>
<summary>Input/continuation targets drive existing executable sessions (automation dispatcher, hook response and workflow waitpoint decision).</summary>

```text
claude_plugin_hook_response, desktop_expand_element, desktop_perform_action, desktop_zoom,
workflow_waitpoint_decide
```

</details>

<details>
<summary>nonExecutionCommands — every exception and its one-line reason</summary>

- Read-only status, capability, metadata or file-system query; no executable workload is launched by this target.

  `a2ui_bridge_runtime_paths`, `background_job_list`, `background_job_read`, `background_monitor_list`, `browser_runtime_status`, `codex_app_runtime_status`, `dsh_runtime_facts`, `execution_run_approval_list`, `execution_run_detail`, `execution_run_events`, `execution_run_get`, `external_agent_cognia_models`, `external_agent_config_get`, `external_agent_config_list`, `external_agent_list`, `external_agent_session_query`, `fleet_codex_hooks_capabilities`, `fleet_codex_hooks_status`, `fleet_scripts_status`, `github_runner_list`, `host_runtime_status`, `is_external_agent_running`, `list_managed_processes`, `mcp_server_status`, `plugin_get_capabilities`, `plugin_list`, `plugin_permission_list`, `plugin_python_get_info`, `plugin_python_is_initialized`, `plugin_python_list`, `plugin_python_runtime_info`, `plugin_runtime_snapshot`, `scheduled_task_runs`, `session_reference_search`, `session_reference_snapshot`, `sidecar_restart_count`, `subscription_get_account_detail`, `subscription_get_account_env`, `subscription_list_provider_ids`, `task_workspace_list_runs`, `terminal_complete_paths`, `terminal_detect_multiplexer`, `terminal_host_status`, `terminal_list_path_executables`, `terminal_list_serial_ports`, `terminal_serial_status`, `transcript_capabilities`, `workflow_approval_list`, `workflow_human_input_list`, `workflow_placement_probe`, `workflow_run_list`

- Observes or waits for an existing terminal/forward; does not create or write to a process.

  `acp_terminal_get_info`, `acp_terminal_get_session_terminals`, `acp_terminal_is_running`, `acp_terminal_list`, `acp_terminal_output`, `acp_terminal_wait_for_exit`, `ssh_terminal_forward_status`

- Stops, removes or cancels existing work/artifacts; does not start execution (cleanup remains available).

  `acp_terminal_kill`, `acp_terminal_kill_session_terminals`, `acp_terminal_release`, `browser_extension_install_cancel`, `browser_local_uninstall`, `canvas_cancel_python`, `codeserver_uninstall`, `environment_task_shell_release`, `fleet_codex_hooks_uninstall`, `fleet_codex_uninstall`, `fleet_opencode_uninstall`, `fleet_scripts_uninstall`, `plugin_process_kill`, `plugin_uninstall`, `plugin_vscode_uninstall`, `scheduled_task_cancel_run`, `skills_uninstall`, `skills_uninstall_native`, `ssh_terminal_kill`, `terminal_close_serial`, `terminal_headless_kill`, `terminal_kill`

- Starts recording observations of browser/native input, not a process, agent, PTY, workflow or plugin program.

  `browser_embed_start_record`, `record_start`

- Reads the on-disk extension registry or installed browser candidates; no browser runtime is started (browser/extensions.rs, user_chrome).

  `browser_extensions_list`, `browser_user_chrome_discover`

- Starts an observation/listener/controller task, not a user process, agent, PTY, workflow or plugin code.

  `ccswitch_watch_start`, `companion_mdns_start`, `companion_server_start`, `connectors_start_server`, `fleet_monitor_start`, `gateway_start`, `git_watch_start`, `perf_start_sampling`, `selection_toolbar_start`, `session_import_watch_start`

- Reads/writes runtime argument configuration files without starting or restarting code-server (rpc/plugins.rs).

  `codeserver_read_runtime_args`, `codeserver_write_runtime_args`

- Updates settings, flow control, dimensions or an existing process state flag; does not launch or send executable input.

  `companion_set_remote_terminal`, `plugin_set_shell_allowlist`, `set_external_agent_running`, `ssh_terminal_resize`, `terminal_detach`, `terminal_host_configure`, `terminal_host_sync_profiles`, `terminal_release_control`, `terminal_resize`, `terminal_set_flow_control`

- Updates the connector runtime ownership lease only; it does not instantiate the runtime (connectors/runtime-lease.ts).

  `connectors_runtime_lease_acquire`, `connectors_runtime_lease_release`, `connectors_runtime_lease_renew`

- Removes an inactive runtime installation directory (external-agent/dsh_runtime); no executable is launched.

  `dsh_runtime_remove`

- Stops/releases existing work; no new process or resumed execution is requested.

  `external_agent_cancel_run`, `external_agent_release_run`, `git_operation_cancel`, `team_run_pause`, `team_run_stop`, `workflow_cancel_run`

- Focuses an existing terminal view; it does not create a PTY (desktop-write-source.ts).

  `fleet_focus_terminal`

- Reads branch parent pointers through libgit2 config; stack::parent_map does not spawn git (cognia-git/src/stack.rs:137).

  `git_stack_parents`

- Updates the Rust plugin metadata/status ledger or stops its process; executable activation uses plugin_set_enabled/launch_js/WASM/VSCode arms (plugin-runtime/lifecycle.rs).

  `plugin_disable`, `plugin_enable`, `plugin_load`, `plugin_unload`

- Persists validated installation provenance only; desktop-write-source.ts does not install or activate content.

  `plugin_install_origin_record`

- Deletes stored files; no executable installation or invocation.

  `skills_empty_trash`

- Subscription credential/account configuration or provider HTTP access; the script substring in subscription does not denote code execution.

  `subscription_authed_get`, `subscription_authed_request`, `subscription_clear_runtime`, `subscription_delete_account`, `subscription_delete_preset`, `subscription_get_account`, `subscription_get_active`, `subscription_get_preset`, `subscription_init`, `subscription_list_accounts`, `subscription_list_presets`, `subscription_reauthenticate_codex_account`, `subscription_refresh_codex_account`, `subscription_rename_account`, `subscription_replace_account_credential`, `subscription_save_account`, `subscription_save_preset`, `subscription_set_active`, `subscription_set_default_preset`, `subscription_volcengine_usage`

- Deletes vector records; the run substring in truncate does not denote workload execution.

  `vector_cloud_truncate`, `vector_truncate_collection`

- Reads/persists/prunes workflow mirror state or answers an existing webhook HTTP response; execution resumes through separately gated commands (workflow/commands.rs).

  `workflow_get_webhook_url`, `workflow_persist_run_state`, `workflow_reload_in_flight_runs`, `workflow_wait_event_prune`, `workflow_webhook_respond`

</details>

Application execution is intentionally dormant on multi-tenant Hosts until it
has a sandbox binding: every `app-session` route marked `execution` returns
`503 execution_isolation_unavailable`, even with a healthy pool. Workflow runs,
chat, batches/resume, human-input resume and MCP currently enter the Host brain,
where code nodes run in an in-process QuickJS sandbox on the brain's own thread;
installing a pool does not move them out.
`HostRouteClass`/`HostRoute` document this boundary and regression tests pin it.
Read-only application routes retain their session/key authentication.

| DataChannel label                      | Adapter / Host capability                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `cognia.signaling`, legacy `cognia.v2` | RPC/events/media dispatcher: `host.observe`, plus per-command RPC admission. The relay shares this gate. |
| `cognia.terminal`                      | Direct terminal adapter: `terminal.open`.                                                                |
| `cognia.rfb`                           | Direct remote desktop adapter: `host.observe`, plus existing session/control checks.                     |

There is no separate browser or events DataChannel; their RPC/events use the
main dispatcher. Unknown labels are refused. Exhaustiveness tests compare the
policy inventory to peer labels and direct callback fields, so new adapters
must be classified and wired through admission.

Raw workspace-action admissions still require the org fallback
`host.global-surfaces`; they have no Host-owned root-to-workspace resolver.
P4 container execution uses immutable Host record bindings as described below.
Standing, including denials, is cached for at most five seconds per
org/person/workspace. Revocation applies at the next admission after expiry;
running-work fencing remains in the collaboration server. Fleet and connector/
Lark ingress are not mounted in multi-tenant mode: their machine/platform auth
does not yet provide a tenant execution principal.

The complete per-path inventory is `crates/cognia-companion/src/host_routes.rs`.
New, unclassified routes fail closed in multi-tenant mode.

| Route class         | Registered surfaces                                                                                                                           | Admission boundary                                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public-auth`       | Health/discovery and `/api/auth/*`                                                                                                            | Existing authentication; socket tickets also apply the Host capability gate before minting.                                                                                       |
| `ticketed-socket`   | `/ws/events`, `/ws/terminal`, `/ws/browser/{session_id}`, `/ws/acp`, `/ws/worker`, `/ws/browser-companion`, `/ws/remote-desktop/{session_id}` | Path-bound, single-use tickets; each channel's capability is classified.                                                                                                          |
| `app-session`       | `/api/portal/bootstrap`, `/api/apps/*`, `/v1/*`                                                                                               | Signed app sessions or hashed app keys with expiry, revocation, scope and app/account binding. Execution routes are dormant in multi-tenant mode regardless of pool availability. |
| `gated-by-dispatch` | Device/owner REST, RPC/A2A, service/internal routes, IDE relay/content and operator endpoints                                                 | Command admission or the same capability gate after route authentication. Loopback/operator authentication establishes service scope.                                             |

Fleet `/api/fleet/*`, connector `/connectors/*` and integration callbacks are
inventoried separately as authentication surfaces and mounted only in
single-user mode. App session validation lives in
`workflow_app_api.rs::verify_session/session_for_slug`; Dify/MCP app keys reach
`lib/workflow/apps/api-key-service.ts::authenticateWorkflowAppApiKey` through
`dify-bridge-service.ts::dispatch` and `mcp-service.ts::invokeWorkflowAppMcp`.

## P4 execution binding and remaining dormant paths

Multi-tenant `spawn_external_agent` requires an explicit `workspaceId` at
creation. The Host resolves person/org and current standing, stamps
`PlacementBinding { orgId, workspaceId, actorUserId, runId }`, and passes its
non-deserializable admission decision through dispatch. A caller-supplied
placement binding is refused with `403 placement_binding_client_supplied`.
The operator must set `COGNIA_WORKSPACE_ROOTS_DIR` to an existing Host directory
containing the allowed workspace directories. Unset, empty or invalid values
refuse multi-tenant mount registration with `403 workspace_root_unconfigured`.
The first assignment of a canonical root requires `host.global-surfaces` and
a strict descendant of that canonical base; the base itself and paths outside
it are refused with `403 workspace_mount_forbidden`. Symlinks cannot escape
the base. A directory and all of its ancestors/descendants can belong to only
one `(org, workspace)`; overlap returns `403 workspace_root_claimed`.
The claim is persisted under a Host lock before container preparation/start,
so concurrent org requests cannot both use the same directory. A failed spawn
may therefore leave its approved root assignment, without an execution record.
Assignments live in `companion/workspace-mounts.json`. Ordinary execution cannot bootstrap an
arbitrary Host path: an unassigned workspace returns `403 workspace_unresolved`,
and a cwd differing from its assigned root returns `403 workspace_mount_forbidden`.
All paths first pass the existing SpawnPolicy canonicalization. Root assignments
are immutable and cannot be reassigned by execution commands. The
current driver mounts cwd itself, so multi-tenant spawns use the assigned root
exactly; commands may work in its subdirectories inside the container.
A successful container spawn persists its generation binding under
`<Host cognia data root>/companion/execution-bindings.json`; failed spawns do
not bind existing processes. Persistence failure attempts to kill the newly
started sandbox before returning an error; cleanup failure is reported too.
Every CREATE gets a fresh Host `runId`, even when the agent id, actor and
workspace are reused. Only replay of a Host idempotency receipt returns the
original creation without another spawn. Scratch and persistent-runtime keys
include the generation. Successful kill, natural exit and terminal/unknown
status remove its binding; delayed callbacks compare the full generation and
cannot remove a replacement. A per-agent async lifecycle lock covers binding
validation, control, creation and failure cleanup, so a delayed control request
cannot operate on a replacement through the reused id. Before another creation, Host-owned backend
status reconciles records left by orphan reaping/restart. Unknown ids continue
to return `403 workspace_unresolved` even with a caller-supplied workspace.
The store is limited to 1,024 records and 2 MiB of serialized data; capacity
exhaustion refuses creation with `503 execution_binding_store_full`. Reads
also stop at the byte limit. Root assignments remain durable after run cleanup.
Later controls ignore caller workspace
fields, recheck the caller's standing, and compare the running container's
reported identity with the record. Being a different actor does not introduce
an ownership rule; the caller still needs `execution.request` in that workspace.
If current standing permits only a read-only mount, controls cannot reuse a
container whose workspace is writable; start a new run with the current policy.
This admission check does not terminate already running work; active run
fencing remains the collaboration server's responsibility.

`workspace.write` gives a writable workspace mount. `workspace.read` without
write gives a read-only Docker/PVC mount. A viewer without execution standing
is refused. Scratch is a private tmpfs at `/scratch/<identity digest>`, keyed
by org, workspace, actor and Host run id and removed with the sandbox. The
placement report exports `binding`, `scratchPath` and `workspaceReadOnly`.
Persistent runtime compatibility includes this identity and mount policy, so
another actor/task cannot reuse its scratch. A Host-process launch reached
with tenant admission is refused even if a caller bypasses normal routing.

`CredentialDelivery` is `brokered`, `injected-env`, or `none`; deserialization
accepts the legacy `gateway-lease` as `brokered`. Explicit TOKEN, PASSWORD,
SECRET or API_KEY environment names are labeled injected plaintext (the
same filter redacts process inspection). Credential delivery requires
`credential.use`, including credentials in spec/workspace environment.
Multi-tenant classification is deliberately conservative for structured
channels: `OPENCODE_CONFIG_CONTENT`, any CONFIG/JSON env channel (including
`*_CONFIG_CONTENT`/`*_CONFIG_JSON`), `COGNIA_DEVIN_MCP_SERVERS`, config/auth file
selectors such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
`GOOGLE_APPLICATION_CREDENTIALS` and `AWS_SHARED_CREDENTIALS_FILE`, and
`COGNIA_GATEWAY_RUNTIME_ENV` are injected delivery whenever present.
Credential/config/settings/header/profile/env-file CLI options, JSON CLI
payloads, and lifecycle hooks that can write configuration files are treated
the same way. This avoids provider-specific parsing missing a new secret field.
The shared classifier drives admission and reports; no `credential.use` means
`403 credential_use_forbidden`, including a key nested in OpenCode config.
A process can read an injected credential. Only brokered use promises
`credential.use` without `credential.read`. The frontend report exports the
typed union and retains the legacy wire spelling for older Hosts.

Intentional dormancy (Rule 7): ordinary Host-brain workflows, sidecar sessions,
team/goal/room/task orchestration, and direct browser/ACP execution sockets do
not acquire isolation merely because a pool is installed. Execution remains
unavailable; records without Host-owned placement bindings remain unresolved.
The workflow HTTP creation route returns `503 execution_isolation_unavailable`
before its handler; reads/cancel/events still cannot resolve a bound workspace.
The main observation/events carrier remains available. Service-only task
shells have no authenticated person delegation and remain unavailable; their
caller-provided owner/workspace labels are never accepted as actor authority.
Remote providers currently have no attested read-only workspace/private scratch
mount contract and are refused before provisioning on a multi-tenant Host.
Single-user dispatch, mounts, fallback and the complete placement wire shape
retain their prior behavior: credentials still report `gateway-lease` when a
gateway task/token is present and `none` otherwise, including explicit injected
values. The new delivery classification is emitted only in multi-tenant mode.
Type docs,
wire refusal/availability labels, and focused tests pin these limitations;
localized UI presentation is owned by the separate frontend change.

The table inventories every manifest `agent.run`/`workflow.run` arm plus the
container creation/control and external run bridge arms. The registry column
names the owning dispatch boundary: brain-bridged records have no Rust-owned
placement identity to trust. No binding is fabricated for those records.

| Arm                                | Record / owning registry                                          | Binding source                                                             | Lands in a P4 sandbox?                                        | Multi-tenant result                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_close_session`              | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `agent_compact`                    | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `agent_interrupt`                  | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `agent_resolve_permission`         | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `agent_send`                       | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `agent_session_api`                | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `agent_task_cancel`                | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `agent_task_comment`               | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `agent_task_move`                  | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `agent_task_pause`                 | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `agent_task_resume`                | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `agent_task_start`                 | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_act`                      | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_back`                     | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_close_page`               | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `browser_drag`                     | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_evaluate`                 | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_forward`                  | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_handle_dialog`            | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_navigate`                 | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_new_page`                 | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_press_key`                | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_reload`                   | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_scroll`                   | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_profile_delete`           | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `browser_session_close`            | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `browser_session_ensure`           | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_set_files`                | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_set_zoom`                 | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `browser_stop`                     | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `browser_switch_page`              | BrowserGateway.sessions (browser_gateway.rs)                      | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_approve`                   | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_call_reserve_respond`      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_close_session`             | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `claude_compact`                   | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_interrupt`                 | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `claude_plugin_tool_response`      | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_protocol_adapter_message`  | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_restart_sidecar`           | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_restore`                   | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_send`                      | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_session_control`           | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_set_mode`                  | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `claude_sidecar_status`            | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `claude_tool_result_decision`      | Host sidecar session (rpc/chat.rs)                                | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `codex_app_task_create`            | Host Codex app-server thread (rpc/codex_app.rs)                   | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `codex_app_task_interrupt`         | Host Codex app-server thread (rpc/codex_app.rs)                   | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `codex_app_task_send`              | Host Codex app-server thread (rpc/codex_app.rs)                   | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `connectors_runtime_lease_acquire` | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `connectors_runtime_lease_release` | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `connectors_runtime_lease_renew`   | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `execution_run_control`            | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `execution_run_create`             | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `execution_run_detail`             | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `execution_run_events`             | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `execution_run_get`                | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `execution_run_resume`             | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `external_agent_admit_run`         | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `external_agent_cancel_run`        | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `external_agent_release_run`       | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `external_agent_resolve_decision`  | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `external_agent_run_turn`          | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `get_external_agent_status`        | External process; Host execution ledger                           | agent_id / agentId lookup; current runtime placement must match            | Existing bound container                                      | Current caller standing required; terminal/unknown runtime removes its generation and returns 403 workspace_unresolved                      |
| `goal_accept`                      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `goal_create`                      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_continue`                    | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `goal_delete`                      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_pause`                       | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_resume`                      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `goal_status`                      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_stop`                        | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_subgoal_mark`                | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_subgoals_clear`              | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_subgoals_generate`           | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `goal_update`                      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_verification_options`        | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `goal_verify_retry`                | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `kill_external_agent`              | External process; Host execution ledger                           | agent_id / agentId lookup; current runtime placement must match            | Existing bound container                                      | Current caller standing required; successful kill removes its exact generation; legacy/unbound record: 403 workspace_unresolved             |
| `langfuse_trace_ingest`            | Service-plane trace ingestion (rpc/service_plane.rs)              | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `execution_run_approval_list`      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `execution_run_approval_respond`   | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `send_to_external_agent`           | External process; Host execution ledger                           | agent_id / agentId lookup; current runtime placement must match            | Existing bound container                                      | Admitted by current caller standing; legacy/unbound record: 403 workspace_unresolved                                                        |
| `spawn_external_agent`             | External process; Host execution ledger                           | Explicit workspaceId; authenticated person; fresh Host run UUID per CREATE | Local Container placement only                                | execution.request + workspace.read/write; credential.use for credential/config channels; exclusive root under operator base; bounded ledger |
| `radar_suggestion_decide`          | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `team_run_start`                   | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `team_run_pause`                   | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `team_run_resume`                  | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `team_run_stop`                    | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `team_task_comment`                | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `team_task_create`                 | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `team_task_move`                   | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_approval_list`           | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_approval_respond`        | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `workflow_cancel_run`              | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_create`                  | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `workflow_delete`                  | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_handoff_create`          | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `workflow_human_input_list`        | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_human_input_submit`      | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `workflow_placement_probe`         | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_run_list`                | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_schedule_pause`          | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `workflow_schedule_resume`         | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `workflow_step_result`             | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `bot_delivery_replay`              | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `bot_run_manual`                   | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `workflow_trigger_manual`          | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `workflow_update`                  | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `room_send`                        | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 503 execution_isolation_unavailable                                                                                                |
| `room_stop`                        | Host brain record via rpc/data_sync.rs                            | No persisted P4 placement identity; later workspaceId ignored              | No P4-bound sandbox dispatch                                  | Refused: 403 workspace_unresolved                                                                                                           |
| `environment_task_shell_exec`      | Task-shell runtime; owner is a caller label, not tenant authority | No person-bearing service delegation; workspaceId alone is insufficient    | Local runtime exists; service principal has no admitted actor | Refused: 503 execution_isolation_unavailable                                                                                                |

## Multi-tenant person data (P5)

On a multi-tenant `cognia-server`, Host data commands use one lazy brain per
OIDC-bound person with current non-guest organization standing. No workspace
or request argument selects the partition. Its account id is `pb_` followed by
the first 24 lowercase hex digits of SHA-256(`org_id` NUL `user_id`). Data lives
under `<data_dir>/persons/<account_id>/`; each account has its own random
256-bit content key in the encrypted server secret store. Departed members
lose admission, while their data and key remain until an operator purges them.

Set these environment variables on the `cognia-server` container (for example,
with a local Compose override's `environment` map):

| Variable                             | Default | Meaning                                                                                                    |
| ------------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------- |
| `COGNIA_PERSON_BRAIN_IDLE_SECS`      | `900`   | Stop a person brain after this many idle seconds.                                                          |
| `COGNIA_PERSON_BRAINS_MAX`           | `8`     | Maximum active person supervisors; evict the least recently used idle brain first.                         |
| `COGNIA_PERSON_RESUME_AFTER_RESTART` | off     | `1`, `true` or `on`: run a member turn the Host's restart interrupted again, unless the organization says. |

The first two must be positive integers; invalid configuration leaves the fleet
uninstalled and Host data refused.

A Host restart ends every member run the previous process left behind (ADR-0253
§7). Before it admits anyone, the Host stops any such run still alive, retires
its execution record and writes a `person_run_ended` audit entry with
`host_restarted`. When the member's brain next starts, which is when one of
their devices reconnects, it ends the interrupted turn with `host_restarted`,
or, when the organization's agent policy (`resumeAfterRestart`, set by an owner
or admin on the Host's organization page) or this variable says so, notes in
the conversation that the turn is being retried and sends it again with the
transcript as history. A retry is at-least-once: something the first attempt
already did outside the Host may happen twice. In-flight requests prevent eviction and
purge. If every slot is busy, another person receives retryable
`503 person_brain_capacity`; if hello does not arrive within the brain ready
timeout, the request receives retryable `503 person_brain_starting`. The full
set of person-partition refusals, each with one status and retry flag, is
`protocol/person-partition-problems.json` (ADR-0253).
Reserve memory for the operator brain, sidecar and Rust Host in addition to
person brains. Size the cap from measured idle/peak RSS of the built person
profile and the container memory limit; `8` is the rollout default, not an RSS
measurement. `/healthz` reports hashed account ids, running/ready/parked state,
restart count, last use, in-flight requests and RSS. `/metrics` exposes fleet
count and per-account running, ready, in-flight and RSS gauges; neither exposes
organization or user ids.

The following commands contact the running Host over authenticated loopback
HTTPS (`--port` under `persons`, or `COGNIA_PORT`, selects the port):

```bash
cognia-server persons list
cognia-server persons --port 27890 purge --org org_example --user usr_example
```

`list` includes current standing when the collaboration authority can resolve
it. `purge` refuses with retryable `503 person_brain_busy` while a request is in
flight. It stops and joins the child, destroys the content key, deletes the
partition root and writes an audit record. Repeating purge is safe. Rejoining
and using the Host afterwards creates an empty partition and a fresh key.

Intentional dormancy and per-arm routing:

- `pet_chat_send` and `pet_soul_generate`: `503 model_access_unavailable` until
  the P6 credential broker supplies person-scoped providers.
- Message/session/transcript arms: storage and history only. Replies require
  agent runs, which remain `execution_isolation_unavailable` on the Host brain.
- `host_state_status`, `host_state_snapshot`, `host_state_submit` and
  `host_feature_manifest`: routed to the person's brain. Reads require
  `client.read`, submit requires `client.write`; the owner's data-only intents
  need no Host admin lease. `session_attach` / `session_detach` also route to
  the person's brain with `client.read`. A control attachment advertises exactly
  the accepted data intents in `supportedActions`; an observer gets none.
  `message.enqueue`, `turn.steer`, `turn.followup`, `turn.abort`,
  `approval.respond` and `elicitation.respond` are refused per action with
  `execution_isolation_unavailable`; `session.workspace` with
  `workspace_unavailable`. A mixed batch still applies its allowed data intents.
  Session seeds drop `projectId` and keep only a partition-owned `characterId`.
  The feature manifest reports this partition's scope and unavailable execution.
- Files, characters, issues, pet storage, glance and twin profile data: only
  the caller's person brain, with no operator/WebView/AppStore fallback.
- `register_push_token` / `revoke_push_token`: registry namespace is the person
  account plus device; push delivery uses that person's tokens only.
- `sync_list_tables`: static sync table registry; `sync_pull`: the person's
  account id and bridge, never the operator's account namespace.
- The eight Host-global `commandOverrides` retain `host.global-surfaces` and
  the operator brain. Desktop Hosts and servers without an installed fleet
  retain `host_data_unpartitioned`. Single-user routing and wire formats stay
  unchanged.

Person children receive `COGNIA_BRAIN_PROFILE=person`, `COGNIA_DATA_DIR`,
`COGNIA_LOCAL_ACCOUNT_ID`, `COGNIA_ACCOUNT_CONTENT_KEY` and an account-bound
`person-brain` JWT in `COGNIA_SERVICE_TOKEN`. Each child start has a fresh random,
in-memory authentication generation; refreshes keep it, and exit/idle stop,
eviction, purge and server shutdown invalidate it. It is independent of the
persisted encryption key. That JWT can open only its own
`/internal/bridge` slot. The profile must not connect to `/internal/events`,
`/internal/catalog` or `/internal/_rpc`; its sync replies and event publishing
use bridge `respond` frames. Only sync invalidations and transcript revisions
may be published by a person brain. Live and replayed frames are checked against
the receiving device's current person binding; routing metadata is not serialized.

Idempotent person-data receipts are scoped to the account and a separate random
data generation stored in encrypted partition metadata. That generation survives
child and server restarts. Purge deletes every generation of the account's
receipts and operation documents, then destroys the key and metadata; rejoining
creates a new data generation. Operation reads check the device's current verified
person and organization standing before reading a partitioned receipt. Legacy
single-user and non-partitioned receipt keys, storage schema and wire stay unchanged.

## Organization Host and person workers

Layer `compose.org-multi-tenant.yaml` last over the base, T2 and runtime
environment files as shown in its header. Provide a stable
`COGNIA_HOST_PUBLIC_KEY`, the single-organization collab credential, org ID,
collab URL, OIDC issuer and audience. Set `COGNIA_DEPLOYMENT_MODE=multi-tenant`
also for optional overlays and `COGNIA_WORKSPACE_ROOTS_DIR=/workspace-roots`.
Execution and feature flags start disabled. Mount operator-issued, root-owned
proofs read-only from `COGNIA_ISOLATION_PROOFS_DIR` (default `./secrets/proofs`).
Use fresh dedicated persistent volumes supporting advisory locks. Before an
upgrade or restore, stop the old Host, back up all volumes together, verify
tenant, public key and deployment ownership, and migrate populated legacy
trees through an audited restore. Never discard ownership markers to bypass a
refusal.

### Authority, capacity and proof requirements

Run the collaboration server with its PostgreSQL store and migrations through
`0034_execution_workspace.sql`. The in-memory store cannot issue execution
permits. Supply `COLLAB_MULTI_TENANT_HOST_CREDENTIALS` as an array of objects
with `credentialSha256`, `orgId`, `hostId`, `allowedVerbs`, `expiresAtMs` and
`revoked`. The digest identifies a dedicated bearer credential provisioned on
that Host. Match `hostId` to `COGNIA_DEPLOYMENT_ID` and the Compose project
name. Grant only the verbs needed for the installed features.

| Feature                                | Verbs                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------- |
| Device and member validation           | `device_person.bind`, `standing.read`, `standing.stream`, `partition.bind` |
| Workspace access and roster            | `workspace_access.read`, `org_people.read`                                 |
| Self-hosted execution                  | `execution.commit`, `execution.release`                                    |
| Checking an explicit project run grant | `run_grants.check`                                                         |

Set `COLLAB_EXECUTION_LIMITS` to a JSON object keyed by organization ID.
Each entry contains `maxRuns`, `maxMemberRuns`, `org` and `member`. Both
resource objects require `cpuMillis`, `memoryMib`, `pids`, `storageMib` and
`inodes`. Set positive ceilings from the physical budget. Account separately
for retained disks, system processes, backups and other clusters. See the
[isolated test policy](../../docs/evidence/2026-12-18-multi-user-host-and-cloud-desktop-isolation.md)
for the shape. Its tiny quotas are for a concurrency test.

Use an independent ext4 filesystem per writable root, visible to the Host
and Docker at the same physical location. Pre-mount each whole filesystem
before starting the services. Ordinary directories on one named volume
will fail verification. Do not mount aliases or submounts below these roots.

| Data           | Mount under the corresponding Host volume                                                          |
| -------------- | -------------------------------------------------------------------------------------------------- |
| Brain          | `persons/<account>/ep<epoch>_gen<generation>` beneath the Host data directory                      |
| Personal task  | `/private-volumes/<orgHash>/<account>_ep<epoch>_gen<generation>` with a writable `workspace` child |
| Shared project | `/workspace-roots/<orgHash>/<workspaceHash>`                                                       |

Hashes are lowercase hex SHA-256 of the exact UTF-8 IDs. The account is
`pb_` followed by the first 24 hex characters of SHA-256 over the organization
ID, a zero byte and the subject ID. The Host user must own the work area.
Use at most 100000 inodes and the configured byte ceiling for brain and task
disks. Use the smaller of the task ceiling and the admitted volume size for
personal task disks. A project disk must fit its size class on writable runs.
Bind the canonical absolute **Host** path of each mount above to its original
filesystem ID at provisioning. Place `disks.json` in the Host's read-only
proofs directory. Use a regular file of at most 1 MiB, owned by root, with
no group or world write permission on the file or directory. For example,
replace the example deployment, path and ID below with the provisioned values.

```json
{
  "deploymentId": "team-a",
  "volumes": [{ "path": "/workspace-roots/<orgHash>/<workspaceHash>", "fsid": "123456789" }]
}
```

Read the nonzero decimal ID as a string with
`python3 -c 'import os,sys; print(os.statvfs(sys.argv[1]).f_fsid)' /actual/mount`
on the trusted Linux provisioner. Assign each filesystem a unique identity.
Never clone a disk with its identity intact or rebuild the inventory from
whatever happens to be mounted on restart. Publish changes atomically. Keep
mounts fixed during use and cleanup. The Host refuses a duplicate ID or path,
a different deployment, missing evidence or an unexpected disk. Leave each
old entry and disk available until its pending cleanup has been confirmed.
After removal and rejoining, activate the new generation on the original home
Host before starting workspace-only runs. Do not reassign the previous disk.

Use `ephemeral` compute for organization runs. Their data remains on the
dedicated disks. On the Linux Docker host provision an empty `.cognia-probe`
area on each execution volume with an independent limit of 32 MiB and
4096 inodes, owned by UID 10001. Run the operator probe from the repository
root for each enabled path every 120 seconds and after each Host restart.
Supply the current exclusive volume lease generation and pinned baseline.

```bash
node crates/cognia-sandbox-pool/probe-organization.mjs personalExecution "$COGNIA_DEPLOYMENT_ID" "$GENERATION" "$BASELINE" "$COGNIA_ISOLATION_PROOFS_DIR"
node crates/cognia-sandbox-pool/probe-organization.mjs workspaceExecution "$COGNIA_DEPLOYMENT_ID" "$GENERATION" "$BASELINE" "$COGNIA_ISOLATION_PROOFS_DIR"
```

These prove the baseline's default image with the current agent bundle. A
project that uses anything else needs a proof of its own. Name the image as
the sixth argument, by its baseline entry ID or as a pinned
`registry/repository@sha256:…` reference, and a retained bundle by its digest
as the seventh. Each combination gets its own file, so none replaces another.

```bash
node crates/cognia-sandbox-pool/probe-organization.mjs workspaceExecution "$COGNIA_DEPLOYMENT_ID" "$GENERATION" "$BASELINE" "$COGNIA_ISOLATION_PROOFS_DIR" node-22
```

Run the probes one after the other: they fill the same `.cognia-probe` area.
A proof lasts four minutes, so one round over all combinations has to finish
within that time. Settings → Image catalog marks each image without a proof
for the current bundle, and a run of an unproven combination is refused before
it starts.

Keep the proof directory root-owned and read-only in the Host. An outdated
or mismatched proof blocks a launch. Desktop and assistance require their
own provider evidence. The bundled E2B adapter cannot provide it. Keep
those capabilities disabled.

Run owners can use `POST /v1/orgs/{org_id}/run-grants` with the existing
collaboration grant. Use `operation: "listOwn"` for shareable project run IDs.
An `issue` request provides `runId`, `recipientId`, `deviceId`, `purpose`,
`ttlSeconds` (1 through 900) and `actions` limited to `private.content.read`
and `private.run.stop`. The recipient uses `confirm` with the returned
`grantId`. The owner uses `revoke` with that ID. An organization role does
not approve a request on the owner's behalf.

If admission or reconciliation fails, disable new execution, preserve the
volume lock records and `execution-settlements`, and reconcile live resources
with the collaboration ledger. Never free resources by elapsed time alone.
Replaying a confirmed deletion is idempotent. An uncertain launch or missing
disk requires operator verification before reuse.

For person workers install the full Linux Host image with Bubblewrap. The
runtime security profile must allow unprivileged user, mount, PID and network
namespaces and read-only bind mounts within the new user namespace. Keep
no-new-privileges and the container capability drops. Use a runtime that
delegates a private cgroup v2 subtree to UID 10001 within the container's
cgroup namespace. Place the Host in a sibling leaf under the same delegated
parent, leave internal nodes empty and enable `+cpu +memory +pids` in
`cgroup.subtree_control` at each parent including the worker root. Grant the
Host child creation, process migration at the common ancestor and access to
the worker control files including `cgroup.kill` and `memory.swap.max`. Set
`COGNIA_PERSON_CGROUP_HOST_DIR` to the delegated worker root and add
`-f compose.person-brains.yaml`. Never bind the system cgroup root. Kubernetes
requires equivalent runtime delegation at `/run/cognia-person-cgroups`.

Verify in staging that each new member generation has a separate mount tree
and network namespace, only its own writable member directory, a loopback
relay to the Host, and a separate cgroup limited to one CPU, 512 MiB memory,
zero swap and 96 processes. Remove delegation and verify launch fails. Stock
container profiles that block namespace creation or cgroup migration cannot
run these workers. There is no unsandboxed retry. The cloud persons smoke
also requires delegation even though workspace execution is disabled. Append
`-f compose.person-brains.e2e.yaml` to the web-headless E2E Compose files on
the delegated Linux runner and set `COGNIA_PERSON_CGROUP_HOST_DIR` there.

### Member browser runtimes

The organization overlay removes `workspace-runtime-default`, including when
the `remote-browser` profile is active. Generate one additive overlay for each
approved organization, user ID, workspace ID and current private data
generation from the Host. Use a fresh directory outside the checkout on
the Docker host. For example, from `deploy/compose`, run

```bash
node member-runtime.mjs /srv/cognia/ada-7 org_acme usr_ada project 7
node member-runtime.mjs /srv/cognia/bob-3 org_acme usr_bob project 3
```

Before startup, mount a **fresh dedicated Linux ext4 filesystem** on the
`disk/` directory created in each output directory. Use separate devices
or fully reserved logical volumes, one per member, workspace and generation.
Use the filesystem root, no subdirectory binds, aliases, nested mounts or
shared writers. Persist mounts across reboots and keep the backing storage
fixed while running. The default ceilings per disk are 5 GiB and 131072
inodes. Set the ext4 inode count when formatting the fresh device. To change
the limits, set `COGNIA_PERSON_WORKSPACE_MAX_BYTES` and
`COGNIA_WORKSPACE_RUNTIME_MAX_INODES` to positive integers. Budget the
browser disk separately from the person's task volume and reserve additional
space for runtime logs. The local container log driver rotates at 10 MiB
with three files. Temporary home and /tmp each have 64 MiB and 4096 inodes.

On each freshly mounted disk, verify the device and filesystem, then install
the generated ownership marker **once**. For example, as root on a Docker
host without UID remapping, provision Ada's new disk with

```bash
set -eu
dir=/srv/cognia/ada-7
findmnt --mountpoint "$dir/disk" --types ext4
df -B1 "$dir/disk"
df -i "$dir/disk"
test -z "$(find "$dir/disk" -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit)"
chown root:root "$dir/disk"
chmod 0755 "$dir/disk"
install -o root -g root -m 0444 "$dir/disk-owner" "$dir/disk/.cognia-runtime-owner"
install -d -o 10001 -g 10001 -m 0700 "$dir/disk/org_acme"
```

Repeat with Bob's own path and marker. With UID remapping, use the host IDs
corresponding to container root and 10001. The runtime checks the mount,
total bytes and inodes, protected marker and private directory permissions
before listening. Missing mounts, ordinary Docker volumes and mismatched
markers prevent startup. Never relabel an existing member disk. For the
startup integration test, generate a separate throwaway fixture with
`node member-runtime.mjs NEW_DIR org alice ws 1`, prepare the mount and
`org` directory as above and run the workspace-runtime tests as UID 10001
with `COGNIA_TEST_MEMBER_RUNTIME_VOLUME` set to the absolute path of that
mount. Ensure the test UID can traverse the fixture's parent directories
without exposing the operator credential directory.

Set `COGNIA_REMOTE_BROWSER_ENABLED=true` and pin the approved
`COGNIA_WORKSPACE_RUNTIME_IMAGE` by digest. Append
`-f /srv/cognia/ada-7/member.compose.json -f /srv/cognia/bob-3/member.compose.json`
to the organization Compose file list, then start with both `--profile server`
and `--profile remote-browser`. Use the same overlay list for updates. Each
runtime has one private volume, its own network shared only with this Host
and a new random credential. Protect each output directory and the output
of `docker compose config`, which expands the runtime environment. Never
copy those files between Hosts. Keep the shared agent-bundle overlay off.
Stop and remove the old runtime and revoke its credential before retiring
a generation. Provision the replacement with the new generation.

## Member desktops on an organization's Host

`compose.member-desktop.yaml` adds the three services beside member desktops
(ADR-0276) and connects `cognia-server` to them. No desktop is offered yet:
`COGNIA_ORG_MEMBER_DESKTOP_ENABLED` stays off until a Host has qualified. Owners
and admins already see the limits under **Desktops** on the Host's device page.
`COGNIA_DESKTOP_MAX` (2) is how many run at once; each also needs room in the
Host's sandbox budget.

- **`member-volumes`** keeps one encrypted disk of fixed size per member. It is
  privileged, because it creates device-mapper devices and mounts filesystems.
  It has no network, and its socket accepts a volume id from `cognia-server`'s
  uid and nothing else. Set `COGNIA_MEMBER_VOLUMES_MASTER_KEY_FILE` to a file
  with the Host's master key. `COGNIA_MEMBER_VOLUMES_DIR` must be on a shared
  mount, which `/` is under systemd.
- **`desktop-gateway`** is the only neighbour of each desktop's network. It
  passes HTTPS to the domains the organization allows (none at first), records
  each domain with the decision, and lets `cognia-server` reach a desktop's
  screen.
- **`desktop-docker-proxy`** is a second instance of the Docker proxy, for
  desktops only. It admits a container that is exactly the shape built from
  `COGNIA_DESKTOP_IMAGE` (pinned by digest) and the limits below it in
  `.env.example`, and it can start, pause, stop and remove one. It offers no
  exec and no logs.

The organization's collaboration server keeps the ledger of desktops. The Host's
entry in `COLLAB_MULTI_TENANT_HOST_CREDENTIALS` needs the verb
`member_desktops.write` for it.

After the Host's [master key was rotated](#rotate-the-master-key), seal the disk
keys again before the service starts with the new key. Until then no disk opens;
nothing is lost.

```bash
docker compose … stop member-volumes
docker compose … run --rm \
  -v /path/to/new-master-key:/new-key:ro \
  -e COGNIA_MEMBER_VOLUMES_NEW_MASTER_KEY_FILE=/new-key \
  member-volumes rekey
```

Then point `COGNIA_MEMBER_VOLUMES_MASTER_KEY_FILE` at the new key and start the
service. An interrupted `rekey` can be repeated.

To check a machine with gVisor and Docker 28 or newer:

```bash
node scripts/smoke/member-desktop-services.mjs \
  --volumes-image <image> --gateway-image <image> \
  --docker-proxy-image <image> --desktop-image <repository@sha256:…> \
  --engine <linux binary>
```

The last one is
`cargo build -p cognia-member-desktop --example lifecycle --target <arch>-unknown-linux-musl`.

### Qualify a Host

Desktops share the budget of the sandbox pool, so the Host needs
`COGNIA_EXECUTION=enabled` and an environment baseline that names an agent
bundle. Without them it accepts no proof and answers every member with
`managed_desktop_member_provider_unqualified`.

A Host offers desktops only while a current proof says that its isolation holds.
Two steps produce one:

1. On the running Host, run the check above with the images of this deployment,
   and add `--together 2 --record /etc/cognia/member-desktop.json`. The record is
   written only when every check passes. Give `--together` at least the value of
   `COGNIA_DESKTOP_MAX`.
2. As root, repeat this every two minutes, for example with a systemd timer:

   ```bash
   node member-desktop-proof.mjs /etc/cognia/member-desktop.json \
     <baseline.json> <COGNIA_INSTANCE> <proof directory>
   ```

   `<baseline.json>` is the file behind `COGNIA_ENVIRONMENT_BASELINE_HOST_FILE`,
   and the directory is `COGNIA_ISOLATION_PROOFS_DIR` (`./secrets/proofs`). It
   must belong to root, and only root may write to it.

Each proof lasts four minutes and counts for one start of `cognia-server`. When
the kernel, Docker, gVisor (`runsc` and the `gvisor-bin/` beside it), an image or
the CPU architecture differs from the record, the command removes the proof and says what changed. Nobody can start a
desktop then until step 1 has passed again. Do not copy a record to another
machine.

`scripts/smoke/member-desktop-host.mjs` then drives the running Host as two
signed-in people: one opens, uses and ends a desktop, the other administers it.
It uses the sign-in of the persons tier of `compose-smoke.mjs`.

### Disks of people who left

A member's encrypted disk stays on the Host after their desktop ends. The member
can delete it at any time while no desktop uses it. When a person leaves or is
paused, their disk is sealed, and nobody can open it again. It is kept for 30
days. After that it still stays until an owner or administrator confirms its
deletion in the Desktops section of the Host's device page, which lists the
disks that wait. Each confirmation is in the organization's audit log.

A confirmed deletion erases the key first and then the image. If the volume
service does not answer, the Host finishes it later and logs why it could not.
