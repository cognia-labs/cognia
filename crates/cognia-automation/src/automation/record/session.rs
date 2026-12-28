//! The live recording session: control plane and the slot it lives in.
//!
//! Three properties this module exists to guarantee:
//!
//! 1. **Pause, undo and stop act on what the user has done, not on what has been
//!    processed.** Pause and stop detach the input subscription synchronously;
//!    all three then travel through [`super::intake`] behind every event that
//!    was delivered before them, and answer only once their effect is on disk.
//! 2. **There is one way out.** Whatever ends a recording — the user, a limit,
//!    scope loss, a failing disk, the kill switch — goes through
//!    [`RecorderState::take`], which frees the slot, stops the idle input monitor
//!    and hides the controller. Whoever took the slot announces the end.
//! 3. **Disk is the source of truth.** There is exactly one code path that
//!    produces a [`RecordingBundle`], a replay of the journal, so a crash and a
//!    clean stop are reconstructed identically.
//!
//! The parking_lot guard is never held across an `.await`: every public method
//! is written as `{ lock; extract; drop }` → `await`. That is this repo's most
//! frequently re-introduced Rust defect.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::assets::{self, RecordingId};
use super::commit::Committer;
use super::desktop::Desktop;
use super::events::{EventSink, RecordEvent};
use super::intake::{Ack, Control, Intake};
use super::journal::{
    self, BundleManifest, BundleOutcome, InterruptReason, JournalError, JournalRecord, JournalSink,
    JournalWriter, RecordingBundle, BUNDLE_SCHEMA_VERSION,
};
use super::limits::{LimitTracker, LimitUsage, RecordLimits};
use super::ocr_fallback::RegionOcr;
use super::scope::{CaptureScope, ScopeBinding};
use super::secure_input::SecureFieldProbe;
use crate::automation::input_monitor::{InputMonitor, SafetyInputSubscription};
use crate::automation::types::{MonitorInfo, Platform};

/// Default capture downscale bounds. Recording always downscales — a bundle of
/// full-resolution Retina frames would hit the 250 MiB cap in under a minute.
pub const DEFAULT_MAX_WIDTH: u32 = 1280;
pub const DEFAULT_MAX_HEIGHT: u32 = 800;

/// How long a caller waits for a control command. The command itself is not
/// abandoned: the session finishes it and says so through its event.
const CONTROL_TIMEOUT_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Recording,
    Paused,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordStatus {
    pub recording: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording_id: Option<RecordingId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<Phase>,
    pub step_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<CaptureScope>,
    #[serde(default)]
    pub usage: Vec<LimitUsage>,
    /// The clamped limits this session runs under. `record_start` returns this
    /// status, so carrying the limits here is what lets the renderer rebuild a
    /// "started" snapshot even if the `started` event never reached it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<RecordLimits>,
}

impl RecordStatus {
    pub fn idle() -> Self {
        Self {
            recording: false,
            recording_id: None,
            phase: None,
            step_count: 0,
            started_at: None,
            scope: None,
            usage: Vec::new(),
            limits: None,
        }
    }
}

/// Capture knobs, snapshotted at session start so a mid-session settings change
/// cannot half-apply.
#[derive(Debug, Clone, Copy)]
pub struct CaptureSettings {
    pub redact: bool,
    pub max_width: u32,
    pub max_height: u32,
    pub capture_screenshots: bool,
}

impl Default for CaptureSettings {
    fn default() -> Self {
        Self {
            redact: true,
            max_width: DEFAULT_MAX_WIDTH,
            max_height: DEFAULT_MAX_HEIGHT,
            capture_screenshots: true,
        }
    }
}

/// The controller strip's lifecycle, as seen from the session.
///
/// A trait rather than a direct call because the window lives in `src-tauri`
/// (it needs the concrete `AppHandle` and the AppKit panel machinery), while the
/// session that owns its lifetime lives here. The implementation captures the
/// handle; this side only knows "show it" and "take it away".
///
/// Driving it from the session rather than from the renderer is deliberate: the
/// strip must appear the moment capture is armed and vanish the moment it stops,
/// including on the paths the renderer never sees — a limit breach, scope loss,
/// the kill switch, app shutdown.
pub trait RecorderSurface: Send + Sync {
    fn show(&self);
    fn hide(&self);
}

/// The default before `src-tauri` registers the real one, and the implementation
/// used off-desktop.
pub struct NoRecorderSurface;

impl RecorderSurface for NoRecorderSurface {
    fn show(&self) {}
    fn hide(&self) {}
}

pub struct StartConfig {
    pub recording_id: RecordingId,
    pub root: PathBuf,
    pub desktop: Arc<dyn Desktop>,
    /// The displays at the start, for the manifest.
    pub monitors: Vec<MonitorInfo>,
    /// Bytes every other bundle occupies.
    pub other_bundle_bytes: u64,
    pub input_monitor: InputMonitor,
    pub sink: EventSink,
    pub scope: ScopeBinding,
    pub limits: RecordLimits,
    pub settings: CaptureSettings,
    pub secure_probe: Arc<dyn SecureFieldProbe>,
    pub ocr: Option<Arc<dyn RegionOcr>>,
    pub app_version: String,
}

// ─────────────────────────────────────────────────────────────────────────────
// Control plane
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinishReason {
    Stopped,
    Interrupted(InterruptReason),
}

struct ActiveSession {
    recording_id: RecordingId,
    root: PathBuf,
    started_at: i64,
    phase: Phase,
    scope: CaptureScope,
    step_count: Arc<AtomicU32>,
    usage: Arc<Mutex<Vec<LimitUsage>>>,
    /// The clamped limits, kept for `status()` — the committer owns the tracker,
    /// but a status answer must be able to report them too.
    limits: RecordLimits,
    /// `None` while paused — dropping the subscription is what synchronously
    /// stops the shared hub from queueing any further event for this recorder.
    /// The lossless kind: a bounded one drops input while a capture is slow.
    subscription: Option<SafetyInputSubscription>,
    input_monitor: InputMonitor,
    control: UnboundedSender<Control>,
    intake: JoinHandle<()>,
    committer: JoinHandle<()>,
    sink: EventSink,
}

impl ActiveSession {
    fn status(&self) -> RecordStatus {
        RecordStatus {
            recording: true,
            recording_id: Some(self.recording_id.clone()),
            phase: Some(self.phase),
            step_count: self.step_count.load(Ordering::Relaxed),
            started_at: Some(self.started_at),
            scope: Some(self.scope.clone()),
            usage: self.usage.lock().clone(),
            limits: Some(self.limits),
        }
    }

    fn request(&self, control: impl FnOnce(Ack) -> Control) -> Answer {
        let (ack, answer) = oneshot::channel();
        // A closed channel drops the ack, which reads as "already ended".
        let _ = self.control.send(control(ack));
        Answer(answer)
    }
}

/// The pending answer to a control command.
struct Answer(oneshot::Receiver<Result<(), String>>);

enum NoAnswer {
    /// The recording ended before the command was reached.
    Ended,
    Failed(String),
}

impl From<NoAnswer> for String {
    fn from(reason: NoAnswer) -> Self {
        match reason {
            NoAnswer::Ended => SESSION_ENDED.into(),
            NoAnswer::Failed(message) => message,
        }
    }
}

impl Answer {
    async fn wait(self) -> Result<(), NoAnswer> {
        let limit = std::time::Duration::from_millis(CONTROL_TIMEOUT_MS);
        match tokio::time::timeout(limit, self.0).await {
            Ok(Ok(result)) => result.map_err(NoAnswer::Failed),
            Ok(Err(_)) => Err(NoAnswer::Ended),
            Err(_) => Err(NoAnswer::Failed(STILL_WORKING.into())),
        }
    }
}

/// Shared recorder state, held in `AutomationState`. Cheap to clone.
///
/// The two seams are registered at boot from `src-tauri`, which is where the
/// platform probe and the OCR registry live. Keeping them here rather than on
/// `AutomationState` means `cognia-automation` never has to depend on
/// `cognia-ocr` or `cognia-plugin-runtime` — an edge that would invert the
/// layering.
#[derive(Clone)]
pub struct RecorderState {
    inner: Arc<Mutex<Option<ActiveSession>>>,
    secure_probe: Arc<Mutex<Arc<dyn SecureFieldProbe>>>,
    ocr: Arc<Mutex<Option<Arc<dyn RegionOcr>>>>,
    surface: Arc<Mutex<Arc<dyn RecorderSurface>>>,
}

impl Default for RecorderState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(None)),
            // The real platform probe is the default rather than an opt-in: a
            // recorder that forgot to register one must still fail closed.
            secure_probe: Arc::new(Mutex::new(Arc::new(
                super::secure_input::PlatformSecureProbe,
            ))),
            ocr: Arc::new(Mutex::new(None)),
            surface: Arc::new(Mutex::new(Arc::new(NoRecorderSurface))),
        }
    }
}

impl RecorderState {
    pub fn set_secure_probe(&self, probe: Arc<dyn SecureFieldProbe>) {
        *self.secure_probe.lock() = probe;
    }

    pub fn secure_probe(&self) -> Arc<dyn SecureFieldProbe> {
        self.secure_probe.lock().clone()
    }

    pub fn set_region_ocr(&self, ocr: Arc<dyn RegionOcr>) {
        *self.ocr.lock() = Some(ocr);
    }

    pub fn region_ocr(&self) -> Option<Arc<dyn RegionOcr>> {
        self.ocr.lock().clone()
    }

    pub fn set_surface(&self, surface: Arc<dyn RecorderSurface>) {
        *self.surface.lock() = surface;
    }

    fn surface(&self) -> Arc<dyn RecorderSurface> {
        self.surface.lock().clone()
    }

    pub fn is_recording(&self) -> bool {
        self.inner.lock().is_some()
    }

    pub fn status(&self) -> RecordStatus {
        match self.inner.lock().as_ref() {
            Some(s) => s.status(),
            None => RecordStatus::idle(),
        }
    }

    pub fn active_recording_id(&self) -> Option<RecordingId> {
        self.inner.lock().as_ref().map(|s| s.recording_id.clone())
    }

    /// Create the bundle, install the input hook and spawn the session's tasks.
    ///
    /// Synchronous on purpose: the caller is inside the automation gate's
    /// `do_call`, which audits a one-shot "armed a recording" action. Everything
    /// here is milliseconds of setup; the session that outlives it is not what
    /// the gate is authorizing.
    pub fn start(&self, cfg: StartConfig) -> Result<RecordStatus, String> {
        self.start_with(cfg, |dir, manifest| {
            Ok(Box::new(JournalWriter::create(dir, manifest)?))
        })
    }

    fn start_with(
        &self,
        cfg: StartConfig,
        open_journal: impl FnOnce(&Path, &BundleManifest) -> Result<Box<dyn JournalSink>, JournalError>,
    ) -> Result<RecordStatus, String> {
        // Held for the whole setup, so a second start cannot slip in between the
        // check and the installation.
        let mut slot = self.inner.lock();
        if slot.is_some() {
            return Err("a recording is already in progress".into());
        }
        let started_at = now_ms();
        let recording_id = cfg.recording_id;
        let limits = cfg.limits.clamped();
        let manifest = BundleManifest {
            schema_version: BUNDLE_SCHEMA_VERSION,
            recording_id: recording_id.clone(),
            started_at,
            scope: cfg.scope.scope.clone(),
            capture_screenshots: cfg.settings.capture_screenshots,
            limits,
            monitors: cfg.monitors,
            app_version: cfg.app_version,
            platform: current_platform(),
        };
        // The hook before the bundle: without permission there is no hook, and a
        // refused recording must not leave an empty one behind.
        let mut subscription = cfg.input_monitor.subscribe_safety()?;
        let input = subscription.take_receiver();
        let dir = assets::bundle_dir(&cfg.root, &recording_id);
        let journal = match open_journal(&dir, &manifest) {
            Ok(journal) => journal,
            Err(e) => {
                drop(subscription);
                cfg.input_monitor.stop_if_idle();
                return Err(format!("could not create the recording bundle: {e}"));
            }
        };

        let step_count = Arc::new(AtomicU32::new(0));
        let usage = Arc::new(Mutex::new(Vec::new()));
        let (control, control_rx) = mpsc::unbounded_channel();
        let (work, work_rx) = mpsc::unbounded_channel();

        // Before the tasks exist, so no step can be announced ahead of it.
        cfg.sink.emit(RecordEvent::Started {
            recording_id: recording_id.clone(),
            started_at,
            scope: manifest.scope.clone(),
            limits,
        });
        let intake = Intake::new(cfg.desktop.clone(), cfg.secure_probe, work);
        let committer = Committer {
            state: self.clone(),
            recording_id: recording_id.clone(),
            root: cfg.root.clone(),
            desktop: cfg.desktop,
            sink: cfg.sink.clone(),
            scope: cfg.scope,
            settings: cfg.settings,
            ocr: cfg.ocr,
            step_count: step_count.clone(),
            usage: usage.clone(),
            limits: LimitTracker::new(limits, started_at, cfg.other_bundle_bytes),
            journal,
            control: control.clone(),
            seq: 0,
            live: Vec::new(),
            last_click: None,
        };
        let session = ActiveSession {
            recording_id,
            root: cfg.root,
            started_at,
            phase: Phase::Recording,
            scope: manifest.scope,
            step_count,
            usage,
            limits,
            subscription: Some(subscription),
            input_monitor: cfg.input_monitor,
            control,
            intake: tokio::spawn(intake.run(input, control_rx)),
            committer: tokio::spawn(committer.run(work_rx)),
            sink: cfg.sink,
        };
        let status = session.status();
        *slot = Some(session);
        drop(slot);

        // Only after the session is installed, so a failure above never leaves
        // a controller on screen with nothing behind it.
        self.surface().show();
        Ok(status)
    }

    /// Free the slot and everything that hangs on it. `only` restricts it to one
    /// recording; `None` back means someone else ended it first and has already
    /// announced it.
    fn take(&self, only: Option<&RecordingId>) -> Option<ActiveSession> {
        let mut session = {
            let mut slot = self.inner.lock();
            if only.is_some_and(|id| slot.as_ref().is_some_and(|s| s.recording_id != *id)) {
                return None;
            }
            slot.take()?
        };
        session.subscription = None;
        session.intake.abort();
        session.input_monitor.stop_if_idle();
        self.surface().hide();
        Some(session)
    }

    /// The committer is done with this recording. False when a kill switch or a
    /// shutdown was faster.
    pub(super) fn retire(&self, id: &RecordingId) -> bool {
        self.take(Some(id)).is_some()
    }

    pub(super) fn set_phase(&self, id: &RecordingId, phase: Phase) {
        if let Some(session) = self.inner.lock().as_mut() {
            if session.recording_id == *id {
                session.phase = phase;
            }
        }
    }

    /// Stop input without ending the session. The cutoff for what is still
    /// recorded: nothing published after this returns can reach the recorder.
    pub(super) fn detach_input(&self, id: &RecordingId) {
        if let Some(session) = self.inner.lock().as_mut() {
            if session.recording_id == *id {
                session.subscription = None;
            }
        }
    }

    /// Detach input, then commit what was done before. Returns only once that is
    /// on disk.
    pub async fn pause(&self) -> Result<RecordStatus, String> {
        let answer = {
            let mut slot = self.inner.lock();
            let session = slot.as_mut().ok_or(NO_RECORDING)?;
            if session.phase == Phase::Paused {
                return Ok(session.status());
            }
            session.subscription = None;
            session.request(|ack| Control::Pause { ack })
        };
        answer.wait().await?;
        Ok(self.status())
    }

    pub async fn resume(&self) -> Result<RecordStatus, String> {
        let answer = {
            let mut slot = self.inner.lock();
            let session = slot.as_mut().ok_or(NO_RECORDING)?;
            if session.phase == Phase::Recording {
                return Ok(session.status());
            }
            let mut subscription = session.input_monitor.subscribe_safety()?;
            let input = Some(subscription.take_receiver());
            session.subscription = Some(subscription);
            session.request(|ack| Control::Resume { input, ack })
        };
        answer.wait().await?;
        Ok(self.status())
    }

    /// Drop the most recent step. The journal gets a tombstone, never a
    /// truncation; only the step's frame is deleted from disk.
    pub async fn undo_last(&self) -> Result<RecordStatus, String> {
        let answer = {
            let slot = self.inner.lock();
            let session = slot.as_ref().ok_or(NO_RECORDING)?;
            session.request(|ack| Control::UndoLast { ack })
        };
        answer.wait().await?;
        Ok(self.status())
    }

    /// End the recording and return the bundle, replayed from disk. An error
    /// means it did not end the way the user asked: a limit or a failing disk
    /// was faster, or it is still being written.
    pub async fn stop(&self) -> Result<RecordingBundle, String> {
        let bundle = self.finish(FinishReason::Stopped).await?;
        match bundle.outcome {
            BundleOutcome::Completed => Ok(bundle),
            BundleOutcome::Interrupted | BundleOutcome::Open => Err(SESSION_ENDED.into()),
        }
    }

    /// End the recording, if there is one, without completing it. The journal is
    /// preserved and the bundle stays recoverable.
    pub async fn interrupt(&self, reason: InterruptReason) -> Result<(), String> {
        if !self.is_recording() {
            return Ok(());
        }
        self.finish(FinishReason::Interrupted(reason)).await?;
        Ok(())
    }

    async fn finish(&self, reason: FinishReason) -> Result<RecordingBundle, String> {
        let (answer, root, id) = {
            let mut slot = self.inner.lock();
            let session = slot.as_mut().ok_or(NO_RECORDING)?;
            session.subscription = None;
            (
                session.request(|ack| Control::Finish {
                    reason,
                    ack: Some(ack),
                }),
                session.root.clone(),
                session.recording_id.clone(),
            )
        };
        match answer.wait().await {
            // Something else ended it first. The journal says what.
            Ok(()) | Err(NoAnswer::Ended) => {}
            Err(NoAnswer::Failed(message)) => return Err(message),
        }
        journal::load_bundle(&root, &id)
            .map_err(|e| format!("could not read the recording bundle: {e}"))
    }

    /// Synchronous last-resort teardown for paths that cannot await — app
    /// shutdown, and the kill switch, which is invoked from tray and
    /// global-shortcut handlers.
    ///
    /// Input is detached and the journal is stamped `Interrupted` directly from
    /// the calling thread, so the bundle stays recoverable. Anything still
    /// buffered in the coalescer is dropped rather than committed — for a kill
    /// switch that is the correct reading of "stop capturing, now".
    pub fn interrupt_blocking(&self, reason: InterruptReason) -> Option<RecordingId> {
        let session = self.take(None)?;
        session.committer.abort();

        let dir = assets::bundle_dir(&session.root, &session.recording_id);
        if let Ok(mut writer) = JournalWriter::open_append(&dir) {
            let _ = writer.append(&JournalRecord::Interrupted {
                at: now_ms(),
                reason,
            });
        }
        session.sink.emit(RecordEvent::Interrupted {
            recording_id: session.recording_id.clone(),
            reason,
            step_count: session.step_count.load(Ordering::Relaxed),
            recoverable: true,
        });
        Some(session.recording_id)
    }
}

const NO_RECORDING: &str = "no recording in progress";
const SESSION_ENDED: &str = "the recording already ended";
const STILL_WORKING: &str = "the recorder is still saving the last actions";

fn current_platform() -> Platform {
    #[cfg(target_os = "windows")]
    {
        Platform::Windows
    }
    #[cfg(target_os = "macos")]
    {
        Platform::Macos
    }
    #[cfg(target_os = "linux")]
    {
        Platform::Linux
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Platform::Unsupported
    }
}

/// Emit a `record:event` error to the renderer (used when `record_start` cannot
/// install the hook, e.g. on an unsupported platform or without permission).
pub fn emit_record_error(sink: &EventSink, recording_id: RecordingId, message: String) {
    sink.emit(RecordEvent::Error {
        recording_id,
        message,
    });
}

pub(super) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::input_monitor::{InputButton, InputModifiers};
    use crate::automation::record::coalesce::KEY_IDLE_MS;
    use crate::automation::record::journal::{StepKind, SubmitKey, TextCapture};
    use crate::automation::record::secure_input::SecureState;
    use crate::automation::record::test_rig::{text, FailingJournal, Rig};

    #[test]
    fn recorder_state_defaults_to_idle() {
        let s = RecorderState::default();
        assert!(!s.is_recording());
        let st = s.status();
        assert!(!st.recording);
        assert_eq!(st.step_count, 0);
        assert!(st.recording_id.is_none());
        assert!(st.phase.is_none());
    }

    #[test]
    fn idle_status_serializes_without_optional_fields() {
        let json = serde_json::to_string(&RecordStatus::idle()).unwrap();
        assert!(json.contains("\"recording\":false"));
        assert!(json.contains("\"stepCount\":0"));
        assert!(!json.contains("recordingId"));
        assert!(!json.contains("phase"));
    }

    #[test]
    fn record_status_round_trips_camel_case() {
        let st = RecordStatus {
            recording: true,
            recording_id: Some(RecordingId::new()),
            phase: Some(Phase::Paused),
            step_count: 2,
            started_at: Some(99),
            scope: Some(CaptureScope::Desktop),
            usage: vec![],
            limits: Some(RecordLimits::default()),
        };
        let json = serde_json::to_string(&st).unwrap();
        assert!(json.contains("\"stepCount\":2"));
        assert!(json.contains("\"phase\":\"paused\""));
        assert!(json.contains("\"startedAt\":99"));
        let back: RecordStatus = serde_json::from_str(&json).unwrap();
        assert_eq!(back, st);
    }

    #[tokio::test]
    async fn start_creates_a_bundle_and_announces_itself() {
        let rig = Rig::start();
        assert!(rig.state.is_recording());
        assert_eq!(rig.state.status().phase, Some(Phase::Recording));
        // `record_start`'s return must carry the effective limits — the
        // renderer rebuilds its "started" snapshot from this status if the
        // event was dropped on the way.
        assert_eq!(rig.state.status().limits, Some(RecordLimits::default()));
        assert!(journal::read_manifest(&rig.dir()).is_ok());
        assert_eq!(rig.kinds(), vec!["started"]);
        assert!(rig.surface.visible());
    }

    #[tokio::test]
    async fn second_start_while_recording_errors() {
        let rig = Rig::start();
        let err = rig.state.start(rig.config()).unwrap_err();
        assert!(err.contains("already in progress"));
    }

    #[tokio::test]
    async fn a_bundle_that_cannot_be_created_leaves_nothing_running() {
        let rig = Rig::idle();
        let err = rig
            .state
            .start_with(rig.config(), |_, _| Err(JournalError::NoManifest))
            .unwrap_err();
        assert!(err.contains("could not create"));
        assert!(!rig.state.is_recording());
        assert!(!rig.surface.visible());
        assert!(rig.kinds().is_empty());
    }

    // ── Commands come after the input before them ────────────────────────────
    //
    // None of these lets the session run between the input and the command: the
    // events are still queued when the command arrives.

    #[tokio::test]
    async fn stop_keeps_input_that_was_still_queued() {
        let rig = Rig::start();
        rig.click(10, 10);
        rig.type_text("bye");
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.outcome, BundleOutcome::Completed);
        assert_eq!(bundle.steps.len(), 2);
        assert_eq!(bundle.steps[1].text, Some(text("bye")));
        assert!(!rig.state.is_recording());
        assert_eq!(rig.kinds().last(), Some(&"stopped"));
    }

    #[tokio::test]
    async fn pause_returns_with_the_queued_input_on_disk_and_takes_no_more() {
        let rig = Rig::start();
        rig.type_text("hi");
        let status = rig.state.pause().await.expect("pause");
        assert_eq!(status.step_count, 1);
        assert_eq!(status.phase, Some(Phase::Paused));

        rig.type_text("ignored");
        rig.state.resume().await.expect("resume");
        rig.type_text("ok");
        let bundle = rig.state.stop().await.expect("stop");
        let texts: Vec<_> = bundle.steps.iter().filter_map(|s| s.text.clone()).collect();
        assert_eq!(texts, vec![text("hi"), text("ok")]);
        assert_eq!(
            rig.kinds(),
            ["started", "step", "paused", "resumed", "step", "stopped"]
        );
    }

    #[tokio::test]
    async fn undo_removes_the_last_thing_the_user_did() {
        let rig = Rig::start();
        rig.click(10, 10);
        rig.type_text("oops");
        let status = rig.state.undo_last().await.expect("undo");
        assert_eq!(status.step_count, 1);
        assert_eq!(rig.kinds().last(), Some(&"undone"));

        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.steps.len(), 1);
        assert_eq!(bundle.steps[0].kind, StepKind::Click);
    }

    #[tokio::test]
    async fn the_click_on_our_own_undo_button_is_not_what_gets_undone() {
        let rig = Rig::start();
        rig.click(10, 10);
        rig.type_text("oops");
        rig.settle().await;
        rig.desktop.own_window_in_front(true);
        rig.click(500, 5);
        let status = rig.state.undo_last().await.expect("undo");
        assert_eq!(status.step_count, 1);
        rig.click(520, 5);
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.steps.len(), 1, "neither click on us was recorded");
        assert_eq!(bundle.steps[0].kind, StepKind::Click);
    }

    #[tokio::test]
    async fn undo_with_nothing_to_undo_is_harmless() {
        let rig = Rig::start();
        let status = rig.state.undo_last().await.expect("undo");
        assert_eq!(status.step_count, 0);
        assert!(!rig.kinds().contains(&"undone"));
    }

    #[tokio::test]
    async fn pause_is_idempotent() {
        let rig = Rig::start();
        rig.state.pause().await.expect("first pause");
        let second = rig.state.pause().await.expect("second pause");
        assert_eq!(second.phase, Some(Phase::Paused));
        assert_eq!(rig.kinds().iter().filter(|k| **k == "paused").count(), 1);
    }

    #[tokio::test]
    async fn resume_while_recording_is_a_noop() {
        let rig = Rig::start();
        let status = rig.state.resume().await.expect("resume");
        assert_eq!(status.phase, Some(Phase::Recording));
        assert!(!rig.kinds().contains(&"resumed"));
    }

    #[tokio::test]
    async fn control_commands_after_the_session_ends_report_it() {
        let rig = Rig::start();
        rig.state.stop().await.expect("stop");
        assert_eq!(rig.state.stop().await.unwrap_err(), NO_RECORDING);
        assert_eq!(rig.state.pause().await.unwrap_err(), NO_RECORDING);
        assert_eq!(rig.state.resume().await.unwrap_err(), NO_RECORDING);
        assert_eq!(rig.state.undo_last().await.unwrap_err(), NO_RECORDING);
        assert_eq!(
            rig.state.interrupt(InterruptReason::UserInterrupt).await,
            Ok(())
        );
    }

    // ── A slow capture ───────────────────────────────────────────────────────

    #[tokio::test]
    async fn input_during_a_slow_capture_is_all_kept_and_in_order() {
        let rig = Rig::with_screenshots();
        let gate = rig.desktop.block_captures();
        for i in 0..40 {
            rig.click(i * 20, 10);
            rig.mouse_moves(30);
        }
        let stop = tokio::spawn({
            let state = rig.state.clone();
            async move { state.stop().await }
        });
        rig.settle().await;
        assert!(rig.state.is_recording(), "stop waits for the last frame");
        gate.open();
        let bundle = stop.await.unwrap().expect("stop");
        let xs: Vec<i32> = bundle.steps.iter().map(|s| s.point.unwrap().x).collect();
        assert_eq!(xs, (0..40).map(|i| i * 20).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn the_focus_is_judged_while_the_key_is_pressed_not_after_a_capture() {
        let rig = Rig::with_screenshots();
        let gate = rig.desktop.block_captures();
        rig.click(10, 10);
        rig.settle().await;
        rig.probe.set(SecureState::Secure);
        rig.type_text("hunter2");
        rig.settle().await;
        // The user has left the password field before the click's frame is done.
        rig.probe.set(SecureState::Plain);
        gate.open();
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.steps[1].text, Some(TextCapture::Sensitive));
        assert!(!rig.journal_text().contains("hunter2"));
    }

    #[tokio::test]
    async fn a_moving_mouse_does_not_hold_back_the_end_of_typing() {
        let rig = Rig::start();
        rig.type_text("hello");
        for _ in 0..(KEY_IDLE_MS / 100 + 3) {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            rig.mouse_moves(1);
        }
        rig.settle().await;
        assert_eq!(rig.state.status().step_count, 1);
    }

    #[tokio::test]
    async fn the_duration_limit_ends_a_recording_nothing_happens_in() {
        let rig = Rig::with_limits(RecordLimits {
            max_duration_ms: 1,
            ..RecordLimits::default()
        });
        rig.type_text("last words");
        rig.until_ended().await;
        let bundle = rig.bundle();
        assert_eq!(bundle.interrupt_reason, Some(InterruptReason::LimitReached));
        assert_eq!(bundle.steps.len(), 1, "what was typed is kept");
    }

    // ── One way out ──────────────────────────────────────────────────────────

    #[tokio::test]
    async fn a_recording_that_ends_by_itself_leaves_nothing_behind() {
        let rig = Rig::with_limits(RecordLimits {
            max_steps: 1,
            ..RecordLimits::default()
        });
        rig.click(1, 1);
        rig.until_ended().await;

        let bundle = rig.bundle();
        assert_eq!(bundle.outcome, BundleOutcome::Interrupted);
        assert_eq!(bundle.interrupt_reason, Some(InterruptReason::LimitReached));
        assert_eq!(bundle.steps.len(), 1);
        assert_eq!(rig.kinds().last(), Some(&"interrupted"));

        assert_eq!(rig.state.status(), RecordStatus::idle());
        assert!(!rig.surface.visible(), "the controller strip is gone");
        let next = StartConfig {
            recording_id: RecordingId::new(),
            ..rig.config()
        };
        rig.state.start(next).expect("a new recording can start");
    }

    #[tokio::test]
    async fn a_target_that_closed_ends_the_recording() {
        let rig = Rig::with_window_scope();
        rig.desktop.set_windows(Vec::new());
        rig.click(10, 10);
        rig.until_ended().await;
        assert_eq!(
            rig.bundle().interrupt_reason,
            Some(InterruptReason::ScopeLost)
        );
        assert!(!rig.state.is_recording());
    }

    #[tokio::test]
    async fn stop_after_the_recording_ended_itself_is_not_a_success() {
        let rig = Rig::with_limits(RecordLimits {
            max_steps: 1,
            ..RecordLimits::default()
        });
        rig.click(1, 1);
        // Asked for before the limit was reached, reached before it was asked.
        assert_eq!(rig.state.stop().await.unwrap_err(), SESSION_ENDED);
        assert!(!rig.kinds().contains(&"stopped"));
        assert_eq!(rig.kinds().last(), Some(&"interrupted"));
    }

    #[tokio::test]
    async fn interrupt_preserves_the_journal() {
        let rig = Rig::start();
        rig.type_text("x");
        rig.state
            .interrupt(InterruptReason::UserInterrupt)
            .await
            .expect("interrupt");
        let bundle = rig.bundle();
        assert_eq!(bundle.outcome, BundleOutcome::Interrupted);
        assert_eq!(
            bundle.interrupt_reason,
            Some(InterruptReason::UserInterrupt)
        );
        assert_eq!(bundle.steps.len(), 1, "captured work is not discarded");
        assert_eq!(rig.kinds().last(), Some(&"interrupted"));
    }

    #[tokio::test]
    async fn interrupt_blocking_stamps_the_journal_without_awaiting() {
        let rig = Rig::start();
        let id = rig
            .state
            .interrupt_blocking(InterruptReason::AppShutdown)
            .expect("interrupt");
        assert_eq!(id, rig.id);
        assert!(!rig.state.is_recording());
        assert!(!rig.surface.visible());
        assert_eq!(
            rig.bundle().interrupt_reason,
            Some(InterruptReason::AppShutdown)
        );
        assert_eq!(rig.kinds().last(), Some(&"interrupted"));
    }

    #[tokio::test]
    async fn a_kill_switch_during_a_slow_stop_is_announced_once() {
        let rig = Rig::with_screenshots();
        let gate = rig.desktop.block_captures();
        rig.click(10, 10);
        let stop = tokio::spawn({
            let state = rig.state.clone();
            async move { state.stop().await }
        });
        rig.settle().await;
        rig.state.interrupt_blocking(InterruptReason::KillSwitch);
        gate.open();
        assert!(stop.await.unwrap().is_err());
        let ends = rig
            .kinds()
            .into_iter()
            .filter(|k| matches!(*k, "stopped" | "interrupted"))
            .count();
        assert_eq!(ends, 1);
        assert_eq!(
            rig.bundle().interrupt_reason,
            Some(InterruptReason::KillSwitch)
        );
    }

    #[tokio::test]
    async fn interrupt_blocking_on_idle_is_none() {
        let state = RecorderState::default();
        assert!(state
            .interrupt_blocking(InterruptReason::AppShutdown)
            .is_none());
    }

    // ── A disk that fails ────────────────────────────────────────────────────

    /// A recording whose journal fails from the `nth` record on.
    fn failing_from(nth: usize) -> Rig {
        let rig = Rig::idle();
        rig.state
            .start_with(rig.config(), |dir, manifest| {
                Ok(Box::new(FailingJournal::create(dir, manifest, nth)?))
            })
            .expect("start");
        rig
    }

    async fn assert_ended_by_the_disk(rig: &Rig) {
        rig.until_ended().await;
        let events = rig.events.lock();
        assert!(matches!(
            events.last(),
            Some(RecordEvent::Interrupted {
                reason: InterruptReason::NativeFailure,
                ..
            })
        ));
        assert!(!events
            .iter()
            .any(|e| matches!(e, RecordEvent::Stopped { .. })));
    }

    #[tokio::test]
    async fn stop_reports_a_last_step_that_was_not_saved() {
        let rig = failing_from(1);
        rig.type_text("lost");
        assert!(rig.state.stop().await.is_err());
        assert_ended_by_the_disk(&rig).await;
    }

    #[tokio::test]
    async fn stop_reports_an_end_that_was_not_saved() {
        let rig = failing_from(2);
        rig.type_text("kept");
        assert!(rig.state.stop().await.is_err());
        assert_ended_by_the_disk(&rig).await;
        assert_eq!(rig.bundle().steps.len(), 1, "and it can be recovered");
    }

    #[tokio::test]
    async fn pause_that_was_not_saved_ends_the_recording() {
        let rig = failing_from(1);
        assert!(rig.state.pause().await.is_err());
        assert_ended_by_the_disk(&rig).await;
        assert!(!rig.kinds().contains(&"paused"));
    }

    #[tokio::test]
    async fn an_undo_that_was_not_saved_keeps_the_step_and_its_frame() {
        let rig = failing_from(2);
        rig.desktop.serve_captures();
        rig.click(10, 10);
        assert!(rig.state.undo_last().await.is_err());
        assert_ended_by_the_disk(&rig).await;
        assert!(!rig.kinds().contains(&"undone"));

        let bundle = rig.bundle();
        let step = &bundle.steps[0];
        let (asset, meta) = (step.asset_id.as_ref().unwrap(), step.asset_meta.unwrap());
        assets::read_asset(rig.root.path(), &rig.id, asset, meta)
            .expect("the step comes back with its picture");
    }

    // ── What a step says ─────────────────────────────────────────────────────

    #[tokio::test]
    async fn a_step_keeps_how_it_was_done() {
        let rig = Rig::start();
        let ctrl = InputModifiers {
            ctrl: true,
            ..InputModifiers::default()
        };
        rig.pointer(InputButton::Right, (10, 10), (10, 10));
        rig.settle().await;
        rig.desktop.hold(ctrl);
        rig.pointer(InputButton::Left, (200, 10), (200, 10));
        rig.settle().await;
        rig.desktop.hold(InputModifiers::default());
        rig.pointer(InputButton::Left, (300, 10), (400, 90));
        rig.double_click(600, 10);
        rig.type_text("42");
        rig.key(0x09, None, InputModifiers::default());

        let bundle = rig.state.stop().await.expect("stop");
        let shapes: Vec<_> = bundle
            .steps
            .iter()
            .map(|s| {
                let v = serde_json::to_value(s).unwrap();
                serde_json::json!([
                    v["button"],
                    v["modifiers"],
                    v["dragTo"],
                    v["clickCount"],
                    v["submitKey"]
                ])
            })
            .collect();
        assert_eq!(
            shapes,
            vec![
                serde_json::json!(["right", null, null, null, null]),
                serde_json::json!(["left", ["ctrl"], null, null, null]),
                serde_json::json!(["left", null, {"x": 400, "y": 90}, null, null]),
                serde_json::json!(["left", null, null, 2, null]),
                serde_json::json!([null, null, null, null, "tab"]),
            ]
        );
        assert_eq!(bundle.steps[4].text, Some(text("42")));
        assert_eq!(bundle.steps[4].submit_key, Some(SubmitKey::Tab));

        // The renderer saw the double click as a correction of the same step.
        let seqs: Vec<u32> = rig
            .events
            .lock()
            .iter()
            .filter_map(|e| match e {
                RecordEvent::Step { step, .. } => Some(step.seq),
                _ => None,
            })
            .collect();
        assert_eq!(seqs, vec![1, 2, 3, 4, 4, 5]);
    }

    #[tokio::test]
    async fn secure_focus_marks_the_run_sensitive_end_to_end() {
        let rig = Rig::start();
        rig.probe.set(SecureState::Secure);
        rig.type_text("hunter2");
        let bundle = rig.state.stop().await.expect("stop");
        assert_eq!(bundle.steps[0].text, Some(TextCapture::Sensitive));
        assert!(!rig.journal_text().contains("hunter2"));
    }

    #[test]
    fn current_platform_matches_the_build_target() {
        let p = current_platform();
        #[cfg(target_os = "macos")]
        assert_eq!(p, Platform::Macos);
        #[cfg(target_os = "windows")]
        assert_eq!(p, Platform::Windows);
        #[cfg(target_os = "linux")]
        assert_eq!(p, Platform::Linux);
        #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
        assert_eq!(p, Platform::Unsupported);
    }

    #[test]
    fn emit_record_error_reaches_the_sink() {
        let (sink, log) = EventSink::collecting();
        let id = RecordingId::new();
        emit_record_error(&sink, id.clone(), "no permission".into());
        assert_eq!(
            log.lock()[0],
            RecordEvent::Error {
                recording_id: id,
                message: "no permission".into()
            }
        );
    }
}
