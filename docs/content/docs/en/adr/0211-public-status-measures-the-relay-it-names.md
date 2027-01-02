---
title: "0211 — The public status page measures the relay it names"
description: "The public `/status` page measures the official hosted relay (`signaling.cognia.cn`) through protocol probes. Health, an authenticated two-peer signaling round trip and the explicit data lane are recorded in immutable minute slots by a separate `cognia-status` Worker with D1. Missing evidence is unknown, never 100 %. Availability and coverage are reported together. Observer health is separate from service health. Operator controls govern incidents and maintenance. Atom/RSS and double-opt-in email provide updates under the applicable operator and consent controls. One contract module (`lib/status/`) is shared by the page, Worker, external Node probe and operator CLI."
---

# ADR 0211 — The public status page measures the relay it names

**Status:** Accepted
**Date:** 2026-10-02
**Related:** [ADR-0170](./0170-cognia-relay-and-connectivity-center) (relay and connectivity center), [ADR-0021](./0021-webrtc-datachannel-wan-transport) (WebRTC/WAN transport), [ADR-0037](./0037-public-share-links) (public standalone Worker pattern), [ADR-0092](./0092-official-website-workspace) (static public sites)
**Plan:** [`docs/plans/2026-10-02-signaling-public-status-implementation.md`](https://github.com/cognia-labs/cognia-services/blob/main/docs/plans/2026-10-02-signaling-public-status-implementation.md)

## Context

`/status` shipped as a designed page over deterministic preview data: five fictional
service categories, three invented regions and sample incidents. `calculateUptime([])`
returned 100 and an empty component list derived "operational". Meanwhile the one
public service users actually depend on from outside their LAN, the signaling
rendezvous and relay at `signaling.cognia.cn`, had no history at all. Its `/healthz`
is static liveness; it does not prove that two peers can authenticate into a room or
that the `lane: "data"` relay carries bytes intact.

## Decision

### 1. Measure what users use, through the route they use

Three components with stable IDs: `signalingHttp` (health body is a Cognia relay of
the expected protocol), `signalingAuth` (two fresh synthetic P-256 identities
authenticate into a fresh room through challenge-bound proofs, see each other, and
exchange a signal plus acknowledgement) and `relayData` (≈1 KiB payload on the
explicit data lane in both directions, byte-equal, then ping/pong). If auth fails,
data is `unknown` with `dependency_failed`, never a separately observed failure.
Probes use no accounts, user rooms or device keys, stay under 1 MiB per room and
always close their sockets. Simulated Origin profiles (`web`, `ios`, `android`)
send exact Origin headers and are labelled as simulation, not device evidence.

The shared synthetic-room helpers live in the signaling test seam
(`services/signaling-server/worker/tests/synthetic-room.mjs`) and the protocol run
in a portable core (`services/status-server/probe/src/core`) that both the
Cloudflare Cron observer and the external Node probe bundle.

### 2. A separate Worker owns monitoring

`cognia-status` (Worker + D1 + the status-only static export) is never on the relay's
admission path. It fetches the relay's public route (`global_fetch_strictly_public`).
An external Node probe on a non-Cloudflare host signs observations with per-probe
HMAC keys and also serves an independent read-only mirror. Until such a host exists,
the Cron observer is the registry's reference and the page says "single observer".

### 3. Unknown is a value, and availability is counted

Every expected reference minute has exactly one `pass`, `fail` or `unknown` per
component. Availability is `pass / (pass + fail)` from summed counts. Coverage is
`observed / expected` and is always shown beside it. No observation means a null
availability and a `no_data` cell. Maintenance exclusions are reported separately
from raw counts. Evidence goes stale after 180 s (900 s for 300 s profiles), and the
snapshot itself goes stale after 180 s in the browser, calibrated by server time.
Overall status uses the worst failing component. If no component fails, any
unknown component makes the overall status unknown. Observer health (`healthy | limited | degraded | unknown`) is published
separately and never becomes an outage.

### 4. One contract, many bundles

`lib/status/{contract,derive,validate,signing,config}.ts` is a leaf: no `@/`, React,
Dexie or Node built-ins. The page, the Worker, the probe and the CLI import it by
relative path, so they cannot drift. Schema version 1 is frozen. An unsupported
version renders "unavailable", never a preview. Fixtures (`fixtures.ts`) exist only
for tests and stories.

### 5. Writes are scoped

Probe ingestion is HMAC-signed over method, exact path, timestamp, run ID and body
digest, with a ±120 s window. A run is immutable: an exact replay is a no-op and a
conflicting replay is 409. Runs older than 10 minutes are refused. The first
observation of a minute wins. Operator writes require a Cloudflare Access JWT
validated inside the Worker (issuer, audience, signature, expiry, allowlisted email)
and use operation IDs and revision CAS. Subscriptions are double opt-in with hashed,
purpose-scoped tokens carried in URL fragments. GET never changes consent. Addresses
are stored only as an HMAC index plus AES-GCM ciphertext.

### 6. Jobs are leased and fenced

Aggregation, delivery and retention take separate D1 leases with monotonic fences,
and every committing statement checks the fence. Rollups are rebuilt from dirty hours
whose marks clear only if their sequence did not move.

### 7. The page reaches its Worker as an artifact

Amended 2026-12-30 ([ADR-0284](./0284-a-version-check-names-the-failure-it-prevents)):
the deploy in cognia-services checked this repository out at a pinned commit and built
the whole app to get one page. Now this repository builds the page. A workflow started
by hand (`.github/workflows/status-site.yml`) adds the archive to the `status-site`
branch, in a folder named by its SHA-256, and prints a pin with the source commit, the
address and the digest.

cognia-services commits that pin. Its deploy downloads the archive and refuses it when
the digest differs, when a file named in the archive's own manifest is missing or
changed, or when the archive holds any other file. The mirror takes the same archive. A
published archive is never replaced, so going back means pinning the previous digest.

The switch needs one published archive. Until cognia-services pins one, its deploy
keeps building the page from the app commit in `integrations/cognia-next.json`.

## Consequences

- The page can show red, grey and "no data", and will. That is the point.
- With one observer, a Cloudflare-wide failure takes the page and its witness down
  together; the external probe and mirror are the planned remedy, delivered as code
  and deployment manifests (`services/status-server/probe/deploy/`).
- Mail uses Cloudflare Email Sending, which requires Workers Paid and has neither an
  idempotency key nor a bounce webhook. Ambiguous sends are `uncertain` and need an
  audited operator retry. Suppression comes from `E_RECIPIENT_SUPPRESSED`.
- A Cron minute issues about 50–70 D1 statements; `src/budget.test.ts` bounds it. The
  service is sized for Workers Paid.
- Settings → Connectivity links to the public page and says it covers the official
  relay only; a self-hosted relay is never shown as "officially green".

## Verification

- Contract: `pnpm test -- lib/status lib/signaling/relay-health.test.ts`.
- Worker, probe and CLI: `pnpm -C services/status-server/{worker,probe,admin} test`.
- Live protocol evidence: `pnpm -C services/status-server/probe test:live`.
- Static distribution: `node scripts/build/build-status-site.mjs` after `pnpm build`.
- Artifact: `node --test scripts/ci/publish-status-site.test.mjs`.

## 2027-01-01 verification boundaries

The HTTP check uses `/signaling/healthz` on shared domains. Each protocol run
creates a fresh room and relay budget. The v1 data check measures JSON echo.
The release smoke in `scripts/smoke/signaling-client.ts` separately verifies
mutual binary negotiation, two-way application delivery and JSON fallback.
