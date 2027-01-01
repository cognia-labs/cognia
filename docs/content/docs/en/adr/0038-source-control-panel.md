---
title: ADR 0038 — Source Control panel (VSCode-style Git)
description: A full VSCode-built-in-Git equivalent panel — stage/unstage/discard at file and hunk level, commit (amend/signoff), branch ops, fetch/pull/push/sync, stash, merge-conflict resolution, blame, a commit-graph, and a Timeline — backed by a hybrid Rust subsystem (git2 reads + system-git for network/writes) and rendered with Monaco's DiffEditor.
---

# ADR 0038 — Source Control panel (VSCode-style Git)

> **Status**: Accepted. Implemented end-to-end and since extracted to a
> dedicated crate — `crates/cognia-git/` (ADR-0067 Phase 2, moved out of the
> original `src-tauri/src/git/`): **65 `git_*` commands**, the `lib/git/` seam +
> `stores/git/` store + `hooks/git/` controllers, the
> `components/source-control/` UI, the `/source-control` route, and a StatusBar
> branch/sync indicator.

## Context

cognia-next already had a "project" concept (`stores/project/project-store.ts`,
`Project.rootDir`) that the integrated terminal uses as its working directory,
and it embeds Monaco for the Canvas surface — but there was **no version-control
UI**. The sidecar's VSCode `scm` shim is explicitly Tier-4 "NotSupported" with a
note that a real Source Control UI is a "future separate plan". This ADR is that
plan: a VSCode-built-in-Git equivalent bound to the active project's repository.

Scope is the VSCode **built-in** Git feature set. Two capabilities originally
scoped out as GitLens / Git-Graph territory — a commit-graph view
(`commit-graph-view.tsx`, reached through the Timeline) and porcelain blame
(`git_blame` → `blame-view.tsx`) — were subsequently added and are now part of
the panel (see **Implemented since**).

## Decisions

### D1 — Hybrid backend: git2 for reads, system `git` for network/writes

`git2` in `src-tauri/Cargo.toml` is configured `default-features = false` with
`vendored-libgit2` and **no `https`/`ssh` features** — so this libgit2 build has
zero network transport compiled in. That hard-locks the split:

- **Reads** (status, diff, log/history, branches, remotes, stash list, conflicts,
  blame) use `git2` directly — fast, structured, no subprocess. They run on
  `spawn_blocking` because libgit2 is synchronous. The shared read core lives in
  the crate's `read.rs` (the module `twin/code_repo.rs` should migrate onto in a
  follow-up).
- **Mutations + network** (stage/unstage/discard, commit, branch
  switch/create/delete/rename, fetch/pull/push/sync, stash push/pop/apply/drop,
  tag, reset, restore, sequencer/interactive-rebase, worktree, conflict
  resolution) shell out to the user's system `git` via the crate's `exec.rs`.
  Shelling out is also what makes `pre-commit`/`commit-msg`/`pre-push` hooks,
  GPG/SSH signing, gitattributes filters, and the OS credential manager / SSH
  agent all behave exactly as in the user's terminal — which git2 would bypass.
  This matches what VSCode itself does.

### D2 — Local paths on desktop; opaque workspaces for paired clients

On Tauri, the panel still binds to the active project's `rootDir` and offers the
native Open Folder picker. A paired Web or mobile renderer never receives that
absolute path. The host registers current-account project roots and publishes
only opaque `workspaceId`, display name, repository state, and operation
availability. For every request, the host resolves the handle and validates a relative
destination. It re-authorizes both the canonical discovered worktree and Git
directory inside the granted root. Upward discovery, symlink escape,
cross-account handles, and inherited global Git identity are denied. Standalone
Web keeps Source Control hidden.

Remote mutations use the existing exact-command admin lease. The lease is
device-bound, issued only for the user's selected operation, expires after 120
seconds, and is never renewed or replayed automatically. Controls are gated by
their own command health and lease eligibility; `git_status` health does not
imply that push, rebase, or worktree commands are available. The visible remote
surface polls every five seconds and refreshes immediately after its own
operations, while desktop retains the native watcher.

### D3 — Monaco DiffEditor for diffs and conflict resolution

Reuses the offline Monaco setup (`lib/canvas/monaco-loader.ts`) and the
ResizeObserver `layout()` fix from `components/canvas/canvas-panel.tsx`. Each
diff hunk carries a **self-contained unified patch** (file header + one `@@`
block) built in the crate's `diff.rs`; hunk-level stage/unstage/discard send that
patch back to `git apply --cached`/`--reverse`. Conflict resolution renders a
side-by-side Monaco diff of ours vs theirs with accept-ours/theirs/both.

### D4 — Single-owner fs watcher for live refresh

A `notify` watcher (the crate's `watcher.rs`, the subsystem's only managed
state) emits debounced `git://status-changed` events, ignoring everything under
`.git/` except the refs/index/merge state and dropping gitignored working-tree
churn via the `ignore` crate. To avoid an unmount race, the watcher has a
**single owner**: the always-mounted StatusBar controller
(`useGitBranchIndicator`). The panel never starts its own watcher — it refreshes
on mount and after every mutation, so correctness never depends on the event
firing.

### D5 — Typed error model

The crate's `error.rs` defines a `thiserror` enum serialized as
`{ kind, detail }` (`NotARepo` / `DirtyWorkingTree` / `MergeConflict` /
`AuthRequired` / `NetworkFailed` / `PatchFailed` / `LockHeld` /
`GitNotInstalled` / …). The renderer switches on `err.kind` to drive distinct UI
(conflict → resolver, auth → credential CTA, not-a-repo → Open Folder) instead of
locale-fragile substring matching. Every `detail` is passed through a
URL-credential redactor (`exec::redact`) before it leaves the backend.

## Lives in

| Layer   | Paths                                                                                                                                                                                                                                                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend | `crates/cognia-git/src/` — `commands`, `read`, `exec`, `status`, `diff`, `diff_stat`, `stage`, `commit`, `branch`, `remote`, `stash`, `merge`, `history`, `blame`, `tag`, `reset`, `restore`, `sequencer`, `interactive_rebase`, `worktree`, `repo`, `watcher`, `error`, `types` (extracted from `src-tauri/src/git/` per ADR-0067 Phase 2) |
| Seam    | `lib/git/` (`commands.ts`, `target.ts`, `events.ts`, `types.ts`, `language-map.ts`, `load.ts`)                                                                                                                                                                                                                                              |
| State   | `stores/git/git-store.ts`, `hooks/git/{use-git-repo,use-git-actions,use-git-branch-indicator}.ts`                                                                                                                                                                                                                                           |
| UI      | `components/source-control/*` (incl. `blame-view`, `commit-graph-view`, `timeline-view`), `app/(app)/source-control/page.tsx`, GuildRail + StatusBar entries                                                                                                                                                                                |

## Verification

- Rust: `cargo test -p cognia-git` (read the tee'd log — RTK masks cargo exit
  codes). System-git tests are gated behind a `git --version` probe; the
  cargo target lives at the repo root `target/`.
- Frontend: `pnpm typecheck`, `pnpm build`, `pnpm test` (co-located, ≥90%),
  `pnpm lint:i18n` (the `sourceControl` namespace + `desktop.guildRail.sourceControl`).
- Manual (`pnpm tauri dev`): clone a repository and confirm the cloned workspace
  opens → stage a hunk → trigger an identity-required commit → save repository-local
  and global identities and confirm the original commit retries → switch branch →
  fetch/pull/push/sync → stash → resolve a conflict → blame → Timeline.

## Implemented since (originally scoped out)

- **Commit-graph view** (`commit-graph-view.tsx`, via the Timeline) and
  **porcelain blame** (`git_blame` → `blame-view.tsx`).
- **`git init`** from the not-a-repo state (`git_init` in `repo.rs`) plus
  `git_ignore_add` — the not-a-repo state is no longer explainer-only.
- **Worktree management** from the sync toolbar: list, create, open, remove,
  optionally delete the linked branch, and prune stale worktree records through
  the existing `git_worktree_*` command seam.
- **Repository cloning** from either empty Source Control state
  (`git_clone`) and repository-local/global commit identity recovery
  (`git_identity` / `git_set_identity`). Missing-identity commit failures use a
  typed `identityRequired` error, open an inline recovery dialog, and retry the
  original commit after the user saves their name and email.
- **Line-level staging**: a dialog picks the added and removed lines of one file
  (`line-stage-dialog.tsx`); `lib/git/partial-patch.ts` cuts the hunks' own
  patches down to them, so the backend still applies an ordinary patch.
- **Recovery view** (`recovery-panel.tsx`, `git_reflog`): what a discard, a
  dropped stash, a deleted branch or a hard reset left behind, and where the
  branch has been. Files go back where they were; a commit comes back as a new
  branch.
- **Conflict blocks** (`conflict-blocks-view.tsx`): each conflict is decided on
  its own (ours, theirs, or both in either order), with a jump to the next open
  one. This replaces D3's whole-file "accept both".
- **Stash preview** (`stash-preview.tsx`): a stash's files and their diffs, and
  restoring only chosen files.
- **Named change lists** (`change-list-dialog.tsx`, `lib/git/change-lists.ts`):
  changed files grouped by task, kept per repository on this device. A list is
  committed on its own, whatever else is staged (`git_commit` with `paths`).
- **Several repositories** (`repository-overview.tsx`,
  `hooks/git/use-repository-overview.ts`): a project's repositories next to each
  other with their branch, changes and sync state. Each write still names one
  repository; `multi-commit-dialog.tsx` commits them one after the other and
  says per repository what happened.
- **The branch's pull request** (`pull-request/`): checks, reviews, threads and
  the merge queue in a tab of its own. A thread is answered and resolved there.
- **Submodules, Git LFS and the commit identity** (`submodule-panel.tsx`,
  `lfs-panel.tsx`, `identity-panel.tsx`): who a commit is made as, whether it is
  signed, and which account each remote is pushed with.
- **Repositories of other systems**: a plugin brings them through
  `ctx.sourceControl` (`lib/scm/provider-registry.ts`). They are read-only apart
  from the actions the plugin declares, and never become the active repository,
  because every Git write takes that one.
- **SSH folders** (`ssh-repository/`): a conversation in a folder on an SSH host
  shows that folder's branch, changes and diffs and its agent changes. The app
  has no Git commands for a host without Cognia, so committing stays in the
  terminal, and the view says so.
- **What works where** (`lib/git/capabilities.ts`, `capabilities/`): one list of
  features with the commands each needs. A paired device reads from it what it
  can do and why not. Tools without a phone layout are offered on the computer:
  `source_control_handoff_offer` carries the repository, branch, file and tool,
  and the desktop window opens them after the person there agrees.

## Out of scope / follow-ups

- Backing the sidecar VSCode `scm` shim with this UI.
- Migrating `twin/code_repo.rs` onto the crate's `read.rs` and converging
  `github/workspace.rs` onto the crate's `exec.rs`.
- A per-commit GPG `-S` switch. The repository's own `commit.gpgsign` applies,
  and the identity view shows whether it can sign.
- A second code hosting platform beside GitHub for pull requests and stacks.
