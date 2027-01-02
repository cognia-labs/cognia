//! The cross-platform `AutomationBackend` trait. Each platform module
//! (`platform::uia` / `platform::ax` / `platform::atspi`) implements this;
//! the worker thread owns one implementation behind a trait object.
//!
//! Methods are intentionally synchronous and blocking — the worker thread
//! takes care of marshalling requests onto a stable OS thread (which, on
//! Windows, owns the COM apartment).

use super::platform::shared::tree_shape::CollectedTree;
use super::record::scope::WindowSnapshot;
use super::selection::TextSelectionSnapshot;
use super::session::{AppLocator, ResolvedApplication, UiAction, UiSurface};
use super::types::*;

#[derive(Debug, Clone)]
pub struct ApplicationScreenshot {
    pub screenshot: Screenshot,
    pub window_id: Option<u64>,
    pub display_id: Option<String>,
    pub logical_bounds: Rect,
    pub scale_factor: f64,
}

/// Which window of an application to capture.
#[derive(Clone, Copy)]
pub enum WindowHint<'a> {
    /// The window an observation described.
    Element(&'a ElementInfo),
    /// A window id from [`AutomationBackend::front_window`].
    Native(u64),
}

/// The window of one application that lies in front of its others.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrontWindow {
    pub id: u64,
    /// `None` when the platform does not say.
    pub title: Option<String>,
}

/// Capture candidates contain metadata only; selection never borrows focus
/// from a different process or substitutes a different window for a hint.
#[derive(Clone, Copy)]
pub struct ApplicationWindow {
    pub id: u32,
    pub process_id: u32,
    pub focused: bool,
    pub minimized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetActionKind {
    Semantic,
    Pointer,
    Keyboard,
    Focus,
}

#[derive(Debug)]
pub struct NativeDeliveryError {
    pub error: AutomationError,
    pub may_have_delivered: bool,
}

impl From<AutomationError> for NativeDeliveryError {
    fn from(error: AutomationError) -> Self {
        Self {
            error,
            may_have_delivered: false,
        }
    }
}

/// What happened to one native input. An error says whether anything was sent.
pub type NativeDelivery = std::result::Result<(), NativeDeliveryError>;

impl NativeDeliveryError {
    /// The control was asked and answered with an error, which does not prove
    /// that nothing happened.
    pub fn after_dispatch(error: AutomationError) -> Self {
        Self {
            error,
            may_have_delivered: true,
        }
    }
}

/// Hand one operation to another application, unless the call was stopped.
///
/// Everything before it (the live window, the control, its pattern) is a
/// blocking question to that application, and a person can take over while it
/// answers. So the decision is made here, with nothing between it and the
/// operation.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn issue<E>(
    operation: impl FnOnce() -> std::result::Result<(), E>,
    describe: impl FnOnce(E) -> AutomationError,
) -> NativeDelivery {
    super::execution::checkpoint()?;
    operation().map_err(|error| NativeDeliveryError::after_dispatch(describe(error)))
}

/// An operation a control performs itself, without the pointer or the keyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SemanticAction<'a> {
    Invoke,
    Toggle,
    Select,
    ExpandCollapse,
    ScrollIntoView,
    SetValue(&'a str),
    /// Character offsets, start before or at end.
    SelectText {
        start: usize,
        end: usize,
    },
}

/// Host-held observation to validate immediately before native delivery.
#[derive(Clone, Copy)]
pub struct ActionTargetContext<'a> {
    pub app: &'a ResolvedApplication,
    pub surface: &'a UiSurface,
    pub root: &'a ElementInfo,
    pub element: Option<&'a ElementInfo>,
    pub input_focus: Option<&'a ElementRef>,
    pub point: Option<Point>,
}

pub fn validate_live_surface(observed: &UiSurface, live: &UiSurface) -> Result<()> {
    if observed.window_id.is_none()
        || observed.window_id != live.window_id
        || observed.display_id != live.display_id
        || observed.logical_bounds != live.logical_bounds
        || !observed.scale_factor.is_finite()
        || (observed.scale_factor - live.scale_factor).abs() > 0.01
    {
        return Err(AutomationError::StaleElement);
    }
    Ok(())
}

/// Native adapters must first prove exact retained OS-element identity.
pub fn validate_live_element(
    observed: &ElementInfo,
    live: &ElementInfo,
    kind: TargetActionKind,
) -> Result<()> {
    if observed.process_id != live.process_id
        // AX may expose an edit control's mutable value as its display name.
        || (kind != TargetActionKind::Keyboard && observed.name != live.name)
        || observed.automation_id != live.automation_id
        || observed.control_type != live.control_type
        || observed.class_name != live.class_name
    {
        return Err(AutomationError::StaleElement);
    }
    Ok(())
}

pub fn optional_native_pattern<T>(
    available: Result<bool>,
    read: impl FnOnce() -> Result<T>,
) -> Result<Option<T>> {
    if available? {
        read().map(Some)
    } else {
        Ok(None)
    }
}

pub fn select_application_window(
    windows: &[ApplicationWindow],
    process_id: u32,
    hint: Option<u32>,
) -> Result<u32> {
    let eligible =
        |window: &&ApplicationWindow| window.process_id == process_id && !window.minimized;
    if let Some(id) = hint {
        return windows
            .iter()
            .filter(eligible)
            .find(|window| window.id == id)
            .map(|window| window.id)
            .ok_or(AutomationError::StaleElement);
    }
    windows
        .iter()
        .filter(eligible)
        .find(|window| window.focused)
        .or_else(|| windows.iter().find(eligible))
        .map(|window| window.id)
        .ok_or(AutomationError::ElementNotFound)
}

pub trait AutomationBackend {
    fn capabilities(&self) -> Capabilities;
    fn get_focus(&self) -> Result<ElementInfo>;
    fn input_focus(&self, _app: &ResolvedApplication) -> Result<Option<ElementRef>> {
        Ok(None)
    }
    fn validate_action_target(
        &self,
        _target: &ActionTargetContext<'_>,
        _kind: TargetActionKind,
    ) -> Result<()> {
        Err(AutomationError::UnsupportedPlatform)
    }
    fn focus_action_target(&self, _target: &ActionTargetContext<'_>) -> NativeDelivery {
        Err(AutomationError::UnsupportedPlatform.into())
    }
    fn deliver_synthetic(
        &self,
        _target: &ActionTargetContext<'_>,
        _action: &UiAction,
    ) -> NativeDelivery {
        Err(AutomationError::UnsupportedPlatform.into())
    }
    /// The control's own click action. `UnsupportedPlatform` means that nothing
    /// was sent, so the caller may use the pointer instead.
    fn semantic_click(
        &self,
        _element: &ElementRef,
        _button: Option<MouseButton>,
        _count: Option<u32>,
    ) -> NativeDelivery {
        Err(AutomationError::UnsupportedPlatform.into())
    }
    fn semantic_scroll(&self, _element: &ElementRef, _opts: ScrollOpts) -> NativeDelivery {
        Err(AutomationError::UnsupportedPlatform.into())
    }
    fn semantic_action(
        &self,
        _element: &ElementRef,
        _action: &SemanticAction<'_>,
    ) -> NativeDelivery {
        Err(AutomationError::UnsupportedPlatform.into())
    }
    fn list_applications(&self) -> Result<Vec<ResolvedApplication>> {
        let focus = self.get_focus()?;
        Ok(vec![ResolvedApplication {
            bundle_id: None,
            path: None,
            display_name: focus.process_name.unwrap_or_else(|| "Unknown".into()),
            process_id: focus.process_id.unwrap_or_default(),
        }])
    }
    /// The windows on the desktop. None where a window cannot be chosen.
    fn list_windows(&self) -> Vec<WindowSnapshot> {
        Vec::new()
    }
    /// Read the subtree of `root`, or of the front window without one. A root
    /// that no longer resolves is an error, never a reason to read elsewhere.
    fn read_tree(&self, _root: Option<ElementRef>, _opts: TreeOpts) -> Result<Vec<ElementInfo>> {
        Err(AutomationError::UnsupportedPlatform)
    }
    /// Read `window` of the application, or its front window without one. A
    /// window that is not there is an error, never a reason to read another.
    fn read_application_tree(
        &self,
        app: &ResolvedApplication,
        window: Option<u32>,
        opts: TreeOpts,
    ) -> Result<CollectedTree> {
        let _ = (app, window, opts);
        Err(AutomationError::UnsupportedPlatform)
    }

    /// Read the window `root` describes again, right after an action on it. The
    /// caller waits, so this never waits for the application to start, and a
    /// window that is gone is an error rather than a reason to read another.
    fn read_post_action_tree(
        &self,
        app: &ResolvedApplication,
        root: &ElementRef,
        opts: TreeOpts,
    ) -> Result<CollectedTree> {
        let _ = (app, root, opts);
        Err(AutomationError::UnsupportedPlatform)
    }

    /// Capture only the Native window identity, without renderer activation or a tree walk.
    /// Which window is meant is as for [`read_application_tree`](Self::read_application_tree).
    fn application_window_binding(
        &self,
        _app: &ResolvedApplication,
        _window: Option<u32>,
    ) -> Result<ElementInfo> {
        Err(AutomationError::UnsupportedPlatform)
    }

    fn screenshot(&self, _opts: ScreenshotOpts) -> Result<Screenshot> {
        Err(AutomationError::UnsupportedPlatform)
    }
    fn screenshot_application(
        &self,
        app: &ResolvedApplication,
        window: Option<WindowHint<'_>>,
        opts: ScreenshotOpts,
    ) -> Result<ApplicationScreenshot> {
        let _ = (app, window, opts);
        // An app-scoped capture must never widen to the whole monitor.
        Err(AutomationError::UnsupportedPlatform)
    }

    /// The front window of a process, read now.
    fn front_window(&self, _process_id: u32) -> Result<FrontWindow> {
        Err(AutomationError::UnsupportedPlatform)
    }

    /// The process that has the keyboard, read now. `get_focus` may answer from
    /// a short cache, which cannot show a change between two calls.
    fn foreground_process(&self) -> Result<u32> {
        self.get_focus()?
            .process_id
            .ok_or(AutomationError::ElementNotFound)
    }

    /// Resolve and, when explicitly allowed, prepare the application whose
    /// state will be captured. Platform backends override this when they can
    /// resolve bundle IDs and paths; the default supports the already-focused
    /// application by display name without launching anything.
    fn resolve_application(
        &self,
        locator: &AppLocator,
        allow_launch: bool,
    ) -> Result<ResolvedApplication> {
        if allow_launch {
            return Err(AutomationError::UnsupportedPlatform);
        }
        let focus = self.get_focus()?;
        let display_name =
            focus
                .process_name
                .clone()
                .ok_or_else(|| AutomationError::BackendError {
                    message: "focused application did not expose a process name".into(),
                })?;
        match locator {
            AppLocator::DisplayName {
                display_name: requested,
            } if requested.eq_ignore_ascii_case(&display_name) => Ok(ResolvedApplication {
                bundle_id: None,
                path: None,
                display_name,
                process_id: focus.process_id.unwrap_or_default(),
            }),
            AppLocator::DisplayName {
                display_name: requested,
            } => Err(AutomationError::BackendError {
                message: format!(
                    "requested application {requested:?} is not focused (focused: {display_name:?})"
                ),
            }),
            AppLocator::BundleId { .. } | AppLocator::Path { .. } => {
                Err(AutomationError::UnsupportedPlatform)
            }
        }
    }

    fn subscribe_events(&self, _filter: EventFilter) -> Result<SubscriptionId> {
        Err(AutomationError::UnsupportedPlatform)
    }
    fn unsubscribe(&self, _sub: SubscriptionId) -> Result<()> {
        Err(AutomationError::UnsupportedPlatform)
    }

    /// The current cursor position in screen coordinates.
    fn cursor_position(&self) -> Result<Point> {
        Err(AutomationError::UnsupportedPlatform)
    }

    /// The topmost element at a screen point. Backs the Inspector's "Pick".
    fn pick_at_point(&self, _point: Point) -> Result<ElementInfo> {
        Err(AutomationError::UnsupportedPlatform)
    }

    /// Read the currently focused text selection without changing application
    /// state. Backends that cannot expose native text ranges return
    /// `UnsupportedPlatform`; an accessible control with no active selection
    /// returns `Ok(None)`.
    fn read_text_selection(&self) -> Result<Option<TextSelectionSnapshot>> {
        Err(AutomationError::UnsupportedPlatform)
    }

    /// Cheap "who has focus, and may we read from it" probe.
    ///
    /// Exists so a caller can decide whether a selection read is worth doing
    /// *before* paying for one. The selection toolbar used to read the
    /// selection first and only then check the app against its blocklist,
    /// which meant password managers and disabled apps still cost a full AX
    /// round-trip — and, on macOS, an `osascript` fork — on every click.
    ///
    /// Backends that cannot answer return `UnsupportedPlatform`; callers must
    /// treat that as "no opinion" and fall back to their existing checks
    /// rather than as a refusal.
    fn selection_preflight(&self) -> Result<SelectionPreflight> {
        Err(AutomationError::UnsupportedPlatform)
    }
}

/// What the focused UI element is, without reading any of its content.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SelectionPreflight {
    pub pid: Option<u32>,
    pub process_name: Option<String>,
    pub window_title: Option<String>,
    /// Document URL of the web area containing the focused element, when the
    /// application exposes one. Read from AX, never AppleScript — the latter
    /// triggers an Apple Events permission prompt per target application.
    pub source_url: Option<String>,
    /// Native role/subrole used to classify editability without reading text.
    pub source_subrole: Option<String>,
    /// Conservative platform answer: false whenever writability is unknown.
    pub editable: bool,
    /// The focused control is a password field. Never read from it.
    pub secure_field: bool,
    /// Whether the platform's accessibility permission is currently granted.
    pub trusted: bool,
}

/// A back-end that fails every call with `UnsupportedPlatform`.
pub struct StubBackend {
    pub platform: Platform,
}

impl AutomationBackend for StubBackend {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            operations: OperationCapabilities::default(),
            platform: self.platform,
            has_uia: false,
            has_input_sim: false,
            has_screenshot: false,
            has_events: false,
            has_a11y_tree: false,
            has_window_info: false,
            linux_session: None,
            monitors: vec![],
        }
    }
    fn get_focus(&self) -> Result<ElementInfo> {
        Err(AutomationError::UnsupportedPlatform)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optional_pattern_preserves_provider_denials_instead_of_authorizing_fallback() {
        let denied = || AutomationError::PermissionDenied {
            reason: "provider denied".into(),
        };
        assert!(matches!(
            optional_native_pattern::<()>(Err(denied()), || panic!("getter must not run")),
            Err(AutomationError::PermissionDenied { .. })
        ));
        assert!(matches!(
            optional_native_pattern::<()>(Ok(true), || Err(denied())),
            Err(AutomationError::PermissionDenied { .. })
        ));
        assert_eq!(
            optional_native_pattern(Ok(false), || panic!("unsupported getter must not run"))
                .unwrap(),
            None::<()>
        );
        assert_eq!(
            optional_native_pattern(Ok(true), || Ok(42)).unwrap(),
            Some(42)
        );
    }

    /// Runs `operation` after a lookup, during which `meanwhile` happens.
    fn after_a_lookup(
        meanwhile: impl FnOnce(&crate::automation::execution::ExecutionControl),
        operation: impl FnOnce() -> std::result::Result<(), &'static str>,
    ) -> NativeDelivery {
        let control = crate::automation::execution::ExecutionControl::default();
        let admission = control.admit(None, None, false).unwrap();
        let (call, _name) = admission.named("step").unwrap();
        call.deliver(|| {
            optional_native_pattern(Ok(true), || {
                meanwhile(&control);
                Ok(())
            })?;
            issue(operation, |message| AutomationError::BackendError {
                message: message.into(),
            })
        })
    }

    #[test]
    fn a_stop_during_the_lookup_of_a_control_issues_nothing() {
        for stop in [
            (|control| control.cancel_operation("step"))
                as fn(&crate::automation::execution::ExecutionControl),
            |control| {
                control.stop();
            },
        ] {
            let stopped = after_a_lookup(stop, || panic!("issued after the stop")).unwrap_err();
            assert!(!stopped.may_have_delivered);
            assert!(matches!(
                stopped.error,
                AutomationError::PermissionDenied { .. }
            ));
        }
        assert!(after_a_lookup(|_| {}, || Ok(())).is_ok());
        // What was issued and answered with an error may have happened.
        let failed = after_a_lookup(|_| {}, || Err("busy")).unwrap_err();
        assert!(failed.may_have_delivered);
    }

    /// A backend that can capture a monitor and report focus, so the default
    /// `screenshot_application` can actually run. Everything else is
    /// unsupported — this exists only to pin the coordinate space.
    struct FullScreenBackend {
        window: Rect,
    }

    const MONITOR_W: u32 = 3840;
    const MONITOR_H: u32 = 2160;
    const MONITOR_SCALE: f32 = 2.0;

    impl AutomationBackend for FullScreenBackend {
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                operations: OperationCapabilities::default(),
                platform: Platform::Windows,
                has_uia: true,
                has_input_sim: true,
                has_screenshot: true,
                has_events: true,
                has_a11y_tree: true,
                has_window_info: true,
                linux_session: None,
                monitors: vec![MonitorInfo {
                    id: "monitor-1".into(),
                    name: "Primary".into(),
                    x: 0,
                    y: 0,
                    width: MONITOR_W,
                    height: MONITOR_H,
                    is_primary: true,
                    scale_factor: MONITOR_SCALE,
                }],
            }
        }
        fn get_focus(&self) -> Result<ElementInfo> {
            Ok(element_info(Some(42), Some(self.window)))
        }
        fn screenshot(&self, _opts: ScreenshotOpts) -> Result<Screenshot> {
            Ok(Screenshot {
                bytes: "AAA".into(),
                width: MONITOR_W,
                height: MONITOR_H,
                captured_at: 0,
                format: ImageFormat::Png,
                source_width: None,
                source_height: None,
            })
        }
    }

    fn element_info(process_id: Option<u32>, bounding_rect: Option<Rect>) -> ElementInfo {
        ElementInfo {
            element_ref: ElementRef("fake".into()),
            name: None,
            automation_id: None,
            control_type: None,
            class_name: None,
            bounding_rect,
            is_enabled: true,
            is_focused: true,
            process_id,
            process_name: None,
            window_title: None,
            children: None,
        }
    }

    fn app() -> ResolvedApplication {
        ResolvedApplication {
            bundle_id: None,
            path: None,
            display_name: "Fake".into(),
            process_id: 42,
        }
    }

    #[test]
    fn keyboard_validation_allows_value_names_to_change_but_keeps_native_metadata() {
        let mut observed = element_info(Some(42), None);
        observed.name = Some("seed".into());
        let mut live = observed.clone();
        live.name = Some("seed-双".into());
        assert!(validate_live_element(&observed, &live, TargetActionKind::Keyboard).is_ok());
        assert!(validate_live_element(&observed, &live, TargetActionKind::Pointer).is_err());
        live.process_id = Some(43);
        assert!(validate_live_element(&observed, &live, TargetActionKind::Keyboard).is_err());
        live.process_id = observed.process_id;
        live.automation_id = Some("replacement".into());
        assert!(validate_live_element(&observed, &live, TargetActionKind::Keyboard).is_err());
    }

    #[test]
    fn live_surface_validation_refuses_topology_and_geometry_drift() {
        let observed = UiSurface {
            window_id: Some(7),
            display_id: Some("left".into()),
            logical_bounds: Rect {
                x: -1920,
                y: 20,
                width: 800,
                height: 600,
            },
            pixel_width: 1600,
            pixel_height: 1200,
            scale_factor: 2.0,
            coordinate_space: super::super::session::CoordinateSpace::ScreenshotPixels,
        };
        assert!(validate_live_surface(&observed, &observed).is_ok());
        for change in ["window", "display", "move", "resize", "scale"] {
            let mut live = observed.clone();
            match change {
                "window" => live.window_id = Some(8),
                "display" => live.display_id = Some("right".into()),
                "move" => live.logical_bounds.x = 20,
                "resize" => live.logical_bounds.width = 900,
                "scale" => live.scale_factor = 1.0,
                _ => unreachable!(),
            }
            assert!(
                matches!(
                    validate_live_surface(&observed, &live),
                    Err(AutomationError::StaleElement)
                ),
                "{change}"
            );
        }
    }

    #[test]
    fn window_selection_is_pid_scoped_and_hints_never_fall_back() {
        let windows = [
            ApplicationWindow {
                id: 1,
                process_id: 99,
                focused: true,
                minimized: false,
            },
            ApplicationWindow {
                id: 2,
                process_id: 42,
                focused: false,
                minimized: true,
            },
            ApplicationWindow {
                id: 3,
                process_id: 42,
                focused: false,
                minimized: false,
            },
            ApplicationWindow {
                id: 4,
                process_id: 42,
                focused: true,
                minimized: false,
            },
        ];
        assert_eq!(select_application_window(&windows, 42, None).unwrap(), 4);
        assert_eq!(select_application_window(&windows, 42, Some(3)).unwrap(), 3);
        for hint in [1, 2, 9] {
            assert!(matches!(
                select_application_window(&windows, 42, Some(hint)),
                Err(AutomationError::StaleElement)
            ));
        }
        assert!(matches!(
            select_application_window(&windows, 77, None),
            Err(AutomationError::ElementNotFound)
        ));
    }

    #[test]
    fn app_session_never_falls_back_to_the_desktop() {
        let backend = FullScreenBackend {
            window: Rect {
                x: 100,
                y: 50,
                width: 400,
                height: 300,
            },
        };
        let observed = element_info(Some(42), Some(backend.window));
        for hint in [
            None,
            Some(WindowHint::Element(&observed)),
            Some(WindowHint::Native(7)),
        ] {
            assert!(matches!(
                backend.screenshot_application(&app(), hint, ScreenshotOpts::default()),
                Err(AutomationError::UnsupportedPlatform)
            ));
        }
        assert!(matches!(
            backend.read_application_tree(&app(), None, TreeOpts::default()),
            Err(AutomationError::UnsupportedPlatform)
        ));
        assert!(matches!(
            backend.read_post_action_tree(&app(), &observed.element_ref, TreeOpts::default()),
            Err(AutomationError::UnsupportedPlatform)
        ));
        assert_eq!(
            backend.screenshot(ScreenshotOpts::default()).unwrap().width,
            MONITOR_W
        );
    }

    #[test]
    fn stub_backend_reports_unsupported() {
        let b = StubBackend {
            platform: Platform::Macos,
        };
        let caps = b.capabilities();
        assert_eq!(caps.platform, Platform::Macos);
        assert!(!caps.has_uia);
        assert!(matches!(
            b.get_focus(),
            Err(AutomationError::UnsupportedPlatform)
        ));
        assert!(matches!(
            b.screenshot(ScreenshotOpts::default()),
            Err(AutomationError::UnsupportedPlatform)
        ));
        // A backend with no opinion must say so rather than answering
        // `Default::default()`, which would read as "nothing is focused and
        // nothing is a password field" — and silently unblock a selection read
        // the caller meant to gate.
        assert!(matches!(
            b.selection_preflight(),
            Err(AutomationError::UnsupportedPlatform)
        ));
    }

    #[test]
    fn a_backend_without_input_refuses_every_delivery_as_not_sent() {
        let backend = StubBackend {
            platform: Platform::Linux,
        };
        let element = ElementRef("fake".into());
        for refused in [
            backend.semantic_click(&element, None, None),
            backend.semantic_scroll(&element, ScrollOpts { dx: 0, dy: 120 }),
            backend.semantic_action(&element, &SemanticAction::Invoke),
        ] {
            let refused = refused.unwrap_err();
            assert!(!refused.may_have_delivered);
            assert!(matches!(
                refused.error,
                AutomationError::UnsupportedPlatform
            ));
        }
        assert!(backend.cursor_position().is_err());
        assert!(backend.pick_at_point(Point { x: 0, y: 0 }).is_err());
        assert!(backend.read_tree(None, TreeOpts::default()).is_err());
    }
}
