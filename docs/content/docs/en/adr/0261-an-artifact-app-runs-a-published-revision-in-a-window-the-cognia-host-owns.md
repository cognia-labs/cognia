---
title: "0261 — An Artifact App runs a published revision in a window the Cognia host owns"
description: "A saved HTML or React Artifact can be installed on the desktop as an Artifact App. It gets an OS entry with its own icon and its own window, and it keeps its data across updates. The app runs an immutable Publication of the source, created only when the user publishes. Its data lives in the account database under the Artifact's ID, and it reaches that data only through a narrow storage bridge. The Cognia host owns the window, the launch and the account check. The app stops when the account locks, the runtime target changes or the app is uninstalled. Deleting a source that is installed asks the user first."
---

# ADR 0261 — An Artifact App runs a published revision in a window the Cognia host owns

**Status:** Accepted — partially implemented (2026-12-13): the TypeScript side (publications, installs, app data and snapshots, the deletion guard, the settings section and the App menu) landed in `c3e4463e52`. The native side (§6: `crates/cognia-desktop-entries`, `crates/cognia-artifact-apps`, the app window) is being built, and installing stays off in every build until it exists (`lib/artifact-app/flag.ts`).
**Date:** 2026-11-26

**Related:**
- [ADR-0158](./0158-artifacts-and-canvas): Artifact sources, versions, Agent proposals and the preview runtime. This ADR adds publications next to them and changes none of it.
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds): §14 module ownership, ports and manifest contributions. The new `artifact-app` module follows it.
- [ADR-0196](./0196-a-library-crate-links-tauri-only-when-asked): Rust layering. The two new crates follow it.
- [ADR-0001](./0001-backup-schema-v3): portable backup. Publications and app data join it.
- [ADR-0251](./0251-sites-is-an-optional-app-published-through-the-users-cloudflare-account): Sites. It may later publish from the same Publication.

**Evidence:** plan `docs/plans/2026-11-25-artifact-desktop-apps.md` (rewritten after the 2026-11-26 grill). The code facts below were checked on `dev` at `17f84d2a9c`.

## Context

People ask the Agent for small tools, such as a to-do list, a tracker or a calculator, and get an HTML or React Artifact. To use one again, they have to reopen the conversation. A tool they rely on every day should open from the OS like any other app, keep its data, and keep improving when the Agent edits its source.

What exists today:

- Artifacts are rows in the account database (`lib/artifacts/dexie-bridge.ts`). The database is encrypted with the account content cipher. The key is held only in the main WebView's JS memory, and only one database and one cipher are active at a time (`lib/accounts/content-cipher.ts:282-299`, `lib/db/schema.ts:2518`). Each runtime target has its own database. Artifacts produced on a remote Host are not mirrored locally.
- Artifact IDs are global. `projectId` is optional, and a project only affects visibility (`stores/artifact/artifact-store.ts:527-563`).
- Interactive HTML runs in a `sandbox="allow-scripts"` frame with an opaque origin (`components/artifacts/artifact-preview.tsx:1139`) and `connect-src 'none'` (`lib/artifacts/preview-utils.ts:290`). In such a frame, `localStorage` and `indexedDB` throw. No Artifact prompt mentions persistence. The permission to run scripts is an in-memory grant that lasts as long as one preview mount (`lib/artifacts/interactive-grant.ts`).
- The main window's close button follows the `Ask` / `Tray` / `Quit` setting, and `Quit` ends the process (`src-tauri/src/window_behavior.rs:36-46`, the `CloseRequested` handler in `src-tauri/src/startup/shell.rs:207-239`).
- Deep links register `cognia` and `cn.cognia.app` (`src-tauri/tauri.conf.json:117-120`). The repository has no file association, shell link or AppUserModelID code anywhere.
- `artifacts` and `artifactVersions` are portable backup tables (`lib/data-governance/table-catalog.ts:499-500`). Account sync does not include them.
- `artifact_delete` is already a `consent: "ask"` tool (`lib/artifacts/module.ts:83`).

## Decision

### 1. The records, who owns them, and how the modules meet

- **Artifact source**: unchanged. It stays in the `artifact` module, with its ID, versions, Agent proposals and diff review.
- **Publication** (`artifactPublications`, owned by the `artifact` module): an immutable, user-confirmed snapshot of a source. It holds `publicationId`, `artifactId`, `sourceVersion`, `kind` (`html` | `react`), the executable content, `digest` (SHA-256 over a length-prefixed encoding of the manifest fields and content), `hostBuild` and `createdAt`. `hostBuild` is provenance for diagnostics and never gates anything. A publication belongs to the source, not to an install, so uninstalling and reinstalling keeps the history. Sites and sharing can later publish the same record. The `artifact` module's `api` exposes publish, read and retention.
- **Install** (`artifactAppInstalls`, owned by the new `artifact-app` module): one per source per device. It holds a random `installId`, `artifactId`, the current `publicationId`, `readyPublicationId` (the last publication that reached runtime ready on this device), a `fallbackPublicationId`, `state`, `operationGeneration`, the display name and the icon. It is device-local. Reinstalling creates a new `installId`.
- **App data** (`artifactAppData`, owned by `artifact-app`): keyed by `[artifactId, key]`, not by install, so a restored backup reconnects to a fresh install. Uninstalling clears it, and the user can export it first.
- **Data snapshot** (`artifactAppDataSnapshots`, owned by `artifact-app`): keyed by `[artifactId, publicationId]`. It holds the whole data set as it was before that publication first wrote (§3). It is deleted when its publication leaves retention.

The `artifact` module never imports `artifact-app`. Publishing goes through an `artifact` `api` entry that writes the publication and lets the caller add its own writes in the same Dexie transaction. That is how `artifact-app` moves the install pointer atomically. Deletion protection (§7) is a port, `artifact-installs`, that `artifact-app` provides. The `artifact` module, session cleanup and project cascades ask it through `requires: "artifact-installs?"`, and with no provider nothing is protected. The toolbar menu items and the combined review action arrive as `artifact-app` UI slot contributions. If the toolbar or the review has no canonical extension point yet, one is added.

None of these records, the storage protocol, the export file or the native receipt carries a format, ABI or schema version field. Only the current shape exists. If a host upgrade breaks an old publication, the launch handshake fails within its deadline, the app shows an error state, and the user can republish.

### 2. Publishing is explicit and takes effect at the next launch

Accepting an Agent proposal or editing the source never changes what the app runs. "Publish to desktop" shows the exact content and its difference from the running publication. The publish transaction checks the expected source digest and the previous pointer, writes the publication, and moves the install's pointer in one transaction. A concurrent change returns `source_changed` or `revision_conflict`. When the Artifact is installed, the Agent review offers "apply and publish to desktop", which performs both steps with one confirmation. Open windows keep the publication they launched with.

Retention keeps three publications: the current one, the last one that reached runtime ready (the fallback), and any held by a live run lease.

### 3. Rollback can take the data back too

Before a new publication's first write, the host snapshots the app data, one snapshot per retained publication (the quota is 1 MiB, so this is cheap). Rollback offers "code only" or "code and data as they were before the switch".

### 4. The app gets storage it can use, and the preview never touches real data

Inside the app frame, the trusted shell provides an async `cognia.storage.get/set/delete` and a synchronous `localStorage` shim. At bootstrap the shim preloads the whole data set (at most 1 MiB). Every write goes to the trusted shell at once. Quota is checked locally and raises `QuotaExceededError`. Prompts teach `cognia.storage` first.

In the chat or dock preview, the same surface is backed by an in-memory store that starts empty on every mount. When the Artifact is installed, the publish confirmation can trial-run the new content on a copy of the real data. The copy is never written back.

### 5. The host owns the window, the launch and the account check

- A fixed static route `/artifact-app` renders a minimal trusted shell (locale, theme, launch state) in windows labelled `artifact-app-<opaque-id>`, under their own narrow ACL. The window has no generic invoke, plugin commands, file, shell, HTTP, download or popup capability. On the web, on mobile or in a window with the wrong role, the route renders an unavailable state.
- The content runs in the shared built-in iframe runtime, extracted from `ArtifactPreview` (`sandbox="allow-scripts"`, opaque origin). It talks to the shell only through a dedicated `MessagePort` that the shell checks by source and frame generation.
- Data requests go shell → Rust (which resolves the scope from the window's run lease) → the main window's narrow data handler → back, with the lease re-checked on the way out. They must go through the main window because only the main WebView holds the account key. The payload never names an install, an account or a grant.
- Run leases live in Rust memory and bind `installId`, `publicationId`, the window label, the account session generation and the target. Each install has at most one window. A lease ends when the window is destroyed, the account locks or switches, the target changes, the app is uninstalled or the host exits.
- While any app window is open, closing the main window only hides it. It neither asks nor quits. If the process started from an app entry and the main window has never been shown, closing the last app window quits Cognia. Every other case keeps the existing close behaviour.

### 6. OS entries per platform, with full Dock identity left for later

- **macOS:** a minimal `.app` in `~/Applications/Cognia Apps/`, ad-hoc signed and created locally. It opens `cognia://artifact-app/<installId>` and exits. It appears in Launchpad and Spotlight and can be pinned to the app side of the Dock. While the app runs, the Dock shows Cognia's icon. An app shim with its own process and Dock identity is a separate later milestone.
- **Windows:** a Start-menu `.lnk` and the app window share a per-install AppUserModelID (`Cognia.App.<installId>`) with relaunch properties. The app then groups separately on the taskbar, shows its own icon and can be pinned.
- Both entries carry only a locator. Cold and warm launches, in-app Open and `cognia://artifact-app/<id>` go through one Rust parse, authorise and focus path. Repeated clicks focus the existing window.
- Rust is split by what it knows. `crates/cognia-desktop-entries` creates, verifies and removes managed OS entries, keeps their ownership receipts, and knows nothing about Artifacts. `crates/cognia-artifact-apps` holds the launch queue, the leases and the authorisation state machine; its commands sit behind `tauri-host`. `src-tauri` adds only the window builder, in the shape of `recorder_window`.
- macOS is the release gate. The Windows adapter ships implemented and unit-tested behind a flag that stays off until it passes on real hardware.
- The icon is a locally rendered letter or emoji tile, or an image the user uploads. `.icns` and `.ico` are generated locally.

### 7. Installed sources are protected

Manually deleting an Artifact, a session or a project that an install references first says the content is installed, and offers "uninstall too" or "cancel". Background cleanup skips installed sources. When an install references the Artifact, the existing `artifact_delete` approval says so. Approving uninstalls the app, then deletes the Artifact. If a source becomes unreachable some other way, the install enters a disabled state, its window closes, and the user can republish or remove it.

### 8. Only the standalone target installs apps

Installing is offered only in the standalone (local) runtime target. When the main window switches to another target, app windows close, and the entries offer to switch back. Opening a second database and cipher for apps was rejected, because it would break the single-cipher design.

### 9. Backup yes, sync no

Publications and app data join the portable backup and follow the artifacts domain in data transfer. After a restore they show as re-installable: the data is there, and the OS entry is created again on this machine. Installs, receipts and leases stay device-local. Account sync does not carry any of them.

### 10. The Agent knows what it is editing

The Artifact prompt always documents the storage surface. When the Agent edits an installed Artifact, an `artifact-app` `context` contribution states that it is installed and lists the current key names and value types. Values are never included, and the contribution passes the PII gate.

### 11. Eligibility, management and scope

Any saved HTML or React Artifact in the standalone target can be installed, with or without a project. Installs are managed from the `artifact-app` settings section (status, publication, rollback, entry repair, export, uninstall) and from the Artifact toolbar's More menu. The desktop menu entry opens that section. This ADR covers delivery stages S0–S4 of the plan. Native capabilities (notifications, shortcuts, tray, models, MCP, App Actions) and distribution (multi-file builds, sharing, update channels, cross-device delivery) each need their own ADR or plan.

## Consequences

- An Artifact App depends on Cognia. A cold launch boots the main WebView, hidden, before the app can read data. S0 measures that path and whether a hidden WebView is throttled while it serves data.
- The two platforms differ on purpose. Windows gets its own taskbar identity in the first release. macOS gets an app-list entry, but the Dock shows Cognia while the app runs.
- Four new account tables mean a Dexie version bump and governance entries. Publications, app data and data snapshots are portable. Installs are device-local.
- Deleting content is no longer always a single step: an installed source adds a choice. Every deletion path has to respect it, including session cleanup, project cascades and the Agent tool.
- A Cognia upgrade that breaks old publications shows up as launch failures, not as a refused load. The fallback publication and republishing are the recovery.

## Alternatives rejected

- **A `.cogniaapp` document with a file association (the plan's first draft).** It never appears in an app list, and it sits on the document side of the Dock.
- **A full app shim with its own Dock identity.** It is the right end state but costs too much for the first release. It is deferred, not dropped.
- **Publications owned by the install.** That loses history on reinstall and blocks sharing a publication.
- **Data keyed by install.** It orphans data after a restore.
- **Following the source automatically.** It would ship half-finished editor states. The combined review action removes most of the friction instead.
- **Code-only rollback.** It leaves an older publication reading data that a newer one rewrote.
- **Async-only storage.** Generated code that uses `localStorage` would throw in the opaque frame.
- **A preview that writes real data.** Draft code would corrupt the installed app.
- **Silently disabling the app when its source goes.** Users do not connect deleting a chat with losing their app.
- **Device-local data only.** A disk failure would lose it.
- **Installs from any target, or a second database handle.** These break the single active cipher.
- **Version fields.** Only the current shape exists.
- **One Rust crate.** It mixes generic OS-entry management with Artifact policy.
- **Requiring a project.** Artifact IDs are already global.

## Implementation record

Not started. The stages, acceptance and fault matrix are in the plan.
