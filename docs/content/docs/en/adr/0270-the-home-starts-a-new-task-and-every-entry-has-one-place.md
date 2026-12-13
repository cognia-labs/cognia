---
title: "0270 — The home starts a new task and every entry has one place"
description: "Opening Cognia resumed the last conversation, so the welcome was rarely seen. On `/` the navigation rail folded into the conversation sidebar and came back as icons everywhere else. A new conversation had eight doors that disagreed about scope, the workspace switcher sat in three places, welcome controls silently rewrote global defaults, a missing model said nothing until a send failed, and one thing had three names. A cold start now lands on the new-task welcome. The icon rail is always on screen and is the only place to switch workspaces. The conversation sidebar holds conversations only, and a live band at its top lifts what needs you and what is running above the existing pinned, folder and grouping model. A new conversation has three doors. The welcome's choices belong to the conversation it starts, and a missing model is said on the welcome. The phone follows the same rules, and the words are fixed: conversation, group chat, Squad, Agent, engine, character."
---

# ADR 0270 — The home starts a new task and every entry has one place

**Status:** Accepted, implemented (2026-12-13): plan stages H1–H7; acceptance (H8) has not started.
**Date:** 2026-12-12

**Related:**
- [ADR-0268](./0268-daily-coding-drives-official-harnesses-through-one-converged-loop): §4 names the default pins and asks for threads grouped by status, with settle and snooze. This ADR keeps the pins the code has today and builds the status grouping as the live band (§4). Amended.
- [ADR-0015](./0015-mobile-v2-completion): the phone shell. §12 gives the phone the desktop's home rules. Amended.
- [ADR-0098](./0098-persistent-workbench-rail): the collapsed dock keeps no rail by default (§10). Amended.
- [ADR-0191](./0191-the-web-shell-lets-each-column-draw-its-own-header): the web rail header no longer carries the workspace switcher; the icon rail does (§2). Amended.
- [ADR-0252](./0252-a-room-talks-a-squad-works-a-delegation-promises): Room and Squad. A Room's UI name becomes 群聊 / Group chat (§11), and `CONTEXT.md` follows.
- [ADR-0122](./0122-first-run-onboarding): a first-run starter task still lands inside its conversation.
- [ADR-0193](./0193-one-guide-kit): setup reminders. The missing-model gap moves from the finish bar to the welcome (§8).
- [ADR-0214](./0214-the-chat-dock-is-a-tabbed-browser-that-remembers-each-task): the chat dock. Unchanged apart from §10.
- [ADR-0225](./0225-the-tray-panel-is-a-glance-surface-assembled-from-modules): Glance. On the phone it shows only on the rich welcome (§12).
- [ADR-0144](./0144-workspace-as-the-unit-of-work): the sidebar shows the current workspace, and the rail switches it.

**Evidence:** a 2026-12-12 design session on the default interface, which ended with a clickable prototype of each open choice. Code facts below were read on `dev` at `e1187dbdce`.

## Context

### `/` had no job

On a cold start the desktop resumes the most recently updated conversation of the persisted scope (`planGuildReconcile`, `lib/shell/guild-session-sync.ts`). The phone opens the first non-team conversation of its list, which can belong to another workspace (`components/app-shell-mobile.tsx`). The welcome renders only after an explicit New chat or when a scope has no conversations. Yet the welcome was built as a dashboard: a large greeting with the date, starter chips, a "Continue" list that repeats the sidebar, and a usage panel that a new user sees empty ("该时间范围内还没有使用记录。"). The phone adds Glance shortcuts. Most of it was seldom seen.

### The navigation changed form

With the sidebar expanded on `/`, the sidebar claims the navigation (`useSidebarNavHost`, `components/desktop/channel-list.tsx`) and the 56px rail collapses to zero width (`components/desktop/desktop-app-shell.tsx`). On every other route, in Canvas, or with the sidebar collapsed, the same destinations come back as icons. The expanded sidebar has no row for conversations, so the way back from another page is the rail's Chats icon or the back arrow. The fold came from `ff7842307f` (2026-08-16) and no ADR records it. Rooms appear twice once the rail is visible: as icons on the rail and as groups in the sidebar tree.

### One action, many doors

- **New conversation** had eight doors: the sidebar row, the "+" menu beside it, the Chats group's hover "+", the empty-list button, a right-click item, ⌘N with the File menu, the composer's `/clear`, and the welcome composer itself. They disagreed about scope. The sidebar row is documented as always direct but calls `requestChatHome()` with no scope (`desktop-chat-workspace.tsx`), which keeps the selected one (`stores/ui/ui-store.ts`). From a room it started a room conversation, while ⌘N passes the direct scope (`lib/desktop/menu-actions.ts`).
- **Workspace switching** sat in three places: the title bar, the welcome's context bar and the rail when collapsed.
- **Settings** had four visible doors: the sidebar footer gear, the user-card menu, the title bar's search caret and ⌘,.
- **The account** had two: the sidebar user card and the status bar.
- **The search caret** (`title-bar-command-center-menu.tsx`) repeated eight rail destinations and the recent conversations.

### The welcome asked a lot and wrote too far

The welcome composer carried attach, voice, character, model, effort, routing, permission, Mode, runtime, plugin slots and a web/sandbox cluster, under a five-part context bar. ADR-0268 §4 asks for four new-thread controls. The controls also wrote at different reaches with no sign of it:

| Control | What a change wrote |
|---|---|
| Model | the global `defaultModel` / `defaultProvider` (`model-picker.tsx`) |
| Mode | the app-wide default composition (`composition-chip.tsx`) |
| Runtime | the workspace's next-thread runtime (`runtime-selector.tsx`) |
| Permission | this draft only |
| Execution location | a component-held override |
| Branch | a real `git checkout` of the shared checkout, at once (`context-bar.tsx`) |

In a browser without the git bridge the branch list showed the hard-coded `dev` / `main` (`MOCK_BRANCHES`) and swallowed failures. Starter chips sent on click (`handleUseSample` → `handleFirstTurn`). A no-session start (centred hero) and an existing empty conversation (after a character pick or a room "+") drew two different empty layouts.

### Silent states

With no model or key configured, the welcome composer stayed enabled and said nothing, because the key warning needs a session (`bottom-toolbar.tsx`). The first send created a conversation and then failed. The finish-setup bar shows only to someone who skipped onboarding on purpose (`shouldShowFinishBar`, `lib/onboarding/gate.ts`).

### Words

One thing had three names: 聊天, 对话 and 会话 (Chat, conversation, session). A Room was 团队 (Teams) while a Squad was 小队 (Squads), and comments called the Squad an "agent team". The pinned 小队 went to `/squads`, while the sidebar's "Create team" went to `/settings?section=teams`. Across the zh-CN messages, 智能体 appears in about 640 strings, Agent in about 810 and 代理 in about 365, about 60 of which mean the network proxy. 会话 appears in about 1,650 strings, many of them terminal, browser or sign-in sessions, which are not conversations.

### The phone

The Chat tab was the active conversation, not a list. The list lived only in the ☰ drawer, and re-tapping the tab on `/` did nothing. New chat sat in the ⋮ menu. A room button in the drawer was reset at once while a conversation was open: an effect writes the open conversation's scope back (`app-shell-mobile.tsx`). The character picker was mounted with no way to open it.

## Decision

### 1. The home is where a new task starts

A cold start (app launch or a page reload) lands on the welcome of a new direct conversation. Returning to `/` from another page, or reopening the window from the tray, restores the conversation that was open. Notification links, permalinks and `?session=` links still open their conversation. A first-run starter task still lands inside its conversation (ADR-0122). The welcome is a launcher, not a dashboard (§6).

### 2. The icon rail is always on screen

The 56px rail is drawn on every route, `/` included, and the sidebar never hosts the navigation. Top to bottom:

- **The workspace switcher.** It is the only one on the desktop. The title bar and the welcome no longer switch workspaces.
- **One 对话 (Conversations) icon** with a count of what needs you (§4). Rooms have no rail icons.
- **Canvas** and plugin modes.
- **The pins** and More. The default pins stay `scheduler`, `plugins`, `squads`, `inbox` (changed in `48bcf8f23a`); ADR-0268 §4 is amended to match.
- **At the bottom, the avatar and the settings gear.** The avatar menu holds the account, the theme switch and sign out.

The sidebar footer (user card, theme cycle, gear) is deleted, and the status bar's account segment is hidden by default.

### 3. The conversation sidebar holds conversations only

The sidebar shows the current workspace's conversations as one tree: direct conversations and group chats (Rooms) together. Top to bottom: New conversation, search with filters, the live band (§4), then the existing model unchanged: pinned → folders → the primary grouping, with its sort, filters, saved views and display options.

The `groupBy` setting applies on the expanded sidebar too. The rule that forced the team axis there (`effectiveGroupBy = merged ? "team" : groupBy`) is removed. The default becomes `team`, labelled 按群聊 / By group chat: direct conversations in one group and each Room in its own, dated inside. That is what the expanded sidebar draws today. Desktop, collapsed peek and phone drawer then agree.

### 4. A live band lifts what needs you

Above Pinned, two sections appear on their own and disappear when empty:

- **需要你 / Needs you**: a tool waiting for approval, an Agent question (`ask_user`) or an external elicitation, and a run that ended in error. These three signals already exist per conversation (`useSessionNeedsYou`, the chat run status); the list now aggregates them. A finished but unread conversation does not count; it keeps its unread badge.
- **进行中 / Working**: a turn that is streaming.

A row in the band is lifted out of its usual place, the way Pinned lifts a row today, and returns there when it no longer qualifies. A row never shows twice. The rail's 对话 icon shows the Needs-you count, so the band's news reaches every route.

Two row actions:

- **Mark handled** clears an error from the band. It records the failed run it acknowledges, so a new error lifts the row again.
- **Snooze** (1 hour, tonight, tomorrow) takes any row out of the band until the time comes. An approval or a question cannot be cleared from the band; it leaves only when answered.

Both are personal attention state, like unread. They live on the per-person `sessionState` row and sync to paired devices with it.

### 5. A new conversation has three doors

- **The sidebar's New conversation** (with the ⌘N keycap). It always starts a direct conversation; the scope bug is fixed by passing the direct scope.
- **⌘N** and the File menu.
- **The "+" on a group-chat row.** It opens the same welcome with a scope chip, "在「前端评审」群聊里开始" (Start in the 前端评审 group chat). It hides the engine control, because a Room routes by member, and hints at @-mentions. As with a direct start, the conversation is created on send.

The "+" menu, the group hover "+" and the right-click New conversation are removed. "Join via invite" moves to ⌘K and the File menu. The empty list shows one line of text instead of a button. `/clear` stays a composer command.

### 6. The welcome is a launcher

Top to bottom:

- **The greeting.**
- **The context bar.** The workspace name is read-only. Then the repository, the branch and checkout or worktree, all chosen for this conversation.
- **The composer.** It follows ADR-0268 §4: engine, model, effort, permission, attach and send stay visible, and everything else goes into More, including Mode, routing, plugin slots, web and sandbox, voice and the character. A character is a preset that pre-fills the four controls.
- **Starter suggestions.** Clicking one fills the composer and never sends. They follow the context: a workspace with a repository gets coding starters; one without gets general ones (draft a document, organise material, research, plan); a chosen character brings its own example prompts; a group chat gets @-member examples. There is always a row.
- **The shortcut hints.**

The minimal/rich switch stays and shows the current mode as a two-state control (it used to name the other mode). Minimal is the default. Rich adds the date, a larger greeting and the usage overview. The "Continue" list is removed in both modes.

### 7. The welcome's choices belong to the conversation it starts

Every choice on the welcome applies to the conversation it will create. A changed control offers **设为默认 / Set as default**, which is the only way the welcome writes a default.

The branch chosen in the context bar is checked out when the first message is sent, not when it is picked. If another conversation is using that checkout (`useLocalCheckoutPeers`), the send asks first and offers a worktree instead (ADR-0268 §5). Without a git bridge the branch control is not shown: `MOCK_BRANCHES` and the swallowed failure are deleted.

### 8. A missing model is said on the welcome

When no model can be reached (the gap `deriveSetupGaps` already detects), the welcome shows an inline card, "还没有连接模型" (No model connected yet), with a Connect model action, and the send button is disabled. This applies to everyone, not only to people who skipped onboarding. The finish-setup bar drops this gap and keeps the others. The runtime gate, which replaces the welcome when a paired Host is unreachable, is unchanged.

### 9. The title bar and the status bar

- **Title bar.** It loses the workspace switcher (§2) and the search caret with its go-to menu: the search pill opens ⌘K, which already finds conversations and pages. The branch chip stays.
- **Status bar.** The branch also stays here; it owns the git file watcher. The run-state readout is deleted, because the live band and the rail badge carry it. The account segment is hidden by default (§2).
- **Customize.** The six Customize entries open one editor; four are right-click menus. Only the one that lived on the deleted sidebar footer goes away.

### 10. The collapsed dock keeps no rail

The chat dock starts collapsed and, collapsed, draws nothing: `workbenchRailPersistent` stays off by default, as the code has it. It opens from the title bar toggle or its shortcut. ADR-0098's "default on" is amended.

### 11. The words

| Concept | 中文 | English | Avoid |
|---|---|---|---|
| A thread with the assistant | 对话 | conversation | 聊天, 会话; Chat, session (in UI copy) |
| A Room (ADR-0252) | 群聊 | group chat | 团队, Teams; 房间 |
| A Squad (ADR-0140) | 小队 | Squad | 代理团队, Agent 团队, agent team |
| The acting model-driven worker | Agent | Agent | 智能体, 代理 |
| The runtime that runs a turn (Claude Code, Codex, built-in) | 引擎 | engine | 代理运行时, 运行时 (in UI copy) |
| A preset persona with prompt and defaults | 角色 | character | — |

代理 stays only for the network proxy. An IM group that a Room binds to is IM 群 / IM group. A word changes only where it means the concept in the table: 会话 for a terminal, browser or sign-in session, or 团队 for an organisation's team, stays as it is.

### 12. The phone follows the same rules

- **Landing.** A cold start lands on the welcome. The top bar always carries ✎ (new conversation). The list lives in the ☰ drawer, as a rail column beside the same grouping and live band as the desktop sidebar. Tapping the 对话 tab while a conversation is open opens the list.
- **The workspace chip.** The top-bar chip stays the phone's one workspace switcher; the drawer's workspace avatar only displays.
- **Glance** appears only on the rich welcome; minimal is the default here too.
- **The ⋮ menu** holds the current page's actions only. Inside a conversation that is Find, Conversation settings, Share… (sharing and export merged) and Delete. New conversation and Settings leave it.
- **Resume.** The cross-workspace auto-resume and the drawer room-button reset go with the cold-start rule. The character picker becomes reachable from the composer's More, as on the desktop.

### 13. Out of scope

The insides of the phone's Workflows, Discover and Me tabs (Me lists 63 entries) are left as they are. So are the routes behind the pins and the dock's panels.

## Considered options

- **The home as a dashboard** of what needs you, what is running and what is done, with new conversation as one entry. Rejected: the sidebar's live band carries that state next to the conversations, and a dashboard home is one more surface to keep consistent.
- **Resume when recent, welcome after a gap** (for example four hours). Rejected: the rule is hard to predict.
- **Discord-style scope icons**, with one rail icon per Room and the sidebar showing one scope at a time. Rejected: waiting work in another Room would show only as an icon badge.
- **Status as a sixth `groupBy` value.** Rejected: Needs-you would sit under Pinned and folders and would vanish when someone picks another grouping.
- **Status as a saved view only.** Rejected: nothing waiting is visible by default.
- **A WeChat-style list home on the phone.** Rejected: it contradicts the desktop's home, and Canvas, the scheduler and plugins would have no rail to live on.
- **Keep the folded rail and patch it** with a Conversations row in the sidebar. Rejected: the navigation still changes form between `/` and every other route.

## Consequences

- **Settings doors go from four to two** (rail gear, ⌘,) and the account from two to one. Without the convergence in §2 and §9, the always-visible rail alone would have made settings five.
- **New per-person fields on `sessionState`** for snooze and the acknowledged error run. They sync to paired devices like unread. They are not indexed, so the Dexie schema version does not change unless a query needs an index.
- **Some defaults live in `packages/plugin-contract`**: the status-bar segment defaults in `types/shell/bars.ts` and the settings types. Changing them invalidates the authoring-kit pin, which is rebuilt after merge.
- **The words change across both locales.** Several hundred zh-CN strings and their en counterparts move. Each is classified by meaning, by namespace and key, never replaced across the board. Tests that assert on copy and the docs site's UI references follow.
- **Shared code.** The desktop sidebar, the phone drawer and the `/conversations` manager share `conversation-list-model.ts`. The live band is added to the list model once and drawn by both lists. The manager page keeps its flat list.
- **E2E.** Specs that relied on auto-resume or on the sidebar's navigation rows need updating.
- **Phasing.** The phases are in `docs/plans/2026-12-12-home-and-shell.md`.
