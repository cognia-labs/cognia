//! Clicks, scrolls and drags shared by the native backends.
//!
//! The adapter only sends one event at a time. Everything that decides whether
//! the next event may still be sent lives here, so it can be tested without
//! touching a desktop: the run must still be allowed to act, the target must
//! still be the observed one, and the real pointer must be where the event will
//! land. Buttons are always released.
use std::time::Duration;

use super::keymap::with_held_inputs;
use crate::automation::backend::{NativeDelivery, NativeDeliveryError};
use crate::automation::execution::{checkpoint, note_pointer_move};
use crate::automation::types::*;

/// Gap between the clicks of one double or triple click. Every platform's
/// double-click time is well above it.
const CLICK_GAP: Duration = Duration::from_millis(50);
/// A stop must not have to wait for a long pause to end.
const PAUSE_SLICE: Duration = Duration::from_millis(25);
/// The OS applies a synthetic move asynchronously, so the first look at the
/// pointer can still see the old position.
const ARRIVAL_POLLS: u32 = 50;
const ARRIVAL_INTERVAL: Duration = Duration::from_millis(5);

/// One native pointer. Every method sends or reads exactly one thing.
pub trait PointerDevice {
    fn position(&mut self) -> Result<Point>;
    fn move_to(&mut self, point: Point) -> Result<()>;
    fn button(&mut self, button: MouseButton, transition: ButtonTransition) -> Result<()>;
    /// `delta` is in wheel units, 120 per notch; positive is down or right.
    fn wheel(&mut self, delta: i32, horizontal: bool) -> Result<()>;
}

/// Whether the control's own click action can stand in for this click.
pub fn native_click_eligible(button: Option<MouseButton>, count: Option<u32>) -> bool {
    button.unwrap_or(MouseButton::Left) == MouseButton::Left && count.unwrap_or(1) == 1
}

pub fn wheel_notches(delta: i32) -> i32 {
    if delta == 0 {
        0
    } else {
        (delta / 120).abs().max(1) * delta.signum()
    }
}

/// Windows counts a vertical wheel turned away from the user as positive, which
/// scrolls up. Its horizontal wheel agrees with [`PointerDevice::wheel`].
#[cfg(any(target_os = "windows", test))]
pub fn windows_wheel_delta(delta: i32, horizontal: bool) -> i32 {
    if horizontal {
        delta
    } else {
        delta.saturating_neg()
    }
}

/// Whether a control that scrolls itself can do all of this. It moves an axis or
/// it does not, and half of a scroll must not pass for the whole.
#[cfg(any(target_os = "windows", test))]
pub fn native_scroll_covers(opts: ScrollOpts, horizontal: bool, vertical: bool) -> bool {
    (opts.dx != 0 || opts.dy != 0) && (opts.dx == 0 || horizontal) && (opts.dy == 0 || vertical)
}

struct Gesture<D, G, P> {
    device: D,
    /// Validates the target at a point. `held` is true while a button is down.
    guard: G,
    pause: P,
    sent: bool,
}

impl<D, G, P> Gesture<D, G, P>
where
    D: PointerDevice,
    G: FnMut(Point, bool) -> Result<()>,
    P: FnMut(Duration),
{
    fn new(device: D, guard: G, pause: P) -> Self {
        Self {
            device,
            guard,
            pause,
            sent: false,
        }
    }

    /// The run is checked last: asking about the target can block, and a person
    /// can take over while it does.
    fn check(&mut self, point: Point, held: bool) -> Result<()> {
        (self.guard)(point, held)?;
        checkpoint()
    }

    fn move_to(&mut self, point: Point, held: bool) -> Result<()> {
        self.check(point, held)?;
        self.sent = true;
        note_pointer_move();
        let moved = self.device.move_to(point);
        note_pointer_move();
        moved
    }

    /// A press or a wheel step lands wherever the pointer really is, which is
    /// not the planned point once the user has touched the mouse.
    fn settle(&mut self, point: Point, held: bool) -> Result<()> {
        self.check(point, held)?;
        for poll in 0..ARRIVAL_POLLS {
            if poll > 0 {
                (self.pause)(ARRIVAL_INTERVAL);
                checkpoint()?;
            }
            let at = self.device.position()?;
            if (i64::from(at.x) - i64::from(point.x)).abs() <= 1
                && (i64::from(at.y) - i64::from(point.y)).abs() <= 1
            {
                return Ok(());
            }
        }
        Err(AutomationError::PermissionDenied {
            reason: "the pointer was moved away from the target, so the remaining input was not \
                     sent"
                .into(),
        })
    }

    fn wait(&mut self, duration: Duration) -> Result<()> {
        let mut left = duration;
        while !left.is_zero() {
            let slice = left.min(PAUSE_SLICE);
            (self.pause)(slice);
            left -= slice;
            checkpoint()?;
        }
        Ok(())
    }

    fn while_pressed(
        &mut self,
        button: MouseButton,
        operation: impl FnOnce(&mut Self) -> Result<()>,
    ) -> Result<()> {
        with_held_inputs(
            self,
            &[button],
            || Ok(()),
            |gesture, button| gesture.device.button(*button, ButtonTransition::Down),
            |gesture, button| gesture.device.button(*button, ButtonTransition::Up),
            operation,
        )
    }

    fn finish(self, result: Result<()>) -> NativeDelivery {
        result.map_err(|error| NativeDeliveryError {
            error,
            may_have_delivered: self.sent,
        })
    }
}

pub fn click(
    device: impl PointerDevice,
    at: Point,
    button: Option<MouseButton>,
    count: Option<u32>,
    guard: impl FnMut(Point, bool) -> Result<()>,
    pause: impl FnMut(Duration),
) -> NativeDelivery {
    let count = count.unwrap_or(1);
    if !(1..=3).contains(&count) {
        return Err(AutomationError::BackendError {
            message: "click count must be between 1 and 3".into(),
        }
        .into());
    }
    let mut gesture = Gesture::new(device, guard, pause);
    let result = (|| {
        gesture.move_to(at, false)?;
        for index in 0..count {
            if index > 0 {
                gesture.wait(CLICK_GAP)?;
            }
            gesture.settle(at, false)?;
            gesture.while_pressed(button.unwrap_or(MouseButton::Left), |_| Ok(()))?;
        }
        Ok(())
    })();
    gesture.finish(result)
}

pub fn scroll(
    device: impl PointerDevice,
    at: Point,
    opts: ScrollOpts,
    guard: impl FnMut(Point, bool) -> Result<()>,
    pause: impl FnMut(Duration),
) -> NativeDelivery {
    let mut gesture = Gesture::new(device, guard, pause);
    let result = (|| {
        gesture.move_to(at, false)?;
        for (delta, horizontal) in [(opts.dy, false), (opts.dx, true)] {
            if delta != 0 {
                gesture.settle(at, false)?;
                gesture.device.wheel(delta, horizontal)?;
            }
        }
        Ok(())
    })();
    gesture.finish(result)
}

pub fn drag(
    device: impl PointerDevice,
    from: Point,
    to: Point,
    opts: &DragOpts,
    guard: impl FnMut(Point, bool) -> Result<()>,
    pause: impl FnMut(Duration),
) -> NativeDelivery {
    let steps = opts.steps.unwrap_or(12).max(2);
    let delay =
        Duration::from_millis(u64::from(opts.duration_ms.unwrap_or(150)) / u64::from(steps));
    let mut gesture = Gesture::new(device, guard, pause);
    let result = (|| {
        gesture.move_to(from, false)?;
        gesture.settle(from, false)?;
        gesture.while_pressed(opts.button.unwrap_or(MouseButton::Left), |gesture| {
            for step in 1..=steps {
                gesture.move_to(between(from, to, f64::from(step) / f64::from(steps)), true)?;
                gesture.wait(delay)?;
            }
            gesture.settle(to, true)
        })
    })();
    gesture.finish(result)
}

fn between(from: Point, to: Point, progress: f64) -> Point {
    let axis = |from: i32, to: i32| {
        (f64::from(from) + (f64::from(to) - f64::from(from)) * progress).round() as i32
    };
    Point {
        x: axis(from.x, to.x),
        y: axis(from.y, to.y),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::execution::ExecutionControl;
    use std::cell::RefCell;

    const ORIGIN: Point = Point { x: 0, y: 0 };
    const AT: Point = Point { x: 40, y: 20 };

    struct Desk {
        at: Point,
        events: Vec<String>,
        /// Where the user puts the pointer after the event with this number.
        user_moves: Option<(usize, Point)>,
        refuse_press: bool,
    }

    impl Desk {
        fn untouched() -> Self {
            Self {
                at: ORIGIN,
                events: Vec::new(),
                user_moves: None,
                refuse_press: false,
            }
        }

        fn record(&mut self, event: String) {
            self.events.push(event);
            if let Some((after, point)) = self.user_moves {
                if self.events.len() == after {
                    self.at = point;
                }
            }
        }
    }

    impl PointerDevice for &RefCell<Desk> {
        fn position(&mut self) -> Result<Point> {
            Ok(self.borrow().at)
        }
        fn move_to(&mut self, point: Point) -> Result<()> {
            let mut desk = self.borrow_mut();
            desk.at = point;
            desk.record(format!("move:{},{}", point.x, point.y));
            Ok(())
        }
        fn button(&mut self, button: MouseButton, transition: ButtonTransition) -> Result<()> {
            let mut desk = self.borrow_mut();
            desk.record(format!("{button:?}:{transition:?}"));
            if desk.refuse_press && transition == ButtonTransition::Down {
                return Err(AutomationError::BackendError {
                    message: "refused".into(),
                });
            }
            Ok(())
        }
        fn wheel(&mut self, delta: i32, horizontal: bool) -> Result<()> {
            self.borrow_mut()
                .record(format!("wheel:{delta}:{horizontal}"));
            Ok(())
        }
    }

    fn allowed(_: Point, _: bool) -> Result<()> {
        Ok(())
    }

    fn presses(desk: &RefCell<Desk>) -> (usize, usize) {
        let desk = desk.borrow();
        let count = |end: &str| desk.events.iter().filter(|e| e.ends_with(end)).count();
        (count(":Down"), count(":Up"))
    }

    #[test]
    fn native_press_is_only_a_single_left_click() {
        assert!(native_click_eligible(None, None));
        assert!(native_click_eligible(Some(MouseButton::Left), Some(1)));
        assert!(!native_click_eligible(Some(MouseButton::Right), None));
        assert!(!native_click_eligible(None, Some(2)));
        assert!(!native_click_eligible(None, Some(0)));
    }

    #[test]
    fn wheel_delta_smaller_than_one_notch_still_scrolls() {
        assert_eq!([0, 1, 120, -119, 240].map(wheel_notches), [0, 1, 1, -1, 2]);
    }

    #[test]
    fn scrolling_down_is_a_negative_wheel_turn_on_windows() {
        assert_eq!(windows_wheel_delta(120, false), -120);
        assert_eq!(windows_wheel_delta(-240, false), 240);
        assert_eq!(windows_wheel_delta(120, true), 120);
        assert_eq!(windows_wheel_delta(i32::MIN, false), i32::MAX);
    }

    #[test]
    fn a_control_scrolls_itself_only_when_it_moves_every_requested_axis() {
        let down = ScrollOpts { dx: 0, dy: 120 };
        let right = ScrollOpts { dx: 120, dy: 0 };
        let both = ScrollOpts { dx: -120, dy: -120 };
        assert!(native_scroll_covers(down, false, true));
        assert!(!native_scroll_covers(down, true, false));
        assert!(native_scroll_covers(right, true, false));
        assert!(!native_scroll_covers(both, false, true));
        assert!(native_scroll_covers(both, true, true));
        assert!(!native_scroll_covers(
            ScrollOpts { dx: 0, dy: 0 },
            true,
            true
        ));
    }

    #[test]
    fn a_double_click_moves_once_and_presses_twice() {
        let desk = RefCell::new(Desk::untouched());
        let mut paused = Duration::ZERO;
        click(&desk, AT, None, Some(2), allowed, |d| paused += d).unwrap();
        assert_eq!(
            desk.borrow().events,
            ["move:40,20", "Left:Down", "Left:Up", "Left:Down", "Left:Up"]
        );
        assert_eq!(paused, CLICK_GAP);
    }

    #[test]
    fn an_impossible_click_count_sends_nothing() {
        for count in [0, 4, u32::MAX] {
            let desk = RefCell::new(Desk::untouched());
            let refused = click(&desk, AT, None, Some(count), allowed, |_| {}).unwrap_err();
            assert!(!refused.may_have_delivered);
            assert!(desk.borrow().events.is_empty());
        }
    }

    #[test]
    fn a_pointer_the_user_moved_ends_the_click_before_the_next_press() {
        // After the move, and between the two clicks.
        for (after, expected) in [(1, (0, 0)), (3, (1, 1))] {
            let desk = RefCell::new(Desk {
                user_moves: Some((after, Point { x: 41, y: 90 })),
                ..Desk::untouched()
            });
            let stopped = click(&desk, AT, None, Some(2), allowed, |_| {}).unwrap_err();
            assert!(matches!(
                stopped.error,
                AutomationError::PermissionDenied { .. }
            ));
            assert!(stopped.may_have_delivered);
            assert_eq!(presses(&desk), expected);
        }
    }

    #[test]
    fn a_late_or_rounded_arrival_is_waited_for_not_refused() {
        struct Slow<'a>(&'a RefCell<Desk>, u32);
        impl PointerDevice for Slow<'_> {
            fn position(&mut self) -> Result<Point> {
                self.1 += 1;
                Ok(if self.1 < 4 {
                    ORIGIN
                } else {
                    Point {
                        x: AT.x - 1,
                        y: AT.y + 1,
                    }
                })
            }
            fn move_to(&mut self, point: Point) -> Result<()> {
                self.0.move_to(point)
            }
            fn button(&mut self, button: MouseButton, transition: ButtonTransition) -> Result<()> {
                self.0.button(button, transition)
            }
            fn wheel(&mut self, delta: i32, horizontal: bool) -> Result<()> {
                self.0.wheel(delta, horizontal)
            }
        }
        let desk = RefCell::new(Desk::untouched());
        click(Slow(&desk, 0), AT, None, None, allowed, |_| {}).unwrap();
        assert_eq!(presses(&desk), (1, 1));
    }

    #[test]
    fn a_refused_target_sends_nothing_and_says_so() {
        fn refuse(_: Point, _: bool) -> Result<()> {
            Err(AutomationError::StaleElement)
        }
        let desk = RefCell::new(Desk::untouched());
        for refused in [
            click(&desk, AT, None, None, refuse, |_| {}),
            scroll(&desk, AT, ScrollOpts { dx: 0, dy: 120 }, refuse, |_| {}),
            drag(&desk, AT, ORIGIN, &DragOpts::default(), refuse, |_| {}),
        ] {
            assert!(!refused.unwrap_err().may_have_delivered);
        }
        assert!(desk.borrow().events.is_empty());
    }

    #[test]
    fn a_failed_press_is_still_released() {
        let desk = RefCell::new(Desk {
            refuse_press: true,
            ..Desk::untouched()
        });
        assert!(click(&desk, AT, None, None, allowed, |_| {}).is_err());
        assert_eq!(presses(&desk), (1, 1));
    }

    #[test]
    fn each_wheel_axis_is_checked_on_its_own() {
        let opts = ScrollOpts { dx: -120, dy: 60 };
        let desk = RefCell::new(Desk::untouched());
        scroll(&desk, AT, opts, allowed, |_| {}).unwrap();
        assert_eq!(
            desk.borrow().events,
            ["move:40,20", "wheel:60:false", "wheel:-120:true"]
        );

        let desk = RefCell::new(Desk {
            user_moves: Some((2, ORIGIN)),
            ..Desk::untouched()
        });
        assert!(scroll(&desk, AT, opts, allowed, |_| {}).is_err());
        assert_eq!(desk.borrow().events, ["move:40,20", "wheel:60:false"]);
    }

    #[test]
    fn drag_honors_button_steps_and_duration() {
        let desk = RefCell::new(Desk::untouched());
        let mut paused = Duration::ZERO;
        let mut held = Vec::new();
        drag(
            &desk,
            Point { x: -10, y: 0 },
            Point { x: 10, y: 4 },
            &DragOpts {
                button: Some(MouseButton::Right),
                steps: Some(4),
                duration_ms: Some(80),
            },
            |_, down| {
                held.push(down);
                Ok(())
            },
            |duration| paused += duration,
        )
        .unwrap();
        assert_eq!(
            desk.borrow().events,
            [
                "move:-10,0",
                "Right:Down",
                "move:-5,1",
                "move:0,2",
                "move:5,3",
                "move:10,4",
                "Right:Up"
            ]
        );
        assert_eq!(paused, Duration::from_millis(80));
        // The dragged control travels with the pointer, so only the window is
        // checked once the button is down.
        assert_eq!(held, [false, false, true, true, true, true, true]);
    }

    #[test]
    fn a_stop_while_the_target_is_checked_sends_no_further_input() {
        // The check before the pointer moves, and the one before the press.
        for (stop_at, sent) in [(1, 0), (2, 1)] {
            let desk = RefCell::new(Desk::untouched());
            let control = ExecutionControl::default();
            let admission = control.admit(None, None, false).unwrap();
            let mut checks = 0;
            let guard = |_, _| {
                checks += 1;
                if checks == stop_at {
                    control.stop();
                }
                Ok(())
            };
            let stopped = admission
                .deliver(|| click(&desk, AT, None, None, guard, |_| {}))
                .unwrap_err();
            assert_eq!(desk.borrow().events.len(), sent);
            assert_eq!(stopped.may_have_delivered, sent > 0);
            assert_eq!(presses(&desk), (0, 0));
        }
    }

    #[test]
    fn a_stop_during_an_action_ends_it_and_releases_once() {
        type Run = fn(&RefCell<Desk>, &mut dyn FnMut(Duration)) -> NativeDelivery;
        let drags: Run = |desk, pause| {
            let to = Point { x: 80, y: 20 };
            drag(desk, AT, to, &DragOpts::default(), allowed, pause)
        };
        let clicks: Run = |desk, pause| click(desk, AT, None, Some(3), allowed, pause);
        // The second pause of the drag, and the first gap between two clicks.
        for (cancel_at, run) in [(2, drags), (1, clicks)] {
            let desk = RefCell::new(Desk::untouched());
            let control = ExecutionControl::default();
            let admission = control.admit(None, None, false).unwrap();
            let mut pauses = 0;
            let stopped = admission
                .deliver(|| {
                    run(&desk, &mut |_| {
                        pauses += 1;
                        if pauses == cancel_at {
                            control.stop();
                        }
                    })
                })
                .unwrap_err();
            assert!(matches!(
                stopped.error,
                AutomationError::PermissionDenied { .. }
            ));
            assert!(stopped.may_have_delivered);
            assert_eq!(pauses, cancel_at, "nothing waits after the stop");
            assert_eq!(presses(&desk), (1, 1));
            assert!(desk.borrow().events.last().unwrap().ends_with(":Up"));
        }
    }
}
