---
title: "0270 — The home starts a new task and every entry has one place"
description: "Opening Cognia resumed the last conversation, so the welcome was rarely seen. On `/` the navigation rail folded into the conversation sidebar and came back as icons everywhere else. A new conversation had eight doors that disagreed about scope, the workspace switcher sat in three places, welcome controls silently rewrote global defaults, a missing model said nothing until a send failed, and one thing had three names. A cold start now lands on the new-task welcome. The icon rail is always on screen and is the only place to switch workspaces. The conversation sidebar holds conversations only, and a live band at its top lifts what needs you and what is running above the existing pinned, folder and grouping model. A new conversation has three doors. The welcome's choices belong to the conversation it starts, and a missing model is said on the welcome. The phone follows the same rules, and the words are fixed: conversation, group chat, Squad, Agent, engine, character."
---

# ADR 0270 — The home starts a new task and every entry has one place

**Status:** Accepted, implemented (2026-12-13): plan stages H1–H7; acceptance (H8) has not started. Amended 2026-12-16 (§6, §8): the welcome's notice, the rich overview and its extension points. Amended 2027-01-02 (§2–§4): the left side names its places, says what each conversation waits for and can be folded, floated or hidden. See the amendments at the end.
**Date:** 2026-12-12

**Related:**
- [ADR-0268](./0268-daily-coding-drives-official-harnesses-through-one-converged-loop): §4 names the default pins and asks for threads grouped by status, with settle and snooze. This ADR keeps the pins the code has today and builds the status grouping as the live band (§4). Amended.
- [ADR-0015](./0015-mobile-v2-completion): the phone shell. §12 gives the phone the desktop's home rules. Amended.
- [ADR-0098](./0098-persistent-workbench-rail): the collapsed dock keeps no rail by default (§10). Amended.
- [ADR-0191](./0191-the-web-shell-lets-each-column-draw-its-own-header): the web rail header no longer carries the workspace switcher; the icon rail does (§2). Amended.
- [ADR-0252](./0252-a-room-talks-a-squad-works-a-delegation-promises): Room and Squad. A Room's UI name becomes 群聊 / Group chat (§11), and `CONTEXT.md` follows.
- [ADR-0122](./0122-first-run-onboarding): a first-run starter task still lands inside its conversation.
- [ADR-0193](./0193-one-guide-kit): setup reminders. The missing-model gap moves from the finish bar to the welcome (§8). Since the 2026-12-16 amendment it is drawn on the composer, not as a guide callout.
- [ADR-0214](./0214-the-chat-dock-is-a-tabbed-browser-that-remembers-each-task): the chat dock. Unchanged apart from §10.
- [ADR-0225](./0225-the-tray-panel-is-a-glance-surface-assembled-from-modules): Glance. On the phone it shows only on the rich welcome (§12). Since the 2026-12-16 amendment the desktop's rich welcome is a Glance surface too. Amended.
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds): module manifests (§14). The 2026-12-16 amendment adds two UI-manifest contributions, `welcomeNotices` and `welcomeStarters`.
- [ADR-0165](./0165-ambient-cost-visibility-and-the-optimization-loop): spend stays opt-in on the rich overview.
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

**Amended 2027-01-02:** the rail is 64px wide and carries its names (B1), and focus mode hides it on the chat workspace (B6).

The 56px rail is drawn on every route, `/` included, and the sidebar never hosts the navigation. Top to bottom:

- **The workspace switcher.** It is the only one on the desktop. The title bar and the welcome no longer switch workspaces.
- **One 对话 (Conversations) icon** with a count of what needs you (§4). Rooms have no rail icons.
- **Canvas** and plugin modes.
- **The pins** and More. The default pins stay `scheduler`, `plugins`, `squads`, `inbox` (changed in `48bcf8f23a`); ADR-0268 §4 is amended to match.
- **At the bottom, the avatar and the settings gear.** The avatar menu holds the account, the theme switch and sign out.

The sidebar footer (user card, theme cycle, gear) is deleted, and the status bar's account segment is hidden by default.

### 3. The conversation sidebar holds conversations only

**Amended 2027-01-02:** the controls come first and New conversation second, rows lead with their title, and one list serves every placement (B2, B4).

The sidebar shows the current workspace's conversations as one tree: direct conversations and group chats (Rooms) together. Top to bottom: New conversation, the views the user pinned (none by default), search with filters, the live band (§4), then the existing model unchanged: pinned → folders → the primary grouping, with its sort, filters, saved views and display options.

The `groupBy` setting applies on the expanded sidebar too. The rule that forced the team axis there (`effectiveGroupBy = merged ? "team" : groupBy`) is removed. The default becomes `team`, labelled 按群聊 / By group chat: direct conversations in one group and each Room in its own, dated inside. That is what the expanded sidebar draws today. Desktop, collapsed peek and phone drawer then agree.

### 4. A live band lifts what needs you

**Amended 2027-01-02:** each row leads with one status ring, and a waiting row says what it waits for (B3).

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

**Amended 2026-12-16:** Rich replaces the usage overview with a summary line and a Glance overview (A3), modules can add starter suggestions (A4), and the rich welcome gains one plugin point (A5).

### 7. The welcome's choices belong to the conversation it starts

Every choice on the welcome applies to the conversation it will create. A changed control offers **设为默认 / Set as default**, which is the only way the welcome writes a default.

The branch chosen in the context bar is checked out when the first message is sent, not when it is picked. If another conversation is using that checkout (`useLocalCheckoutPeers`), the send asks first and offers a worktree instead (ADR-0268 §5). Without a git bridge the branch control is not shown: `MOCK_BRANCHES` and the swallowed failure are deleted.

### 8. A missing model is said on the welcome

When no model can be reached (the gap `deriveSetupGaps` already detects), the welcome shows an inline card, "还没有连接模型" (No model connected yet), with a Connect model action, and the send button is disabled. This applies to everyone, not only to people who skipped onboarding. The finish-setup bar drops this gap and keeps the others. The runtime gate, which replaces the welcome when a paired Host is unreachable, is unchanged.

**Amended 2026-12-16:** the card becomes a strip on the composer fed by a notice queue (A1), or the starter row on a first run (A2), and the model chip stops naming a model it cannot reach.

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

## Amendment — 2026-12-16: the welcome's notice, the rich overview and its extension points

**Evidence:** a review of the shipped welcome on 2026-12-16, with a clickable prototype of four notice placements and two rich layouts. Code facts below were read on `dev` at `c945a28799`.

### Why

- **The missing-model card did not belong.** §8 shipped as a `GuideCallout` card in `EmptyChatState`'s `noticeSlot`, between the greeting and the composer (`components/onboarding/welcome-no-model-card.tsx`). It was the only tinted block on a neutral page, wider than the composer and drawn in another visual language, and it pushed the composer about 180px down. The model chip under it still named a model while none could be reached, and the disabled send gave no reason. The card offered one "Connect model" and did not say that there are three ways to connect: subscription sign-in, an API key, or a model running locally.
- **Rich was thin.** It added a bloom, a larger greeting with the date, and `WelcomeStats`: tiles and a heatmap of past usage. None of it says what needs attention now. The modules that do (what is running or waiting, today's scheduled tasks, recent conversations, quota) already exist as Glance modules (ADR-0225) and render on the tray panel and on the phone's rich welcome, but not on the desktop's.
- **The welcome could not be extended.** `plugin-points.ts` declares no `welcome.*` point. `headerExtraSlot`, `noticeSlot`, `quickActionsSlot`, `statsSlot` and `executionControlsSlot` on `EmptyChatState` are host props, and a module's UI manifest can only fill canonical points, so neither plugins nor modules reach the greeting, the notice, the starters or the rich band. Two things do reach the welcome: the `chat.input.*` slots, because the welcome composer is the real `Composer`, and, on the phone, plugin Glance modules, because the phone's rich welcome renders `MobileGlanceHome`.

### A1. A notice sits on the composer

The welcome shows at most one notice, and it is part of the composer: a one-line strip inside the composer's border, above the context bar. It names the problem, says what still works, and carries one action. When the notice clears, the strip collapses and nothing else moves. A conversation's own composer keeps its existing warnings.

Notices come from a queue that the welcome owns. A source is a component that renders nothing and reports, as data, the notice it has right now (`useWelcomeNotice`), under an id and a static priority. The shells mount device-wide built-in sources (such as a missing model), and a manifest module contributes its own in its UI manifest (`welcomeNotices`, ADR-0250 §14), while the welcome is on screen; a route-scoped built-in source (such as the selected model's quota) is computed per pane (`useWelcomeQuotaNotice`) and weighed against the queue by priority (`useCurrentWelcomeNotice`) so split panes with different routes never share each other's notice or model picker. The welcome takes the active notice with the highest priority and draws it itself, so every notice looks the same. A notice may hold the send (`blocksSend`): the send button stays disabled with the notice's reason as its tooltip, and the box stays writable. Plugins cannot contribute notices, because a notice can hold the user's send.

A notice is only for a condition that stops or degrades the next send from this composer. Two built-in sources ship:

- **No model can be reached** (from the setup status, highest priority, holds the send). Its action offers the three ways to connect; each opens the setup flow at the model step with that way chosen.
- **The selected model's account is out of quota** (from the subscription quota readings, does not hold the send). It says when the window resets and offers to pick another model. It applies only where the composer's route can be matched to a quota reading, which `build-quota.ts` keys by `${provider}:${providerAccountId}`.

An unreachable paired Host keeps the runtime gate that replaces the welcome (§8). An available update keeps the update center, and the other setup gaps keep the finish-setup bar: none of them is about this send.

### A2. A missing model on a first run

On a first run, meaning the setup flow has never reached a first real output on this device (`OnboardingProgress.completedAt` is absent), the missing-model notice takes the starter row instead of the strip: the row shows the three ways to connect as three small cards, since no starter can be sent without a model. After a first run the strip (A1) is used. Either way the model chip reads 未连接模型 / No model connected, dashed with a key, and opens the three ways instead of a model list, and the disabled send explains itself on hover. `WelcomeNoModelCard` and the `noticeSlot` prop are deleted.

### A3. The rich welcome shows a Glance overview

Minimal stays the default launcher, unchanged. Rich becomes the opt-in overview:

- **A summary after the date**, such as "2 things need you · 1 task running", from the `fleet` slice's counts (awaiting plus failed; working plus running workflows). Each part scrolls to the fleet card when that card is on screen; otherwise the line is plain text. With nothing to report there is no summary.
- **The Glance modules below the starters**, in a grid that reflows with the pane's width, from the snapshot the main window already builds for the tray (`useGlanceSources`, platform `desktop`). The layout is its own setting, `AppSettings.welcomeGlanceLayout` (`GlanceHomeSettings`), versioned like the tray's and the phone's and able to copy either. A **Customize** button opens the same `GlanceLayoutEditor` and presets. By default `fleet`, `recents`, `agenda`, `quota` and `usage` show; `activity` and `pet` are available but hidden; `quick` is not offered on the welcome, whose composer and rail already are the quick actions.
- **Plugin modules**, declared through `manifest.glanceModules[]` or `ctx.glance.register()`, are listed in the editor and show once the user turns them on, as on the tray and the phone (ADR-0225: new entries are opt-in). The host draws them with its own components.
- **Quiet modules stay off.** A module with nothing to say right now is not drawn (`speaksOnHome`, moved from the phone into `lib/glance/` and shared). A new device sees a **Get started** module instead (`start`, a new built-in Glance module): open a project folder, start a conversation in a group chat, create a scheduled task. Each item is checked against live state: a workspace with a root folder, a group-chat conversation with a message, a scheduled task. The module goes away when every item is done or the user hides it. A missing model is not an item: the welcome's notice already owns it (A1, A2).

`WelcomeStats`, `lib/chat/welcome-stats-prefs.ts` and `AppSettings.welcomeStats` are deleted: the `usage` module carries the numbers, with spend still opt-in (ADR-0165 §2), and `activity` carries the heatmap. The phone's rich welcome already is a Glance surface; it gains only the shared quiet rule and the `start` module.

This is not the dashboard home rejected above. The home is still the minimal launcher by default, and the overview is the modules the tray and the phone already show, not another surface to keep consistent.

### A4. Modules can add starter suggestions

The starter row keeps its precedence: a group chat's @-examples, else the chosen character's examples, else the suggestions for the workspace's context. Modules can add to those suggestions. A manifest module lists them in its UI manifest (`welcomeStarters`): an id, a Lucide icon name, full i18n keys for the title and the prompt, the context it fits (`workspace`, `general` or `any`), an order and, optionally, an on-by-default boolean setting the prompt depends on (`setting`, a dotted path into `AppSettings`). A starter is hidden while its setting is off, so the row never offers a prompt the turn cannot carry out. The built-in coding and general sets stay the welcome's own, ordered 10 to 40, and a contribution may sort between them. The row shows the first four for the context and puts the rest behind a compact More suggestions (`⋯`) button so the control stays alongside the starters without adding a full-width chip. A click still fills the composer and never sends (§6). Plugin starters are not part of this amendment.

### A5. One plugin point on the rich welcome

A canonical UI point, `welcome.section` (form factor `block`), is mounted at the end of the rich welcome, below the overview, on every shell. Plugins, and modules through `slots`, can draw a full-width section there. The minimal welcome gets no new point: the composer's `chat.input.*` slots and the starter row stay its only extension surfaces, so nothing competes with the box. The greeting and the notice strip have no points.

### Considered options

- **Only the model chip carries the missing model.** Rejected: a first-time user may never read the toolbar, and nothing says why the send is held.
- **A status pill under the greeting.** Rejected: it sits farthest from the send it explains, and it wraps in a split pane.
- **A two-column rich welcome** with a sticky column of Glance modules. Rejected: the composer leaves the centre, switching modes moves it further, and a split pane cannot hold two columns.
- **Keep `WelcomeStats` next to the overview.** Rejected: two readouts of the same usage.
- **Plugin notices.** Rejected: a plugin could hold the user's send.
- **`welcome.*` points on the greeting or on the minimal welcome.** Rejected: the minimal welcome's job is the composer.

### Consequences

- **`packages/plugin-contract` changes:** the `start` module id, `GlanceHomeSettings` and `AppSettings.welcomeGlanceLayout`, the removal of `welcomeStats` and its prefs, and the `welcome.section` point. The authoring-kit pin is invalidated and rebuilt after merge.
- **The module kernel gains two UI-manifest contributions,** `welcomeNotices` and `welcomeStarters`, with their generated registries, `MODULES.md` and the module gates.
- **The onboarding route** accepts the chosen way to connect, so each of the three ways opens the model step on that choice.
- **The quota notice depends on matching a route to a reading.** If the composer's route cannot be matched to a quota reading, that source does not ship and the plan returns to this decision.
- **Tests and E2E** that rely on `welcome-no-model` or `WelcomeStats` change with them.
- **Phasing** is in `docs/plans/2026-12-16-welcome-notice-overview-extensions.md`.

## Amendment — 2027-01-02: the left side names its places and can get out of the way

**Evidence:** a clickable prototype of the whole desktop shell, tuned over two rounds, and the built page checked in a browser. Code facts below were read on `dev` at `0d4b639b40`.

### Why

- **The rail could not be read.** Its icons were illustrated artwork by default, each in its own colours, and their names appeared only on hover. Someone who had not learned the icons had to point at each one.
- **Rows said who and when, not what.** Every row opened with a 20px avatar, so titles started late and the avatars drew the eye first. The live band said that a conversation needed the user, but not why: an approval, a question and a failed run looked the same until opened.
- **A folded list left nothing behind.** The way back was a button in the chat header, the welcome had none, and nothing on screen said that another conversation was running or waiting, apart from a count on one icon.
- **The list existed in two forms.** Docked right, or floating over a folded rail, it fell back to the older flat list with its own title row, so folding or moving the list changed what was in it.
- **The floating list was drawn under the chat.** The chat column is isolated and comes later in the document, so the floating list's top and bottom sat behind the header and the composer.

### B1. The rail carries its names

The rail is 64px wide: an 18px line icon over an 11px name. A tooltip appears only where it adds something: a shortcut, or the rest of a name the column cut short. 对话 is named **Chats** in English, because "Conversations" does not fit at that size; everywhere else the word stays as §11 has it. The left side always draws line icons, and group chats keep the avatar their owner chose. The icon-style setting still governs the settings sidebar, Glance and the phone's navigation, and its label says so.

### B2. The list opens with its controls

The first row is the list's controls, on the chat header's height: the fold button (or, under a title bar that has it, the list's name), search, filter and the ⋯ menu. Search rests as an icon and takes the row while it is in use. How far a search looks appears once there is a query. New conversation follows as a plain row with a plus, then the pinned views. It carries no fill: a solid button outshouts the live band below it, and a soft one looks like the open conversation.

Rows are 30px, or 24px in compact density. Every title starts at the same place; who the conversation is with follows the title as a 16px avatar. The open conversation has the full surface colour and a heavier title. Direct conversations are headed by their dates, which stick while their rows scroll, and no "Chats" heading stands above them. A group chat with no conversation yet is one line, and clicking it starts its first conversation in the welcome (§5).

### B3. One ring for run state, and a line for what it waits for

A conversation's live state is one mark everywhere: a turning arc is running, a dashed ring is waiting, a broken ring failed. Each state has its own shape, so none depends on colour. A row under 需要你 / Needs you also says what it waits for: the command or file to approve, that a question or a form is open, or the error that ended the run. The words come from the same signals as the band (`hooks/chat/use-needs-you-lines.ts`).

### B4. One list, wherever it stands

Docked left, docked right, or floating, the list is the same tree with the same controls. On the right its first row is mirrored, so the fold button stays at the window's edge. The floating list stands above the chat.

### B5. What a folded list leaves behind

- **In the chat.** The chat header starts with what the list's corner held: the button that opens it and New conversation, at the same x. The welcome has no header, so the button floats there on the same row. In a split only the pane beside the list draws them. With a title bar, the bar's own toggle opens the list.
- **In the rail.** While the list is off screen, folded or on another page, up to four conversations that wait or run appear under 对话 as rings around the first character of their title, the waiting ones first. The tooltip and the accessible name give the title and the reason. Clicking one opens it. How many fit depends on the height the rail has left.
- **On hover.** Pointing at 对话 floats the folded list, as the window's edge already does. Clicking 对话 opens it for good.

### B6. Focus mode

Focus mode hides the rail and the list together, and gives back exactly what was there before. It belongs to the chat workspace: going to another page, to Canvas or to a plugin view ends it, and so does asking for the list or the rail. It is not saved. ⌘. (Ctrl+.) turns it on and off, except in a terminal or a code editor, which keep that chord. The menus are the View menu, the title bar's layout menu, the command palette and, in a shell with no title bar, the conversation's ⋯ menu. While the rail is hidden, the chat header also says how many conversations need the user and lists them with their reasons.

### Considered options

- **Keep icons only and improve the tooltips.** Rejected: a name that needs a hover cannot be scanned.
- **Put the names beside the icons.** Rejected: a second column of text next to the conversation list competes with it.
- **Fold the rail together with the list.** Rejected: §2 stands. The rail stays when the list folds, and only focus mode, which the user asks for, hides both.
- **Keep the last-open list as tabs over the chat while folded.** Rejected: a second conversation strip, which ADR-0214 already removed.
- **Keep the illustrated icons as an option on the rail.** Rejected: at 18px over a name they blur, and two icon languages side by side are what made the left side look unfinished.

### Consequences

- **`packages/plugin-contract` changes only in comments** (the rail's width and what the icon-style setting governs). The kit follows with its next rebuild.
- **The rail's width is one constant**, `GUILD_RAIL_WIDTH_PX`. The chat-row budget and the fold animation read it.
- **The team artwork mapping is deleted** with its tests. The artwork files stay for the surfaces that still use them.
- **Tests and E2E** that looked for the list's older header, search row or accent bar change with it.
