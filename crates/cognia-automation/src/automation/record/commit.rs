//! The back half of a live recording: one intent at a time becomes a step on
//! disk. Everything that touches the screen or the journal happens here, in the
//! order the user acted.
//!
//! Scope is enforced before capture: [`ScopeBinding::decide`] comes first and
//! only then is the screen touched. An out-of-scope action produces an opaque
//! marker with no element and no frame.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;

use super::assets::{self, RecordingId};
use super::coalesce::CommitIntent;
use super::desktop::Desktop;
use super::events::{EventSink, RecordEvent};
use super::intake::{Ack, Control, Sample, Work};
use super::journal::{
    InterruptReason, JournalRecord, JournalSink, ModifierKey, RecordedStep, SafeElement, StepKind,
};
use super::limits::{LimitKind, LimitTracker, LimitUsage};
use super::ocr_fallback::{cut_region, needs_ocr, ocr_region, RegionOcr};
use super::scope::{display_at, monitor_rect, ScopeBinding, ScopeVerdict, WindowSnapshot};
use super::secure_input::classify_run;
use super::session::{now_ms, CaptureSettings, FinishReason, Phase, RecorderState};
use crate::automation::platform::shared::screenshot;
use crate::automation::region_pick::geometry::intersect;
use crate::automation::types::{MonitorInfo, Rect, Screenshot};

/// How often the duration limit is looked at.
const CLOCK_TICK: Duration = Duration::from_secs(1);

const NOT_SAVED: &str = "the recorder could not write to disk";

/// Owns the journal of one recording. There is exactly one.
pub(super) struct Committer {
    pub state: RecorderState,
    pub recording_id: RecordingId,
    pub root: PathBuf,
    pub desktop: Arc<dyn Desktop>,
    pub sink: EventSink,
    pub scope: ScopeBinding,
    pub settings: CaptureSettings,
    pub ocr: Option<Arc<dyn RegionOcr>>,
    pub step_count: Arc<AtomicU32>,
    pub usage: Arc<Mutex<Vec<LimitUsage>>>,
    pub limits: LimitTracker,
    pub journal: Box<dyn JournalSink>,
    /// The way back to the front of the queue, for ending the recording from
    /// here without losing what the user did meanwhile.
    pub control: UnboundedSender<Control>,
    pub seq: u32,
    /// Steps that can still be undone, oldest first.
    pub live: Vec<RecordedStep>,
    /// The step a following `ClickRepeat` belongs to.
    pub last_click: Option<u32>,
}

/// A captured image and the part of the desktop it shows.
struct Frame {
    shot: Screenshot,
    covers: Rect,
}

impl Committer {
    pub async fn run(mut self, mut work: UnboundedReceiver<Work>) {
        let mut clock = tokio::time::interval(CLOCK_TICK);
        clock.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut finishing = false;
        loop {
            tokio::select! {
                biased;

                _ = clock.tick(), if !finishing => {
                    if self.check_limits().is_some() {
                        finishing = true;
                        self.state.detach_input(&self.recording_id);
                        let _ = self.control.send(Control::Finish {
                            reason: FinishReason::Interrupted(InterruptReason::LimitReached),
                            ack: None,
                        });
                    }
                }

                next = work.recv() => match next {
                    Some(Work::Commit(intent)) => {
                        if let Err(reason) = self.commit(intent).await {
                            let _ = self.end(FinishReason::Interrupted(reason));
                            return;
                        }
                    }
                    Some(Work::Control(control)) => {
                        if !self.control(control) {
                            return;
                        }
                    }
                    None => return,
                },
            }
        }
    }

    /// False once the recording is over.
    fn control(&mut self, control: Control) -> bool {
        match control {
            Control::Pause { ack } => {
                let at = now_ms();
                let done = self.append(&JournalRecord::Paused { at }).map(|()| {
                    self.state.set_phase(&self.recording_id, Phase::Paused);
                    self.sink.emit(RecordEvent::Paused {
                        recording_id: self.recording_id.clone(),
                        at,
                        step_count: self.step_count.load(Ordering::Relaxed),
                    });
                });
                self.answer(ack, done)
            }
            Control::Resume { ack, .. } => {
                let at = now_ms();
                let done = self.append(&JournalRecord::Resumed { at }).map(|()| {
                    self.state.set_phase(&self.recording_id, Phase::Recording);
                    self.sink.emit(RecordEvent::Resumed {
                        recording_id: self.recording_id.clone(),
                        at,
                    });
                });
                self.answer(ack, done)
            }
            Control::UndoLast { ack } => {
                let done = self.undo_last();
                self.answer(ack, done)
            }
            Control::Finish { reason, ack } => {
                let saved = self.end(reason);
                if let Some(ack) = ack {
                    let _ = ack.send(saved);
                }
                false
            }
        }
    }

    /// A command that could not be written ends the recording, like a step that
    /// could not be.
    fn answer(&mut self, ack: Ack, done: Result<(), InterruptReason>) -> bool {
        let over = done.is_err();
        if let Err(reason) = done {
            let _ = self.end(FinishReason::Interrupted(reason));
        }
        let _ = ack.send(done.map_err(|_| NOT_SAVED.into()));
        !over
    }

    /// Write the terminal record, free the slot and announce the end — unless a
    /// kill switch got there first and already did.
    fn end(&mut self, reason: FinishReason) -> Result<(), String> {
        let at = now_ms();
        let step_count = self.step_count.load(Ordering::Relaxed);
        let record = match reason {
            FinishReason::Stopped => JournalRecord::Stopped { at, step_count },
            FinishReason::Interrupted(reason) => JournalRecord::Interrupted { at, reason },
        };
        let (reason, saved) = match self.append(&record) {
            Ok(()) => (reason, Ok(())),
            Err(failure) => (FinishReason::Interrupted(failure), Err(NOT_SAVED.into())),
        };
        if self.state.retire(&self.recording_id) {
            let recording_id = self.recording_id.clone();
            self.sink.emit(match reason {
                FinishReason::Stopped => RecordEvent::Stopped {
                    recording_id,
                    step_count,
                    ended_at: at,
                    total_bytes: self.limits.bundle_bytes(),
                },
                FinishReason::Interrupted(reason) => RecordEvent::Interrupted {
                    recording_id,
                    reason,
                    step_count,
                    recoverable: true,
                },
            });
        }
        saved
    }

    /// A journal we cannot write to is a recording we cannot honestly claim to
    /// have made, so every failure here ends it.
    fn append(&mut self, record: &JournalRecord) -> Result<(), InterruptReason> {
        self.journal.append(record).map_err(|error| {
            log::error!("skill recorder: {error}");
            InterruptReason::NativeFailure
        })?;
        self.limits.set_journal_bytes(self.journal.byte_len());
        Ok(())
    }

    /// Publish the current usage and any new warnings. `Some` when a budget is
    /// spent.
    fn check_limits(&mut self) -> Option<LimitKind> {
        let now = now_ms();
        let (warnings, breach) = self.limits.check(now);
        *self.usage.lock() = self.limits.snapshot(now);
        for usage in warnings {
            self.sink.emit(RecordEvent::LimitWarning {
                recording_id: self.recording_id.clone(),
                usage,
            });
        }
        breach.map(|usage| usage.kind)
    }

    fn undo_last(&mut self) -> Result<(), InterruptReason> {
        let Some(step) = self.live.last().cloned() else {
            return Ok(());
        };
        // The tombstone first: if it cannot be written the step comes back on
        // replay, and it must come back with its frame.
        self.append(&JournalRecord::Undone {
            seq: step.seq,
            at: now_ms(),
        })?;
        self.live.pop();
        self.last_click = None;
        let freed = match (&step.asset_id, step.asset_meta) {
            (Some(asset), Some(meta)) => {
                match assets::delete_asset(&self.root, &self.recording_id, asset, meta.format) {
                    Ok(()) => meta.byte_len,
                    Err(_) => 0,
                }
            }
            _ => 0,
        };
        self.limits.remove_step(freed);
        *self.usage.lock() = self.limits.snapshot(now_ms());
        let step_count = self.live.len() as u32;
        self.step_count.store(step_count, Ordering::Relaxed);
        self.sink.emit(RecordEvent::Undone {
            recording_id: self.recording_id.clone(),
            seq: step.seq,
            step_count,
        });
        Ok(())
    }

    /// Turn one intent into a journaled step. `Err` is the reason the recording
    /// must end now.
    async fn commit(
        &mut self,
        intent: CommitIntent<JoinHandle<Sample>>,
    ) -> Result<(), InterruptReason> {
        let clicked = self.last_click.take();
        let (mut step, sample) = match intent {
            CommitIntent::ClickRepeat { count } => {
                self.last_click = clicked;
                return self.repeat_click(count);
            }
            CommitIntent::Click {
                point,
                drag_to,
                button,
                modifiers,
                target,
                ts_ms,
            } => (
                RecordedStep {
                    point: Some(point),
                    button: Some(button),
                    drag_to,
                    modifiers: ModifierKey::held(modifiers),
                    ..RecordedStep::new(0, ts_ms, StepKind::Click)
                },
                target,
            ),
            CommitIntent::Keys {
                presses,
                submit,
                target,
                ts_ms,
            } => (
                RecordedStep {
                    text: Some(classify_run(&presses)),
                    submit_key: submit,
                    ..RecordedStep::new(0, ts_ms, StepKind::Type)
                },
                target,
            ),
            CommitIntent::Scroll {
                point,
                dy,
                modifiers,
                target,
                ts_ms,
            } => (
                RecordedStep {
                    point: Some(point),
                    scroll_dy: Some(dy),
                    modifiers: ModifierKey::held(modifiers),
                    ..RecordedStep::new(0, ts_ms, StepKind::Scroll)
                },
                target,
            ),
        };
        let Ok(sample) = sample.await else {
            return Err(InterruptReason::NativeFailure);
        };
        if sample.own {
            return Ok(());
        }
        self.seq += 1;
        step.seq = self.seq;

        let place = sample.place();
        let (window, clip) = match self.scope.decide(&place, &sample.windows) {
            ScopeVerdict::ScopeLost { reason } => {
                self.append(&JournalRecord::ScopeLost {
                    reason: reason.to_string(),
                    at: now_ms(),
                })?;
                return Err(InterruptReason::ScopeLost);
            }
            ScopeVerdict::OutOfScope => {
                let marker = RecordedStep::new(step.seq, step.ts_ms, StepKind::OutOfScope);
                return self.record(marker);
            }
            ScopeVerdict::Capture { window } => (Some(window), Some(window)),
            ScopeVerdict::CaptureDesktop { window } => (window, None),
        };

        let monitors = self.desktop.monitors().await;
        let display = display_at(place.anchor(window), &monitors);
        step.window_id = window.map(|w| w.id);
        step.display_id = display.map(|d| d.id.clone());
        step.element = described(&sample, window);

        // The step is worth keeping without its frame, so what goes wrong with
        // the frame ends the recording only after the step is written.
        let mut fatal = None;
        if let Some(shot) = self.capture(&mut step, clip, display).await {
            if self
                .limits
                .frame_breach(assets::encoded_len(&shot))
                .is_some()
            {
                fatal = Some(InterruptReason::LimitReached);
            } else {
                match assets::write_asset(&self.root, &self.recording_id, &shot) {
                    Ok((id, meta)) => {
                        step.asset_id = Some(id);
                        step.asset_meta = Some(meta);
                    }
                    Err(error) => {
                        log::error!("skill recorder: could not store a frame: {error}");
                        fatal = Some(InterruptReason::NativeFailure);
                    }
                }
            }
        }
        self.record(step)?;
        fatal.map_or(Ok(()), Err)
    }

    fn record(&mut self, step: RecordedStep) -> Result<(), InterruptReason> {
        self.append(&JournalRecord::Step {
            step: Box::new(step.clone()),
        })?;
        if step.kind != StepKind::OutOfScope {
            if step.kind == StepKind::Click && step.drag_to.is_none() {
                self.last_click = Some(step.seq);
            }
            self.limits.add_step(step.byte_len());
            self.live.push(step.clone());
            self.step_count
                .store(self.live.len() as u32, Ordering::Relaxed);
        }
        self.announce(step);
        match self.check_limits() {
            // The clock ends the recording through the front of the queue.
            None | Some(LimitKind::Duration) => Ok(()),
            Some(_) => Err(InterruptReason::LimitReached),
        }
    }

    fn announce(&self, step: RecordedStep) {
        self.sink.emit(RecordEvent::Step {
            recording_id: self.recording_id.clone(),
            step,
        });
    }

    fn repeat_click(&mut self, count: u32) -> Result<(), InterruptReason> {
        // The first click may have been out of scope, or undone since.
        let Some(seq) = self.last_click else {
            return Ok(());
        };
        self.append(&JournalRecord::ClickRepeated { seq, count })?;
        if let Some(step) = self.live.last_mut().filter(|s| s.seq == seq) {
            step.click_count = Some(count);
            let step = step.clone();
            self.announce(step);
        }
        Ok(())
    }

    /// Take the frame that goes with this step, clipped to `clip` when the scope
    /// asks for it, and read the text accessibility could not give.
    async fn capture(
        &self,
        step: &mut RecordedStep,
        clip: Option<&WindowSnapshot>,
        display: Option<&MonitorInfo>,
    ) -> Option<Screenshot> {
        if !self.settings.capture_screenshots {
            return None;
        }
        let frame = self.take_frame(clip, display?).await?;
        if let Some(ocr) = &self.ocr {
            if needs_ocr(step.element.as_ref()) && ocr.available() {
                let near = ocr_region(step.point, step.element.as_ref(), frame.covers)
                    .and_then(|region| cut_region(&frame.shot, frame.covers, region));
                if let Some(near) = near {
                    step.ocr_hint = ocr.extract(near.bytes).await;
                }
            }
        }
        let (width, height) = (self.settings.max_width, self.settings.max_height);
        screenshot::downscale_encoded(frame.shot, width, height).ok()
    }

    async fn take_frame(
        &self,
        clip: Option<&WindowSnapshot>,
        display: &MonitorInfo,
    ) -> Option<Frame> {
        let screen = monitor_rect(display);
        let (shot, covers) = match clip {
            None => (self.desktop.capture_display(&display.id).await?, screen),
            Some(window) => {
                // The action may have moved or closed the window, and its number
                // may already belong to another one.
                let windows = self.desktop.windows().await;
                let now = windows
                    .iter()
                    .find(|w| w.id == window.id && w.pid == window.pid && !w.minimized)?;
                let covers = intersect(now.rect, screen)?;
                (self.desktop.capture_region(covers).await?, covers)
            }
        };
        // Redaction is a second line of defence behind the secure-input
        // classifier: it blacks out the *frame* when a credential prompt is on
        // screen, whether or not the user was typing into it.
        let shot = if self.settings.redact && self.desktop.credential_window_focused().await {
            screenshot::redact_screenshot(shot).ok()?
        } else {
            shot
        };
        Some(Frame { shot, covers })
    }
}

/// The control the action went to, with the names of its window filled in where
/// accessibility left them out.
fn described(sample: &Sample, window: Option<&WindowSnapshot>) -> Option<SafeElement> {
    let mut element = sample
        .element
        .as_ref()
        .map(SafeElement::from_element_info)
        .or_else(|| window.map(|_| SafeElement::default()))?;
    if let Some(window) = window {
        if element.window_title.is_none() && !window.title.is_empty() {
            element.window_title = Some(window.title.clone());
        }
        if element.app_name.is_none() {
            element.app_name = Some(window.app_name.clone());
        }
    }
    Some(element)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::record::journal::BundleOutcome;
    use crate::automation::record::limits::RecordLimits;
    use crate::automation::record::scope::CaptureScope;
    use crate::automation::record::test_rig::{element, monitor, rect, window, Rig};

    #[tokio::test]
    async fn an_action_elsewhere_leaves_a_marker_and_nothing_else() {
        let rig = Rig::with_window_scope();
        rig.click(90, 10);
        rig.click(10, 10);
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.ignored_count, 1);
        assert_eq!(
            bundle.steps[0],
            RecordedStep::new(1, bundle.steps[0].ts_ms, StepKind::OutOfScope)
        );
        assert_eq!(*rig.desktop.captured.lock(), ["0,0 50x50"]);
    }

    #[tokio::test]
    async fn a_marker_is_not_a_step_to_undo() {
        let rig = Rig::with_window_scope();
        rig.click(10, 10);
        rig.click(90, 10);
        let status = rig.state.undo_last().await.expect("undo");
        assert_eq!(status.step_count, 0);
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!((bundle.steps.len(), bundle.ignored_count), (1, 1));
    }

    #[tokio::test]
    async fn typing_is_shown_with_the_window_it_went_into() {
        let mut rig = Rig::idle();
        let mut windows = vec![
            window(1, 10, "A", rect(0, 0, 40, 40)),
            window(2, 10, "B", rect(50, 0, 40, 40)),
        ];
        // A is listed first; B has the keyboard.
        windows[1].focused = true;
        rig.scope = ScopeBinding::bind(
            CaptureScope::Application {
                locator: crate::automation::session::AppLocator::DisplayName {
                    display_name: "App 10".into(),
                },
            },
            None,
            &windows,
        )
        .unwrap();
        rig.desktop.set_windows(windows);
        rig.desktop.serve_captures();
        *rig.desktop.element.lock() = Some(element(10, Some("Name"), None));
        let rig = rig.started();

        rig.type_text("x");
        let bundle = rig.state.stop().await.expect("stop");
        let step = &bundle.steps[0];
        assert_eq!(*rig.desktop.captured.lock(), ["50,0 40x40"]);
        assert_eq!(step.window_id, Some(2));
        let named = step.element.as_ref().unwrap();
        assert_eq!(named.window_title.as_deref(), Some("B"));
        assert_eq!(named.app_name.as_deref(), Some("App 10"));
    }

    #[tokio::test]
    async fn an_action_on_the_second_display_shows_that_display() {
        let rig = Rig::idle();
        *rig.desktop.monitors.lock() = vec![
            monitor("main", rect(0, 0, 100, 60)),
            monitor("left", rect(-80, -10, 80, 40)),
        ];
        rig.desktop.serve_captures();
        let rig = rig.started();
        rig.click(-20, 5);
        rig.click(20, 5);
        // Nobody knows where this went, so there is no picture of it.
        rig.type_text("x");
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(*rig.desktop.captured.lock(), ["left", "main"]);
        let ids: Vec<_> = bundle
            .steps
            .iter()
            .map(|s| s.display_id.as_deref())
            .collect();
        assert_eq!(ids, [Some("left"), Some("main"), None]);
        assert_eq!(bundle.steps[0].asset_meta.unwrap().width, 80);
        assert!(bundle.steps[2].asset_id.is_none());
    }

    #[tokio::test]
    async fn a_click_that_closes_its_window_is_a_step_without_a_picture() {
        let rig = Rig::with_window_scope();
        let gate = rig.desktop.block_captures();
        rig.click(10, 10);
        rig.settle().await;
        rig.click(12, 40);
        rig.settle().await;
        // Another application got the number of the closed window.
        rig.desktop
            .set_windows(vec![window(1, 99, "Bank", rect(0, 0, 50, 50))]);
        gate.open();
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.steps.len(), 2);
        assert_eq!(bundle.steps[1].kind, StepKind::Click);
        assert!(bundle.steps[1].asset_id.is_none());
        assert_eq!(rig.desktop.captured.lock().len(), 1);
    }

    #[tokio::test]
    async fn ocr_reads_the_control_and_nothing_around_it() {
        let rig = Rig::with_window_scope();
        // A Retina display: two pixels to a point.
        *rig.desktop.scale.lock() = 2;
        *rig.desktop.element.lock() = Some(element(10, None, Some(rect(20, 10, 12, 6))));
        rig.click(25, 12);
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.steps[0].ocr_hint.as_deref(), Some("Submit order"));
        let read = rig.ocr.0.lock();
        assert_eq!(read[0].dimensions(), (24, 12));
        assert_eq!(read[0].get_pixel(0, 0).0[..2], [20, 10]);
        assert_eq!(read[0].get_pixel(23, 11).0[..2], [31, 15]);
    }

    #[tokio::test]
    async fn a_frame_that_does_not_fit_ends_the_recording_before_it_is_written() {
        let two = Rig::with_screenshots();
        two.click(10, 1);
        two.click(20, 1);
        let two = two.state.stop().await.expect("stop");
        let frame = two.steps[0].byte_len();

        let mut rig = Rig::idle();
        rig.limits = RecordLimits {
            max_bundle_bytes: two.total_bytes + frame / 2,
            ..RecordLimits::default()
        };
        rig.desktop.serve_captures();
        let rig = rig.started();
        for x in 1..=5 {
            rig.click(x * 10, 1);
        }
        rig.until_ended().await;
        let bundle = rig.bundle();
        assert_eq!(bundle.outcome, BundleOutcome::Interrupted);
        assert_eq!(bundle.interrupt_reason, Some(InterruptReason::LimitReached));
        let framed: Vec<_> = bundle.steps.iter().map(|s| s.asset_id.is_some()).collect();
        assert_eq!(
            framed,
            [true, true, false],
            "the step stays, its frame was never written"
        );
    }

    #[tokio::test]
    async fn usage_is_what_is_on_disk_and_undo_gives_it_back() {
        let rig = Rig::with_screenshots();
        let used = |kind: LimitKind| {
            let status = rig.state.status();
            status.usage.iter().find(|u| u.kind == kind).unwrap().used
        };
        rig.settle().await;
        rig.click(1, 1);
        rig.settle().await;
        assert_eq!(used(LimitKind::Steps), 1);
        assert_eq!(used(LimitKind::BundleBytes), assets::dir_bytes(&rig.dir()));
        rig.state.undo_last().await.expect("undo");
        assert_eq!(used(LimitKind::Steps), 0);
        assert_eq!(used(LimitKind::BundleBytes), assets::dir_bytes(&rig.dir()));
    }
}
