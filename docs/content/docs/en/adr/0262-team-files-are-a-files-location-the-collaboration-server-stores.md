---
title: "0262 — Team files are a Files location the collaboration server stores"
description: "Each organization workspace gets team files: paths with immutable versions, kept by the collaboration server so they outlive the Host that uploaded them. They appear in Files as one more location, not as a separate product. One object layer in the collaboration server stores team files, shared-chat attachments and Host file-request results, with resumable chunked uploads and whole-file SHA-256 checks. Bytes always pass through the service, which keeps the bucket private. `cognia-agent files` addresses locations such as `team:<workspace>/<path>` and signs in with a device code or a scoped access token. Agents get team-files tools whose writes count as outbound, and a run can take a pinned version as input that the target Host fetches and verifies before the agent starts."
---

# ADR 0262 — Team files are a Files location the collaboration server stores

**Status:** Accepted, implemented (2026-12-13) behind the default-off `team-files` rollout feature; acceptance on real networks and a real bucket (plan S7) is still open.
**Date:** 2026-11-26

**Related:**
- [ADR-0223](./0223-files-is-a-space-you-manage): Files as locations × views. Team files is a new kind of location. The views keep their meaning inside it.
- [ADR-0222](./0222-a-conversations-files-are-a-view-and-sharing-them-is-a-grant): live sharing through the collaboration server. It stays. Team files hold the persistent copies.
- [ADR-0149](./0149-a-person-is-not-a-device): organizations, workspaces, roles and collaboration grants. Team-file permissions come from workspace roles.
- [ADR-0239](./0239-an-outbound-action-is-authorized-by-the-request): outbound authorization. Agent writes to team files are outbound actions.
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds): §14 module ownership. The new `team-files` module follows it.
- [ADR-0215](./0215-one-person-one-encrypted-sync-space-many-writable-hosts): the personal encrypted sync space. Its large-file phase serves a different audience and is unaffected.

**Evidence:** plan `docs/plans/2026-11-26-team-files.md`, and the audit `docs/evidence/2026-11-20-cross-host-artifact-drive-gap-audit.md`. This ADR replaces phase 2 of `docs/plans/2026-11-20-cross-host-artifact-handoff-implementation.md`. The code facts below were checked on `dev` at `d32cf3671a`.

## Context

Work moves between machines: a desktop Host, a temporary or cloud Runner, a headless Host. A file that one run produced has to stay readable by the workspace after the Host that produced it goes offline. People and scripts need to list, upload, download and read such files from wherever they are.

What exists today:

- **Files is a view over one library.** Files (ADR-0223) is built from locations × views, with folders, a trash and client-side version history. The page mounts exactly one backend: this device's database, or a paired Host's library over `files_library_*` (`hooks/files-library/files-backend.tsx`).
- **Live sharing does not outlive the Host.** Members read a Host's files through the collaboration server, which only relays them. An unclaimed request waits 120 s, an answer's bytes are kept 15 minutes, and a Host counts as online for 60 s after it was last seen (`crates/cognia-collab-server/src/session_files.rs:64-73`).
- **The service keeps only shared-chat attachments.** Their storage is `object_store` over a local directory or S3. Each object is buffered whole in memory, and the cap is 50 MiB (`chat_api.rs:38`, `chat_attachment_store.rs`). Host file-request results use the same store under another prefix. A shared message's event is appended and broadcast before its attachment is committed (audit F06).
- **The deployment cannot use every S3-compatible store.** The S3 configuration forces path-style requests whenever an endpoint is set (`chat_attachment_store.rs:45-46`), so stores that accept only virtual-hosted requests fail. The Compose file runs `collab-server` with no object-store settings and no volume.
- **The CLI can already reach the service.** `cognia-agent` signs a person in with Logto, using PKCE and a loopback callback, and exchanges that token for 300-second collaboration grants (`api.rs:51`). Today `cognia-agent files <action>` is the derived Host RPC group for `files_library_*`.
- **Agents have no reach beyond their Host.** A run has no tool that can reach files outside the Host it runs on.

## Decision

### 1. Team files is a Files location, not a separate product

Each organization workspace has one set of team files. Files lists **Team files · ‹workspace›** in its location sidebar. Selecting it mounts a collaboration backend behind the same `FilesBackend` contract. The verbs, the transfer center, the preview, version history and the trash UI are shared, but the server holds the authority.

Views stay inside the location, as ADR-0223 combines any location with any view. In team files, *Mine* means files I uploaded, *Shared with me* lists files and folders explicitly granted to me across the organization (amended 2026-12-02; workspace-internal filtering by other uploaders remains available separately), and *AI generated* means files an agent tool uploaded. Cross-folder server-side search covers the active workspace or all accessible team spaces and plugs into ⌘K global search (amended 2026-12-02). Desktop and web are read-write. The phone is read-only.

### 2. Persistent folders and paths with immutable versions

A team file is an entry at a path in a workspace, linked to its parent persistent folder (`team_file_folders`, amended 2026-12-02). Folders have stable ids, revisions, case-insensitive uniqueness, trash batches (allowing whole-folder restore), and optional restriction flags, while normalized paths remain the wire-compatible address for CLI `team:<workspace>/<path>` and path-based APIs. Each upload to that path creates a new immutable version. The server owns the version's id, byte length, SHA-256 and media type, and records the uploader and the source Host, session and run. Renaming or moving an entry or folder changes metadata only, and its versions and resource grants stay attached to its id.

Every write states the version it was based on. If the current version differs, the server answers with a conflict. Creating an entry at a path that already exists is also a conflict — both *Save to team files* and regular/drag-drop uploads prompt on conflict (upload as new version with `baseVersionId`, keep both, or skip, with batch apply; amended 2026-12-02). `--force` in the CLI overrides a conflict. Deleting an entry or folder moves it to the trash for 30 days, after which it is purged.

Amended 2027-01-01:
- **One deletion is one batch.** Deleting a folder puts the folder, its subfolders and their files into the trash under one batch id. Restoring that folder, or deleting it permanently, touches its own batch and nothing else, so two deletions of the same path stay apart, and something deleted on its own earlier stays in the trash by itself. A permanently deleted folder that still holds an item of another deletion is kept as an unlisted row (`purged_at`, migration 0043), because where the item was decides who may see it; the sweeper removes the row once nothing is inside.
- **A folder counts when it is empty.** A file cannot take the path of an empty folder. A folder moved by path merges with the folder it meets, empty or not, and takes its spelling. Changing a folder by its id and restoring one are refused where a folder already is. A file in the way refuses all three and is named. A folder change writes every path in one statement per table, and either all of it happens or none.
- **Listings name what they showed.** A listing answers a `snapshot`, and a client hands it back as `since` to ask whether anything is different. It covers the workspace's change sequence, the caller's capability and the grants in force, so it changes when a temporary grant ends, without a write.
- **Organization search pages by workspace, kind and path** as separate keys. Its cursor is opaque, and one the server did not make is refused (422).

Each workspace sets its own retention: keep the last N versions, keep versions for N days, or keep all. The default keeps the last 20. Automatic pruning never removes a pinned version, meaning one that a run input still names.

### 3. Permissions follow workspace roles, with restricted folders and explicit grants

Workspace roles remain the baseline:

- **Viewer:** reads non-restricted folders and entries.
- **Member:** uploads, renames, moves, trashes, restores, and directly shares non-restricted resources they can write.
- **Maintainer:** manages workspace settings (quota, retention, tokens, activity audit), purges, empties the trash, toggles folder restriction, manages grants on restricted folders, and reviews access requests.

Amended 2026-12-02:
- **Restricted folders (`team_file_folders.restricted`):** A Maintainer may mark a persistent folder as restricted. Inside a restricted folder subtree, workspace Viewer/Member inheritance stops; only Workspace Maintainers and people with an active explicit grant (`team_file_grants`) at or below the deepest restricted ancestor may list, search, read, download, upload, or pin under it (including through Agent tools, run inputs, and scoped access tokens).
- **Direct recipient grants (`team_file_grants`):** A file or folder may be shared directly with an organization member (`read` or `write`, with optional expiry), even outside workspace membership, surfacing in their *Shared with me* inbox.
- **Access requests (`team_file_access_requests`):** An organization member lacking access to a restricted folder or resource may submit a request with a reason; a Maintainer approves or denies it with atomic grant creation and audit logging.
- **Requests have one place (2026-12-22):** Files → Team files opens a requests window. Maintainers see every pending request of the workspaces they maintain and decide each with a permission, an expiry and a note; everyone sees the state of the requests they sent. The share dialog keeps its own row for the resource it is about, and a restricted folder's banner shows an earlier request instead of offering a second one.
- **What a person may do is asked, not guessed (2026-12-22):** `GET …/team-files/access?resourceKind=&resourceId=` answers the caller's effective access to one file or folder, whether they may share it, whether they may manage its grants, and the restricted folder it is in. The share dialog offers only that. An older server answers 404, which means unknown: the write itself is then refused or not.
- **Archived and retired workspaces (2027-01-01):** They refuse every change to team files (409 `workspace_archived` / `workspace_retired`): deleting, restoring and permanently deleting, sharing and asking for access as much as uploading and moving. Revoking a grant or a token, unpinning, denying a request, abandoning an upload and the sweepers still work. Turning the `team-files` rollout off is another rule: it stops new content and leaves deletion available.
- **Settings & audit surface:** Workspace quota, retention, access tokens, and workspace-scoped file activity audit live in the dedicated Team Files Settings section, with direct navigation from each Team Files workspace header.

The organization's file-sharing policy (`org_file_sharing_policies`) also governs team files: whether they are enabled, and their size cap. Every request re-checks the caller's standing, including inside commit transactions.

### 4. One object layer in the collaboration server

The service gets one object layer. It covers:

- upload sessions in 16 MiB chunks, each with its own SHA-256, resumable by part;
- a whole-file SHA-256 check before commit;
- streaming reads with HTTP `Range`;
- quota accounting and orphan collection.

On S3 it uses `object_store`'s `MultipartStore`. The local backend writes parts to files. The default file limit is 2 GiB, and a deployment can change it.

Three kinds of record reference objects: shared-chat attachments, Host file-request results and team-file versions. Each kind keeps its own visibility: an attachment is visible to session members, a team file to workspace members. An attachment's commit and its event append happen in one PostgreSQL transaction. A migration registers existing attachment objects under their current keys without copying bytes.

### 5. Bytes pass through the service

Clients upload to and download from the collaboration service over HTTPS. The bucket stays private to the service, which may use a cloud's internal endpoint. There are no presigned URLs. Local volumes and S3 share one path, and permissions are checked in one place.

The deployment gains three settings: an S3 addressing style (virtual-hosted or path), a session token and a key prefix. Compose mounts a data volume and offers a RustFS overlay for a private bucket on the same host. Encryption at rest is the storage's job, through bucket server-side encryption or disk encryption. Transport is TLS. The service adds no encryption of its own.

### 6. Quotas

- Each workspace gets 50 GiB by default. The deployment sets a ceiling, and a Maintainer adjusts the quota within it.
- Each person may run 4 uploads at once.
- An unfinished upload is collected after 24 hours and counts against the quota until then.
- A workspace over quota can only read and delete.

### 7. `cognia-agent files` addresses locations

The hand-written `files` command takes over the name. It addresses team files as `team:<workspace>/<path>`:

```bash
cognia-agent files ls team:design/reports/
cognia-agent files upload ./result.bin team:design/reports/
cognia-agent files download team:design/reports/result.bin --version <id>
```

It also has `cat`, `mv`, `rm`, `restore`, `versions` and `token`. The derived Host-library commands move under `files host <action>`, and `api call` is unchanged. The command talks to the collaboration server directly, with the person's Logto session, so no Host is required. The Rust `cognia` CLI gets nothing.

Two sign-ins cover machines without a browser:

- **People** use the Logto device authorization grant (Logto 1.38 and later).
- **CI and Runners** use team-files access tokens that the collaboration server issues. A token is scoped to one workspace, read-only or read-write, may expire, can be revoked, and is audited under the person who issued it.

### 8. Agents get team-files tools; credentials stay out of the sandbox

The `team-files` module contributes seven `tools`: `team_files_list`, `team_files_read` and `team_files_versions` read; `team_files_download` writes one version into the run's working directory, verified; `team_files_upload`, `team_files_move` and `team_files_trash` write to the workspace. They run on the Host as the run's person, through that person's collaboration session, and no collaboration credential enters the sandbox. A desktop or headless Host offers all seven. A phone and the web app offer the reads only. The standalone CLI offers none, because it has `files`. External agents get the same tools through the tool host.

Reads are allowed. Writes are outbound actions under ADR-0239. Their recipient is the workspace: a new recipient kind, `workspace` (channel `team-files`, recipient `workspace:<id>`, amended in S6). The write tools name the workspace by its id only, so renaming a workspace cannot step around a fence on it. Outbound authorization runs in shadow mode by default, and an organization can require approval. There is no purge tool. An agent's upload is recorded as one, so the *AI-generated* view lists it. What a person does in Files or the CLI is not gated.

### 9. A run can take a pinned version as input

When a person sends a message, they may attach team-file versions to it, from the composer's attachment menu or from a team file's **Use in chat** in Files. Each one is a file's current version at the time of picking. Reading the workspace is enough, so a Viewer attaches inputs too.

The Host that runs the turn takes them after admission and before the agent starts. That is this window for a local run, or the paired Host the turn is sent to. For each input it pins the version, checks it against the file's version list, downloads it, checks length and SHA-256, and writes it atomically to `<run dir>/.cognia/team-inputs/<workspace>/<path>`. A `.gitignore` of `*` keeps the folder out of the repository. The turn's prompt lists each local path with the location and version it came from. If any input fails, the turn is refused with the reason, the pins it made are removed, and the agent does not start.

A pin is a lease (amended in S6):

- It lasts 24 hours by default, and between 1 minute and 7 days when asked.
- Pinning again renews it, but only for the pin's own maker.
- The Host renews its pins every 6 hours while the run lives, and removes them when the run ends.
- The server sweeps a lapsed pin.
- Reading the workspace is enough to pin. Removing someone else's pin takes Manage.

While a live pin names a version, retention does not prune it. This is the case the old plan targeted: the producing Host is offline and another Host continues.

The first release covers chat sends only. These refuse a message that carries team files, with the reason:

- a Squad or fusion-routed turn;
- a steer into a busy turn;
- a lane with no Host working folder (the standalone CLI, a VS Code participant);
- an external agent or a delegation on a paired Host;
- a member's turn on a shared Host, because the Host fetches with its own collaboration session, which is its owner's;
- a turn the Host does not track as a run, because its pins could not be released.

Edit-and-resend and regenerate send the original message's inputs again. Scheduled, workflow and Bot runs come later.

### 10. Live sharing stays

Live sharing shows the current files of an online Host. Team files hold persistent copies. Live-shared files and conversation files get **Save to team files**. Results that members read through live sharing are not persisted automatically.

### 11. Rollout and capabilities

Team files is a new rollout feature, `team-files`, off by default. The capabilities API advertises it. A client that cannot use it says why.

## Consequences

- The collaboration server becomes a byte store with real capacity needs. Operators size its bandwidth and storage, and back up the database and objects together. The deployment guide covers three tiers:
  - one always-on machine with volumes;
  - an always-on cloud host with a managed PostgreSQL and a private S3-compatible bucket in the same region;
  - an on-premises server that reuses existing PostgreSQL and S3-compatible storage.
- Shared-chat attachments move to the object layer. Their 50 MiB buffered limit and the event-before-commit order go away with it.
- Scripts that call `cognia-agent files library-*` must switch to `files host library-*`. A changeset records the break.
- Files gains per-location backends and version operations in `FilesOps`.
- Deleting a workspace deletes its team files, and the object layer collects the bytes.
- Phase 2 of the 2026-11-20 cross-host artifact plan is replaced by this ADR. That plan's defect fixes (F01, F02, F03, F06) are delivered with team files.

## Alternatives rejected

- **A separate Team Drive page.** Users would face two sets of folders, trash and versions, and the name would collide with a future personal drive.
- **Moving all of Files to the server.** That is folder sync, and it contradicts ADR-0223's local library.
- **A byte store just for team files.** It duplicates streaming, quotas and collection, and F06 would have to be fixed twice.
- **Chat attachments as hidden team files.** Session visibility would have to become path permissions.
- **Presigned direct transfers.** They need a public bucket endpoint, local volumes cannot do them, and the server still has to read the bytes back to verify them.
- **WebDAV mounts in the first release.** Finder writes carry no version precondition, WebDAV uploads cannot resume, and the Windows WebDAV client caps files at about 50 MB by default. Mounting can come later on the same access tokens.
- **Two-way folder sync.** It needs a conflict and offline-merge engine.
- **Last writer wins.** It silently buries a colleague's version.
- **Agents running the CLI with a token in the sandbox.** It puts credentials in the sandbox.
- **Service-side envelope encryption.** It adds key management for storage that already encrypts.
- **A `drive` or `team-files` CLI noun.** The first differs from the UI name, and the second is long.
- **Persisting live-share results automatically.** It fills team files with transient copies.

## Implementation record

The plan's stages S0 to S6 are on `dev`:

- S0, storage settings and deployment: `f9326f1b2a`.
- S1, the object layer: `5b13dd0ca9`, `87912738a6`.
- S2, the Host fixes F01 to F03: `eb51f5bcf6`, `022a59d428`.
- S3, the server: `81f42586b7`.
- S4, the CLI and device sign-in: `e3eecadf79`.
- S5, the Files location: `006c2cb365`.
- S6, agent tools and run inputs: the commit that records this line.

S7, acceptance on real networks and a real bucket, is still open. Each stage's landing notes are in the plan.
