//! A recording session on a desktop that does exactly what the test says.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose;
use base64::Engine as _;
use parking_lot::Mutex;
use tokio::sync::Semaphore;
use xcap::image::{self, RgbaImage};

use super::assets::{self, RecordingId};
use super::desktop::Desktop;
use super::events::{EventSink, RecordEvent};
use super::journal::{
    self, BundleManifest, JournalError, JournalRecord, JournalSink, JournalWriter, RecordingBundle,
    TextCapture,
};
use super::limits::RecordLimits;
use super::ocr_fallback::RegionOcr;
use super::scope::{CaptureScope, ScopeBinding, WindowSnapshot};
use super::secure_input::{SecureFieldProbe, SecureState};
use super::session::{CaptureSettings, RecorderState, RecorderSurface, StartConfig};
use crate::automation::input_monitor::{InputButton, InputEvent, InputModifiers, InputMonitor};
use crate::automation::types::{
    ElementInfo, ElementRef, ImageFormat, MonitorInfo, Point, Rect, Screenshot,
};

pub fn text(value: &str) -> TextCapture {
    TextCapture::Text {
        value: value.into(),
    }
}

pub fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

pub fn window(id: u32, pid: u32, title: &str, rect: Rect) -> WindowSnapshot {
    WindowSnapshot {
        id,
        pid,
        app_name: format!("App {pid}"),
        title: title.into(),
        rect,
        minimized: false,
        focused: false,
        ordinary: true,
        z: id as i32,
    }
}

pub fn monitor(id: &str, rect: Rect) -> MonitorInfo {
    MonitorInfo {
        id: id.into(),
        name: id.into(),
        x: rect.x,
        y: rect.y,
        width: rect.width as u32,
        height: rect.height as u32,
        is_primary: rect.x == 0,
        scale_factor: 1.0,
    }
}

pub fn element(pid: u32, name: Option<&str>, bounds: Option<Rect>) -> ElementInfo {
    ElementInfo {
        element_ref: ElementRef("live".into()),
        name: name.map(Into::into),
        automation_id: None,
        control_type: None,
        class_name: None,
        bounding_rect: bounds,
        is_enabled: true,
        is_focused: false,
        process_id: Some(pid),
        process_name: None,
        window_title: None,
        children: None,
    }
}

/// An image whose pixels say where they came from: red and green hold the
/// position within `covers`, before scaling.
fn picture(covers: Rect, scale: u32) -> Screenshot {
    let (width, height) = (covers.width as u32 * scale, covers.height as u32 * scale);
    let image = RgbaImage::from_fn(width, height, |x, y| {
        image::Rgba([(x / scale) as u8, (y / scale) as u8, 0, 255])
    });
    let mut bytes = std::io::Cursor::new(Vec::new());
    image.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
    Screenshot {
        bytes: general_purpose::STANDARD.encode(bytes.into_inner()),
        width,
        height,
        captured_at: 0,
        format: ImageFormat::Png,
        source_width: None,
        source_height: None,
    }
}

/// Holds every capture until opened.
pub struct Gate(Arc<Semaphore>);

impl Gate {
    pub fn open(&self) {
        self.0.add_permits(Semaphore::MAX_PERMITS);
    }
}

pub struct FakeDesktop {
    windows: Mutex<Vec<WindowSnapshot>>,
    pub monitors: Mutex<Vec<MonitorInfo>>,
    /// Under the pointer, and focused.
    pub element: Mutex<Option<ElementInfo>>,
    own_in_front: AtomicBool,
    held: Mutex<InputModifiers>,
    serving: AtomicBool,
    pub scale: Mutex<u32>,
    gate: Mutex<Option<Arc<Semaphore>>>,
    /// What was captured: a display id, or a region.
    pub captured: Mutex<Vec<String>>,
}

impl FakeDesktop {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            windows: Mutex::new(Vec::new()),
            monitors: Mutex::new(vec![monitor("main", rect(0, 0, 100, 60))]),
            element: Mutex::new(None),
            own_in_front: AtomicBool::new(false),
            held: Mutex::new(InputModifiers::default()),
            serving: AtomicBool::new(false),
            scale: Mutex::new(1),
            gate: Mutex::new(None),
            captured: Mutex::new(Vec::new()),
        })
    }

    pub fn set_windows(&self, windows: Vec<WindowSnapshot>) {
        *self.windows.lock() = windows;
    }

    pub fn own_window_in_front(&self, own: bool) {
        self.own_in_front.store(own, Ordering::Relaxed);
    }

    pub fn hold(&self, modifiers: InputModifiers) {
        *self.held.lock() = modifiers;
    }

    pub fn serve_captures(&self) {
        self.serving.store(true, Ordering::Relaxed);
    }

    pub fn block_captures(&self) -> Gate {
        let gate = Arc::new(Semaphore::new(0));
        *self.gate.lock() = Some(gate.clone());
        Gate(gate)
    }

    async fn capture(&self, what: String, covers: Rect) -> Option<Screenshot> {
        if !self.serving.load(Ordering::Relaxed) {
            return None;
        }
        let gate = self.gate.lock().clone();
        if let Some(gate) = gate {
            gate.acquire().await.ok()?.forget();
        }
        self.captured.lock().push(what);
        Some(picture(covers, *self.scale.lock()))
    }
}

#[async_trait::async_trait]
impl Desktop for FakeDesktop {
    async fn windows(&self) -> Vec<WindowSnapshot> {
        self.windows.lock().clone()
    }

    async fn monitors(&self) -> Vec<MonitorInfo> {
        self.monitors.lock().clone()
    }

    async fn own_window_at(&self, _point: Point) -> bool {
        self.own_in_front.load(Ordering::Relaxed)
    }

    async fn element_at(&self, _point: Point) -> Option<ElementInfo> {
        self.element.lock().clone()
    }

    async fn focused_element(&self) -> Option<ElementInfo> {
        self.element.lock().clone()
    }

    async fn capture_region(&self, r: Rect) -> Option<Screenshot> {
        self.capture(format!("{},{} {}x{}", r.x, r.y, r.width, r.height), r)
            .await
    }

    async fn capture_display(&self, monitor_id: &str) -> Option<Screenshot> {
        let covers = {
            let monitors = self.monitors.lock();
            let m = monitors.iter().find(|m| m.id == monitor_id)?;
            rect(m.x, m.y, m.width as i32, m.height as i32)
        };
        self.capture(monitor_id.to_string(), covers).await
    }

    async fn credential_window_focused(&self) -> bool {
        false
    }

    fn held_modifiers(&self) -> InputModifiers {
        *self.held.lock()
    }
}

pub struct TestProbe(Mutex<SecureState>);

impl TestProbe {
    pub fn set(&self, state: SecureState) {
        *self.0.lock() = state;
    }
}

impl SecureFieldProbe for TestProbe {
    fn probe(&self) -> SecureState {
        *self.0.lock()
    }
}

#[derive(Default)]
pub struct TestSurface(AtomicBool);

impl TestSurface {
    pub fn visible(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

impl RecorderSurface for TestSurface {
    fn show(&self) {
        self.0.store(true, Ordering::Relaxed);
    }

    fn hide(&self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

/// Remembers the images it was asked to read.
#[derive(Default)]
pub struct TestOcr(pub Mutex<Vec<RgbaImage>>);

#[async_trait::async_trait]
impl RegionOcr for TestOcr {
    fn available(&self) -> bool {
        true
    }

    fn backend_ids(&self) -> Vec<String> {
        vec!["test".into()]
    }

    async fn extract(&self, image_base64: String) -> Option<String> {
        let raw = general_purpose::STANDARD.decode(image_base64).unwrap();
        self.0
            .lock()
            .push(image::load_from_memory(&raw).unwrap().to_rgba8());
        Some("Submit order".into())
    }
}

/// A journal that fails from the `nth` record on, counting from one.
pub struct FailingJournal {
    inner: JournalWriter,
    nth: usize,
    seen: usize,
}

impl FailingJournal {
    pub fn create(dir: &Path, manifest: &BundleManifest, nth: usize) -> Result<Self, JournalError> {
        Ok(Self {
            inner: JournalWriter::create(dir, manifest)?,
            nth,
            seen: 0,
        })
    }
}

impl JournalSink for FailingJournal {
    fn append(&mut self, record: &JournalRecord) -> Result<(), JournalError> {
        self.seen += 1;
        if self.seen >= self.nth {
            return Err(JournalError::Io {
                message: "no space left on device".into(),
            });
        }
        self.inner.append(record)
    }

    fn byte_len(&self) -> u64 {
        self.inner.byte_len()
    }
}

pub struct Rig {
    pub state: RecorderState,
    pub root: tempfile::TempDir,
    pub id: RecordingId,
    pub events: Arc<Mutex<Vec<RecordEvent>>>,
    pub desktop: Arc<FakeDesktop>,
    pub probe: Arc<TestProbe>,
    pub surface: Arc<TestSurface>,
    pub ocr: Arc<TestOcr>,
    pub scope: ScopeBinding,
    pub limits: RecordLimits,
    pub other_bundle_bytes: u64,
    monitor: InputMonitor,
    sink: EventSink,
    clock: AtomicI64,
}

impl Rig {
    /// Everything in place, nothing recording. Captures fail until asked for,
    /// like on a machine without the permission.
    pub fn idle() -> Self {
        let (sink, events) = EventSink::collecting();
        let state = RecorderState::default();
        let surface = Arc::new(TestSurface::default());
        state.set_surface(surface.clone());
        Self {
            state,
            root: tempfile::tempdir().unwrap(),
            id: RecordingId::new(),
            events,
            desktop: FakeDesktop::new(),
            probe: Arc::new(TestProbe(Mutex::new(SecureState::Plain))),
            surface,
            ocr: Arc::default(),
            scope: ScopeBinding::bind(CaptureScope::Desktop, None, &[]).unwrap(),
            limits: RecordLimits::default(),
            other_bundle_bytes: 0,
            monitor: InputMonitor::for_test(),
            sink,
            clock: AtomicI64::new(0),
        }
    }

    pub fn start() -> Self {
        Self::idle().started()
    }

    pub fn with_screenshots() -> Self {
        let rig = Self::idle();
        rig.desktop.serve_captures();
        rig.started()
    }

    pub fn with_limits(limits: RecordLimits) -> Self {
        Self {
            limits,
            ..Self::idle()
        }
        .started()
    }

    /// Scoped to window 1 of process 10, which covers the left of the screen.
    pub fn with_window_scope() -> Self {
        let mut rig = Self::idle();
        let windows = vec![window(1, 10, "A", rect(0, 0, 50, 50))];
        rig.scope = ScopeBinding::bind(
            CaptureScope::Window {
                window_id: 1,
                process_id: 10,
                app_name: "App 10".into(),
                title: None,
            },
            None,
            &windows,
        )
        .unwrap();
        rig.desktop.set_windows(windows);
        rig.desktop.serve_captures();
        rig.started()
    }

    pub fn started(self) -> Self {
        self.state.start(self.config()).expect("start");
        self
    }

    pub fn config(&self) -> StartConfig {
        StartConfig {
            recording_id: self.id.clone(),
            root: self.root.path().to_path_buf(),
            desktop: self.desktop.clone(),
            monitors: self.desktop.monitors.lock().clone(),
            other_bundle_bytes: self.other_bundle_bytes,
            input_monitor: self.monitor.clone(),
            sink: self.sink.clone(),
            scope: self.scope.clone(),
            limits: self.limits,
            settings: CaptureSettings::default(),
            secure_probe: self.probe.clone(),
            ocr: Some(self.ocr.clone()),
            app_version: "test".into(),
        }
    }

    // ── Input. Every call is a new action, a second after the one before. ────

    fn next_action(&self) -> i64 {
        self.clock.fetch_add(1_000, Ordering::Relaxed) + 1_000
    }

    pub fn pointer(&self, button: InputButton, from: (i32, i32), to: (i32, i32)) {
        self.pointer_at(self.next_action(), button, from, to);
    }

    fn pointer_at(&self, ts_ms: i64, button: InputButton, from: (i32, i32), to: (i32, i32)) {
        self.monitor.inject_for_test(InputEvent::MouseDown {
            x: from.0,
            y: from.1,
            button,
            ts_ms,
        });
        self.monitor.inject_for_test(InputEvent::MouseUp {
            x: to.0,
            y: to.1,
            button,
            ts_ms: ts_ms + 50,
        });
    }

    pub fn click(&self, x: i32, y: i32) {
        self.pointer(InputButton::Left, (x, y), (x, y));
    }

    pub fn double_click(&self, x: i32, y: i32) {
        let ts = self.next_action();
        for ts in [ts, ts + 150] {
            self.pointer_at(ts, InputButton::Left, (x, y), (x, y));
        }
    }

    pub fn mouse_moves(&self, count: i32) {
        for x in 0..count {
            self.monitor.inject_for_test(InputEvent::MouseMoved {
                x,
                y: 0,
                ts_ms: self.clock.load(Ordering::Relaxed),
            });
        }
    }

    pub fn type_text(&self, value: &str) {
        self.next_action();
        for c in value.chars() {
            self.key(
                c.to_ascii_uppercase() as u32,
                Some(c),
                InputModifiers::default(),
            );
        }
    }

    /// One key, 10 ms after whatever came before it.
    pub fn key(&self, vk: u32, text: Option<char>, modifiers: InputModifiers) {
        self.monitor.inject_for_test(InputEvent::KeyDown {
            vk,
            text,
            modifiers,
            ts_ms: self.clock.fetch_add(10, Ordering::Relaxed) + 10,
        });
    }

    // ── What came of it ──────────────────────────────────────────────────────

    /// Let the session work through what it has.
    pub async fn settle(&self) {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    pub async fn until_ended(&self) {
        for _ in 0..200 {
            if !self.state.is_recording() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the recording never ended");
    }

    pub fn dir(&self) -> PathBuf {
        assets::bundle_dir(self.root.path(), &self.id)
    }

    pub fn bundle(&self) -> RecordingBundle {
        journal::load_bundle(self.root.path(), &self.id).expect("bundle")
    }

    pub fn journal_text(&self) -> String {
        std::fs::read_to_string(self.dir().join(journal::JOURNAL_FILE)).unwrap()
    }

    pub fn kinds(&self) -> Vec<&'static str> {
        self.events
            .lock()
            .iter()
            .map(|e| match e {
                RecordEvent::Started { .. } => "started",
                RecordEvent::Step { .. } => "step",
                RecordEvent::Paused { .. } => "paused",
                RecordEvent::Resumed { .. } => "resumed",
                RecordEvent::Undone { .. } => "undone",
                RecordEvent::LimitWarning { .. } => "limitWarning",
                RecordEvent::Stopped { .. } => "stopped",
                RecordEvent::Interrupted { .. } => "interrupted",
                RecordEvent::Error { .. } => "error",
            })
            .collect()
    }
}
