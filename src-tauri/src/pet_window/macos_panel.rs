//! macOS NSPanel behavior for the desktop overlay windows.
//!
//! The pet sprite (`"pet"`) and the other desktop overlays (one
//! `PetPanelRole` each) are plain `always_on_top` `WebviewWindow`s. On macOS
//! that has two problems a desktop overlay must not have: (1) showing/focusing
//! the window ACTIVATES the app and steals focus from the foreground app; (2) a
//! normal window is bound to one Space and hidden by full-screen apps.
//! Reclassing each to a NON-ACTIVATING `NSPanel` (`tauri-nspanel`) with an
//! all-Spaces collection behavior fixes both: the overlay floats over every
//! Space + full-screen apps and never steals focus. Overlays with a text input
//! use a panel class with `can_become_key_window: true` so they can still be
//! typed into (a borderless window otherwise rejects keystrokes); the sprite
//! never becomes key.
//!
//! Live AppKit ops can't run under `tauri::test::mock_app()` (same constraint as
//! `pet_window/mod.rs`), so only the pure constants + the role policy are
//! unit-tested here; the runtime panel behavior is smoke-tested on a packaged
//! `.app` (`tauri-smoke`). This module is the single seam `mod.rs` and the
//! other overlays (through the `*_overlay_*` aliases `mod.rs` exports) call,
//! with a no-op shim off macOS so the call sites stay `cfg`-free.
#![allow(dead_code)]

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(target_os = "macos")]
use std::sync::Arc;
use std::sync::Mutex;

// `Manager` is required in scope on macOS only: the `tauri_panel!`-generated
// `from_window` calls `window.app_handle()` (a `Manager` method) when it
// reclasses the window. The off-macOS shim never touches it — cfg-gate the
// import so non-mac builds don't warn.
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{Runtime, WebviewWindow};

/// Which overlay window is being converted — decides the key-window policy
/// and the window level.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PetPanelRole {
    /// The transparent sprite: never becomes key (fully non-activating).
    Sprite,
    /// The fleet island strip: key-capable (inline reply input), but floats
    /// ABOVE the menu bar — the strip hugs the true top edge of the screen,
    /// and at the pet's floating level (3) the menu bar (level 24) would draw
    /// over it on every non-fullscreen Space.
    Island,
    /// The system-wide selection toolbar (ADR-0093). Key-capable, because the
    /// inline language list implements roving tabindex and genuinely takes the
    /// keyboard while it is open.
    ///
    /// It needs its own role rather than borrowing another key-capable one
    /// because the generation / open-intent / lifecycle statics below are
    /// keyed BY ROLE: sharing a role would make dismissing that other overlay
    /// cancel an in-flight selection-toolbar reveal, and vice versa.
    SelectionToolbar,
    /// The skill recorder's floating controller strip (ADR-0106). Key-capable —
    /// it carries operable buttons and a keyboard-reachable step counter — and
    /// it floats ABOVE the menu bar, because recording a full-screen app is a
    /// primary use case and a controller hidden behind that app's chrome would
    /// leave the user with no way to stop.
    ///
    /// Its own role, for the same reason `SelectionToolbar` has one: the
    /// generation / open-intent / lifecycle statics below are keyed BY ROLE, so
    /// borrowing another role would let that role's dismissal cancel an
    /// in-flight controller reveal.
    RecorderController,
    /// The tray quick panel — the popover anchored under the menu-bar /
    /// taskbar icon. Key-capable, because delegating a task means typing into
    /// its composer.
    ///
    /// Its own role for the same reason as the two above: the lifecycle
    /// statics are keyed BY ROLE, and the tray panel is dismissed on every
    /// blur — sharing another overlay's role would make each tray dismissal
    /// cancel an in-flight reveal of that overlay.
    TrayPanel,
    /// The Capacity Dock edge rail (ADR-0165). NEVER key: it is a read-only
    /// gauge strip with no text input, and taking the keyboard from whatever
    /// the user is actually typing in would be a bug, not a feature.
    ///
    /// Its own role for the same reason as the others above: the generation /
    /// open-intent / lifecycle statics are keyed BY ROLE, so borrowing the
    /// island's would make closing one cancel an in-flight reveal of the other.
    UsageDock,
    /// The desktop chat copilot's panel beside another app's chat window
    /// (ADR-0194). Key-capable only when needed: its buttons never take key,
    /// but the optional "what you want to say" box must accept typing. It
    /// floats at the sprite's level; the chat window it sits beside is an
    /// ordinary window, so there is no menu bar to cover.
    ///
    /// Its own role for the same reason as the others: the lifecycle statics
    /// are keyed BY ROLE.
    ChatCopilot,
    /// The desktop region picker's overlay: the frozen image of a whole
    /// display the user draws a selection on. Key-capable and key from the
    /// moment it shows — `Esc` must reach it without a click first, and a
    /// click must never fall through to the app underneath — yet
    /// non-activating, so the app being captured stays the active one.
    ///
    /// Above everything a user can see: the menu bar, the Dock, other apps'
    /// full-screen windows and their pop-up menus, since all of them are in
    /// the frozen image and must be selectable rather than drawn over it.
    RegionPicker,
    /// The pet card (ADR-0273 §4): the pet conversation's glass window beside
    /// the figure. Key-capable (its composer takes typing) and resizable.
    /// Pinned, it floats at the sprite's level on every Space; unpinned, it is
    /// an ordinary window on one Space. Losing focus never hides it.
    PetCard,
}

static SPRITE_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static ISLAND_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static SELECTION_TOOLBAR_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static RECORDER_CONTROLLER_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static TRAY_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static USAGE_DOCK_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static CHAT_COPILOT_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static REGION_PICKER_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static PET_CARD_PANEL_GENERATION: AtomicU64 = AtomicU64::new(0);
static SPRITE_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static ISLAND_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static SELECTION_TOOLBAR_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static RECORDER_CONTROLLER_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static TRAY_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static USAGE_DOCK_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static CHAT_COPILOT_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static REGION_PICKER_PANEL_OPEN: AtomicBool = AtomicBool::new(false);
static PET_CARD_PANEL_OPEN: AtomicBool = AtomicBool::new(false);

#[derive(Debug)]
struct PanelLifecycle {
    destroying: bool,
    in_flight_builds: u64,
}

static SPRITE_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static ISLAND_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static SELECTION_TOOLBAR_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static RECORDER_CONTROLLER_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static TRAY_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static USAGE_DOCK_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static CHAT_COPILOT_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static REGION_PICKER_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});
static PET_CARD_PANEL_LIFECYCLE: Mutex<PanelLifecycle> = Mutex::new(PanelLifecycle {
    destroying: false,
    in_flight_builds: 0,
});

/// Whether the pet card is pinned. Read when the card is (re)classed and
/// written by `set_pet_card_pinned`, so a conversion always applies the
/// person's current choice.
static PET_CARD_PINNED: AtomicBool = AtomicBool::new(false);

/// Whether the figure shows over full-screen apps (`desktopPet.showOverFullscreen`,
/// off by default). Off, the sprite's collection behavior drops
/// `FullScreenAuxiliary`, so it stays off a full-screen app's Space.
static SPRITE_OVER_FULLSCREEN: AtomicBool = AtomicBool::new(false);

/// Test-only serialization for the per-role statics above. They are
/// process-wide and `cargo test` runs cases on parallel threads, so every test
/// that opens, cancels, builds or destroys a panel lifecycle — in this module
/// or any other (`fleet::island_window`) — must hold this for its whole body.
/// Otherwise one test's `cancel_panel_reveal` lands between another test's
/// `begin_panel_open` and its assertion on the same role.
#[cfg(test)]
static PANEL_STATE_TEST_LOCK: Mutex<()> = Mutex::new(());

/// Take [`PANEL_STATE_TEST_LOCK`]. A test that panics while holding it only
/// fails itself: the poison is cleared so the remaining tests still run
/// serialized instead of cascading into lock errors.
#[cfg(test)]
pub(crate) fn lock_panel_state_for_test() -> std::sync::MutexGuard<'static, ()> {
    PANEL_STATE_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn panel_generation(role: PetPanelRole) -> &'static AtomicU64 {
    match role {
        PetPanelRole::Sprite => &SPRITE_PANEL_GENERATION,
        PetPanelRole::Island => &ISLAND_PANEL_GENERATION,
        PetPanelRole::SelectionToolbar => &SELECTION_TOOLBAR_PANEL_GENERATION,
        PetPanelRole::RecorderController => &RECORDER_CONTROLLER_PANEL_GENERATION,
        PetPanelRole::TrayPanel => &TRAY_PANEL_GENERATION,
        PetPanelRole::UsageDock => &USAGE_DOCK_PANEL_GENERATION,
        PetPanelRole::ChatCopilot => &CHAT_COPILOT_PANEL_GENERATION,
        PetPanelRole::RegionPicker => &REGION_PICKER_PANEL_GENERATION,
        PetPanelRole::PetCard => &PET_CARD_PANEL_GENERATION,
    }
}

fn panel_open_intent(role: PetPanelRole) -> &'static AtomicBool {
    match role {
        PetPanelRole::Sprite => &SPRITE_PANEL_OPEN,
        PetPanelRole::Island => &ISLAND_PANEL_OPEN,
        PetPanelRole::SelectionToolbar => &SELECTION_TOOLBAR_PANEL_OPEN,
        PetPanelRole::RecorderController => &RECORDER_CONTROLLER_PANEL_OPEN,
        PetPanelRole::TrayPanel => &TRAY_PANEL_OPEN,
        PetPanelRole::UsageDock => &USAGE_DOCK_PANEL_OPEN,
        PetPanelRole::ChatCopilot => &CHAT_COPILOT_PANEL_OPEN,
        PetPanelRole::RegionPicker => &REGION_PICKER_PANEL_OPEN,
        PetPanelRole::PetCard => &PET_CARD_PANEL_OPEN,
    }
}

fn panel_lifecycle(role: PetPanelRole) -> &'static Mutex<PanelLifecycle> {
    match role {
        PetPanelRole::Sprite => &SPRITE_PANEL_LIFECYCLE,
        PetPanelRole::Island => &ISLAND_PANEL_LIFECYCLE,
        PetPanelRole::SelectionToolbar => &SELECTION_TOOLBAR_PANEL_LIFECYCLE,
        PetPanelRole::RecorderController => &RECORDER_CONTROLLER_PANEL_LIFECYCLE,
        PetPanelRole::TrayPanel => &TRAY_PANEL_LIFECYCLE,
        PetPanelRole::UsageDock => &USAGE_DOCK_PANEL_LIFECYCLE,
        PetPanelRole::ChatCopilot => &CHAT_COPILOT_PANEL_LIFECYCLE,
        PetPanelRole::RegionPicker => &REGION_PICKER_PANEL_LIFECYCLE,
        PetPanelRole::PetCard => &PET_CARD_PANEL_LIFECYCLE,
    }
}

pub(crate) struct PanelBuildGuard {
    role: PetPanelRole,
}

impl Drop for PanelBuildGuard {
    fn drop(&mut self) {
        let mut lifecycle = panel_lifecycle(self.role)
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        lifecycle.in_flight_builds = lifecycle.in_flight_builds.saturating_sub(1);
    }
}

/// Atomically claim a build/re-show lifecycle unless destruction already owns
/// the label. This closes the gap between a caller checking `destroying` and a
/// builder becoming visible to Tauri's window manager.
pub(crate) fn try_begin_panel_build(role: PetPanelRole) -> Option<PanelBuildGuard> {
    let mut lifecycle = panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if lifecycle.destroying || lifecycle.in_flight_builds != 0 {
        return None;
    }
    lifecycle.in_flight_builds += 1;
    Some(PanelBuildGuard { role })
}

/// Start a new open lifecycle and invalidate work from every older lifecycle.
pub(crate) fn begin_panel_open(role: PetPanelRole) -> u64 {
    let _guard = panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    panel_open_intent(role).store(true, Ordering::SeqCst);
    panel_generation(role).fetch_add(1, Ordering::SeqCst) + 1
}

/// Cancel every queued reveal and mark the panel as intentionally hidden.
pub(crate) fn cancel_panel_reveal(role: PetPanelRole) -> u64 {
    let _guard = panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    panel_open_intent(role).store(false, Ordering::SeqCst);
    panel_generation(role).fetch_add(1, Ordering::SeqCst) + 1
}

/// Cancel a queued reveal ONLY if `expected` is still the active generation.
///
/// Prevents a retiring session's teardown from cancelling the open lifecycle of
/// a newer session that has already claimed the same overlay role.
pub(crate) fn cancel_panel_reveal_if_generation(role: PetPanelRole, expected: u64) -> bool {
    let _guard = panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if panel_generation(role).load(Ordering::SeqCst) != expected {
        return false;
    }
    panel_open_intent(role).store(false, Ordering::SeqCst);
    panel_generation(role).fetch_add(1, Ordering::SeqCst);
    true
}

/// Mark a label as closing before `WebviewWindow::close` queues its native
/// close event. New opens must wait until Tauri removes the old label from its
/// manager; otherwise they can reveal the doomed window and have it disappear
/// when the queued close event finally runs.
pub(crate) fn begin_panel_destroy(role: PetPanelRole) {
    let mut lifecycle = panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    lifecycle.destroying = true;
    panel_open_intent(role).store(false, Ordering::SeqCst);
    panel_generation(role).fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn finish_panel_destroy(role: PetPanelRole) -> bool {
    let mut lifecycle = panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if lifecycle.in_flight_builds != 0 {
        return false;
    }
    lifecycle.destroying = false;
    true
}

pub(crate) fn panel_is_destroying(role: PetPanelRole) -> bool {
    panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .destroying
}

pub(crate) fn panel_has_in_flight_builds(role: PetPanelRole) -> bool {
    panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .in_flight_builds
        != 0
}

/// Whether the latest lifecycle for `role` is an open (not a hide/cancel).
///
/// This, not `WebviewWindow::is_visible`, is what "the pet window is open"
/// means: a freshly built window stays hidden until its renderer paints, so a
/// visibility probe answered "closed" for that whole window and a second
/// caller re-opened (and prematurely revealed) a window that was already on
/// its way.
pub(crate) fn panel_open_intent_is_set(role: PetPanelRole) -> bool {
    panel_open_intent(role).load(Ordering::SeqCst)
}

pub(crate) fn current_panel_generation(role: PetPanelRole) -> u64 {
    panel_generation(role).load(Ordering::SeqCst)
}

/// A request arriving during teardown must wait for label removal. It can
/// still be queued, but must never reveal the retiring native window.
pub(crate) fn panel_open_requested(role: PetPanelRole, expected: u64) -> bool {
    panel_open_intent_is_set(role) && current_panel_generation(role) == expected
}

pub(crate) fn panel_generation_is_current(role: PetPanelRole, expected: u64) -> bool {
    !panel_is_destroying(role) && panel_open_requested(role, expected)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ReclaimClaim {
    Superseded,
    Busy,
    Claimed,
}

/// Check the hide ticket and reserve the label in the same critical section
/// as a new open/build. A stale timer must never cancel a newer reveal.
pub(super) fn claim_panel_reclaim(role: PetPanelRole, hidden: Option<u64>) -> ReclaimClaim {
    let mut lifecycle = panel_lifecycle(role)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if hidden.is_some_and(|ticket| {
        current_panel_generation(role) != ticket || panel_open_intent_is_set(role)
    }) {
        return ReclaimClaim::Superseded;
    }
    if lifecycle.destroying || lifecycle.in_flight_builds != 0 {
        return ReclaimClaim::Busy;
    }
    // With no ticket the parent is being disabled. A builder may have
    // changed the generation while winding down. Claim its label anyway.
    if hidden.is_none() {
        panel_open_intent(role).store(false, Ordering::SeqCst);
        panel_generation(role).fetch_add(1, Ordering::SeqCst);
    }
    lifecycle.destroying = true;
    ReclaimClaim::Claimed
}

impl PetPanelRole {
    /// Whether this panel may become the key window. The sprite and the
    /// read-only dock never do (they only display); the overlays with inputs
    /// must, or their text inputs and keyboard controls can't be used.
    pub(crate) fn can_become_key(self) -> bool {
        matches!(
            self,
            PetPanelRole::Island
                | PetPanelRole::SelectionToolbar
                | PetPanelRole::RecorderController
                | PetPanelRole::TrayPanel
                | PetPanelRole::ChatCopilot
                | PetPanelRole::RegionPicker
                | PetPanelRole::PetCard
        )
    }

    /// NSWindow level for this role. Pure so the constants are pinned by
    /// cross-platform unit tests; the AppKit apply path is smoke-tested on a
    /// packaged `.app`. `i64` to match `Panel::set_level`.
    pub(crate) fn window_level(self) -> i64 {
        match self {
            // `NSFloatingWindowLevel` — above normal windows, below the menu bar.
            // The selection toolbar anchors to a text selection inside another
            // app's window, so it has no reason to cover the menu bar.
            // The dock sits at the floating level with the sprite: it hugs a
            // screen edge and has no business covering the menu bar.
            PetPanelRole::Sprite
            | PetPanelRole::SelectionToolbar
            | PetPanelRole::UsageDock
            | PetPanelRole::ChatCopilot => 3,
            // The card follows its pin: the sprite's floating level pinned,
            // an ordinary window unpinned.
            PetPanelRole::PetCard => pet_card_window_level(PET_CARD_PINNED.load(Ordering::SeqCst)),
            // `NSStatusWindowLevel` (25) — one above `NSMainMenuWindowLevel`
            // (24) so the top-hugging island draws over the menu bar instead
            // of hiding behind it. The recorder controller needs the same, so
            // it stays reachable over a full-screen app being recorded, and so
            // does the tray panel: it hangs off the status item, so a level
            // below the menu bar would let a maximized window clip the popover
            // the user just opened from it.
            PetPanelRole::Island | PetPanelRole::RecorderController | PetPanelRole::TrayPanel => 25,
            // `NSScreenSaverWindowLevel` (1000): over the Dock (20), the menu
            // bar (24), status items (25) and pop-up menus (101), all of which
            // are part of the frozen image the user is selecting from.
            PetPanelRole::RegionPicker => 1000,
        }
    }

    /// A desktop companion stays visible while another application is active.
    pub(crate) fn hides_on_deactivate(self) -> bool {
        false
    }

    /// Keep the overlay operable while Cognia itself owns a modal sheet.
    pub(crate) fn works_when_modal(self) -> bool {
        true
    }
}

/// NSWindow level a desktop pet floats at (`NSFloatingWindowLevel` == 3).
/// Kept as a named seam for the pet call sites; the role method above is the
/// single source of truth.
pub(crate) fn pet_panel_floating_level() -> i64 {
    PetPanelRole::Sprite.window_level()
}

/// The collection-behavior bitmask a desktop pet needs, for documentation +
/// pinning: `CanJoinAllSpaces(1) | Stationary(16) | IgnoresCycle(64) |
/// FullScreenAuxiliary(256) | CanJoinAllApplications(262144)`.
pub(crate) fn pet_collection_behavior_bits() -> u64 {
    (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8) | (1 << 18)
}

/// The sprite's collection behavior: the overlay mask, without
/// `FullScreenAuxiliary(256)` unless the person lets the figure show over
/// full-screen apps (ADR-0273 §4).
pub(crate) fn sprite_collection_behavior_bits(over_fullscreen: bool) -> u64 {
    let bits = pet_collection_behavior_bits();
    if over_fullscreen {
        bits
    } else {
        bits & !(1 << 8)
    }
}

/// The pet card's collection behavior. Pinned: on every Space, over
/// full-screen apps, and out of the window cycle like the other overlays.
/// Unpinned: AppKit's default, an ordinary window that lives on one Space.
pub(crate) fn pet_card_collection_behavior_bits(pinned: bool) -> u64 {
    if pinned {
        (1 << 0) | (1 << 8)
    } else {
        0
    }
}

/// The pet card's window level: `NSFloatingWindowLevel` (3) pinned,
/// `NSNormalWindowLevel` (0) unpinned.
pub(crate) fn pet_card_window_level(pinned: bool) -> i64 {
    if pinned {
        3
    } else {
        0
    }
}

/// Record the card's pin; the next conversion or `apply_pet_card_pin` uses it.
pub(crate) fn set_pet_card_pinned_state(pinned: bool) {
    PET_CARD_PINNED.store(pinned, Ordering::SeqCst);
}

pub(crate) fn pet_card_pinned_state() -> bool {
    PET_CARD_PINNED.load(Ordering::SeqCst)
}

/// Record whether the figure shows over full-screen apps.
pub(crate) fn set_sprite_over_fullscreen_state(show: bool) {
    SPRITE_OVER_FULLSCREEN.store(show, Ordering::SeqCst);
}

pub(crate) fn sprite_over_fullscreen_state() -> bool {
    SPRITE_OVER_FULLSCREEN.load(Ordering::SeqCst)
}

/// The collection behavior a role's panel gets right now.
pub(crate) fn panel_collection_behavior_bits(role: PetPanelRole) -> u64 {
    match role {
        PetPanelRole::Sprite => sprite_collection_behavior_bits(sprite_over_fullscreen_state()),
        PetPanelRole::PetCard => pet_card_collection_behavior_bits(pet_card_pinned_state()),
        _ => pet_collection_behavior_bits(),
    }
}

#[cfg(target_os = "macos")]
use tauri_nspanel::tauri_panel;

#[cfg(target_os = "macos")]
tauri_panel! {
    // Sprite: never key → fully non-activating.
    panel!(PetSpritePanel {
        config: {
            can_become_key_window: false,
            can_become_main_window: false,
            is_floating_panel: true,
            hides_on_deactivate: false,
            works_when_modal: true
        }
    })
    // Keep the gauge rail's native screen constraints independent of the pet.
    panel!(PetReadOnlyPanel {
        config: {
            can_become_key_window: false,
            can_become_main_window: false,
            is_floating_panel: true,
            hides_on_deactivate: false,
            works_when_modal: true
        }
    })
    // Every key-capable overlay: may become key so its text input accepts
    // typing, but the non-activating style mask keeps it from activating the
    // app.
    panel!(PetKeyCapablePanel {
        config: {
            can_become_key_window: true,
            can_become_main_window: false,
            is_floating_panel: true,
            hides_on_deactivate: false,
            works_when_modal: true
        }
    })
}

/// AppKit must not constrain the sprite's transparent headroom to the screen.
/// Install the override on our sprite class only; the key-capable and rail
/// classes keep the standard NSPanel behavior. Use the inherited method's ABI encoding.
#[cfg(target_os = "macos")]
fn install_sprite_frame_constraint() -> Result<(), String> {
    use objc2::runtime::Imp;
    use std::sync::OnceLock;

    static INSTALLED: OnceLock<bool> = OnceLock::new();
    let installed = *INSTALLED.get_or_init(|| {
        let selector = objc2::sel!(constrainFrameRect:toScreen:);
        let class = RawPetSpritePanel::class();
        let Some(method) = class.instance_method(selector) else {
            return false;
        };
        // SAFETY: the callback has NSWindow's (id, SEL, NSRect, NSScreen*) ->
        // NSRect signature. The runtime copies the inherited type encoding,
        // and the implementation lives for the process lifetime.
        unsafe {
            let implementation: Imp = std::mem::transmute(
                unconstrained_sprite_frame as unsafe extern "C-unwind" fn(_, _, _, _) -> _,
            );
            objc2::ffi::class_addMethod(
                class as *const _ as *mut _,
                selector,
                implementation,
                objc2::ffi::method_getTypeEncoding(method),
            )
            .as_bool()
        }
    });
    if installed {
        Ok(())
    } else {
        Err("pet: could not install sprite frame constraint override".into())
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn unconstrained_sprite_frame(
    _window: *mut objc2::runtime::AnyObject,
    _selector: objc2::runtime::Sel,
    frame: objc2_foundation::NSRect,
    _screen: *mut objc2_app_kit::NSScreen,
) -> objc2_foundation::NSRect {
    frame
}

/// Run an AppKit operation synchronously. Tauri's `run_on_main_thread` only
/// enqueues work, so callers must wait for the result or a later close/destroy
/// can be overtaken by a stale reveal. The cancellation flag prevents a timed-
/// out task that has not started from mutating the window later.
#[cfg(target_os = "macos")]
fn run_on_appkit_thread<R, T, F>(
    window: &WebviewWindow<R>,
    operation_name: &'static str,
    operation: F,
) -> Result<T, String>
where
    R: Runtime,
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    use objc2::MainThreadMarker;
    use std::sync::mpsc;
    use std::time::Duration;

    if MainThreadMarker::new().is_some() {
        return operation();
    }

    let (tx, rx) = mpsc::sync_channel(1);
    let pending = Arc::new(AtomicBool::new(true));
    let task_pending = Arc::clone(&pending);
    window
        .run_on_main_thread(move || {
            if !task_pending.swap(false, Ordering::SeqCst) {
                return;
            }
            let _ = tx.send(operation());
        })
        .map_err(|error| format!("pet: scheduling {operation_name} failed: {error}"))?;

    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result,
        Err(error) => {
            pending.store(false, Ordering::SeqCst);
            Err(format!(
                "pet: {operation_name} main-thread task failed: {error}"
            ))
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn set_sprite_click_through<R: Runtime>(
    window: &WebviewWindow<R>,
    ignore: bool,
) -> Result<bool, String> {
    use tauri_nspanel::ManagerExt;

    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_on_appkit_thread(window, "sprite click-through", move || {
        let panel = app
            .get_webview_panel(&label)
            .map_err(|err| format!("pet: sprite panel is unavailable: {err:?}"))?;
        let native = panel.as_panel();
        native.setIgnoresMouseEvents(ignore);
        Ok(native.ignoresMouseEvents())
    })
}

#[cfg(target_os = "macos")]
fn sprite_top_left(x: i32, y: i32, primary_height: f64) -> objc2_foundation::NSPoint {
    objc2_foundation::NSPoint::new(f64::from(x), primary_height - f64::from(y))
}

// Tao queues both size and origin writes. Apply one frame on the AppKit
// thread so the next frame read sees the placement this command confirmed.
#[cfg(target_os = "macos")]
pub(crate) fn place_sprite<R: Runtime>(
    window: &WebviewWindow<R>,
    x: i32,
    y: i32,
    size: Option<(f64, f64)>,
) -> Result<(), String> {
    use core_graphics::display::CGDisplay;
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use tauri_nspanel::ManagerExt;

    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_on_appkit_thread(window, "sprite placement", move || {
        let panel = app
            .get_webview_panel(&label)
            .map_err(|err| format!("pet: sprite panel is unavailable: {err:?}"))?;
        let top = sprite_top_left(x, y, CGDisplay::main().pixels_high() as f64);
        if let Some((width, height)) = size {
            let frame = NSRect::new(
                NSPoint::new(top.x, top.y - height),
                NSSize::new(width, height),
            );
            panel.as_panel().setFrame_display(frame, true);
        } else {
            panel.as_panel().setFrameTopLeftPoint(top);
        }
        Ok(())
    })
}

/// Reclass a freshly-built pet window into a non-activating NSPanel and apply the
/// float-over-everything collection behavior. macOS only; a no-op elsewhere.
#[cfg(target_os = "macos")]
pub(crate) fn apply_pet_panel_behavior<R: Runtime>(
    window: &WebviewWindow<R>,
    role: PetPanelRole,
) -> Result<(), String> {
    debug_assert!(objc2::MainThreadMarker::new().is_some());
    use objc2_app_kit::NSWindowCollectionBehavior;
    use tauri_nspanel::{CollectionBehavior, StyleMask, WebviewWindowExt};

    let behavior = CollectionBehavior::from_raw(NSWindowCollectionBehavior(
        panel_collection_behavior_bits(role) as usize,
    ));
    // Borderless (empty) + non-activating so showing/keying never activates the app.
    // The card is also resizable (its minimum size is the window's).
    let style = if role == PetPanelRole::PetCard {
        StyleMask::empty().nonactivating_panel().resizable()
    } else {
        StyleMask::empty().nonactivating_panel()
    };

    let panel = match role {
        // The sprite alone can move its transparent headroom above the screen.
        PetPanelRole::Sprite => {
            debug_assert!(!role.can_become_key());
            install_sprite_frame_constraint()?;
            window
                .to_panel::<PetSpritePanel<R>>()
                .map_err(|e| format!("non-key overlay to_panel failed: {e:?}"))?
        }
        PetPanelRole::UsageDock => window
            .to_panel::<PetReadOnlyPanel<R>>()
            .map_err(|e| format!("read-only overlay to_panel failed: {e:?}"))?,
        // Every key-capable overlay shares one panel class (key-capable,
        // non-activating); only their window level differs.
        PetPanelRole::Island
        | PetPanelRole::SelectionToolbar
        | PetPanelRole::RecorderController
        | PetPanelRole::TrayPanel
        | PetPanelRole::ChatCopilot
        | PetPanelRole::RegionPicker
        | PetPanelRole::PetCard => {
            debug_assert!(role.can_become_key());
            let panel = window
                .to_panel::<PetKeyCapablePanel<R>>()
                .map_err(|e| format!("overlay panel to_panel failed: {e:?}"))?;
            // Buttons don't pull key; only the <input> does — non-activating
            // throughout. The region picker has no input, yet must hold the
            // keyboard for `Esc` and the arrow-key nudges from the first frame.
            panel.set_becomes_key_only_if_needed(role != PetPanelRole::RegionPicker);
            panel
        }
    };
    panel.set_collection_behavior(behavior.into());
    panel
        .set_style_mask(style.into())
        .map_err(|error| format!("overlay panel style mask failed: {error:?}"))?;
    // An unpinned card is an ordinary window, not a floating panel.
    panel.set_floating_panel(role != PetPanelRole::PetCard || pet_card_pinned_state());
    panel.set_hides_on_deactivate(role.hides_on_deactivate());
    panel.set_works_when_modal(role.works_when_modal());
    panel.set_released_when_closed(false);
    // The card is a window you read in: it keeps the system shadow. The
    // transparent overlays draw their own edges.
    panel.set_has_shadow(role == PetPanelRole::PetCard);
    panel.set_transparent(true);
    panel.set_opaque(false);
    // Set the level last: `setFloatingPanel:` can reset an NSPanel's level to
    // `NSFloatingWindowLevel`, which would leave the island (level 25,
    // NSStatusWindowLevel) drawing behind the menu bar instead of above it.
    panel.set_level(role.window_level());
    Ok(())
}

/// Convert a hidden webview to its NSPanel class and wait until AppKit has
/// applied the complete role policy. Callers can therefore close the window on
/// failure instead of returning success with a half-configured normal window.
#[cfg(target_os = "macos")]
pub(crate) fn configure_pet_panel<R: Runtime>(
    window: &WebviewWindow<R>,
    role: PetPanelRole,
) -> Result<(), String> {
    let win = window.clone();
    run_on_appkit_thread(window, "panel conversion", move || {
        apply_pet_panel_behavior(&win, role)
    })
}

/// Re-apply a converted panel's collection behavior, level and floating flag
/// from the current pin / full-screen state (the card's pin, the sprite's
/// full-screen choice), on the AppKit thread. A window not converted yet picks
/// the state up when it is.
#[cfg(target_os = "macos")]
pub(crate) fn reapply_panel_placement_policy<R: Runtime>(
    window: &WebviewWindow<R>,
    role: PetPanelRole,
) -> Result<(), String> {
    use objc2_app_kit::NSWindowCollectionBehavior;
    use tauri_nspanel::{CollectionBehavior, ManagerExt};

    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_on_appkit_thread(window, "panel placement policy", move || {
        let Ok(panel) = app.get_webview_panel(&label) else {
            return Ok(());
        };
        panel.set_collection_behavior(
            CollectionBehavior::from_raw(NSWindowCollectionBehavior(
                panel_collection_behavior_bits(role) as usize,
            ))
            .into(),
        );
        if role == PetPanelRole::PetCard {
            panel.set_floating_panel(pet_card_pinned_state());
        }
        panel.set_level(role.window_level());
        Ok(())
    })
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn reapply_panel_placement_policy<R: Runtime>(
    _window: &WebviewWindow<R>,
    _role: PetPanelRole,
) -> Result<(), String> {
    Ok(())
}

/// Reveal through `NSPanel::orderFrontRegardless` so another active app never
/// suppresses the pet. If initial conversion is still queued or failed, retry
/// conversion and reveal together on the main thread.
#[cfg(target_os = "macos")]
pub(crate) fn reveal_pet_panel<R: Runtime>(
    window: &WebviewWindow<R>,
    role: PetPanelRole,
    focus: bool,
    expected_generation: u64,
) -> Result<(), String> {
    use tauri_nspanel::ManagerExt;

    let app = window.app_handle().clone();
    let win = window.clone();
    run_on_appkit_thread(window, "panel reveal", move || {
        if !panel_generation_is_current(role, expected_generation) {
            return Ok(());
        }
        let panel = match app.get_webview_panel(win.label()) {
            Ok(panel) => panel,
            Err(_) => {
                apply_pet_panel_behavior(&win, role)?;
                app.get_webview_panel(win.label()).map_err(|error| {
                    format!("pet: native panel missing after conversion: {error:?}")
                })?
            }
        };
        if !panel_generation_is_current(role, expected_generation) {
            return Ok(());
        }
        if focus {
            panel.show_and_make_key();
        } else {
            panel.show();
        }
        Ok(())
    })
}

pub(crate) fn interactive_seq_is_current(
    interactive_seq: Option<(&std::sync::atomic::AtomicU64, u64)>,
) -> bool {
    interactive_seq
        .is_none_or(|(counter, expected_seq)| counter.load(Ordering::SeqCst) == expected_seq)
}

/// Whether a queued `set_panel_key(..., true)` request is still authorized to
/// make the panel key and visible. Making a panel key requires an explicit,
/// still-current `(role, generation)` plus any caller-supplied interactive
/// sequence check so neither a dismissed panel nor a superseded open/close
/// toggle on the same candidate can resurrect focus (#19).
pub(crate) fn should_make_panel_key(
    expected: Option<(PetPanelRole, u64)>,
    interactive_seq: Option<(&std::sync::atomic::AtomicU64, u64)>,
) -> bool {
    expected.is_some_and(|(role, generation)| panel_generation_is_current(role, generation))
        && interactive_seq_is_current(interactive_seq)
}

/// Take or surrender key-window status WITHOUT activating the application.
///
/// This is the whole reason the selection toolbar exists as a panel. Tauri's
/// `WebviewWindow::set_focus` goes through tao, which calls
/// `NSApp.activateIgnoringOtherApps` — so the source application loses focus,
/// its selection highlight greys out, and the user's keystrokes stop reaching
/// it. `NSPanel::show_and_make_key` on a non-activating panel takes the
/// keyboard without touching application activation, which is exactly what a
/// pop-over-someone-else's-document toolbar needs.
///
/// Awaited (`run_on_appkit_thread`) so callers can fail rather than report
/// success while the toggle is still queued.
#[cfg(target_os = "macos")]
pub(crate) fn set_panel_key<R: Runtime>(
    window: &WebviewWindow<R>,
    key: bool,
    expected: Option<(PetPanelRole, u64)>,
    interactive_seq: Option<(std::sync::Arc<std::sync::atomic::AtomicU64>, u64)>,
) -> Result<(), String> {
    use tauri_nspanel::ManagerExt;

    let seq_ref = interactive_seq
        .as_ref()
        .map(|(counter, seq)| (counter.as_ref(), *seq));
    if (key && !should_make_panel_key(expected, seq_ref))
        || (!key && !interactive_seq_is_current(seq_ref))
    {
        return Ok(());
    }
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_on_appkit_thread(window, "panel key toggle", move || {
        let seq_ref = interactive_seq
            .as_ref()
            .map(|(counter, seq)| (counter.as_ref(), *seq));
        if (key && !should_make_panel_key(expected, seq_ref))
            || (!key && !interactive_seq_is_current(seq_ref))
        {
            return Ok(());
        }
        let panel = app
            .get_webview_panel(&label)
            .map_err(|error| format!("panel key toggle: native panel missing: {error:?}"))?;
        if key {
            panel.show_and_make_key();
        } else {
            panel.resign_key_window();
        }
        Ok(())
    })
}

/// Off macOS the builder flags (and, on Windows, `WS_EX_NOACTIVATE`) already
/// give the desired behavior — the caller keeps its own platform path.
#[cfg(not(target_os = "macos"))]
pub(crate) fn set_panel_key<R: Runtime>(
    _window: &WebviewWindow<R>,
    _key: bool,
    _expected: Option<(PetPanelRole, u64)>,
    _interactive_seq: Option<(std::sync::Arc<std::sync::atomic::AtomicU64>, u64)>,
) -> Result<(), String> {
    Ok(())
}

/// Remove the retained tauri-nspanel manager entry and restore the original
/// NSWindow class before a webview is destroyed. Without this, recreating the
/// same label can retrieve and reveal the closed native panel.
#[cfg(target_os = "macos")]
pub(crate) fn detach_pet_panel<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    use tauri_nspanel::ManagerExt;

    let app = window.app_handle().clone();
    let label = window.label().to_string();
    run_on_appkit_thread(window, "panel detach", move || {
        if let Ok(panel) = app.get_webview_panel(&label) {
            panel.hide();
            let _ = panel.to_window();
        }
        Ok(())
    })
}

/// Off macOS the builder flags already give the desired behavior — no-op.
#[cfg(not(target_os = "macos"))]
pub(crate) fn apply_pet_panel_behavior<R: Runtime>(
    _window: &WebviewWindow<R>,
    role: PetPanelRole,
) -> Result<(), String> {
    let _ = role.can_become_key();
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn configure_pet_panel<R: Runtime>(
    window: &WebviewWindow<R>,
    role: PetPanelRole,
) -> Result<(), String> {
    apply_pet_panel_behavior(window, role)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn reveal_pet_panel<R: Runtime>(
    window: &WebviewWindow<R>,
    role: PetPanelRole,
    focus: bool,
    expected_generation: u64,
) -> Result<(), String> {
    if !panel_generation_is_current(role, expected_generation) {
        return Ok(());
    }
    window.show().map_err(|e| e.to_string())?;
    if focus {
        window.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn detach_pet_panel<R: Runtime>(_window: &WebviewWindow<R>) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    #[test]
    fn sprite_top_left_keeps_negative_headroom_and_secondary_screen_points() {
        let top = super::sprite_top_left(-820, -127, 1117.0);
        assert_eq!((top.x, top.y), (-820.0, 1244.0));
        let resized = super::sprite_top_left(326, 61, 1117.0);
        assert_eq!(resized.y - 368.0, 1117.0 - 109.0 - 320.0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_the_sprite_class_overrides_native_frame_constraints() {
        use objc2::ClassType;
        use objc2_app_kit::NSPanel;
        super::install_sprite_frame_constraint().unwrap();
        super::install_sprite_frame_constraint().unwrap();
        let selector = objc2::sel!(constrainFrameRect:toScreen:);
        let native = NSPanel::class().instance_method(selector).unwrap();
        let sprite = super::RawPetSpritePanel::class()
            .instance_method(selector)
            .unwrap();
        let rail = super::RawPetReadOnlyPanel::class()
            .instance_method(selector)
            .unwrap();
        let key_capable = super::RawPetKeyCapablePanel::class()
            .instance_method(selector)
            .unwrap();
        assert!(!std::ptr::eq(sprite, native));
        assert!(std::ptr::eq(rail, native));
        assert!(std::ptr::eq(key_capable, native));
    }

    use super::*;

    #[test]
    fn floating_level_is_ns_floating_window_level() {
        assert_eq!(pet_panel_floating_level(), 3);
        assert_eq!(PetPanelRole::Sprite.window_level(), 3);
    }

    #[test]
    fn region_picker_overlay_is_key_capable_and_above_everything_it_freezes() {
        assert!(PetPanelRole::RegionPicker.can_become_key());
        // NSScreenSaverWindowLevel: above the Dock (20), the menu bar (24),
        // status items (25) and pop-up menus (101) in the frozen image.
        assert_eq!(PetPanelRole::RegionPicker.window_level(), 1000);
        assert!(PetPanelRole::RegionPicker.window_level() > PetPanelRole::Island.window_level());
    }

    #[test]
    fn island_floats_above_the_menu_bar() {
        // NSStatusWindowLevel (25) > NSMainMenuWindowLevel (24): a strip at
        // the true top edge must draw over the menu bar, not behind it.
        assert_eq!(PetPanelRole::Island.window_level(), 25);
    }

    #[test]
    fn the_figure_stays_off_full_screen_apps_unless_allowed() {
        let _guard = lock_panel_state_for_test();
        assert_eq!(sprite_collection_behavior_bits(true), 262_481);
        assert_eq!(sprite_collection_behavior_bits(false), 262_481 - 256);
        set_sprite_over_fullscreen_state(false);
        assert_eq!(
            panel_collection_behavior_bits(PetPanelRole::Sprite),
            262_481 - 256
        );
        set_sprite_over_fullscreen_state(true);
        assert_eq!(panel_collection_behavior_bits(PetPanelRole::Sprite), 262_481);
        set_sprite_over_fullscreen_state(false);
        // The other overlays keep the full-screen-capable mask.
        assert_eq!(panel_collection_behavior_bits(PetPanelRole::Island), 262_481);
    }

    #[test]
    fn the_pinned_card_floats_on_every_space_and_the_unpinned_one_is_ordinary() {
        let _guard = lock_panel_state_for_test();
        assert!(PetPanelRole::PetCard.can_become_key());
        assert!(!PetPanelRole::PetCard.hides_on_deactivate());
        set_pet_card_pinned_state(true);
        assert_eq!(PetPanelRole::PetCard.window_level(), 3);
        assert_eq!(panel_collection_behavior_bits(PetPanelRole::PetCard), 1 | 256);
        set_pet_card_pinned_state(false);
        assert_eq!(PetPanelRole::PetCard.window_level(), 0);
        assert_eq!(panel_collection_behavior_bits(PetPanelRole::PetCard), 0);
    }

    #[test]
    fn the_card_has_its_own_reveal_generation() {
        let _guard = lock_panel_state_for_test();
        let card = begin_panel_open(PetPanelRole::PetCard);
        let sprite = begin_panel_open(PetPanelRole::Sprite);
        cancel_panel_reveal(PetPanelRole::Sprite);
        assert!(!panel_generation_is_current(PetPanelRole::Sprite, sprite));
        assert!(panel_generation_is_current(PetPanelRole::PetCard, card));
        cancel_panel_reveal(PetPanelRole::PetCard);
    }

    #[test]
    fn collection_behavior_is_all_spaces_stationary_fullscreen_aux() {
        // CanJoinAllSpaces(1) | Stationary(16) | IgnoresCycle(64) |
        // FullScreenAuxiliary(256) | CanJoinAllApplications(262144) == 262481.
        assert_eq!(pet_collection_behavior_bits(), 262_481);
    }

    #[test]
    fn only_text_input_roles_become_key() {
        assert!(!PetPanelRole::Sprite.can_become_key());
        assert!(!PetPanelRole::UsageDock.can_become_key());
        assert!(PetPanelRole::Island.can_become_key());
        // The selection toolbar's inline language list implements roving
        // tabindex and genuinely takes the keyboard while it is open.
        assert!(PetPanelRole::SelectionToolbar.can_become_key());
    }

    #[test]
    fn selection_toolbar_floats_without_covering_the_menu_bar() {
        // It anchors to a selection inside someone else's window, so unlike the
        // island it has no reason to draw over the menu bar.
        assert_eq!(PetPanelRole::SelectionToolbar.window_level(), 3);
    }

    #[test]
    fn overlay_roles_stay_visible_and_operable_when_the_app_deactivates() {
        for role in [
            PetPanelRole::Sprite,
            PetPanelRole::Island,
            PetPanelRole::SelectionToolbar,
            PetPanelRole::RecorderController,
            PetPanelRole::TrayPanel,
            PetPanelRole::ChatCopilot,
        ] {
            assert!(!role.hides_on_deactivate());
            assert!(role.works_when_modal());
        }
    }

    #[test]
    fn chat_copilot_panel_takes_typing_and_floats_beside_the_chat() {
        // The steering box must accept keystrokes; buttons still never pull key
        // (`set_becomes_key_only_if_needed`), so the chat app stays frontmost.
        assert!(PetPanelRole::ChatCopilot.can_become_key());
        assert_eq!(PetPanelRole::ChatCopilot.window_level(), 3);
    }

    #[test]
    fn chat_copilot_has_its_own_reveal_generation() {
        let _guard = lock_panel_state_for_test();
        let copilot = begin_panel_open(PetPanelRole::ChatCopilot);
        let dock = begin_panel_open(PetPanelRole::UsageDock);
        cancel_panel_reveal(PetPanelRole::UsageDock);
        assert!(panel_generation_is_current(
            PetPanelRole::ChatCopilot,
            copilot
        ));
        assert!(!panel_generation_is_current(PetPanelRole::UsageDock, dock));
        cancel_panel_reveal(PetPanelRole::ChatCopilot);
    }

    #[test]
    fn tray_panel_is_key_capable_and_floats_above_the_menu_bar() {
        // It carries the delegate composer, so it must take the keyboard.
        assert!(PetPanelRole::TrayPanel.can_become_key());
        // Anchored to the status item: a maximized window must never clip the
        // popover the user just opened from the menu bar.
        assert_eq!(PetPanelRole::TrayPanel.window_level(), 25);
    }

    /// Same rationale as `recorder_controller_has_its_own_reveal_generation`.
    /// The tray panel is dismissed on EVERY blur, so a shared generation would
    /// make each tray dismissal cancel an in-flight reveal of the other role
    /// (and vice versa).
    ///
    /// These statics are process-wide and `cargo test` runs cases in parallel
    /// threads, so this (like every test that mutates them) holds
    /// `lock_panel_state_for_test` — `fleet::island_window` tests drive the
    /// `Island` role concurrently.
    #[test]
    fn tray_panel_has_its_own_reveal_generation() {
        let _serial = lock_panel_state_for_test();
        let tray = begin_panel_open(PetPanelRole::TrayPanel);
        let island = begin_panel_open(PetPanelRole::Island);

        cancel_panel_reveal(PetPanelRole::Island);

        assert!(!panel_generation_is_current(PetPanelRole::Island, island));
        assert!(panel_generation_is_current(PetPanelRole::TrayPanel, tray));

        cancel_panel_reveal(PetPanelRole::TrayPanel);
    }

    #[test]
    fn recorder_controller_floats_above_the_menu_bar() {
        // Recording a full-screen app is a primary use case; at the floating
        // level (3) the controller would sit behind that app's chrome and the
        // user would have no visible way to stop.
        assert_eq!(PetPanelRole::RecorderController.window_level(), 25);
        assert_eq!(
            PetPanelRole::RecorderController.window_level(),
            PetPanelRole::Island.window_level()
        );
        assert!(
            PetPanelRole::RecorderController.window_level()
                > PetPanelRole::SelectionToolbar.window_level()
        );
    }

    #[test]
    fn recorder_controller_can_become_key() {
        // Its pause / undo / finish buttons must be keyboard-operable.
        assert!(PetPanelRole::RecorderController.can_become_key());
    }

    /// Same rationale as `selection_toolbar_has_its_own_reveal_generation`: a
    /// shared role would let an unrelated dismissal cancel an in-flight
    /// controller reveal, and the controller would silently fail to appear —
    /// leaving a recording running with no visible stop.
    #[test]
    fn recorder_controller_has_its_own_reveal_generation() {
        let _serial = lock_panel_state_for_test();
        let controller = begin_panel_open(PetPanelRole::RecorderController);
        let toolbar = begin_panel_open(PetPanelRole::SelectionToolbar);

        cancel_panel_reveal(PetPanelRole::SelectionToolbar);

        assert!(!panel_generation_is_current(
            PetPanelRole::SelectionToolbar,
            toolbar
        ));
        assert!(panel_generation_is_current(
            PetPanelRole::RecorderController,
            controller
        ));

        cancel_panel_reveal(PetPanelRole::RecorderController);
    }

    /// This test IS the reason `SelectionToolbar` is its own role rather than
    /// borrowing another key-capable overlay's (they share one panel class).
    /// The generation / open-intent / lifecycle statics are keyed by role, so
    /// a shared role would make dismissing the chat copilot cancel an
    /// in-flight selection-toolbar reveal — and the toolbar would silently
    /// stop appearing whenever the copilot was in use.
    #[test]
    fn selection_toolbar_has_its_own_reveal_generation() {
        let _serial = lock_panel_state_for_test();
        let toolbar = begin_panel_open(PetPanelRole::SelectionToolbar);
        let copilot = begin_panel_open(PetPanelRole::ChatCopilot);

        cancel_panel_reveal(PetPanelRole::ChatCopilot);

        assert!(!panel_generation_is_current(
            PetPanelRole::ChatCopilot,
            copilot
        ));
        assert!(panel_generation_is_current(
            PetPanelRole::SelectionToolbar,
            toolbar
        ));

        cancel_panel_reveal(PetPanelRole::SelectionToolbar);
    }

    #[test]
    fn closing_a_panel_invalidates_queued_reveal_work() {
        let _serial = lock_panel_state_for_test();
        let generation = begin_panel_open(PetPanelRole::Sprite);
        assert!(panel_generation_is_current(
            PetPanelRole::Sprite,
            generation
        ));

        cancel_panel_reveal(PetPanelRole::Sprite);
        assert!(!panel_generation_is_current(
            PetPanelRole::Sprite,
            generation
        ));
    }

    #[test]
    fn open_intent_follows_the_latest_lifecycle_not_visibility() {
        let _serial = lock_panel_state_for_test();
        // An open sets the intent before any reveal ran, so a still-hidden
        // first-paint window already counts as open.
        begin_panel_open(PetPanelRole::Sprite);
        assert!(panel_open_intent_is_set(PetPanelRole::Sprite));
        // A hide clears it.
        cancel_panel_reveal(PetPanelRole::Sprite);
        assert!(!panel_open_intent_is_set(PetPanelRole::Sprite));
        // Destroy clears it too.
        begin_panel_open(PetPanelRole::Sprite);
        begin_panel_destroy(PetPanelRole::Sprite);
        assert!(!panel_open_intent_is_set(PetPanelRole::Sprite));
        assert!(finish_panel_destroy(PetPanelRole::Sprite));
    }

    #[test]
    fn idle_reclaim_is_exclusive_and_never_discards_a_queued_reopen() {
        let _serial = lock_panel_state_for_test();
        for role in [
            PetPanelRole::TrayPanel,
            PetPanelRole::Island,
            PetPanelRole::ChatCopilot,
            PetPanelRole::UsageDock,
            PetPanelRole::SelectionToolbar,
            PetPanelRole::RegionPicker,
        ] {
            let build = try_begin_panel_build(role).unwrap();
            let old = cancel_panel_reveal(role);
            assert_eq!(claim_panel_reclaim(role, Some(old)), ReclaimClaim::Busy);
            drop(build);
            let open = begin_panel_open(role);
            assert_eq!(
                claim_panel_reclaim(role, Some(old)),
                ReclaimClaim::Superseded
            );
            assert_eq!(
                claim_panel_reclaim(role, Some(open)),
                ReclaimClaim::Superseded
            );
            let hidden = cancel_panel_reveal(role);
            assert_eq!(
                claim_panel_reclaim(role, Some(old)),
                ReclaimClaim::Superseded
            );
            assert_eq!(
                claim_panel_reclaim(role, Some(hidden)),
                ReclaimClaim::Claimed
            );
            assert_eq!(claim_panel_reclaim(role, Some(hidden)), ReclaimClaim::Busy);
            let next = begin_panel_open(role);
            assert!(panel_open_requested(role, next));
            assert!(!panel_generation_is_current(role, next));
            assert!(try_begin_panel_build(role).is_none());
            assert!(finish_panel_destroy(role));
            assert!(panel_generation_is_current(role, next));
            cancel_panel_reveal(role);
            assert!(!panel_open_requested(role, next));
        }
    }

    #[test]
    fn explicit_teardown_waits_for_builders_even_if_they_recancel() {
        let _serial = lock_panel_state_for_test();
        let role = PetPanelRole::ChatCopilot;
        let build = try_begin_panel_build(role).unwrap();
        cancel_panel_reveal(role);
        assert_eq!(claim_panel_reclaim(role, None), ReclaimClaim::Busy);
        cancel_panel_reveal(role);
        drop(build);
        assert_eq!(claim_panel_reclaim(role, None), ReclaimClaim::Claimed);
        assert!(finish_panel_destroy(role));
    }

    #[test]
    fn destroying_a_panel_blocks_new_reveal_work_until_removal_finishes() {
        let _serial = lock_panel_state_for_test();
        let build = try_begin_panel_build(PetPanelRole::ChatCopilot).unwrap();
        assert!(try_begin_panel_build(PetPanelRole::ChatCopilot).is_none());
        let generation = begin_panel_open(PetPanelRole::ChatCopilot);
        begin_panel_destroy(PetPanelRole::ChatCopilot);
        assert!(panel_is_destroying(PetPanelRole::ChatCopilot));
        assert!(panel_has_in_flight_builds(PetPanelRole::ChatCopilot));
        assert!(!panel_generation_is_current(
            PetPanelRole::ChatCopilot,
            generation
        ));

        // Destroy owns the lifecycle atomically: no new builder may start, and
        // the gate cannot clear while the pre-existing builder is still live.
        assert!(try_begin_panel_build(PetPanelRole::ChatCopilot).is_none());
        assert!(!finish_panel_destroy(PetPanelRole::ChatCopilot));

        drop(build);
        assert!(!panel_has_in_flight_builds(PetPanelRole::ChatCopilot));
        assert!(finish_panel_destroy(PetPanelRole::ChatCopilot));
        let reopened_generation = begin_panel_open(PetPanelRole::ChatCopilot);
        assert!(panel_generation_is_current(
            PetPanelRole::ChatCopilot,
            reopened_generation
        ));
        cancel_panel_reveal(PetPanelRole::ChatCopilot);
    }

    #[test]
    fn late_key_focus_requires_a_live_matching_panel_generation_and_interactive_seq() {
        let _serial = lock_panel_state_for_test();
        let seq = std::sync::atomic::AtomicU64::new(3);
        let gen = begin_panel_open(PetPanelRole::SelectionToolbar);
        assert!(should_make_panel_key(
            Some((PetPanelRole::SelectionToolbar, gen)),
            Some((&seq, 3))
        ));
        assert!(!should_make_panel_key(None, Some((&seq, 3))));

        // Same-candidate interactive(false) bumps seq from 3 → 4, cancelling
        // an older queued interactive(true) toggle (#19).
        seq.store(4, Ordering::SeqCst);
        assert!(!should_make_panel_key(
            Some((PetPanelRole::SelectionToolbar, gen)),
            Some((&seq, 3))
        ));

        cancel_panel_reveal(PetPanelRole::SelectionToolbar);
        // A late `set_panel_key(..., true)` from the dismissed candidate must
        // refuse to show or focus the hidden panel (#19).
        assert!(!should_make_panel_key(
            Some((PetPanelRole::SelectionToolbar, gen)),
            Some((&seq, 4))
        ));
    }

    #[test]
    fn generation_checked_cancel_never_invalidates_a_newer_session() {
        let _serial = lock_panel_state_for_test();
        let first = begin_panel_open(PetPanelRole::RegionPicker);
        let second = begin_panel_open(PetPanelRole::RegionPicker);

        // Retiring session 1's teardown cannot cancel session 2's reveal (#23).
        assert!(!cancel_panel_reveal_if_generation(
            PetPanelRole::RegionPicker,
            first
        ));
        assert!(panel_generation_is_current(
            PetPanelRole::RegionPicker,
            second
        ));

        assert!(cancel_panel_reveal_if_generation(
            PetPanelRole::RegionPicker,
            second
        ));
        assert!(!panel_generation_is_current(
            PetPanelRole::RegionPicker,
            second
        ));
    }
}
