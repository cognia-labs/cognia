---
title: "0265 — The update agent reaches Docker through a scoped proxy and admits an image by its build provenance"
description: "The Compose host-updates agent stops holding the raw Docker socket: it reaches Docker through cognia-docker-proxy under a compose-project policy that allows exactly the calls an update makes. Before it pulls a release, the agent reads the SLSA provenance BuildKit attached to the image index the signed catalog pins and refuses an image not built by Cognia's release workflow from the release's commit. Vulnerability admission is decided at release time and signed into the catalog, not scanned on the host."
---

# ADR 0265 — The update agent reaches Docker through a scoped proxy and admits an image by its build provenance

**Status:** Proposed
**Date:** 2026-12-04

**Related:**

- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings): A10 (Compose self-update from beside the host) and "the host reaches Docker only through a Cognia-owned API proxy that inspects request bodies". This ADR applies that rule to the update agent too.
- [ADR-0183](./0183-the-agent-is-brought-to-the-image): the agent bundle and the sandbox pool that `cognia-docker-proxy` guards today. This ADR gives the proxy a second role.

**Evidence:** audit item F10 in `docs/evidence/2026-12-02-container-install-update-gap-audit.md`. Code facts checked on `dev` at `a1f6f7e679`.

## Context

The `host-updates` service in `deploy/compose/compose.host-updates.yaml` mounts `/var/run/docker.sock` read-write and runs as root with `CHOWN` and `DAC_OVERRIDE`. Through it the agent can do anything the Docker daemon can, although an update needs only a handful of calls. `DockerCli` in `crates/cognia-deploy-agent/src/host_updates/docker.rs` runs:

| Command | Engine API it needs |
| --- | --- |
| `docker ps -a --filter label=com.docker.compose.project=… --filter label=com.docker.compose.service=…` | `GET /containers/json` |
| `docker inspect <id>`, `docker image inspect <id>` | `GET /containers/{id}/json`, `GET /images/{id}/json` |
| `docker compose … config --format json <service>` | none beyond `/_ping` and `/version` (Compose renders locally) |
| `docker compose … pull --quiet <service>` | `POST /images/create` by `repository@digest` |
| `docker compose … up -d --no-deps --no-build <service>` | container create, start, stop, rename, remove and wait for that service; network and volume inspect; list by project label |
| `docker exec <id> curl … /readyz` | `POST /containers/{id}/exec`, `POST /exec/{id}/start`, `GET /exec/{id}/json` |

`crates/cognia-docker-proxy` already sits between the server and Docker for the sandbox pool. It reads request bodies, allows a fixed verb and path list (`policy.rs` `classify`), checks ownership against the daemon's labels before forwarding id-addressed calls, scopes lists by label, and refuses privileged containers, host namespaces, bind mounts and unconfined security options. Its policy is fixed to the pool: the `cognia.owner=cognia-external-agent` label, the workspaces and bundle volumes, and no network or rename routes.

Image trust today rests on one fact: the signed catalog pins `HostArtifact::Image { repository, digest }` (`crates/cognia-update-catalog/src/host_release.rs`), and the agent pulls exactly that digest. CI builds every image with BuildKit SBOM and `provenance: mode=max` attestations (`.github/workflows/images.yml`), but nothing reads them, and there is no cosign or Sigstore signature. A release signer who pins the wrong digest (a hand-built image, an image from a fork) is not caught by anything on the host.

## Decision

### 1. A second proxy role: one Compose service of one project

`cognia-docker-proxy` gains a policy role, `compose-service`, configured with a Compose project and a service name. Under it the proxy allows only:

- lists filtered to `com.docker.compose.project=<project>`, with the filter forced by the proxy whatever the caller sends;
- inspect, start, stop, wait, rename and remove of containers carrying that project and service label;
- create of a container whose labels name that project and service, whose image is `repository@sha256:…`, and whose security settings are no wider than those of the container it replaces (privilege, capabilities, namespaces, devices, security options, mounts and published ports, compared field by field);
- `POST /images/create` with a digest reference only;
- network and volume inspect, and network connect and disconnect for the project's own networks;
- exec into that service's containers, which the readiness probe needs.

Everything else is refused, as in the pool role. The agent's overlay replaces the socket mount with a proxy sidecar that holds the socket and listens on a Unix socket only the agent mounts. The agent keeps `CHOWN` and `DAC_OVERRIDE` for the `.env` rewrite and loses root's reach into the daemon. The pool role is unchanged.

"No wider than the container it replaces" is the rule that matters. A recreate may change the image. It may not add a capability, a bind mount or a published port. That matches what the agent's drift check (F14, `config_drift`) already refuses before pulling, so the proxy enforces it a second time, independently.

### 2. Admission by build provenance, read from the pinned index

The catalog's image digest becomes, by rule, the digest of the multi-platform image index. `scripts/release/update-catalog.mjs` takes the digest from the operator today (`--digest`); it will resolve it from the registry and refuse a platform manifest digest. BuildKit stores its SLSA provenance and SBOM as attestation manifests inside that index, so the signed digest then covers them: an attestation cannot be swapped without changing the digest the catalog signed.

Before it pulls, the agent fetches the index by digest, finds the provenance attestation for the host's platform, and admits the image only when:

- the builder is GitHub Actions running `.github/workflows/images.yml` of `cognia-labs/cognia-next`;
- the source revision equals the release's commit, which becomes a signed field of the `host-server` catalog entry (`sourceRevision`);
- the build was not run from a pull request.

A missing or mismatching attestation refuses the update with the reason (`provenance_missing`, `provenance_mismatch`). No signature is checked on the attestation itself, because its integrity comes from the signed digest. What the check adds is that the image the signer pinned was built by the release workflow from the commit the release names. A digest mistake or a substituted build is caught on the host, not only by the signer's diligence.

### 3. Vulnerability admission is a release decision

A host does not scan SBOMs. It has no reliable vulnerability feed, and a scan result that differs from host to host is not a policy. The release script runs the scan against the SBOM attestation when it signs a release, refuses to sign above a severity threshold unless an explicit waiver is recorded, and writes the result (`scannedAt`, the threshold, and any waivers) into the signed entry. The host shows it in **Host updates**. An emergency that needs to pull a release back uses the existing rollout `abort`.

## Consequences

- An agent compromised through its socket can no longer start privileged containers or read other projects. Its worst case is recreating the server with an image the catalog signed.
- The proxy gains Compose's network calls and container rename, which only the new role allows. The pool role's tests must show they stay refused there.
- Release signing needs the commit, which `scripts/release/update-catalog.mjs` already knows. Older catalog entries without `sourceRevision` are refused once this ships, so the first release under it must be re-signed.
- Registries that drop attestation manifests (some mirrors flatten indexes) break admission. The mirror must keep the index, and the host reports `provenance_missing` with the registry name.

## Alternatives considered

- **cognia-docker-proxy unchanged, with a separate allowlist proxy (Tecnativa-style URL filter).** Rejected for the reason `crates/cognia-docker-proxy/src/lib.rs` gives: a URL prefix cannot tell a hardened container from a privileged one.
- **cosign keyless signatures checked against Sigstore.** Stronger identity, but the host would need Fulcio and Rekor reachability or a bundled trust root, which an offline or mirrored install does not have. Provenance inside the pinned index needs nothing beyond the registry the image already comes from. It can be added later without changing the decision.
- **Scanning on the host.** Rejected in §3.

## Open questions

1. Whether `docker compose up` on Compose v2.29+ needs any call outside §1's list. This must be measured against the proxy in a real run before the role is fixed.
2. Whether the macOS archive path should also carry `sourceRevision` and check the archive's build provenance. That would mean a separate attestation, since archives have no index.
