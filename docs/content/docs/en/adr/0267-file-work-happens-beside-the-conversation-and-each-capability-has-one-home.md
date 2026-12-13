---
title: "0267 — File work happens beside the conversation, and each file capability has one home"
description: "Cognia's file capabilities are complete but are organized by where the data comes from: a Files library, a Conversation files panel, a Workspace panel with three switch rows, a Source control panel, a task ledger panel and team files. The same file shows up in several of them with different actions, and the most frequent actions are slow or missing. Every capability stays. They are regrouped by how often a person needs them: in the conversation flow, in dock tabs that each do one job (Workspace, Conversation changes, Source Control, Conversation files, Project, Pro IDE), and on full pages (/files, /source-control). The task-workspace ledger becomes the only revert core. Open in an external editor ships on the desktop, and through code-server on the web. Desktop and web reach parity through the Host. One @ picker and one file index serve the composer, ⌘K and ⌘P. Review comments go back to the agent in a batch. Files keeps all its features, moves to the pinned sidebar and shows advanced organization once it is used. Sharing has one entry with three ways. Each duplicated primitive keeps one implementation."
---

# ADR 0267 — File work happens beside the conversation, and each file capability has one home

**Status:** Accepted — partially implemented (2026-12-13): the Conversation changes tab with its source picker and the ledger's per-file and per-hunk revert and re-apply have landed; Open in an external editor (§4) and removing the SDK checkpoint are among the plan stages not yet built.
**Date:** 2026-12-06

**Related:**
- [ADR-0222](./0222-a-conversations-files-are-a-view-and-sharing-them-is-a-grant): FileSpace. Its panel becomes the Conversation files tab (uploads, artifacts, shares), and its workspace mounts become the roots of the Workspace tab. Amended in that ADR.
- [ADR-0223](./0223-files-is-a-space-you-manage): the Files page. It keeps every feature; its entry, defaults and agent-file handling change. Amended in that ADR.
- [ADR-0214](./0214-the-chat-dock-is-a-tabbed-browser-that-remembers-each-task): the chat dock, a multi-tab browser. It stays one; this ADR gives each file tab one job.
- [ADR-0227](./0227-agent-changes-integrate-through-one-host-queue): agent changesets and the integration queue. Its repository-level Agent changes view and the per-conversation Conversation changes tab link to each other.
- [ADR-0255](./0255-runs-that-share-a-directory-keep-their-diffs-and-lose-undo): overlapped runs lose Undo; its §5 write receipts make per-file revert possible in those runs.
- [ADR-0088](./0088-pro-ide-code-server) and [ADR-0263](./0263-third-party-vsix-extensions-converge-on-code-server): code-server, which becomes the web's external editor.
- [ADR-0157](./0157-references-and-result-reuse) and [ADR-0181](./0181-what-the-user-staged-is-what-the-model-reads): the @ registry and staged chips the picker and review comments use.
- [ADR-0129](./0129-unified-global-search): ⌘K, which gains workspace files.
- [ADR-0262](./0262-team-files-are-a-files-location-the-collaboration-server-stores): team files, whose location only appears where the server offers it.
- [ADR-0196](./0196-a-library-crate-links-tauri-only-when-asked) and [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds) §14: where new Rust and module code goes.

**Evidence:** plan `docs/plans/2026-12-06-file-work-convergence.md`; the audit `docs/evidence/2026-11-17-file-management-gap-audit.md`, whose follow-up added tags, smart collections, segmented full-text search, a version entry, access explanation, a transfer tray and paging to Files. Code facts below were checked on `dev` at `2d66f7396c`. Open-source comparisons were read on 2026-12-06 from each project's repository and documentation, linked inline.

## Context

### Complete, but organized by data source

A person who works with an agent's files today meets six layers, each complete on its own:

| Layer | What it holds | How a person reaches it |
|---|---|---|
| `/files` (ADR-0223) | artifacts, canvases, images, videos, uploads, agent-written workspace files, folders, trash, team files | the sidebar's **More** overflow (`group: "auxiliary"`, `packages/plugin-contract/src/types/shell/sidebar.ts`); nothing in `components/chat/**` links to it |
| Conversation files panel (ADR-0222) | the conversation's mount roots, uploads and artifacts; it does not browse folders itself | dock **More tools** |
| Workspace panel | three switch rows: Current task / All workspace, Editor / Review, Monaco / Pro IDE (`components/artifacts/workspace-mode/dock-workspace.tsx`) | dock New Tab tile |
| Project and Source control panels | an overview embedding `ChangesView`; a compact git list | dock **More tools** |
| Task ledger panel | runs, patch sets, Apply, Undo (`components/artifacts/workspace-mode/task-resources-panel.tsx`) | Workspace → Current task |
| Team files (ADR-0262) | per-workspace server files | a `/files` sidebar group, always drawn on desktop and web even when the server has the feature off (`lib/team-files/ports/team-files.ts`) |

The same upload appears in `/files` and in the Conversation files panel, built by two projections of the same Dexie rows (`lib/files-library/sources.ts`, `lib/filespace/sources.ts`) with different names and actions.

### The frequent actions are the slow ones

- **No Open in an external editor.** The only command is VS Code-only (`codeserver_open_in_local_vscode`, `src-tauri/src/codeserver/commands.rs:780`) and appears only when Pro IDE is unavailable.
- **A turn's diff is read-only.** `snapshot-review.tsx` has no open-line action; editing a changed file takes three or four switches.
- **Five ways to revert, in five places:** the turn card's Undo, Restore to here, the SDK checkpoint icon, the ledger panel's Undo, and git discard. The first three and the ledger panel share `undoTaskWorkspace` → `ledger::undo` (`crates/cognia-task-workspace/src/ledger.rs:193`), which only reverts a whole run. The ledger panel calls it without the run's origin (`task-resources-panel.tsx:391`), so a run on a paired Host can be reverted on the wrong machine. The SDK checkpoint (`components/chat/checkpoint-action.tsx`, behind `claudeSdkParityV1` and `claudeSdkCheckpoint`) rewinds files behind the ledger's back, and Undo stays offered afterwards.
- **Browsing the working directory takes three or four steps**, and ⌘K cannot find workspace files (`lib/global-search/providers/files.ts` skips `workspace-file`).
- **The composer cannot pick library uploads or images.** Only artifacts and canvases are reachable (`lib/chat/mentions/entity-sources.ts`). **Use in chat** exists only on `/files` and silently targets the active conversation (`lib/files-library/use-in-chat.ts:103`).
- **Turns from Squad teammates, the scheduler, best-of-n, the harness and connectors write no turn record**, so they get no turn card and cannot be reverted.

### The same capability, implemented several times

| Capability | Implementations |
|---|---|
| File tree | 8 or more (`project-file-tree`, `skill-file-tree`, granted-workspace browser, workspace folder picker, team folder picker, `/files` folder tree, plugin tree view, conversation panel rows) |
| Changed-file list | 7 (`ChangesView`, source-control dock rows, turn card, snapshot review, ledger panel, mobile session changes, changeset rows) |
| Diff | 4 Monaco DiffEditor wrappers, 3 standalone views, a raw `<pre>`; 3 hunk models (AI proposal, git, ledger) |
| Preview | 6 (`file-preview-surface` plus five local ones) |
| Menu model | `files-menu` and `menu-kit` |
| Small helpers | two filename sanitizers, two `formatBytes`, two artifact icon maps |

Each copy behaves slightly differently, so what a person learns in one place does not carry to the next.

### Web parity is mostly built

A browser paired to a desktop or headless Host already reaches file reads, writes, search, ledger patch sets and undo, and git reads and writes through companion RPC (`crates/cognia-companion-rpc`). The gaps are narrow:
- No file or git change events reach the browser. The file watcher and `git_watch_*` are client-only.
- Browser workspace writes do not mint the interactive approval lease the Host demands (`lib/files/workspace-fs.ts`), unlike git and ledger user actions. This is inferred from the code and not yet observed.
- Pairing checks read different stores (`hasWorkspaceFsBackend`, `hasWebCompanionTarget`, `detectHostProfile`).
- Turn records are not synced, so turns started on the desktop show no card in the browser.
- There is no Open in for the web. code-server embeds only in a browser on the Host machine, because the relay needs a bearer token on every request (`lib/codeserver/web-embed.ts`).

### What mature open-source tools do

**Coding-agent GUIs** put file work in a tabbed panel beside the conversation (t3code's tabs are diff, files, preview and browser) and hand deep editing to the person's own editor. None has a file library, drive or sharing layer.
- [t3code](https://github.com/pingdotgg/t3code) v0.1.14 has a Files tab and a diff pane with a source picker (turn, uncommitted, branch, commits). Lines selected in a diff become composer chips. Per-turn checkpoints offer "revert and keep changes" or "revert files too". Its "Open in" registry knows 22 editors.
- The [Codex app](https://learn.chatgpt.com/docs/code-review) and [opencode](https://github.com/anomalyco/opencode) work the same way.
- [Zed v1.27](https://github.com/zed-industries/zed/releases/tag/v1.27.0) removed agent checkpoints because they hung on large repositories.

**Chat apps** keep one upload library and a composer picker.
- [LibreChat's composer](https://www.librechat.ai/docs/features/composer) shows the 5 most recent files plus search.
- [Open WebUI](https://docs.openwebui.com/features/workspace/knowledge/) offers one `#` menu.
- Their users complain where they must choose a destination, a scope or a lifecycle themselves, or cannot see what still references a file before deleting it.

Cognia keeps its larger capability set. It takes from these tools the organizing principle, not their size.

## Decision

### 1. Every capability stays; presentation follows frequency

No file capability is removed. Each one is shown at the layer that matches how often a person needs it, and every layer links to the next:

| Layer | Holds | Aim |
|---|---|---|
| **In the conversation** | the turn card (changed files, view, per-file revert, Open in), file cards (open, Open in, show in Workspace or Conversation files, show in Files), the @ picker | most daily actions without leaving the conversation |
| **Dock tabs** | Workspace, Conversation changes, Source Control, Conversation files, Project, Pro IDE, each with one job (§2) | everything about the conversation's workspace and files |
| **Full pages** | `/files` (every file asset across conversations), `/source-control` (branches, worktrees, conflicts, stacks, agent changesets) | deep work |

Links go both ways: *View changes* (conversation → tab), *Show in Files* and *Open in Source control* (tab → page), *Open in conversation* (page → tab).

Advanced features stay where they are but do not take space until they are used or turned on (§8, §9).

### 2. The dock keeps many tabs; each file tab does one job

The dock is a multi-tab browser (ADR-0214), and it stays one. The trouble was never the number of tabs. One tab hid three switch rows, and four tabs showed changes, each with its own implementation. So each mode becomes its own tab, and each tab does one job:

| Tab | Its one job | What it replaces |
|---|---|---|
| **Workspace** | The conversation's workspace on disk. Every root (the project, extra directories, isolated-run worktrees) is a labeled top-level node of one `ProjectFileTree`; search and ⌘P span all roots. Files open in the Monaco workbench or the shared preview. | Workspace → All workspace → Editor |
| **Conversation changes** | What the agent did, from the ledger. Source: this turn, a chosen turn, or the whole conversation, which is the net of its turns. Revert or apply by file or hunk; comment on lines. | Workspace → Review and Current task; the ledger panel |
| **Source Control** | What the repository is, from git: uncommitted, staged, commits, branches, push. Discard lives only here. The full page stays `/source-control`. | the Source control dock panel; the branch and change parts of Project |
| **Conversation files** | What this conversation received and produced: uploads, artifacts, and their shares. Opening an artifact still opens its own artifact tab. | the Conversation files panel without its workspace mounts; the artifacts browse tab |
| **Project** | An overview of roots, port leases and conversation counts, plus a one-line branch summary that opens Source Control. | Project, without its embedded change list |
| **Pro IDE** | code-server. On the web, Open in also lands here (§4). | the Monaco / Pro IDE switch |

- **No mode switches inside a tab.** Only the two change tabs have a source picker.
- **Monaco keeps all its features:** tabs, split groups, quick open, outline, problems, comments, per-file AI, inspect and proposal review.
  - Their entries move from the fifth level to the file and editor context menus, ⌘P and the editor toolbar.
  - *Open in Pro IDE* switches to the Pro IDE tab at the same file and line.
- **Shared diff components.** Conversation changes and Source Control both list files with `ChangesView` and show diffs with `diff-viewer`. Every diff can open its file at the line in Workspace, or in an external editor (§4).
- **Non-git roots:** Source Control has nothing to show for them; Conversation changes still works.
- **Link to changesets.** When this conversation's work has become an ADR-0227 changeset, Conversation changes shows a one-line status that links to it in `/source-control` → Agent changes. That view links back to the conversation.
- **Reaching the tabs.** The New Tab page lists the six as tiles, by availability. The turn card opens Conversation changes, file cards open Workspace or Conversation files, and Project's branch summary opens Source Control. No tab opens by itself.
- **"Whole conversation" is new.** The ledger composes the conversation's patch sets into one net diff.

### 3. The task-workspace ledger is the only revert core

- The turn card, Restore to here and the Conversation changes tab all revert through `ledger::undo`.
- `ledger::undo` takes a file and hunk selection, as Apply already does (`PatchSelection`). In an overlapped run, a file is reversible only when ADR-0255 §5 receipts explain its whole change; that step of ADR-0255 is a prerequisite here.
- **Restore to here** is one dialog with two side-by-side buttons and no default: *conversation only*, and *conversation and files (reverts N files)*.
  - The second button first lists the turns and files it will revert.
  - When any of them cannot be reverted, the button is disabled and says why.
  - The files half keeps today's all-or-nothing preflight. On a conflict it does not start, and it lists the conflicting files.
- The SDK checkpoint (`rewindFiles`) is removed. The ledger already measures SDK turns.
- git discard stays, in the Source Control tab only, labeled as discarding working-tree changes, never as reverting an agent's turn.
- Squad teammates, scheduled tasks, best-of-n, the harness and connector runs write a turn record whenever they hold a ledger lease, so their turns get a turn card and can be reverted.
- Adapters that fail capture support (`lib/task-workspace/capture-support.ts`: a2a, network endpoints, unknown adapters) are checked for whether they write to the local workspace at all. If they do not, their turns say file changes do not apply. If they do, they are captured as observed runs.
- Every ledger call carries the run's origin.
- **Three words, three places.** Each word means one thing and appears in one place:
  - **Revert** undoes an agent's turn, file or hunk. It appears on the turn card and in Conversation changes.
  - **Restore to here** appears only in the message menu.
  - **Discard changes** appears only in Source Control. Its confirmation says it also throws away the person's own edits.
- **Reverts can be re-applied.** A reverted turn, file or hunk can be re-applied. The ledger allows *reverted → applied* with the same three-way merge and conflict reporting. Today `ledger::apply` accepts only *ready* or *conflict*.
- **The agent is told.** After a revert, the composer stages a chip such as "Reverted: turn 3's change to a.ts", and it goes out with the next message. The person can remove it.
- **Conflicts stay per file.** A turn or file revert reverts every file that merges cleanly. It lists the conflicting files in Conversation changes, where each one is resolved with the ledger's existing resolutions (`RetryMerge`, `ApplyTask`, `KeepCurrent`).

### 4. Open in an external editor

**When the workspace is on this machine (desktop with its own Host):**
- Cognia detects installed editors and remembers a preferred one, then opens a path at line and column. The editors are VS Code, Insiders and VSCodium; Cursor; Windsurf; Zed; JetBrains IDEs; Sublime; and the file manager.
- The entries are the file tree, the editor toolbar, every diff header, chat file cards and the turn card.
- The Rust code moves out of `src-tauri` into a crate (ADR-0196). It reuses the existing binary detection rather than adding a second one.

**When the workspace is on another Host (a browser, or a desktop driving a remote Host):**
- Cognia never opens the Host's path on the local machine.
- It opens the Host's code-server in the Pro IDE tab, at the file and line, through the relay. A one-time ticket, bound to the device, Host and workspace root and short-lived, is exchanged for an HttpOnly session cookie scoped to the relay path. An iframe or new tab can therefore load code-server from any machine.
- Access follows the device's existing workspace capabilities.
- When the Host has an SSH binding, VS Code and Cursor Remote-SSH links are offered too.

### 5. Desktop and web are at parity through the Host

- The Host watches only the roots a client is viewing and pushes file and git changes over the companion event bus. Polling takes over when a watcher fails, and the watcher stops when nobody is viewing. A desktop driving a remote Host uses the same path.
- Browser workspace writes mint the interactive approval lease, as git and ledger user actions do.
- One pairing predicate answers "is a Host reachable" for every gate.
- Turn records reach paired clients, so a turn card shows wherever the conversation is opened.
- The phone keeps today's read-only behavior and must not regress.

### 6. One @ picker and one file index

`@` searches every kind of file in one list.
- **Groups:** workspace files and folders; my files (library uploads and images); artifacts and canvases; team files when a workspace offers them.
- An empty query shows the five most recent.
- Each kind reaches the agent as it does today: a workspace path, an attachment, an entity reference, or a pinned run input.
- The same index serves ⌘K (which gains workspace files) and ⌘P.
- **Use in chat** on `/files` asks whether to use the current conversation or a new one.

### 7. Review comments go back to the agent in a batch

- A person can select lines in any diff, in Conversation changes or Source Control, and write a comment. Each comment becomes a composer chip that carries the code and the comment (the staged chips of ADR-0181).
- The composer is the batch. Several comments become several chips, and sending the message sends them together. There is no separate review queue, and `ReviewFeedbackBundle` stays a GitHub publishing model.
- Editor comments carry their code when sent.
- `/source-control` hunk comments can be sent to the conversation as chips.
- The three hunk models share one neutral hunk view (`{id, header, range, status, comment?, actions}`). The AI-proposal, git and ledger adapters each supply their own apply.

### 8. Files keeps everything and moves to the front

- **The dock shows this conversation; `/files` finds across all conversations.** They are two scopes over the same data, not two copies.
  - Every `/files` item names its source conversation.
  - A **Kept by me** filter shows only favorites, items in folders, and tagged items.
- `/files` joins the pinned sidebar. Chat file cards and the Workspace and Conversation files tabs offer **Show in Files**.
- Every feature from ADR-0223 and the 2026-11-22 follow-up stays. Tags and smart collections show in the sidebar once the first one exists. The five lenses move into one dropdown.
- The team-files location and **Save to team files** appear only when the collaboration server advertises `team-files` for a workspace.
- The place that holds only canvas documents gets a name that says so. PDFs and other documents are no longer hidden under a misleading heading.
- Workspace files are searchable in ⌘K and open in their conversation's Workspace tab.
- The **Workspace files** place is renamed **Agent-written files**: the cross-conversation history of files agents wrote. It is not a disk browser. Opening an item opens its conversation's Workspace tab at the file. The web gets it through the Host once parity lands.
- **Deleting a conversation says what happens to its files.** The confirmation counts the uploads and artifacts that are not kept and will be deleted with it. It offers **Keep them in Files**. Favorites and items in folders are kept as before.

### 9. One Share entry, three ways

Every Share action opens one dialog with three ways:
- a snapshot link, the default;
- a live network drive, when the Host's file-share service is on;
- team access, inside team files.

Each way states who can read, whether it is a snapshot or live, when it expires and how to revoke it. Share records move from Settings → Data into this dialog and the file's access section. The duplicated "Shared with me" label is renamed in one of its two places.

### 10. Each capability has one implementation

| Capability | Canonical | Migrated callers |
|---|---|---|
| File tree | `components/editor/project/project-file-tree.tsx` (on `components/ai-elements/file-tree.tsx`) | skill editor tree, granted-workspace browser, workspace folder picker, team folder picker, `/files` folder tree |
| Changed-file list | `components/source-control/changes-view.tsx` | turn card, snapshot review, ledger panel, mobile session changes |
| Diff | `components/source-control/diff-viewer.tsx` + `components/diff/line-diff-view.tsx` | the other Monaco wrappers and standalone views where they show file diffs |
| Hunk review | the neutral hunk view (§7) | `review-hunk-item`, `hunk-review-item`, the ledger checkboxes |
| Preview | `components/file-viewer/file-preview-surface.tsx` | `/files` preview body, workspace preview, skill preview |
| Conversation artifact list | the Conversation files tab | the artifacts browse tab (`components/artifacts/artifact-list.tsx`), whose filters and context menu move in |
| Menus | `components/shared/menu-kit.tsx` | `files-menu` |
| Upload and artifact projection | one projection shared by `lib/files-library` and `lib/filespace` | both |
| Filename sanitizing, byte formatting, artifact icons | one each | the duplicates |

A copy is migrated when main-path work touches its surface. There is no separate refactoring phase.

### 11. Acceptance is four journeys on two shells

Each journey runs on the desktop and in a browser paired to a Host, before and after. Each run records steps, whether the person had to leave Cognia, and dead ends.
- **Review and revert:** an agent fixes a bug. The person reviews it from the turn card, file by file, reverts one file, then restores conversation and files to an earlier message.
- **Take over editing:** the person goes from a diff to the file, edits a line and saves, then opens it at that line in VS Code or Cursor.
- **Review feedback:** the person comments on lines in a diff, sends three comments as one batch, and the agent revises.
- **Find and reference:** the person starts a new conversation that @-references a workspace file and a previously uploaded PDF. Then they find last week's agent-written file with ⌘K and open it in its conversation.

### 12. Out of scope

- The phone stays read-only.
- Worktree lifecycle: retention, snapshot before delete and include lists.
- Team files acceptance on real networks and buckets (ADR-0262 S7).
- Changing the internals of Files features (tags, collections, full-text segments, transfer tray). Only their presentation changes.

## Consequences

- The dock adds the Conversation changes and Pro IDE tabs. It retires the Workspace tab's switch rows, the ledger panel and the artifacts browse tab, and re-scopes Workspace, Source Control, Conversation files and Project. Sessions that saved a retired tab id reopen without it.
- The SDK checkpoint UI, its two flags' checkpoint path and `enableFileCheckpointing` wiring go away.
- `ledger::undo` gains a selection. Per-file revert in overlapped runs waits for ADR-0255 §5.
- Squad, scheduler, best-of-n, harness and connector runs write turn records. Their storage grows with the ledger's 30-day retention.
- The Host gains watchers that clients can start and stop, and new bus events. The relay gains a ticket-to-cookie exchange that needs a security review before it ships.
- Several components lose their local copies of trees, lists, diffs, previews and menus. Their tests move to the canonical components' callers.
- `/files` moves into the pinned sidebar set, which changes the rail for everyone.

## Alternatives rejected

- **Shrinking Files and the editor to t3code's size.** The person wants the capability set kept. The problem is organization, not count.
- **Removing the Files page.** AionUi does this, but cross-conversation retrieval, trash and sharing have no other home.
- **Keeping the four dock panels and only fixing entries.** The same file would still show in several places with different actions.
- **Two tabs, Changes and Files, for everything.** This was in the first draft of this ADR and was withdrawn. The dock is a multi-tab browser by design. A single Changes tab whose source picker spans the ledger and git would hide two different questions behind one control: what did the agent do, and what state is the repository in.
- **A Pro IDE switch inside the Workspace tab.** A second IDE behind a toggle is a mode, not a setting.
- **Workspace mounts inside Conversation files.** Disk belongs to the Workspace tab. Listing it in two tabs is how the two tabs ended up handing folders to each other.
- **Naming the tabs Files and Agent changes.** Files collides with the `/files` page in the sidebar. Agent changes collides with the repository-level changeset view in `/source-control`.
- **A separate review queue.** The composer already stages chips, and a second queue is another place to forget comments.
- **Only kept items in `/files`.** Retrieving last week's upload would require having kept it first. A source label and a Kept-by-me filter answer the clutter complaint without hiding anything.
- **Deleting a conversation silently, or keeping everything.** Silent deletion loses files people did not know were tied to the conversation. Keeping everything grows the library without anyone asking for it.
- **One word, "undo", for revert, restore and discard.** Discard also throws away the person's own edits, so it must not share a name with reverting an agent's turn.
- **No re-apply after a revert.** A mistaken revert could only be redone by asking the agent again.
- **Telling the agent nothing after a revert.** Its next turn would reason about files that are no longer there.
- **t3code-style git checkpoints instead of the ledger.** That is a rewrite, it does not work for non-git roots, and the ledger already covers the runtimes that matter.
- **Keeping the SDK checkpoint as a fallback.** It writes behind the ledger and leaves Undo offered after a rewind.
- **Remote-SSH links as the only web Open in.** Most paired Hosts have no SSH binding.
- **No external editor on the web.** Parity would stop at the dock.
- **Browser polling for live refresh.** It lags and keeps the Host busy.
- **A separate "My files" picker beside @.** Two pickers for one act.
- **Three separate share entries.** People cannot tell them apart.
- **A dedicated component-unification phase.** Migration rides with the main-path work that touches each surface.

## Implementation record

Partly landed: the Conversation changes tab with its source picker, and the ledger's per-file and per-hunk revert and re-apply. Open in an external editor (§4), removing the SDK checkpoint and the other remaining stages are in the plan (`docs/plans/2026-12-06-file-work-convergence.md`).
