//! The front half of a live recording: input events in, ordered work out.
//!
//! Two promises:
//!
//! - **Input is never made to wait for a capture.** This task only reads
//!   events, asks who has the focus and coalesces. Screenshots, OCR and the
//!   journal are the committer's business. A password typed while a slow frame
//!   is being taken is therefore still classified while its field has the focus.
//! - **A control command comes after everything the user did before it.** The
//!   command drains what was already delivered, flushes the coalescer and then
//!   travels down the same queue as the steps.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::Instant;

use super::coalesce::{CoalesceState, CommitIntent, RawSignal, KEY_IDLE_MS};
use super::desktop::Desktop;
use super::journal::PointerButton;
use super::scope::{Focus, Place, WindowSnapshot};
use super::secure_input::{KeyPress, SecureFieldProbe};
use super::session::FinishReason;
use crate::automation::input_monitor::{InputButton, InputEvent};
use crate::automation::types::{ElementInfo, Point};

/// Answers a control command once its effect is on disk.
pub(super) type Ack = oneshot::Sender<Result<(), String>>;

pub(super) enum Control {
    Pause {
        ack: Ack,
    },
    Resume {
        /// The new subscription's events. Taken by the intake.
        input: Option<UnboundedReceiver<InputEvent>>,
        ack: Ack,
    },
    UndoLast {
        ack: Ack,
    },
    Finish {
        reason: FinishReason,
        /// `None` when the recorder finishes itself.
        ack: Option<Ack>,
    },
}

pub(super) enum Work {
    Commit(CommitIntent<JoinHandle<Sample>>),
    Control(Control),
}

/// The desktop as it was when an action began.
#[derive(Debug, Clone, Default)]
pub(super) struct Sample {
    pub point: Option<Point>,
    pub windows: Vec<WindowSnapshot>,
    /// The control under the pointer, or the focused one for a key run.
    pub element: Option<ElementInfo>,
    /// The action went to Cognia. The recorder's own controls are there, so none
    /// of it is part of what is being recorded.
    pub own: bool,
}

impl Sample {
    async fn take(desktop: Arc<dyn Desktop>, point: Option<Point>) -> Self {
        let element = async {
            match point {
                Some(point) => desktop.element_at(point).await,
                None => desktop.focused_element().await,
            }
        };
        let in_front = async {
            match point {
                Some(point) => desktop.own_window_at(point).await,
                None => false,
            }
        };
        let (windows, element, in_front) = tokio::join!(desktop.windows(), element, in_front);
        let pid = element.as_ref().and_then(|e| e.process_id);
        // An overlay of ours may let the click through to the window below it.
        let passed_through = point.is_some_and(|point| {
            windows
                .iter()
                .any(|w| Some(w.pid) == pid && w.contains(point))
        });
        Self {
            own: pid == Some(std::process::id()) || (in_front && !passed_through),
            point,
            windows,
            element,
        }
    }

    pub fn place(&self) -> Place<'_> {
        let element = self.element.as_ref();
        match self.point {
            Some(point) => Place::Pointer {
                point,
                hit_pid: element.and_then(|e| e.process_id),
            },
            None => Place::Focus(element.and_then(|e| {
                Some(Focus {
                    pid: e.process_id?,
                    window_title: e.window_title.as_deref(),
                    bounds: e.bounding_rect,
                })
            })),
        }
    }
}

pub(super) struct Intake {
    desktop: Arc<dyn Desktop>,
    secure_probe: Arc<dyn SecureFieldProbe>,
    work: UnboundedSender<Work>,
    coalesce: CoalesceState<JoinHandle<Sample>>,
    /// When the buffered run counts as finished. Moved by keys and scrolling
    /// only: a moving mouse says nothing about whether typing has stopped.
    flush_at: Option<Instant>,
}

impl Intake {
    pub fn new(
        desktop: Arc<dyn Desktop>,
        secure_probe: Arc<dyn SecureFieldProbe>,
        work: UnboundedSender<Work>,
    ) -> Self {
        Self {
            desktop,
            secure_probe,
            work,
            coalesce: CoalesceState::default(),
            flush_at: None,
        }
    }

    /// Runs until the session is torn down or the committer is gone.
    pub async fn run(
        mut self,
        input: UnboundedReceiver<InputEvent>,
        mut control: UnboundedReceiver<Control>,
    ) {
        let mut input = Some(input);
        loop {
            tokio::select! {
                biased;

                command = control.recv() => {
                    let Some(mut command) = command else { return };
                    if let Some(rx) = &mut input {
                        for _ in 0..rx.len() {
                            if let Ok(event) = rx.try_recv() {
                                self.take(event);
                            }
                        }
                    }
                    self.flush();
                    if let Control::Resume { input: fresh, .. } = &mut command {
                        input = fresh.take();
                    }
                    if self.work.send(Work::Control(command)).is_err() {
                        return;
                    }
                }

                event = next(&mut input) => match event {
                    Some(event) => self.take(event),
                    None => input = None,
                },

                () = tokio::time::sleep_until(self.flush_at.unwrap_or_else(Instant::now)),
                    if self.flush_at.is_some() => self.flush(),
            }
        }
    }

    fn take(&mut self, event: InputEvent) {
        let button = |button| match button {
            InputButton::Left => PointerButton::Left,
            InputButton::Right => PointerButton::Right,
            InputButton::Middle => PointerButton::Middle,
        };
        let signal = match event {
            InputEvent::MouseMoved { .. } => return,
            InputEvent::MouseDown {
                x,
                y,
                button: b,
                ts_ms,
            } => RawSignal::Press {
                point: Point { x, y },
                button: button(b),
                modifiers: self.desktop.held_modifiers(),
                ts_ms,
            },
            InputEvent::MouseUp {
                x,
                y,
                button: b,
                ts_ms,
            } => RawSignal::Release {
                point: Point { x, y },
                button: button(b),
                ts_ms,
            },
            InputEvent::Scroll { x, y, dy, ts_ms } => RawSignal::Scroll {
                point: Point { x, y },
                dy,
                modifiers: self.desktop.held_modifiers(),
                ts_ms,
            },
            // The secure state is sampled here rather than in the hook: the hook
            // callback runs on the OS input thread under a hard timeout (Windows
            // evicts a slow `WH_KEYBOARD_LL`), and an accessibility focus query
            // has no business there.
            InputEvent::KeyDown {
                vk,
                text,
                modifiers,
                ts_ms,
            } => RawSignal::Key {
                press: KeyPress {
                    vk,
                    text,
                    modifiers,
                    secure: self.secure_probe.probe(),
                },
                ts_ms,
            },
        };
        let desktop = &self.desktop;
        let ready = self.coalesce.fold(signal, &mut |signal| {
            let point = match *signal {
                RawSignal::Press { point, .. }
                | RawSignal::Release { point, .. }
                | RawSignal::Scroll { point, .. } => Some(point),
                RawSignal::Key { .. } => None,
            };
            tokio::spawn(Sample::take(desktop.clone(), point))
        });
        self.send(ready);
        self.flush_at = (!self.coalesce.is_empty())
            .then(|| Instant::now() + Duration::from_millis(KEY_IDLE_MS as u64));
    }

    fn flush(&mut self) {
        let rest = self.coalesce.flush();
        self.send(rest);
        self.flush_at = None;
    }

    fn send(&self, intents: Vec<CommitIntent<JoinHandle<Sample>>>) {
        for intent in intents {
            // A closed queue means the recording is over; the next control
            // command or the teardown ends this task.
            let _ = self.work.send(Work::Commit(intent));
        }
    }
}

/// The next input event, or never while paused.
async fn next(rx: &mut Option<UnboundedReceiver<InputEvent>>) -> Option<InputEvent> {
    match rx {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::mpsc::unbounded_channel;

    use super::*;
    use crate::automation::record::test_rig::{element, rect, window, Rig};

    fn down(x: i32) -> InputEvent {
        InputEvent::MouseDown {
            x,
            y: 10,
            button: InputButton::Left,
            ts_ms: 1,
        }
    }

    fn up(x: i32) -> InputEvent {
        InputEvent::MouseUp {
            x,
            y: 10,
            button: InputButton::Left,
            ts_ms: 2,
        }
    }

    #[tokio::test]
    async fn a_command_travels_behind_every_event_that_was_delivered_before_it() {
        let rig = Rig::idle();
        let (input, events) = unbounded_channel();
        let (control, commands) = unbounded_channel();
        let (work, mut done) = unbounded_channel();
        for x in [10, 50] {
            input.send(down(x)).unwrap();
            input.send(up(x)).unwrap();
        }
        let (ack, _answer) = oneshot::channel();
        control.send(Control::Pause { ack }).ok().unwrap();
        tokio::spawn(
            Intake::new(rig.desktop.clone(), rig.probe.clone(), work).run(events, commands),
        );
        for _ in 0..2 {
            assert!(matches!(done.recv().await, Some(Work::Commit(_))));
        }
        assert!(matches!(
            done.recv().await,
            Some(Work::Control(Control::Pause { .. }))
        ));
    }

    #[tokio::test]
    async fn a_click_belongs_to_what_received_it_not_to_what_floats_above() {
        let rig = Rig::idle();
        let at = Some(Point { x: 10, y: 10 });
        let own = |rig: &Rig| Sample::take(rig.desktop.clone(), at);
        rig.desktop
            .set_windows(vec![window(1, 7, "Notes", rect(0, 0, 100, 60))]);

        *rig.desktop.element.lock() = Some(element(7, Some("Save"), None));
        assert!(!own(&rig).await.own);

        // An overlay of ours that lets the click through to Notes.
        rig.desktop.own_window_in_front(true);
        assert!(!own(&rig).await.own);

        // Our window took it: nothing below it did.
        *rig.desktop.element.lock() = None;
        assert!(own(&rig).await.own);
        rig.desktop.own_window_in_front(false);
        *rig.desktop.element.lock() = Some(element(std::process::id(), Some("Undo"), None));
        assert!(own(&rig).await.own);
    }
}
