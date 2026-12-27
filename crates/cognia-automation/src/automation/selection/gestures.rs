//! Decide when a gesture warrants reading a selection (ADR-0095).
//! The host owns the observer subscription, clock, timers and cancellation.

use crate::automation::input_monitor::{InputEvent, InputModifiers};
use crate::automation::types::Rect;

/// How far the pointer must travel between press and release before the
/// release counts as a drag-selection. Above AppKit's own ~3pt drag slop, so a
/// shaky click is still a click.
const DRAG_THRESHOLD_PX: i32 = 6;
/// Ceiling for consecutive clicks to count as a double / triple click. Matches
/// the macOS default double-click interval.
const MULTI_CLICK_MS: i64 = 500;
/// How far consecutive clicks may drift and still be "the same spot".
const MULTI_CLICK_SLOP_PX: i32 = 4;
/// Quiet period a changing selection must hold before the toolbar appears.
///
/// Keyboard selection (⇧→ held down) emits one notification per keystroke; without
/// this the capsule would strobe under the caret. Also absorbs the burst an
/// app emits while it settles after a drag.
const SELECTION_SETTLE_MS: u64 = 350;
/// Selections larger than this never raise the toolbar on their own.
///
/// ⌘A in a document is the case that matters: the user is about to delete or
/// replace everything, not translate it, and a capsule appearing over the
/// selection is pure obstruction. They can still use the action chords.
/// Distinct from — and far below — `MAX_SELECTION_CHARS`, which is the
/// *storage* cap applied once text is actually read.
///
/// Counted in characters of the text that was read, whichever way it was read:
/// see [`exceeds_auto_raise_limit`].
pub const SELECTION_MAX_AUTO_RAISE_CHARS: usize = 4_000;

/// Whether text is too long to raise the toolbar on its own.
///
/// The one place this is decided. An accessibility read and an OCR read both
/// end up here, so the same selection gets the same answer on every platform.
pub fn exceeds_auto_raise_limit(text: &str) -> bool {
    text.chars().nth(SELECTION_MAX_AUTO_RAISE_CHARS).is_some()
}

/// Where a publish attempt came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectionTrigger {
    /// An `AXSelectedTextChanged` notification that has since settled.
    AxObserver,
    /// A gated pointer release, for applications that post no notifications.
    Click,
}

/// A pointer press, remembered so the matching release can be classified.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PressRecord {
    pub x: i32,
    pub y: i32,
    pub ts_ms: i64,
}

/// Follows the primary button from press to release.
///
/// Whoever a press belongs to also owns its release. A drag that starts on the
/// toolbar, or that draws a region for the region picker, moves the pointer like
/// a text selection does, but it selected nothing in the application underneath.
/// Judging the release on its own made Cognia read, or screenshot, whatever the
/// pointer had crossed.
#[derive(Debug, Default)]
pub struct GestureTracker {
    press: Option<PressRecord>,
    previous_release: Option<PressRecord>,
    click_count: u32,
    button_down: bool,
    press_is_ours: bool,
}

impl GestureTracker {
    /// `ours` when Cognia handles this press itself.
    pub fn press(&mut self, press: PressRecord, ours: bool) {
        self.button_down = true;
        self.press_is_ours = ours;
        self.press = (!ours).then_some(press);
        if ours {
            // The next click in another application starts a new count.
            self.previous_release = None;
            self.click_count = 0;
        }
    }

    /// What the release meant, or `None` when it ended a press of our own.
    pub fn release(&mut self, release: PressRecord) -> Option<ClickIntent> {
        self.button_down = false;
        if std::mem::take(&mut self.press_is_ours) {
            return None;
        }
        let (intent, count) = classify_release(
            self.press.take(),
            release,
            self.previous_release,
            self.click_count,
        );
        self.previous_release = Some(release);
        self.click_count = count;
        Some(intent)
    }

    /// While this is true a selection may still be changing under the pointer.
    pub fn button_down(&self) -> bool {
        self.button_down
    }
}

/// What a pointer release meant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClickIntent {
    /// The pointer travelled — the user dragged out a selection. Carries the
    /// bounding box, which is also the OCR fallback's capture region.
    Drag { bounds: Rect },
    /// Two or more clicks in the same spot — select-word / select-paragraph.
    MultiClick { count: u32 },
    /// A plain click. Selects nothing, so it costs nothing.
    Ignore,
}

/// Classify a pointer release, and carry the multi-click counter forward.
///
/// This is the whole point of the gate: before it, *every* left-button release
/// anywhere on the desktop spawned a task that slept 60ms, did an AX selection
/// read, and on failure slept another 120ms and read again. A plain click
/// cannot have produced a selection, so it should cost nothing at all.
pub fn classify_release(
    press: Option<PressRecord>,
    release: PressRecord,
    previous_release: Option<PressRecord>,
    previous_count: u32,
) -> (ClickIntent, u32) {
    let count = match previous_release {
        Some(previous)
            if release.ts_ms.saturating_sub(previous.ts_ms) <= MULTI_CLICK_MS
                && (release.x - previous.x).abs() <= MULTI_CLICK_SLOP_PX
                && (release.y - previous.y).abs() <= MULTI_CLICK_SLOP_PX =>
        {
            previous_count.saturating_add(1)
        }
        _ => 1,
    };

    if let Some(press) = press {
        let dx = release.x - press.x;
        let dy = release.y - press.y;
        if dx.abs() >= DRAG_THRESHOLD_PX || dy.abs() >= DRAG_THRESHOLD_PX {
            return (
                ClickIntent::Drag {
                    bounds: Rect {
                        x: press.x.min(release.x),
                        y: press.y.min(release.y),
                        width: dx.abs(),
                        height: dy.abs(),
                    },
                },
                count,
            );
        }
    }

    if count >= 2 {
        (ClickIntent::MultiClick { count }, count)
    } else {
        (ClickIntent::Ignore, count)
    }
}

/// Decide which layer owns this pointer release, if either.
///
/// The two layers must not both read the same selection. The deciding question
/// is not "does this application generally post notifications" but the much
/// narrower "did it post one *for the gesture that is ending right now*" —
/// which is exactly what an armed settle timer means.
///
/// That distinction matters. Keying off an app's past behaviour needs a pid to
/// compare against, and the only pid available at mouse-up comes from the last
/// notification — so the comparison would be true by construction, and a user
/// moving from a talkative app (Safari) to a silent one (Terminal) inside the
/// trust window would have their drag routed to a layer that never fires.
/// Asking about the current gesture has no such window and needs no pid:
///
/// - Talkative app: notifications arrive during the drag, the settle is armed,
///   the release defers, and the settle fires immediately after (the mid-drag
///   interlock has just been released).
/// - Silent app: nothing armed it, so the release reads the selection itself.
pub fn resolve_trigger(intent: ClickIntent, settle_armed: bool) -> Option<SelectionTrigger> {
    if settle_armed {
        return Some(SelectionTrigger::AxObserver);
    }
    match intent {
        ClickIntent::Drag { .. } | ClickIntent::MultiClick { .. } => Some(SelectionTrigger::Click),
        ClickIntent::Ignore => None,
    }
}

/// What a selection signal should do to the settle timer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettleAction {
    /// (Re-)start the quiet period. Re-arming pushes the deadline *later*,
    /// which is what makes a burst of keystrokes collapse into one publish.
    Arm { deadline_ms: i64 },
    /// The selection emptied — take the toolbar away immediately.
    DismissNow,
    /// Too large to raise on its own.
    Ignore,
}

pub fn settle_decision(signal_len: i64, now_ms: i64) -> SettleAction {
    if signal_len == 0 {
        return SettleAction::DismissNow;
    }
    // The platform counts UTF-16 units and a character takes at most two, so
    // only past twice the limit is the answer certain without reading. Anything
    // closer is decided on the text itself.
    if signal_len > 2 * SELECTION_MAX_AUTO_RAISE_CHARS as i64 {
        return SettleAction::Ignore;
    }
    // `signal_len < 0` means the platform could not measure it (always on
    // Windows). Arm anyway; the real size is checked after the read.
    SettleAction::Arm {
        deadline_ms: now_ms.saturating_add(SELECTION_SETTLE_MS as i64),
    }
}

/// `InputEvent::KeyDown` carries a Windows-style virtual-key code on every
/// platform — the macOS tap runs its raw CGKeyCode through
/// `cg_keycode_to_vk` before publishing — so one constant covers both.
const VK_ESCAPE: u32 = 0x1B;

pub fn is_escape_key(vk: u32) -> bool {
    vk == VK_ESCAPE
}

/// Modifier keys, which start a chord rather than ending the selection.
///
/// Only Windows' low-level keyboard hook reports these: the macOS tap
/// subscribes to `KeyDown` and not `FlagsChanged`, so a bare ⌥ or ⇧ never
/// reaches us there. Without this, holding ⌥⇧ to press an action chord
/// dismissed the toolbar on the very first modifier.
pub fn is_modifier_key(vk: u32) -> bool {
    const VK_SHIFT: u32 = 0x10;
    const VK_CONTROL: u32 = 0x11;
    const VK_MENU: u32 = 0x12;
    const VK_LWIN: u32 = 0x5B;
    const VK_RWIN: u32 = 0x5C;
    const VK_LSHIFT: u32 = 0xA0;
    const VK_RSHIFT: u32 = 0xA1;
    const VK_LCONTROL: u32 = 0xA2;
    const VK_RCONTROL: u32 = 0xA3;
    const VK_LMENU: u32 = 0xA4;
    const VK_RMENU: u32 = 0xA5;
    matches!(
        vk,
        VK_SHIFT
            | VK_CONTROL
            | VK_MENU
            | VK_LWIN
            | VK_RWIN
            | VK_LSHIFT
            | VK_RSHIFT
            | VK_LCONTROL
            | VK_RCONTROL
            | VK_LMENU
            | VK_RMENU
    )
}

/// Keys that *build* a selection rather than ending one.
///
/// Without this the keyboard path is broken by construction: ⇧→ and ⇧↓ are the
/// very keystrokes that create the selection, and they arrive as `KeyDown`
/// events that land in the "the user has moved on" branch — so the toolbar
/// would dismiss itself the instant it was armed. `A` is included while a
/// settle is pending because ⌘A / ^A is select-all; outside that window it is
/// an ordinary letter and must still dismiss.
fn is_navigation_vk(vk: u32) -> bool {
    const VK_PRIOR: u32 = 0x21; // Page Up
    const VK_NEXT: u32 = 0x22; // Page Down
    const VK_END: u32 = 0x23;
    const VK_HOME: u32 = 0x24;
    const VK_LEFT: u32 = 0x25;
    const VK_UP: u32 = 0x26;
    const VK_RIGHT: u32 = 0x27;
    const VK_DOWN: u32 = 0x28;
    matches!(
        vk,
        VK_PRIOR | VK_NEXT | VK_END | VK_HOME | VK_LEFT | VK_UP | VK_RIGHT | VK_DOWN
    )
}

/// Bare navigation keys (no Shift and no shortcut modifier) move the caret and
/// collapse the active selection (#22).
pub fn is_bare_navigation_key(vk: u32, modifiers: InputModifiers) -> bool {
    is_navigation_vk(vk) && !modifiers.shift && !modifiers.ctrl && !modifiers.alt && !modifiers.meta
}

/// Keys that extend an active keyboard selection while the observer settle timer
/// is armed. Bare navigation keys (without Shift) never build a selection and
/// must invalidate any cached candidate (#22).
pub fn is_selection_navigation_key(vk: u32, modifiers: InputModifiers, settle_armed: bool) -> bool {
    const VK_A: u32 = 0x41;
    (settle_armed && modifiers.shift && is_navigation_vk(vk))
        || (settle_armed && vk == VK_A && (modifiers.meta || modifiers.ctrl))
}

/// Where a pointer event happened, if it carries a position.
pub fn pointer_position(event: &InputEvent) -> Option<(i32, i32)> {
    match *event {
        InputEvent::MouseMoved { x, y, .. }
        | InputEvent::MouseDown { x, y, .. }
        | InputEvent::MouseUp { x, y, .. }
        | InputEvent::Scroll { x, y, .. } => Some((x, y)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::automation::input_monitor::InputButton;

    #[test]
    fn drag_and_multi_click_cutoffs_are_inclusive() {
        let previous = press(0, 0, 100);
        let release = press(4, -4, 600);
        assert_eq!(
            classify_release(None, release, Some(previous), 1),
            (ClickIntent::MultiClick { count: 2 }, 2)
        );
        let (intent, count) =
            classify_release(Some(press(-2, -4, 400)), release, Some(previous), 1);
        assert!(matches!(intent, ClickIntent::Drag { .. }));
        assert_eq!(count, 2);
        assert_eq!(
            resolve_trigger(intent, true),
            Some(SelectionTrigger::AxObserver)
        );
    }

    #[test]
    fn observer_quiet_period_uses_the_signal_clock_without_wrapping() {
        assert_eq!(
            settle_decision(1, 1_000),
            SettleAction::Arm { deadline_ms: 1_350 }
        );
        assert_eq!(
            settle_decision(-1, i64::MAX),
            SettleAction::Arm {
                deadline_ms: i64::MAX
            }
        );
    }

    #[test]
    fn recognizes_escape_by_virtual_key_on_every_platform() {
        // `InputEvent` publishes Windows-style virtual keys everywhere: the
        // macOS tap runs its CGKeyCode through `cg_keycode_to_vk` first. The
        // raw macOS keycode for Escape (53) is the CGKeyCode for `keypad 1`
        // once translated, so matching on it dismissed on the wrong key and
        // never on Escape.
        assert!(is_escape_key(0x1B));
        assert!(!is_escape_key(53));
        assert!(!is_escape_key(0));
    }

    #[test]
    fn modifier_presses_do_not_count_as_moving_on() {
        // Windows' low-level hook reports bare modifiers; without this the
        // ⌥ of ⌥⇧3 dismissed the toolbar before the chord completed.
        for vk in [0x10, 0x11, 0x12, 0x5B, 0xA0, 0xA4] {
            assert!(is_modifier_key(vk), "vk {vk:#04x} should be a modifier");
        }
        // Digits and letters are ordinary keys — they defer to the shortcut
        // claim window rather than being ignored outright.
        for vk in [0x31, 0x36, 0x41, 0x1B] {
            assert!(
                !is_modifier_key(vk),
                "vk {vk:#04x} should not be a modifier"
            );
        }
    }

    /// Shifted navigation keys extend an active selection while the settle timer
    /// is armed, whereas bare navigation keys collapse the selection and must
    /// invalidate any cached candidate (#22).
    #[test]
    fn selection_navigation_keys_require_shift_and_bare_navigation_keys_dismiss() {
        let bare = InputModifiers::default();
        let shift = InputModifiers {
            shift: true,
            ..InputModifiers::default()
        };
        let cmd = InputModifiers {
            meta: true,
            ..InputModifiers::default()
        };
        for vk in [0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28] {
            assert!(
                is_selection_navigation_key(vk, shift, true),
                "Shift+vk {vk:#04x} while settle is armed builds a selection"
            );
            assert!(
                !is_selection_navigation_key(vk, bare, false),
                "bare vk {vk:#04x} collapses selection and must dismiss"
            );
            assert!(
                !is_selection_navigation_key(vk, bare, true),
                "bare vk {vk:#04x} does not build a selection even if settle is armed"
            );
            assert!(
                is_bare_navigation_key(vk, bare),
                "bare vk {vk:#04x} must trigger immediate stale-candidate invalidation"
            );
            assert!(!is_bare_navigation_key(vk, shift));
        }
        // ⌘A / ^A only counts while a settle is pending with Cmd or Ctrl.
        assert!(is_selection_navigation_key(0x41, cmd, true));
        assert!(!is_selection_navigation_key(0x41, bare, true));
        assert!(!is_selection_navigation_key(0x41, cmd, false));
        // Ordinary typing still dismisses.
        assert!(!is_selection_navigation_key(0x42, shift, true));
        assert!(!is_selection_navigation_key(0x31, bare, true));
    }

    fn press(x: i32, y: i32, ts_ms: i64) -> PressRecord {
        PressRecord { x, y, ts_ms }
    }

    #[test]
    fn a_plain_click_selects_nothing_and_so_costs_nothing() {
        let (intent, count) = classify_release(Some(press(10, 10, 0)), press(12, 11, 40), None, 0);
        assert_eq!(intent, ClickIntent::Ignore);
        assert_eq!(count, 1);
    }

    #[test]
    fn a_drag_reports_its_bounding_box() {
        // The box is also the OCR fallback's capture region, so its origin has
        // to be the top-left corner regardless of drag direction.
        let (intent, _) = classify_release(Some(press(100, 80, 0)), press(40, 20, 120), None, 0);
        assert_eq!(
            intent,
            ClickIntent::Drag {
                bounds: Rect {
                    x: 40,
                    y: 20,
                    width: 60,
                    height: 60
                }
            }
        );
    }

    #[test]
    fn a_sub_threshold_wobble_is_still_a_click() {
        let (intent, _) = classify_release(Some(press(10, 10, 0)), press(15, 14, 30), None, 0);
        assert_eq!(intent, ClickIntent::Ignore);
    }

    #[test]
    fn consecutive_clicks_in_one_spot_become_a_multi_click() {
        let first = press(10, 10, 0);
        let (intent, count) = classify_release(Some(first), press(10, 10, 200), Some(first), 1);
        assert_eq!(intent, ClickIntent::MultiClick { count: 2 });
        assert_eq!(count, 2);

        let second = press(10, 10, 200);
        let (intent, count) = classify_release(Some(second), press(11, 10, 380), Some(second), 2);
        assert_eq!(intent, ClickIntent::MultiClick { count: 3 });
        assert_eq!(count, 3);
    }

    #[test]
    fn a_slow_or_distant_second_click_starts_a_new_run() {
        let first = press(10, 10, 0);
        // Too late.
        let (intent, count) = classify_release(Some(first), press(10, 10, 900), Some(first), 1);
        assert_eq!(intent, ClickIntent::Ignore);
        assert_eq!(count, 1);
        // Too far.
        let (intent, count) = classify_release(Some(first), press(60, 10, 100), Some(first), 1);
        assert!(matches!(intent, ClickIntent::Drag { .. }));
        assert_eq!(count, 1);
    }

    fn a_drag() -> ClickIntent {
        ClickIntent::Drag {
            bounds: Rect {
                x: 0,
                y: 0,
                width: 40,
                height: 12,
            },
        }
    }

    /// The arbitration that stops both layers reading the same selection.
    #[test]
    fn a_gesture_the_observer_already_saw_belongs_to_the_observer() {
        assert_eq!(
            resolve_trigger(a_drag(), true),
            Some(SelectionTrigger::AxObserver)
        );
        // Even a gesture the click gate would have ignored: a double-click in
        // a talkative app is the observer's, and its settle will publish it.
        assert_eq!(
            resolve_trigger(ClickIntent::Ignore, true),
            Some(SelectionTrigger::AxObserver)
        );
    }

    #[test]
    fn an_app_that_posted_nothing_falls_back_to_the_click_path() {
        assert_eq!(
            resolve_trigger(a_drag(), false),
            Some(SelectionTrigger::Click)
        );
        assert_eq!(
            resolve_trigger(ClickIntent::MultiClick { count: 2 }, false),
            Some(SelectionTrigger::Click)
        );
    }

    /// Regression guard for the shape this replaced. Routing by "which app is
    /// this" needed a pid taken from the last notification, which made the
    /// comparison true by construction and stranded a user who moved from a
    /// talkative app to a silent one. Arbitration must depend only on whether
    /// THIS gesture was observed.
    #[test]
    fn arbitration_does_not_depend_on_any_app_reputation() {
        assert_eq!(
            resolve_trigger(a_drag(), false),
            Some(SelectionTrigger::Click),
            "a silent app must read on release no matter what came before it"
        );
    }

    #[test]
    fn a_plain_click_triggers_neither_layer() {
        assert_eq!(resolve_trigger(ClickIntent::Ignore, false), None);
    }

    #[test]
    fn a_settling_selection_pushes_its_deadline_out_rather_than_firing() {
        // This is the debounce: every keystroke of a ⇧→ run re-arms, so the
        // capsule appears once the caret stops instead of strobing.
        let first = settle_decision(3, 1_000);
        let second = settle_decision(4, 1_120);
        match (first, second) {
            (
                SettleAction::Arm {
                    deadline_ms: first_deadline,
                },
                SettleAction::Arm {
                    deadline_ms: second_deadline,
                },
            ) => assert!(second_deadline > first_deadline),
            other => panic!("expected two arms, got {other:?}"),
        }
    }

    #[test]
    fn an_emptied_selection_dismisses_immediately() {
        assert_eq!(settle_decision(0, 1_000), SettleAction::DismissNow);
    }

    #[test]
    fn select_all_is_too_large_to_raise_the_toolbar() {
        // ⌘A over a document: the user is about to replace or delete it, not
        // translate it, and a capsule over the selection is pure obstruction.
        let certain = 2 * SELECTION_MAX_AUTO_RAISE_CHARS as i64;
        assert_eq!(settle_decision(certain + 1, 1_000), SettleAction::Ignore);
        assert!(matches!(
            settle_decision(certain, 1_000),
            SettleAction::Arm { .. }
        ));
    }

    /// The observer reports UTF-16 units and the limit is in characters. Asking
    /// the observer alone refused 2,001 emoji and, on Windows, accepted 4,000.
    #[test]
    fn the_auto_raise_limit_counts_the_same_unit_for_every_text() {
        for glyph in ["x", "界", "😀"] {
            let at_limit = glyph.repeat(SELECTION_MAX_AUTO_RAISE_CHARS);
            let units = at_limit.encode_utf16().count() as i64;
            assert!(
                matches!(settle_decision(units, 0), SettleAction::Arm { .. }),
                "{glyph}"
            );
            assert!(!exceeds_auto_raise_limit(&at_limit), "{glyph}");
            assert!(exceeds_auto_raise_limit(&format!("{at_limit}{glyph}")));
        }
    }

    #[test]
    fn a_press_on_cognias_own_surface_keeps_its_release() {
        let mut tracker = GestureTracker::default();
        // Dragged from the toolbar, or across the screen for a region pick.
        tracker.press(press(10, 10, 0), true);
        assert!(tracker.button_down());
        assert_eq!(tracker.release(press(300, 200, 400)), None);
        assert!(!tracker.button_down());

        // The next gesture elsewhere is the user's again, and clicks on the
        // toolbar do not count towards a double click there.
        tracker.press(press(300, 200, 500), false);
        assert_eq!(
            tracker.release(press(300, 200, 520)),
            Some(ClickIntent::Ignore)
        );
        tracker.press(press(300, 200, 600), false);
        assert_eq!(
            tracker.release(press(300, 200, 620)),
            Some(ClickIntent::MultiClick { count: 2 })
        );
        tracker.press(press(0, 0, 2_000), false);
        assert!(matches!(
            tracker.release(press(90, 0, 2_100)),
            Some(ClickIntent::Drag { .. })
        ));
    }

    #[test]
    fn an_unmeasurable_length_still_arms_and_is_rechecked_after_the_read() {
        // Windows UIA hands the callback no length. Arming on `-1` is what
        // keeps the feature working there; `spawn_publish` re-applies the
        // bound once it has the real text.
        assert!(matches!(
            settle_decision(-1, 1_000),
            SettleAction::Arm { .. }
        ));
    }

    #[test]
    fn every_positioned_pointer_event_updates_the_fallback_anchor() {
        assert_eq!(
            pointer_position(&InputEvent::MouseMoved {
                x: 3,
                y: 4,
                ts_ms: 0
            }),
            Some((3, 4))
        );
        assert_eq!(
            pointer_position(&InputEvent::MouseUp {
                x: 5,
                y: 6,
                button: InputButton::Left,
                ts_ms: 0
            }),
            Some((5, 6))
        );
        assert_eq!(
            pointer_position(&InputEvent::Scroll {
                x: 7,
                y: 8,
                dy: 1,
                ts_ms: 0
            }),
            Some((7, 8))
        );
    }
}
