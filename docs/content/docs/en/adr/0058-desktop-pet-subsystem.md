---
title: ADR-0058 — Desktop Pet Subsystem
description: "Backfills the architecture record for the pet subsystem (components/pet/, lib/pet/, hooks/pet/, stores/pet/, types/pet/, src-tauri/src/pet_window/) against its actual, current shape — a three-window-role model (main/overlay/popup), a Dexie-vs-Zustand state split, a subsystem-agnostic event bus, and a three-skin (SVG/Live2D/sprite-v2) renderer — none of which is recorded anywhere else. Also records this wave's additions: unified drag/throw physics between the browser widget and the Tauri overlay, an opt-in ambient Twin-awareness signal, a global hotkey + persisted custom-shortcut fix, macOS window-climbing, tray quick actions/mood display, and Codex-compatible sprite-pet imports. Amended 2026-09-25 (D9–D11): the pet is desktop-shell only end to end, a summon switches it on through one owner, radar reports reach it with an Open Insights action, and ⌘K and bindable shortcuts reach it. Amended 2026-10-04 (D12–D13): the overlay and popup are correct across DPI, monitors, focus and the window lifecycle, pet settings writes are serialized across windows, only one pet shows at a time, and the plugin pet API is complete, permission-gated and honest about what it granted. Amended 2026-11-06 (D16): there is no /pet page; the console is the Settings → Pet section, a list-and-detail pane with Appearance & settings as a rail item."
---

# ADR-0058 — Desktop Pet Subsystem

**Status**: Accepted (2026-07-01); amended 2026-09-25 (D9–D11), 2026-10-04 (D12–D13), 2026-11-06 (D16); **superseded 2026-12-20 by [ADR-0273](./0273-the-desktop-pet-is-an-agent-you-talk-to-in-one-conversation)**
**Authors**: Max Qian + Claude
**Supersedes**: `docs/superpowers/specs/2026-06-02-pet-system-design.md`, `docs/superpowers/specs/2026-06-05-pet-llm-deepening-design.md`

## Context

The pet subsystem is one of the largest in the repo (127+ co-located test files spanning `components/pet/`, `lib/pet/`, `hooks/pet/`, `stores/pet/`, `types/pet/`, `src-tauri/src/pet_window/`) and, unlike every other subsystem in the Subsystem Map, had no ADR. It grew from two design docs — 2026-06-02 (the original nurture-loop + SVG-skeleton spec) and 2026-06-05 (the LLM-deepening + performance-audit follow-up) — both of which explicitly deferred work that has since shipped:

- The 2026-06-02 spec's "Out of scope" section deferred the **Tauri transparent always-on-top desktop-pet window** ("no new Tauri window / no new Rust") and **Lottie/Rive/sprite-sheet skins** — both now implemented (the `overlay`/`popup` window roles below, and the Live2D skin).
- The 2026-06-05 spec's goal statement deferred **Shimeji-style window-climbing** ("behavior richness... explicitly out of scope this wave") — now implemented (experimental, Windows + macOS).

This ADR records the architecture as it actually stands, then documents the interaction-unification / Twin-awareness / platform-capability work added in this pass.

## Architecture

### Window-role model

The pet's Next.js route tree is shared across three Tauri webview roles, resolved once by `lib/pet/window-role.ts:getPetWindowRole()` from the window label:

| Role | Window label | Route | Owns |
|------|-------------|-------|------|
| `main` | `"main"` | (app shell) | The event bus + controller (XP/needs/progression) + `PetMainRuntime` (voice, bubbles, appearance publishing); the in-app widget was retired (D14, D15) |
| `overlay` | `"pet"` | `/pet-overlay` | Presentation only — the transparent, always-on-top, frameless sprite window (`components/pet/pet-overlay-view.tsx`) |
| `popup` | `"pet-popup"` | `/pet-popup` | Presentation only — the right-click quick-menu + talk composer, a dedicated window (not a resize of the overlay, to avoid a resize/reposition race — see `src-tauri/src/pet_window/popup.rs`) |

`components/pet/pet-mount.tsx` mounts the controller/event-bus/command-registration logic **only** in the Tauri `main` window (web and mobile are excluded by the shared availability gate) — `overlay`/`popup` explicitly no-op, so XP is never double-awarded across windows. Cross-window state (visual state, bubbles, one-shots, user interactions) flows over a `BroadcastChannel` bridge (`lib/pet/events/cross-window-bridge.ts`).

### Data flow

```
subsystems (chat/agent-team/goal/scheduler/connector/terminal/workflow/twin/radar)
    → lib/pet/events/sources/*.ts (thin adapters, one per subsystem)
    → PetEventBus (lib/pet/events/pet-event-bus.ts — singleton, mirrors lib/connectors/bus.ts)
    → lib/pet/runtime/pet-controller.ts (serialized promise chain)
         ├─ lib/pet/runtime/apply-event.ts → XP/needs/growth (pure)
         ├─ lib/pet/state/reducer.ts → PetVisualState (pure)
         └─ lib/pet/achievements/check.ts
    → Dexie (lib/db/pet.ts) persists the durable PetProfile
    → stores/pet/pet-store.ts (Zustand — ephemeral visualState/oneShotQueue/bubble only, nothing persisted since D15)
    → hooks/pet/use-pet.ts (Dexie useLiveQuery + lib/pet/runtime/pet-view.ts's pure view derivation)
    → components/pet/pet-renderer.tsx → skins/{svg-skin.tsx | live2d-skin.tsx | sprite-v2-skin.tsx}
```

**Dexie vs. Zustand split** is deliberate: the durable record (profile, needs, XP/level/stage, achievements, bindings) lives only in Dexie and is read reactively in the unlocked main window. `usePetStore` (Zustand) also holds a transient, read-only profile projection for the overlay and popup, which do not unlock an account database. `PetMainRuntime` publishes this projection and the active binding over the existing pet bridge; `usePet` consumes it in secondary windows. The projection reuses `projectPetProfileForSync`, replacing the provider fingerprint with the mirror sentinel and carrying generated bones. Bridge startup publishes the current snapshot even if an overlay's initial request arrived before main mounted; runtime teardown clears it. Nothing in it is persisted since D15 (it used to keep the retired widget's `{ minimized, position }` under `cognia-pet-ui`). The secondary routes keep both route and locale-loading fallbacks empty, so the main workspace startup animation never paints into a pet window (2026-10-18).

### Event bus

`PetEventBus` decouples every subsystem from the pet — subsystems never import pet internals, they call `emitPetEvent(...)` through a source adapter in `lib/pet/events/sources/`. The controller maps events through a priority-ordered pure reducer (`error > waiting > review > thinking > team-run`, else needs-derived resting state) and a `PASSIVE_KINDS` set (`idle`, `inboundMessage`, `scheduledRun`, `scheduledRunDue`) whose resting state defers to a persistent `unwell` care condition rather than overriding it. Only kinds with no expressive state of their own belong there: a kind that maps to `thinking` or `happy` would have that state suppressed by `restingWithCare`, making its reducer case dead.

### Skin system

`components/pet/skins/resolve-effective-skin.ts` picks among `svg` (default, built-in vector, `motion/react` variants), `live2d` (user-imported models, lazily-loaded pixi.js canvas host with a strict-mode-safe init gate), and `sprite-v2` (validated Codex-compatible v2 atlases stored in Dexie). Imported skins fall back to SVG when their selected asset is missing or cannot render. The `PetSkin` interface (`types/pet/skin.ts`) remains the stable seam, so all three renderers share the same visual-state machine and surfaces.

## This wave's decisions

### D1 — Unify interaction physics between the browser widget and the Tauri overlay

The Tauri overlay had richer interaction (release-velocity throw physics via `lib/pet/behavior/ballistics.ts` + `lib/pet/overlay-geometry.ts`, body-zone hit reactions via `lib/pet/interaction/hit-zones.ts`) than the in-app widget (a plain `framer-motion` `drag`, no throw, no zone reactions) — a real cross-surface experience gap.

**Decision**: extract the click-vs-drag-vs-throw pointer state machine into a surface-agnostic hook (`hooks/pet/use-pet-drag-gesture.ts`) that reports deltas/velocity and lets the caller decide what "moving" means — an OS window position (overlay) or a local DOM offset (widget, via a new `hooks/pet/use-pet-widget-throw.ts` reusing the same `stepBallistic` physics against the widget's own container bounds). The widget's drag offset now persists through `stores/pet/pet-store.ts`'s pre-existing `position` field — dead code before this change (declared, documented, never read or written by `pet-widget.tsx`) — rather than adding a new one. Body-zone taps on the widget play the same local one-shot flourish the overlay does, but deliberately **do not** grant XP (XP stays on the interaction panel's explicit "Pet" button), matching the overlay's own separation between the zone flourish and the XP-granting `petted` event.

### D2 — Opt-in ambient Twin-awareness

The pet's only prior Twin coupling was one-way and LLM-side-channel-only: `lib/pet/llm/character-persona.ts` reads a Twin's precomputed, already-PII-redacted `voiceSummary` to flavor pet *speech text* when chatting through a Twin-bound `Character` — it never influenced mood/animation.

**Decision**: a new opt-in `PetSettings.twinAwareness` (default off, mirrors `proactive`/`llmSpeak`'s opt-in shape) lets the pet's mood react to a **single user-picked Twin's** background job activity via a new `lib/pet/events/sources/twin-activity-source.ts`, itself wired through the *same* `PetEventBus` every other source uses. The signal is built only from `TwinJob` metadata (`status`/`kind`/`queuedAt`/`completedAt` — numeric/enum fields with no free-text path), never Twin content (sources, chunks, the distilled profile), so no PII gate is needed on the signal itself — this is PII-avoidance by construction, a stronger and cheaper guarantee than redacting text after the fact. Two derived events: `twinBusy` (any active job; reuses the `thinking` visual state) and `twinMilestone` (a `distill`/`re-distill` job just completed; reuses `happy`). Neither is a `PASSIVE_KINDS` member (an earlier draft of this record said both were; the code never did that, and it is right): each maps to an expressive state, so listing it would suppress the very state it exists to show. Like every expressive state they are transient, and the needs-derived resting state they return to still honors `unwell`. Both carry `0` XP (purely ambient). Bubble copy is Twin-specific ("quietly going through your notes…") so the two ambient states read distinctly from ordinary background work even though they share visual states this wave.

**Rejected**: live LLM-summarized workload commentary (reintroduces a per-tick LLM call the "never touch the model pipeline / tiny token budget" rule exists to prevent); aggregating across all Twins by default (the Twin registry is explicitly multi-instance with no "primary" pointer — an explicit single selection is more legible); mapping job failures to the `error` visual state (would conflate a background twin-pipeline hiccup with "something you're doing right now failed," the highest-priority signal in the reducer).

### D3 — Global hotkey via the existing unified shortcut registry, plus a real persistence gap it exposed

A `pet.toggle-window` command (`lib/pet/commands.ts`, registered through `lib/plugin/commands/registry.ts` alongside `pet.feed`/`pet.play`/`pet.pet`) is bindable through the **existing** `ShortcutRegistry` (`src-tauri/src/shortcuts/`) — no new Rust command, since any registered command id already dispatches through `shortcut://triggered` → `lib/tray/dispatcher.ts`. `pet-widget.tsx`'s own toggle menu item now calls the same `toggleDesktopPetWindow()` the command wraps, so there is exactly one place that owns the open/close + persist logic, and it always re-queries the live OS window state rather than trusting cached component state.

Wiring this up surfaced a pre-existing gap: custom (non-built-in) shortcut bindings only ever lived in Rust's in-process registry, which only re-seeds the three hardcoded built-ins on boot — any user-bound custom chord silently vanished on every restart. Fixed generically in `lib/shortcuts/registry.ts` (not scoped to the pet hotkey alone) by persisting custom bindings to `cognia.store.json` (via `lib/tauri/store.ts`, the same file tray layout/autostart already use) and re-applying them during `hydrate()`.

### D4 — macOS window-climbing (Shimeji-style perching)

`src-tauri/src/pet_window/surfaces.rs`'s perchable-surface enumeration was Windows-only (`EnumWindows`); the pure filter/sort layer (`filter_and_sort_surfaces`) was already platform-independent. A macOS `platform::enumerate()` was added using `core-graphics`/`core-foundation` (already a macOS-target dependency for the automation backend — no new crates) via `CGWindowListCopyWindowInfo`, with self-exclusion by `kCGWindowOwnerPID` against `std::process::id()` (catches every window of this process — main/overlay/popup — at once, simpler than Windows' per-label HWND list and needs no AppKit/`NSWindow` interop). Linux stays on the existing empty stub: Wayland has no stable cross-app window-geometry API (a deliberate compositor security boundary), and X11-only support was judged not worth the maintenance surface for a shrinking minority of Linux sessions. `PetWanderSettings.climbWindows` and the settings UI now say "Windows and macOS only"; the toggle is disabled with an explanatory hint on Linux (`lib/tauri/os.ts:isLinuxPlatform`).

### D5 — Tray mood display + quick actions

`TrayStateSnapshot` gained an optional `pet` field (optional, not required, so existing synthetic test snapshots didn't need updating) populated by `lib/tray/state-snapshot.ts` from the same `computePetView` lazy-decay path the widget itself uses. `lib/tray/status-section.ts` shows a coarse 3-band emoji mood row (not exact percentages — the tray is a screenshot-able OS surface) and a lowest-priority `petNeedsAttention` tooltip/status state (behind automation/goal/streaming). A new `tray.pet` submenu (Feed/Play/Pet + a settings link), gated by `when: "pet.enabled"`, dispatches through the same `pet.feed`/`pet.play`/`pet.pet` commands D3 introduced — zero new Rust-side dispatch logic, since `{kind: "command", commandId}` tray payloads already route through `executeCommand`.

### D6 — Codex-compatible v2 sprite pets through the existing skin seam

The external `$hatch-pet` workflow produces a fixed v2 contract (`pet.json` plus a PNG/WebP `1536×2288` atlas). Cognia does not execute that filesystem-oriented skill inside the browser. On Tauri, the appearance settings instead seed a main-chat Codex task draft containing the user's concept and the `$hatch-pet` instruction; the user reviews and sends it, then imports the completed files through the same settings panel. Web and mobile do not host the pet at all (D9), so neither the import panel nor the agent-task launcher appears there.

The import boundary treats generated files as untrusted: it requires contract version 2, a filesystem-safe stable id, matching path/MIME, the exact atlas dimensions, unique ids, bounded metadata, and a 25 MiB image cap before decoding. Validated blobs and manifest metadata live in the additive Dexie v119 `petSpritePacks` table; `PetSettings.activeSpritePackId` stores only the selected id. A reactive lookup is contained within `sprite-v2-skin.tsx`, so every existing renderer surface gains the skin without duplicating persistence logic. Cognia maps its richer state vocabulary onto the contract's idle/run/wave/jump/failed/waiting/running/review rows and honors pause/reduced-motion preferences. Missing or deleted packs degrade to the built-in SVG skin.

*Amended 2026-12-04 (pet audit F36):* the boundary also accepts Codex v1 pets: nine state rows, a
`1536×1872` atlas, `spriteVersionNumber` 1 or absent (as `hatch-pet` writes it). The version decides the
row count and must match the atlas size. A bare `1536×1872` sheet without `pet.json`, the form ChatGPT
exports, imports as a v1 pet named after its file. A v1 pack has no look rows, so it does not follow the
pointer.

### D7 — One governed rendering boundary per WebView

Independent settings previews, console avatars, the widget, and overlay surfaces could each initialize their own timers, object URLs, or WebGL context. Selection was also a free-form string, optional Live2D resources were silently discarded, and Sprite v2's two gaze rows were unused. These were different symptoms of the same ownership problem: no module governed renderer capability, compatibility, or resource lifetime across surfaces.

**Decision**: `types/pet/skin.ts` now carries typed selection, capability, render-mode, gaze-target, and diagnostic contracts. `lib/pet/skin-runtime.ts` is a per-JavaScript-realm singleton (therefore one per WebView) which awards one live lease using `configuration > interactive > console > thumbnail`, supplies snapshots or placeholders to other previews, caches/revokes object URLs, and exposes development/test resource counters. Live2D context loss receives one automatic retry; the second loss becomes an explicit recoverable degraded state.

All three skins follow `suspended/reduced > held > one-shot > locomotion > semantic state > idle/gaze`. Sprite v2 maps rows 9–10 to 16 clockwise gaze buckets; SVG reuses its face artwork; Live2D uses standard head/eye/body/mouth parameters where present. Web gaze is page-local. Tauri adds a least-privilege local cursor-position command, sampled at no more than 10 Hz and disabled immediately when gaze, visibility, or suspension gates close. No gaze sample is persisted, sent to an LLM, or transmitted.

Live2D import now validates the complete reference graph and persists a versioned `ready`/`degraded`/`invalid` compatibility summary in non-indexed model metadata. Required settings, moc, and textures block activation; missing optional motions, expressions, sounds, physics, and pose are sanitized and reported. Traversal, normalized duplicates, case ambiguity, corrupt images, Cubism 2, and size limits fail before persistence. Official Hiyori/Haru test data is revision- and SHA-256-pinned and downloaded into a test cache rather than committed.

### D8 — One master-detail console and one customization owner

The original `/pet` console accumulated a horizontally scrolling tab strip and card-shaped detail islands, while `/pet → Customize` exposed only a subset of `Settings → Pet`. A user could therefore configure a skin in one entry point but had to leave it to reach speech, sound, Twin, care, or desktop-window controls. The duplicated ownership also made preview fallback and reset semantics drift.

**Decision**: `/pet` is a responsive master-detail workspace. Desktop uses a grouped navigation rail and a separately scrolling detail pane; narrow containers use the same grouped navigation inside a shadcn Sheet. `PetConsoleTab`, `?tab=` deep links, the plugin slot context, and the cross-window message shape remain unchanged. Detail surfaces are flat sections separated by hierarchy and hairlines, while compact widget, popup, and overlay shells keep their bounded chrome.

`components/pet/settings/pet-customization-workspace.tsx` is the sole settings owner rendered directly by both Customize and Settings. It reads `DEFAULT_PET_SETTINGS`, merges every patch through `useSettingsStore.save()`, exposes SVG, Live2D, Sprite v2, interaction, sound, care, Twin, and capability-gated desktop controls, and owns the responsive governed preview plus fallback diagnostics and retry. The profile reset uses a destructive confirmation and remains distinct from the Settings shell's configuration reset.

This is a presentation and ownership refactor only. `PetSettings`, `PetProfile`, Live2D/Sprite records, Dexie versions, XP/economy/interaction rules, and Tauri window protocols are unchanged, so no schema migration is required.

### D9 — Desktop shell only, end to end; a summon switches the pet on, through one owner

Commit 2158d0dc0 made `resolvePetAvailability` answer `unsupported-host` for anything but the Tauri shell, so `PetMount` never starts the controller on the web or mobile. Every surface that reached the pet around that gate kept promising a pet that could not run, and every summon path but one could raise a pet that could not act.

**Summon ⇒ enable.** The overlay owns no controller. `openDesktopPetWindow()` persisted only `desktopPet.enabled`, so a hotkey, the widget menu, the settings switch or the agent's `pet_show` could raise an overlay while `PetSettings.enabled` was off: every click went nowhere, and on a never-hatched install the overlay rendered nothing at all, an invisible always-on-top window. A summon now switches the pet on, in a deliberate order: switch `enabled` on first (leaving `desktopPet` alone, so `PetMount`'s cold-start reconcile cannot race into a second open), open the window (a failed open persists nothing), then re-read the store and persist both flags (`saveSettings` replaces `petSettings` whole, and the native `pet://state-changed` echo saves in between). Hiding the overlay never switches the pet off; the master switch owns that. `pet_show` summons a switched-off pet only for `target: "overlay"`, behind its unchanged `ask` consent tier; the console target still refuses, and a web/mobile host or secondary window refuses both.

**One owner.** The tray's toggle was a native Rust `pet-toggle` that opened with `PetWindowOpts::default()`, ignoring the saved size, position and click-through as well as `enabled`, a second owner beside `toggleDesktopPetWindow()` that D3 said did not exist. It now runs the `pet.toggle-window` command. `pet-toggle` is retired from both native-action whitelists (`lib/tray/native-actions.ts`, `src-tauri/src/tray/dto.rs`), and because both the tray layout and tray-panel actions persist whole payloads, both stores migrate a stored `pet-toggle` to the command at hydrate (`RETIRED_NATIVE_TRAY_ACTIONS`); an unmigrated one would make Rust reject the whole menu push. The Settings → Pet overlay switch routes through the same function. `pet-disable-click-through` stays native: it is the recovery path for a window that ignores the cursor.

**Honest answers.** `/pet` emitted straight onto the bus and always confirmed ("Fed your pet.") with no controller listening. It now goes through the access gate, says the pet lives in the desktop app on other hosts, shows a switched-off pet's record but refuses its care, and reports an action still cooling instead of confirming what the controller then drops. `pet_care` declared a `cooldown` failure it never produced, reporting success and spending the agent's daily ledger while the controller refused; it now reads the same durable interaction-gate state first. Both reads are advisory; the controller stays the authority.

**Desktop-only surfaces.** The `pet` rail entry is `desktopOnly`, and `getSidebarCatalog` drops a desktop-only entry with no host `operation` on the web even with a runtime snapshot (no companion can serve it), which also removes it from ⌘K navigation. The surface contract is `explain` on both columns (`petRequiresDesktopShell`): the route stays deep-linkable and the console explains itself. Settings → Pet is `profiles: ["desktop"]`. The agent's pet tools surface only under Tauri (`!isNativeMobile()` let them through in a browser, the CLI and a headless brain), and the Settings → Tools switch is disabled with a desktop-only note off desktop; the flag's inertness is documented at the type, in the UI and in tests (CLAUDE.md rule 7). The sidebar card's pet row and the title bar's pet toggle render only on the desktop shell, and the title bar's Capture button, which opened Settings → Pet (no capture controls), now opens the console's Insights tab, where `CaptureSettingsPanel` lives.

**Sources that swallowed their first row.** `goal-source`, `workflow-source` and the twin milestone observer returned on an empty first result before taking their baseline, so the first real row became the baseline: a new user's first goal progress and a twin's first distill never reached the pet, and the first workflow run lost its "running" cue. The baseline is now the first callback, empty or not.

### D10 — Attention Radar reports reach the pet as an event, with an action

A radar report reached the pet only through `hooks/pet/use-pet-insight.ts`, which watched the latest report itself and put its verdict in a bubble: no bus event, no visual state, no way to open the report. The scheduler source also mapped the radar task's `completed` to a generic `scheduledRun`, which reset the pet straight back to resting (the runner saves before the scheduler broadcasts) and paid XP and coins even for runs the radar's own guards skipped.

**Decision**: `lib/pet/events/sources/radar-source.ts` emits `radarReport` once per newly saved report, from either the scheduled run or "Run now". It sees only `{ id, generatedAt }` (projected inside the Dexie query) and emits only `{ reportId }`. Detection is a `generatedAt` high-water mark taken on the first callback even with no report yet, so the prune after each save and a deleted newest report never re-announce an older one, and the radar's own opt-in is checked at emit time so enabling it later never replays a report. `radarReport` is `0` XP/coins and maps to `happy`; it is not in `PASSIVE_KINDS` (see the event-bus section), not rewardable, and not claimed by proactive speech. The scheduler source now ignores the radar task's `completed`.

`use-pet-insight` keeps the verdict: it listens for the event, reads the report by id, and speaks the verdict (or first at-a-glance point) through `sayAsPet`, so it takes the PII gate and the shared speak limiter; when either refuses, or the report has nothing to say, a fixed line (`pet.insight.fallback`) announces it instead. No template exists for the kind, so exactly one bubble appears. The bubble carries an optional `PetBubbleAction` (`lib/pet/bubbles/action.ts`, today only `open-console` at a tab) that crosses the bridge as an additive, validated field of the `v: 1` bubble message. `PetBubbleView` renders it as a native button only when its host passes `onAction`: the widget routes to `/pet?tab=insights`, the overlay raises the main window and sends `open-console` over the bridge. With click-through on the overlay ignores the cursor, and the widget and console remain the way in.

**Rejected**: fixed copy only, which would drop an existing feature whose text already passes the PII gate and the speak limiter; a template for the kind alongside the verdict, which would put two bubbles on one event.

### D11 — ⌘K actions and bindable nurture shortcuts

The pet had no palette entries and only its window toggle was bindable. ⌘K now offers "Toggle desktop pet" (the D9 summon path) and "Open pet panel" (a route push, so it works while the pet is off), gated by a required `GlobalSearchHostContext.petHostAvailable` computed the way `PetMount` asks its structural question (host and window role, with the setting held on); off desktop they are hidden, not disabled. Settings → Shortcuts offers the six nurture commands as optional rows, from the id list the commands register from (`lib/pet/command-ids.ts`). All seven pet commands are registered on the main desktop window whether or not the pet is on, with localized titles (the tray's "All Commands" menu shows them), so a bound chord is never reserved at the OS level yet dispatching to nothing. A nurture command refused because the pet is off posts one deduplicated, self-expiring notification (`lib/pet/access/notify-unavailable.ts`) instead of disappearing without feedback. A chord usually fires with Cognia in the background, and a switched-off pet has no widget to hold a bubble. Burst refusals stay silent, and the controller's cooldown bubble already answers repeat presses.

### D12 — Window plumbing is correct across DPI, monitors, focus and the window lifecycle

An audit of the overlay and popup found several defects in how the windows were created, sized, revealed and torn down. Each was small, but together they made the desktop pet unreliable outside a single-monitor, 100%-scale macOS setup.

**Desktop units vs CSS pixels.** Every coordinate that crosses the IPC boundary (window position, work area, cursor, perch surfaces, the saved spot, the popup anchor) is in desktop units: points on macOS, physical pixels on Windows and Linux (`desktop_space` in `crates/cognia-automation`). Windows are moved with `place_window` (a logical position on macOS, a physical one elsewhere). tao's "physical" numbers are not one space on macOS: each display's rect is its points times its own scale, a window's frame is its points times the window's current scale, the cursor is its point times the primary display's scale, and `set_position(Physical)` divides by the scale of the display the window is on now. So a pet dragged, thrown or reopened across a Retina laptop and a 1x external display jumped to the wrong spot or the wrong screen. Pointer `screenX` deltas are CSS pixels and are converted by `resolveCssToDesktopScale`: the work area's `scaleFactor` (desktop units per CSS px, 1 on macOS), else 1 on macOS, else `devicePixelRatio`. Saved positions carry `space: "desktop"`; an unmarked position from before is converted once on open (`legacy_position_to_desktop`) and re-saved marked on the next settle. The throw threshold is still compared in CSS pixels, so the gesture feels the same on every display. A gentle release settles the locomotion engine at the drop point (`settleAt`) and persists it, so the pet no longer snaps back to where it stood before the drag.

**Monitor lookup.** `monitor_from_point` answers in different coordinate spaces per platform and picked the wrong monitor on macOS multi-display setups. `work_area_for` now picks the display holding the window's centre (or the nearest one) from the displays converted to desktop units. `ScaleFactorChanged` and a `Moved` event that crosses monitors emit `pet://work-area-changed`, and locomotion re-reads the work area whenever wandering resumes, so the pet never walks inside a stale rectangle.

**Movement bounds (2026-10-18).** The sprite window includes transparent speech-bubble headroom. AppKit used to constrain that entire frame below the menu bar, leaving the visible pet unable to reach the upper screen. Only the sprite panel now overrides `constrainFrameRect:toScreen:`; the popup and Capacity Dock keep native constraints. The frontend sends the shared logical `topInset` on open/resize/work-area reads, and native placement scales it into desktop units before selecting the content monitor and clamping the content rectangle, including vertically stacked displays. Reopen and resize therefore preserve top-edge placements while retaining work-area recovery for inaccessible content. Panel conversion precedes initial placement, so cold opens use the same policy.

**Size.** The size slider used to apply only on the next open. `pet_window_set_size` now resizes the live overlay around its bottom-centre, so the pet stays standing where it was, and clamps it to the work area. The command never reveals a hidden window. The slider commits on release, not on every tick.

**Popup placement.** The popup is placed in Rust (`resolve_popup_placement`) from the pet's rect, in desktop units, on the pet's own monitor. Below, above and side fallbacks are clamped to the work area. A content-driven resize re-places against the stored anchor, so the popup no longer drifts away from the pet as it grows. A re-shown popup emits `pet-popup://shown` so its cached size is dropped and it refits. It shows no plugin slot (D13) and groups its window actions (click-through, settings, main window, hide) into one labelled 2×2 group.

**Focus.** Both windows are created `.focused(false)`. On Windows the overlay gets `WS_EX_NOACTIVATE` and the popup `WS_EX_TOOLWINDOW`, so neither steals focus from the app being used or appears in Alt-Tab. macOS keeps its non-activating NSPanel.

**Native cache recovery (2026-10-18).** A historical browser PWA worker can remain attached to the desktop development origin even though new native registrations are disabled. Its network-first cache can replay a foreign document, including Logto HTML, when the dev server is unavailable. The native finished-load hook now removes the root `/sw.js` registration for `main`, `pet`, and `pet-popup` on the packaged asset origin or the exact configured development origin. Each controlled window reloads after removal, including when another window removed the registration first; recovery does not depend on React mounting. Other localhost services, embedded browser windows, and unrelated worker scripts/scopes are excluded.

**Lifecycle.** An OS close (Alt+F4, ⌘W) used to destroy the window behind the store's back. `CloseRequested` now routes to the same close path as the UI. `open_pet_window` awaits the lifecycle queue and fails on timeout instead of reporting success for an open that never happened. `is_pet_window_open` reports the open intent, not merely that a window object exists, which ended a double open at boot (the old `PetWindowInitializer` and `PetMount`'s reconcile both opened; the initializer is removed). An existing window is not revealed before its first paint, and the reveal now goes through Rust on every platform before the 1px recomposite nudge, which closed a reveal race outside macOS. The overlay and popup routes set `data-pet-overlay` in the boot script, so they are transparent before hydration. The main window's Quit close behaviour exits the app instead of orphaning the pet windows.

**Teardown follows the settings.** Switching `PetSettings.enabled` off destroys the overlay, and switching `desktopPet.enabled` off closes it, from whichever window wrote the change (transition-only, so a cold start never tears down). Hiding the overlay keeps the click-through preference. Click-through defaults to enabled in shared settings and omitted native open options; an explicitly saved opt-out remains disabled.

**Settings writes across windows.** Each WebView has its own settings store, and `saveSettings` replaces `petSettings` whole. The overlay persisting a position could therefore erase a change the main window had just made. Every pet writer now goes through `lib/pet/settings-sync.ts:updatePetSettings`. It serializes writes with a Web Lock, re-reads fresh settings inside the lock, saves, and broadcasts on `cognia-pet-settings`. Every pet window runs a follower that re-reads only the `petSettings` slice.

**One pet on screen.** While the desktop pet is out, the in-app widget is hidden. The voice and appearance hooks moved from `PetWidget` into `PetMainRuntime`, which `PetMount` mounts whenever the pet is available, so bubbles, reminders, insights and the mirrored appearance keep flowing to the overlay. The `/pet` console header gains a desktop toggle for a hatched pet.

### D13 — The plugin pet API is complete, gated and honest

`ctx.pet` predated the access gate and had drifted from it. The catalog said `emitEvent` needed only `pet:read`. An item id could apply an unowned or wrong-kind item's stronger effect. A cooling action was charged to the budget and then dropped by the controller. Coins were multiplied by the user's streak, and one call could take the day's coin budget. A plugin's ledger key could collide with the user's. A plugin also could not tell "granted nothing because the pet is off" from a grant.

**Decision.**

- **Permissions.** `emitEvent` and `interact` require `pet:interact`. `PET_API_PERMISSIONS` is the guard's single source, pinned against `catalog.json` by a parity test. The five `onPet*` hooks declare `pet:read` in the plugin-points contract, and `executeHook` skips a plugin that lacks it.
- **Availability.** A new `getAvailability()` answers `missing-capability`, `disabled`, `unsupported-host`, `secondary-window`, `uninitialized` or `not-hatched`. `uninitialized` and `not-hatched` are new gate refusals that, like `unavailable`, grant zero quietly.
- **Rewards.** The neutral `pluginReward` kind (`PET_EVENT_KINDS` is now a const array) cheers the pet but feeds no care counter. Rewards are clamped per call (10 XP, 20 coins) before the daily budget. Explicit coins are minted without the streak multiplier, and a reward never carries an item.
- **Items and cooldowns.** An item applies only when its `interactionKind` matches the event (`item-kind-mismatch` → `PetItemKindMismatchError`). Non-user subjects are checked against the controller's cooldown before anything is spent (`cooling-down` → `PetCooldownError` with `retryAfterMs`).
- **Ledger keys.** Plugin ledger keys are namespaced `plugin:<id>`.
- **Manifest contributions.** `petItems` / `petAchievements` are validated in one module (`lib/plugin/registries/pet-contribution-validation.ts`). The same rules run at manifest validation, at registry registration, in the SDK `define*` helpers, and in the Python `cognia.pet` mirror (a parity test pins the Python mirror).
- **SDK surface.** `@cognia/plugin-sdk/api/pet` is an explicit subpath (ADR-0156). It carries the dependency-free contract (`lib/plugin/api/pet-api-contract.ts`, `lib/pet/access/limits.ts`), the errors and read-only registry views, but no register or by-id unregister functions.
- **Slots.** The popup renders no plugin slot. `pet.panel.actions` stays in the widget and console.

`plugins/pet-daily-quests` adopts all of it: it checks availability before claiming and pays out through `pluginReward`. The author guide is `plugin-dev/pet`.

### D14 — Independent desktop window is the only pet surface (2026-10-17)

The in-app widget made the pet disappear with the main window and duplicated
position and size controls. The desktop pet now renders only in the existing
transparent, always-on-top `pet` window. `PetMount` keeps the controller, voice,
appearance and cross-window bridge running in the main window without mounting
`PetWidget`.

The independent window is enabled by default. Explicitly enabling the pet uses
`openDesktopPetWindow`, the same summon path as the tray, shortcuts and desktop
switch. A persisted hidden desktop window stays hidden; hiding it or failing to
open it never creates an in-app fallback. Legacy anchor and widget-size fields
remain readable for settings compatibility but have no controls in the product.
The existing desktop size control remains the single sizing control.

### D15 — Five places, one shell, one settings home (2026-10-27)

D8's ten-tab grouped rail still left the reader to choose among nurture,
shop, customize, characters, insights, journal, dex and achievements with no
first step, and the page used its own header while `/memory`,
`/conversations` and `/files` share `FeaturePageShell` + `FeaturePageHeader`.
D14 had retired the in-app widget, but its component, its 11-item menu and the
title bar's pet button (which only flipped the widget's `minimized` flag)
remained, and "hide the desktop pet" had three different effects.

**Decision**:

- `/pet` renders on `FeaturePageShell` + `FeaturePageHeader`. The header's
  identity tile draws the pet (`FeaturePageHeader.avatar`), the title is the
  editable name, and the actions are "Appearance & settings" and the desktop
  toggle. The navigation is five places in the header's second row (Home,
  Chat, Shop, Collection, Activity) plus the plugins tab while a plugin fills
  it. Collection segments dex and achievements; Activity segments journal and
  insights.
- Home opens on "Most needed now": `lib/pet/care/suggest-care.ts` picks the
  lowest need and ranks its restorers from `INTERACTION_EFFECTS` (skipping one
  that is cooling down), shown by `PetCareSuggestion` as the page's primary
  button. Below it: care actions with the `pet.panel.actions` plugin slot,
  backpack and coins, a quick-talk field, and the stats.
- Appearance & settings is a sub-page (`/pet?view=appearance`) holding
  `PetCustomizationWorkspace` and the character binding, with a section index.
  Settings → Pet becomes a pointer to it, and so does the "pet is off"
  notification. Remotely (ADR-0219) the workspace is
  `appearance.customize: desktop-only` and the binding stays read-only.
- `lib/pet/console-tabs.ts` names every destination and keeps the earlier ids
  readable (`nurture` → Home, `customize` and `binding` → the sub-page), so
  bubbles, the popup, `pet_show` and old links still land. `petConsoleHref`
  is the one way to build a `/pet` link.
- The popup is a mini Home (stat card, needs, most-needed, care, quick talk)
  with window actions click-through, put away, open the pet page, and
  appearance & settings.
- Every "put away" goes through `hideDesktopPetWindow` (close + persist
  `desktopPet.enabled = false`); the title bar's pet button uses
  `toggleDesktopPetWindow`. `PetWidget`, `PetQuickMenu`, `PetQuickNav`,
  `usePetWidgetThrow` and the store's persisted `minimized` / `position` are
  deleted.

No `PetSettings`, `PetProfile`, Dexie or wire-shape change.

### D16 — The console is Settings → Pet (2026-11-06)

D15 gave the console its own route, `/pet`, and left Settings → Pet as a
pointer to the page's Appearance & settings sub-page. That meant two homes for
one thing: a rail entry, a Go-menu row, a native menu item, a ⌘K page and a
settings section, with a link from one to the other. ADR-0250 M2 then moved
the pet's navigation and settings section into its module manifest, which made
the duplication explicit.

**Decision**:

- There is no `/pet` page and no redirect. The whole console is the Settings →
  Pet section (`components/settings/pet/pet-section.tsx`, `layout: "fill"`),
  and on a phone the `/me/pet` sub-page, which embeds the same section. The
  pet manifest declares no `nav` entry; the rail, Go menu, native menu
  (`go-pet`), ⌘K navigation and full-viewport route list carry no pet row.
- The section has the shape of every list-and-detail settings section (AI
  Connections, Terminal, Memory): `SettingsMasterDetail` with the console's
  rail (`PetConsoleNav`) on the left and a detail card on the right, headed by
  the pet's identity (avatar, editable name, level · stage · coins, the
  desktop toggle or, remotely, its status chip). The rail's "Your pet" group
  lists Home, Chat, Shop, Collection, Activity and, while something fills
  `pet.console.tab`, Extensions; its "Setup" group holds Appearance & settings,
  now a rail item rather than a sub-page with a back button. Below 440px the
  rail becomes the frame's sheet.
- Links name the place in the section's own params: `petTab` (any console
  destination, legacy ids included) and `petView=appearance`.
  `petConsoleHref(tab, { phone })` builds `/settings?section=pet…` or
  `/me/pet…` and is still the one way to write such a link (popup, bubbles,
  `pet_show`, title bar, ⌘K action, glance, the "pet is off" notification).
- Off the desktop the section is reachable while the paired host advertises
  `pet_get`: `ModuleSettingsSection.hostOperation` (validated by the module
  gate) makes `settingsSectionBlockReason` answer `capability` otherwise, and
  the Me row uses the same `hostAdvertisesOperation` check. The desktop-only
  places keep their "Desktop" badge on the rail (ADR-0219).
- The radar stays in the console's Extensions place through the
  `pet.console.tab` module slot (ADR-0250 §14).

No `PetSettings`, `PetProfile`, Dexie or wire-shape change.

### D17 — A care pause holds needs, the unwell timer and the streak (2026-12-04)

Needs decayed over all wall-clock time, including days the app was closed: a
full pet emptied its energy in about 25 hours, turned unwell after six hours
low, and lost its daily streak on the first missed day. A person who goes away
came back to a sick pet and a reset streak (pet audit F10/F39).

**Decision**:

- A person can pause care until a chosen time, at most 90 days ahead, from the
  care block of Appearance & settings (presets 1 day, 3 days, 1 week, 2 weeks,
  or through a picked date), and end it early there or from the console Home's
  notice. Care resumes on its own when the pause ends.
- While a pause covers time, needs do not decay, that time does not count
  toward the unwell sustain, the pet never turns unwell, and every local
  calendar day the pause touches is excused from the daily streak (the streak
  survives the break and grows by the day care resumes alone). Care actions
  during a pause still work normally.
- The pause is recorded as windows on the profile row (`carePauses`), a
  host-side field outside the plugin contract (`types/pet/host-profile.ts`), so
  every reader computes the same values without a timer: `applyDecay`,
  `deriveCareState` and `advanceStreak` subtract the covered span
  (`lib/pet/care/pause.ts`), and `computePetView` / `applyPetEvent` pass the
  profile's windows. Writes (`lib/pet/care/set-care-pause.ts`) are one
  serialized, scope-fenced transaction that first settles needs and care to
  now under the existing windows, then records the new set pruned to the
  windows a reader can still need (needs, the unwell timer, the streak's last
  day).
- A paired device receives the windows with the mirrored profile and shows the
  pause read-only: no `pet_*` RPC carries pause writes, so `care.pause` is
  desktop-only in the console capability table and the notice shows a
  "Desktop" badge instead of its Resume button (CLAUDE.md rule 7).

No Dexie table or version, no plugin contract or wire command change.

### D18 — Focus quiets the pet for a timed stretch (2026-12-04)

Bubbles, voice, sound effects, notifications, motion and click-through each had
their own switch, so quieting the pet for an hour of work meant flipping several
settings and remembering to flip them back (pet audit F9/F38).

**Decision**:

- One timed switch, focus, lasting 30 minutes to 4 hours from the presets in a
  Focus block of Appearance & settings (at most 12 hours), or one hour from the
  quick menu or the `pet.toggle-focus` command (bindable in Settings →
  Shortcuts, listed in the tray and ⌘K). It ends on its own; the same places end
  it early.
- While focusing:
  - no ambient bubble shows: template reactions, proactive speech, Attention
    Radar teasers and the agent's `pet_say` (which refuses with
    `pet_focusing`) all stay silent;
  - starting focus takes down whatever ambient bubble is up;
  - a bubble for a run waiting on the person (an approval or an input,
    `source: "attention"`, `kind: "waiting"`) still shows, because it blocks
    work;
  - a reply to something the person says still shows, without a voice, and a
    reply already in flight when focus starts stays silent too;
  - no sound effect plays;
  - the desktop pet does not wander, follow the cursor or run idle motion;
  - the controller enqueues no flourish for events from elsewhere, so only
    what the person does to the pet (a drag, a tap's reaction, a care action)
    animates;
  - the "became unwell" notification waits for focus to end, and is dropped
    then if the pet has already recovered;
  - scheduled-task reminders stay real and still fire.
- Focus is one field on the profile row, `focusUntil`, a host-side field beside
  `carePauses` (`types/pet/host-profile.ts`). Every window reads it from its own
  profile copy (the bridged projection in the overlay and popup) through
  `usePetFocus`, which re-renders once at the end time, so nothing writes the
  profile for focus to lift. Writes (`lib/pet/focus/set-focus.ts`) are one
  serialized, scope-fenced transaction with a monotonic stamp. The popup asks
  the main window over the bridge (`focus` message), the only window that
  writes the profile.
- Focus is a desktop setting, like the rest of Appearance & settings; the
  console offers no focus action, so the console capability table needs no
  entry.

No Dexie table or version, no plugin contract or wire command change.

### D19 — The quick menu lists what is going on, each row one click from its place (2026-12-04)

Work events reached the pet one bubble at a time, and a bubble lasts seconds:
there was no place that kept showing what was running, waiting on the person,
finished unread or failed, nor a way to jump to each (pet audit F6/F35).

**Decision**:

- The quick menu shows a compact task list between the care panel and the
  window actions: up to six rows, then "N more". Order: waiting (a run blocked
  on the person: a chat approval, a team gate, a fleet wait, a durable run
  interrupt), failed (a conversation whose last turn failed), done (a
  conversation with unread replies the badges count), running (a turn in
  flight); newest first within a state. A conversation appears once, in its
  most pressing state.
- Finished and failed rows stay until handled. A finished one leaves when it is
  read (opening it clears its unread pointer, which survives a restart). A
  failed one leaves when it is retried, or when the person opens it while it
  shows the failure; that turn is remembered by its run counter, so the next
  failure in the same conversation lists again. A failure is in-memory chat
  state, so it does not survive a restart; its unread reply, if any, does.
- Each row opens its own place in the main window: the conversation (in its
  workspace), `/agent-runs?run=`, `/squads?id=` or `/agent-runs?fleet=`. A row
  is routed exactly, never resolved against the live attention set the way a
  bubble is (F34), so a click never lands on some other pending item.
- The main window builds the list (`lib/pet/tasks/`), because the live
  conversation states and the attention projection exist only in its memory:
  a publisher reads the chat store's per-session slices, the attention store
  and the unread read, keeps one Dexie live read of the titles they name, and
  writes `taskList` to the pet store only when it changed. The bridge mirrors
  it (`tasks`) and carries a row's place back (`open-task`); both are
  schema-checked, bounded, and carry ids, never URLs.

No Dexie table or version, no plugin contract or wire command change.

### D20 — The stream backup carries the pet's appearance files (2026-12-04)

A device change lost the pet's look: the backup carried Live2D model rows and
skin settings, but not the model files, Sprite atlases or Media Packs they
point at, so the restored pet fell back to the built-in skin with nothing
saying why (pet audit F8/F37).

**Decision**:

- The stream backup (full backup, scheduled backups) carries every Live2D model
  file (`petModelFiles`), Sprite atlas (`petSpritePacks`) and Media Pack
  (`petMediaPacks`). Each asset is one descriptor row in the `petAssets`
  section, followed by its bytes as content-hashed base64 chunks in the
  `petAssetChunks` binary section, the chunk shape session assets use.
  Descriptors follow `petModels`. Each asset carries all of its own bytes
  (identical frames within one Media Pack once), so a streaming restore holds
  at most one asset (128 MiB at most) in memory; two assets sharing a file
  repeat it, and the restore's collector skips the repeat.
- The v3 package (share links, mobile, sync) carries no pet bytes: they are
  Blobs, which JSON turns into `{}`.
- The kernel's backup code never imports the pet. It asks the
  `pet-assets-backup` port (`types/modules/ports/pet-assets-backup.ts`), which
  the `pet` module provides (`lib/pet/backup/`). With no provider, a backup
  carries no pet files and a restore reports none.
- A restore checks every file's size and SHA-256, validates each asset the way
  an import does (safe paths, the model, atlas and Media Pack limits, the
  Media Pack manifest), and writes it under the restore's merge strategy like
  every pet table. Pet files are written outside the main restore transaction,
  because hashing cannot run inside an IndexedDB transaction: the streaming
  restore writes each asset as soon as its bytes are in, the package restore
  after its transaction commits. Once the model rows have landed, Live2D files
  whose model did not land are removed.
- A bad or missing asset never fails a restore. The receipt lists every
  appearance asset the pet references on this device but lacks (a Live2D model
  with no files, or a model or pack that the skin setting or a character
  binding selects but is not installed), with the reason (`not-in-backup`,
  `bytes-incomplete`, `invalid`), and links to Settings → Pet → Appearance to
  import it again. A backup from before this decision, or a v3 package,
  restores with that list.
- An older build refuses a backup carrying `petAssets` as an unsupported
  section, as with every section added to the stream.

No Dexie table or version, no plugin contract or wire command change.

### D21 — A hatched pet imports from its conversation in one click (2026-12-04)

"Create with an agent" seeds a chat with the `$hatch-pet` task (D6), and the
agent ends by reporting where it kept `pet.json` and the sprite sheet. The
person then had to go back to Pet appearance and pick those two files by hand
(pet audit F12/F37).

**Decision**:

- The conversation the launcher opened offers the import itself: once the
  agent is idle and its last reply names a `pet.json` and a
  `spritesheet.webp`/`.png` in one directory, a card above the composer
  shows the directory and an "Import to pet" button. The pet module fills
  `chat.footer` (its UI manifest's `slots`); the chat pane passes the
  conversation as `context.sessionId`.
- Only a conversation the launcher opened makes the offer. The launcher
  records it per device (`lib/pet/hatch/hatch-sessions.ts`, `localStorage`,
  the 20 most recent, for 30 days): the launcher and the pet are
  desktop-only, and without the record the manual import still works. A
  session's `programmaticCreator` is not used, because it would demote the
  person's own chat out of the `local-session` lane.
- The click reads exactly those two files through the root-confined workspace
  read (`fs_read_workspace_file_base64`, the reported directory as the root
  and each file name inside it), installs them through the importer the
  appearance settings use (`lib/pet/sprite-v2/install.ts`), and makes the
  pack the pet's look. A failure says why (unreadable on this device, as
  when the agent ran on another machine, or the importer's reason) and links
  to Pet appearance. Files this conversation already imported show as
  installed; a later reply naming other files offers again.

No Dexie table or version, no plugin contract or wire command change.

## Consequences

- The pet subsystem's real architecture is now discoverable without spelunking through two stale specs and the source tree.
- D1–D5 are each individually reversible (a settings flag, a hook swap, an additive Rust module, an additive DTO field) — none required a Dexie migration. D6 is isolated behind a third skin registration and one additive Dexie table/version. D7 adds only non-indexed model metadata and a renderer owner. D8 changes only UI composition and settings ownership, so neither D7 nor D8 requires a Dexie schema bump.
- D9–D11 add no Dexie table or version. D9 retires one native tray action behind a hydrate-time migration of both persisted tray stores; the rest are settings writes, gating, a new event kind and an additive bridge field.
- D12–D13 add no Dexie table or version. D12 adds one Tauri command (`pet_window_set_size`), one event (`pet-popup://shown`) and a BroadcastChannel; D13 tightens `emitEvent`/`interact` to `pet:interact`, which a plugin that declared only `pet:read` must now add.
- Documentation debt intentionally not fully closed: `docs/superpowers/specs/2026-06-0{2,5}-*.md` are marked superseded in-place (not deleted — they retain historical value per the project's "flag, don't delete" convention) rather than rewritten, so the *decision history* they capture (why SVG-over-sprite-sheet, why side-channel-only LLM, the prior-art research) stays intact.
