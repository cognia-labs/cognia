//! Raw input signals → committed steps.
//!
//! The platform hook emits one signal per physical event; a human "action" is
//! usually several of them (a double-click, a typed word, a scroll flick). This
//! reducer collapses them so the trace reads as a workflow instead of a
//! keystroke log.
//!
//! Each step carries a *target sample*: what was under the pointer, or had the
//! focus, when the action began. The caller supplies it through a callback that
//! runs only when a new step starts, because a second later the click may have
//! opened, closed or moved the very window it hit.
//!
//! The reducer is pure. It performs no capture, makes no scope decision and
//! touches no disk.

use super::journal::{PointerButton, SubmitKey};
use super::secure_input::KeyPress;
use crate::automation::input_monitor::InputModifiers;
use crate::automation::types::Point;

/// Clicks closer together than this (ms) AND within `CLICK_COALESCE_PX` are one
/// step (double/triple-click).
pub const CLICK_COALESCE_MS: i64 = 400;
/// Also the distance beyond which a press and its release are a drag.
pub const CLICK_COALESCE_PX: i32 = 6;
/// A key run with inter-key gaps under this many ms is one step.
pub const KEY_IDLE_MS: i64 = 800;
/// Consecutive scrolls within this many ms accumulate into one step.
pub const SCROLL_COALESCE_MS: i64 = 600;

/// What the platform hook emits, normalized.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawSignal {
    Press {
        point: Point,
        button: PointerButton,
        modifiers: InputModifiers,
        ts_ms: i64,
    },
    Release {
        point: Point,
        button: PointerButton,
        ts_ms: i64,
    },
    Scroll {
        point: Point,
        dy: i32,
        /// Held while the wheel turned: with Ctrl or Cmd it zooms.
        modifiers: InputModifiers,
        ts_ms: i64,
    },
    Key {
        press: KeyPress,
        ts_ms: i64,
    },
}

/// What the reducer decided to commit as one step.
#[derive(Debug, Clone, PartialEq)]
pub enum CommitIntent<T> {
    Click {
        point: Point,
        /// Where the button came up, when that is somewhere else.
        drag_to: Option<Point>,
        button: PointerButton,
        modifiers: InputModifiers,
        target: T,
        ts_ms: i64,
    },
    /// The previous `Click` was the first of `count`. It is committed on its
    /// first release so the user sees it at once, and corrected here.
    ClickRepeat { count: u32 },
    Keys {
        /// Deliberately not pre-joined into a string: joining before the secure
        /// check would mean the sensitive characters existed as text, however
        /// briefly.
        presses: Vec<KeyPress>,
        /// The Enter or Tab that ended typed text.
        submit: Option<SubmitKey>,
        target: T,
        ts_ms: i64,
    },
    Scroll {
        point: Point,
        dy: i32,
        modifiers: InputModifiers,
        target: T,
        ts_ms: i64,
    },
}

struct HeldButton<T> {
    point: Point,
    button: PointerButton,
    modifiers: InputModifiers,
    target: T,
    ts_ms: i64,
}

struct LastClick {
    point: Point,
    button: PointerButton,
    modifiers: InputModifiers,
    ts_ms: i64,
    count: u32,
}

struct KeyRun<T> {
    presses: Vec<KeyPress>,
    typed: bool,
    target: T,
    first_ts: i64,
    last_ts: i64,
}

struct ScrollRun<T> {
    point: Point,
    dy: i32,
    modifiers: InputModifiers,
    target: T,
    last_ts: i64,
}

pub struct CoalesceState<T> {
    held: Option<HeldButton<T>>,
    last_click: Option<LastClick>,
    keys: Option<KeyRun<T>>,
    /// A modifier with nothing after it yet: the start of a combination, or a
    /// step of its own if nothing follows.
    lone_modifier: Option<(KeyPress, T, i64)>,
    scroll: Option<ScrollRun<T>>,
}

impl<T> Default for CoalesceState<T> {
    fn default() -> Self {
        Self {
            held: None,
            last_click: None,
            keys: None,
            lone_modifier: None,
            scroll: None,
        }
    }
}

fn near(a: Point, b: Point) -> bool {
    a.x.abs_diff(b.x) <= CLICK_COALESCE_PX as u32 && a.y.abs_diff(b.y) <= CLICK_COALESCE_PX as u32
}

impl<T> CoalesceState<T> {
    /// Fold one raw signal, returning any steps that became final. `sample` is
    /// called when the signal starts a new step.
    pub fn fold(
        &mut self,
        sig: RawSignal,
        sample: &mut dyn FnMut(&RawSignal) -> T,
    ) -> Vec<CommitIntent<T>> {
        let mut out = Vec::new();
        match sig {
            RawSignal::Press {
                point,
                button,
                modifiers,
                ts_ms,
            } => {
                self.lone_modifier = None;
                self.flush_runs(&mut out);
                self.held = Some(HeldButton {
                    point,
                    button,
                    modifiers,
                    target: sample(&sig),
                    ts_ms,
                });
            }
            RawSignal::Release {
                point,
                button,
                ts_ms,
            } => {
                let press = match self.held.take() {
                    Some(held) if held.button == button => held,
                    // The press happened before the recording did, or another
                    // button is still down.
                    other => {
                        self.held = other;
                        self.flush_runs(&mut out);
                        HeldButton {
                            point,
                            button,
                            modifiers: InputModifiers::default(),
                            target: sample(&sig),
                            ts_ms,
                        }
                    }
                };
                self.click(press, point, ts_ms, &mut out);
            }
            RawSignal::Key { press, ts_ms } => {
                self.key(press, ts_ms, &mut || sample(&sig), &mut out);
            }
            RawSignal::Scroll {
                point,
                dy,
                modifiers,
                ts_ms,
            } => {
                self.last_click = None;
                self.lone_modifier = None;
                self.flush_keys(&mut out);
                match &mut self.scroll {
                    Some(run)
                        if ts_ms - run.last_ts <= SCROLL_COALESCE_MS
                            && run.modifiers == modifiers =>
                    {
                        run.point = point;
                        run.dy += dy;
                        run.last_ts = ts_ms;
                    }
                    _ => {
                        self.flush_scroll(&mut out);
                        self.scroll = Some(ScrollRun {
                            point,
                            dy,
                            modifiers,
                            target: sample(&sig),
                            last_ts: ts_ms,
                        });
                    }
                }
            }
        }
        out
    }

    fn click(
        &mut self,
        press: HeldButton<T>,
        released_at: Point,
        ts_ms: i64,
        out: &mut Vec<CommitIntent<T>>,
    ) {
        let drag_to = (!near(press.point, released_at)).then_some(released_at);
        if let Some(last) = &mut self.last_click {
            if drag_to.is_none()
                && press.ts_ms - last.ts_ms <= CLICK_COALESCE_MS
                && near(press.point, last.point)
                && last.button == press.button
                && last.modifiers == press.modifiers
            {
                last.count += 1;
                last.ts_ms = ts_ms;
                out.push(CommitIntent::ClickRepeat { count: last.count });
                return;
            }
        }
        self.last_click = drag_to.is_none().then_some(LastClick {
            point: press.point,
            button: press.button,
            modifiers: press.modifiers,
            ts_ms,
            count: 1,
        });
        out.push(CommitIntent::Click {
            point: press.point,
            drag_to,
            button: press.button,
            modifiers: press.modifiers,
            target: press.target,
            ts_ms: press.ts_ms,
        });
    }

    fn key(
        &mut self,
        press: KeyPress,
        ts_ms: i64,
        sample: &mut dyn FnMut() -> T,
        out: &mut Vec<CommitIntent<T>>,
    ) {
        if press.is_modifier_key() {
            // Holding a modifier repeats it, also in the middle of a typed word,
            // a Ctrl+scroll or a Shift+double-click. It ends none of them.
            match &self.lone_modifier {
                Some((held, _, _)) if held.vk == press.vk => {}
                _ => {
                    self.lone_modifier = press.acts_alone().then(|| (press, sample(), ts_ms));
                }
            }
            return;
        }
        self.lone_modifier = None;
        self.last_click = None;
        self.flush_scroll(out);

        let submit = press.submit_key();
        let typed = press.typed_char().is_some() || press.is_backspace();
        if let Some(run) = &mut self.keys {
            let continues = ts_ms - run.last_ts <= KEY_IDLE_MS;
            if continues && run.typed && submit.is_some() {
                self.flush_text(submit, out);
                return;
            }
            // Typing accumulates. Commands do not, except for the same one held
            // or repeated: `ctrl+c` and the `ctrl+v` after it are two actions.
            let joins = if run.typed {
                typed
            } else {
                run.presses
                    .last()
                    .is_some_and(|last| last.same_chord(&press))
            };
            if continues && joins {
                run.presses.push(press);
                run.last_ts = ts_ms;
                return;
            }
        }
        self.flush_keys(out);
        self.keys = Some(KeyRun {
            presses: vec![press],
            typed: typed && !press.is_backspace(),
            target: sample(),
            first_ts: ts_ms,
            last_ts: ts_ms,
        });
    }

    /// Commit everything still buffered. Called when input goes quiet and — on
    /// every control command — which is what makes those operations lossless.
    /// A button that is still down is not an action yet.
    pub fn flush(&mut self) -> Vec<CommitIntent<T>> {
        let mut out = Vec::new();
        self.flush_runs(&mut out);
        if let Some((press, target, ts_ms)) = self.lone_modifier.take() {
            out.push(CommitIntent::Keys {
                presses: vec![press],
                submit: None,
                target,
                ts_ms,
            });
        }
        out
    }

    /// True when a flush would produce nothing.
    pub fn is_empty(&self) -> bool {
        self.keys.is_none() && self.scroll.is_none() && self.lone_modifier.is_none()
    }

    /// At most one of the two is ever pending: each flushes the other.
    fn flush_runs(&mut self, out: &mut Vec<CommitIntent<T>>) {
        self.flush_keys(out);
        self.flush_scroll(out);
    }

    fn flush_keys(&mut self, out: &mut Vec<CommitIntent<T>>) {
        self.flush_text(None, out);
    }

    fn flush_text(&mut self, submit: Option<SubmitKey>, out: &mut Vec<CommitIntent<T>>) {
        if let Some(run) = self.keys.take() {
            out.push(CommitIntent::Keys {
                presses: run.presses,
                submit,
                target: run.target,
                ts_ms: run.first_ts,
            });
        }
    }

    fn flush_scroll(&mut self, out: &mut Vec<CommitIntent<T>>) {
        if let Some(run) = self.scroll.take() {
            out.push(CommitIntent::Scroll {
                point: run.point,
                dy: run.dy,
                modifiers: run.modifiers,
                target: run.target,
                ts_ms: run.last_ts,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::record::journal::TextCapture;
    use crate::automation::record::secure_input::{classify_run, SecureState};

    const NONE: InputModifiers = InputModifiers {
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
    };
    const CTRL: InputModifiers = InputModifiers { ctrl: true, ..NONE };
    const VK_TAB: u32 = 0x09;
    const VK_RETURN: u32 = 0x0D;
    const VK_CONTROL: u32 = 0x11;
    const VK_MENU: u32 = 0x12;

    /// Folds a script and keeps everything it committed.
    #[derive(Default)]
    struct Script {
        state: CoalesceState<usize>,
        samples: usize,
        out: Vec<CommitIntent<usize>>,
    }

    impl Script {
        fn feed(&mut self, sig: RawSignal) -> &mut Self {
            let samples = &mut self.samples;
            let more = self.state.fold(sig, &mut |_| {
                *samples += 1;
                *samples
            });
            self.out.extend(more);
            self
        }

        fn click(&mut self, x: i32, y: i32, ts: i64) -> &mut Self {
            self.press(x, y, PointerButton::Left, ts)
                .release(x, y, PointerButton::Left, ts + 5)
        }

        fn press(&mut self, x: i32, y: i32, button: PointerButton, ts_ms: i64) -> &mut Self {
            self.feed(RawSignal::Press {
                point: Point { x, y },
                button,
                modifiers: NONE,
                ts_ms,
            })
        }

        fn release(&mut self, x: i32, y: i32, button: PointerButton, ts_ms: i64) -> &mut Self {
            self.feed(RawSignal::Release {
                point: Point { x, y },
                button,
                ts_ms,
            })
        }

        fn key(&mut self, vk: u32, modifiers: InputModifiers, ts_ms: i64) -> &mut Self {
            let text = char::from_u32(vk)
                .filter(|c| c.is_ascii_graphic())
                .map(|c| c.to_ascii_lowercase());
            self.feed(RawSignal::Key {
                press: KeyPress {
                    vk,
                    text,
                    modifiers,
                    secure: SecureState::Plain,
                },
                ts_ms,
            })
        }

        fn typed(&mut self, text: &str, from: i64) -> &mut Self {
            for (i, c) in text.chars().enumerate() {
                self.key(c.to_ascii_uppercase() as u32, NONE, from + i as i64 * 50);
            }
            self
        }

        fn scroll(&mut self, dy: i32, ts_ms: i64) -> &mut Self {
            self.scroll_holding(NONE, dy, ts_ms)
        }

        fn scroll_holding(
            &mut self,
            modifiers: InputModifiers,
            dy: i32,
            ts_ms: i64,
        ) -> &mut Self {
            self.feed(RawSignal::Scroll {
                point: Point { x: 10, y: 10 },
                dy,
                modifiers,
                ts_ms,
            })
        }

        fn finish(&mut self) -> &[CommitIntent<usize>] {
            let rest = self.state.flush();
            self.out.extend(rest);
            &self.out
        }

        /// What the run would be journaled as, with the submit key after it.
        fn keys(&mut self) -> Vec<String> {
            self.finish();
            self.out
                .iter()
                .filter_map(|i| match i {
                    CommitIntent::Keys {
                        presses, submit, ..
                    } => {
                        let body = match classify_run(presses) {
                            TextCapture::Text { value } => format!("\"{value}\""),
                            TextCapture::Keys { chord } => chord,
                            TextCapture::Sensitive => "sensitive".into(),
                        };
                        Some(match submit {
                            Some(key) => format!("{body} then {key:?}"),
                            None => body,
                        })
                    }
                    _ => None,
                })
                .collect()
        }
    }

    fn clicks(out: &[CommitIntent<usize>]) -> usize {
        out.iter()
            .filter(|i| matches!(i, CommitIntent::Click { .. }))
            .count()
    }

    #[test]
    fn a_double_click_is_one_step_that_knows_its_count() {
        let mut s = Script::default();
        s.click(100, 100, 0).click(102, 101, 60);
        assert_eq!(clicks(&s.out), 1);
        assert_eq!(
            s.out.last(),
            Some(&CommitIntent::ClickRepeat { count: 2 }),
            "a double click must not read as a single one"
        );
        s.click(102, 101, 120);
        assert_eq!(s.out.last(), Some(&CommitIntent::ClickRepeat { count: 3 }));
    }

    #[test]
    fn clicks_apart_in_time_or_space_are_two() {
        let mut s = Script::default();
        s.click(100, 100, 0).click(100, 100, 600);
        assert_eq!(clicks(&s.out), 2);
        s.click(400, 400, 640);
        assert_eq!(clicks(&s.out), 3);
    }

    #[test]
    fn the_button_is_kept_and_never_merged() {
        let mut s = Script::default();
        s.click(100, 100, 0)
            .press(100, 100, PointerButton::Right, 10)
            .release(100, 100, PointerButton::Right, 15);
        assert_eq!(clicks(&s.out), 2);
        assert!(matches!(
            s.out[1],
            CommitIntent::Click {
                button: PointerButton::Right,
                ..
            }
        ));
    }

    #[test]
    fn a_press_released_elsewhere_is_a_drag() {
        let mut s = Script::default();
        s.press(10, 10, PointerButton::Left, 0)
            .release(200, 40, PointerButton::Left, 300);
        assert_eq!(
            s.out,
            vec![CommitIntent::Click {
                point: Point { x: 10, y: 10 },
                drag_to: Some(Point { x: 200, y: 40 }),
                button: PointerButton::Left,
                modifiers: NONE,
                target: 1,
                ts_ms: 0,
            }]
        );
        // A click where the drag ended is a new action.
        s.click(200, 40, 350);
        assert_eq!(clicks(&s.out), 2);
    }

    #[test]
    fn the_target_is_sampled_when_the_button_goes_down() {
        let mut s = Script::default();
        s.press(10, 10, PointerButton::Left, 0);
        assert_eq!(
            s.samples, 1,
            "the release may already show another window under the pointer"
        );
        s.release(10, 10, PointerButton::Left, 80);
        assert_eq!(s.samples, 1);
    }

    #[test]
    fn a_release_without_its_press_is_still_a_click() {
        let mut s = Script::default();
        s.release(5, 5, PointerButton::Left, 0);
        assert_eq!(clicks(&s.out), 1);
    }

    #[test]
    fn a_button_still_down_is_not_an_action() {
        let mut s = Script::default();
        s.press(5, 5, PointerButton::Left, 0);
        assert!(s.finish().is_empty());
    }

    #[test]
    fn typing_is_one_run_sampled_once() {
        let mut s = Script::default();
        s.typed("hello", 0);
        assert!(s.out.is_empty(), "a run must not commit mid-word");
        assert_eq!(s.samples, 1);
        assert_eq!(s.keys(), ["\"hello\""]);
    }

    #[test]
    fn enter_and_tab_end_the_text_without_spoiling_it() {
        let mut s = Script::default();
        s.typed("invoice", 0).key(VK_TAB, NONE, 400);
        assert_eq!(s.out.len(), 1, "the submit key commits at once");
        s.typed("42", 500).key(VK_RETURN, NONE, 650);
        assert_eq!(s.keys(), ["\"invoice\" then Tab", "\"42\" then Enter"]);
    }

    #[test]
    fn enter_with_nothing_typed_is_a_step_of_its_own() {
        let mut s = Script::default();
        s.key(VK_RETURN, NONE, 0);
        assert_eq!(s.keys(), ["enter"]);
    }

    #[test]
    fn a_pause_splits_typing_even_when_no_idle_flush_ran() {
        // Both keys were waiting in the queue behind a slow capture.
        let mut s = Script::default();
        s.typed("a", 0).typed("b", KEY_IDLE_MS + 1);
        assert_eq!(s.keys(), ["\"a\"", "\"b\""]);
        assert_eq!(s.samples, 2, "the focus may have moved in between");
    }

    #[test]
    fn text_and_shortcuts_do_not_mix() {
        let mut s = Script::default();
        s.typed("ab", 0)
            .key(0x41, CTRL, 100)
            .key(0x43, CTRL, 150)
            .typed("c", 200);
        assert_eq!(s.keys(), ["\"ab\"", "ctrl+a", "ctrl+c", "\"c\""]);
    }

    #[test]
    fn a_repeated_shortcut_is_one_step() {
        let mut s = Script::default();
        s.key(0x5A, CTRL, 0)
            .key(0x5A, CTRL, 100)
            .key(0x5A, CTRL, 200);
        assert_eq!(s.keys(), ["ctrl+z \u{00d7}3"]);
    }

    #[test]
    fn modifier_presses_do_not_become_steps() {
        // Windows reports the modifier itself first, macOS never does.
        let mut s = Script::default();
        s.key(VK_CONTROL, NONE, 0)
            .key(VK_CONTROL, CTRL, 40)
            .key(0x43, CTRL, 80);
        assert_eq!(s.keys(), ["ctrl+c"]);

        let mut s = Script::default();
        s.key(VK_MENU, NONE, 0).click(5, 5, 50);
        assert!(s.keys().is_empty(), "Alt+click is a click");
    }

    #[test]
    fn a_modifier_that_opens_a_menu_is_a_step() {
        let mut s = Script::default();
        s.key(VK_MENU, NONE, 0);
        assert!(!s.state.is_empty());
        assert_eq!(s.keys(), ["alt"]);
    }

    #[test]
    fn a_held_modifier_ends_neither_a_scroll_nor_a_double_click() {
        let mut s = Script::default();
        s.scroll(-1, 0).key(VK_CONTROL, CTRL, 10).scroll(-1, 20);
        assert_eq!(s.finish().len(), 1);

        let mut s = Script::default();
        s.click(5, 5, 0).key(VK_CONTROL, CTRL, 20).click(5, 5, 40);
        assert_eq!(clicks(&s.out), 1);
    }

    #[test]
    fn a_click_commits_the_typing_before_it() {
        let mut s = Script::default();
        s.typed("a", 0).click(5, 5, 50);
        assert!(matches!(s.out[0], CommitIntent::Keys { .. }));
        assert!(matches!(s.out[1], CommitIntent::Click { .. }));
    }

    #[test]
    fn typing_between_two_clicks_keeps_them_apart() {
        let mut s = Script::default();
        s.click(5, 5, 0).typed("a", 50).click(5, 5, 100);
        assert_eq!(clicks(s.finish()), 2);
    }

    #[test]
    fn a_secret_in_the_run_reaches_the_classifier_unjoined() {
        let mut s = Script::default();
        for (i, secure) in [SecureState::Plain, SecureState::Secure].iter().enumerate() {
            s.feed(RawSignal::Key {
                press: KeyPress {
                    vk: 0x41,
                    text: Some('a'),
                    modifiers: NONE,
                    secure: *secure,
                },
                ts_ms: i as i64 * 10,
            });
        }
        assert_eq!(s.keys(), ["sensitive"]);
    }

    #[test]
    fn scrolls_accumulate_within_the_window() {
        let mut s = Script::default();
        s.scroll(-1, 0).scroll(-1, 100).scroll(-1, 200);
        assert!(matches!(
            s.finish(),
            [CommitIntent::Scroll {
                dy: -3,
                target: 1,
                ..
            }]
        ));
    }

    #[test]
    fn zooming_with_the_wheel_is_not_scrolling() {
        let zoom = InputModifiers { ctrl: true, ..NONE };
        let mut s = Script::default();
        s.scroll(-1, 0)
            .scroll_holding(zoom, 1, 50)
            .scroll_holding(zoom, 1, 100);
        assert!(matches!(
            s.finish(),
            [
                CommitIntent::Scroll { dy: -1, modifiers: NONE, .. },
                CommitIntent::Scroll { dy: 2, modifiers, .. },
            ] if *modifiers == zoom
        ));
    }

    #[test]
    fn a_scroll_after_a_pause_is_a_new_step() {
        let mut s = Script::default();
        s.scroll(-1, 0).scroll(-1, SCROLL_COALESCE_MS + 1);
        assert_eq!(s.finish().len(), 2);
    }

    #[test]
    fn flushing_nothing_is_empty() {
        let mut s = Script::default();
        assert!(s.state.is_empty());
        assert!(s.finish().is_empty());
    }
}
