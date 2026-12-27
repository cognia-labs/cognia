# CONTEXT — Mobile App & Settings

Domain language and load-bearing decisions for the Capacitor mobile shell and its
settings surface. Keep this glossary stable; flag any usage that conflicts with it.

## Glossary

### Mobile runtime mode

The phone runs in exactly one of two modes (persisted as `AppSettings.mobileRuntimeMode`,
device-local, never synced):

- **Standalone (BYOK)** — the phone is self-sufficient with no paired desktop. Chat
  runs _in the webview_ via `lib/ai/chat/standalone-engine.ts`. Settings are written
  to the local Dexie `settings` row / `providerSettings` and consumed locally.
- **Paired (companion)** — the phone is a remote client of a Tauri desktop. Chat and
  agent work execute on the desktop sidecar; the phone pulls per-table deltas
  (`lib/sync/companion-sync.ts`) and pushes setting edits via the companion
  `app_settings_update` RPC.

### Standalone engine capability boundary _(load-bearing — verified 2026-06-28)_

`standalone-engine.ts` is a plain AI SDK `streamText` call. It consumes **only**
`sendOptions.model` and the composed **system prompt**. It does **NOT** run tools,
MCP, an agent loop, permission modes, `autoMode`, `toolFilter`, or thinking budget.
=> Any "agent-ish" setting exposed on a _standalone_ phone has no consumer today and
would be dead UI unless the engine is first extended to a real agent loop.

### Mobile settings surface

The `/me` route (NOT desktop `/settings`) is the phone's settings center: a data-driven
iOS-style list (`components/mobile/me/me-entries.ts`) of 24+ `/me/*` sub-pages, with
search, favorites (long-press pin), and 6 groups (account / appearance / connection /
automation / data / about). Some sub-pages embed the shared desktop section component
(e.g. `/me/appearance` → `<AppearanceSection/>`); others are mobile-native pages.

### Cross-platform setting sync (asymmetric) _(verified 2026-06-28)_

- Desktop → phone mirrors **19** keys (`CROSS_PLATFORM_SETTING_KEYS` in
  `lib/sync/handlers/app-settings.ts`): includes the agent fields autoMode,
  permissionMode, defaultSystemPrompt, defaultMaxThinkingTokens, bareMode,
  debugMode, briefMode.
- Phone → desktop allows **~36** keys (`APP_SETTINGS_MOBILE_ALLOWED_KEYS` in
  `crates/cognia-companion-rpc/src/rpc.rs`): appearance, webrtc, tts, search, model
  default, conversation, sidebar/pins, telemetry, mic — all non-credential
  preference fields. Enforced server-side (400 on a disallowed key) with
  OpenAPI spec-parity + Rust unit tests.
- **The precise asymmetry**: the agent fields (autoMode, permissionMode,
  defaultSystemPrompt, defaultMaxThinkingTokens, bareMode/debugMode/briefMode)
  sync DOWN but are NOT in the write allowlist — the phone sees them but cannot
  edit them back. Enabling D2's paired remote-edit = add these to the Rust
  allowlist + OpenAPI + tests.
- **Hard security boundary (keep)**: apiKey, apiBaseUrl, provider config,
  sidecarPath, transport keys are asserted _non-writable_ from mobile by Rust
  tests. BYOK provider keys on mobile are device-local (`/me/providers`), never
  synced, never remotely writable.

### Multi-agent work _(ADR-0252)_

**Room**:
A conversation with more than two participants, whose members speak in the transcript. Its UI name is 群聊 / group chat (ADR-0270).
_Avoid_: team, 团队 (for the room itself), IM group (the chat on an IM platform that a room may bind to)

**Squad**:
An executor with a lead, teammates, a task board and a review; a conversation hands work to it and sees one message.
_Avoid_: Agent Team, team, 代理团队 (for the executor)

**Delegation**:
The commitment behind asynchronous work: one card, one owner, outliving any single engine attempt.
_Avoid_: using "delegation" for routing rules, fusion steps or a Squad's internal hand-offs

**Child run**:
A run started on behalf of another run, linked to it by `parentRunId`.
_Avoid_: subagent run, background task (for the run itself), team delegation record

### Multi-user Host _(ADR-0149, ADR-0253)_

**Host**:
The process that runs chats, agents and sync for the devices paired with it: the desktop app or a headless `cognia-server`. In multi-tenant mode (`COGNIA_DEPLOYMENT_MODE`) one Host serves several members, each in their own partition.
_Avoid_: server (for the Host; the collaboration server is a separate service), desktop (when any Host is meant)

**Person**:
A human being: a `User` with a `usr_` id. A person has many devices and may belong to several organizations.
_Avoid_: account (ADR-0149 froze its four meanings), user (for a device or a local profile), device (for the person behind it)

**Member**:
A person who holds a role in an organization (owner, admin or member) or in a workspace (maintainer, member or viewer). On a multi-tenant Host, a member is a person whose devices reach the Host through their partition, not as the operator. "Member" is also the lowest organization role; say "org member role" when the role is meant.
_Avoid_: tenant (for the person), guest (for someone with only a session or workspace role and no organization membership)

**Standing**:
What the collaboration server says a person currently is in an organization: a member with a role, not a member, in a suspended organization, or unresolved (the server could not be asked). A Host learns it from one authority, cached or fresh, and from the standing-change stream; every partition effect answers to it.
_Avoid_: permission (standing is the input; actions are derived from it)

**Partition**:
Everything a multi-tenant Host keeps for one person: a data root encrypted under that person's key, a brain process, a personal sandbox workspace, usage ledger rows and the sessions that person owns. A purge removes all of it.
_Avoid_: tenant (for the partition), account (for its data root)

**Principal**:
Who an authenticated request acts as. On a Host: a paired device, which acts for the person it is bound to (ES256 + DPoP); a person brain, which acts for one partition (a `person-brain` token); or the service plane (the internal service credential). Each check names the principals it accepts; a person brain never passes a check that accepts the service.
_Avoid_: user (for the principal), "the principal is the device" (a device acts for its person)

**Tenant**:
The unit a deployment isolates and accounts for: an organization. A multi-tenant Host is one where several members, possibly of several organizations, share the Host; a tenant principal is any principal that is not the operator.
_Avoid_: tenant (for a person or a partition), `tnt_` (the legacy Logto id; organizations are `org_`)

**Grant**:
A permission held by a named holder. A device grant (control, agent control, terminal, SSH files) is given by the Host owner to one paired device. A collaboration grant is a short-lived HMAC-signed bearer that the collaboration server mints and verifies itself; for a few minutes it proves which person, with which role, the bearer is in one organization. Org and workspace actions (`execution.request`, `host.global-surfaces`) are derived from roles and never stored. On a client, an absent grant list means unknown and an empty one means the device holds none.
_Avoid_: role (roles are ladders; actions and grants come from them)

**Operator**:
Whoever runs the deployment. The operator installs and configures the Host and the collaboration server, sets rollout policy, sets organization credentials, suspends organizations and purges persons. The operator acts through operator subcommands (`cognia-server persons`, `org-credentials`, `devices`; `cognia-collab-server rollout`, `org`), the operator database role or the service plane, never through an organization role or a browser. On a single-user Host, the Host owner is the operator.
_Avoid_: admin and owner (organization roles), user (for the operator)

### Artifact Apps _(ADR-0261)_

**Artifact App**:
A saved Artifact installed on this machine, opened from its own OS entry in its own window. It runs a publication and keeps its data across publications.
_Avoid_: desktop app (that is Cognia Desktop itself), Workflow App, MCP App, A2UI app (separate surfaces)

**Publication**:
An immutable snapshot of an Artifact source that the user chose to publish. It belongs to the source, not to any install.
_Avoid_: revision, version (those name the source's edit history), release

**Install**:
The record that one Artifact is an Artifact App on one device: its OS entry, its window and the publication it currently runs. Uninstalling removes the Install and the app's data, never the source or its publications.
_Avoid_: installation instance (in English), app (for the record itself)

### Team files _(ADR-0262)_

**Team files**:
The files an organization workspace keeps on the collaboration server: paths whose versions outlive the Host that uploaded them. In Files they are one location per workspace.
_Avoid_: drive, cloud drive, team drive, team space (the personal sync space of ADR-0215 is another thing)

**Location**:
Where a Files list comes from: this device's library, or one workspace's team files. Views such as Mine or Shared with me apply inside one location.
_Avoid_: source (the Files column naming a file's conversation), backend (the implementation behind a location)

**Version**:
The immutable bytes one upload put at a team-file path. A new upload to the same path adds a version and never changes an old one.
_Avoid_: revision, publication (an Artifact App term), snapshot (a share-link term)

**Pinned version**:
A version that a run input names explicitly. Retention never prunes it while something still names it.
_Avoid_: locked version, latest (a pin names one version, not whatever is current)

**Object**:
Bytes the collaboration server stores once and that shared-chat attachments, Host file-request results and team-file versions refer to. Each referring record keeps its own visibility.
_Avoid_: blob, attachment (for the stored bytes themselves)

**Live share**:
A member reading the current files of an online Host through the collaboration server. Nothing persists once the Host is gone. Saving to team files makes a persistent copy.
_Avoid_: share link (a public snapshot link, ADR-0037), team files (for live access)

### File work _(ADR-0267)_

**File tabs**:
The dock tabs where a conversation's files are worked, each with one job: Workspace, Conversation changes, Source Control, Conversation files, Project and Pro IDE.
_Avoid_: side panel (the dock is a multi-tab browser, ADR-0214), Files (the `/files` page)

**Workspace tab**:
The conversation's workspace on disk: every root as a top-level node of one tree, opening files in the editor or the preview.
_Avoid_: Files, explorer

**Conversation changes**:
What the agent did in this conversation, from the task-workspace ledger: this turn, a chosen turn, or the whole conversation as one net diff.
_Avoid_: Agent changes (the repository-level changeset view in `/source-control`, ADR-0227), Review

**Diff source**:
What a change tab compares. In Conversation changes it is a turn or the whole conversation; in Source Control it is uncommitted, staged, a commit or a branch.
_Avoid_: scope (in UI copy)

**Conversation files**:
What this conversation received and produced: its uploads, its artifacts and their shares. Disk lives in the Workspace tab.
_Avoid_: attachments (one kind of upload), artifacts tab (retired)

**Revert**:
Undoing an agent turn's changes through the ledger, by turn, file or hunk.
_Avoid_: discard (throwing away uncommitted working-tree changes through git, whoever made them; Source Control only), checkpoint (the removed SDK mechanism)

**Re-apply**:
Applying a reverted turn, file or hunk again, through the same three-way merge.
_Avoid_: redo (in UI copy)

**Restore to here**:
Going back to a message from the message menu, either conversation only or conversation and files. It reverts every later turn's files when chosen.
_Avoid_: rewind, checkpoint

**Discard changes**:
Throwing away uncommitted working-tree changes through git, whoever made them. It is offered only in Source Control.
_Avoid_: revert, undo

**Turn record**:
The record that a turn changed files: its ledger patch set plus the code-adoption row the turn card reads. A run without one cannot be reverted.
_Avoid_: checkpoint

**Open in**:
Opening a file at a line in an editor outside the dock. That is a local editor when the workspace is on this machine; otherwise it is the Host's code-server in the Pro IDE tab or a Remote-SSH link.
_Avoid_: reveal (showing the file in the system file manager)

**Review comment**:
A comment on lines of a diff or file, staged as a composer chip that carries the code. The composer is the batch: sending the message sends every staged comment.
_Avoid_: PR review (comments published to GitHub), review queue

### Home and shell _(ADR-0270)_

**Conversation**:
A thread between a person and the assistant, direct or in a group chat; the UI calls it 对话.
_Avoid_: chat, 聊天, session, 会话 (in UI copy; a terminal, browser or sign-in session keeps its name)

**Cold start**:
An app launch or a page reload, the only time the home lands on the welcome.
_Avoid_: launch (for returning to `/` from another page)

**Welcome**:
The new-conversation surface a cold start lands on: greeting, context bar, composer and starter suggestions. Its choices belong to the conversation it starts.
_Avoid_: home dashboard, empty state (for the cold-start surface)

**Icon rail**:
The always-visible column of destinations, holding the only desktop workspace switcher.
_Avoid_: guild rail, nav sidebar (in UI copy)

**Conversation sidebar**:
The column beside the icon rail that lists the current workspace's conversations and group chats as one tree.
_Avoid_: channel list, rail (in UI copy)

**Live band**:
The sections above Pinned that lift the conversations that need you or are working, and return them to their place afterwards.
_Avoid_: status grouping, attention list

**Needs you**:
A conversation waiting on a person: a tool approval, an Agent question or elicitation, or a run that ended in error.
_Avoid_: attention (the wider status-bar set), unread (a finished reply not yet seen)

**Snooze**:
Taking a conversation out of the live band until a chosen time.
_Avoid_: mute (silencing a group chat's notifications)

**Engine**:
The runtime that runs a conversation's turns: Claude Code, Codex or the built-in one.
_Avoid_: agent runtime, 代理运行时, 运行时 (in UI copy)

### Desktop pet _(ADR-0273)_

**Pet**:
The desktop companion: one Agent the person picked, drawn on the desktop by a skin, with one pet conversation; the UI calls it 桌宠.
_Avoid_: companion, 伴侣 (Companion names paired devices and the Browser Companion), buddy, avatar

**Pet conversation**:
The one long-lived conversation with the current pet, pinned at the top of the conversation sidebar and shown in the pet card.
_Avoid_: pet chat, pet transcript, talk

**Pet figure**:
The pet's animated body on the desktop, in its own window, drawn by the pet's skin; the UI calls it 立绘.
_Avoid_: sprite (a skin format), overlay, avatar

**Pet card**:
The glass window beside the pet figure that shows the pet conversation, its composer and the activity tray.
_Avoid_: popup, mini chat, quick chat

**Activity tray**:
The list in the pet card of work that needs you, is unread or is working, across conversations, Squads, workflows and scheduled tasks.
_Avoid_: task list, live band (the sidebar's version)

**Pet push**:
A message the pet starts on its own in the pet conversation: a greeting, an interest brief or a schedule reminder.
_Avoid_: proactive speech, idle chatter, bubble

**Delivery**:
A message that a plugin, a workflow or another conversation's Agent puts into the pet conversation verbatim, labelled with its source.
_Avoid_: pet say, notification

**Watch list**:
The topics the person confirmed the pet may search for interest briefs.
_Avoid_: interests (what memory merely suggests), subscriptions

**Do not disturb**:
A pause, for a chosen time, of pet pushes, deliveries and the pet figure's motion.
_Avoid_: focus mode, quiet hours

**Quiet hours**:
The nightly window in which only schedule reminders may push.
_Avoid_: do not disturb, snooze

### Plugin processes _(ADR-0277)_

**Persistent process**:
A long-lived local process that the Host runs for a plugin, such as a dev server, a database or a file watcher.
_Avoid_: service (an external service a plugin connects to), managed process (every OS process in the process list), background job (a command that finishes)

**Process declaration**:
The entry in a plugin's manifest that describes one persistent process: program, arguments, ports and when it counts as ready.

**Process scope**:
Whether every workspace directory gets its own process (`workspace`) or the whole installation shares one (`app`).

**Instance**:
One running or ended persistent process of an account, plugin, declaration, scope directory and key.

**Key**:
The value of one declared parameter that separates several instances in the same scope, for example one per device.

**Handover**:
The passage of running persistent processes from an app that restarts or is updated to the app that starts next. An ordinary quit is none: it stops them.

## Decisions

- **D1 — Parity target: both modes equal, standalone (BYOK) is the main line.**
  Mobile settings aim for full parity, not a simplified subset.

- **D2 — Agent-ish settings are mode-gated (resolves the D1 tension).**
  Agent Runtime / tool filter / MCP / permission modes / slash commands are exposed
  only in **paired** mode, where they remote-edit the desktop sidecar (real backend).
  In **standalone** mode they are hidden/disabled (no consumer — no dead UI).
  "Extend the standalone engine to a real agent loop so BYOK can run tools/MCP" is a
  SEPARATE future initiative, not part of the settings effort.

- **D3 — Build strategy: hybrid, default reuse.** Pure settings-store-driven desktop
  sections embed directly into a `/me/*` `SubPageShell` (as `/me/appearance` already
  does). Complex sections with Tauri-only tabs (e.g. agent-runtime's sidecar/SDK tabs)
  are reused but gate those tabs out by platform/mode. Avoid full mobile-native rewrites
  (duplication + drift + double test burden).

- **D4 — `permissionMode` remote-write is gated.** Adding `permissionMode` to the write
  allowlist is allowed, but a remote write (especially an escalation toward
  `bypassPermissions`/`acceptEdits`) must pass the existing `biometricRequiredFor` /
  companion `can_control` gate — not a bare preference write. Benign bucket-1 fields
  (autoMode, defaultSystemPrompt, defaultMaxThinkingTokens, bareMode/debugMode/briefMode)
  write normally.

- **D5 — Coverage: buckets 1+2+3 (full), bucket 4 stays excluded.** Bucket 3 (absent
  desktop sections) ships wave-by-wave, one section per PR, each user-confirmed.

- **D6 — Bucket-3 desktop-bound sections are read-only on mobile.** Slash Commands,
  Network, Hooks, Agent Teams write to filesystem / OS / Rust lifecycle that a phone
  cannot replicate → ship read-only / partial views + "manage on desktop" guidance.

- **D7 — Phone→desktop setting propagation goes through `useSettingsPatch()`, not a
  global `save()` rewire.** The canonical hook (`hooks/use-settings-patch.ts`) does
  `save(patch)` + `enqueue(app_settings_update)`. Sync-down writes via `db.settings.put`
  (never `save()`), so centralizing in `save()` would be echo-free but rewrites 6 test
  files; the hook DRYs the existing per-page pattern at zero test cost. Consequence:
  edits made through _embedded_ desktop sections (`/me/appearance`, `/me/ocr`, which call
  `save()` directly) stay device-local on the phone — acceptable for presentation prefs;
  desktop→phone sync still flows. Revisit only if a shared pref must round-trip up.
