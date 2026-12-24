---
title: "0273 — The desktop pet is an Agent you talk to in one conversation"
description: "Supersedes ADR-0058 and amends ADR-0219. The desktop pet talked through a second, weaker chat: an 80-token single-line reply from the right-click popup, a private transcript table, history pasted into the system prompt, memory read but never written, the user's own words refused by a PII gate the main chat does not apply, no streaming, no links, and a popup window destroyed fifteen seconds after it hid. Most of the subsystem was a nurture game whose state had to be mirrored across windows. The pet is now one Agent the person picks, with one long-lived conversation in the main chat model. It has two windows: the pet figure on the desktop and a glass pet card that shows that conversation, a compact composer and an activity tray of work that needs you, is unread or is working. The card is a view over the main window's runtime and never runs a turn itself. The pet may start messages on its own (greetings with the day's agenda, briefs on a confirmed watch list, schedule reminders) within caps, quiet hours and do not disturb, and plugins, workflows and other conversations' Agents may deliver labelled messages into its conversation. Nurture is deleted. The pet keeps its skins, expressions, drag and throw, and eye follow."
---

# ADR 0273 — The desktop pet is an Agent you talk to in one conversation

**Status:** Accepted (2026-12-20). Partly implemented: P1 work packages WP1, WP2 and the remote part of WP7 (nurture deleted, `petState`, the native figure menu, the slim remote page), WP3 (the first-open pick with the built-in template, the pet conversation pinned at the head of the lists, Clear conversation, the change-pet rule, and the remote page's way into the conversation), WP4 (the pet card's bridge and view; the store-less message renderer; the figure's unread badge and bubble), WP5 (the pet card window beside the figure with pin, glass tiers and collapse, the card shortcut and its offer, the full-screen setting), and WP6 (the figure's expression follows the pet conversation); plan `docs/plans/2026-12-20-pet-conversation-companion.md` (stages P1–P4).
**Date:** 2026-12-20
**Supersedes:** [ADR-0058](./0058-desktop-pet-subsystem). Its skin, renderer, drag-and-throw, hatch-import and skin-backup records stay true and are restated below where they still bind.
**Amends:** [ADR-0219](./0219-pet-console-remote-care). Remote care becomes a slim remote pet page (§12).

**Related:**
- [ADR-0270](./0270-the-home-starts-a-new-task-and-every-entry-has-one-place): the words *conversation*, *needs you*, *unread* and *live band*. The activity tray (§8) is the pet card's version of the live band, built on the same signals.
- [ADR-0199](./0199-an-agent-variant-follows-its-base): the pet is read through `resolveCharacterById`, so a variant overlay applies.
- [ADR-0198](./0198-a-runs-capabilities-are-granted-not-patched): a pet push or delivery customises its run with capability grants, never by editing resolved send options.
- [ADR-0225](./0225-the-tray-panel-is-a-glance-surface-assembled-from-modules): the tray panel. Its fleet rows gain the acknowledgement of §8.
- [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds): module manifests and typed topics. The pet stays one module; its settings, agent tools, workflow node and plugin API are manifest contributions.
- [ADR-0075](./0075-voice-tts-subsystem): voice. Live voice moves into the pet card in P4 (§11).
- [ADR-0236](./0236-built-in-prompts-are-owned-slots-behind-one-prompt-center): the pet's push and template prompts are registered prompts.

**Evidence:** a design and grilling session on 2026-12-20, which settled every decision below with the user. Code facts were read on `dev` at `6548df4602`; platform facts were read from the pinned Tauri 2.12.2, window-vibrancy 0.8.1 and tauri-nspanel sources in the local Cargo registry.

## Context

### The pet's chat was a second, weaker chat

The pet had its own conversation path beside the main chat, and every part of it was smaller:

- Typing in the right-click popup called the bubble path `speakAsPet` (`hooks/pet/use-pet-speak.ts:273`): 80 output tokens, one line, at most 200 characters (`lib/pet/bubbles/speak.ts:13,108`). The Settings → Pet chat tab used `respondAsPet` (400 tokens, 1,200 characters, `:34,133`). The same question asked from the two places got answers of different quality, and both turns landed in the same history.
- The history lived in a private table, `petConversationV2` (at most 200 pairs), and was pasted into the system prompt as a section (`lib/pet/llm/persona.ts:215`), not sent as turns.
- Memory was read (three hits) and never written, so the pet could not learn that you like something.
- The pet refused the user's own typed text whole when `scanIsClean` failed. The main chat's normal send path (`hooks/chat/agent-chat-send.ts`) does not gate the user's input; the gates there sit on steer, session peers, plugin agent turns and tool results.
- There was no streaming, no Markdown, no clickable links, no attachments, and the replies ran on the utility model.

### The windows could not hold a conversation

- The popup was destroyed fifteen seconds after it hid (`src-tauri/src/pet_window/reclaim.rs`). The draft lived in `PetTalkComposer` state and was lost when the panel remounted.
- Click-through was on by default with no hover unlock, and right-click could not reach a click-through window, so a new user could turn it off only from the tray menu (`src-tauri/src/tray/mod.rs:420`) or Settings.
- `src-tauri/capabilities/pet.json` is the only capability that covers the `pet` and `pet-popup` windows. Its `allow-pet-app-commands` set holds twelve window and position commands and nothing to open a link or pick a file.

### Most of the subsystem was a nurture game

`lib/pet/` holds 165 source files, `components/pet/` 98 and `hooks/pet/` 30. Most of them serve nurture: needs that decay, six care buttons, coins, a shop and items, achievements and a collection, eggs and hatching, XP and levels, care pause, sixteen event sources driving reactions, a journal and insights. The controller ran in the main window only, so every visual state, bubble and one-shot crossed to the pet windows over a `BroadcastChannel` mirror (`lib/pet/events/cross-window-bridge.ts`). Nurture also reached outward: five plugin hook points (`onPetLevelUp`, `onPetEvolved`, `onPetAchievementUnlocked`, `onPetUnwell`, `onPetInteract`) in `packages/plugin-contract/src/lib/plugin/contracts/plugin-points.ts:1051-1055`, the `ctx.pet` API whose only caller is the first-party `pet-daily-quests` plugin, the agent tools `pet_status`, `pet_care`, `pet_reward`, `pet_say` and `pet_show` (`lib/pet/agent-tools.ts:51-57`), the workflow nodes `action.pet.interact` and `trigger.pet.event` (`lib/pet/workflow-nodes.ts`, `lib/pet/workflow-trigger.ts`), and nine remote care commands (ADR-0219).

### What the platform already gives

- **Streaming reaches every window.** The sidecar's `claude://message` frames are emitted with `AppHandle::emit` (`src-tauri/src/claude/host.rs:56`), a broadcast, and `pet.json` already grants `core:event:allow-listen`.
- **Turns are assembled in the main window.** A desktop turn does not go through the headless Host (`cli/src/serve`). Send options (credentials, tools, module context: `resolveSendOptions`, `lib/claude/build-options.ts`) and the Dexie writes happen in the main window, so another window that wants to send must ask the main window. `lib/companion/desktop-message-source.ts` already does that for paired phones (Rust event → main-window WebView → Dexie → response), with timeline pages.
- **Background turns exist.** `runAndCaptureAssistantReply` (`lib/ai/agent/execution/run-and-capture.ts:305`) runs one turn in a session under an execution lease. Connector auto-replies, Squads and plugin agent turns use it. It does not persist the reply itself; the renderer's subscription to the same event stream does.
- **Long conversations compact.** `resolveAutoCompaction` (`lib/usage/context-breakdown.ts:390`) compacts at the SDK's threshold or a built-in fraction.
- **Attention has signals.** Conversation unread has one definition (`lib/chat/unread-sessions.ts`), *needs you* has `useSessionNeedsYou` (`hooks/chat/use-session-needs-you.ts`), and the island projection (`lib/island/projection.ts:505`) covers conversations, Squads, workflows and external agents with `blocked` (waiting for permission, a plan or input), `failed`, `working` and a ten-second `done` linger. It has no unread state and no scheduled tasks.
- **Glass is native.** Tauri 2.12.2 ships `Effect::LiquidGlassRegular` / `LiquidGlassClear` with radius, tint and interactivity, and falls back to `NSVisualEffectView` on macOS 15 and earlier when the effect list also names a classic material (`src/vibrancy/macos.rs`). Windows 11 Mica tints with the wallpaper and does not show the windows behind; Acrylic does, and window-vibrancy documents poor drag and resize performance on Windows 10 1903+ and Windows 11 22000. Linux leaves it to the compositor. An effect view follows the window's active state, and a non-activating panel is rarely key.
- **The rest is there too.** Screenshots (`lib/ui/screenshot.ts`, `getDisplayMedia`), the pet's quiet-hours setting on the shared evaluator (`lib/notifications/policy/quiet-hours.ts`), an unbound `pet.toggle-window` command (`lib/pet/command-ids.ts:10`), Character model routing (`plan` / `execute` / `utility`) and memory policy with `autoLearn` (`packages/plugin-contract/src/types/agent-config/index.ts:7140-7168`), and the per-Character skin binding (`PetCharacterBinding`).

## Decision

### 1. The pet is an Agent

The pet is one Character (Agent). Its persona, model routing, memory policy, tools, MCP servers and skills are the Character's own fields, read through `resolveCharacterById`. The pet's generated soul (species, personality, rarity) is retired. There is one current pet at a time, changed in Settings → Pet. The first time the pet card opens it asks the person to pick an existing Character or create one from a built-in pet template: warm, brief, conversational, memory `autoLearn` on. Each Character keeps its own skin through `PetCharacterBinding`. The UI word is 桌宠 / Pet, because *Companion* already names paired devices, the Browser Companion and the companion API. Today's Chinese copy mixes 宠物 (Settings, tray) and 桌宠 (Glance, search); every string that names the desktop pet becomes 桌宠. The glossary terms are in `CONTEXT.md`.

### 2. One pet conversation

Each pet has one long-lived conversation in the main chat model, a `ChatSession` bound to the pet's Character and marked as its pet conversation. It is pinned at the top of the conversation sidebar with the pet's badge and can be continued in the main window. *Delete* becomes *Clear conversation*: after confirmation it empties and recreates the conversation, and it cannot be archived. When the person changes pets, the old pet's conversation becomes an ordinary conversation: unpinned, deletable and archivable. Long histories rely on automatic compaction.

The pet conversation runs like any conversation: the main chat's default tools and permission mode, narrowed by the Character when the person narrows it; memory read and written under the Character's memory policy; the Character's `execute` routing for the person's turns. Its tool approvals appear inside the pet card.

### 3. Nurture is deleted

Deleted: needs and their decay, care buttons and cooldowns, coins, the shop, items and inventory, achievements and the collection, eggs and hatching, XP and levels, care pause, the event sources and reactions, the journal and insights, idle wandering, the soul, the old pet chat (`speakAsPet` / `respondAsPet` paths, `petConversationV2`), the focus mode as such, the quick-menu task list, the cross-window state mirror and the radar and Twin hooks into the pet. Climbing onto the tops of other windows goes too; the window enumeration behind it stays, because the fleet island uses it. The Attention Radar's report and capture settings, which sat in the pet console, move to their own Settings section.

Kept: the skin system (SVG, Live2D, Sprite v2, media packs) and its renderer, expressions and animations, `$hatch-pet` import and the agent-task launcher, skin backup, per-Character skin binding.

Data is not migrated. The nurture tables and `petConversationV2` are set to `null` in `CURRENT_SCHEMA` with a version bump; the skin tables (`petCharacterBindings`, `petModels`, `petModelFiles`, `petSpritePacks`, `petMediaPacks`) stay. None of the five tables mirrored to paired devices stays mirrored: the remote pet page draws the figure from the look (the SVG bones) in the desktop's `pet_get` answer (§12), and `petCharacterBindings` stays a local skin table.

### 4. Two windows: the pet figure and the pet card

- **The pet figure** is the existing transparent always-on-top window. It keeps expressions that follow the pet conversation (speaking while a reply streams, listening and speaking in a voice call, a cue when an unread push waits) and the highest state of the activity tray, drag and throw, and eye follow. Click-through stays as an option and is off by default. A setting, off by default, decides whether the figure shows over full-screen apps.
- **The pet card** is a new glass window that opens beside the figure, follows it when dragged, and flips to the other side at a screen edge. With the figure turned off, the card opens where it last was. Losing focus never hides or destroys it. *Pin* keeps it above other windows and on every Space; unpinned it is an ordinary window level. Esc or the close button collapses it, keeping the draft and scroll position.
- **The popup is deleted**, with `pet-popup`, `popup.rs` and its placement logic. Right-click on the figure opens a native menu: open the card, do not disturb, hide the pet, settings.
- **The global shortcut** `pet.toggle-card` has no default chord. The first card open offers to set one. It toggles the card and focuses its composer. `pet.toggle-window` keeps toggling the figure from the tray and ⌘K. (Amended 2026-12-21 in WP5: the card got its own command so the tray's and ⌘K's figure toggle keep their meaning.)

### 5. The card is a view over the main window's runtime

The pet card never runs a turn and never writes Dexie.

- It renders the pet conversation from the broadcast `claude://message` frames, filtered by session, through `applySdkEvent` (`lib/chat/sdk-message-adapter.ts`), the pure reducer the main chat and the phone's remote session view (`hooks/data/use-remote-session-stream.ts`) already share.
- While the card is open it registers in the main window as an open pane of the pet conversation, and the conversation's permission requests are sent to it. Without that, a permission request from a conversation that is not open is denied automatically (`hooks/chat/agent-chat-events.ts`).
- It sends, reads history pages and answers approvals through a request-and-response bridge to the main window, on the pattern of `lib/companion/desktop-message-source.ts`. The main window resolves send options and persists, as for any turn.
- It draws messages with the main chat's shared timeline and message renderers in a store-less mode: the account database is unlocked only in the main window, so a message part that reads or writes it draws a compact row that opens the conversation in the main window instead.
- The card window gets its own capability file with exactly what it uses: event listen, opening links in the system browser, and the window commands it calls. Attachments use the page's own file input, which needs no permission.

This rests on two facts not yet verified on hardware: a hidden or minimised main window keeps its WebView running fast enough to stream and to run pet pushes, and a background session's reply persists when its conversation is not open. Both are P1 preconditions (§14).

### 6. Glass falls back by platform

| Platform | Material |
|---|---|
| macOS 26 | Liquid Glass |
| macOS 15 and earlier | `HudWindow`, effect state forced `Active` |
| Windows 11 | Mica |
| Windows 10, Linux | Opaque rounded card with the theme surface and shadow |

The effect list always names `HudWindow` beside Liquid Glass, so the macOS fallback is Tauri's own. When the system asks to reduce transparency, every platform draws the opaque card. Acrylic is not used.

### 7. What the card holds

- A compact variant of the main composer: `@` context, `/` commands, `$` skills, attachments, screenshot and dictation, without model, mode or effort pickers (the Character decides those).
- The screenshot leaves the card and the figure out of the frame. (Amended 2026-12-22 in WP9: it is a native capture with both windows marked capture-excluded, not `lib/ui/screenshot.ts` with the windows hidden: a hidden WebView stops drawing the frame it is waiting for.)
- Streaming Markdown with links that open in the system browser, and history grouped by time.
- While the card is collapsed, a new reply, push or delivery raises a one-line bubble over the figure that fades into an unread badge. Clicking either opens the card at that message. Nothing is read aloud by default; each message has a play control.

### 8. The activity tray

A bell in the card opens the activity tray: what needs you, what is unread and what is working, in that order, across conversations, Squads, workflows, external agents and scheduled task runs. It is built from existing signals: the island projection, *needs you*, and conversation unread. Two things are new:

- **Scheduled task runs** join the projection.
- **An acknowledgement for finished work that is not a conversation** (a workflow run, a scheduled task run, an external agent): it stays as unread until opened in the main window or cleared. A finished conversation already has unread and needs nothing new. The island and the tray panel read the same acknowledgement.

A row opens its work in the main window. Approvals for other conversations are answered there, where the context is; only the pet conversation's own approvals are answered inside the card.

### 9. Pet pushes

The pet may start a message in its conversation from three sources, each with its own switch:

| Source | Rule |
|---|---|
| Greeting | Morning and evening, at the person's first activity in that part of the day, at most once per slot. The morning names today's schedule and open tasks; the evening names what got done and what is tomorrow. Without schedule data it only greets. |
| Interest brief | Searches only topics on the **watch list**. The pet proposes a topic it noticed in memory and asks in the conversation; a confirmed topic joins the list, which Settings → Pet can edit. At most two a day, and only when something is new. |
| Schedule reminder | When a scheduled item falls due, in the pet's voice. Not capped. |

Quiet hours use the pet's existing `quietHours` setting on the shared evaluator, now defaulting to 23:00–8:00; inside them only schedule reminders push. Do not disturb (the old focus mode with its presets) pauses every push and delivery and the figure's motion. Pushes stay in the app: no OS notification, and the scheduler keeps its own notifications. With the figure hidden, the tray icon shows an unread dot.

A push is a turn of the pet conversation on the Character's `utility` routing with no tools, tagged so the execution panel reports it as the pet's. (Amended 2026-12-22 in WP10: it goes through the chat's own send path, not `runAndCaptureAssistantReply`, so it streams, persists and counts as unread like any reply. Amended 2026-12-24: it is weighed again right before it is sent, and counts as told once the pet has answered; a small `utility` check settles whether the pages found are news before the conversation hears of them.) Its trigger turn is hidden. The reply carries a grey label (*Morning greeting · automatic*, *Watching: topic · automatic*) that opens that source's settings. The trigger text is locally derived (schedule, tasks, watch-list topics), so it passes `hasNoLeakingPii` before it leaves. A push missed while the app was closed is not sent later; schedule reminders follow the scheduler's own catch-up policy.

### 10. Deliveries

A plugin, a workflow or another conversation's Agent may put a message into the pet conversation:

- **Plugins**: `ctx.pet` becomes availability, a subscription to the pet's state (speaking, idle, unread) and an expression trigger, plus `deliver`, behind a new `pet:deliver` permission granted at install. The five nurture hook points and `pet:interact` are deleted.
- **Agents**: `pet_status`, `pet_care` and `pet_reward` are deleted; `pet_say` is replaced by a delivery tool that needs no approval; `pet_show` stays.
- **Workflows**: `action.pet.interact` and `trigger.pet.event` are deleted and `action.pet.deliver` is added. Workflows that still hold the old nodes are not migrated; they show the nodes as unknown until replaced.

A delivery is drawn verbatim as a card labelled with its source, with a way back to it, and enters the conversation's context so the person can ask the pet about it. No model rewrites it. Each source may deliver at most three a day, the card's menu can stop a source (Settings → Pet restores it), and quiet hours and do not disturb apply. The first-party `pet-daily-quests` plugin is deleted in `cognia-plugins` and the pin moves with the release.

### 11. Live voice in the card (P4)

A call turns the card into a call view (waveform, mute, hang up) and the figure listens and speaks. Each side's transcript joins the pet conversation turn by turn, and tool approvals appear in the card. The call controller (`lib/voice/live/controller.ts`) is reused. Its approval step stops importing the chat store and asks through the same bridge as §5, and `LiveVoiceDialog` stops being the only host.

### 12. Paired devices

ADR-0219's remote console becomes a slim remote pet page: the figure, do not disturb, and a button that opens the pet conversation in paired chat, where it is an ordinary conversation. The care, shop, rename, soul and pet-chat commands are deleted from `protocol/companion-commands.json` and its schemas; the snapshot shrinks to what the page draws, and a do-not-disturb command is added. Pet pushes run only on the desktop.

### 13. Settings → Pet

The section keeps its list-and-detail shape (ADR-0058 D16) with these panes: the pet (current Character, template), appearance (skins, import, backup), windows (figure, full-screen, click-through, card, shortcut), pushes (sources, watch list, quiet hours), deliveries (stopped sources) and do not disturb.

### 14. Delivery stages

| Stage | Scope |
|---|---|
| P1 | Pet Character and first-open pick, pet conversation, the two windows, the runtime bridge, streaming, unread badge, card approvals, glass, nurture deletion and data drop, the slim remote pet page (deleting nurture removes the remote care commands in the same stage) |
| P2 | Attachments, screenshot, dictation |
| P3 | Pet pushes, watch list, deliveries (plugin API, agent tool, workflow node), activity tray with scheduled runs and acknowledgements |
| P4 | Live voice in the card |

P1 starts only after three hardware checks: a hidden and a minimised main window keep streaming and background turns alive; an NSPanel pet card keeps Liquid Glass and the `HudWindow` fallback with effect state `Active`; a background turn in a conversation that is not open persists its reply.

## Considered options

- **Improve the pet's own chat and keep it apart.** Rejected: two chats with different models, memory and gates would keep drifting, and the pet would never reach tools, memory writes or the composer.
- **Follow the active conversation's Character.** Rejected: the pet's identity and history changed whenever the main window switched conversations.
- **Keep nurture as an optional module.** Rejected: it keeps the state machine and the cross-window mirror alive for a game the pet no longer plays.
- **One window that morphs between a capsule and a card.** Rejected: the overlay's own history (`popup.rs`) records the resize-and-reposition race that made the popup a separate window.
- **Acrylic on Windows.** Rejected for its documented drag and resize cost; Mica or opaque instead.
- **OS notifications for pushes.** Rejected: the scheduler already notifies, and the pet's messages are companionship, not alerts.
- **Interests inferred from memory without asking.** Rejected: searching sends the topics out, so the person confirms each one.
- **A model rewrite of deliveries.** Rejected: it costs a call per message and can change what the source said.

## Consequences

- The pet subsystem shrinks by most of its files; `lib/pet/` keeps skins, binding, hatch import, backup, the figure's physics and look target, pushes and deliveries.
- The plugin contract changes (`ctx.pet`, hook points, the new permission), so the authoring kit is rebuilt and repinned, and `cognia-plugins` ships a release without `pet-daily-quests`.
- `protocol/companion-commands.json` and its request and response schemas change; paired clients older than the change lose the deleted commands.
- People lose their pet's progress, inventory, achievements and old pet talk. This follows the repository's no-migration rule for local data.
- The pet depends on the main window being alive, as every desktop turn already does; the P1 checks decide whether that holds when it is hidden.
- Pet pushes spend tokens on the utility routing and are reported apart in usage.
