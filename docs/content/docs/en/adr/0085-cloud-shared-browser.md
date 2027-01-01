---
title: ADR-0085 — Cloud/headless shared browser
description: "Add a persistent per-workspace runtime and a product-owned RemoteChromiumEngine while preserving the Tauri EmbeddedEngine. Agents act through structured snapshots and opaque refs; people observe and take over through a ticket-authenticated media gateway."
---

# ADR-0085 — Cloud/headless shared browser

**Status**: Accepted, experimental and default-off (2026-07-18)
**Builds on**: ADR-0055, ADR-0059, ADR-0065, ADR-0072, ADR-0073

## Context

The embedded Tauri browser gives desktop users a useful shared Agent/human surface, but it does not exist in cloud, mobile-companion, or headless deployments. The existing T2 runner is also the wrong lifetime: each external Agent is PID 1 of a disposable container, so a browser, dev server, and successive Agent processes cannot share one durable workspace boundary.

Importing Aiden/Lynx rooms, exposing Playwright/CDP, or treating Playwright MCP as the product backend would couple Cognia to another product's protocol and leak a privileged endpoint to clients.

## Decision

### Persistent workspace runtime

Add `WorkspaceRuntimeBackend` beside the existing `LocalProcessBackend`, `ContainerBackend`, and Kubernetes backend. A workspace is migrated only when listed in `COGNIA_WORKSPACE_RUNTIME_WORKSPACES`; all other workspaces retain the previous backend.

The new image pins Playwright/Chromium 1.61.1. Its Node supervisor becomes PID 1 after a root entrypoint fixes the mounted workspace/profile ownership, then runs as `pwuser`. It hosts multiple sequential or concurrent external-Agent children and the browser service. It receives exactly one workspace mount, no host filesystem, no privileged mode, and no raw Docker socket.

`cognia-server` locates a workspace runtime through a private URL template plus a per-runtime secret file. The private v1 protocol exposes health, control, Agent events, and latest-frame media. Runtime, Playwright, and CDP endpoints are never returned to a client.

A runtime's secret is the file in `COGNIA_WORKSPACE_RUNTIME_SECRET_DIR` named after its workspace id — the name the runtime container's entrypoint writes and a `--from-literal=<workspace-id>=…` Kubernetes Secret projects. `<workspace-id>.secret` is still read as a fallback.

### Development topology

One machine cannot satisfy that contract: `{workspace_id}` has to resolve in DNS, and the workspace id a client sends is a project id minted at run time, so nothing can pre-place its secret file. Development therefore addresses a single runtime directly through `COGNIA_WORKSPACE_RUNTIME_URL` plus a shared `COGNIA_WORKSPACE_RUNTIME_SECRET` — the same variable the runtime itself reads. The pair is accepted only when the URL names a loopback host: one URL and one secret mean every workspace shares a browser, which is the isolation the templated locator exists to provide.

`pnpm dev:web-headless` starts that runtime as a third local service and hands the Host the pair; `pnpm dev:workspace-runtime` starts it alone. The local `cognia-server` must be built with `--features workspace-runtime-exec`, which `terminal-host:prepare:headless` (the build step of `pnpm dev:headless`) does; the desktop's `terminal-host:prepare:dev` keeps the release feature set so it shares compiled units with `pnpm tauri:dev`. Chromium is not bundled: `pnpm exec playwright install chromium` is a prerequisite for opening a session, and its absence is reported as a startup hint rather than a failure.

### Browser session and engine contract

One parent chat session owns one `BrowserSession`; team child sessions reuse the parent's binding. A remote session owns one Playwright `BrowserContext`, up to eight pages, and one global active page. Named profiles are workspace-scoped and exclusive; ephemeral contexts are the default.

The existing `BrowserEngine` remains the model-facing contract and gains page, file, and download operations. `EmbeddedEngine` remains the desktop localhost default. `RemoteChromiumEngine` is a Companion-RPC adapter; the actual Playwright implementation lives inside WorkspaceRuntime. Existing `browser_*` names stay stable, with `browser_pages`, `browser_switch_page`, `browser_close_page`, `browser_set_files`, and `browser_downloads` added.

Snapshot refs are opaque. Runtime state binds each ref to `{browserSessionId, pageId, generation}` and rejects cross-page, cross-session, post-navigation, and post-restart use with `browser_stale_ref`. The shared injected DOM script preserves accessibility, layout, React component/source, and annotation signals across embedded and Playwright frame execution contexts.

### Gateway, media, and control

All public traffic terminates at `cognia-server`. A device/OIDC JWT may request a random 60-second, single-use stream ticket bound to account, device, and BrowserSession. The browser WebSocket accepts only that ticket; long-lived JWTs never appear in its URL.

Control uses a v1 JSON envelope. JPEG frames use a fixed 24-byte binary header carrying protocol, codec, sequence, size, timestamp, and payload length. WorkspaceRuntime keeps at most one unacknowledged CDP frame. The server acknowledges receipt immediately and stores only the latest frame in a watch channel, so slow viewers cannot accumulate a queue.

Many viewers may observe; one writer holds a server-authoritative epoch lease. Agent mutations receive at most 15 seconds. Human takeover increments the epoch immediately and invalidates the Agent's pending input. Human control expires after 30 seconds without input, with a five-second disconnect grace. Snapshot/console/network reads need no write lease.

### Security and lifecycle

Runtime loopback is allowed for the workspace dev server. Public top-level origins require a session or workspace grant. Other RFC1918, carrier-grade NAT, link-local, ULA, multicast, cloud metadata, and rebinding answers are always rejected. Granted DNS names are resolved, validated, and passed to Chromium as pinned host-resolver rules.

Uploads accept at most ten relative workspace paths, validate realpath/symlink containment, and cap each file at 100 MiB. Downloads enter a 0600 quarantine (250 MiB each, 1 GiB/session) and reach the workspace or chat only after explicit user action. Password, OTP, token, and secret fields are removed from snapshots and logs. Frames are not persisted; screenshots, traces, and recordings require an explicit user action.

The shipped quotas are three active BrowserSessions per workspace, eight pages and five viewers per session, 30 minutes idle, and eight hours absolute lifetime. Runtime crashes invalidate ephemeral sessions; a named profile may be restored into a new session.

The capability is hard-gated by `COGNIA_REMOTE_BROWSER_ENABLED=false` by default, the user's experimental setting, an installed runtime image, and a successful runtime health probe. Active sessions never migrate backend automatically.

## Consequences

- Desktop localhost remains zero-infrastructure and backward compatible.
- Cloud/mobile/headless gain the same structured Agent tools and a human-visible surface without receiving privileged endpoints.
- The persistent runtime is a larger, longer-lived isolation boundary and therefore needs explicit resource limits, image patching, health monitoring, and workspace-scoped rollout.
- Chromium is the only v1 producer. The gateway contract does not encode CDP, so a future WebRTC or non-Chromium producer can be added without changing client semantics.

## Rejected alternatives

- Copy Aiden/Lynx room and message protocols.
- Publish Playwright or raw CDP endpoints to clients.
- Use Playwright MCP as the product backend.
- Replace `EmbeddedEngine` or delete the existing disposable runner in the same release.
- Persist continuous frames, credentials, or browser traces by default.

## Addendum (2026-09-25) — deleting a named profile erases it

A named profile is a user-data directory on the workspace runtime. Settings
could create and select one but never delete it, and `deleteBrowserProfile`
only removed the client's row, which would have orphaned the directory.
`browser_profile_delete { workspaceId, profileId }` now reaches the runtime's
`browser.profile.delete` operation, which removes the directory. Both the
gateway (per account and workspace) and the runtime refuse while a session holds
the profile, and the runtime refuses any id that would resolve outside its
profiles root. The client deletes the runtime's copy before it removes the row.
If deletion is refused, the profile remains listed so the user can retry.

## Addendum (2026-11-20) — the runtime runs as uid 10001

The runtime ran as `pwuser`, and its root entrypoint handed `/workspace` to
that user on every start. In the T2 Compose stack `/workspace` is the
`default` subdirectory of the workspaces volume, which cognia-server and the
runners also write as uid 10001. After the runtime started, neither could
create files at the root of that workspace. The image now defines `cognia`
with uid and gid 10001 and `HOME=/home/cognia`. The entrypoint takes only the
workspace directory itself and the runtime's own profiles volume for that
user, then drops to it with `gosu`. `pnpm audit:deploy-suite` checks that
cognia-server, both Runner targets and this entrypoint run as the same uid.

## Addendum (2027-01-01) — the runtime drains, its journal admits gaps, and its errors say whose they are

**Stopping.** A runtime asked to stop refuses new work at once: control answers 503 `runtime_draining` with `retryable: true`, and `/v1/health` answers 503 with `status: "draining"`. Requests it had already accepted get five seconds to finish (two for the desktop's local runtime), then it closes the browser, the warm pool and the Agent processes. What ends or observes work stays available while it drains: Agent events, status and kill, browser cancel and session close. Liveness is not readiness: the Kubernetes liveness probe accepts the draining answer, readiness does not, and the grace period of both Compose and Kubernetes is 30 seconds.

**Events.** The journal keeps the newest events only. `GET /v1/events?after=N` now answers a `cursor` to continue from and, when events after `N` are gone, `gap: true`. The reader then reads the present state (pages and downloads) before it moves its cursor; a session that no longer exists is closed for its viewers. `sessionId` limits the answer, and the wait, to one session, so sessions no longer read each other's events. Three things cannot be read back after a gap: a picked element, an open file chooser and a submitted login.

**Errors.** Invalid input is 4xx, a busy resource is 409, draining is 503, and a failure inside the runtime is 500 `runtime_error`; each carries a stable `code`. The Host treats an answer without its payload, of another type or of another protocol version as `runtime_protocol_error`, never as an empty result.

The protocol stays at version 1, because each side still works with an older other side:

| Host | Runtime | Behaviour |
| --- | --- | --- |
| older | newer | No `sessionId` is sent, so the answer holds every session's events as before. `cursor` and `gap` are ignored: a gap passes unnoticed, as before. Every refusal still has its `code`. |
| newer | older | `sessionId` is ignored and the Host filters as before. Without `cursor` the newest event is the cursor, and a gap passes unnoticed. |
