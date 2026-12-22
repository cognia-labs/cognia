---
title: "0245 — A paired device is granted workspaces, not a Host"
description: "Besides the Owner invitation for a person's own devices, a Host can issue a restricted invitation that starts with no access. A restricted device is granted per workspace: read files, write files, read session history. The Host resolves each workspace from its own trusted roots, so a requester's paths or allowedRoots never widen a grant. Running an agent, a terminal or a browser stays a Host-level grant unless the Host can enforce a sandbox on that workspace. Host management keeps its own name and is never relabelled as a workspace grant."
---

# ADR 0245 — A paired device is granted workspaces, not a Host

**Status:** Accepted (Implemented 2026-11-29)
**Date:** 2026-10-31
**Related:** [ADR-0143](./0143-device-console) (device console, unknown is not offline), [ADR-0149](./0149-a-person-is-not-a-device) (person, device, membership), [ADR-0172](./0172-remote-access-is-verified-not-assumed) (verified reachability), [ADR-0182](./0182-a-project-names-the-image-it-runs-in) and [ADR-0183](./0183-the-agent-is-brought-to-the-image) (sandboxed execution), [ADR-0222](./0222-a-conversations-files-are-a-view-and-sharing-them-is-a-grant) (file-share grants), [ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so) (revocation is not stop)

## Context

Pairing and device lifecycle are solid: an invitation is a hashed, single-use secret with a 300 s or 600 s TTL; revocation is terminal; a revoked device id or key cannot re-enrol (`crates/cognia-companion-security/src/security_store.rs`). Authorization is not fine-grained:

- **Every invitation mints an Owner.** `register_owner_device` inserts `role = 'owner'` with default grants including `host.admin`, `terminal.open`, `process.spawn` and `secret.manage`. Pairing is full access.
- **Grants are per device.** `capability_grants` is `(tenant, device, capability)` with no root. `Control` bundles `agent.run`, `workspace.read`, `workspace.write`, `git.write` and `workflow.run`.
- **Per-root grants exist elsewhere.** External Bridge grants roots by `WorkspaceRoot.id` per MCP caller (`lib/external-bridge/workspace/grants.ts`); file-share grants (ADR-0222) cover WebDAV, SFTP and collaboration members. Neither applies to paired devices.
- **Containment trusted the requester.** The remote `write_text_file_confined` and `ensure_dir_confined` arms took `allowedRoots` from the RPC arguments, and a `..` after a not-yet-existing component passed the ancestor check and escaped on write. Both are fixed alongside this ADR (Host roots bound the request; unresolved traversal is refused before any directory is created).
- **Direct-path identity is weaker than relay.** The relay path verifies the Host signing key from the QR code. The direct path pins TLS only on Capacitor native; elsewhere `serverFingerprint` is dropped, and the post-pairing fingerprint check compares the invitation's own `fp`, not the certificate seen on the wire.

The primary scenario is one person's devices (a laptop delegating to a desktop or an always-on box). Multi-person Hosts reuse the organization membership model (ADR-0149), not this ADR.

## Decision

1. **Two invitations.** The Owner invitation stays for a person's own devices and keeps today's grants; it remains the default pairing mode (re-confirmed 2026-12-05). A restricted invitation enrols a device with no workspace grants and no Host management. "Pairing does not grant everything" is the restricted invitation's meaning, and the console says which kind a device holds.

   **The class is a standing constraint, and changes in one place.** No write that edits a device's capabilities may hand a restricted device a Host-level one (the store refuses it, and re-confirms on open). The only way a restricted device becomes a Host-level device is the class change `companion_device_promote` (store `promote_restricted_device`): an explicit console action behind the biometric guard, with the consequences spelled out first, answered by the desktop's own IPC and by the host-admin RPC arm (`approval: interactive`, so a paired owner device mints an admin lease for the click). The device takes what an Owner invitation would have given it — role `owner` and the Owner default grant set — without pairing again; its workspace grants end; the change is audited as `device.class_changed` with both classes, and it advances the device's authorization revision and closes its streams so it reconnects under its new authority. There is no demotion: a device that should be restricted again is revoked and paired with a restricted invitation.

2. **Workspace grants.** A grant is `(device, workspaceId, capabilities)` with capabilities drawn from `files.read`, `files.write` and `sessions.read`. `workspaceId` names a Host workspace (a registered desktop project root, or a directory under a headless Host's spawn-policy workspaces root). It is listed, granted, revoked and audited from the device console. No grant means no access.

3. **The Host resolves paths.** Every file, session or execution request names a `workspaceId`, and the Host resolves it to a canonical root from its own trusted source: the desktop registry or the headless spawn policy. Requester paths and `allowedRoots` can narrow, never widen. Containment canonicalizes the deepest existing ancestor, refuses unresolved `..`/`.` traversal before creating anything, re-checks after creating directories, and refuses a symlinked final component. Windows prefixes are compared only on canonical forms.

4. **Execution is not scoped by file tools.** `agent.run`, terminal and browser access stay Host-level grants. A workspace-scoped `agent.run` exists only when the Host advertises an enforceable sandbox for that workspace (ADR-0182/0183), and such a run never falls back to an unsandboxed spawn. The grant UI states this: with shell access, file-tool limits do not confine directory access. (Amended 2026-12-22: a device may also be let into a single terminal session for a limited time, [ADR-0274](./0274-a-terminal-is-shared-one-session-at-a-time-and-the-share-ends).)

5. **Host management keeps its name.** Owner and admin capabilities (`host.admin`, `secret.manage`, lifecycle actions) are shown as Host management. They are never presented as, or migrated into, workspace grants, and existing Owner devices keep them.

6. **Changes re-check.** A grant change or revocation takes effect for the next operation, and closes the device's live streams. A workspace grant may be temporary: an optional expiry (at most a year), past which the checks refuse it at once; the Host's security-store maintenance (every minute, on desktop and headless Hosts) revokes it at its expiry, audits `workspace_grant.expired` and closes the device's streams. The console picks the term when granting, shows the time left, and renews a grant for its own term. Queued tasks and pending interrupts re-check at dispatch or decision time (ADR-0244 decision 7); in-flight runs follow the ADR-0244 stop path.

7. **Identity is verified on every path.** A direct-path pairing pins the Host's SPKI on every client that can (desktop through its own TLS stack, Capacitor native), compares the pin against the certificate on the wire before the invitation is spent, and refuses a mismatch. The pairing room closes when the invitation is redeemed, not only at expiry.

## Consequences

- Restricted devices are useful for reading and editing files and history on a workspace. Running agents there needs either Host-level trust or a sandboxed workspace. This is deliberate: anything weaker would claim a boundary that a shell crosses.
- New records and wire fields: invitation kind, the `workspace_grants` table on the Host, and `workspaceId` on file and session requests. Old clients that send raw paths are refused for restricted devices.
- Remote `@file` references in the composer use `files.read` on a granted workspace.

## Not done

- Org-wide or cross-person delegation (ADR-0149's membership owns that).
- A per-workspace browser profile.
- Grants on git or workflow operations beyond what `files.write` and Host-level `agent.run` already cover.

## Alternatives considered

- **Every pairing starts with nothing.** It matches "pairing grants nothing", but it adds a step to a person's own devices, the dominant case. The restricted invitation covers the other case.
- **Soft workspace scoping for agents, with a warning.** Rejected: it claims a confinement that a shell defeats.

## Implementation status (2026-12-13)

- **Storage & enrollment**: `SecurityStore` migration `workspace-grants-adr0245-v1`
  adds `workspace_grants`, `owner_invitations.invitation_kind` (`owner` | `restricted`),
  and `devices.restricted`. Redeeming a restricted invitation registers the device
  with `role = 'member'`, `restricted = 1`, and zero `capability_grants`.
- **Enforcement**: a workspace grant authorizes a closed list of commands,
  `WorkspaceCapability::for_command` in `cognia-companion-security`: the
  workspace file reads (`fs_list_workspace_dir*`, `fs_read_workspace_file*`,
  `fs_search*_workspace`, `fs_stat_workspace_file`) for `files.read`, and the
  workspace file writes (`fs_write_workspace_file`, create, copy, rename, trash,
  restore, delete) for `files.write`. It never stands in for the command's
  catalog capability (`workspace.read` / `workspace.write`), which covers far
  more than files. `remote_execution.rs` applies it only to a request that
  names a `workspaceId` and no `root`; anything else from a restricted device is
  refused with `403 missing_workspace_grant`. The file commands then take the
  root the Host holds for that id (`workspace_root_for_id` over
  `GitWorkspaceSource`: the desktop registry or the headless policy), never one
  the requester sent. The upload commands are not on the list: their handles
  are bound to neither a device nor a workspace.
- **Workspace history**. A `sessions.read` grant admits only `session_list`
  and `message_get_by_session` with a `workspaceId`. Every page checks the
  current directory grant before and after consulting the connected brain
  or desktop. The private `workspace_history_read` bridge binds the active
  local account and registered root. A disconnected or older brain cannot
  serve a scoped page through the global history or SQLite fallback.
  The project, primary root or explicit local execution root, and session
  must match. A headless policy path must select a single project. The
  member visibility filter applies to titles and text. Archived, shared,
  connector, handoff and embedded conversations, other execution roots,
  tools, media, attachments, and message metadata stay out of the response.
  `pageSize` and `pageToken` use the ordinary companion paging contract.
  Discovery exposes only the root id, display name and grant names.
- **Upgrade and revocation**. A Host implementing workspace history marks
  these grant records with `historyScope: "workspace-text-v1"`. Previously
  dormant records need a fresh grant. A restricted device reads history
  in `/devices/granted-workspaces` without persisting it locally. While
  viewing history the app checks discovery on return and every 30 seconds
  in the foreground. A withdrawn grant closes the view on refresh. No
  history grant opens the global event stream, file commands or mutations.
- **RPC & UI**: Added `host.admin` commands
  `companion_create_restricted_invitation`, `companion_workspace_grants_list`,
  `companion_workspace_grant_set`, and `companion_workspace_grant_revoke`,
  wired to `PairInvitationBlock` (restricted zero-grant switch) and
  `WorkspaceGrantsSection` in `/devices` (with an explicit warning that
  Host-level shell/agent grants bypass file-tool limits unless confined by a
  container sandbox). The section picks the workspace from the Host's own list
  (its project roots on the desktop, `git_workspace_list` from a paired owner
  device), so a grant can only name an id the Host resolves.
- **A restricted device's own access**: it may call two commands without a
  grant (`RESTRICTED_DEVICE_OPEN_COMMANDS`): `fs_workspace_roots`, its
  discovery, and `host_feature_manifest`, which reports the device's own
  grants (an empty list). For a restricted device the Host answers discovery
  with no roots and `grantedWorkspaces` (id, name, grants in effect), never a
  path. The device catalog admits those commands and each workspace file or history
  command whose grant the device holds on some workspace, so the catalog
  still lists exactly what dispatch would run. The event stream stays closed
  to it: its socket ticket needs `host.observe`. A `files.write` grant is the
  owner's standing approval for those writes: the device cannot mint the
  interactive admin lease (`host_admin_lease_issue` needs `host.admin`), so
  `authorize_approval` accepts a write the grant covers and re-reads the grant
  each time. The client names a granted workspace as the root
  `cognia-workspace:<id>` (`lib/files/granted-workspace.ts`), which
  `workspace-fs` sends as `workspaceId`. `/devices/granted-workspaces` lists the
  grants and browses one workspace: read and edit with a version check, plus
  new file or folder, rename, and Trash with undo, as the grants allow. `/devices`
  links to it.
- **Boot**: a restricted device boots on its manifest alone. A manifest that
  lists the device's Host grants as empty is what the client reads as holding
  no Host capability (`hostGrantsNothing` in
  `lib/runtime/operation-availability.ts`). The web and phone boots then skip
  host-state, the event stream, sync-down and every installer after it
  (capability report, remote step server, push), and take the connection
  state from the RPC plane alone (`grantScopedConnectionState`), so the device
  comes online with no retry loop. Every surface that needs the Host reports
  `requires-grant` with the reason `no-host-grants` and leaves the
  navigation; what runs in the client and `/devices` stay, and the
  unavailable page links to `/devices/granted-workspaces`.
