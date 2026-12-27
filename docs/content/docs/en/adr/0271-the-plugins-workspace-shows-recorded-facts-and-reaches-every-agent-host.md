---
title: "0271 — The plugins workspace shows recorded facts and reaches every agent host"
description: "The plugins workspace drew charts from a store nothing read, lost its permission audit on reload, offered a Strict posture that changed nothing, kept credentials in plain config, loaded README images by URL and knew only Pi among agent hosts. This decision records calls and permission checks in Dexie, makes Strict and the credential store real, reads plugin media through a byte-checked desktop reader, sandboxes READMEs, folds six agent hosts into one read-only center and lets a cogpack carry their packages."
---

# ADR 0271 — The plugins workspace shows recorded facts and reaches every agent host

**Status:** Accepted, in progress (2026-12-18). The contracts, storage, desktop commands and the overview's media and README are built; the remaining workspace views follow the plan.
**Date:** 2026-12-18

**Related:**
- [ADR-0209](./0209-a-cogpack-pins-plugins-and-a-cogset-owns-what-runs): cogpacks and cogsets. A cogpack gains agent packages (§9) and the workspace scope of a plugin's settings edits the cogset bound to the workspace (§7). Amended.
- [ADR-0210](./0210-a-plugin-can-carry-a-pi-package): Pi stays the one agent host Cognia installs into and enables (§8).
- [ADR-0196](./0196-a-library-crate-links-tauri-only-when-asked): the new desktop commands live in crates: the media reader and the environment reader in `cognia-plugin-runtime`, the agent extension inventory in `cognia-agents`.
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds): module manifests (§14). The `chat` module exports its four media renderers to the plugins UI (§11).
- [ADR-0155](./0155-plugins-reach-the-host-through-one-door): the connection test is an ordinary manifest command (§7).
- [ADR-0126](./0126-plugin-subsystem-governance): the governance view reads the audit log and the Strict preview defined here (§4, §5).

**Evidence:** code read on `dev` at `367688cd1d`; the plan `docs/plans/2026-12-17-plugins-workspace-v2-redesign.md` and its clickable prototype.

## Context

### The Data tab had no data

`lib/plugin/utils/analytics.ts` kept a `PluginAnalyticsStore` in `localStorage`. Calls were written to it and no view read it back, so the tab had nothing true to chart. It was per device, unbounded and invisible to sync and backup.

### The audit lived in memory

The permission guard keeps its latest 1,000 decisions in an in-memory ring (`PermissionGuard.getAuditLog`). A reload emptied it, and there was no way to filter or export it.

### Strict was a label

The `strict` posture changed only the reason string of a denied request. `evaluateEgress` refuses a plugin that declares no domains under both postures, and the permission guard never read the posture. The settings hint described a difference that did not exist: it said a plugin without an allowlist keeps unrestricted egress under `balanced`.

### Credentials sat in plain config

A `configSchema` property marked `secret: true` was documented as stored in the OS keyring. In fact it was saved with the rest of the plugin's config (`lib/plugin/core/config-secrets.ts`), so it reached Dexie, backups and every copy of the config. There was no way to point a field at an environment variable or to check a key before saving it.

### Media loaded by URL

The overview showed manifest `screenshots` as images by URL. The desktop CSP admits images only from `'self'`, `data:` and `blob:`, and the app registers no asset protocol, so packaged images failed there. README images loaded straight from third parties when the page opened, and relative README links and images pointed nowhere. The manifest had no way to declare video or audio.

### One agent host

The agent packages pane handled Pi only (`lib/pi-packages/`). Claude Code, Codex CLI, Gemini CLI, OpenCode and Cursor keep their own extension packages, which can overlap with Pi's and with each other, and Cognia could not see them. `lib/plugin/convert` already knew those hosts as conversion ecosystems.

## Decision

### 1. Plugin media goes through a byte-checked desktop reader

`PluginManifest.media` lists the overview gallery: `{ type: "image" | "video" | "audio", src, poster?, caption?, alt?, theme? }`. `src` and `poster` are packaged relative paths or HTTPS URLs. `screenshots` stays as the simple image-only form, and the gallery shows both, media first, deduplicated by path (`collectPluginGalleryItems`, `lib/plugin/utils/manifest-media.ts`). Unsafe schemes are dropped. Captions are capped at 200 characters and the gallery at 24 items.

On the desktop no plugin media loads by URL:

- **Packaged files** are read by `plugin_read_media_entry`. It uses the same no-follow containment as `plugin_read_entry_base64`, under the plugin root the runtime state names, not the one the caller claims.
- **Remote files** are fetched by `plugin_fetch_remote_media` through the pinned public HTTPS sender in `cognia-net`. Every hop is HTTPS and is checked against private, loopback, link-local and unique-local ranges before it is contacted. A fetch follows at most 3 redirects and sends no cookies, no `Referer` and a generic user agent. The URL is at most 4,096 bytes.
- **Content is admitted by its bytes,** never by its name or a server's `Content-Type`. A closed set of image, video and audio formats is accepted. SVG is the one text format: it is refused when it carries script, event handlers, embedded HTML or entity declarations, and it is only ever shown through `<img>`.
- **Size caps:** 8 MiB for an image, 32 MiB for video or audio.
- **Delivery:** bytes come back as base64 and are shown through `blob:` URLs. The CSP gains `media-src 'self' blob:` and nothing else.

A remote item is never fetched until the person asks. The overview draws a placeholder that names the host, with "Load once" and "Open in browser", so opening a plugin's page pings no third party. Errors carry a stable code (`PluginMediaError`), and retry is offered only when it can help. The web build, which has no reader, uses the plain URL. The renderer side is `readPluginMedia` / `fetchRemoteMedia` (`lib/plugin/bridge/plugin-media.ts`) and `usePluginMedia`.

Images join the chat lightbox through `MessageImageCollectionProvider`. Video and audio use the chat's `VideoBlock` and `AudioBlock`.

### 2. A README is untrusted unless it is built in

The README renders through `MarkdownRenderer` with `untrusted` set for every plugin that is not built in. A notice says so. Mermaid stays on, math stays off, and the reading rhythm is `document`. The README sits in the page's own scroll: there is no inner scroller.

`MarkdownRenderer` gains `documentAssets: { renderMedia, resolveHref? }`:

- **Images** in the document go to `renderMedia`, which sends them through §1's pipeline. A relative image resolves inside the plugin root on the desktop, or against the repository's raw files for a marketplace entry.
- **Relative links** resolve through `resolveHref` to the repository's file view.
- **Resolution never climbs** above the repository root, and segments are encoded (`lib/plugin/utils/readme-assets.ts`).
- **`documentAssetUrlTransform`** (`components/chat/markdown/rendering-policy.ts`) applies the rewrite before the renderer's own URL policy, which still has the last word.

### 3. Telemetry is hourly rollups in Dexie

`pluginTelemetry` (Dexie v281) holds one row per plugin, epoch hour, channel and name. The channel is `tool`, `api` or `command`. Each row counts calls and failures, keeps a latency histogram over fixed bounds plus an overflow bucket, and keeps the error code of the hour's last failure.

- **Writes:** the recorder batches deltas and merges them into the row, so concurrent writers in the same hour add up instead of overwriting each other. It flushes on a timer and when the page is hidden.
- **Retention:** rows older than 30 days are pruned at most once a day. Uninstalling a plugin with its data removes its rows.
- **Reads:** the Data tab reads only these rows, through `usePluginTelemetry(id, range)`, plus live sources (rate-limit buckets, the storage estimate, scheduled-run health).
- **Recommendations:** `rankPluginRecommendations` reads the same rows (§10).

`PluginAnalyticsStore` and its `localStorage` key are deleted. A command counts once per run on whichever path ran it: a manifest command where the plugin's `onCommand` handles it, and a command the plugin registered itself (`ctx.commands`, a shortcut, a VS Code extension command) at the contract registry, through `observeCommandExecutions`. A quick action or tray item that names a command or a slash line is counted where that target runs (its registry entry is marked `forwards`), so one click is one call; one with an inline `run` is counted as itself. A run a guard denied is not counted, and a command another one runs counts as its own run.

### 4. The permission audit is persisted and exportable

Every guard decision (`check`, `grant`, `deny`, `revoke`, `request`) is written twice:

- to the in-memory ring, which stays the instant view;
- to `pluginAuditLog` (Dexie v281), in batches and when the page is hidden.

Rows are encrypted at rest when the account database is. They are kept for 90 days, up to 50,000 rows. `queryPluginAuditLog` and `countPluginAuditLog` filter by plugin, permission, action and time. `exportPluginAuditLog` writes CSV or JSON. When a read fails, the log answers from the ring and says so. Uninstalling a plugin with its data removes its rows.

### 5. Strict means something

- **Permissions:** under `strict`, every permission a plugin declared that would run silently confirms each call instead, unless the person saved an `allow` decision for it (`PermissionGuard.getEffectiveDefaultTier`, `isPostureConfirmed`). The guard reads the posture on every check.
- **Network:** under `strict`, the explicit wildcard `allowedDomains: ["*"]` (and a `*` rule) admits nothing. The person can still add named domains in the plugin's allowlist editor (§7), and those are admitted.

  The posture is applied once, to the effective allowlist that every gate reads: `ctx.network`, the Rust egress gate, the webview CSP and promoted host tools. A posture change pushes the result to the native gate again and offers to reload plugins whose CSP is fixed at load. A plugin that declares no domains stays refused under both postures, as before.
- **Preview:** before turning Strict on, the governance view shows what changes, computed from declarations and saved decisions rather than live guards, so plugins that are installed but not loaded count too (`computeStrictPostureImpact`). It lists the permissions that would start to confirm and the plugins whose wildcard egress would stop.
- **Copy:** the settings hint is corrected to say exactly this.

**Rate limits** become editable per bucket key. A key's limit applies to every plugin's bucket for that key, so the quotas are edited in Governance rather than on a plugin's page. The person's overrides live in plugin policy storage (`cognia.plugins.rate-limits`). Each plugin's live buckets are observable (`snapshot`, `subscribe`) for its Data tab.

### 6. The workspace layout

- **Header:** the page header follows `FeaturePageHeader`'s slot order: refresh, then actions (Check updates with a pending count, the Cogset switcher with its member count), then the primary Install menu.
- **Devtools:** pinned at the foot of the navigation, with the Cognia CLI status on a second line. The CLI chip leaves the header.
- **Library:** rows show a key icon with the permission count, amber when one is sensitive.
- **Overview:** the facts column is sticky beside the reading column once the detail pane is wide enough.

### 7. A plugin's settings: two scopes, credentials, connection test, tools and domains

**Scopes.** A plugin's settings have a global scope and, when the open workspace is bound to a cogset that includes the plugin, a workspace scope that edits that cogset's config for the plugin (`getPluginConfigScopes`, `savePluginConfig`, `resetPluginConfigField`):

- An empty workspace config inherits the global one again.
- A global save while a cogset is applied writes through to it, and the result says which cogset.
- Expected failures carry a stable `PluginSettingsError` code.

**Credentials.** A `secret: true` value is a credential:

- On the desktop the host keeps it in the OS keychain (namespace `plugin-config`, keyed by account, plugin and field) through the existing secret store. The saved config holds only the stand-in `$KEYCHAIN`. That stand-in is all that Dexie, sync, backups, cogsets and cogpacks ever see.
- A plaintext secret found in a saved config moves on first read or save.
- Builds without a keychain (web, mobile, the CLI) keep it in the saved config, and the settings page says so.
- The plugin reads the real value through `ctx.config` and `ctx.configuration` as before.

**Environment references.** A value may be `$ENV:NAME`, meaning an environment variable of the Cognia process:

- It resolves only where the person typed it. The settings save records the path and name in `PluginRow.userOverrides`. A manifest default, a value the plugin wrote or an imported config stays a literal until the person approves it, so a plugin cannot choose which variables it reads.
- It resolves on the desktop, through `plugin_config_read_env`, which answers only for the portable names it is given, at most 64 per call, and never lists the environment. It also resolves in the CLI.
- It never resolves in a browser, on a phone or on a headless multi-user Host, whose environment belongs to its operator.
- On macOS an app opened from the Finder inherits launchd's environment, not a login shell's. The settings page shows an unset variable as unset rather than guessing at a shell.

**Connection test.** `PluginManifest.configTest: { command, timeoutMs? }` names one of the plugin's own commands. Settings runs it with the unsaved values in `PluginCommandContext.configCandidate`: secrets the person did not retype are read back, and their `$ENV` references are resolved. The command runs under an abort signal (default 15 s, 1–120 s). A handler answers `payload.ok`. A thrown error is a failure, and finishing without objecting counts as passed. The command must not persist the candidate (`testPluginConfig`).

**Tools.** Each agent tool shows its estimated context cost: the local token estimate of its name, description and input schema. Each tool can be switched off. A switched-off tool stays registered, but the agent tool list leaves it out and the dispatcher refuses it, from the next turn on. The setting is stored as `userOverrides.disabledTools` (`getPluginCapabilityBudget`, `setPluginToolEnabled`).

**Domains.** The person can add domains to a plugin's declared allowlist or remove declared ones (`getPluginNetworkAllowlist`, `updatePluginNetworkAllowlist`). Entries are normalized: a host, a URL whose host is taken, or `*`. Ports, inner wildcards and malformed names are refused. Removing every domain denies all egress. A webview CSP and a Node plugin's scope are fixed at load, so the result says when a reload is needed.

`PluginRow.userOverrides` is not indexed, so it needs no schema bump. Plugin discovery now carries host-owned row fields forward instead of rewriting them on every launch.

### 8. Six agent hosts, one read-only center

The center lists Pi, Claude Code, Codex CLI, Gemini CLI, OpenCode and Cursor (`AGENT_PACKAGE_HOSTS`). Host ids are the plugin-conversion ecosystem ids, so no mapping table is needed.

- **Pi** keeps its own model and is the only host Cognia installs into, updates and enables.
- **The other five** are inventoried by `agent_extension_inventory(projectRoot)` (`crates/cognia-agents/src/extension_inventory/`). It reads each host's user and project settings files where the host keeps them, honours each host's home-directory override, and writes nothing. Cursor is read from local files only.

For those five the center offers what reading allows:

- **Budget:** one context budget across hosts (`computeAgentHostsBudget`).
- **Conflicts:** the same package on several hosts, and overlapping capabilities within a host (`detectHostConflicts`).
- **Conversion:** a fidelity assessment and conversion through `lib/plugin/convert` (`assessHostPackage`).
- **Install outside Cognia:** the host's own command, to copy (`hostNativeCommand`).

Installing or enabling on those hosts stays with the hosts: they own their settings files, and a second writer would race them.

### 9. A cogpack carries agent packages

`CogpackManifest` gains `agentPackages[]`:

- **Fields:** each entry has `host`, `name`, `version?`, `scope` (`user` or `project`) and `source` (`{ kind, spec, marketplace? }`).
- **Reproducible sources only:** an entry is exported only when its source can be fetched again. A local path is not exported.
- **Version:** `COGPACK_SCHEMA_VERSION` becomes 2. An export writes the lowest schema that holds its content, so a pack without agent packages stays schema 1 and older builds still open it. Import reads 1 and 2 and refuses anything else (`COGPACK_READABLE_SCHEMA_VERSIONS`).
- **Members:** a cogpack may carry plugins, agent packages or both. An empty one is still refused. An agent-only pack must not create a cogset on import, because activating an empty cogset would turn every plugin off; the install record therefore stands without a cogset for such a pack.
- **Import plan:** Pi entries install through the Pi mutation path into the workspace the import names (`workspaceRoot`). Entries for other hosts are listed as manual steps with their native command.
- **Names:** the format keeps its name. No type or UI string says "v2".

The update diff and the transfer install read agent packages too.

### 10. Discover searches every source

- **Search:** across built-in, workspace, featured and every configured marketplace source.
- **Favorites (built):** a star on every Discover card and on the detail. A favorite is keyed by its source and plugin id, because two sources can publish the same id, and is stored per account (`plugin-marketplace-store`), so it neither follows an account switch nor outlives the account.
  - The favorites view composes with the search, the source and the ranking.
  - A favorite keeps its name, description and author. When its source stops listing it, or the source is removed, it stays in the view marked unavailable until the person removes it. A source that cannot be reached is reported as such, not as gone.
  - The registry and Open VSX answer in pages, so the view asks them for the exact plugins it cannot find on the page. It asks only while it is open.
- **Recommendations (built):** `rankPluginRecommendations` over the last 30 days of telemetry (§3), on this device. Nothing it reads or derives is sent.
  - An installed plugin counts as used often from 5 tool or command runs. Its own `ctx.*` calls do not count, because background work makes them too. Its runs count toward each capability it declares.
  - Candidates are the registry entries the page already holds. GitHub catalogs and Open VSX list no capabilities, so nothing from them is recommended. Workspace signals are not used.
  - Each one says why: the capability it shares, the used plugin that has it, and how often that plugin ran.
  - Installed plugins, plugins this platform cannot run, and plugins marked "Not interested" are left out. "Not interested" is kept per account and can be undone from the message or later from the strip.
  - Without usage there is no strip, only the featured one. Ties are ordered by plugin id.
- **Catalog shelf:** a GitHub `marketplace.json` catalog gains a `cogpacks` array, `{ name, description?, version?, url, sha256, publisherKey }`. `url` is repository-relative or HTTPS, `sha256` pins the file's bytes, and `publisherKey` is the key the cogpack's signature must verify against (ADR-0209). Discover shows those cogpacks on a shelf and installs them through the normal cogpack import, which refuses a mismatch.
- **Recommended source:** `cognia-labs/cognia-plugins@marketplace`. The branch holds the built packages and their catalog, because a GitHub install runs no build and refuses a plugin whose entry is TypeScript source. The repository's release job writes it. Discover offers it in one click while no source is saved; nothing is fetched before that click.
- **Registry:** optional. A build names one with `NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL`; without it, Discover offers neither the registry source nor its rankings, and nothing is requested.
- **Updates from GitHub:** a plugin installed from a GitHub repository is compared with the version that repository's saved catalogs list, and installs through the same staged transaction as a registry update. GitHub packages are unsigned, so automatic updates offer them and never install them. A plugin no saved catalog lists cannot be checked.
- **Unreadable sources:** Discover names each GitHub source it could not read and why, and does not show the empty state in that case.
- **Discover home:** the search on `/discover` covers every category there and the catalogs of the saved sources. It looks only through catalogs this session already holds, because typing must not spend GitHub's hourly request limit. A source not read yet is named with a button that reads it, and a category or source that failed is named with its reason. The registry and Open VSX are searched on the Plugins page only.

### 11. Module boundaries

`components/chat/renderers/{image-block,video-block,audio-block,message-image-collection}.tsx` join the `chat` module's `api` in `scripts/gates/module-ownership.json`, so the plugins UI reuses the chat lightbox and players instead of copying them.

## Considered options

- **Keep the `localStorage` analytics store and draw from it.** Rejected: it is per device, unbounded and outside sync and backup, and nothing read it.
- **Register an asset protocol for plugin files.** Rejected: it widens the CSP for every page and still admits content by name. A reader that checks bytes keeps the CSP at `blob:`.
- **Load README and gallery media automatically.** Rejected: opening a plugin's page would contact third parties.
- **Install and enable on all six hosts.** Rejected: each host owns its settings files and its own update flow. Read, compare, convert and hand over the host's command.
- **A separate agent-pack format.** Rejected: a second package type for one more member list. A cogpack grows a field and keeps reading the old schema.
- **Strict only for permissions.** Rejected: the posture would still promise network hardening it does not do. Refusing wildcard egress is the one network rule `balanced` does not already enforce.
- **Secrets only through `ctx.configuration.getSecret`.** Rejected: every existing plugin reads its config through `ctx.config`. The keychain stand-in keeps that path and still keeps the value out of every copy.

## Consequences

- **`packages/plugin-contract` changes:** `PluginManifest.media`, `PluginManifest.configTest`, `PluginCommandContext.configCandidate`, `PluginUserOverrides`, the `$KEYCHAIN` / `$ENV:` reference strings in config validation, cogpack schema 2, `AGENT_PACKAGE_HOSTS` and the command registry's `observeCommandExecutions`. The authoring-kit pin is invalidated and is rebuilt with the next cognia-plugins release, which also carries the catalog's `cogpacks` array.
- **Dexie v281** adds `pluginTelemetry` and `pluginAuditLog`, both in the data-governance catalog.
- **New desktop commands:** `plugin_read_media_entry`, `plugin_fetch_remote_media`, `plugin_config_read_env` and `agent_extension_inventory`. They are client-local and listed in the command catalog, and a headless Host refuses them.
- **The packaged CSP** gains `media-src 'self' blob:`.
- **Two module baselines rose** by two edges each, with recorded exceptions under `scripts/gates/baseline-exceptions/`.
- **Phasing** is in `docs/plans/2026-12-17-plugins-workspace-v2-redesign.md`.
